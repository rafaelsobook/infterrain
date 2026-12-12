import { Geo, mixColor, rng } from './geo'

// ── The forest's trees, built in code ───────────────────────────────────────
//
// Low-poly but read as real trees: few faces, but the things the eye uses to
// recognise a tree are all there - a trunk that flares into its roots and
// tapers, limbs going somewhere, a crown made of clumps with a silhouette that
// breaks up against the sky, shaded as one soft volume (each clump's normals
// are bent toward the whole crown's - the canopy normal-transfer trick game
// artists use), darker in its heart and underneath, lighter where the sun
// reaches, every vertex a touch different so the facets read as leaves.
//
// Every builder takes (seed, lod) and draws the SAME tree at every lod - the
// structure (where the limbs go, where each clump sits, how big it is) comes
// from the seed first, then the lod only decides how many faces draw it. So a
// tree changing lod in the distance changes its facet count, not its shape.
//   lod 0  full      (near)
//   lod 1  reduced   (middle distance)
//   lod 2  proxy     (far: a trunk stub and a few blobs)
//
// Vertex colour: rgb is the albedo with the shading baked in, alpha the
// "leaf" mask - 1 for foliage (it flutters, glows when the sun is behind it,
// takes the autumn tint), 0 for wood (gets the bark grain). foliage.js reads both.
//
// LEAF SHELLS: every crown is followed by its own faces again, pushed out a
// little (alpha above 1: 1 + how far out the layer is, 2 the outermost). With a leaf photo on (foliage.js's
// setFoliagePhoto) the shader cuts the photo's dark out of them, so a crown is
// a solid heart with layers of real leaf shapes standing off it; without one
// they're never drawn. Lod 0 has each kind's full count, lod 1 one (at the
// same outer reach, so the outline doesn't jump), lod 2 none.
//
// All trees stand at the origin on y = 0, trunk up +y, and reach a little
// below 0 so they meet any slope. Sizes are in metres at scale 1.

const TAU = Math.PI * 2
const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v
const lerp = (a, b, t) => a + (b - a) * t
const smooth = t => t * t * (3 - 2 * t)

// ── shared pieces ─────────────────────────────────────────────────────────

/** Turn and recolour every vertex of g from `start` on as one crown. */
function shadeCrown(g, start, c, opts, r) {
  const { base, top, bend = 0.62, under = 0.5, jitter = 0.14, warm = null } = opts
  const [cx, cy, cz] = c.center, [rx, ry, rz] = c.radii
  for (let i = start; i < g.vertexCount; i++) {
    const px = g.pos[i * 3], py = g.pos[i * 3 + 1], pz = g.pos[i * 3 + 2]
    const qx = (px - cx) / rx, qy = (py - cy) / ry, qz = (pz - cz) / rz
    // the crown's own ellipsoid normal at this point
    let ex = qx / rx, ey = qy / ry, ez = qz / rz
    const el = Math.hypot(ex, ey, ez) || 1
    ex /= el; ey /= el; ez /= el
    let nx = g.nrm[i * 3], ny = g.nrm[i * 3 + 1], nz = g.nrm[i * 3 + 2]
    nx = lerp(nx, ex, bend); ny = lerp(ny, ey, bend); nz = lerp(nz, ez, bend)
    const nl = Math.hypot(nx, ny, nz) || 1
    g.nrm[i * 3] = nx / nl; g.nrm[i * 3 + 1] = ny / nl; g.nrm[i * 3 + 2] = nz / nl
    // how high up the crown, how far out of its heart
    const hy = clamp01(qy * 0.5 + 0.5)
    const out = clamp01(Math.hypot(qx, qy, qz))
    let col = mixColor(base, top, clamp01(hy * 0.7 + out * 0.3))
    // a warmer, sunnier cast on the crown's top and outer edge
    if (warm) col = mixColor(col, warm, clamp01((hy - 0.55) * 1.6) * out * 0.6)
    const ao = lerp(under, 1, smooth(clamp01(hy * 0.75 + out * 0.55 - 0.2)))
    const j = 1 + (r() - 0.5) * jitter
    g.col[i * 4] = col[0] * ao * j
    g.col[i * 4 + 1] = col[1] * ao * j
    g.col[i * 4 + 2] = col[2] * ao * j
    g.col[i * 4 + 3] = 1
  }
}

/**
 * The leaf shells of the crown whose faces are g.idx[i0..] and whose vertices
 * start at vStart: `levels` copies, the outermost `depth` out along `dirs`
 * (each vertex's own outward direction, 3 floats a vertex from vStart on -
 * its normal BEFORE shadeCrown bent it toward the whole crown's).
 */
function shells(g, i0, vStart, dirs, levels, depth) {
  const i1 = g.idx.length
  for (let L = 1; L <= levels; L++) {
    const d = depth * L / levels
    const copy = new Map()
    for (let i = i0; i < i1; i++) {
      const v = g.idx[i]
      let nv = copy.get(v)
      if (nv === undefined) {
        const k = (v - vStart) * 3
        nv = g.vert(g.pos[v * 3] + dirs[k] * d, g.pos[v * 3 + 1] + dirs[k + 1] * d, g.pos[v * 3 + 2] + dirs[k + 2] * d,
          g.nrm[v * 3], g.nrm[v * 3 + 1], g.nrm[v * 3 + 2], [g.col[v * 4], g.col[v * 4 + 1], g.col[v * 4 + 2], 1 + L / levels])
        copy.set(v, nv)
      }
      g.idx.push(nv)
    }
  }
}
const shellsFor = (lod, n0) => (lod === 0 ? n0 : lod === 1 ? 1 : 0)

