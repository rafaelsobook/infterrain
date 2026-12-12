import { Geo, rng } from './geo'
import { terrainHeight, WATER_LEVEL, riverDepthAt, riverSurfaceY } from './world'
import { ROADS } from './layout'
import { riverCenterX } from './river'
import { drawnHeight } from './ground'
import { keepClearFactor } from './keepclear'
import { inSiteFootprint } from './sites'
import { biomeWeightsAt } from './biomes'

// ── Bridges ─────────────────────────────────────────────────────────────────
//
// Nobody should have to wade. Wherever a road runs into water - a lake in its
// way, the river - a bridge carries it over; and every lake of any size has a
// boardwalk across it, shore to shore along its length, and the big ones a
// second across their width, so a lake is a place to cross, not to go round.
//
//   ROAD BRIDGES  where the road itself is wet (sampled every few metres along
//                 it): a stone bridge for a long crossing - a deck of dressed
//                 slabs between parapet walls on stone piers, lanterns at its
//                 ends - a timber one for a short; either from dry ground to
//                 dry ground, along the road.
//   BOARDWALKS    over a lake: planks on posts driven into its bed, a handrail
//                 each side, low over the water.
//   FOOTBRIDGES   over the river, every RIVER_EVERY metres of its length (the
//                 roads cross it at fords): timber, from bank to bank, high
//                 enough to clear it.
//
// Each rises from its shores in a gentle arch just high enough to clear the
// water (more for the river, which runs higher in its bed), and walks: its
// deck is a chain of ramp colliders, its rails and parapets solid, all in the
// camera-pass group (colliders.js) so a third-person camera doesn't snap in
// passing under one. Built with the special places (features.js's site
// chunks, one ring further out than props), in the same 'wood' and 'stone'
// materials - so a host's real surfaces (surface.js) are on them too.
//
// Found per chunk and deterministic: a road bridge belongs to the chunk its
// middle is in, a lake's to the chunk its middle is in (lakes are found on a
// 16 m grid over the 3x3 chunks round each, so the whole lake is always seen
// by the chunk that builds it). Never where something else keeps the ground:
// a kept-clear spot (keepclear.js), a special place's footprint, the lava
// fields.

const CHUNK = 256
const CELL = 16
const ROAD_STEP = 3
// a lake under this area has no boardwalk (5 cells - ~1300 m2); a second one across it past this
const MIN_LAKE_CELLS = 5
const CROSS_LAKE_CELLS = 14
const MAX_SPAN = 240
const RIVER_EVERY = 450
const MIN_SPAN = 14

// water over this point: { surface, ground } - a lake (the land under WATER_LEVEL) or the river
function waterAt(x, z) {
  const g = terrainHeight(x, z)
  if (g < WATER_LEVEL - 0.15) return { surface: WATER_LEVEL, ground: g }
  const d = riverDepthAt(x, z)
  if (d > 0.25) return { surface: riverSurfaceY(z), ground: g }
  return null
}
// dry: no water over it, and the ground well over the lakes' level - and over the river's own,
// which runs metres higher in its bed (a bank at the river's edge is not yet dry ground)
const nearRiver = (x, z) => Math.abs(x - riverCenterX(z)) < 140
const dryAt = (x, z) => {
  if (waterAt(x, z)) return false
  const g = terrainHeight(x, z)
  if (g <= WATER_LEVEL + 0.35) return false
  if (nearRiver(x, z) && g < riverSurfaceY(z) + 0.45) return false
  return true
}
// (keepClearFactor eases from 0 inside a kept-clear circle to 1 past its fade: only its inside
// and the near part of the fade are kept from bridges - a lake beyond a castle's wall isn't)
const blocked = (x, z) => keepClearFactor(x, z) < 0.35 || inSiteFootprint(x, z) || biomeWeightsAt(x, z).emberfrost > 0.3

// ── finding them ─────────────────────────────────────────────────────────────

// march from (x, z) along (ux, uz) until the ground is dry, up to `max` metres: where a span lands
function shoreFrom(x, z, ux, uz, max) {
  for (let s = 0; s <= max; s += 2) {
    const px = x + ux * s, pz = z + uz * s
    if (dryAt(px, pz)) return { x: px, z: pz, s }
  }
  return null
}

