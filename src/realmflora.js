import { Matrix } from '@babylonjs/core'
import { Geo, mixColor, rng } from './geo'
import { BED_COLORS } from './realms'

// ── The realms' props, as geometry ─────────────────────────────────────────
//
// Every builder takes a seed (and sometimes a variant) and returns a Geo
// standing on y = 0 at the origin - { geo, height, radius, boxes } - for
// realmprops.js to instance, or to fold into a landmark. `boxes` are its
// colliders in its own space: { x, y, z, w, h, d, yaw }.
//
// Vertex colour, as everywhere in this package: rgb the albedo, alpha the
// prop shader's glow mask (materials.js) - or, for the plants drawn with the
// forest's shader (foliage.js), the leaf mask: 1 leaf (flutters in the
// wind, the sun shines through it), 0 wood.

const TAU = Math.PI * 2
const lerp = (a, b, t) => a + (b - a) * t
const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v)

// a triangle turned to face away from (cx, cy, cz) - Babylon draws (a, b, c)'s
// front when cross(c - a, b - a) points at the viewer (geo.js facet())
function triOut(g, a, b, c, cx, cy, cz) {
  const P = i => [g.pos[i * 3], g.pos[i * 3 + 1], g.pos[i * 3 + 2]]
  const A = P(a), B = P(b), C = P(c)
  const ux = C[0] - A[0], uy = C[1] - A[1], uz = C[2] - A[2]
  const vx = B[0] - A[0], vy = B[1] - A[1], vz = B[2] - A[2]
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
  if (nx * (A[0] - cx) + ny * (A[1] - cy) + nz * (A[2] - cz) >= 0) g.tri(a, b, c)
  else g.tri(a, c, b)
}

// a fan of triangles from a centre vertex round a ring, facing `up` (+1 up, -1 down)
function fan(g, center, ring, up = 1) {
  const cy = g.pos[center * 3 + 1] - up
  for (let i = 0; i < ring.length; i++) triOut(g, center, ring[i], ring[(i + 1) % ring.length], g.pos[center * 3], cy, g.pos[center * 3 + 2])
}

// a small closed leaf: a flattened octahedron, 6 vertices - lianas and vines
// carry hundreds of them
function leaf(g, x, y, z, size, color, yaw = 0, flat = 0.35) {
  const c = Math.cos(yaw), s = Math.sin(yaw)
  const L = size, W = size * 0.55, T = size * flat * 0.5
  const pts = [[L, 0, 0], [-L * 0.6, 0, 0], [0, T, 0], [0, -T, 0], [0, 0, W], [0, 0, -W]]
  const idx = pts.map(([px, py, pz]) => {
    const wx = px * c - pz * s, wz = px * s + pz * c
    const l = Math.hypot(px, py * 3, pz) || 1
    return g.vert(x + wx, y + py, z + wz, (px * c - pz * s) / l, py * 3 / l, (px * s + pz * c) / l, color)
  })
  const [a, b, up, dn, l, r] = idx
  for (const [p, q, t] of [[a, up, l], [l, up, b], [b, up, r], [r, up, a], [a, l, dn], [l, b, dn], [b, r, dn], [r, a, dn]]) triOut(g, p, q, t, x, y, z)
}

// a wandering path of points from a to b, sagging/bulging by `bow`
function strand(a, b, n, bow, wig, r) {
  const pts = []
  for (let i = 0; i <= n; i++) {
    const t = i / n
    const sag = Math.sin(t * Math.PI)
    pts.push({
      x: lerp(a[0], b[0], t) + Math.sin(t * 7 + wig) * 0.12 + bow[0] * sag,
      y: lerp(a[1], b[1], t) + bow[1] * sag,
      z: lerp(a[2], b[2], t) + Math.cos(t * 6 + wig) * 0.12 + bow[2] * sag,
      r,
    })
  }
  return pts
}

const VINE_STEM = [0.26, 0.28, 0.12, 0]
const VINE_LEAF = [0.24, 0.48, 0.12, 1]
const VINE_LEAF2 = [0.36, 0.6, 0.16, 1]

// ════════════════════════════════════════════════════════════════════════
// THE VINEWOOD TANGLE
// ════════════════════════════════════════════════════════════════════════

/**
 * Lianas for one forest tree (forest.js - drawn with its own material, so
 * they bend in the same wind): strands hanging from under its crown, leaves
 * along them, and a vine winding up the trunk. In the tree's own metres, from
 * its builder's info: height, crownR, trunkR.
 */
export function lianaGeo(seed, info, lod = 0) {
  const r = rng(seed)
  const g = new Geo()
  const { height, crownR, trunkR } = info
  const hy = Math.max(height * 0.42, height - crownR * 1.15)
  const rr = crownR * 0.55
  const n = lod === 0 ? 11 + Math.floor(r() * 5) : 6
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU + r() * 0.6
    const rad = rr * (0.6 + r() * 0.5)
    const top = [Math.cos(a) * rad, hy + 0.4 + r() * 0.8, Math.sin(a) * rad]
    const len = (hy - 0.4) * (0.45 + r() * 0.6)
    const bot = [top[0] * 1.05, Math.max(0.5, top[1] - len), top[2] * 1.05]
    const pts = strand(top, bot, lod === 0 ? 7 : 3, [Math.cos(a) * 0.4, -0.2, Math.sin(a) * 0.4], r() * 9, 0.065 + r() * 0.03)
    g.tube(pts, 3, VINE_STEM, { capEnd: false })
    if (lod === 0) {
      for (let k = 1; k < pts.length; k++) {
        const p = pts[k]
        leaf(g, p.x + (r() - 0.5) * 0.3, p.y, p.z + (r() - 0.5) * 0.3, 0.3 + r() * 0.14, k % 2 ? VINE_LEAF : VINE_LEAF2, r() * TAU)
      }
      // a tuft at the end
      leaf(g, bot[0], bot[1] - 0.1, bot[2], 0.4, VINE_LEAF2, r() * TAU)
    }
  }
  // the vine up the trunk
  if (lod === 0 && trunkR > 0.05) {
    const pts = []
    const turns = 2.5 + r() * 1.5, ph = r() * TAU
    for (let i = 0; i <= 24; i++) {
      const t = i / 24
      const a = ph + t * turns * TAU
      const rad = trunkR * (1.15 - t * 0.3) + 0.06
      pts.push({ x: Math.cos(a) * rad, y: -0.2 + t * hy, z: Math.sin(a) * rad, r: 0.06 })
      if (i % 2 === 0) leaf(g, Math.cos(a) * (rad + 0.12), -0.2 + t * hy, Math.sin(a) * (rad + 0.12), 0.24, VINE_LEAF, a)
    }
    g.tube(pts, 3, VINE_STEM, { capEnd: false })
  }
  return { geo: g, height, radius: rr }
}

/** A vine creeping along the ground, branching, in leaf - 8 to 14 m long. */
export function groundVineGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const run = (x0, z0, ang, len, rad, depth) => {
    const pts = []
    const n = Math.max(4, Math.round(len / 0.7))
    let x = x0, z = z0, a = ang
    for (let i = 0; i <= n; i++) {
      const t = i / n
      pts.push({ x, y: 0.04 + Math.sin(i * 1.3 + seed) * 0.03 + rad, z, r: rad * (1 - t * 0.6) })
      a += (r() - 0.5) * 0.7
      x += Math.cos(a) * (len / n); z += Math.sin(a) * (len / n)
      leaf(g, x + (r() - 0.5) * 0.3, 0.14, z + (r() - 0.5) * 0.3, 0.26 + r() * 0.14, r() < 0.5 ? VINE_LEAF : VINE_LEAF2, r() * TAU, 0.25)
      if (depth < 2 && r() < 0.24) run(x, z, a + (r() < 0.5 ? 1 : -1) * (0.6 + r() * 0.6), len * 0.45, rad * 0.7, depth + 1)
    }
    g.tube(pts, 3, VINE_STEM, { capEnd: false })
  }
  const len = 8 + r() * 6
  run(-len / 2, 0, (r() - 0.5) * 0.6, len, 0.09 + r() * 0.04, 0)
  return { geo: g, height: 0.3, radius: len / 2 }
}