/** A lumpy clump of foliage - a blob whose surface is pushed in and out. */
function clump(g, x, y, z, rx, ry, rz, detail, bumpAmt, seed) {
  const r = rng(seed)
  // per-vertex bumps from a fixed stream, so lod 0 and lod 1 bulge the same way
  // where their vertices coincide (the 12 base vertices of every icosphere)
  g.blob(x, y, z, rx, ry, rz, detail, [0, 0, 0, 1], () => 1 + (r() - 0.5) * bumpAmt)
}

/**
 * A trunk (or limb) as a tapering tube along a path, with bark colour: darker
 * toward the foot, moss on one side low down.
 */
function bark(g, path, sides, colors, { capEnd = false, moss = null, marks = null, seed = 1 } = {}) {
  const r = rng(seed)
  const jit = path.map(() => (r() - 0.5) * 0.1)
  g.tube(path, sides, (t, s) => {
    const i = Math.min(path.length - 1, Math.round(t * (path.length - 1)))
    let c = mixColor(colors.foot, colors.bark, smooth(clamp01(t * 3.2)))
    if (colors.upper) c = mixColor(c, colors.upper, smooth(clamp01((t - 0.45) * 2.2)))
    if (moss && t < moss.upTo) {
      const facing = Math.cos((s - moss.side) * TAU)
      if (facing > 0.2) c = mixColor(c, moss.color, clamp01(facing - 0.2) * (1 - t / moss.upTo) * 1.1)
    }
    if (marks) {
      const m = marks(t, s)
      if (m > 0) c = mixColor(c, colors.mark, m)
    }
    const k = 1 + jit[i]
    return [c[0] * k, c[1] * k, c[2] * k, 0]
  }, { capStart: false, capEnd })
}

/** A tube's path: a gently bending column from y0 to y1, radius r0 to r1. */
function column(r, y0, y1, r0, r1, rings, { lean = [0, 0], wobble = 0.25, flare = 0, flareH = 0.8, x0 = 0, z0 = 0 } = {}) {
  const pts = []
  const wa = r() * TAU, wb = r() * TAU
  for (let i = 0; i < rings; i++) {
    const t = i / (rings - 1)
    const y = lerp(y0, y1, t)
    const h = y - y0
    let rad = lerp(r0, r1, Math.pow(t, 0.8))
    // the flare swells toward the GROUND (y 0), not toward the buried foot
    const above = Math.max(0, y)
    if (flare && above < flareH) rad *= 1 + flare * Math.pow(1 - above / flareH, 2)
    const w = wobble * Math.sin(t * 3.1 + wa) * t
    pts.push({
      x: x0 + lean[0] * h + w * Math.cos(wb),
      y,
      z: z0 + lean[1] * h + w * Math.sin(wb),
      r: rad,
    })
  }
  return pts
}

/** A limb from a point outward to a crown clump, bowed up a little. */
function limbPath(from, to, r0, r1, rings) {
  const pts = []
  for (let i = 0; i < rings; i++) {
    const t = i / (rings - 1)
    pts.push({
      x: lerp(from[0], to[0], t),
      y: lerp(from[1], to[1], t) + Math.sin(t * Math.PI) * 0.35,
      z: lerp(from[2], to[2], t),
      r: lerp(r0, r1, t),
    })
  }
  return pts
}

/** A flat disc (a sawn end, a stump's top) facing `n`, light wood with rings. */
function disc(g, cx, cy, cz, n, radius, sides, outer, inner) {
  const ux = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
  // a, b: two axes in the disc's plane
  let ax = n[1] * ux[2] - n[2] * ux[1], ay = n[2] * ux[0] - n[0] * ux[2], az = n[0] * ux[1] - n[1] * ux[0]
  const al = Math.hypot(ax, ay, az); ax /= al; ay /= al; az /= al
  const bx = n[1] * az - n[2] * ay, by = n[2] * ax - n[0] * az, bz = n[0] * ay - n[1] * ax
  const center = g.vert(cx, cy, cz, n[0], n[1], n[2], inner)
  const ring = []
  for (let s = 0; s < sides; s++) {
    const a = (s / sides) * TAU
    const ca = Math.cos(a) * radius, sa = Math.sin(a) * radius
    ring.push(g.vert(cx + ax * ca + bx * sa, cy + ay * ca + by * sa, cz + az * ca + bz * sa, n[0], n[1], n[2], outer))
  }
  // wound to face along n (geo.js: front when cross(b - a, c - a) points away
  // from the viewer)
  for (let s = 0; s < sides; s++) {
    const a = ring[s], b = ring[(s + 1) % sides]
    const p = i => [g.pos[i * 3], g.pos[i * 3 + 1], g.pos[i * 3 + 2]]
    const A = p(center), B = p(a), C = p(b)
    const cxp = (B[1] - A[1]) * (C[2] - A[2]) - (B[2] - A[2]) * (C[1] - A[1])
    const cyp = (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2])
    const czp = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0])
    if (cxp * n[0] + cyp * n[1] + czp * n[2] < 0) g.tri(center, a, b)
    else g.tri(center, b, a)
  }
}