function roadBridgesIn(ox, oz) {
  const out = []
  const pad = 140
  const inside = (x, z) => x >= ox && x < ox + CHUNK && z >= oz && z < oz + CHUNK
  const near = (x, z) => x >= ox - pad && x < ox + CHUNK + pad && z >= oz - pad && z < oz + CHUNK + pad
  ROADS.forEach((road, ri) => {
    let run = null
    const close = () => {
      if (!run) return
      const r = run
      run = null
      // out along the road both ways to dry ground
      const a = shoreFrom(r.a.x, r.a.z, -r.ux, -r.uz, 40), b = shoreFrom(r.b.x, r.b.z, r.ux, r.uz, 40)
      if (!a || !b) return
      const span = Math.hypot(b.x - a.x, b.z - a.z)
      const mx = (a.x + b.x) / 2, mz = (a.z + b.z) / 2
      if (span < 6 || span > MAX_SPAN || !inside(mx, mz)) return
      out.push({ kind: 'road', key: `road${ri}_${Math.round(mx)}_${Math.round(mz)}`, a, b, surface: r.surface, river: r.river })
    }
    for (let i = 0; i < road.length - 1; i++) {
      const p0 = road[i], p1 = road[i + 1]
      const len = Math.hypot(p1.x - p0.x, p1.z - p0.z)
      const ux = (p1.x - p0.x) / len, uz = (p1.z - p0.z) / len
      for (let s = 0; s < len; s += ROAD_STEP) {
        const x = p0.x + ux * s, z = p0.z + uz * s
        if (!near(x, z)) { close(); continue }
        const w = waterAt(x, z)
        if (w) {
          if (!run) run = { a: { x, z }, b: { x, z }, ux, uz, surface: w.surface, river: w.surface > WATER_LEVEL + 0.01, dry: 0 }
          run.b = { x, z }
          run.surface = Math.max(run.surface, w.surface)
          run.dry = 0
        } else if (run && (run.dry += ROAD_STEP) > 9) close()
      }
    }
    close()
  })
  return out
}

// the coarse wet grid, kept: a cell is wet if the land at its corner is under the lakes' water
const wetCache = new Map()
function wetCell(gx, gz) {
  const key = gx * 100003 + gz
  let v = wetCache.get(key)
  if (v === undefined) {
    if (wetCache.size > 250000) wetCache.clear()
    v = terrainHeight(gx * CELL, gz * CELL) < WATER_LEVEL - 0.3 ? 1 : 0
    wetCache.set(key, v)
  }
  return v
}