/** A leafy vine arch, a few metres high, twin stems twisting over a gap. */
export function vineArchGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const span = 6 + r() * 6
  const peak = 3.2 + r() * 2.8
  const N = 26
  const boxes = []
  const flowers = r() < 0.6 ? [[0.95, 0.45, 0.6, 1], [1, 0.92, 0.7, 1], [0.7, 0.5, 0.95, 1]][Math.floor(r() * 3)] : null
  for (let k = 0; k < 2; k++) {
    const ph = k * Math.PI + r()
    const R = 0.16 + r() * 0.08
    const pts = []
    for (let i = 0; i <= N; i++) {
      const t = i / N
      const x = (t - 0.5) * span
      const y = Math.sin(t * Math.PI) * peak - 0.4
      const tw = 0.22 * Math.sin(t * TAU * 3 + ph)
      pts.push({ x, y: y + tw, z: 0.22 * Math.cos(t * TAU * 3 + ph), r: R * (0.75 + 0.25 * Math.sin(t * Math.PI)) })
    }
    g.tube(pts, 5, VINE_STEM, { capEnd: false })
    for (let i = 1; i < N; i++) {
      const p = pts[i]
      for (let m = 0; m < 2; m++) {
        const a = r() * TAU
        leaf(g, p.x + (r() - 0.5) * 0.4, p.y + Math.cos(a) * 0.3, p.z + Math.sin(a) * 0.35, 0.28 + r() * 0.15, r() < 0.5 ? VINE_LEAF : VINE_LEAF2, r() * TAU)
      }
      if (flowers && r() < 0.35) g.blob(p.x, p.y + 0.15, p.z + (r() - 0.5) * 0.5, 0.13, 0.1, 0.13, 0, [...flowers.slice(0, 3), 1])
    }
  }
  // tendrils hanging from the arch
  for (let i = 0; i < 6; i++) {
    const t = 0.2 + r() * 0.6
    const x = (t - 0.5) * span, y = Math.sin(t * Math.PI) * peak - 0.4
    const pts = strand([x, y, 0], [x + (r() - 0.5) * 0.4, y - 1 - r() * 1.6, (r() - 0.5) * 0.4], 4, [0, 0, 0.1], r() * 5, 0.03)
    g.tube(pts, 3, VINE_STEM, { capEnd: false })
    leaf(g, pts[4].x, pts[4].y, pts[4].z, 0.2, VINE_LEAF2, r() * TAU)
  }
  for (const s of [-1, 1]) boxes.push({ x: s * span * 0.47, y: 0.8, z: 0, w: 0.9, h: 1.6, d: 0.9, yaw: 0 })
  return { geo: g, height: peak, radius: span / 2, boxes }
}

// a weathered stone column (or what's left of one), for ruins
function pillar(g, r, x, z, y0, h, rad, stone, broken = true) {
  const sides = 8
  const pts = []
  for (let i = 0; i <= 4; i++) pts.push({ x, y: y0 + (h * i) / 4, z, r: rad * (i === 0 ? 1.12 : 1) })
  g.tube(pts, sides, (t, s) => mixColor(stone, [stone[0] * 0.75, stone[1] * 0.8, stone[2] * 0.72, 0], (Math.sin(s * TAU * 4) * 0.5 + 0.5) * 0.4 + (1 - t) * 0.2), { capEnd: !broken })
  // base and capital
  g.box(x, y0 + 0.2, z, rad * 2.7, 0.5, rad * 2.7, 0, stone)
  if (!broken) g.box(x, y0 + h + 0.2, z, rad * 2.6, 0.4, rad * 2.6, 0, stone)
  else {
    // a broken top: a few jagged chunks
    for (let k = 0; k < 3; k++) {
      const a = r() * TAU
      g.rock(x + Math.cos(a) * rad * 0.4, y0 + h + 0.1, z + Math.sin(a) * rad * 0.4, rad * 0.5, rad * 0.4, rad * 0.5, 0, () => stone, () => 0.8 + r() * 0.4)
    }
  }
}
// a vine winding up a column
function wrapVine(g, r, x, z, y0, h, rad) {
  const pts = []
  const turns = 1.5 + r() * 2, ph = r() * TAU
  for (let i = 0; i <= 18; i++) {
    const t = i / 18
    const a = ph + t * turns * TAU
    pts.push({ x: x + Math.cos(a) * (rad + 0.08), y: y0 + t * h, z: z + Math.sin(a) * (rad + 0.08), r: 0.07 })
    leaf(g, x + Math.cos(a) * (rad + 0.22), y0 + t * h, z + Math.sin(a) * (rad + 0.22), 0.26, i % 2 ? VINE_LEAF : VINE_LEAF2, a)
  }
  g.tube(pts, 3, VINE_STEM, { capEnd: false })
}

/**
 * Overgrown ruins: what's left of a colonnade - columns standing and broken,
 * one fallen, an architrave still bridging two, vines over all of it. A
 * landmark (realmprops.js grounds each column on its own). Returns its pieces
 * as { x, z, build(g, ground) } so each can be set on the ground it stands on.
 */
export function ruinPlan(seed) {
  const r = rng(seed)
  const stone = [0.62, 0.6, 0.55, 0]
  const cols = []
  const n = 5 + Math.floor(r() * 3)
  const R = 6.5 + r() * 3
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU + (r() - 0.5) * 0.3
    const broken = r() < 0.6
    cols.push({ x: Math.cos(a) * R, z: Math.sin(a) * R, h: broken ? 1.5 + r() * 3 : 5 + r() * 1.5, rad: 0.45 + r() * 0.15, broken })
  }
  return {
    pieces: cols,
    build(stoneG, vineG, ground) {
      const boxes = []
      for (const c of cols) {
        const y0 = ground(c.x, c.z) - 0.4
        pillar(stoneG, r, c.x, c.z, y0, c.h + 0.4, c.rad, stone, c.broken)
        if (r() < 0.75) wrapVine(vineG, r, c.x, c.z, y0, c.h * (0.6 + r() * 0.4), c.rad)
        boxes.push({ x: c.x, y: y0 + (c.h + 0.4) / 2, z: c.z, w: c.rad * 2.4, h: c.h + 0.4, d: c.rad * 2.4, yaw: 0 })
      }
      // the architrave between two standing columns
      const whole = cols.filter(c => !c.broken)
      if (whole.length >= 2) {
        const [a, b] = whole
        const ya = ground(a.x, a.z) + a.h + 0.5, yb = ground(b.x, b.z) + b.h + 0.5
        const len = Math.hypot(b.x - a.x, b.z - a.z)
        stoneG.box((a.x + b.x) / 2, (ya + yb) / 2, (a.z + b.z) / 2, len + 1.2, 0.7, 1.1, -Math.atan2(b.z - a.z, b.x - a.x), stone, Math.atan2(yb - ya, len) * 0)
      }
      // a fallen drum or two
      for (let k = 0; k < 2; k++) {
        const a = r() * TAU, d = r() * R * 0.7
        const x = Math.cos(a) * d, z = Math.sin(a) * d
        const yaw = r() * TAU, len = 2 + r() * 2
        const pts = [{ x: x - Math.cos(yaw) * len / 2, y: ground(x, z) + 0.3, z: z - Math.sin(yaw) * len / 2, r: 0.5 }, { x: x + Math.cos(yaw) * len / 2, y: ground(x, z) + 0.3, z: z + Math.sin(yaw) * len / 2, r: 0.5 }]
        stoneG.tube(pts, 8, stone, { capStart: true, capEnd: true })
        boxes.push({ x, y: ground(x, z) + 0.3, z, w: len, h: 0.9, d: 0.95, yaw: -yaw })
      }
      return boxes
    },
  }
}

// ════════════════════════════════════════════════════════════════════════
// BLOOMVALE
// ════════════════════════════════════════════════════════════════════════

const STEM = [0.2, 0.42, 0.12, 1]
const STEM_DARK = [0.14, 0.32, 0.09, 1]
const tint = (c, k) => [c[0] * k, c[1] * k, c[2] * k, c[3] ?? 1]

