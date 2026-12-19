import { runPreloads } from './preload'
import { createInfiniteTerrain } from './terrain'
import { createWater } from './water'
import { createRiver } from './rivermesh'
import { createForest, setBushTexture, setTreeTexture, DEFAULT_TREE_PATHS, DEFAULT_FAKE_TREE_PATH } from './forest'
import { createStatsUI } from './statsUI'
import { createWorldFeatures } from './features'
import { setKeepClear } from './keepclear'
import { biomeWeightsAt, dominantBiome, BIOME_INFO } from './biomes'
import { listSites, siteByKey } from './sites'
import { stashSpots } from './builders'
import { realmAt } from './realms'
import { createRealmProps } from './realmprops'
import { createRealmSky } from './realmsky'
import { createCrags, setCragAvoid, setCragsEnabled, cragsNear } from './crags'

// Progress tracing, OFF by default. These were bring-up diagnostics - useful
// while proving the module works in a new host, pure noise in that host's
// console once it does. Flip to true to get the whole start/done trace back,
// rather than having to hunt for deleted lines.
//
// Deliberately only gates console.log. console.warn and console.error stay
// unconditional throughout this module: those fire only when something is
// actually wrong (a missing texture, no active camera, a failed preload), and
// silencing them would turn a real failure into a blank screen with no
// explanation of why.
const DEBUG = false
const log = (...args) => { if (DEBUG) console.log(...args) }