function lakeBridgesIn(ox, oz) {
  const out = []
  const gx0 = Math.floor((ox - CHUNK) / CELL), gz0 = Math.floor((oz - CHUNK) / CELL)
  const n = (3 * CHUNK) / CELL
  const seen = new Uint8Array(n * n)
  // a lake whose middle is in this chunk has water in it: start only from this chunk's own
  // cells, and flood out from there - a dry chunk costs its own 256 cells (kept), no more
  const own = CHUNK / CELL
  for (let j = own; j < 2 * own; j++) for (let i = own; i < 2 * own; i++) {
    const s = j * n + i
    if (seen[s] || !wetCell(gx0 + i, gz0 + j)) continue
    // this lake's cells
    const cells = []
    let touches = false
    const stack = [s]
    seen[s] = 1
    while (stack.length) {
      const c = stack.pop()
      const ci = c % n, cj = (c / n) | 0
      cells.push([gx0 + ci, gz0 + cj])
      if (ci === 0 || cj === 0 || ci === n - 1 || cj === n - 1) touches = true
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const a = ci + di, b = cj + dj
        if (a < 0 || b < 0 || a >= n || b >= n) continue
        const k = b * n + a
        if (!seen[k] && wetCell(gx0 + a, gz0 + b)) { seen[k] = 1; stack.push(k) }
      }
    }
    if (touches || cells.length < MIN_LAKE_CELLS) continue
    let cx = 0, cz = 0
    for (const [a, b] of cells) { cx += a * CELL; cz += b * CELL }
    cx /= cells.length; cz /= cells.length
    if (!(cx >= ox && cx < ox + CHUNK && cz >= oz && cz < oz + CHUNK)) continue
    if (blocked(cx, cz)) continue
    // its long axis (the cells' principal direction) - and across it
    let sxx = 0, szz = 0, sxz = 0
    for (const [a, b] of cells) { const dx = a * CELL - cx, dz = b * CELL - cz; sxx += dx * dx; szz += dz * dz; sxz += dx * dz }
    const ang = 0.5 * Math.atan2(2 * sxz, sxx - szz)
    const axes = [[Math.cos(ang), Math.sin(ang)]]
    if (cells.length >= CROSS_LAKE_CELLS) axes.push([-Math.sin(ang), Math.cos(ang)])
    axes.forEach(([ux, uz], k) => {
      // the centroid may be on an island or a shoal: start from the wettest point near it
      const a = shoreFrom(cx, cz, -ux, -uz, MAX_SPAN / 2), b = shoreFrom(cx, cz, ux, uz, MAX_SPAN / 2)
      if (!a || !b) return
      const span = Math.hypot(b.x - a.x, b.z - a.z)
      if (span < MIN_SPAN || span > MAX_SPAN) return
      if (blocked(a.x, a.z) || blocked(b.x, b.z)) return
      out.push({ kind: 'lake', key: `lake${Math.round(cx)}_${Math.round(cz)}_${k}`, a, b, surface: WATER_LEVEL, river: false })
    })
  }
  return out
}

function riverBridgesIn(ox, oz) {
  const out = []
  for (let k = Math.ceil((oz - 120) / RIVER_EVERY); k * RIVER_EVERY + 120 < oz + CHUNK; k++) {
    const z = k * RIVER_EVERY + 120
    const x = riverCenterX(z)
    if (!(x >= ox && x < ox + CHUNK && z >= oz)) continue
    if (riverDepthAt(x, z) < 0.4) continue
    const a = shoreFrom(x, z, -1, 0, 90), b = shoreFrom(x, z, 1, 0, 90)
    if (!a || !b) continue
    const span = b.x - a.x
    if (span < MIN_SPAN || span > MAX_SPAN || blocked(a.x, a.z) || blocked(b.x, b.z)) continue
    out.push({ kind: 'river', key: `river${Math.round(z)}`, a, b, surface: riverSurfaceY(z), river: true })
  }
  return out
}

/** The bridges belonging to the chunk at (ox, oz) - see the header. */
export function bridgesInChunk(ox, oz) {
  return [...roadBridgesIn(ox, oz), ...lakeBridgesIn(ox, oz), ...riverBridgesIn(ox, oz)].filter(b => !blocked((b.a.x + b.b.x) / 2, (b.a.z + b.b.z) / 2))
}

// ── building one ─────────────────────────────────────────────────────────────

const WOOD = [0.47, 0.34, 0.21, 0], WOOD_DARK = [0.32, 0.23, 0.14, 0], RAIL = [0.52, 0.4, 0.26, 0]
const STONE = [0.6, 0.58, 0.53, 0], STONE_DARK = [0.45, 0.43, 0.4, 0]
const LANTERN = [1.0, 0.82, 0.5, 1]

/**
 * Builds bridge `b` (bridgesInChunk's) into ctx - its meshes into
 * ctx.meshes, its colliders into ctx.colliders (features.js's site context).
 */