// a flat flower - a star of petals round a yellow eye - facing up and out
function flatFlower(g, x, y, z, size, petal, r, petals = 6) {
  const tilt = (r() - 0.5) * 0.6, yaw = r() * TAU
  const ct = Math.cos(tilt), st = Math.sin(tilt), cy = Math.cos(yaw), sy = Math.sin(yaw)
  const toW = (px, pz, py = 0) => {
    // tilted about x, then turned
    const y1 = py * ct - pz * st, z1 = py * st + pz * ct
    return [x + px * cy - z1 * sy, y + y1, z + px * sy + z1 * cy]
  }
  const ny = [-sy * st, ct, cy * st]
  const center = g.vert(...toW(0, 0, size * 0.12), ny[0], ny[1], ny[2], [0.98, 0.82, 0.2, 1])
  const ring = []
  const n = petals * 2
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU
    const rad = (i % 2 ? 0.45 : 1) * size
    ring.push(g.vert(...toW(Math.cos(a) * rad, Math.sin(a) * rad), ny[0], ny[1], ny[2], i % 2 ? tint(petal, 0.85) : petal))
  }
  for (let i = 0; i < n; i++) g.tri(center, ring[(i + 1) % n], ring[i])
}

// a tulip/poppy cup - petals rising round the top of the stem
function cupFlower(g, x, y, z, size, petal, r) {
  const n = 5
  const lo = [], hi = []
  const ph = r() * TAU
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU + ph
    lo.push(g.vert(x + Math.cos(a) * size * 0.25, y, z + Math.sin(a) * size * 0.25, Math.cos(a), -0.3, Math.sin(a), tint(petal, 0.7)))
    hi.push(g.vert(x + Math.cos(a) * size * 0.62, y + size * 1.1, z + Math.sin(a) * size * 0.62, Math.cos(a), 0.4, Math.sin(a), petal))
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    g.tri(lo[i], hi[i], lo[j]); g.tri(lo[j], hi[i], hi[j])
  }
}

// a spike - lavender, lupin: little florets up the top of the stem
function spikeFlower(g, x, y, z, size, petal, r) {
  for (let k = 0; k < 6; k++) {
    const t = k / 6
    const rad = size * (0.32 - t * 0.18)
    g.blob(x + (r() - 0.5) * 0.04, y + t * size * 1.8, z + (r() - 0.5) * 0.04, rad, rad * 1.1, rad, 0, tint(petal, 0.8 + t * 0.3))
  }
}

const BED_SHAPE = ['cup', 'cup', 'cup', 'spike', 'flat', 'cup']   // red, yellow, pink, lavender, white, orange

/**
 * A clump of flowers, ~1.6 m across. `color`: an index into BED_COLORS (a
 * bed's flowers, all one colour and shape) or -1 for wild ones, every colour.
 * lod 1 is a sparser, simpler clump for further off.
 */
export function flowerClumpGeo(seed, color = -1, lod = 0) {
  const r = rng(seed)
  const g = new Geo()
  const n = lod === 0 ? 15 + Math.floor(r() * 8) : 8
  for (let i = 0; i < n; i++) {
    const a = r() * TAU, d = Math.sqrt(r()) * 1.15
    const x = Math.cos(a) * d, z = Math.sin(a) * d
    const ci = color >= 0 ? color : Math.floor(r() * BED_COLORS.length)
    const petal = [...BED_COLORS[ci].map(v => v * (0.85 + r() * 0.25)), 1]
    const shape = color >= 0 ? BED_SHAPE[ci] : ['flat', 'cup', 'flat'][Math.floor(r() * 3)]
    const h = 0.38 + r() * 0.38 + (shape === 'spike' ? 0.18 : 0)
    const lean = [(r() - 0.5) * 0.12, (r() - 0.5) * 0.12]
    if (lod === 0) g.tube([{ x, y: -0.05, z, r: 0.016 }, { x: x + lean[0], y: h, z: z + lean[1], r: 0.012 }], 3, STEM, { capEnd: false })
    else g.tube([{ x, y: -0.05, z, r: 0.02 }, { x: x + lean[0], y: h, z: z + lean[1], r: 0.015 }], 3, STEM, { capEnd: false })
    const hx = x + lean[0], hz = z + lean[1]
    const size = 0.1 + r() * 0.06
    if (shape === 'cup') cupFlower(g, hx, h, hz, size * 1.15, petal, r)
    else if (shape === 'spike') spikeFlower(g, hx, h - 0.05, hz, size * 1.1, petal, r)
    else flatFlower(g, hx, h, hz, size * 1.3, petal, r, lod === 0 ? 6 : 5)
    // a leaf or two at the foot
    if (lod === 0 && r() < 0.6) leaf(g, x + 0.06, 0.06, z, 0.12, STEM_DARK, r() * TAU, 0.2)
  }
  return { geo: g, height: 0.9, radius: 1.2 }
}

/**
 * A flower taller than a house - a stem like a young tree, broad leaves, a
 * head two to four metres across, the heart faintly lit after dark.
 */
export function giantFlowerGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const H = 4.5 + r() * 4.5
  const palettes = [
    { petal: [0.98, 0.78, 0.15, 1], heart: [0.42, 0.22, 0.08, 1], n: 18 },  // a sunflower
    { petal: [0.95, 0.45, 0.68, 1], heart: [1.0, 0.9, 0.55, 1], n: 7 },     // a great rose-pink bloom
    { petal: [0.62, 0.42, 0.95, 1], heart: [1.0, 0.95, 0.7, 1], n: 6 },     // violet
    { petal: [0.98, 0.97, 0.92, 1], heart: [1.0, 0.8, 0.25, 1], n: 12 },    // a white daisy the size of a cart
  ]
  const P = palettes[Math.floor(r() * palettes.length)]
  const bend = [(r() - 0.5) * 1.2, (r() - 0.5) * 1.2]
  const stem = []
  for (let i = 0; i <= 10; i++) {
    const t = i / 10
    stem.push({ x: bend[0] * t * t, y: -0.3 + t * (H + 0.3), z: bend[1] * t * t, r: 0.26 - t * 0.12 })
  }
  g.tube(stem, 7, STEM, { capEnd: false })
  // broad leaves up the stem
  for (let k = 0; k < 4; k++) {
    const t = 0.15 + k * 0.17
    const p = stem[Math.round(t * 10)]
    const a = r() * TAU, L = 1.2 + r() * 0.8
    g.blob(p.x + Math.cos(a) * L * 0.7, p.y + 0.1, p.z + Math.sin(a) * L * 0.7, L, 0.1, L * 0.45, 1, [0.18, 0.4, 0.12, 1])
  }
  const top = stem[stem.length - 1]
  const R = 1.1 + r() * 1.0
  // the head faces up and a little out, toward where the stem leans
  const tilt = 0.45 + r() * 0.3
  const dir = Math.atan2(bend[1], bend[0])
  const head = new Geo()
  const center = head.vert(0, 0.15, 0, 0, 1, 0, [...P.heart.slice(0, 3), 0.6])
  const ring = []
  const n = P.n * 2
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU
    const rad = (i % 2 ? 0.42 : 1) * R
    ring.push(head.vert(Math.cos(a) * rad, (i % 2 ? 0.05 : 0.25) * R, Math.sin(a) * rad, 0, 1, 0, i % 2 ? tint(P.petal, 0.8) : P.petal))
  }
  for (let i = 0; i < n; i++) head.tri(center, ring[(i + 1) % n], ring[i])
  head.blob(0, 0.12, 0, R * 0.32, R * 0.12, R * 0.32, 1, [...P.heart.slice(0, 3), 0.5])
  g.add(head, Matrix.RotationYawPitchRoll(0, 0, tilt).multiply(Matrix.RotationY(-dir)).multiply(Matrix.Translation(top.x, top.y, top.z)))
  return { geo: g, height: H + R, radius: R, boxes: [{ x: 0, y: 1.2, z: 0, w: 0.6, h: 2.4, d: 0.6, yaw: 0 }] }
}

/**
 * A flower arbor: an avenue of arches - two posts and a beam each, roses
 * climbing all of it - over a path. A landmark (realmprops.js).
 */
