// ── Crag shapes ──────────────────────────────────────────────────────────
//
// The rock formations of crags.js - mesas, buttes, natural arches, spires and
// slot canyons with a stone bridge over them - as SIGNED DISTANCE FIELDS: a
// function that says, for any point, how far it is outside the rock
// (negative inside). The mesher (cragmesh.js) walks a grid of it and lays a
// surface where it crosses zero, so a formation can have what a height map
// never can: sheer walls, ledges that overhang, a tunnel through it.
//
// Pure maths with no imports, on purpose: the worker that meshes a formation
// (cragworker.js) runs this same file, and a game server could ask it too.
// Everything about a formation's shape is in its spec, made by makeSpec()
// from a seed - the same seed gives the same rock on every machine.
//
// THE PARTS OF A WALL (cragField):
//   footprint   the outline, per kind - lobes smoothly joined, warped by noise
//   lean        walls narrow a little toward the top
//   strata      the rock is laid in beds a few metres thick, each standing out
//               or sunk back by its own amount - hard beds make ledges, soft
//               ones overhangs, and a bed comes and goes along the wall
//   gullies     vertical grooves where water has run down the face
//   blocks      3D noise, so the faces break into chunks rather than sheets
//   talus       the foot flares out into a scree skirt that meets the ground
//   lip         the turf on top hangs a little over the edge
// and per kind: a spire tapers to a point with fluted sides, an arch has a
// tunnel through it down to the ground, a canyon has a winding channel cut
// through it with a natural bridge left across it.

// ── noise ─────────────────────────────────────────────────────────────────
function ihash(x, y, z, seed) {
  let h = (seed * 1597334677 + x * 374761393 + y * 668265263 + z * 2147483647) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  h = Math.imul(h ^ (h >>> 16), 2246822519)
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296
}

export function hash1(i, seed) { return ihash(i, 0, 0, seed) }

const sm = t => t * t * (3 - 2 * t)

export function vn2(x, z, seed) {
  const ix = Math.floor(x), iz = Math.floor(z)
  const fx = sm(x - ix), fz = sm(z - iz)
  const a = ihash(ix, iz, 0, seed), b = ihash(ix + 1, iz, 0, seed)
  const c = ihash(ix, iz + 1, 0, seed), d = ihash(ix + 1, iz + 1, 0, seed)
  return a + (b - a) * fx + (c - a) * fz + (a - b - c + d) * fx * fz
}

export function vn3(x, y, z, seed) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z)
  const fx = sm(x - ix), fy = sm(y - iy), fz = sm(z - iz)
  const h000 = ihash(ix, iy, iz, seed),     h100 = ihash(ix + 1, iy, iz, seed)
  const h010 = ihash(ix, iy + 1, iz, seed), h110 = ihash(ix + 1, iy + 1, iz, seed)
  const h001 = ihash(ix, iy, iz + 1, seed), h101 = ihash(ix + 1, iy, iz + 1, seed)
  const h011 = ihash(ix, iy + 1, iz + 1, seed), h111 = ihash(ix + 1, iy + 1, iz + 1, seed)
  const x00 = h000 + (h100 - h000) * fx, x10 = h010 + (h110 - h010) * fx
  const x01 = h001 + (h101 - h001) * fx, x11 = h011 + (h111 - h011) * fx
  const y0 = x00 + (x10 - x00) * fy, y1 = x01 + (x11 - x01) * fy
  return y0 + (y1 - y0) * fz
}

// cellular noise: distance to the nearest and second-nearest feature point,
// and the nearest one's id (0..1)
function cell2(x, z, seed) {
  const ix = Math.floor(x), iz = Math.floor(z)
  let f1 = 9, f2 = 9, id = 0
  for (let dz = -1; dz <= 1; dz++)
    for (let dx = -1; dx <= 1; dx++) {
      const cx = ix + dx, cz = iz + dz
      const px = cx + ihash(cx, cz, 1, seed) - x, pz = cz + ihash(cx, cz, 2, seed) - z
      const d = px * px + pz * pz
      if (d < f1) { f2 = f1; f1 = d; id = ihash(cx, cz, 3, seed) } else if (d < f2) f2 = d
    }
  return [Math.sqrt(f1), Math.sqrt(f2), id]
}

