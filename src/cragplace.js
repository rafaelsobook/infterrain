// Where the crags (crags.js) stand, and what keeps out of them - pure maths
// with no Babylon in it, so the forest, the grass and the props can ask it
// without pulling the renderer in (and a game server could ask it too).
// See crags.js for the whole story.

import { SPAWN_X, SPAWN_Z, roadDistance, clearingAt, WATER_LEVEL } from './layout'
import { riverCenterX, getTerrainStep } from './river'
import { biomeWeightsAt } from './biomes'
import { overlapsKeepClear, keepClearVersion } from './keepclear'
import { inSiteFootprint } from './sites'
import { terrainHeight } from './world'
import { drawnHeight } from './ground'
import { realmCoordAt, inRealmFootprint } from './realms'
import { makeSpec, pickKind, cragColumn, cragPoint } from './cragshape'
import { ancientTreesIn } from './forestmap'

export const CRAG_CELL = 380
const SEED = 5821
// how far a formation's footprint stays from things
const ROAD_GAP = 70
const HUB_GAP = 480
const RIVER_GAP = 100
const SITE_GAP = 30

function hash(a, b, seed) {
  let v = (seed * 1234567 + a * 374761393 + b * 668265263) | 0
  v = Math.imul(v ^ (v >>> 13), 1274126177)
  return ((v ^ (v >>> 16)) >>> 0) / 4294967296
}

// the host's own spots crags keep out of - see setCragAvoid
let avoid = []
export let avoidVersion = 0
/** Spots crags keep out of, [{ x, z, r }] - nothing else in the world changes for them. */
export function setCragAvoid(list) {
  avoid = Array.isArray(list) ? list.filter(s => s && Number.isFinite(s.x) && Number.isFinite(s.z) && Number.isFinite(s.r)) : []
  avoidVersion++
  cellCache.clear()
}

let enabled = true
/** Crags on (the default) or off - off, there are none, and nothing keeps out of them. */
export function setCragsEnabled(on) {
  enabled = !!on
  cellCache.clear()
}

export const groundAt = (x, z) => drawnHeight(x, z, getTerrainStep())

// ── placement ─────────────────────────────────────────────────────────────

function spotFree(x, z) {
  if (Math.hypot(x - SPAWN_X, z - SPAWN_Z) < HUB_GAP) return false
  if (roadDistance(x, z) < ROAD_GAP) return false
  if (Math.abs(x - riverCenterX(z)) < RIVER_GAP) return false
  if (overlapsKeepClear(x, z, 10)) return false
  if (clearingAt(x, z) > 0.01) return false
  const b = biomeWeightsAt(x, z)
  // not in the lava rift, nor the Crystal Hollows (a host mines their crystals) - the
  // meadows, the barrens and the needle groves take a crag in their own colours
  if (b.emberfrost + b.crystal > 0.08) return false
  if (inSiteFootprint(x, z, SITE_GAP)) return false
  if (inRealmFootprint(x, z, 10)) return false
  for (const s of avoid) if (Math.hypot(x - s.x, z - s.z) < s.r) return false
  return true
}

// the whole footprint, ring by ring, and the ground it stands on
function fits(f) {
  if (!spotFree(f.x, f.z)) return false
  // the host's spots: no part of the rock over one
  for (const s of avoid) if (Math.hypot(s.x - f.x, s.z - f.z) < s.r + f.R) return false
  // the ancient trees keep their glades (a host may send players to them)
  const reach = f.R + 90
  for (const t of ancientTreesIn(f.x - reach, f.z - reach, reach * 2)) {
    if (Math.hypot(t.x - f.x, t.z - f.z) < f.R + (t.glade || 30) + 10) return false
  }
  let lo = Infinity, hi = -Infinity
  for (const [rf, n] of [[1, 20], [0.6, 12], [0.3, 6]]) {
    for (let k = 0; k < n; k++) {
      const a = (k + rf) / n * Math.PI * 2
      const x = f.x + Math.cos(a) * f.R * rf, z = f.z + Math.sin(a) * f.R * rf
      if (!spotFree(x, z)) return false
      const h = terrainHeight(x, z)
      if (h < WATER_LEVEL + 2) return false
      lo = Math.min(lo, h); hi = Math.max(hi, h)
    }
  }
  // a hillside steeper than this would bury one side of it to the top
  return hi - lo < f.H * 0.42
}