export function arborPlan(seed) {
  const r = rng(seed)
  const n = 4 + Math.floor(r() * 3)
  const gap = 3.6
  const W = 2.6, H = 3.2
  const wood = [0.5, 0.42, 0.32, 0]
  const rose = [[0.95, 0.3, 0.42, 1], [1, 0.85, 0.9, 1], [0.98, 0.6, 0.25, 1]][Math.floor(r() * 3)]
  return {
    build(woodG, plantG, ground) {
      const boxes = []
      for (let i = 0; i < n; i++) {
        const z = (i - (n - 1) / 2) * gap
        const posts = [[-W / 2, z], [W / 2, z]]
        const ys = posts.map(([x, zz]) => ground(x, zz))
        const top = Math.max(...ys) + H
        for (const [k, [x, zz]] of posts.entries()) {
          woodG.box(x, (ys[k] - 0.5 + top) / 2, zz, 0.22, top - ys[k] + 0.5, 0.22, 0, wood)
          boxes.push({ x, y: (ys[k] + top) / 2, z: zz, w: 0.3, h: top - ys[k], d: 0.3, yaw: 0 })
          // roses climbing it
          for (let y = ys[k] + 0.3; y < top; y += 0.35) {
            leaf(plantG, x + (r() - 0.5) * 0.3, y, zz + (r() - 0.5) * 0.3, 0.2, VINE_LEAF2, r() * TAU)
            if (r() < 0.5) plantG.blob(x + (r() - 0.5) * 0.35, y + 0.1, zz + (r() - 0.5) * 0.35, 0.11, 0.09, 0.11, 0, rose)
          }
        }
        // the arch over: a curved beam of three pieces
        for (let k = 0; k < 6; k++) {
          const t0 = k / 6, t1 = (k + 1) / 6
          const x0 = lerp(-W / 2, W / 2, t0), x1 = lerp(-W / 2, W / 2, t1)
          const y0 = top + Math.sin(t0 * Math.PI) * 0.7, y1 = top + Math.sin(t1 * Math.PI) * 0.7
          woodG.box((x0 + x1) / 2, (y0 + y1) / 2, z, Math.hypot(x1 - x0, y1 - y0) + 0.05, 0.16, 0.2, 0, wood, 0)
          for (let m = 0; m < 3; m++) {
            const xx = lerp(x0, x1, r()), yy = lerp(y0, y1, r()) + 0.12
            leaf(plantG, xx, yy, z + (r() - 0.5) * 0.4, 0.22, r() < 0.5 ? VINE_LEAF : VINE_LEAF2, r() * TAU)
            if (r() < 0.6) plantG.blob(xx, yy + 0.08, z + (r() - 0.5) * 0.4, 0.12, 0.1, 0.12, 0, rose)
          }
        }
        // a garland swinging between this arch and the next
        if (i < n - 1) {
          for (const x of [-W / 2, W / 2]) {
            const pts = strand([x, top - 0.1, z], [x, top - 0.1, z + gap], 6, [0, -0.6, 0], r() * 4, 0.03)
            plantG.tube(pts, 3, VINE_STEM, { capEnd: false })
            for (const p of pts) if (r() < 0.7) plantG.blob(p.x, p.y - 0.05, p.z, 0.1, 0.08, 0.1, 0, rose)
          }
        }
      }
      return boxes
    },
  }
}

// ════════════════════════════════════════════════════════════════════════
// THE CRAGSTONE HEIGHTS
// ════════════════════════════════════════════════════════════════════════

const GRANITE = [0.56, 0.54, 0.5]
const stoneColor = (base, r, moss = 0.25) => (nx, ny) => {
  const k = 0.82 + r() * 0.22
  const m = ny > 0.55 ? moss : 0
  return [lerp(base[0] * k, 0.3, m), lerp(base[1] * k, 0.4, m), lerp(base[2] * k, 0.16, m), 0]
}

/** A boulder, faceted, 1 to 3 m. */
export function boulderGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const s = 0.8 + r() * 1.4
  g.rock(0, s * 0.35, 0, s * (1 + r() * 0.4), s * (0.65 + r() * 0.3), s * (0.9 + r() * 0.4), 1, stoneColor(GRANITE, r), () => 0.82 + r() * 0.3, r() * TAU)
  return { geo: g, height: s, radius: s, boxes: s > 1.1 ? [{ x: 0, y: s * 0.35, z: 0, w: s * 1.6, h: s * 1.2, d: s * 1.5, yaw: 0 }] : [] }
}

/** An outcrop: a heap of broken rock, 4 to 9 m across, slabs tilted up out of the ground. */
export function outcropGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const n = 3 + Math.floor(r() * 5)
  const boxes = []
  let H = 0
  const dip = r() * TAU
  for (let i = 0; i < n; i++) {
    const a = r() * TAU, d = i ? 1 + r() * 3 : 0
    const x = Math.cos(a) * d, z = Math.sin(a) * d
    const w = 1.4 + r() * 2.4, h = 1.2 + r() * (i ? 2.5 : 4.5), dd = 1.2 + r() * 1.8
    g.rock(x, h * 0.4, z, w, h, dd, 1, stoneColor(GRANITE, r, 0.3), () => 0.8 + r() * 0.35, dip + (r() - 0.5) * 0.8)
    boxes.push({ x, y: h * 0.4, z, w: w * 1.4, h: h * 1.6, d: dd * 1.4, yaw: -(dip) })
    H = Math.max(H, h * 1.3)
  }
  return { geo: g, height: H, radius: 4, boxes }
}

/** A standing stone - a tall rough slab, 3 to 6 m, leaning a little. */
export function menhirGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const h = 3 + r() * 3, w = 0.9 + r() * 0.6, d = 0.5 + r() * 0.35
  const lean = (r() - 0.5) * 0.12
  const col = stoneColor([0.5, 0.5, 0.48], r, 0.45)
  // one tall rough slab, its foot sunk into the ground, the top a little
  // narrower - faceted, so it reads as a stone and not a pillar
  const slab = new Geo()
  slab.rock(0, 0, 0, w * 0.5, h * 0.5, d * 0.5, 1, col, () => 0.9 + r() * 0.16, 0)
  // taper toward the top and lean
  for (let i = 0; i < slab.pos.length; i += 3) {
    const ty = (slab.pos[i + 1] + h * 0.5) / h
    const k = 1 - ty * 0.28
    slab.pos[i] = slab.pos[i] * k + lean * ty * h
    slab.pos[i + 2] *= k
    slab.pos[i + 1] += h * 0.5 - 0.5
  }
  g.add(slab)
  return { geo: g, height: h, radius: w, boxes: [{ x: 0, y: h / 2 - 0.3, z: 0, w: w * 1.1, h, d: d * 1.2, yaw: 0 }] }
}

/** A natural rock arch, 10 to 18 m across - two legs of piled rock and a span over. */
export function rockArchGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const span = 10 + r() * 8, peak = 8 + r() * 6
  const N = 14
  const col = stoneColor([0.6, 0.52, 0.44], r, 0.2)
  for (let i = 0; i <= N; i++) {
    const t = i / N
    const x = (t - 0.5) * span
    const y = Math.sin(t * Math.PI) * peak
    const thick = 1.6 + (1 - Math.sin(t * Math.PI)) * 1.6
    g.rock(x, y, 0, thick * (0.9 + r() * 0.3), thick * (0.8 + r() * 0.3), 1.6 + r() * 0.6, 1, col, () => 0.8 + r() * 0.35, r() * TAU)
  }
  const boxes = [-1, 1].map(s => ({ x: s * span * 0.45, y: peak * 0.3, z: 0, w: 3.6, h: peak * 0.6, d: 3.2, yaw: 0 }))
  return { geo: g, height: peak + 2, radius: span / 2 + 2, boxes }
}

/** A cairn - flat stones stacked by someone who passed this way. */
export function cairnGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  let y = 0
  const n = 4 + Math.floor(r() * 4)
  for (let i = 0; i < n; i++) {
    const s = (0.55 - i * 0.05) * (0.8 + r() * 0.3)
    g.rock((r() - 0.5) * 0.1, y + s * 0.25, (r() - 0.5) * 0.1, s, s * 0.45, s * 0.9, 1, stoneColor([0.55, 0.53, 0.5], r, 0.1), () => 0.85 + r() * 0.2, r() * TAU)
    y += s * 0.48
  }
  return { geo: g, height: y, radius: 0.6, boxes: [{ x: 0, y: y / 2, z: 0, w: 1, h: y, d: 1, yaw: 0 }] }
}