// ── Convenience wrapper ───────────────────────────────────────────────────
// Call this once after your scene is created.
// Make sure your scene has fogMode, fogColor, fogStart, fogEnd set before calling,
// otherwise the terrain shader will default to no fog.
// treePaths: array of 3 glb paths — [healthyTree, deadTreeVariantA, deadTreeVariantB].
// The forest itself is infterrain's own trees (forest.js); the healthy glb
// grows as the lone tree out in a meadow, the dead ones as snags far out.
// fakeTreePath: still accepted, no longer drawn - every tree has its own far
// level of detail now.
// specialGlb: the host's own extra trees, scattered through every chunk -
// [{ path, meshTextures: [{ meshName, texturePath }], countPerChunk, ... }],
// a picture per named part of the glb (e.g. its "leaves" and its "trunk").
// See createForest's options.specialGlb for the rest. Optional: a call that
// passes options 4th (the old signature) still works.
// options.forest: forest.js's own options (density, undergrowth, ambience,
// focus) - see createForest.
// options.treeTexturePath: a picture of leaves (a cutout on black is fine) -
// the trees' crowns are made of it instead of plain colour, its black cut out
// of their outer leaf layers (forest.js's setTreeTexture; options.treeTexture:
// its opts).
// options.bushTexturePath: the same for the bushes (setBushTexture;
// createOpenWorldGrass takes it too).
// options.propTextures: the host's own pictures for what features, realms and
// the forest build, by key - rock, cliff (crags and caves - else rock), stone,
// wood, bark (the trees' wood, logs, stumps), vine (the Tangle's vines and
// lianas, the thornvines), ice, cactus, cloud. A path is a grain picture (mid-grey on average). A SURFACE - { color,
// normal, scale, tint, relief, far, flipY } - is a real photo and its normal
// map, laid on in 3D with the sun catching its relief up close (surface.js).
export async function createOpenWorld(scene, treePaths = DEFAULT_TREE_PATHS, fakeTreePath = DEFAULT_FAKE_TREE_PATH, specialGlb = [], options = {}) {
  // the old signature: (scene, treePaths, fakeTreePath, options)
  if (specialGlb && !Array.isArray(specialGlb)) { options = specialGlb; specialGlb = [] }
  options = options ?? {}
  const { showStatsUI = false, verts = 17, features = true } = options
  if (options.treeTexturePath) setTreeTexture(scene, options.treeTexturePath, options.treeTexture ?? {})
  if (options.bushTexturePath) setBushTexture(scene, options.bushTexturePath, options.bushTexture ?? {})
  log('[infterrain] createOpenWorld: start', { treePaths, fakeTreePath, options })

  // the host's own fixed sites, kept clear of biomes and special places -
  // has to be in place before the first terrain height is ever computed
  if (options.keepClear !== undefined) setKeepClear(options.keepClear)
  // the crags (crags.js): on unless options.crags is false - set before the
  // first chunk grows, since the forest and the grass keep out of them.
  // options.cragAvoid: [{ x, z, r }] the host's own spots they keep out of
  // (nothing else in the world changes for these, unlike keepClear)
  setCragsEnabled(options.crags !== false)
  setCragAvoid(options.cragAvoid ?? [])

  log('[infterrain] runPreloads: start')
  try {
    await runPreloads(scene)
    log('[infterrain] runPreloads: done')
  } catch (err) {
    console.error('[infterrain] runPreloads: FAILED', err)
    throw err
  }

  log('[infterrain] createInfiniteTerrain: start')
  let chunks, mat
  try {
    ;({ chunks, mat } = createInfiniteTerrain(scene, options))
    log('[infterrain] createInfiniteTerrain: done', { chunkCount: chunks?.size })
  } catch (err) {
    console.error('[infterrain] createInfiniteTerrain: FAILED', err)
    throw err
  }

  log('[infterrain] createWater: start')
  let water = null
  try {
    water = createWater(scene, { verts, viewRadius: options.viewRadius ?? 2 })
    log('[infterrain] createWater: done')
  } catch (err) {
    console.error('[infterrain] createWater: FAILED', err)
    throw err
  }

  // the river's own surface, separate from the sea plane above - see
  // rivermesh.js for why the two cannot be the same mesh
  log('[infterrain] createRiver: start')
  let river = null
  try {
    river = createRiver(scene)
    log('[infterrain] createRiver: done')
  } catch (err) {
    console.error('[infterrain] createRiver: FAILED', err)
    throw err
  }

  log('[infterrain] createForest: start')
  let forest = null
  try {
    forest = await createForest(scene, treePaths, fakeTreePath, verts, {
      viewRadius: options.viewRadius ?? 1,
      physics: options.physics ?? true,
      cameraPassMask: options.cameraPassMask ?? (1 << 30),
      specialGlb: specialGlb ?? [],
      propTextures: options.propTextures ?? {},
      ...(options.forest ?? {}),
    })
    log('[infterrain] createForest: done')
  } catch (err) {
    console.error('[infterrain] createForest: FAILED', err)
    throw err
  }

  // the biomes' growth, the lava, and the special places - wells, grottos,
  // waterfalls, cloud stairs, skyneedles (features.js)
  let world = null
  if (features) {
    log('[infterrain] createWorldFeatures: start')
    try {
      world = createWorldFeatures(scene, mat, {
        verts,
        viewRadius: options.viewRadius ?? 2,
        physics: options.physics ?? true,
        cameraPassMask: options.cameraPassMask ?? (1 << 30),
        propTextures: options.propTextures ?? {},
        onFeatureBuilt: options.onFeatureBuilt,
        ambience: options.ambience ?? true,
        scatterDensity: options.scatterDensity ?? {},
      })
      log('[infterrain] createWorldFeatures: done')
    } catch (err) {
      console.error('[infterrain] createWorldFeatures: FAILED', err)
    }
  }

  // the realms (realms.js) - the further from spawn, the stranger the land:
  // their props and set pieces (realmprops.js) and the alien sky (realmsky.js).
  // The ground, the trees, the grass and the air follow the realms on their
  // own. options.realms: false for none of the props or sky, or
  // { density, kinds, landmarks, sky, onLandmarkBuilt } (see createRealmProps)
  let realms = null
  const realmOpts = options.realms ?? true
  if (realmOpts) {
    const ro = realmOpts === true ? {} : realmOpts
    try {
      realms = {
        props: createRealmProps(scene, {
          verts,
          viewRadius: options.viewRadius ?? 1,
          physics: options.physics ?? true,
          cameraPassMask: options.cameraPassMask ?? (1 << 30),
          propTextures: options.propTextures ?? {},
          focus: options.forest?.focus,
          ...ro,
        }),
        sky: ro.sky === false ? null : createRealmSky(scene),
      }
    } catch (err) {
      console.error('[infterrain] realms: FAILED', err)
    }
  }

  // the rock formations - mesas, buttes, arches, spires, canyons (crags.js).
  // options.crags: false for none, or { textures: { rock, rockNormal, slab,
  // slabNormal }, lodDistance }
  let crags = null
  if (options.crags !== false) {
    try {
      crags = createCrags(scene, {
        viewRadius: options.viewRadius ?? 1,
        physics: options.physics ?? true,
        ...(options.crags === true || !options.crags ? {} : options.crags),
      })
    } catch (err) {
      console.error('[infterrain] crags: FAILED', err)
    }
  }

  if (showStatsUI) {
    log('[infterrain] createStatsUI: start')
    try {
      createStatsUI(scene.getEngine(), scene, chunks, verts)
      log('[infterrain] createStatsUI: done')
    } catch (err) {
      console.error('[infterrain] createStatsUI: FAILED', err)
      throw err
    }
  }

  log('[infterrain] createOpenWorld: done')
  return { chunks, mat, river, features: world, forest, realms, water, crags }
}

/**
 * Plain-words description of where a point is - the realm, the strange land
 * if it is one, and the nearest special place - for a host's HUD, a map, or
 * debugging.
 */
export function describeLocation(x, z) {
  const w = biomeWeightsAt(x, z)
  const biome = dominantBiome(w)
  const realm = realmAt(x, z)
  const lines = [biome === 'native' ? realm.name : `${BIOME_INFO[biome].name} - ${realm.name}`]
  const near = listSites(x, z, 400)[0]
  if (near) lines.push(`nearest: ${near.kind} ${near.distance.toFixed(0)}m away`)
  return lines
}

