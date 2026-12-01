// ── Realms ────────────────────────────────────────────────────────────────
//
// The further you travel from the spawn, the stranger the world becomes - in
// rings, REALM_RING metres apart, round the spawn hub (SPAWN_X, SPAWN_Z):
//
//   home     0 - 600     the land as it always was
//   vine     600 - 1200  ivy over the ground, vines hanging from the trees,
//                       leafy arches and vine-choked ruins
//   garden   1200 - 1800 a garden gone wild: beds of flowers in bands of
//                       colour, blossoming trees, flowers taller than a house
//   rocky    1800 - 2400 stony upland - rock (rock1.jpg) and moss (grass2.jpg)
//                       for ground, boulders, standing stones, rock arches
//   grave    2400 - 3000 dead grass and bare trees, cemeteries, crypts,
//                       lanterns and wisps in the mist
//   alien    3000 -      another world: violet ground veined with light,
//                       giant mushrooms, crystal spires, rocks floating in a
//                       sky with a ringed planet in it - stranger still the
//                       further you go (realmStrangeness)
//
// Each realm comes in over the first REALM_FADE of its ring (~180 m), so the
// land changes as you walk, never at a line. The rings are bent in and out by
// up to ~150 m (realmWarp) so from above they read as country, not circles.
//
// THE SAME NUMBERS EVERYWHERE. The warp is a sum of sines - no hash - so the
// GLSL copy below (REALM_GLSL, used by the terrain, the trees and the grass)
// computes exactly what realmCoordAt does here, and a tree's colour, the
// ground under it and the props round it all agree where a realm begins.
//
// A LAYER OVER THE LAND, NOTHING MORE. Realms never change the height of the
// ground, the strange lands (biomes.js) or where the special places stand
// (sites.js) - a host's data generated from those (hidden loot, ore veins)
// stays true. They change how the native land looks and what grows on it.
// The strange lands keep their own look wherever they lie.
//
// Pure math, like biomes.js - a game server can ask realmAt() too.

import { SPAWN_X, SPAWN_Z, roadDistance } from './layout'
import { hash, smoothstep, clamp01 } from './noise'
import { terrainHeight, inRiverChannel, WATER_LEVEL } from './world'
import { inSiteFootprint } from './sites'
import { overlapsKeepClear, keepClearVersion } from './keepclear'
import { biomeWeightsAt } from './biomes'

export const REALM_RING = 600
// how much of a ring a realm takes to come in
export const REALM_FADE = 0.3

export const REALM_KINDS = ['home', 'vine', 'garden', 'rocky', 'grave', 'alien']

export const REALM_INFO = {
  home:   { name: 'The Heartlands',        tagline: 'Where every road begins' },
  vine:   { name: 'The Vinewood Tangle',   tagline: 'The green has teeth here' },
  garden: { name: 'Bloomvale',             tagline: 'A garden nobody planted' },
  rocky:  { name: 'The Cragstone Heights', tagline: 'Old stone, older than names' },
  grave:  { name: 'The Hollow Graves',     tagline: 'The dead keep their own country' },
  alien:  { name: 'The Starfallen Beyond', tagline: 'This is not your world anymore' },
}

// the warp: [amplitude m, x frequency, z frequency, phase]
const WARP = [
  [60, 0.0031, 0.0017, 1.3],
  [45, -0.0023, 0.0041, 4.1],
  [30, 0.0067, 0.0052, 2.2],
  [15, 0.0113, -0.0093, 0.7],
]

/** How far the rings are bent in or out here, metres (about +-150). */
export function realmWarp(x, z) {
  let w = 0
  for (const [a, fx, fz, p] of WARP) w += a * Math.sin(x * fx + z * fz + p)
  return w
}

/**
 * The realm coordinate: 0 at the spawn, 1 where the vines begin, 2 the
 * gardens, 3 the rocks, 4 the graves, 5 the alien world - continuous, warped.
 */
export function realmCoordAt(x, z) {
  return (Math.hypot(x - SPAWN_X, z - SPAWN_Z) + realmWarp(x, z)) / REALM_RING
}

const ramp = (t, k) => smoothstep(k, k + REALM_FADE, t)