// colours (linear-ish albedo, before the shader's light)
const BARK_OAK = { foot: [0.16, 0.13, 0.1], bark: [0.36, 0.3, 0.24] }
const BARK_BIRCH = { foot: [0.4, 0.38, 0.34], bark: [0.86, 0.84, 0.78], mark: [0.1, 0.09, 0.09] }
const BARK_PINE = { foot: [0.2, 0.15, 0.12], bark: [0.4, 0.27, 0.19], upper: [0.66, 0.38, 0.2] }
const BARK_SPRUCE = { foot: [0.15, 0.12, 0.1], bark: [0.31, 0.24, 0.19] }
const BARK_ELDER = { foot: [0.13, 0.11, 0.08], bark: [0.38, 0.33, 0.26] }
const MOSS = [0.2, 0.3, 0.09]
const WOOD_CUT = [0.62, 0.5, 0.34, 0]
const WOOD_HEART = [0.48, 0.34, 0.2, 0]

// foliage is brighter than real leaves' albedo on purpose - lit by the same
// dim sun as the terrain's textures, true-to-life leaf values read as black
// holes against the grass
const LEAF_OAK = { base: [0.14, 0.29, 0.08], top: [0.44, 0.62, 0.16], warm: [0.66, 0.7, 0.22] }
const LEAF_BIRCH = { base: [0.18, 0.3, 0.08], top: [0.6, 0.74, 0.22], warm: [0.82, 0.84, 0.3] }
const LEAF_PINE = { base: [0.14, 0.26, 0.12], top: [0.4, 0.56, 0.22], warm: [0.56, 0.64, 0.24] }
const LEAF_SPRUCE = { base: [0.07, 0.15, 0.11], top: [0.22, 0.38, 0.24], warm: [0.32, 0.46, 0.28] }
const LEAF_ELDER = { base: [0.12, 0.23, 0.06], top: [0.52, 0.64, 0.17], warm: [0.86, 0.78, 0.26] }
const LEAF_BUSH = { base: [0.1, 0.2, 0.06], top: [0.34, 0.52, 0.14], warm: [0.5, 0.6, 0.18] }

const sidesFor = (lod, n0, n1, n2) => (lod === 0 ? n0 : lod === 1 ? n1 : n2)
const detailFor = (lod, d0) => (lod === 0 ? d0 : 0)

// ── broadleaf: oak ─────────────────────────────────────────────────────────
// A thick trunk flaring into its roots, splitting into three or four limbs
// that spread wide, a broad uneven dome of clumps over them.
export function oakGeo(seed, lod = 0) {
  const r = rng(seed)
  const g = new Geo()
  const height = 10.5 + r() * 4
  const trunkH = height * (0.36 + r() * 0.08)
  const trunkR = 0.38 + r() * 0.12
  const lean = [(r() - 0.5) * 0.12, (r() - 0.5) * 0.12]
  const crownR = height * (0.4 + r() * 0.08)
  const crownY = height - crownR * 0.62
  const crown = { center: [lean[0] * trunkH * 1.4, crownY, lean[1] * trunkH * 1.4], radii: [crownR, crownR * 0.66, crownR * 0.94] }

  // the plan of the crown, lod-independent
  const limbs = 3 + Math.floor(r() * 2)
  const limbEnds = []
  for (let i = 0; i < limbs; i++) {
    const a = (i / limbs) * TAU + r() * 0.9
    const out = crownR * (0.45 + r() * 0.25)
    limbEnds.push([crown.center[0] + Math.cos(a) * out, crownY - crownR * (0.1 + r() * 0.2), crown.center[2] + Math.sin(a) * out])
  }
  const clumps = []
  const n = 8 + Math.floor(r() * 4)
  for (let i = 0; i < n; i++) {
    // spread over the upper and outer surface of the crown ellipsoid
    const a = r() * TAU
    const up = i === 0 ? 1 : 0.15 + r() * 0.85
    const side = Math.sqrt(1 - up * up)
    const k = 0.55 + r() * 0.35
    clumps.push({
      x: crown.center[0] + Math.cos(a) * side * crown.radii[0] * k,
      y: crownY + up * crown.radii[1] * k * 0.8 - 0.4,
      z: crown.center[2] + Math.sin(a) * side * crown.radii[2] * k,
      s: crownR * (0.4 + r() * 0.2),
      seed: (seed * 31 + i * 7) >>> 0,
    })
  }
  // clumps hung on the limb ends, lower - the crown's ragged underside
  for (const e of limbEnds) clumps.push({ x: e[0], y: e[1] + 0.3, z: e[2], s: crownR * (0.32 + r() * 0.12), seed: (seed * 17 + clumps.length * 13) >>> 0 })

  // trunk
  const sides = sidesFor(lod, 8, 6, 4)
  const tr = rng(seed + 5)
  bark(g, column(tr, -0.7, trunkH, trunkR * 1.05, trunkR * 0.72, lod === 2 ? 2 : lod === 1 ? 4 : 7, { lean, wobble: 0.3, flare: lod === 2 ? 0 : 0.7, flareH: 1.1 }),
    sides, BARK_OAK, { moss: { side: r(), upTo: 0.35, color: MOSS }, seed })
  if (lod < 2) {
    const top = [lean[0] * trunkH, trunkH - 0.3, lean[1] * trunkH]
    for (const e of limbEnds) bark(g, limbPath(top, e, trunkR * 0.55, trunkR * 0.22, lod === 0 ? 4 : 2), sidesFor(lod, 6, 4, 3), BARK_OAK, { seed: seed + 9 })
    if (lod === 0) {
      // root buttresses
      const roots = 4 + Math.floor(r() * 2)
      for (let i = 0; i < roots; i++) {
        const a = (i / roots) * TAU + r() * 0.5
        const len = trunkR * (2.4 + r() * 1.2)
        bark(g, [
          { x: Math.cos(a) * trunkR * 0.3, y: 0.55, z: Math.sin(a) * trunkR * 0.3, r: trunkR * 0.42 },
          { x: Math.cos(a) * len * 0.55, y: 0.12, z: Math.sin(a) * len * 0.55, r: trunkR * 0.26 },
          { x: Math.cos(a) * len, y: -0.35, z: Math.sin(a) * len, r: trunkR * 0.08 },
        ], 5, BARK_OAK, { seed: seed + 11 + i })
      }
    }
  }
  // crown
  const start = g.vertexCount, i0 = g.idx.length
  const use = lod === 2 ? clumps.filter((_, i) => i % 3 === 0) : clumps
  for (const c of use) {
    const s = lod === 2 ? c.s * 1.45 : c.s
    clump(g, c.x, c.y, c.z, s, s * 0.78, s, detailFor(lod, 1), lod === 0 ? 0.32 : 0.2, c.seed)
  }
  const out = g.nrm.slice(start * 3)
  shadeCrown(g, start, crown, { ...LEAF_OAK, under: 0.55 }, rng(seed + 3))
  shells(g, i0, start, out, shellsFor(lod, 1), 0.5)
  return { geo: g, height, trunkR, crownR }
}