/** A stone circle: standing stones round an altar slab, one or two fallen. */
export function circlePlan(seed) {
  const r = rng(seed)
  const n = 9 + Math.floor(r() * 5)
  const R = 8.5 + r() * 3
  return {
    build(g, ground) {
      const boxes = []
      for (let i = 0; i < n; i++) {
        const a = (i / n) * TAU + (r() - 0.5) * 0.15
        const x = Math.cos(a) * R, z = Math.sin(a) * R
        const y0 = ground(x, z)
        const fallen = r() < 0.15
        const m = menhirGeo(Math.floor(r() * 1e6))
        if (fallen) {
          g.add(m.geo, Matrix.RotationYawPitchRoll(a, 0, Math.PI / 2 - 0.1).multiply(Matrix.Translation(x, y0 + 0.4, z)))
          boxes.push({ x, y: y0 + 0.5, z, w: m.height, h: 1, d: 1.2, yaw: -a })
        } else {
          g.add(m.geo, Matrix.RotationY(-a + Math.PI / 2).multiply(Matrix.Translation(x, y0, z)))
          boxes.push({ x, y: y0 + m.height / 2 - 0.3, z, w: 1.4, h: m.height, d: 1.4, yaw: 0 })
        }
      }
      // the altar
      const y0 = ground(0, 0)
      g.box(0, y0 + 0.35, 0, 3.2, 0.7, 1.8, r() * TAU, [0.42, 0.41, 0.4, 0])
      g.box(0, y0 + 0.75, 0, 2.4, 0.18, 1.2, 0, [0.5, 0.48, 0.46, 0.15])
      boxes.push({ x: 0, y: y0 + 0.45, z: 0, w: 3.2, h: 0.9, d: 3.2, yaw: 0 })
      return boxes
    },
  }
}

// ════════════════════════════════════════════════════════════════════════
// THE HOLLOW GRAVES
// ════════════════════════════════════════════════════════════════════════

const GRAVESTONE = [0.55, 0.55, 0.53, 0]
const IRON = [0.12, 0.12, 0.13, 0]

/** One headstone - rounded, cross, obelisk or broken - standing in a little mound. */
export function gravestoneGeo(seed, variant = 0) {
  const r = rng(seed)
  const g = new Geo()
  const kb = 0.72 + r() * 0.4, moss = r() * 0.12
  const col = [GRAVESTONE[0] * kb - moss * 0.3, GRAVESTONE[1] * kb, GRAVESTONE[2] * kb - moss * 0.4, 0]
  const kind = variant % 4
  let h = 1
  if (kind === 0) {
    // rounded headstone: a slab with a disc for its top
    h = 0.9 + r() * 0.5
    g.box(0, h * 0.35, 0, 0.7, h * 0.7, 0.16, 0, col)
    g.tube([{ x: 0, y: h * 0.7, z: -0.08, r: 0.35 }, { x: 0, y: h * 0.7, z: 0.08, r: 0.35 }], 12, col, { capStart: true, capEnd: true })
    h += 0.05
  } else if (kind === 1) {
    // a cross
    h = 1.2 + r() * 0.5
    g.box(0, h * 0.5, 0, 0.16, h, 0.14, 0, col)
    g.box(0, h * 0.72, 0, 0.62, 0.15, 0.14, 0, col)
    g.box(0, 0.08, 0, 0.5, 0.16, 0.4, 0, col)
  } else if (kind === 2) {
    // an obelisk on a plinth
    h = 1.8 + r() * 0.9
    g.box(0, 0.2, 0, 0.7, 0.4, 0.7, 0, col)
    g.crystal([0, 0.38, 0], [0, 1, 0], 0.22, h - 0.7, 4, col, { taper: 0.35, tip: 0.3 })
  } else {
    // broken and leaning
    h = 0.5 + r() * 0.4
    g.box(0, h * 0.5, 0, 0.68, h, 0.16, 0, col, 0)
    g.rock(0.25, 0.1, 0.35, 0.25, 0.08, 0.18, 0, () => col, () => 0.85 + r() * 0.3, r() * TAU)
  }
  // the grave's mound before it
  g.blob(0, -0.1, 0.85, 0.45, 0.24, 0.9, 1, [0.36, 0.31, 0.25, 0])
  return { geo: g, height: h, radius: 0.5, boxes: [{ x: 0, y: h / 2, z: 0, w: 0.7, h, d: 0.3, yaw: 0 }] }
}

/**
 * A little knot of graves out in the open - three to six stones, no fence,
 * as if a family were buried where they fell. ~4 m across.
 */
export function graveClusterGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const n = 3 + Math.floor(r() * 4)
  const boxes = []
  const yaw0 = r() * TAU
  for (let i = 0; i < n; i++) {
    const a = yaw0 + (i - n / 2) * 0.55 + (r() - 0.5) * 0.3
    const d = 1.2 + r() * 1.3
    const x = Math.cos(a) * d, z = Math.sin(a) * d
    const gs = gravestoneGeo(Math.floor(r() * 1e6), Math.floor(r() * 8))
    const face = Math.atan2(-z, -x)
    g.add(gs.geo, Matrix.RotationYawPitchRoll(-face + Math.PI / 2, (r() - 0.5) * 0.3, (r() - 0.5) * 0.2).multiply(Matrix.Translation(x, -0.05, z)))
    boxes.push({ x, y: gs.height / 2, z, w: 0.75, h: gs.height, d: 0.35, yaw: face })
  }
  return { geo: g, height: 1.6, radius: 2.4, boxes }
}

/** An iron lamp post with a lantern burning green-gold in it. */
export function lanternGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const H = 2.4 + r() * 0.8
  g.tube([{ x: 0, y: -0.2, z: 0, r: 0.07 }, { x: 0, y: H, z: 0, r: 0.05 }], 6, IRON)
  g.box(0, 0.05, 0, 0.35, 0.3, 0.35, 0, IRON)
  // the crook and the lantern hanging from it
  g.tube([{ x: 0, y: H, z: 0, r: 0.04 }, { x: 0.25, y: H + 0.15, z: 0, r: 0.035 }, { x: 0.45, y: H, z: 0, r: 0.03 }], 4, IRON)
  const fl = r() < 0.5 ? [1.0, 0.78, 0.35, 1] : [0.55, 1.0, 0.6, 1]
  g.box(0.45, H - 0.35, 0, 0.26, 0.38, 0.26, 0, [0.15, 0.14, 0.13, 0.1])
  g.blob(0.45, H - 0.35, 0, 0.11, 0.15, 0.11, 1, fl)
  return { geo: g, height: H, radius: 0.5, boxes: [{ x: 0, y: H / 2, z: 0, w: 0.2, h: H, d: 0.2, yaw: 0 }], light: [0.45, H - 0.35, 0, fl] }
}

/**
 * A cemetery: rows of graves inside an iron fence with a gate, a lantern at
 * the gate, sometimes a dead tree in a corner, sometimes a little mausoleum
 * at its head. Every stone set on its own patch of ground.
 */
