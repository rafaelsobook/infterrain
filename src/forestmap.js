// ── Where the woods are ────────────────────────────────────────────────────
//
// Pure math, like biomes.js: this file answers "how thick is the forest here
// and what grows in it", forest.js grows the trees from it and terrain.js
// darkens the ground under it (the forest floor).
//
// The shape of it, from what makes a wood worth walking into (landscape
// preference research - coherence, legibility, a little mystery - and the
// way the best game forests are built):
//   - FORESTS, not a sprinkle. Big woods hundreds of metres across with soft
//     ragged edges, open land between them, so a forest reads as a place you
//     enter and leave - a domain-warped noise field
//   - GROVES out in the open, a few trees together, the way woods spread
//   - GLADES inside the woods - pockets of light to come out into
//   - RINGS round the world's clearings (layout.js): every clearing becomes a
//     glade with a wall of trees round it, and some hold an ancient tree, a
//     landmark you can see across the glade
//   - STANDS: one kind of tree dominates a stretch of forest (spruce on high
//     ground, oak in the lowlands, birch by water and in bright groves), so
//     each wood has its own character instead of a uniform mix
//
// Kept clear exactly as the rest of the world is: the spawn hub, the roads
// (trees stop 12 short of a road's centreline, thinner along its verges), the
// river channel, the host's kept-clear spots (castles, graveyards, towers -
// keepclear.js), the strange lands' own growth (biomes.js), steep mountain
// sides. The special places and slopes are checked per tree by forest.js.

import { hash, smooth, smoothstep, clamp01, lerp, fbm } from './noise'
import { SPAWN_X, SPAWN_Z, roadDistance, clearingAt, clearingApronAt, getClearing, CLEAR_CELL } from './layout'
import { keepClearFactor, keepClearVersion } from './keepclear'
import { foliageSuppression } from './biomes'
import { getMountainFactor, terrainHeight, inRiverChannel, WATER_LEVEL } from './world'
import { riverCenterX } from './river'
import { inSiteFootprint } from './sites'
import { realmForestScale, realmWeightsAt, inRealmFootprint } from './realms'

const SEED = 9137

// the forest's own lattice - the terrain grid's spacing at the vessel's verts
// (17), so the forest floor the terrain paints is read at exactly the points
// it is cached at. Smooth over far more than this, so interpolating it is exact
// enough for scattering too
export const FOREST_LAT = 16

// hub: no trees near the spawn, the odd grove from HUB_CLEAR, full woods by HUB_FULL
const HUB_CLEAR = 330
const HUB_FULL = 720
// roads: nothing within ROAD_CLEAR of a centreline (the road and its shoulder
// are levelled to 30, world.js), thinned along the verge out to ROAD_VERGE
export const ROAD_CLEAR = 12
export const ROAD_VERGE = 26

// ── the forest's own shape ────────────────────────────────────────────────
function shape(x, z) {
  // domain warp - bends the woods' outlines into lobes and inlets
  const wx = x + (fbm(x * 0.0012, z * 0.0012, SEED + 1, 2) - 0.5) * 640
  const wz = z + (fbm(x * 0.0012 + 41.3, z * 0.0012 - 17.9, SEED + 2, 2) - 0.5) * 640
  // the big woods - hundreds of metres across
  const big = fbm(wx * 0.00115, wz * 0.00115, SEED + 3, 4)
  let f = smoothstep(0.42, 0.51, big)
  // groves out in the open
  const grove = fbm(wx * 0.0052, wz * 0.0052, SEED + 4, 3)
  f = Math.max(f, smoothstep(0.575, 0.675, grove) * 0.85)
  // glades inside the woods
  const glade = fbm(x * 0.0065, z * 0.0065, SEED + 5, 2)
  f *= 1 - smoothstep(0.69, 0.77, glade) * 0.92
  return f
}