// ── broadleaf: birch ───────────────────────────────────────────────────────
// Slender white trunk banded with black, a light airy crown of small clumps
// strung up the top half, leaning a little.
export function birchGeo(seed, lod = 0) {
  const r = rng(seed)
  const g = new Geo()
  const height = 9.5 + r() * 4
  const trunkR = 0.16 + r() * 0.06
  const lean = [(r() - 0.5) * 0.18, (r() - 0.5) * 0.18]
  const crownR = height * (0.22 + r() * 0.05)
  const crownY = height * 0.66
  const crown = { center: [lean[0] * height * 0.66, crownY, lean[1] * height * 0.66], radii: [crownR, height * 0.3, crownR] }
  const clumps = []
  const n = 7 + Math.floor(r() * 4)
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1)
    const y = height * (0.42 + t * 0.52)
    const a = r() * TAU
    const out = crownR * (0.35 + r() * 0.5) * (1 - t * 0.45)
    clumps.push({
      x: lean[0] * y + Math.cos(a) * out,
      y,
      z: lean[1] * y + Math.sin(a) * out,
      s: crownR * (0.42 + r() * 0.22) * (1 - t * 0.35),
      seed: (seed * 37 + i * 11) >>> 0,
    })
  }
  const r2 = rng(seed + 2)
  const marks = (t, s) => {
    // black lenticels in horizontal dashes, and the dark cracked foot
    if (t < 0.08) return 0.8
    const band = Math.sin(t * 61 + s * 3.1) > 0.82 ? 1 : 0
    return band * (0.55 + r2() * 0.45)
  }
  bark(g, column(rng(seed + 5), -0.5, height * 0.9, trunkR * 1.25, trunkR * 0.45, sidesFor(lod, 9, 5, 2), { lean, wobble: 0.18, flare: lod === 2 ? 0 : 0.5, flareH: 0.6 }),
    sidesFor(lod, 6, 5, 3), BARK_BIRCH, { marks: lod === 2 ? null : marks, seed })
  if (lod === 0) {
    // a few thin upswept branches
    for (let i = 0; i < 3; i++) {
      const c = clumps[2 + i * 2]
      if (!c) continue
      const y0 = c.y - 1.2
      bark(g, limbPath([lean[0] * y0, y0, lean[1] * y0], [c.x, c.y, c.z], trunkR * 0.4, trunkR * 0.15, 3), 4, BARK_BIRCH, { seed: seed + 20 + i })
    }
  }
  const start = g.vertexCount, i0 = g.idx.length
  const use = lod === 2 ? clumps.filter((_, i) => i % 3 === 1) : clumps
  for (const c of use) {
    const s = lod === 2 ? c.s * 1.5 : c.s
    clump(g, c.x, c.y, c.z, s, s * 0.85, s, detailFor(lod, 1), lod === 0 ? 0.38 : 0.22, c.seed)
  }
  const out = g.nrm.slice(start * 3)
  shadeCrown(g, start, crown, { ...LEAF_BIRCH, under: 0.5, bend: 0.5 }, rng(seed + 3))
  shells(g, i0, start, out, shellsFor(lod, 1), 0.4)
  return { geo: g, height, trunkR, crownR }
}