export function cemeteryPlan(seed) {
  const r = rng(seed)
  const W = 13 + r() * 10, D = 11 + r() * 8
  const rows = Math.max(2, Math.floor((D - 3) / 2.6))
  const cols = Math.max(3, Math.floor((W - 2) / 1.7))
  const hasTomb = r() < 0.35
  return {
    W, D,
    build(stoneG, ironG, glowG, ground) {
      const boxes = []
      const lights = []
      // graves in rows - a few missing, every stone its own lean
      for (let j = 0; j < rows; j++)
        for (let i = 0; i < cols; i++) {
          if (r() < 0.15) continue
          const x = -W / 2 + 1.4 + i * ((W - 2.8) / Math.max(1, cols - 1)) + (r() - 0.5) * 0.3
          const z = -D / 2 + 2 + j * 2.6 + (hasTomb ? 0 : 0) + (r() - 0.5) * 0.25
          if (hasTomb && z > D / 2 - 5 && Math.abs(x) < 3.5) continue
          const gs = gravestoneGeo(Math.floor(r() * 1e6), Math.floor(r() * 8))
          const y0 = ground(x, z)
          const lean = (r() - 0.5) * 0.25
          stoneG.add(gs.geo, Matrix.RotationYawPitchRoll(Math.PI + (r() - 0.5) * 0.2, lean, (r() - 0.5) * 0.15).multiply(Matrix.Translation(x, y0 - 0.05, z)))
          boxes.push({ x, y: y0 + gs.height / 2, z, w: 0.7, h: gs.height, d: 0.35, yaw: 0 })
        }
      // the fence: posts every ~1.6 m, two rails, a gate on the near side
      const fence = (x0, z0, x1, z1, gateAt = -1) => {
        const len = Math.hypot(x1 - x0, z1 - z0)
        const n = Math.max(2, Math.round(len / 1.6))
        for (let k = 0; k <= n; k++) {
          const t = k / n
          const x = lerp(x0, x1, t), z = lerp(z0, z1, t)
          if (gateAt >= 0 && Math.abs(t - gateAt) < 0.12) continue
          const y = ground(x, z)
          ironG.tube([{ x, y: y - 0.3, z, r: 0.045 }, { x, y: y + 1.45, z, r: 0.04 }], 4, IRON)
          ironG.crystal([x, y + 1.42, z], [0, 1, 0], 0.05, 0.05, 4, IRON, { tip: 0.14 })
          if (k < n && !(gateAt >= 0 && Math.abs(t + 1 / n - gateAt) < 0.12)) {
            const xn = lerp(x0, x1, (k + 1) / n), zn = lerp(z0, z1, (k + 1) / n)
            const yn = ground(xn, zn)
            for (const hh of [0.45, 1.2]) ironG.tube([{ x, y: y + hh, z, r: 0.025 }, { x: xn, y: yn + hh, z: zn, r: 0.025 }], 3, IRON, { capEnd: false })
            // a few bars between
            for (let b = 1; b < 3; b++) {
              const xb = lerp(x, xn, b / 3), zb = lerp(z, zn, b / 3), yb = lerp(y, yn, b / 3)
              ironG.tube([{ x: xb, y: yb + 0.45, z: zb, r: 0.018 }, { x: xb, y: yb + 1.25, z: zb, r: 0.018 }], 3, IRON, { capEnd: false })
            }
            boxes.push({ x: (x + xn) / 2, y: (y + yn) / 2 + 0.7, z: (z + zn) / 2, w: Math.hypot(xn - x, zn - z), h: 1.4, d: 0.12, yaw: -Math.atan2(zn - z, xn - x) })
          }
        }
      }
      fence(-W / 2, -D / 2, W / 2, -D / 2, 0.5)
      fence(W / 2, -D / 2, W / 2, D / 2)
      fence(W / 2, D / 2, -W / 2, D / 2)
      fence(-W / 2, D / 2, -W / 2, -D / 2)
      // the gate's lanterns
      for (const s of [-1, 1]) {
        const x = s * 1.3, z = -D / 2 - 0.3
        const lt = lanternGeo(Math.floor(r() * 1e6))
        const y0 = ground(x, z)
        glowG.add(lt.geo, Matrix.RotationY(s > 0 ? 0 : Math.PI).multiply(Matrix.Translation(x, y0, z)))
        lights.push([x, y0 + lt.light[1], z, lt.light[3]])
      }
      // a little mausoleum at the head
      if (hasTomb) {
        const z = D / 2 - 2.8, y0 = Math.min(ground(-2, z), ground(2, z), ground(0, z + 2), ground(0, z - 2))
        stoneG.box(0, y0 + 0.9, z, 4, 2.6, 3.6, 0, [0.5, 0.49, 0.47, 0])
        stoneG.box(0, y0 + 2.4, z, 4.6, 0.4, 4.2, 0, [0.42, 0.41, 0.4, 0])
        stoneG.box(0, y0 + 2.9, z, 3.6, 0.6, 3.2, 0, [0.46, 0.45, 0.44, 0])
        stoneG.box(0, y0 + 0.75, z - 1.81, 1.2, 1.9, 0.05, 0, [0.03, 0.03, 0.035, 0])
        glowG.blob(0, y0 + 2.05, z - 1.85, 0.12, 0.12, 0.05, 0, [0.5, 1.0, 0.65, 1])
        boxes.push({ x: 0, y: y0 + 1.5, z, w: 4.6, h: 3, d: 4.2, yaw: 0 })
      }
      return { boxes, lights }
    },
  }
}

/** A crypt: a stone mausoleum with a portico of columns, a sealed door, a cold light. */
export function cryptPlan(seed) {
  const r = rng(seed)
  const W = 6 + r() * 2, D = 7 + r() * 3, H = 4.5 + r() * 1.5
  const stone = [0.5, 0.5, 0.49, 0], dark = [0.36, 0.36, 0.37, 0]
  return {
    build(stoneG, glowG, ground) {
      const y0 = Math.min(ground(-W / 2, -D / 2), ground(W / 2, -D / 2), ground(-W / 2, D / 2), ground(W / 2, D / 2), ground(0, 0))
      const boxes = []
      // plinth deep into the ground, so a slope never shows under it
      stoneG.box(0, y0 - 0.5, 0, W + 1.6, 2.2, D + 2.2, 0, dark)
      // the chamber
      stoneG.box(0, y0 + 0.6 + H / 2, 1, W, H, D - 2, 0, stone)
      // the portico: columns and a pediment over the door
      for (const s of [-1, 1]) for (const x of [W * 0.36, W * 0.14]) {
        pillar(stoneG, r, s * x, -D / 2 + 0.8, y0 + 0.6, H - 0.3, 0.26, stone, false)
      }
      stoneG.box(0, y0 + 0.6 + H, -D / 2 + 1.6, W + 0.4, 0.5, 3.4, 0, dark)
      // a stepped roof
      for (let k = 0; k < 3; k++) stoneG.box(0, y0 + 0.85 + H + k * 0.45, 0.6, W - k * 1.4, 0.45, D - 1 - k * 1.2, 0, k % 2 ? stone : dark)
      // the door, and the sigil over it, burning a cold green
      stoneG.box(0, y0 + 0.6 + 1.3, -D / 2 + 2.02, 1.8, 2.6, 0.06, 0, [0.02, 0.02, 0.025, 0])
      glowG.blob(0, y0 + 0.6 + 3.1, -D / 2 + 1.98, 0.35, 0.35, 0.06, 1, [0.45, 1.0, 0.6, 1])
      for (const s of [-1, 1]) glowG.blob(s * 1.25, y0 + 0.6 + 0.4, -D / 2 + 1.2, 0.07, 0.14, 0.07, 0, [1.0, 0.8, 0.45, 1])
      // steps
      for (let k = 0; k < 3; k++) stoneG.box(0, y0 + 0.1 + k * 0.17, -D / 2 - 0.2 + k * 0.45, 3, 0.2, 0.6, 0, dark)
      boxes.push({ x: 0, y: y0 + 0.6 + H / 2, z: 1, w: W, h: H + 1.2, d: D - 2, yaw: 0 })
      for (const s of [-1, 1]) boxes.push({ x: s * W * 0.25, y: y0 + 0.6 + H / 2, z: -D / 2 + 0.8, w: W * 0.4, h: H, d: 0.7, yaw: 0 })
      return { boxes, lights: [[0, y0 + 3.7, -D / 2 + 1.9, [0.45, 1.0, 0.6, 1]]] }
    },
  }
}

// ════════════════════════════════════════════════════════════════════════
// THE STARFALLEN BEYOND
// ════════════════════════════════════════════════════════════════════════

const ALIEN_GLOWS = [[0.3, 1.0, 0.9], [1.0, 0.35, 0.85], [0.6, 0.45, 1.0], [1.0, 0.75, 0.3]]