const clamp01 = x => x < 0 ? 0 : x > 1 ? 1 : x
const smoothstep = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t) }

// polynomial smooth min / max - k is how far (metres) the blend reaches
function smin(a, b, k) {
  const h = clamp01(0.5 + 0.5 * (b - a) / k)
  return b + (a - b) * h - k * h * (1 - h)
}
function smax(a, b, k) { return -smin(-a, -b, k) }

// ── kinds ─────────────────────────────────────────────────────────────────
// How often each is drawn, and the bounding radius it may reach (placement
// keeps every formation's whole footprint, scree and all, inside that).
export const CRAG_KINDS = ['mesa', 'butte', 'arch', 'spire', 'canyon']
const KIND_PICK = [['mesa', 26], ['butte', 18], ['arch', 22], ['spire', 8], ['canyon', 26]]
const KIND_TOTAL = KIND_PICK.reduce((s, k) => s + k[1], 0)

export function pickKind(r) {
  let roll = r * KIND_TOTAL
  for (const [k, w] of KIND_PICK) { roll -= w; if (roll < 0) return k }
  return 'mesa'
}

/**
 * A formation's whole shape from its kind and seed. `x, z` is its centre,
 * `ground` the ground height there (a reference the tops are set from).
 * Returns the spec cragField reads; `R` is the bounding radius (the scree
 * included) and `top` the highest the rock gets. `scale` shrinks it across
 * (not so much in height) to fit a tighter spot.
 */