const cellCache = new Map()
let cacheKeep = -1

function cellCrag(ix, iz) {
  if (!enabled) return null
  // a new keep-clear or avoid list places them all again
  const kv = keepClearVersion() * 1000 + avoidVersion
  if (kv !== cacheKeep) { cellCache.clear(); cacheKeep = kv }
  const key = ix * 100003 + iz
  let f = cellCache.get(key)
  if (f !== undefined) return f
  f = null
  const x = (ix + 0.25 + hash(ix, iz, SEED + 1) * 0.5) * CRAG_CELL
  const z = (iz + 0.25 + hash(ix, iz, SEED + 2) * 0.5) * CRAG_CELL
  const t = realmCoordAt(x, z)
  // the Cragstone Heights are full of them; none in the alien world
  const chance = t > 4.9 ? 0 : t > 3.1 && t < 3.95 ? 0.9 : 0.58
  if (hash(ix, iz, SEED + 3) < chance) {
    const seed = (Math.imul(ix, 92821) ^ Math.imul(iz, 68917) ^ SEED) >>> 0
    const g = groundAt(x, z)
    // the drawn kind; if it does not fit, the same smaller, then a butte, then a spire
    const first = pickKind(hash(ix, iz, SEED + 4))
    const tries = [[first, 1], [first, 0.75], [first, 0.58], ['butte', 0.8], ['spire', 0.8]]
    for (const [kind, sc] of tries) {
      const spec = makeSpec(kind, seed, x, z, g, sc)
      if (fits(spec)) { f = spec; break }
    }
  }
  if (f) f.key = `crag_${ix}_${iz}`
  if (cellCache.size > 6000) cellCache.delete(cellCache.keys().next().value)
  cellCache.set(key, f)
  return f
}

/** Every formation whose centre is within `radius` of (x, z), nearest first. */
export function cragsNear(x, z, radius = 1000) {
  const out = []
  const c0x = Math.floor((x - radius) / CRAG_CELL), c1x = Math.floor((x + radius) / CRAG_CELL)
  const c0z = Math.floor((z - radius) / CRAG_CELL), c1z = Math.floor((z + radius) / CRAG_CELL)
  for (let iz = c0z; iz <= c1z; iz++)
    for (let ix = c0x; ix <= c1x; ix++) {
      const f = cellCrag(ix, iz)
      if (!f) continue
      const d = Math.hypot(f.x - x, f.z - z)
      if (d <= radius) out.push({ kind: f.kind, key: f.key, x: f.x, z: f.z, r: f.R, height: f.H, top: f.top, distance: d, spec: f })
    }
  return out.sort((a, b) => a.distance - b.distance)
}

/**
 * True when (x, z) is in a formation's rock at knee height (plus `margin`) -
 * the ground there is under rock, so nothing should grow or stand on it.
 * Open ground inside a formation (under an arch, the floor of a canyon) is
 * not in it.
 */
export function inCragFootprint(x, z, margin = 0) {
  if (!enabled) return false
  const ix = Math.floor(x / CRAG_CELL), iz = Math.floor(z / CRAG_CELL)
  for (let dz = -1; dz <= 1; dz++)
    for (let dx = -1; dx <= 1; dx++) {
      const f = cellCrag(ix + dx, iz + dz)
      if (!f) continue
      if (Math.hypot(x - f.x, z - f.z) > f.R + margin) continue
      const col = cragColumn(f, groundAt, x, z)
      if (col.near > margin) continue
      if (cragPoint(f, col, x, col.g + 0.8, z) < margin) return true
    }
  return false
}