/** A mushroom the size of a tree - pale stem, a broad cap, gills and spots lit from within. */
export function shroomGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const H = 6 + r() * 10
  const glow = ALIEN_GLOWS[Math.floor(r() * ALIEN_GLOWS.length)]
  const capC = [[0.55, 0.22, 0.6], [0.18, 0.35, 0.6], [0.7, 0.3, 0.25], [0.25, 0.5, 0.45]][Math.floor(r() * 4)]
  const bend = [(r() - 0.5) * H * 0.15, (r() - 0.5) * H * 0.15]
  const R0 = 0.35 + H * 0.04
  const stem = []
  for (let i = 0; i <= 8; i++) {
    const t = i / 8
    stem.push({ x: bend[0] * t * t, y: -0.4 + t * H, z: bend[1] * t * t, r: R0 * (1.25 - t * 0.45) * (i === 0 ? 1.4 : 1) })
  }
  g.tube(stem, 9, t => [0.82 - t * 0.1, 0.8 - t * 0.08, 0.86, 0.08 + t * 0.12], { capEnd: false })
  const top = stem[8]
  const capR = H * (0.32 + r() * 0.18)
  g.blob(top.x, top.y + capR * 0.12, top.z, capR, capR * 0.42, capR, 2,
    (x, y, z) => (y < -0.25 ? [...glow, 1.0] : [...capC, Math.sin(x * 9 + z * 7) > 0.85 ? 0.9 : 0.04]),
    (x, y, z) => (y < -0.3 ? 0.55 : 1))
  // a ring of small ones round its foot
  for (let k = 0; k < 4; k++) {
    const a = r() * TAU, d = 1.2 + r() * 1.5, h = 0.6 + r() * 0.9
    g.tube([{ x: Math.cos(a) * d, y: -0.1, z: Math.sin(a) * d, r: 0.07 }, { x: Math.cos(a) * d, y: h, z: Math.sin(a) * d, r: 0.05 }], 5, [0.85, 0.83, 0.88, 0.1], { capEnd: false })
    g.blob(Math.cos(a) * d, h + 0.05, Math.sin(a) * d, 0.28, 0.12, 0.28, 1, (x, y) => (y < 0 ? [...glow, 1] : [...capC, 0.05]))
  }
  return { geo: g, height: H + capR * 0.5, radius: capR, boxes: [{ x: 0, y: H / 2, z: 0, w: R0 * 2.4, h: H, d: R0 * 2.4, yaw: 0 }] }
}

/** Crystal spires - a cluster of tall faceted columns, the tallest 8 to 20 m, lit inside. */
export function spireGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const glow = ALIEN_GLOWS[Math.floor(r() * 3)]
  const body = glow.map(c => c * 0.45 + 0.1)
  const H = 8 + r() * 12
  const n = 3 + Math.floor(r() * 4)
  for (let i = 0; i < n; i++) {
    const first = i === 0
    const a = r() * TAU, off = first ? 0 : 1 + r() * 2
    const len = first ? H : H * (0.3 + r() * 0.45)
    const rad = first ? 0.9 + r() * 0.6 : 0.4 + r() * 0.5
    const lean = first ? r() * 0.12 : 0.15 + r() * 0.4
    g.crystal([Math.cos(a) * off, -0.8, Math.sin(a) * off], [Math.cos(a) * lean, 1, Math.sin(a) * lean], rad, len, 6,
      t => (t ? [...glow, 1] : [...body, 0.55]), { taper: 0.12, tip: rad * 2.2, twist: r() * 0.4 })
  }
  return { geo: g, height: H, radius: 2.5, boxes: [{ x: 0, y: H * 0.35, z: 0, w: 2.6, h: H * 0.7, d: 2.6, yaw: 0 }] }
}

/** A tangle of tentacle-like stalks curling up out of the ground, glowing at their tips. */
export function tentacleGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const glow = ALIEN_GLOWS[Math.floor(r() * ALIEN_GLOWS.length)]
  const skin = [[0.35, 0.18, 0.42], [0.15, 0.3, 0.32], [0.42, 0.2, 0.22]][Math.floor(r() * 3)]
  const n = 3 + Math.floor(r() * 4)
  let H = 0
  for (let i = 0; i < n; i++) {
    const a = r() * TAU, d = r() * 0.6
    const h = 2 + r() * 4, curl = 0.8 + r() * 1.6, ph = r() * TAU
    const pts = []
    for (let k = 0; k <= 14; k++) {
      const t = k / 14
      const c = t * t * curl
      pts.push({ x: Math.cos(a) * d + Math.cos(ph + t * 4) * c, y: -0.2 + t * h, z: Math.sin(a) * d + Math.sin(ph + t * 4) * c, r: 0.22 * (1 - t * 0.85) })
    }
    g.tube(pts, 6, t => (t > 0.85 ? [...glow, 1] : [skin[0] + t * 0.2, skin[1] + t * 0.1, skin[2] + t * 0.2, t > 0.6 ? 0.35 : 0.05]), { capEnd: true })
    const tip = pts[14]
    g.blob(tip.x, tip.y, tip.z, 0.14, 0.14, 0.14, 1, [...glow, 1])
    H = Math.max(H, h)
  }
  return { geo: g, height: H, radius: 1 }
}

/** Pods: bulbs on short stalks, glowing through their skins. */
export function podGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const glow = ALIEN_GLOWS[Math.floor(r() * ALIEN_GLOWS.length)]
  const n = 3 + Math.floor(r() * 4)
  for (let i = 0; i < n; i++) {
    const a = r() * TAU, d = r() * 1.1
    const h = 0.4 + r() * 1.1, R = 0.25 + r() * 0.35
    const x = Math.cos(a) * d, z = Math.sin(a) * d
    g.tube([{ x, y: -0.1, z, r: 0.06 }, { x: x * 1.1, y: h, z: z * 1.1, r: 0.05 }], 4, [0.2, 0.25, 0.22, 0])
    g.blob(x * 1.1, h + R * 0.8, z * 1.1, R, R * 1.25, R, 1, [...glow.map(c => c * 0.8 + 0.1), 0.85], (px, py, pz) => 0.95 + 0.08 * Math.sin(py * 12))
  }
  return { geo: g, height: 2, radius: 1.2 }
}

/** A monolith - a black obelisk, rune bands burning down it. Someone put it here. */
export function monolithGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const H = 8 + r() * 6, W = 1.4 + r() * 0.6, D = 0.7 + r() * 0.3
  const glow = ALIEN_GLOWS[Math.floor(r() * ALIEN_GLOWS.length)]
  g.box(0, H / 2 - 0.5, 0, W, H, D, 0, [0.05, 0.05, 0.07, 0])
  g.crystal([0, H - 0.5, 0], [0, 1, 0], Math.min(W, D) * 0.6, 0.1, 4, [0.05, 0.05, 0.07, 0], { tip: 1.2, taper: 0 })
  // rune bands on both faces
  for (let k = 0; k < 7; k++) {
    const y = 1.2 + k * (H - 2.5) / 7
    for (const s of [-1, 1]) {
      for (let m = 0; m < 3; m++) {
        if (r() < 0.25) continue
        g.box((m - 1) * W * 0.28, y + (r() - 0.5) * 0.3, s * (D / 2 + 0.01), W * 0.16, 0.08 + r() * 0.3, 0.03, 0, [...glow, 1])
      }
    }
  }
  // stones round its foot, fallen or set there
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * TAU + r() * 0.5, d = 2.5 + r() * 1
    g.rock(Math.cos(a) * d, 0.2, Math.sin(a) * d, 0.5, 0.35, 0.45, 0, () => [0.12, 0.12, 0.15, 0], () => 0.8 + r() * 0.3)
  }
  return { geo: g, height: H, radius: 3, boxes: [{ x: 0, y: H / 2 - 0.5, z: 0, w: W, h: H, d: D, yaw: 0 }] }
}

/**
 * A floating island: a mossy top, rock tapering to a point beneath, roots
 * and crystals hanging from it, alien plants on it. `R` its top's radius.
 * The walkable top is at y = 0 (a host can stand on the low ones - see
 * skystairPlan); boxes describe it.
 */