export function makeSpec(kind, seed, x, z, ground, scale = 1) {
  const r = i => hash1(i, seed)
  const yaw = r(1) * Math.PI * 2
  const f = {
    kind, seed, x, z, yaw, c: Math.cos(yaw), s: Math.sin(yaw), ground,
    warp: 14 + r(2) * 16,
    lean: 0.5 + r(3) * 2,
    layerH: 3.2 + r(4) * 3.0,
    strataAmp: 0.9 + r(5) * 0.9,
    strataWarp: 2 + r(6) * 5,
    strataBase: r(7) * 10,
    gully: 1.0 + r(8) * 1.6,
    rough: 0.9 + r(9) * 0.7,
    // each bed split into blocks by vertical joints: how big, how far one
    // stands out from the next, how deep the joint between them
    blockSize: 6 + r(90) * 6,
    blockAmp: 0.6 + r(91) * 0.8,
    jointDepth: 0.7 + r(92) * 0.7,
    // the skirt meets the ground at 45 degrees or steeper (talusH >= talus) -
    // a shallower one ran in and out of the ground in thin slivers
    talus: 3 + r(10) * 2.5,
    talusH: 4 + r(11) * 2,
    lip: 0.5 + r(12) * 0.8,
    topBump: 1.5 + r(13) * 2.5,
    kTop: 0.8,
    warpF: 0.016,
    strataF: 0.035,
    strataEven: 1,
    lobes: [],
    // bites out of the outline - bays between headlands
    bays: [],
  }
  let H, R
  const k = scale
  if (kind === 'mesa' || kind === 'butte' || kind === 'canyon') {
    // the outline: a few overlapping lobes, one big, the rest set round it
    const big = (kind === 'butte' ? 16 + r(20) * 9 : kind === 'canyon' ? 25 + r(20) * 7 : 30 + r(20) * 18) * k
    const n = kind === 'butte' ? 2 + (r(21) * 2 | 0) : 3 + (r(21) * 3 | 0)
    f.lobes.push({ u: 0, v: 0, r: big })
    for (let i = 0; i < n; i++) {
      const a = r(30 + i) * Math.PI * 2
      const reach = big * (0.45 + r(40 + i) * 0.45)
      const lr = big * (0.35 + r(50 + i) * 0.4)
      // a canyon's plateau is long: its lobes string out along u
      const su = kind === 'canyon' ? 2.1 : 1
      f.lobes.push({ u: Math.cos(a) * reach * su, v: Math.sin(a) * reach * (kind === 'canyon' ? 0.55 : 1), r: lr })
    }
    // two or three bays bitten into the edge, so the outline has headlands
    const nb = 2 + (r(80) * 2 | 0)
    for (let i = 0; i < nb; i++) {
      const a = r(81 + i) * Math.PI * 2
      f.bays.push({ u: Math.cos(a) * big * (kind === 'canyon' ? 2.0 : 1.05), v: Math.sin(a) * big * (kind === 'canyon' ? 0.75 : 1.05), r: big * (0.28 + r(85 + i) * 0.22) })
    }
    if (kind === 'canyon') {
      // and two more out at the ends, so the channel has walls all the way
      f.lobes.push({ u: big * 1.35, v: (r(60) - 0.5) * 12 * k, r: big * 0.8 })
      f.lobes.push({ u: -big * 1.35, v: (r(61) - 0.5) * 12 * k, r: big * 0.8 })
    }
    H = (kind === 'butte' ? 34 + r(22) * 26 : kind === 'canyon' ? 30 + r(22) * 16 : 34 + r(22) * 26) * (0.8 + 0.2 * k)
    let ext = 0
    for (const l of f.lobes) ext = Math.max(ext, Math.hypot(l.u, l.v) + l.r)
    R = ext + f.warp * 0.5 + f.talus + 4
    f.dome = kind === 'butte' ? 2 : 3 + r(23) * 3
    if (kind === 'butte') {
      // a butte is small: its outline wanders over a shorter run, and its
      // beds change round it rather than standing out evenly all round
      f.warpF = 0.032
      f.warp *= 0.7
      f.strataF = 0.075
      f.strataEven = 0.45
    }
    f.dR = ext
    if (kind === 'canyon') {
      // the channel winds along the plateau's length...
      f.cA = 4 + r(70) * 7
      f.cK = 0.018 + r(71) * 0.02
      f.cP = r(72) * 6.28
      f.cW = 5.5 + r(73) * 3.5        // half-width at the floor
      f.cFlare = 0.12 + r(74) * 0.14  // and wider by this per metre up
      // ...and a bridge of rock is left across it somewhere along the middle
      f.bU = (r(75) - 0.5) * big * 0.9
      f.bW = 4.5 + r(76) * 3
      f.bThick = 6 + r(77) * 4
      f.bArch = 4 + r(78) * 4
    }
  } else if (kind === 'arch') {
    // a long fin of rock with an opening through it down to the ground
    const L = (60 + r(20) * 40) * k
    const W = (9 + r(21) * 6) * (0.75 + 0.25 * k)
    f.L = L; f.W = W
    f.lobes.push({ u: -L * 0.42, v: (r(22) - 0.5) * 6, r: W * (0.75 + r(23) * 0.4) })
    f.lobes.push({ u: L * 0.42, v: (r(24) - 0.5) * 6, r: W * (0.75 + r(25) * 0.4) })
    H = (26 + r(26) * 14) * (0.8 + 0.2 * k)
    f.archU = (r(27) - 0.5) * L * 0.25
    f.archW = (9 + r(28) * 7) * (0.7 + 0.3 * k)
    f.archH = H * (0.55 + r(29) * 0.13)
    f.dome = 1.5
    f.dR = L * 0.5 + W
    f.warp *= 0.55
    R = L * 0.5 + W * 1.3 + f.talus + 6
  } else {
    // spire: a fluted pinnacle, no turf on top
    const R0 = (15 + r(20) * 12) * (0.75 + 0.25 * k)
    H = (48 + r(21) * 36) * (0.8 + 0.2 * k)
    f.R0 = R0
    f.taper = 0.8 + r(22) * 0.6
    f.flutes = 5 + (r(23) * 5 | 0)
    f.flute = 1.2 + r(24) * 1.4
    f.dome = 0
    f.topBump = 0
    f.lip = 0
    f.dR = R0
    R = R0 + f.warp * 0.5 + f.talus + 4
  }
  f.H = H
  f.top = ground + H
  f.R = R
  return f
}

// ── the field ─────────────────────────────────────────────────────────────

// local frame: u along the formation's yaw, v across it
function toLocal(f, x, z) {
  const dx = x - f.x, dz = z - f.z
  return [dx * f.c + dz * f.s, -dx * f.s + dz * f.c]
}

// rock walls thinner than this between a cut and the outside are taken away
const THIN = 8