/** Every special place within `radius` of a point, nearest first. */
export function listFeatures(x, z, radius = 1000) {
  return listSites(x, z, radius)
}

/**
 * Where to leave things in one of the hidden places - a well, a grotto, the
 * cave behind a falls - by its key (listSites gives the keys): open floor its
 * builder keeps props off, [{ name: 'chest' | 'weapon' | 'patch', x, y, z }],
 * y being that floor - and in a grotto's maze ore spots as well, 'ore0' to
 * 'ore4', a 'tome' at the maze's furthest dead end, and 'blade0'/'blade1'
 * for weapons struck in its floor. [] for any other kind of place. Pure, like listSites -
 * a game server with no scene can lay out loot with it.
 */
export function siteStashSpots(key) {
  const site = siteByKey(key)
  return site ? stashSpots(site) : []
}

// ── Individual exports (for custom setups) ────────────────────────────────
export { runPreloads }          from './preload'
// the ground's bumps (normal maps): on/off, how far, how deep - live
export { createInfiniteTerrain, sampleTerrainSurfaceHeight, setTerrainNormalMaps, getTerrainNormalMaps } from './terrain'
export { createWater }           from './water'
export { createRiver }           from './rivermesh'
export { createForest, setBushTexture, setTreeTexture, setConiferTexture, DEFAULT_TREE_PATHS, DEFAULT_FAKE_TREE_PATH } from './forest'
export { setFoliagePhoto, DEFAULT_PHOTO_CROP } from './foliage'
// where the woods are and what grows in them - pure, like listSites
export { forestDensity, forestCover, speciesAt, ancientTreesIn } from './forestmap'
export { createOpenWorldGrass } from './grass'
// the forests' thick grass and tall stands (createOpenWorldGrass's options.forestGrass),
// and how thick/far it grows - live, for a host's graphics settings
export { createForestGrass, setForestGrass, getForestGrass } from './forestgrass'
export { createMountainsInOpenWorld } from './mountains'
// the rock formations: where they stand (pure, like listSites) and what keeps out of them
export { cragsNear, inCragFootprint, setCragAvoid, setCragsEnabled, CRAG_CELL } from './cragplace'
export { CRAG_KINDS } from './cragshape'
export { createWorldFeatures } from './features'
export { createCrystalNode } from './crystalnode'
export {
  biomeWeightsAt, dominantBiome, biomeName, wildness, foliageSuppression,
  BIOME_KINDS, BIOME_INFO, BIOME_CELL,
} from './biomes'
export { listSites, lidHeightAt, inSiteFootprint, grottoInteriorAt, siteInteriorAt, SITE_KINDS } from './sites'
// the realms - the rings of ever stranger land round the spawn: where a point
// is (realmAt - name, tagline, weights; pure, a server can ask too), their set
// pieces (realmLandmarksNear), and the props and sky for a custom setup
export {
  realmAt, realmWeightsAt, realmCoordAt, realmStrangeness, dominantRealm,
  realmLandmarksNear, realmLandmarksIn, inRealmFootprint,
  REALM_KINDS, REALM_INFO, REALM_RING, LANDMARKS as REALM_LANDMARKS,
} from './realms'
export { createRealmProps } from './realmprops'
// Bloomvale's photo flowers, for a host's own planting (a set piece, a cinematic's foreground)
export { sheetClumpGeo, giantSheetFlowerGeo, bloomMaterial, BloomGeo, sideBloom } from './bloomsheet'
export { createRealmSky } from './realmsky'
export { DEFAULT_KEEP_CLEAR, setKeepClear } from './keepclear'
// the road network itself - each road a polyline of {x, z} centreline points
// out from the spawn - and walking it: the nearest road to a point (which one,
// how far along, how far off) and the point a distance along one. For a host
// that sends something down a road (a wagon) or sets things beside one.
export { ROADS, nearestRoad, roadPointAt } from './layout'
export {
  terrainHeight,
  surfaceHeight,
  lavaLevelAt,
  backgroundTerrainHeight,
  roadDistance,
  getMountainFactor,
  SPAWN_X,
  SPAWN_Z,
  WATER_LEVEL,
  // ── river ──
  // riverSurfaceY(z) is the one a host is most likely to want: the height of
  // the water at a given Z, e.g. to float something on it or to test whether
  // a character is submerged. riverDepthAt(x, z) answers "am I in the water
  // and how deep" in one call.
  riverSurfaceY,
  riverStrength,
  riverDepthAt,
  riverSplatAt,
  riverRockAt,
  inRiverChannel,
} from './world'
export {
  riverCenterX,
  riverProfileAt,
  riverOffset,
  riverAt,
  isInRiver,
  variantForSegment,
  RIVER_SEGMENT,
  RIVER_VARIANTS,
  RIVER_BASE_X,
} from './river'