export function islandGeo(seed, R) {
  const r = rng(seed)
  const g = new Geo()
  const glow = ALIEN_GLOWS[Math.floor(r() * ALIEN_GLOWS.length)]
  const moss = [[0.42, 0.25, 0.6], [0.15, 0.55, 0.5], [0.6, 0.25, 0.45]][Math.floor(r() * 3)]
  const n = 14
  const edge = []
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU
    edge.push(R * (0.8 + r() * 0.35))
  }
  // the top: a fan of mossy ground, gently domed
  const center = g.vert(0, 0.2, 0, 0, 1, 0, [...moss, 0.08])
  const rim = edge.map((e, i) => {
    const a = (i / n) * TAU
    return g.vert(Math.cos(a) * e, -0.1, Math.sin(a) * e, Math.cos(a) * 0.2, 1, Math.sin(a) * 0.2, [moss[0] * 0.85, moss[1] * 0.85, moss[2] * 0.85, 0.05])
  })
  fan(g, center, rim, 1)
  // the underside: rings of rock narrowing to a point well below
  const depth = R * (1.1 + r() * 0.6)
  const rings = 4
  let prev = edge.map((e, i) => [Math.cos((i / n) * TAU) * e, -0.1, Math.sin((i / n) * TAU) * e])
  for (let k = 1; k <= rings; k++) {
    const t = k / rings
    const y = -0.1 - depth * Math.pow(t, 0.8)
    const shrink = Math.pow(1 - t, 1.3)
    const ring = edge.map((e, i) => {
      const a = (i / n) * TAU + (r() - 0.5) * 0.15
      const rad = k === rings ? 0.02 : e * shrink * (0.85 + r() * 0.3)
      return [Math.cos(a) * rad, y + (r() - 0.5) * R * 0.1, Math.sin(a) * rad]
    })
    const col = mixColor([0.46, 0.36, 0.6, 0.06], [0.3, 0.22, 0.44, 0.0], t)
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      g.facet(prev[i], ring[i], prev[j], col, [0, y + depth * 0.3, 0])
      g.facet(prev[j], ring[i], ring[j], col, [0, y + depth * 0.3, 0])
    }
    prev = ring
  }
  // roots and crystals hanging beneath
  for (let k = 0; k < 7 + R * 0.6; k++) {
    const a = r() * TAU, d = r() * R * 0.6
    const y0 = -0.5 - r() * depth * 0.4
    if (r() < 0.5) {
      const pts = strand([Math.cos(a) * d, y0, Math.sin(a) * d], [Math.cos(a) * d * 1.2, y0 - 2 - r() * R * 0.5, Math.sin(a) * d * 1.2], 5, [0, 0, 0], r() * 6, 0.07)
      g.tube(pts, 3, [0.22, 0.26, 0.2, 0], { capEnd: false })
      g.blob(pts[5].x, pts[5].y, pts[5].z, 0.15, 0.25, 0.15, 0, [...glow, 1])
    } else {
      g.crystal([Math.cos(a) * d, y0 + 0.4, Math.sin(a) * d], [(r() - 0.5) * 0.4, -1, (r() - 0.5) * 0.4], 0.25 + r() * 0.3, 1 + r() * 2.5, 5, t => (t ? [...glow, 1] : [...glow.map(c => c * 0.5), 0.5]), { taper: 0.1, tip: 0.6 })
    }
  }
  // a few plants on top
  for (let k = 0; k < Math.floor(R / 3); k++) {
    const a = r() * TAU, d = r() * R * 0.6
    const x = Math.cos(a) * d, z = Math.sin(a) * d
    if (r() < 0.5) {
      const h = 0.8 + r() * 1.6
      g.tube([{ x, y: 0, z, r: 0.08 }, { x, y: h, z, r: 0.06 }], 5, [0.85, 0.83, 0.88, 0.1], { capEnd: false })
      g.blob(x, h + 0.1, z, 0.5 + r() * 0.4, 0.2, 0.5 + r() * 0.4, 1, (px, py) => (py < 0 ? [...glow, 1] : [...moss.map(c => c * 1.3), 0.1]))
    } else {
      g.crystal([x, -0.2, z], [(r() - 0.5) * 0.3, 1, (r() - 0.5) * 0.3], 0.25, 0.8 + r() * 1.6, 5, t => (t ? [...glow, 1] : [...glow.map(c => c * 0.5), 0.5]), { tip: 0.5 })
    }
  }
  return { geo: g, height: depth, radius: R, top: 0.1 }
}

/** A small floating rock, 1 to 4 m, a crystal or a root hanging from it. */
export function floatRockGeo(seed) {
  const r = rng(seed)
  const g = new Geo()
  const s = 1 + r() * 3
  const glow = ALIEN_GLOWS[Math.floor(r() * ALIEN_GLOWS.length)]
  g.rock(0, 0, 0, s, s * 0.6, s * 0.9, 1, (nx, ny) => (ny > 0.6 ? [0.35, 0.22, 0.45, 0.05] : [0.3, 0.28, 0.36, 0]), () => 0.8 + r() * 0.35, r() * TAU)
  g.crystal([0, -s * 0.3, 0], [(r() - 0.5) * 0.3, -1, (r() - 0.5) * 0.3], s * 0.18, s * 0.6, 5, t => (t ? [...glow, 1] : [...glow.map(c => c * 0.5), 0.5]), { tip: s * 0.3 })
  return { geo: g, height: s, radius: s }
}

/**
 * A skystair: stepping stones floating in a rising spiral from the ground to
 * an island in the sky - each a comfortable hop up from the last (the
 * vessel jump clears ~1.27 m: the same rise and spacing as the cloud
 * stairs, builders.js) - and on the island, a spire of light.
 */
export function skystairPlan(seed) {
  const r = rng(seed)
  const FIRST = 0.9, RISE = 0.78, RS = 8.5, SPACING = 2.4
  const height = 13 + r() * 9
  const n = Math.ceil((height - FIRST) / RISE)
  const dir = r() < 0.5 ? 1 : -1
  const steps = []
  for (let i = 0; i < n; i++) {
    const a = dir * (i * SPACING) / RS
    steps.push({ x: Math.cos(a) * RS, z: Math.sin(a) * RS, top: FIRST + i * RISE, a })
  }
  const islandTop = steps[n - 1].top + RISE
  const IR = RS - 1.3
  return {
    steps, islandTop, IR,
    build(stoneG, glowG, groundY) {
      const boxes = []
      for (const st of steps) {
        const s = new Geo()
        const rr = rng(Math.floor(r() * 1e6))
        // a slab: flat mossy top, rock tapering beneath
        const R = 1.45
        const top = s.vert(0, 0.05, 0, 0, 1, 0, [0.45, 0.28, 0.62, 0.15])
        const ring = []
        for (let k = 0; k < 9; k++) {
          const a = (k / 9) * TAU
          ring.push(s.vert(Math.cos(a) * R * (0.9 + rr() * 0.15), -0.05, Math.sin(a) * R * (0.9 + rr() * 0.15), 0, 1, 0, [0.36, 0.24, 0.5, 0.08]))
        }
        fan(s, top, ring, 1)
        s.rock(0, -0.55, 0, R * 0.95, 0.6, R * 0.9, 0, (nx, ny) => [0.3, 0.27, 0.36, 0], () => 0.85 + rr() * 0.25)
        s.crystal([0, -0.9, 0], [0, -1, 0], 0.18, 0.5, 4, [0.4, 1.0, 0.9, 1], { tip: 0.4 })
        stoneG.add(s, Matrix.Translation(st.x, groundY + st.top, st.z))
        boxes.push({ x: st.x, y: groundY + st.top - 0.3, z: st.z, w: 2.5, h: 0.6, d: 2.5, yaw: -st.a })
      }
      const isl = islandGeo(Math.floor(r() * 1e6), IR)
      stoneG.add(isl.geo, Matrix.Translation(0, groundY + islandTop, 0))
      // the island's walkable top - a 16-sided polygon of eight turned bands, like the cloud stairs'
      for (let k = 0; k < 8; k++) boxes.push({ x: 0, y: groundY + islandTop - 0.4, z: 0, w: 2 * IR * 0.95, h: 0.8, d: 2 * IR * 0.95 * Math.tan(Math.PI / 16), yaw: (k * Math.PI) / 8 })
      // a spire of light on top
      glowG.crystal([0, groundY + islandTop - 0.2, 0], [0, 1, 0], 0.55, 3.2, 6, t => (t ? [1.0, 0.95, 0.7, 1] : [0.5, 1.0, 0.9, 0.9]), { tip: 1.4, twist: 0.4 })
      boxes.push({ x: 0, y: groundY + islandTop + 1.6, z: 0, w: 1.2, h: 3.2, d: 1.2, yaw: 0 })
      return { boxes, summit: [0, groundY + islandTop, 0] }
    },
  }
}