function lobesDist(f, u, v) {
  let d = Infinity
  for (const l of f.lobes) {
    const dl = Math.hypot(u - l.u, v - l.v) - l.r
    d = d === Infinity ? dl : smin(d, dl, 12)
  }
  const body = d
  for (const b of f.bays) {
    const db = Math.hypot(u - b.u, v - b.v) - b.r
    d = smax(d, -db, 7)
    // a bay that stops just short of the edge would leave a skin of rock
    // round a hollow - any wall under THIN thick between the bay and the
    // outside goes, so the bay opens out
    d = Math.max(d, (body - db + THIN) * 0.5)
  }
  return d
}

// world height of the turf on top at (u, v)
function topAt(f, wu, wv) {
  if (f.kind === 'spire') return f.top
  const rr = (wu * wu + wv * wv) / (f.dR * f.dR)
  return f.top + f.dome * (1 - Math.min(1, rr)) + (vn2(wu * 0.03, wv * 0.03, f.seed + 3) - 0.5) * f.topBump
    + (vn2(wu * 0.09, wv * 0.09, f.seed + 4) - 0.5) * f.topBump * 0.35
}

function layerOffset(f, i, wu, wv) {
  // part the same all round the bed, part changing round it - on a small
  // rock the change comes quicker, or every bed rings it like a tyre
  const q = f.strataF
  return (hash1(i, f.seed + 17) - 0.5) * 2 * f.strataAmp * f.strataEven
    + (vn2(wu * q + i * 3.1, wv * q, f.seed + 11) - 0.5) * f.strataAmp * 2.2
}

/** The bed coordinate at world height y: its whole part names the bed. */
export function strataCoord(f, y, wu, wv) {
  const wy = y + (vn2(wu * 0.02, wv * 0.02, f.seed + 9) - 0.5) * f.strataWarp
  return (wy - f.strataBase) / f.layerH
}

// a bed's blocks: each its own amount out or in, a joint between them
function bedBlocks(f, i, wu, wv) {
  const s = f.blockSize
  const [f1, f2, id] = cell2(wu / s + i * 0.37, wv / s - i * 0.53, f.seed + 31 + i)
  return (id - 0.5) * 2 * f.blockAmp + (1 - smoothstep(0, 0.2, f2 - f1)) * f.jointDepth
}

function strata(f, y, wu, wv) {
  const q = strataCoord(f, y, wu, wv)
  const i = Math.floor(q), fr = q - i
  const a = layerOffset(f, i, wu, wv) + bedBlocks(f, i, wu, wv)
  const t = smoothstep(0.86, 1.0, fr)
  if (t <= 0) return a
  const b = layerOffset(f, i + 1, wu, wv) + bedBlocks(f, i + 1, wu, wv)
  return a + (b - a) * t
}

/**
 * Everything about the vertical line through world (x, z) that does not
 * depend on height - the mesher works out one per grid column and reuses it
 * all the way up. `ground(x, z)` is the drawn ground height.
 */
export function cragColumn(f, ground, x, z) {
  const [u, v] = toLocal(f, x, z)
  const wa = f.warp
  const wf = f.warpF
  const wu = u + (vn2(u * wf + 3.7, v * wf, f.seed + 1) - 0.5) * wa
  const wv = v + (vn2(u * wf, v * wf + 8.3, f.seed + 2) - 0.5) * wa
  const g = ground(x, z)
  const top = topAt(f, wu, wv)
  let base = 0
  if (f.kind === 'arch') {
    const fin = Math.hypot(Math.max(Math.abs(wu) - f.L * 0.5, 0), wv) - f.W * 0.5
    base = smin(fin, lobesDist(f, wu, wv), 8)
  } else if (f.kind !== 'spire') {
    base = lobesDist(f, wu, wv)
  }
  // the nearest the rock can come to this column, whatever the height: its
  // outline less everything that can push a wall outward
  const reach = f.kind === 'spire' ? Math.hypot(wu, wv) - f.R0 - 1.2 - f.flute * 1.4 : base
  const near = reach - f.talus - f.lip - f.strataAmp * 2.4 - f.blockAmp - f.rough * 0.75 - 1.5
  return { u, v, wu, wv, g, top, base, near, th: Math.atan2(wv, wu), r: Math.hypot(wu, wv) }
}