// ── where it may grow at all ──────────────────────────────────────────────
function lattice(x, z) {
  const hub = smoothstep(HUB_CLEAR, HUB_FULL, Math.hypot(x - SPAWN_X, z - SPAWN_Z))
  if (hub <= 0) return 0
  const keep = keepClearFactor(x, z)
  if (keep <= 0) return 0
  const clr = clearingAt(x, z)
  if (clr >= 0.999) return 0
  const rd = roadDistance(x, z)
  if (rd < ROAD_CLEAR - 4) return 0
  let f = shape(x, z)
  // a wall of trees round every clearing - ragged, with gaps, so from above
  // it is a glade in a wood and not a ring
  const apron = clearingApronAt(x, z) * (1 - clr)
  if (apron > 0) {
    const ragged = fbm(x * 0.021, z * 0.021, SEED + 6, 2)
    f = Math.max(f, smoothstep(0.15, 0.75, apron) * smoothstep(0.32, 0.6, ragged) * 0.92)
  }
  f *= 1 - clr
  // the lattice can only see a road coarsely - forest.js checks each tree's
  // own distance, this keeps the floor's darkening off the road
  f *= smoothstep(ROAD_CLEAR - 4, ROAD_VERGE + 4, rd)
  // the strange lands grow their own
  f *= 1 - foliageSuppression(x, z, 'tree')
  // thin on the mountains - only spruce gets up there (speciesAt)
  const mf = getMountainFactor(x, z)
  if (mf > 0.3) f *= lerp(1, 0.4, clamp01((mf - 0.3) / 0.4))
  // each realm grows its own kind of wood (realms.js) - a jungle in the
  // Tangle, groves in open flower meadow, sparse on the heights and in the
  // graves - and nothing where a realm's landmark stands
  f *= realmForestScale(x, z)
  if (inRealmFootprint(x, z, 6)) f *= 0.2
  return clamp01(f * hub * (0.25 + 0.75 * keep))
}

const cache = new Map()
const CACHE_MAX = 200000
let cacheVersion = -1

function latAt(ix, iz) {
  const v = keepClearVersion()
  if (v !== cacheVersion) { cache.clear(); cacheVersion = v }
  const key = ix * 1000003 + iz
  let d = cache.get(key)
  if (d === undefined) {
    d = lattice(ix * FOREST_LAT, iz * FOREST_LAT)
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value)
    cache.set(key, d)
  }
  return d
}

/**
 * How thick the forest is here, 0 open land .. 1 deep woods. Interpolated off
 * a FOREST_LAT lattice - the per-tree rules (exact road distance, the river,
 * the special places, slope) are forest.js's.
 */
export function forestDensity(x, z) {
  const gx = x / FOREST_LAT, gz = z / FOREST_LAT
  const ix = Math.floor(gx), iz = Math.floor(gz)
  const tx = gx - ix, tz = gz - iz
  return lerp(lerp(latAt(ix, iz), latAt(ix + 1, iz), tx), lerp(latAt(ix, iz + 1), latAt(ix + 1, iz + 1), tx), tz)
}

/**
 * The canopy over the ground here, 0..1 - what terrain.js darkens the forest
 * floor by. The density, eased so groves shade their own ground but open
 * land with a tree or two stays meadow.
 */
export function forestCover(x, z) {
  const d = forestDensity(x, z)
  return smoothstep(0.18, 0.85, d)
}

// ── what grows ────────────────────────────────────────────────────────────
export const SPECIES = ['oak', 'birch', 'pine', 'spruce']

/**
 * The mix of trees here as weights over SPECIES (summing to 1). Stands, not
 * salt and pepper: a slow field picks conifers or broadleaf for a stretch of
 * woods, high ground and mountains lean to spruce, the river and bright
 * groves to birch.
 */
export function speciesAt(x, z, groundY = 0) {
  const conif = fbm(x * 0.00085 + 77.7, z * 0.00085 - 41.3, SEED + 11, 3)
  let c = smoothstep(0.44, 0.6, conif)
  c = Math.max(c, smoothstep(30, 70, groundY) * 0.8)
  const mf = getMountainFactor(x, z)
  if (mf > 0.25) c = Math.max(c, clamp01((mf - 0.25) / 0.3))
  // the Tangle is broadleaf jungle, the Heights pine and spruce
  const rw = realmWeightsAt(x, z)
  c *= 1 - rw.vine * 0.75
  c = Math.max(c, rw.rocky * 0.8)
  // spruce or pine among the conifers - its own slower field
  const sp = smoothstep(0.4, 0.62, fbm(x * 0.0021 - 13.1, z * 0.0021 + 9.4, SEED + 12, 2))
  // birch: by the river and in its own bright stands
  const riverNear = 1 - smoothstep(60, 180, Math.abs(x - riverCenterX(z)))
  const bz = smoothstep(0.56, 0.68, fbm(x * 0.0034 + 3.3, z * 0.0034 + 7.7, SEED + 13, 2))
  const birch = clamp01(Math.max(bz, riverNear * 0.7)) * (1 - c * 0.7)
  const oak = (1 - c) * (1 - birch)
  const spruce = c * (0.25 + 0.75 * sp)
  const pine = c * (1 - (0.25 + 0.75 * sp))
  const sum = oak + birch + pine + spruce || 1
  return { oak: oak / sum, birch: birch / sum, pine: pine / sum, spruce: spruce / sum }
}