export function buildBridge(ctx, b) {
  const r = rng(Math.floor(Math.abs(b.a.x * 13.1 + b.a.z * 7.7)) + 3)
  const dx = b.b.x - b.a.x, dz = b.b.z - b.a.z
  const L = Math.hypot(dx, dz)
  const ux = dx / L, uz = dz / L
  // the right-hand side, looking from a to b
  const nx = uz, nz = -ux
  const yaw = Math.atan2(dx, dz)
  const stone = b.kind === 'road' && L >= 26
  const width = b.kind === 'road' ? (stone ? 6.6 : 5) : b.kind === 'river' ? 3 : 2.5
  const clearance = b.river ? 1.9 : b.kind === 'road' ? 1.5 : 0.85
  // the ground as the game draws it (and walks on it) - the ideal terrainHeight can stand half a metre
  // off it near a bank, which left the deck's end a step nobody could climb
  const ground = (x, z) => (ctx.step ? drawnHeight(x, z, ctx.step) : terrainHeight(x, z))
  const yA = ground(b.a.x, b.a.z) + 0.1, yB = ground(b.b.x, b.b.z) + 0.1
  const n = Math.max(3, Math.ceil(L / 2.2))
  // the arch: just high enough over the water at every point of it
  let arch = 0
  for (let i = 1; i < n; i++) {
    const t = i / n
    const x = b.a.x + dx * t, z = b.a.z + dz * t
    const w = waterAt(x, z)
    const lift = (w ? w.surface : terrainHeight(x, z)) + clearance - (yA + (yB - yA) * t)
    const s = Math.sin(Math.PI * t)
    if (lift > 0 && s > 0.04) arch = Math.max(arch, lift / s)
  }
  arch = Math.min(arch, 9)
  const deckAt = t => yA + (yB - yA) * t + arch * Math.sin(Math.PI * t)
  const at = (t, side = 0) => [b.a.x + dx * t + nx * side, deckAt(t), b.a.z + dz * t + nz * side]

  const geo = new Geo()
  const glow = new Geo()
  const C = ctx.colliders
  const thick = stone ? 0.55 : 0.14
  const railH = stone ? 0.95 : 1.05
  for (let i = 0; i < n; i++) {
    const t0 = i / n, t1 = (i + 1) / n
    const [x0, y0, z0] = at(t0), [x1, y1, z1] = at(t1)
    const run = Math.hypot(x1 - x0, z1 - z0)
    const len = Math.hypot(run, y1 - y0) * 1.02
    const pitch = -Math.atan2(y1 - y0, run)
    const mx = (x0 + x1) / 2, my = (y0 + y1) / 2, mz = (z0 + z1) / 2
    const k = 0.88 + r() * 0.24
    // the deck - and walking on it
    geo.box(mx, my - thick / 2, mz, width, thick, len, yaw, scale(stone ? STONE : WOOD, k), pitch)
    C.ramp(x0, y0, z0, x1, y1, z1, width, 0.4, true)
    // its sides
    for (const side of [-1, 1]) {
      const sx = nx * side * (width / 2 - (stone ? 0.22 : 0.06)), sz = nz * side * (width / 2 - (stone ? 0.22 : 0.06))
      if (stone) {
        // a parapet wall, a coping stone along its top
        geo.box(mx + sx, my + railH / 2, mz + sz, 0.44, railH, len, yaw, scale(STONE_DARK, k), pitch)
        geo.box(mx + sx, my + railH + 0.06, mz + sz, 0.56, 0.12, len, yaw, scale(STONE, k * 1.05), pitch)
      } else {
        // a handrail on its posts, and a stringer under the deck's edge
        geo.box(mx + sx, my + railH, mz + sz, 0.1, 0.1, len, yaw, scale(RAIL, k), pitch)
        geo.box(mx + sx, my - thick - 0.16, mz + sz, 0.16, 0.28, len, yaw, scale(WOOD_DARK, k), pitch)
      }
      // (frictionless: a body pressed against it slides along it, never sticks)
      C.box(mx + sx, my + railH / 2 + 0.1, mz + sz, 0.25, railH + 0.2, len, yaw, pitch, true, 0)
    }
    // posts (timber) every other segment, piers (stone) every fourth - down into the bed
    const every = stone ? 4 : 2
    if (i % every === 0 && i > 0) {
      const [px, py, pz] = at(t0)
      const bed = terrainHeight(px, pz) - 0.6
      if (py - bed > 0.6) {
        if (stone) {
          const h = py - thick - bed
          geo.box(px, bed + h / 2, pz, width * 0.9, h, 1.6, yaw, scale(STONE_DARK, 0.9 + r() * 0.15))
          // its cutwaters, up- and downstream
          for (const side of [-1, 1]) geo.box(px + nx * side * width * 0.5, bed + h * 0.45, pz + nz * side * width * 0.5, 1.1, h * 0.9, 1.1, yaw + Math.PI / 4, scale(STONE_DARK, 0.85))
        } else {
          for (const side of [-1, 1]) {
            const sx = nx * side * (width / 2 - 0.12), sz = nz * side * (width / 2 - 0.12)
            const top = py + railH + 0.05, h = top - bed
            geo.box(px + sx, bed + h / 2, pz + sz, 0.2, h, 0.2, yaw, scale(WOOD_DARK, 0.9 + r() * 0.2))
          }
          // a cross-beam under the deck between them
          geo.box(px, py - thick - 0.2, pz, width, 0.2, 0.22, yaw, scale(WOOD_DARK, 0.9))
        }
      }
    }
  }
  // walking on from the land: a ramp at each end from under the ground (wherever the drawn ground
  // is, its surface comes up out of it) to the deck's end - no step to climb
  for (const [t, dir] of [[0, -1], [1, 1]]) {
    const [ex, ey, ez] = at(t)
    const fx = ex + ux * dir * 3.2, fz = ez + uz * dir * 3.2
    C.ramp(fx, ground(fx, fz) - 0.45, fz, ex, ey, ez, width, 0.6, true)
    // and its look: the deck's last planks (or slabs) dipping into the bank
    const fy = ground(fx, fz) - 0.15
    const run = Math.hypot(ex - fx, ez - fz), len = Math.hypot(run, ey - fy)
    // (+z runs a to b: at a's end it climbs toward the deck, at b's it falls away from it)
    geo.box((ex + fx) / 2, (ey + fy) / 2 - thick / 2, (ez + fz) / 2, width, thick, len, yaw, scale(stone ? STONE : WOOD, 0.92), dir > 0 ? Math.atan2(ey - fy, run) : -Math.atan2(ey - fy, run))
  }
  // the ends: timber posts at the abutments; on a stone bridge, lanterns on tall posts
  for (const t of [0, 1]) {
    const [px, py, pz] = at(t)
    for (const side of [-1, 1]) {
      const sx = nx * side * (width / 2 + 0.1), sz = nz * side * (width / 2 + 0.1)
      const ground = terrainHeight(px + sx, pz + sz)
      const top = py + (stone ? 2.6 : railH + 0.15)
      const h = top - ground + 0.4
      if (stone) {
        geo.box(px + sx, ground - 0.4 + h / 2, pz + sz, 0.6, h, 0.6, yaw, scale(STONE_DARK, 0.95))
        glow.box(px + sx, top + 0.25, pz + sz, 0.34, 0.42, 0.34, yaw, LANTERN)
        geo.box(px + sx, top + 0.5, pz + sz, 0.5, 0.1, 0.5, yaw, scale(STONE, 0.9))
      } else {
        geo.box(px + sx, ground - 0.4 + h / 2, pz + sz, 0.22, h, 0.22, yaw, scale(WOOD_DARK, 0.95))
      }
      C.box(px + sx, ground + h / 2 - 0.4, pz + sz, stone ? 0.6 : 0.24, h, stone ? 0.6 : 0.24, yaw, 0, true)
    }
  }
  const meshes = []
  const mesh = geo.toMesh(`bridge_${b.key}`, ctx.scene, ctx.material(stone ? 'stone' : 'wood'))
  mesh.freezeWorldMatrix()
  meshes.push(mesh)
  if (glow.vertexCount) {
    const g = glow.toMesh(`bridge_${b.key}_lanterns`, ctx.scene, ctx.material('gold'))
    g.freezeWorldMatrix()
    meshes.push(g)
  }
  for (const m of meshes) { m.isPickable = false; ctx.meshes.push(m) }
  return { kind: 'bridge', key: b.key, road: b.kind === 'road', stone, from: b.a, to: b.b, length: L, deck: deckAt(0.5) }
}
const scale = (c, k) => [c[0] * k, c[1] * k, c[2] * k, c[3] ?? 0]