/** Every realm's weight for a realm coordinate (they sum to 1). */
export function realmWeightsFromCoord(t) {
  const r1 = ramp(t, 1), r2 = ramp(t, 2), r3 = ramp(t, 3), r4 = ramp(t, 4), r5 = ramp(t, 5)
  return { home: 1 - r1, vine: r1 - r2, garden: r2 - r3, rocky: r3 - r4, grave: r4 - r5, alien: r5, t }
}

/** { home, vine, garden, rocky, grave, alien, t } at a point - weights sum to 1. */
export function realmWeightsAt(x, z) {
  return realmWeightsFromCoord(realmCoordAt(x, z))
}

/** 0 at the alien world's edge, growing to 1 some 900 m in - how far from home it all feels. */
export function realmStrangeness(x, z) {
  return smoothstep(5, 6.5, realmCoordAt(x, z))
}

/** The realm with the most weight. */
export function dominantRealm(w) {
  let best = 'home', bw = -1
  for (const k of REALM_KINDS) if (w[k] > bw) { bw = w[k]; best = k }
  return best
}

/**
 * Where a point is, in realms: { key, name, tagline, index (0..5), t, weights,
 * strangeness }. For a host's HUD, a "now entering" banner, or enemies that
 * grow harder the further out they are.
 */
export function realmAt(x, z) {
  const w = realmWeightsAt(x, z)
  const key = dominantRealm(w)
  return {
    key, ...REALM_INFO[key], index: REALM_KINDS.indexOf(key), t: w.t, weights: w,
    strangeness: smoothstep(5, 6.5, w.t),
  }
}

// ── the garden's flower beds - shared with the terrain shader ──────────────
// Bands of one colour each, ~11 m wide, curving across the garden like the
// strips of a bulb field, in patches with green meadow between. The ground
// draws them from afar, the flower props (realmprops.js) fill them up close,
// in the same colours. Sines again, so the GLSL agrees.
// The flowers are the host's photos (bloomsheet.js): rainbow roses and daisies
// in turn (realmprops.js BED_SHEET), so from afar a rose bed is one of the
// colours its petals run through and a daisy bed white, cream or blush.
export const BED_COLORS = [
  [0.78, 0.34, 0.7],   // rainbow roses - magenta
  [0.95, 0.95, 0.9],   // white daisies
  [0.6, 0.38, 0.86],   // rainbow roses - violet
  [0.97, 0.92, 0.72],  // cream daisies
  [0.92, 0.5, 0.46],   // rainbow roses - coral
  [0.97, 0.84, 0.88],  // blush daisies
]

/** Where across the bands a point is - its integer part picks the band. */
export function bedPhase(x, z) {
  return (x * 0.8 + z * 0.6) / 11 + 1.6 * Math.sin(x * 0.013 + 0.6 * Math.sin(z * 0.009 + 1.7)) + 1.1 * Math.sin(z * 0.021 + 2.3)
}

/** 0 meadow .. 1 inside a flower bed. */
export function bedMask(x, z) {
  const f = Math.sin(x * 0.0071 + 1.9) * Math.sin(z * 0.0053 + 0.4) + 0.35 * Math.sin(x * 0.019 - z * 0.016) + 0.15
  return smoothstep(0.05, 0.35, f)
}

/** The index (into BED_COLORS) of the band a point is in. */
export function bedColorIndex(x, z) {
  const i = Math.floor(bedPhase(x, z))
  return ((i % 6) + 6) % 6
}

/** The share of rock1 (rather than moss, grass2) in the rocky realm's ground here. */
export function rockyStoneShare(x, z) {
  return clamp01(0.74 + 0.45 * Math.sin(x * 0.011 + 0.8 * Math.sin(z * 0.007)) * Math.sin(z * 0.013 + 1.1))
}