// ── conifer: pine ─────────────────────────────────────────────────────────
// Scots pine: a tall straight trunk, grey-brown at the foot and orange up
// high, bare for most of its height, an open flat-topped crown of clumps.
export function pineGeo(seed, lod = 0) {
  const r = rng(seed)
  const g = new Geo()
  const height = 15 + r() * 6
  const trunkR = 0.3 + r() * 0.08
  const lean = [(r() - 0.5) * 0.06, (r() - 0.5) * 0.06]
  const crownR = height * (0.19 + r() * 0.05)
  const crownY = height * 0.8
  const crown = { center: [lean[0] * crownY, crownY, lean[1] * crownY], radii: [crownR, height * 0.16, crownR] }
  const clumps = []
  // scattered through the crown's height rather than in tiers - tiers read
  // as a stack of plates
  const m = 8 + Math.floor(r() * 4)
  for (let i = 0; i < m; i++) {
    const t = r()
    const y = height * (0.64 + t * 0.26)
    const a = (i / m) * TAU * 1.7 + r() * 1.2
    const out = crownR * (0.25 + r() * 0.6) * (1 - t * 0.35)
    clumps.push({
      x: lean[0] * y + Math.cos(a) * out, y, z: lean[1] * y + Math.sin(a) * out,
      s: crownR * (0.44 + r() * 0.2) * (1 - t * 0.2), flat: 0.68 + r() * 0.14, seed: (seed * 41 + clumps.length * 19) >>> 0,
    })
  }
  clumps.push({ x: lean[0] * height * 0.95, y: height * 0.95, z: lean[1] * height * 0.95, s: crownR * 0.42, flat: 0.7, seed: seed * 43 + 5 })
  bark(g, column(rng(seed + 5), -0.6, height * 0.96, trunkR * 1.1, trunkR * 0.35, sidesFor(lod, 9, 5, 2), { lean, wobble: 0.22, flare: lod === 2 ? 0 : 0.45, flareH: 0.7 }),
    sidesFor(lod, 7, 5, 3), BARK_PINE, { seed })
  if (lod === 0) {
    // dead lower branch stubs - the bare trunk of a pine wood
    for (let i = 0; i < 4; i++) {
      const y = height * (0.35 + r() * 0.3)
      const a = r() * TAU
      bark(g, limbPath([lean[0] * y, y, lean[1] * y], [lean[0] * y + Math.cos(a) * 1.2, y + 0.3, lean[1] * y + Math.sin(a) * 1.2], 0.06, 0.02, 2), 3, BARK_SPRUCE, { seed: seed + 30 + i })
    }
    // limbs into the crown clumps
    for (let i = 0; i < clumps.length; i += 2) {
      const c = clumps[i]
      const y0 = c.y - 1.4
      bark(g, limbPath([lean[0] * y0, y0, lean[1] * y0], [c.x, c.y - 0.2, c.z], trunkR * 0.32, trunkR * 0.12, 3), 4, BARK_PINE, { seed: seed + 40 + i })
    }
  }
  const start = g.vertexCount, i0 = g.idx.length
  const use = lod === 2 ? clumps.filter((_, i) => i % 2 === 0) : clumps
  for (const c of use) {
    const s = lod === 2 ? c.s * 1.3 : c.s
    clump(g, c.x, c.y, c.z, s, s * c.flat, s, detailFor(lod, 1), lod === 0 ? 0.3 : 0.18, c.seed)
  }
  const out = g.nrm.slice(start * 3)
  shadeCrown(g, start, crown, { ...LEAF_PINE, under: 0.58, bend: 0.5 }, rng(seed + 3))
  shells(g, i0, start, out, shellsFor(lod, 1), 0.44)
  return { geo: g, height, trunkR, crownR }
}