/** Pick one of SPECIES from speciesAt's weights with a 0..1 roll. */
export function pickSpecies(w, roll) {
  let acc = 0
  for (const s of SPECIES) {
    acc += w[s]
    if (roll < acc) return s
  }
  return SPECIES[SPECIES.length - 1]
}

// ── ancient trees ─────────────────────────────────────────────────────────
// A landmark: an old giant, three or four times anything round it, at the
// heart of some of the clearings (seen right across the glade) and, rarely,
// deep in the woods. Placed per clearing cell / per ANCIENT_CELL, by hash.
const ANCIENT_CELL = 520

function clearingAncient(cx, cz) {
  const cl = getClearing(cx, cz)
  if (!cl) return null
  if (hash(cx * 3 + 1, cz * 5 + 2, SEED + 21) > 0.5) return null
  // not where the host has put something of its own (a graveyard in a
  // clearing is kept clear) - anything kept at all here skips the tree
  if (keepClearFactor(cl.wx, cl.wz) < 0.999) return null
  if (foliageSuppression(cl.wx, cl.wz, 'tree') > 0.05) return null
  if (getMountainFactor(cl.wx, cl.wz) > 0.3) return null
  if (roadDistance(cl.wx, cl.wz) < 40) return null
  return { x: cl.wx, z: cl.wz, seed: (cx * 7349 + cz * 1931) >>> 0, glade: cl.innerR }
}

function deepAncient(ix, iz) {
  if (hash(ix, iz, SEED + 31) > 0.4) return null
  const x = (ix + 0.2 + hash(ix, iz, SEED + 32) * 0.6) * ANCIENT_CELL
  const z = (iz + 0.2 + hash(ix, iz, SEED + 33) * 0.6) * ANCIENT_CELL
  if (forestDensity(x, z) < 0.8) return null
  if (roadDistance(x, z) < 60) return null
  return { x, z, seed: (ix * 9277 + iz * 3343 + 17) >>> 0, glade: 0 }
}

// where a giant can really stand: off the special places and the river, above
// the water, on ground near enough level for its roots
function standsHere(t) {
  if (inSiteFootprint(t.x, t.z, 24) || inRiverChannel(t.x, t.z, 30)) return false
  const g = terrainHeight(t.x, t.z)
  if (g < WATER_LEVEL + 2) return false
  const slope = Math.hypot(terrainHeight(t.x + 4, t.z) - g, terrainHeight(t.x, t.z + 4) - g) / 4
  return slope < 0.3
}
const giantCache = new Map()

/** The ancient trees whose trunks stand in [ox, ox+size) x [oz, oz+size). */
export function ancientTreesIn(ox, oz, size) {
  const out = []
  const inside = t => {
    if (!t || t.x < ox || t.x >= ox + size || t.z < oz || t.z >= oz + size) return false
    const key = `${Math.round(t.x)},${Math.round(t.z)}`
    let ok = giantCache.get(key)
    if (ok === undefined) { ok = standsHere(t); giantCache.set(key, ok) }
    return ok
  }
  for (let cz = Math.floor(oz / CLEAR_CELL) - 1; cz <= Math.floor((oz + size) / CLEAR_CELL) + 1; cz++)
    for (let cx = Math.floor(ox / CLEAR_CELL) - 1; cx <= Math.floor((ox + size) / CLEAR_CELL) + 1; cx++) {
      const t = clearingAncient(cx, cz)
      if (inside(t)) out.push(t)
    }
  for (let iz = Math.floor(oz / ANCIENT_CELL); iz <= Math.floor((oz + size) / ANCIENT_CELL); iz++)
    for (let ix = Math.floor(ox / ANCIENT_CELL); ix <= Math.floor((ox + size) / ANCIENT_CELL); ix++) {
      const t = deepAncient(ix, iz)
      if (inside(t)) out.push(t)
    }
  return out
}

// smooth() re-exported for forest.js's own easing
export { smooth }