// ── the same, in GLSL ────────────────────────────────────────────────────
// (NOTE: no semicolons in GLSL comments - see fog.js)
const f = n => (Number.isInteger(n) ? n.toFixed(1) : String(n))
export const REALM_GLSL = /* glsl */`
  float realmCoord(vec2 p) {
    float w = ${WARP.map(([a, fx, fz, ph]) => `${f(a)} * sin(p.x * ${f(fx)} + p.y * ${f(fz)} + ${f(ph)})`).join('\n            + ')};
    return (length(p - vec2(${f(SPAWN_X)}, ${f(SPAWN_Z)})) + w) / ${f(REALM_RING)};
  }
  float realmRamp(float t, float k) { return smoothstep(k, k + ${f(REALM_FADE)}, t); }
  // x vine, y garden, z rocky, w grave - the alien world is realmRamp(t, 5.0)
  vec4 realmWeights(float t) {
    float r1 = realmRamp(t, 1.0), r2 = realmRamp(t, 2.0), r3 = realmRamp(t, 3.0), r4 = realmRamp(t, 4.0), r5 = realmRamp(t, 5.0);
    return vec4(r1 - r2, r2 - r3, r3 - r4, r4 - r5);
  }
  float realmStrange(float t) { return smoothstep(5.0, 6.5, t); }
  float bedPhase(vec2 p) {
    return (p.x * 0.8 + p.y * 0.6) / 11.0 + 1.6 * sin(p.x * 0.013 + 0.6 * sin(p.y * 0.009 + 1.7)) + 1.1 * sin(p.y * 0.021 + 2.3);
  }
  float bedMask(vec2 p) {
    float g = sin(p.x * 0.0071 + 1.9) * sin(p.y * 0.0053 + 0.4) + 0.35 * sin(p.x * 0.019 - p.y * 0.016) + 0.15;
    return smoothstep(0.05, 0.35, g);
  }
  vec3 bedColor(float i) {
    float k = mod(i, 6.0);
    ${BED_COLORS.map((c, i) => `${i < 5 ? `if (k < ${f(i + 0.5)}) ` : ''}return vec3(${c.map(f).join(', ')});`).join('\n    ')}
  }
  float rockyStoneShare(vec2 p) {
    return clamp(0.74 + 0.45 * sin(p.x * 0.011 + 0.8 * sin(p.y * 0.007)) * sin(p.y * 0.013 + 1.1), 0.0, 1.0);
  }
`

// ── the realms' landmarks ─────────────────────────────────────────────────
// The bigger set pieces, each built once for where it stands (realmprops.js)
// rather than instanced: vine-choked ruins, avenues of flower arches, stone
// circles, cemeteries and crypts, stairs of floating stone up to an island in
// the sky. Placed here, purely, one candidate per LANDMARK cell - so the
// forest and the grass can keep out of them (inRealmFootprint) and a host can
// list them (realmLandmarksNear) for loot or monsters, the way it lists the
// special places.
//
//   r      footprint radius - nothing else grows within it
//   slope  the steepest ground it can stand on (checked by realmprops.js
//          against the drawn ground, which this file can't see)
//   relief the most the ground may rise and fall across it, metres
export const LANDMARKS = {
  ruin:     { realm: 'vine',   cell: 270, chance: 0.5,  r: 13, relief: 5,   name: 'Overgrown Ruins' },
  arbor:    { realm: 'garden', cell: 300, chance: 0.45, r: 16, relief: 3,   name: 'Flower Arbor' },
  circle:   { realm: 'rocky',  cell: 330, chance: 0.5,  r: 15, relief: 4,   name: 'Standing Stones' },
  cemetery: { realm: 'grave',  cell: 80,  chance: 0.7,  r: 15, relief: 4.5, name: 'Cemetery' },
  crypt:    { realm: 'grave',  cell: 250, chance: 0.5,  r: 9,  relief: 2.5, name: 'Crypt' },
  skystair: { realm: 'alien',  cell: 340, chance: 0.6,  r: 14, relief: 2,   name: 'Skystair' },
}
const LANDMARK_KINDS = Object.keys(LANDMARKS)
const LM_SEED = 7717

// where a landmark of radius r may NOT stand: on a special place, a host's
// kept-clear spot, the river, a strange land, under water, or ground too
// broken for it (its pieces ground themselves, but a crypt on a cliff edge
// does not)
function blocked(x, z, r, relief) {
  if (inSiteFootprint(x, z, r + 10)) return true
  if (overlapsKeepClear(x, z, r + 12)) return true
  if (inRiverChannel(x, z, r + 8)) return true
  const b = biomeWeightsAt(x, z)
  if (b.emberfrost + b.thornvine + b.cloudmeadow + b.crystal + b.skyneedle > 0.2) return true
  const h0 = terrainHeight(x, z)
  let lo = h0, hi = h0
  for (let k = 0; k < 8; k++) {
    const a = k * Math.PI / 4
    const h = terrainHeight(x + Math.cos(a) * r, z + Math.sin(a) * r)
    lo = Math.min(lo, h); hi = Math.max(hi, h)
  }
  return lo < WATER_LEVEL + 1.5 || hi - lo > relief
}