// ── conifer: spruce ───────────────────────────────────────────────────────
// The classic dark cone: tiers of drooping skirts, ragged at the rim, from
// near the ground to a spike - its underside dark, its tips lighter.
export function spruceGeo(seed, lod = 0) {
  const r = rng(seed)
  const g = new Geo()
  const height = 12 + r() * 7
  const trunkR = 0.24 + r() * 0.08
  const baseR = height * (0.2 + r() * 0.05)
  const lean = [(r() - 0.5) * 0.04, (r() - 0.5) * 0.04]
  bark(g, column(rng(seed + 5), -0.6, height * 0.9, trunkR * 1.1, trunkR * 0.3, lod === 2 ? 2 : 4, { lean, wobble: 0.12, flare: lod === 2 ? 0 : 0.4, flareH: 0.5 }),
    sidesFor(lod, 6, 5, 3), BARK_SPRUCE, { seed })
  const tiersAll = 7 + Math.floor(r() * 3)
  // per tier, lod-independent: radius, height band, twist, rim jitter
  const plan = []
  const skirtFoot = height * (0.1 + r() * 0.06)
  for (let i = 0; i < tiersAll; i++) {
    const t = i / tiersAll
    const y0 = lerp(skirtFoot, height * 0.86, t)
    const y1 = y0 + height * (0.2 - t * 0.06)
    plan.push({ y0, y1, R: baseR * Math.pow(1 - t, 0.9) * (0.92 + r() * 0.16) + 0.25, rot: r() * TAU, jit: Array.from({ length: 16 }, () => r()) })
  }
  const keep = lod === 0 ? plan : lod === 1 ? plan.filter((_, i) => i % 2 === 0) : [plan[0], plan[Math.floor(tiersAll / 2)]]
  const n = lod === 0 ? 12 : lod === 1 ? 8 : 6
  const leafTop = LEAF_SPRUCE.top, leafBase = LEAF_SPRUCE.base
  const rc = rng(seed + 3)
  for (const tier of keep) {
    // lod 1 and 2 make up for the tiers they skip with taller ones
    const stretch = lod === 0 ? 1 : lod === 1 ? 1.5 : 2.6
    const y1 = tier.y0 + (tier.y1 - tier.y0) * stretch
    const cx = lean[0] * tier.y0, cz = lean[1] * tier.y0
    const apex = g.vert(lean[0] * y1, y1, lean[1] * y1, 0, 1, 0, [leafTop[0] * 0.9, leafTop[1] * 0.9, leafTop[2] * 0.9, 1])
    const inner = g.vert(cx, tier.y0 + (y1 - tier.y0) * 0.3, cz, 0, -1, 0, [leafBase[0] * 0.65, leafBase[1] * 0.65, leafBase[2] * 0.65, 1])
    const ring = []
    for (let j = 0; j < n; j++) {
      const a = (j / n) * TAU + tier.rot
      const rr = tier.R * (j % 2 ? 0.8 : 1) * (0.9 + tier.jit[j % 16] * 0.2)
      const droop = rr * 0.22
      const x = cx + Math.cos(a) * rr, z = cz + Math.sin(a) * rr, y = tier.y0 - droop
      // the skirt's top face: out and up
      const nx = Math.cos(a) * 0.62, ny = 0.78, nz = Math.sin(a) * 0.62
      const tip = j % 2 ? 0.75 : 1
      const k = (0.85 + rc() * 0.3) * tip
      ring.push(g.vert(x, y, z, nx, ny, nz, [leafTop[0] * k, leafTop[1] * k, leafTop[2] * k, 1]))
    }
    // a second ring of the same points facing down, darker - the underside
    const under = []
    for (let j = 0; j < n; j++) {
      const i = ring[j]
      const a = (j / n) * TAU + tier.rot
      under.push(g.vert(g.pos[i * 3], g.pos[i * 3 + 1], g.pos[i * 3 + 2], Math.cos(a) * 0.55, -0.83, Math.sin(a) * 0.55,
        [leafBase[0] * 0.95, leafBase[1] * 0.95, leafBase[2] * 0.95, 1]))
    }
    for (let j = 0; j < n; j++) {
      const j2 = (j + 1) % n
      g.tri(apex, ring[j], ring[j2])
      g.tri(inner, under[j2], under[j])
    }
    // the skirt's leaf shell (see shells) - its top again, out along its normals
    for (let L = 1, levels = shellsFor(lod, 1); L <= levels; L++) {
      const d = 0.34 * L / levels
      const lift = i => g.vert(g.pos[i * 3] + g.nrm[i * 3] * d, g.pos[i * 3 + 1] + g.nrm[i * 3 + 1] * d, g.pos[i * 3 + 2] + g.nrm[i * 3 + 2] * d,
        g.nrm[i * 3], g.nrm[i * 3 + 1], g.nrm[i * 3 + 2], [g.col[i * 4], g.col[i * 4 + 1], g.col[i * 4 + 2], 1 + L / levels])
      const a2 = lift(apex), r2 = ring.map(lift)
      for (let j = 0; j < n; j++) g.tri(a2, r2[j], r2[(j + 1) % n])
    }
    // the drooping ends of the boughs: a fringe hanging off the rim, out and
    // down - a leaf shell too (cut from the crown's picture, gone without
    // one), thinning out toward its foot, so a tier's edge is ragged needles
    // and its flat underside hides behind it
    if (lod < 2) {
      const hang = (y1 - tier.y0) * 0.3 + 0.3
      const top = [], foot = []
      for (let j = 0; j < n; j++) {
        const i = ring[j]
        const a = (j / n) * TAU + tier.rot
        const nx = Math.cos(a) * 0.96, ny = -0.28, nz = Math.sin(a) * 0.96
        const px = g.pos[i * 3], py = g.pos[i * 3 + 1], pz = g.pos[i * 3 + 2]
        const c = [g.col[i * 4], g.col[i * 4 + 1], g.col[i * 4 + 2]]
        top.push(g.vert(px + nx * 0.14, py + 0.08, pz + nz * 0.14, nx, ny, nz, [c[0], c[1], c[2], 1.3]))
        foot.push(g.vert(cx + (px - cx) * 0.9, py - hang, cz + (pz - cz) * 0.9, nx, ny, nz, [c[0] * 0.8, c[1] * 0.8, c[2] * 0.8, 2]))
      }
      for (let j = 0; j < n; j++) {
        const j2 = (j + 1) % n
        g.tri(top[j], foot[j], foot[j2])
        g.tri(top[j], foot[j2], top[j2])
      }
    }
  }
  return { geo: g, height, trunkR, crownR: baseR }
}