/** cragField at a column already worked out (cragColumn). */
export function cragPoint(f, col, x, y, z, out) {
  const { u, wu, wv, g, top } = col
  const hg = y - g
  const span = Math.max(4, top - g)
  const t = clamp01(hg / span)

  let d2
  if (f.kind === 'spire') {
    const rr = f.R0 * Math.pow(1 - t, f.taper) + 1.2
    d2 = col.r - rr
    d2 += f.flute * Math.cos(col.th * f.flutes + vn2(y * 0.03, col.th, f.seed + 5) * 3) * (0.4 + t)
  } else {
    d2 = col.base
  }
  d2 += t * f.lean
  d2 += strata(f, y, wu, wv)
  // gullies - grooves stretched up the face
  const gn = vn3(wu * 0.07, y * 0.012, wv * 0.07, f.seed + 6)
  d2 += f.gully * smoothstep(0.72, 1.0, 1 - Math.abs(gn * 2 - 1))
  // blocks
  d2 += (vn3(x * 0.11, y * 0.11, z * 0.11, f.seed + 7) - 0.5) * f.rough
      + (vn3(x * 0.29, y * 0.29, z * 0.29, f.seed + 8) - 0.5) * f.rough * 0.45
  // the scree skirt at the foot, and the turf's lip over the edge
  const foot = Math.exp(-Math.max(hg, 0) / f.talusH)
  d2 -= f.talus * foot
  // rubble on the skirt, but not where it meets the ground
  d2 += (vn3(x * 0.25, y * 0.25, z * 0.25, f.seed + 15) - 0.5) * 1.6 * foot * smoothstep(0.5, 2.5, hg)
  if (f.lip > 0) d2 -= f.lip * smoothstep(top - 2.6, top - 0.5, y)

  let d = f.kind === 'spire' ? smax(d2, y - top, 4) : smax(d2, y - top, f.kTop)

  if (f.kind === 'arch') {
    // the opening, its foot on the ground, its sides rough
    const ex = (u - f.archU) / f.archW, ey = hg / f.archH
    let dt = (Math.hypot(ex, ey) - 1) * Math.min(f.archW, f.archH)
    dt += (vn3(x * 0.12, y * 0.12, z * 0.12, f.seed + 12) - 0.5) * 2.6
    d = smax(d, -dt, 2.5)
  } else if (f.kind === 'canyon') {
    const m = f.cA * Math.sin(wu * f.cK + f.cP) + f.cA * 0.4 * Math.sin(wu * f.cK * 2.3 + 1.7)
    let dc = Math.abs(wv - m) - (f.cW + Math.max(hg, 0) * f.cFlare)
    dc += (vn3(x * 0.08, y * 0.05, z * 0.08, f.seed + 13) - 0.5) * 3.2
    // the bridge: a band of the channel, above its arched underside, left as rock
    const across = (wv - m) / (f.cW + span * f.cFlare)
    const under = top - f.bThick - f.bArch * (1 - Math.min(1, across * across))
    const band = Math.abs(wu - f.bU) - f.bW - (vn2(y * 0.1, wv * 0.1, f.seed + 14) - 0.5) * 2.5
    const bridge = Math.max(band, under - y)
    dc = smax(dc, -bridge, 1.5)
    const body = d
    d = smax(d, -dc, 2.5)
    // where the channel wanders near the outside, the wall between is a fin -
    // take it away whole
    d = Math.max(d, (body - dc + THIN) * 0.5)
  }

  if (out) {
    out.belowTop = top - y
    out.aboveGround = hg
    out.strata = strataCoord(f, y, wu, wv)
  }
  return d
}

/**
 * Signed distance (metres, negative inside the rock) at world (x, y, z).
 * `ground(x, z)` is the drawn ground height there. Also fills `out` (if
 * given) with what the mesher bakes into each vertex: how far below the turf
 * on top, how far above the ground, and the bed coordinate.
 */
export function cragField(f, ground, x, y, z, out) {
  return cragPoint(f, cragColumn(f, ground, x, z), x, y, z, out)
}

/** Axis-aligned world bounds of a formation: [x0, x1, z0, z1]. */
export function specBounds(f) {
  return [f.x - f.R, f.x + f.R, f.z - f.R, f.z + f.R]
}