// one cache per kind, keyed by cell
const lmCaches = Object.fromEntries(Object.keys(LANDMARKS).map(k => [k, new Map()]))
let lmVersion = -1
function landmarkCell(kind, ix, iz) {
  // a host that changes its kept-clear spots moves what they block
  const v = keepClearVersion()
  if (v !== lmVersion) { for (const m of Object.values(lmCaches)) m.clear(); lmVersion = v }
  const cache = lmCaches[kind]
  const key = ix * 100003 + iz
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  const spec = LANDMARKS[kind]
  const s = LM_SEED + LANDMARK_KINDS.indexOf(kind) * 101
  let lm = null
  if (hash(ix, iz, s) < spec.chance) {
    const x = (ix + 0.2 + hash(ix, iz, s + 1) * 0.6) * spec.cell
    const z = (iz + 0.2 + hash(ix, iz, s + 2) * 0.6) * spec.cell
    const w = realmWeightsAt(x, z)
    // only where its realm has fully come in
    if (w[spec.realm] > 0.85 && roadDistance(x, z) > spec.r + 18 && !blocked(x, z, spec.r, spec.relief)) {
      lm = { kind, x, z, r: spec.r, yaw: hash(ix, iz, s + 3) * Math.PI * 2, seed: (ix * 92821 + iz * 68917 + s) >>> 0, key: `${kind}_${ix}_${iz}` }
    }
  }
  if (cache.size > 20000) cache.delete(cache.keys().next().value)
  cache.set(key, lm)
  return lm
}

/** The landmarks whose centres fall in [ox, ox+size) x [oz, oz+size). */
export function realmLandmarksIn(ox, oz, size) {
  const out = []
  for (const kind of LANDMARK_KINDS) {
    const c = LANDMARKS[kind].cell
    for (let iz = Math.floor(oz / c); iz <= Math.floor((oz + size) / c); iz++)
      for (let ix = Math.floor(ox / c); ix <= Math.floor((ox + size) / c); ix++) {
        const lm = landmarkCell(kind, ix, iz)
        if (lm && lm.x >= ox && lm.x < ox + size && lm.z >= oz && lm.z < oz + size) out.push(lm)
      }
  }
  return out
}

/** Every landmark within `radius` of a point, nearest first: { kind, name, key, x, z, r, distance }. */
export function realmLandmarksNear(x, z, radius = 1000) {
  const out = []
  for (const lm of realmLandmarksIn(x - radius, z - radius, radius * 2)) {
    const d = Math.hypot(lm.x - x, lm.z - z)
    if (d <= radius) out.push({ ...lm, name: LANDMARKS[lm.kind].name, distance: d })
  }
  return out.sort((a, b) => a.distance - b.distance)
}

/** True when (x, z) is inside a landmark's footprint (plus margin). */
export function inRealmFootprint(x, z, margin = 0) {
  // only where a realm with landmarks is - its landmarks stand where it has
  // fully come in, so anywhere one reaches it still has a good share
  const t = realmCoordAt(x, z)
  if (t < 0.9) return false
  const w = realmWeightsFromCoord(t)
  for (const kind of LANDMARK_KINDS) {
    const spec = LANDMARKS[kind]
    if (w[spec.realm] < 0.2) continue
    const c = spec.cell
    const ix0 = Math.floor((x - spec.r - margin) / c), ix1 = Math.floor((x + spec.r + margin) / c)
    const iz0 = Math.floor((z - spec.r - margin) / c), iz1 = Math.floor((z + spec.r + margin) / c)
    for (let iz = iz0; iz <= iz1; iz++)
      for (let ix = ix0; ix <= ix1; ix++) {
        const lm = landmarkCell(kind, ix, iz)
        if (lm && Math.hypot(x - lm.x, z - lm.z) < lm.r + margin) return true
      }
  }
  return false
}

/**
 * How thick the forest grows in each realm, against the home woods: the
 * tangle is a jungle, the gardens open meadow with groves, the heights and
 * the graves sparse, the alien world thinner, its trees not trees at all.
 */
export function realmForestScale(x, z) {
  const w = realmWeightsAt(x, z)
  return w.home + w.vine * 1.4 + w.garden * 0.55 + w.rocky * 0.22 + w.grave * 0.5 + w.alien * 0.7
}