// ── the ancient tree ──────────────────────────────────────────────────────
// A giant, three or four times anything near it: a trunk you could not reach
// round, roots like walls running out over the ground, great limbs, a crown
// thirty metres across catching the light above the rest of the wood.
export function elderGeo(seed, lod = 0) {
  const r = rng(seed)
  const g = new Geo()
  const height = 30 + r() * 8
  const trunkR = 2.1 + r() * 0.6
  const trunkH = height * 0.42
  const crownR = height * (0.45 + r() * 0.06)
  const crownY = height - crownR * 0.55
  const crown = { center: [0, crownY, 0], radii: [crownR, crownR * 0.58, crownR] }
  bark(g, column(rng(seed + 5), -1.2, trunkH, trunkR * 1.15, trunkR * 0.7, sidesFor(lod, 9, 5, 3), { wobble: 0.9, flare: lod === 2 ? 0.3 : 0.9, flareH: 3.5 }),
    sidesFor(lod, 12, 8, 5), BARK_ELDER, { moss: { side: r(), upTo: 0.55, color: MOSS }, seed })
  const limbs = 5 + Math.floor(r() * 2)
  const limbEnds = []
  for (let i = 0; i < limbs; i++) {
    const a = (i / limbs) * TAU + r() * 0.6
    const out = crownR * (0.5 + r() * 0.22)
    limbEnds.push([Math.cos(a) * out, crownY - crownR * (0.05 + r() * 0.2), Math.sin(a) * out])
  }
  if (lod < 2) {
    const top = [0, trunkH - 1, 0]
    for (const e of limbEnds) bark(g, limbPath(top, e, trunkR * 0.48, trunkR * 0.16, lod === 0 ? 5 : 3), sidesFor(lod, 8, 5, 3), BARK_ELDER, { seed: seed + 50 })
    const roots = lod === 0 ? 7 : 4
    for (let i = 0; i < roots; i++) {
      const a = (i / roots) * TAU + r() * 0.4
      const len = trunkR * (3.2 + r() * 1.8)
      bark(g, [
        { x: Math.cos(a) * trunkR * 0.4, y: 2.2, z: Math.sin(a) * trunkR * 0.4, r: trunkR * 0.55 },
        { x: Math.cos(a) * len * 0.5, y: 0.6, z: Math.sin(a) * len * 0.5, r: trunkR * 0.34 },
        { x: Math.cos(a + 0.2) * len, y: -0.6, z: Math.sin(a + 0.2) * len, r: trunkR * 0.1 },
      ], sidesFor(lod, 6, 4, 3), BARK_ELDER, { moss: { side: 0, upTo: 1, color: MOSS }, seed: seed + 60 + i })
    }
  }
  const clumps = []
  const n = 14 + Math.floor(r() * 5)
  for (let i = 0; i < n; i++) {
    const a = r() * TAU
    const up = i < 2 ? 0.9 : 0.1 + r() * 0.9
    const side = Math.sqrt(1 - up * up)
    const k = 0.5 + r() * 0.4
    clumps.push({
      x: Math.cos(a) * side * crownR * k, y: crownY + up * crown.radii[1] * k * 0.85, z: Math.sin(a) * side * crownR * k,
      s: crownR * (0.3 + r() * 0.14), seed: (seed * 53 + i * 23) >>> 0,
    })
  }
  for (const e of limbEnds) clumps.push({ x: e[0], y: e[1] + 0.8, z: e[2], s: crownR * 0.27, seed: (seed * 59 + clumps.length) >>> 0 })
  const start = g.vertexCount, i0 = g.idx.length
  const use = lod === 2 ? clumps.filter((_, i) => i % 2 === 0) : clumps
  for (const c of use) {
    const s = lod === 2 ? c.s * 1.25 : c.s
    clump(g, c.x, c.y, c.z, s, s * 0.72, s, lod === 0 ? 2 : lod === 1 ? 1 : 0, lod === 0 ? 0.26 : 0.18, c.seed)
  }
  const out = g.nrm.slice(start * 3)
  shadeCrown(g, start, crown, { ...LEAF_ELDER, under: 0.4 }, rng(seed + 3))
  shells(g, i0, start, out, shellsFor(lod, 1), 0.9)
  return { geo: g, height, trunkR, crownR }
}

// ── undergrowth ───────────────────────────────────────────────────────────

/** A shrub: a few clumps hugging the ground. */
export function bushGeo(seed, lod = 0) {
  const r = rng(seed)
  const g = new Geo()
  const w = 1.0 + r() * 1.1
  const h = 0.8 + r() * 0.9
  const crown = { center: [0, h * 0.45, 0], radii: [w, h * 0.6, w] }
  const n = 3 + Math.floor(r() * 3)
  const start = g.vertexCount, i0 = g.idx.length
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU + r()
    const out = w * (0.2 + r() * 0.45)
    const s = w * (0.45 + r() * 0.25)
    clump(g, Math.cos(a) * out, h * (0.3 + r() * 0.3), Math.sin(a) * out, s, s * (0.7 + r() * 0.2), s, lod === 0 ? 1 : 0, 0.34, (seed * 61 + i) >>> 0)
  }
  // berries on some - a few bright specks
  const berry = r() < 0.3 ? (r() < 0.5 ? [0.55, 0.06, 0.06] : [0.12, 0.12, 0.42]) : null
  const out = g.nrm.slice(start * 3)
  shadeCrown(g, start, crown, { ...LEAF_BUSH, under: 0.45, bend: 0.55 }, rng(seed + 3))
  if (berry) {
    const rb = rng(seed + 9)
    for (let i = start; i < g.vertexCount; i++) if (rb() < 0.06 && g.nrm[i * 3 + 1] > -0.2) {
      g.col[i * 4] = berry[0]; g.col[i * 4 + 1] = berry[1]; g.col[i * 4 + 2] = berry[2]
    }
  }
  shells(g, i0, start, out, shellsFor(lod, 2), 0.2)
  return { geo: g, height: h * 1.2, trunkR: 0, crownR: w }
}

/** A fern: arching fronds round a crown, each a tapering strip. Two-sided. */
export function fernGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const n = 7 + Math.floor(r() * 4)
  const L = 0.8 + r() * 0.6
  const base = [0.08, 0.2, 0.05], tip = [0.28, 0.48, 0.12]
  for (let f = 0; f < n; f++) {
    const a = (f / n) * TAU + (r() - 0.5) * 0.5
    const len = L * (0.75 + r() * 0.4)
    const rise = 0.35 + r() * 0.35
    const ca = Math.cos(a), sa = Math.sin(a)
    const px = -sa, pz = ca
    const segs = 4
    let prevL = -1, prevR = -1
    for (let s = 0; s <= segs; s++) {
      const t = s / segs
      const d = len * t
      const y = 0.05 + rise * Math.sin(Math.PI * t * 0.85) * (1 - t * 0.25) - t * t * 0.15
      const w = len * 0.16 * Math.pow(Math.sin(Math.PI * Math.min(1, t * 1.05 + 0.04)), 0.7)
      const c = mixColor(base, tip, t)
      const k = 0.85 + r() * 0.3
      const col = [c[0] * k, c[1] * k, c[2] * k, 1]
      // normal: up, tipped out along the frond as it falls
      const ny = 1 - t * 0.4, no = t * 0.5
      const nl = Math.hypot(no, ny)
      const L1 = g.vert(ca * d + px * w, y, sa * d + pz * w, ca * no / nl, ny / nl, sa * no / nl, col)
      const R1 = g.vert(ca * d - px * w, y, sa * d - pz * w, ca * no / nl, ny / nl, sa * no / nl, col)
      if (prevL >= 0) { g.tri(prevL, L1, prevR); g.tri(prevR, L1, R1) }
      prevL = L1; prevR = R1
    }
  }
  return { geo: g, height: 0.9, trunkR: 0, crownR: L }
}

/** A fallen trunk lying along x, mossy on top, sawn-light at both ends. */
export function logGeo(seed, lod = 0) {
  const r = rng(seed)
  const g = new Geo()
  const len = 4 + r() * 4
  const rad = 0.3 + r() * 0.22
  const path = []
  const rings = lod === 0 ? 5 : 3
  const bend = (r() - 0.5) * 0.6
  for (let i = 0; i < rings; i++) {
    const t = i / (rings - 1)
    path.push({ x: lerp(-len / 2, len / 2, t), y: rad * 0.82, z: Math.sin(t * Math.PI) * bend, r: rad * (1 - t * 0.18) })
  }
  bark(g, path, lod === 0 ? 8 : 5, BARK_OAK, { moss: { side: 0, upTo: 2, color: [0.22, 0.34, 0.1] }, seed })
  // the sawn ends
  disc(g, path[0].x, path[0].y, path[0].z, [-1, 0, 0], path[0].r, lod === 0 ? 8 : 5, WOOD_CUT, WOOD_HEART)
  const e = path[rings - 1]
  disc(g, e.x, e.y, e.z, [1, 0, 0], e.r, lod === 0 ? 8 : 5, WOOD_CUT, WOOD_HEART)
  if (lod === 0) {
    // a broken branch or two
    for (let i = 0; i < 2; i++) {
      const p = path[1 + i * 2] ?? path[1]
      const a = r() * Math.PI
      bark(g, limbPath([p.x, p.y + rad * 0.5, p.z], [p.x + (r() - 0.5) * 0.6, p.y + 0.9 + r() * 0.5, p.z + Math.cos(a) * 0.7], rad * 0.3, rad * 0.08, 2), 4, BARK_OAK, { seed: seed + 3 + i })
    }
  }
  return { geo: g, height: rad * 2, trunkR: rad, length: len, crownR: len / 2 }
}

/** A stump: a short flared trunk, its sawn top light with rings. */
export function stumpGeo(seed, lod = 0) {
  const r = rng(seed)
  const g = new Geo()
  const h = 0.5 + r() * 0.5
  const rad = 0.38 + r() * 0.25
  bark(g, column(r, -0.4, h, rad * 1.2, rad, 3, { wobble: 0.04, flare: 0.9, flareH: 0.45 }), lod === 0 ? 8 : 5, BARK_OAK,
    { moss: { side: r(), upTo: 0.9, color: MOSS }, seed })
  disc(g, 0, h, 0, [0, 1, 0], rad, lod === 0 ? 8 : 5, WOOD_CUT, WOOD_HEART)
  return { geo: g, height: h, trunkR: rad, crownR: rad }
}
