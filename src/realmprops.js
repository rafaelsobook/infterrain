import { Matrix, Quaternion, Vector3, TransformNode, PhysicsBody, PhysicsMotionType, PhysicsShapeBox } from '@babylonjs/core'
import { hash, smoothstep } from './noise'
import { drawnHeight } from './ground'
import { WATER_LEVEL, inRiverChannel, roadDistance } from './world'
import { inSiteFootprint } from './sites'
import { keepClearFactor } from './keepclear'
import { biomeWeightsAt } from './biomes'
import { realmWeightsAt, bedMask, bedColorIndex, realmLandmarksIn, inRealmFootprint, LANDMARKS } from './realms'
import { propMaterial } from './materials'
import { foliageMaterial } from './foliage'
import { Batch } from './forest'
import { Geo } from './geo'
import * as F from './realmflora'
import { bloomMaterial, disposeBloomSheets, sheetClumpGeo, giantSheetFlowerGeo, sideBloom, BloomGeo } from './bloomsheet'
import { inCragFootprint } from './cragplace'

// ── The realms' props ───────────────────────────────────────────────────────
//
// What grows, stands and floats in each ring of the world (realms.js), round
// the camera - streamed with the terrain's chunks and drawn the way the forest
// is (forest.js), so a meadow of ten thousand flowers costs a handful of draw
// calls:
//
//   SCATTER    many of a kind, a few procedural variants each (realmflora.js),
//              placed by hash on a grid per kind - the same world for every
//              client. Drawn as thin instances, batched per kind, variant and
//              level of detail, refilled from the chunks' records as the
//              camera moves (each record by its own distance). A variant's
//              meshes are only built the first time one is needed, so a realm
//              costs nothing until you reach it.
//   LANDMARKS  the set pieces (realms.js decides where): ruins, flower
//              arbors, stone circles, cemeteries, crypts, skystairs - each
//              built once for where it stands, every stone and post set on
//              its own patch of ground.
//   BODIES     static boxes for anything solid, only within NEAR_R of the
//              focus (the player) - the same rule as the forest's trunks.
//
// Kept off what everything else keeps off: the roads, the river, the special
// places, the host's kept-clear spots, the strange lands (biomes.js - they
// keep their own growth), the landmarks' own ground, water.

const CHUNK = 256
const LOG = '[infterrain]'
const NEAR_R = 70
const NEAR_SLACK = 16
const BUILD_BUDGET = 3
const NEAR_BUDGET = 2.5
// landmarks and the sky islands stream from further out - they are seen from
// far off, and the islands are how the alien world announces itself
const FAR_R_EXTRA = 2

// ── materials ──────────────────────────────────────────────────────────────
// foliage: drawn with the forest's shader (wind, leaves flutter, sun through
// them); the rest with the props' (materials.js)
const MATS = {
  vine:     { foliage: true, sway: 0.25, swayHeight: 5, flutter: 0.045, trans: 0.6, texMix: 0.3, surface: 'vine' },
  granite:  { texture: 'rock', texScale: 0.3, texMix: 0.75, lift: 0.05 },
  sandrock: { texture: 'rock', texScale: 0.16, texMix: 0.8, lift: 0.06, photoTint: 0.85 },
  ruin:     { texture: 'stone', texScale: 0.5, texMix: 0.8, lift: 0.05 },
  wood:     { texture: 'wood', texScale: 0.6, texMix: 0.8, lift: 0.05 },
  // the graves are weathered stone, not laid blocks: the host's rock in the marble's own pale grey
  marble:   { texture: 'stone', texScale: 0.9, texMix: 0.55, lift: 0.06, surface: 'rock', photoTint: 1 },
  iron:     { texture: 'stone', texScale: 0.9, texMix: 0.3, rim: [0.08, 0.08, 0.09], rimPower: 2.5, lift: 0.03, surface: false },
  lantern:  { texture: 'plain', texMix: 0, glowSelf: 1.5, pulse: 0.12, lift: 0.03, fogScale: 0.8 },
  alien:    { texture: 'plain', texMix: 0, glowSelf: 1.1, pulse: 0.3, rim: [0.35, 0.25, 0.6], rimPower: 2.2, lift: 0.08 },
  tendril:  { texture: 'plain', texMix: 0, glowSelf: 1.1, pulse: 0.3, rim: [0.3, 0.2, 0.5], rimPower: 2.2, lift: 0.06, sway: 0.35, swayHeight: 5 },
  crystal:  { texture: 'ice', texScale: 0.3, texMix: 0.3, glowSelf: 0.9, pulse: 0.35, rim: [0.5, 0.45, 0.95], rimPower: 2, lift: 0.14 },
  monolith: { texture: 'rock', texScale: 0.4, texMix: 0.2, glowSelf: 1.6, pulse: 0.45, rim: [0.18, 0.1, 0.32], rimPower: 2.5, lift: 0.02, photoTint: 1 },
  floating: { texture: 'rock', texScale: 0.2, texMix: 0.6, glowSelf: 1.0, pulse: 0.3, bob: 1.6, spin: 0.025, lift: 0.24, rim: [0.35, 0.28, 0.55], rimPower: 2.4, fogScale: 0.85 },
  stair:    { texture: 'rock', texScale: 0.25, texMix: 0.6, glowSelf: 1.0, pulse: 0.3, lift: 0.2, rim: [0.35, 0.28, 0.55], rimPower: 2.4 },
}

// ── what grows where ───────────────────────────────────────────────────────
//   realm    whose ring it belongs to (realms.js)
//   cell     its grid - one candidate per cell
//   chance   odds a cell holds one where its realm is at full strength
//   lods     [end of lod 0, end of lod 1, ...] - past the last, not drawn
//   build    (seed, variant, lod) => { geo, height, radius, boxes }
//   scale    [min, max]            body   collide with its boxes (near the player)
//   maxSlope steepest ground       sink   how far it settles into a slope (x radius)
//   hover    [min, max] metres over the ground - floating things
//   far      streamed from further out (landmark-sized, seen from afar)
//   lean     random tilt (radians)  align  tilted to lie on the slope
//   road     how far off a road's centreline it keeps (6)
const KINDS = {
  // ── the Vinewood Tangle (and lianas on its trees: forest.js)
  groundVine: { realm: 'vine', cell: 9, chance: 0.55, variants: 5, mat: 'vine', lods: [75], scale: [0.85, 1.2], align: true, maxSlope: 0.6, dense: true,
    build: s => F.groundVineGeo(s) },
  vineArch: { realm: 'vine', cell: 30, chance: 0.42, variants: 4, mat: 'vine', lods: [240], scale: [0.9, 1.2], maxSlope: 0.3, body: true, road: 9,
    build: s => F.vineArchGeo(s) },
  // ── Bloomvale
  // (the flowers are the host's photos - options.flowerSheets - and only grow
  // where there are some)
  flowers: { realm: 'garden', cell: 2.6, chance: 0, variants: 15, sheetMat: 'flower', lods: [26, 55], scale: [0.85, 1.2], maxSlope: 0.55, dense: true, road: 4,
    build: (s, v, lod, sheets) => {
      const { name, tint } = flowerVariant(v, sheets)
      return { ...sheetClumpGeo(sheets[name], s, { lod, tint }), sheet: name }
    } },
  giantFlower: { realm: 'garden', cell: 40, chance: 0.3, variants: 5, sheetMat: 'giant', lods: [380], scale: [0.85, 1.25], maxSlope: 0.4, body: true, road: 10,
    build: (s, v, lod, sheets) => {
      const name = sheets.rose && (v % 2 === 0 || !sheets.daisy) ? 'rose' : 'daisy'
      return { ...giantSheetFlowerGeo(sheets[name], s), sheet: name }
    } },
  // ── the Cragstone Heights
  boulder: { realm: 'rocky', cell: 13, chance: 0.45, variants: 6, mat: 'granite', lods: [210], scale: [0.8, 1.5], body: true, sink: 0.3,
    build: s => F.boulderGeo(s) },
  outcrop: { realm: 'rocky', cell: 38, chance: 0.6, variants: 5, mat: 'granite', lods: [340], scale: [0.8, 1.4], body: true, sink: 0.5, road: 14,
    build: s => F.outcropGeo(s) },
  menhir: { realm: 'rocky', cell: 64, chance: 0.3, variants: 4, mat: 'granite', lods: [320], scale: [0.9, 1.3], body: true, lean: 0.08,
    build: s => F.menhirGeo(s) },
  rockArch: { realm: 'rocky', cell: 260, chance: 0.4, variants: 3, mat: 'sandrock', lods: [650], scale: [0.9, 1.2], maxSlope: 0.25, body: true, far: true, road: 24,
    build: s => F.rockArchGeo(s) },
  cairn: { realm: 'rocky', cell: 55, chance: 0.16, variants: 3, mat: 'granite', lods: [140], scale: [0.9, 1.2], body: true,
    build: s => F.cairnGeo(s) },
  // ── the Hollow Graves
  gravestone: { realm: 'grave', cell: 14, chance: 0.16, variants: 8, mat: 'marble', lods: [150], scale: [0.9, 1.15], body: true, lean: 0.18,
    build: (s, v) => F.gravestoneGeo(s, v) },
  graves: { realm: 'grave', cell: 26, chance: 0.32, variants: 6, mat: 'marble', lods: [170], scale: [0.9, 1.1], maxSlope: 0.35, body: true,
    build: s => F.graveClusterGeo(s) },
  lantern: { realm: 'grave', cell: 60, chance: 0.16, variants: 2, mat: 'lantern', lods: [280], scale: [1, 1.1], body: true,
    build: s => F.lanternGeo(s) },
  // ── the Starfallen Beyond
  shroom: { realm: 'alien', cell: 38, chance: 0.36, variants: 5, mat: 'alien', lods: [480], scale: [0.8, 1.3], maxSlope: 0.45, body: true, road: 10,
    build: s => F.shroomGeo(s) },
  spire: { realm: 'alien', cell: 50, chance: 0.26, variants: 5, mat: 'crystal', lods: [520], scale: [0.8, 1.3], body: true, road: 10,
    build: s => F.spireGeo(s) },
  tentacle: { realm: 'alien', cell: 16, chance: 0.18, variants: 4, mat: 'tendril', lods: [160], scale: [0.8, 1.3],
    build: s => F.tentacleGeo(s) },
  // (pods - glowing bulbs on stalks, modelled flower buds - were taken out in 2026-12: flowers only from photos)
  monolith: { realm: 'alien', cell: 160, chance: 0.32, variants: 3, mat: 'monolith', lods: [800], scale: [0.9, 1.25], maxSlope: 0.3, body: true, far: true, road: 16,
    build: s => F.monolithGeo(s) },
  floatRock: { realm: 'alien', cell: 30, chance: 0.3, variants: 6, mat: 'floating', lods: [460], scale: [0.7, 1.4], hover: [4, 30],
    build: s => F.floatRockGeo(s) },
  island: { realm: 'alien', cell: 120, chance: 0.52, variants: 6, mat: 'floating', lods: [1600], scale: [0.85, 1.2], hover: [30, 140], far: true,
    build: (s, v) => F.islandGeo(s, 6 + v * 4) },
}
const KIND_NAMES = Object.keys(KINDS)

// the flowers off the host's sheets (bloomsheet.js): how each sways
const SHEET_MATS = {
  flower: { sway: 0.08, swayHeight: 0.6, trans: 0.65, lift: 0.06 },
  giant:  { sway: 0.35, swayHeight: 8, trans: 0.8, lift: 0.22 },
  arbor:  { sway: 0, trans: 0.6, lift: 0.08 },
}
// Bloomvale's beds (realms.js bedColorIndex 0..5, BED_COLORS): roses and
// daisies in turn - the roses as the photo has them, the daisies white, cream
// and blush. Wild flowers between the beds are daisies, a rose now and then.
const BED_SHEET = ['rose', 'daisy', 'rose', 'daisy', 'rose', 'daisy']
const DAISY_TINT = [null, [1, 1, 1], null, [1, 0.95, 0.8], null, [1, 0.87, 0.9]]
// one variant's sheet and tint: v < 12 a bed's (two shapes each), 12..14 wild
function flowerVariant(v, sheets) {
  if (v < 12) {
    const ci = Math.floor(v / 2)
    const want = BED_SHEET[ci]
    const name = sheets[want] ? want : (sheets.daisy ? 'daisy' : 'rose')
    return { name, tint: name === 'daisy' ? (DAISY_TINT[ci] ?? [1, 1, 1]) : [1, 1, 1] }
  }
  const name = v === 14 && sheets.rose ? 'rose' : (sheets.daisy ? 'daisy' : 'rose')
  return { name, tint: [1, 1, 1] }
}

// how far each landmark is drawn
const LANDMARK_FAR = { ruin: 400, arbor: 380, circle: 520, cemetery: 360, crypt: 480, skystair: 1600 }

const TMP_Q = new Quaternion()
const TMP_S = new Vector3()
const TMP_T = new Vector3()
const TMP_M = new Matrix()
const UP = new Vector3(0, 1, 0)

/**
 * Start growing the realms. Called by createOpenWorld (options.realms); a
 * custom setup calls it after createInfiniteTerrain.
 *
 * options
 *   verts, viewRadius, unloadRadius   as the terrain's
 *   physics         false: no bodies even with a physics engine
 *   cameraPassMask  collision-filter bit the host camera's ray skips (colliders.js)
 *   density         a multiplier on how much of everything grows (1)
 *   kinds           { flowers: 0.5, island: 0, ... } - per kind, 0 leaves it out
 *   landmarks       false: none of the set pieces
 *   propTextures    as createWorldFeatures'
 *   flowerSheets    { daisy, rose } - Bloomvale's flowers, made of the host's
 *                   own photos of flowers on black (bloomsheet.js says what a
 *                   sheet is). Without any, Bloomvale has no flower props
 *                   (the ground still paints its beds) and the arbors only
 *                   leaves.
 *   focus           () => {x, z} - whose surroundings get bodies (default the
 *                   orbit camera's target, else the camera)
 *   onLandmarkBuilt (info) => {} - as each set piece streams in:
 *                   { kind, key, name, x, y, z, spots } - spots are places a
 *                   host might put loot or a monster (a skystair's summit, a
 *                   crypt's door, a cemetery's heart)
 */
export function createRealmProps(scene, options = {}) {
  const {
    verts = 17,
    viewRadius = 1,
    unloadRadius,
    physics = true,
    cameraPassMask = 1 << 30,
    density = 1,
    kinds: kindDensity = {},
    landmarks = true,
    propTextures = {},
    flowerSheets = {},
    focus = null,
    onLandmarkBuilt,
  } = options
  const VIEW_R = viewRadius
  const UNLOAD_R = unloadRadius ?? viewRadius + 1
  const FAR_R = VIEW_R + FAR_R_EXTRA
  const step = CHUNK / (verts - 1)

  // ── materials
  const mats = new Map()
  const material = name => {
    let m = mats.get(name)
    if (!m) {
      const o = MATS[name]
      m = o.foliage ? foliageMaterial(scene, `realm_${name}`, o, propTextures) : propMaterial(scene, `realm_${name}`, o, propTextures)
      mats.set(name, m)
    }
    return m
  }
  // all of them now, while the world loads - with their grain textures, the
  // first one met out in the world was a 25 ms hitch
  for (const name of Object.keys(MATS)) material(name)
  // the flowers': one per sheet and way of swaying
  const sheets = {}
  for (const name of ['daisy', 'rose']) {
    const sh = flowerSheets?.[name]
    if (sh?.url && sh.size && (sh.faces?.length || sh.sides?.length) && sh.leaves) sheets[name] = { stem: [0.2, 0.3, 0.1], ...sh }
  }
  const hasSheets = Object.keys(sheets).length > 0
  const sheetMaterial = (sheet, kind) => {
    const key = `sheet_${sheet}_${kind}`
    let m = mats.get(key)
    if (!m) { m = bloomMaterial(scene, `${sheet}_${kind}`, sheets[sheet], SHEET_MATS[kind]); mats.set(key, m) }
    return m
  }

  // ── per kind, per variant: the batches (one a level of detail) and its info
  const variants = new Map()   // `${kind}:${v}` -> { lods: [Batch], info }
  function variantOf(kind, v) {
    const key = `${kind}:${v}`
    let e = variants.get(key)
    if (!e) {
      const spec = KINDS[kind]
      const seed = (5003 + v * 7919 + kind.length * 104729 + kind.charCodeAt(0) * 31) >>> 0
      const lods = []
      let info = null
      for (let l = 0; l < spec.lods.length; l++) {
        const built = spec.build(seed, v, l, sheets)
        if (l === 0) info = built
        const mat = spec.sheetMat ? sheetMaterial(built.sheet, spec.sheetMat) : material(spec.mat)
        const mesh = built.geo.toMesh(`infterrain_realm_${kind}${v}_l${l}`, scene, mat)
        lods.push(new Batch(mesh))
      }
      e = { lods, info }
      variants.set(key, e)
      batchesChanged = true
    }
    return e
  }

  // ── physics: static boxes near the focus
  const engine = scene.getPhysicsEngine?.()
  const bodiesOn = physics && !!engine && (engine.getPluginVersion?.() ?? 2) === 2
  const shapes = new Map()
  function boxShape(w, h, d) {
    const q = v => Math.max(0.1, Math.round(v * 10) / 10)
    const key = `${q(w)}_${q(h)}_${q(d)}`
    let s = shapes.get(key)
    if (!s) {
      s = new PhysicsShapeBox(Vector3.Zero(), Quaternion.Identity(), new Vector3(q(w), q(h), q(d)), scene)
      s.material = { friction: 0.6, restitution: 0 }
      if (cameraPassMask) s.filterMembershipMask = cameraPassMask
      shapes.set(key, s)
    }
    return s
  }
  let bodyCount = 0
  function makeBodies(rec) {
    const list = []
    for (const b of rec.boxes) {
      const node = new TransformNode('infterrain_realmbody', scene)
      node.position.set(b.x, b.y, b.z)
      if (b.yaw) node.rotationQuaternion = Quaternion.RotationAxis(UP, b.yaw)
      node.computeWorldMatrix(true)
      const body = new PhysicsBody(node, PhysicsMotionType.STATIC, false, scene)
      body.shape = boxShape(b.w, b.h, b.d)
      list.push({ node, body })
      bodyCount++
    }
    rec.bodies = list
  }
  function dropBodies(rec) {
    if (!rec.bodies) return
    for (const { node, body } of rec.bodies) { body.dispose(); node.dispose(); bodyCount-- }
    rec.bodies = null
  }

  // a record's colliders in the world - its variant's boxes, turned, scaled and moved with it
  function worldBoxes(info, x, y, z, yaw, s) {
    if (!info.boxes?.length) return null
    const c = Math.cos(yaw), sn = Math.sin(yaw)
    return info.boxes.map(b => ({
      x: x + (b.x * c + b.z * sn) * s,
      y: y + b.y * s,
      z: z + (-b.x * sn + b.z * c) * s,
      w: b.w * s, h: b.h * s, d: b.d * s,
      yaw: (b.yaw ?? 0) + yaw,
    }))
  }

  // ── laying a chunk out
  // the roads, sampled once a chunk on a coarse grid - they are the costliest
  // check, and a flower meadow asks it thousands of times
  const RD = 16, RDN = CHUNK / RD + 1
  function roadField(ox, oz) {
    const f = new Float32Array(RDN * RDN)
    for (let j = 0; j < RDN; j++) for (let i = 0; i < RDN; i++) f[j * RDN + i] = roadDistance(ox + i * RD, oz + j * RD)
    return (x, z) => {
      const gx = (x - ox) / RD, gz = (z - oz) / RD
      const i = Math.min(RDN - 2, Math.max(0, Math.floor(gx))), j = Math.min(RDN - 2, Math.max(0, Math.floor(gz)))
      const tx = gx - i, tz = gz - j
      const a = f[j * RDN + i], b = f[j * RDN + i + 1], c = f[(j + 1) * RDN + i], d = f[(j + 1) * RDN + i + 1]
      return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz
    }
  }
  const strangeSum = w => w.emberfrost + w.thornvine + w.cloudmeadow + w.crystal + w.skyneedle

  let stepLabel = ''
  function* layOut(ox, oz, ch, which) {
    // the set pieces - their own pass, built whole
    if (which === 'marks') {
      if (!landmarks) return
      for (const lm of realmLandmarksIn(ox, oz, CHUNK)) {
        stepLabel = `landmark:${lm.kind}`
        try {
          const built = buildLandmark(lm)
          if (built) ch.landmarks.push(built)
        } catch (err) {
          console.error(`${LOG} realm landmark ${lm.kind} at ${lm.x.toFixed(0)}, ${lm.z.toFixed(0)} failed:`, err)
        }
        yield
      }
      return
    }
    const rd = roadField(ox, oz)
    for (const kind of KIND_NAMES) {
      const spec = KINDS[kind]
      if (!!spec.far !== (which === 'far')) continue
      const dens = density * (kindDensity[kind] ?? 1)
      if (dens <= 0) continue
      if (spec.sheetMat && !hasSheets) continue
      // most chunks have none of a realm at all - a look at its corners and middle
      let any = false
      for (const [px, pz] of [[0.5, 0.5], [0, 0], [1, 0], [0, 1], [1, 1]])
        if (realmWeightsAt(ox + px * CHUNK, oz + pz * CHUNK)[spec.realm] > 0.02) { any = true; break }
      if (!any) continue
      stepLabel = kind
      const c = spec.cell
      const salt = kind.length * 13 + kind.charCodeAt(0) * 7 + kind.charCodeAt(kind.length - 1)
      const i0 = Math.ceil(ox / c), i1 = Math.floor((ox + CHUNK - 1e-6) / c)
      const j0 = Math.ceil(oz / c), j1 = Math.floor((oz + CHUNK - 1e-6) / c)
      const list = []
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const x = (i + 0.1 + hash(i, j, 3100 + salt) * 0.8) * c
          const z = (j + 0.1 + hash(i, j, 3200 + salt) * 0.8) * c
          const w = realmWeightsAt(x, z)[spec.realm]
          if (w < 0.03) continue
          const roll = hash(i, j, 3300 + salt)
          let v
          if (kind === 'flowers') {
            // the beds, thick with one colour each - and wild ones between
            const bed = bedMask(x, z)
            const p = (bed > 0.5 ? 0.95 : 0.42) * dens * smoothstep(0.05, 0.5, w)
            if (roll > p) continue
            v = bed > 0.5 ? bedColorIndex(x, z) * 2 + (hash(i, j, 3400 + salt) < 0.5 ? 0 : 1) : 12 + Math.floor(hash(i, j, 3400 + salt) * 3) % 3
          } else {
            if (roll > spec.chance * dens * smoothstep(0.05, 0.6, w)) continue
            v = Math.floor(hash(i, j, 3400 + salt) * spec.variants) % spec.variants
          }
          // what everything keeps off
          if (rd(x, z) < (spec.road ?? 6)) continue
          if (!spec.hover) {
            if (inRiverChannel(x, z, 3)) continue
            if (inSiteFootprint(x, z, spec.cell > 30 ? 10 : 3)) continue
            if (inCragFootprint(x, z, spec.cell > 30 ? 8 : 2)) continue
            if (keepClearFactor(x, z) < 0.55) continue
            if (inRealmFootprint(x, z, 1.5)) continue
            if (strangeSum(biomeWeightsAt(x, z)) > 0.35) continue
          } else if (inSiteFootprint(x, z, 20) || keepClearFactor(x, z) < 0.5) continue
          const g = drawnHeight(x, z, step)
          if (g < WATER_LEVEL + 0.8 && !spec.hover) continue
          const gx = drawnHeight(x + 1.5, z, step), gz = drawnHeight(x, z + 1.5, step)
          const sx = (gx - g) / 1.5, sz = (gz - g) / 1.5
          const slope = Math.hypot(sx, sz)
          if (!spec.hover && slope > (spec.maxSlope ?? 0.7)) continue

          const e = variantOf(kind, v)
          const s = spec.scale[0] + hash(i, j, 3500 + salt) * (spec.scale[1] - spec.scale[0])
          const yaw = hash(i, j, 3600 + salt) * Math.PI * 2
          let y = g
          let q
          if (spec.hover) {
            y = Math.max(g, WATER_LEVEL) + spec.hover[0] + hash(i, j, 3700 + salt) * (spec.hover[1] - spec.hover[0])
            Quaternion.RotationYawPitchRollToRef(yaw, 0, 0, TMP_Q)
          } else if (spec.align) {
            // lying on the slope: the up vector turned onto the ground's normal
            const n = new Vector3(-sx, 1, -sz).normalize()
            const axis = Vector3.Cross(UP, n)
            const ang = Math.acos(Math.min(1, n.y))
            Quaternion.RotationYawPitchRollToRef(yaw, 0, 0, TMP_Q)
            if (ang > 1e-4) Quaternion.RotationAxis(axis.normalize(), ang).multiplyToRef(TMP_Q, TMP_Q)
            y = g - 0.02
          } else {
            const lean = spec.lean ?? 0
            Quaternion.RotationYawPitchRollToRef(yaw, (hash(i, j, 3800 + salt) - 0.5) * lean * 2, (hash(i, j, 3900 + salt) - 0.5) * lean * 2, TMP_Q)
            y = g - 0.05 - slope * (spec.sink ?? 0.2) * (e.info.radius ?? 1) * s
          }
          TMP_S.set(s, s, s)
          TMP_T.set(x, y, z)
          Matrix.ComposeToRef(TMP_S, TMP_Q, TMP_T, TMP_M)
          const m = new Float32Array(16)
          TMP_M.copyToArray(m)
          list.push({ kind, v, e, x, y, z, m, boxes: spec.body && bodiesOn ? worldBoxes(e.info, x, y, z, yaw, s) : null, bodies: null })
        }
        if ((j & 7) === 0) yield
      }
      if (list.length) ch.byKind.set(kind, list)
      yield
    }
  }

  // ── the set pieces
  function buildLandmark(lm) {
    const t0 = performance.now()
    try { return buildLandmarkInner(lm) } finally {
      const ms = performance.now() - t0
      const k = stats.landmarkMs[lm.kind] ?? (stats.landmarkMs[lm.kind] = { n: 0, max: 0 })
      k.n++; if (ms > k.max) k.max = +ms.toFixed(1)
    }
  }
  function buildLandmarkInner(lm) {
    const c = Math.cos(lm.yaw), sn = Math.sin(lm.yaw)
    // local (unturned) to world, as the mesh is turned and placed (RotationY)
    const toWorld = (lx, lz) => [lm.x + lx * c + lz * sn, lm.z - lx * sn + lz * c]
    const ground = (lx, lz) => { const [x, z] = toWorld(lx, lz); return drawnHeight(x, z, step) }
    const geos = {}
    const geo = name => geos[name] ?? (geos[name] = new Geo())
    let boxes = [], spots = []
    switch (lm.kind) {
      case 'ruin': {
        boxes = F.ruinPlan(lm.seed).build(geo('ruin'), geo('vine'), ground)
        break
      }
      case 'arbor': {
        // its roses off the host's rose sheet (bloomsheet.js), turning to whoever looks
        let bloom = null
        if (sheets.rose) {
          const roses = geos['sheet:rose:arbor'] = new BloomGeo(sheets.rose)
          let k = lm.seed >>> 0 || 1
          const r = () => { k ^= k << 13; k >>>= 0; k ^= k >>> 17; k ^= k << 5; k >>>= 0; return k / 4294967296 }
          bloom = (x, y, z, width) => sideBloom(roses, x, y, z, width, r)
        }
        boxes = F.arborPlan(lm.seed).build(geo('wood'), geo('vine'), ground, bloom)
        break
      }
      case 'circle': {
        boxes = F.circlePlan(lm.seed).build(geo('granite'), ground)
        spots = [{ name: 'altar', x: 0, y: ground(0, 0) + 0.85, z: 0 }]
        break
      }
      case 'cemetery': {
        const out = F.cemeteryPlan(lm.seed).build(geo('marble'), geo('iron'), geo('lantern'), ground)
        boxes = out.boxes
        spots = [{ name: 'heart', x: 0, y: ground(0, 0), z: 0 }]
        break
      }
      case 'crypt': {
        const plan = F.cryptPlan(lm.seed)
        const out = plan.build(geo('marble'), geo('lantern'), ground)
        boxes = out.boxes
        spots = [{ name: 'door', x: out.lights[0][0], y: out.lights[0][1] - 3, z: out.lights[0][2] - 1.5 }]
        break
      }
      case 'skystair': {
        const plan = F.skystairPlan(lm.seed)
        const st0 = plan.steps[0]
        const out = plan.build(geo('stair'), geo('crystal'), ground(st0.x, st0.z))
        boxes = out.boxes
        spots = [{ name: 'summit', x: out.summit[0], y: out.summit[1], z: out.summit[2] }]
        break
      }
      default: return null
    }
    const meshes = []
    for (const [name, g] of Object.entries(geos)) {
      if (!g.vertexCount) continue
      // 'sheet:<sheet>:<way it sways>' - flowers off a host's photo
      const sheetOf = name.startsWith('sheet:') ? name.split(':') : null
      const mat = sheetOf ? sheetMaterial(sheetOf[1], sheetOf[2]) : material(name)
      const mesh = g.toMesh(`infterrain_realm_${lm.key}_${name.replace(/:/g, '_')}`, scene, mat)
      mesh.position.set(lm.x, 0, lm.z)
      mesh.rotation.y = lm.yaw
      mesh.isPickable = false
      mesh.freezeWorldMatrix()
      mesh.addLODLevel(LANDMARK_FAR[lm.kind] ?? 500, null)
      meshes.push(mesh)
    }
    const world = boxes.map(b => {
      const [x, z] = toWorld(b.x, b.z)
      return { x, y: b.y, z, w: b.w, h: b.h, d: b.d, yaw: (b.yaw ?? 0) + lm.yaw }
    })
    const info = {
      kind: lm.kind, key: lm.key, name: LANDMARKS[lm.kind].name, x: lm.x, y: ground(0, 0), z: lm.z,
      spots: spots.map(s => { const [x, z] = toWorld(s.x, s.z); return { name: s.name, x, y: s.y, z } }),
    }
    onLandmarkBuilt?.(info)
    return { lm, meshes, x: lm.x, z: lm.z, r: lm.r, boxes: bodiesOn ? world : null, bodies: null, info }
  }

  // ── streaming: near chunks (the scatter), the landmarks' a ring further,
  // and far chunks (the big things seen from afar - islands, arches, monoliths)
  const near = new Map(), marks = new Map(), far = new Map()
  const MAPS = { near, marks, far }
  const MARK_R = VIEW_R + 1
  const queue = []
  let batchesChanged = true
  function update(cx0, cz0) {
    for (const [map, R] of [[near, UNLOAD_R], [marks, MARK_R + 1], [far, FAR_R + 1]])
      for (const [key, ch] of map) {
        const [cx, cz] = key.split(',').map(Number)
        if (Math.abs(cx - cx0) > R || Math.abs(cz - cz0) > R) { dropChunk(ch); map.delete(key); batchesChanged = true }
      }
    queue.length = 0
    for (const [which, R, bias] of [['near', VIEW_R, 0], ['marks', MARK_R, 0.2], ['far', FAR_R, 0.4]]) {
      const map = MAPS[which]
      for (let dz = -R; dz <= R; dz++)
        for (let dx = -R; dx <= R; dx++) {
          const key = `${cx0 + dx},${cz0 + dz}`
          const ch = map.get(key)
          if (!ch || !ch.done) queue.push({ key, which, ox: (cx0 + dx) * CHUNK, oz: (cz0 + dz) * CHUNK, d: dx * dx + dz * dz + bias })
        }
    }
    queue.sort((a, b) => a.d - b.d)
  }
  function dropChunk(ch) {
    for (const list of ch.byKind.values()) for (const rec of list) dropBodies(rec)
    for (const b of ch.landmarks) { dropBodies(b); for (const m of b.meshes) m.dispose() }
    ch.byKind.clear()
    ch.landmarks.length = 0
  }

  // ── refilling the batches
  function allBatches() {
    const out = []
    for (const e of variants.values()) out.push(...e.lods)
    return out
  }
  let batches = []
  const drawn = { instances: 0 }
  function refill(cx, cz) {
    if (batchesChanged) { batches = allBatches(); batchesChanged = false }
    for (const b of batches) b.count = 0
    drawn.instances = 0
    for (const map of [near, far]) for (const ch of map.values()) {
      // the chunk's nearest point - whole kinds are skipped when it is out of their reach
      const dx0 = Math.max(ch.ox - cx, 0, cx - (ch.ox + CHUNK)), dz0 = Math.max(ch.oz - cz, 0, cz - (ch.oz + CHUNK))
      const dmin = Math.hypot(dx0, dz0)
      for (const [kind, list] of ch.byKind) {
        const L = KINDS[kind].lods
        if (dmin > L[L.length - 1]) continue
        for (const rec of list) {
          const dx = rec.x - cx, dz = rec.z - cz
          const d2 = dx * dx + dz * dz
          for (let l = 0; l < L.length; l++) {
            if (d2 < L[l] * L[l]) { rec.e.lods[l].push(rec.m); drawn.instances++; break }
          }
        }
      }
    }
    for (const b of batches) b.upload()
  }

  // ── every frame
  const stats = { near: 0, far: 0, records: 0, bodies: 0, drawn, landmarks: 0, buildMsMax: 0, queue: 0, landmarkMs: {}, slowSteps: [] }
  let prevCX = null, prevCZ = null
  let lastRefill = { x: Infinity, z: Infinity, frame: -1000 }
  let lastNear = { x: Infinity, z: Infinity }
  let frame = 0
  let building = null
  const focusOf = cam => {
    if (focus) return focus()
    if (cam.getClassName?.() === 'ArcRotateCamera' && cam.target) return cam.target
    return cam.position
  }
  let lastError = 0
  const obs = scene.onBeforeRenderObservable.add(() => {
    try { tick() } catch (err) {
      if (building) { building.ch.done = true; building = null }
      const now = performance.now()
      if (now - lastError > 1000) { lastError = now; console.error(`${LOG} realm props:`, err) }
    }
  })
  function tick() {
    const cam = scene.activeCamera
    if (!cam) return
    frame++
    const cpos = cam.position
    const cx = Math.floor(cpos.x / CHUNK), cz = Math.floor(cpos.z / CHUNK)
    if (cx !== prevCX || cz !== prevCZ) {
      prevCX = cx; prevCZ = cz
      update(cx, cz)
      building = null
    }
    // lay chunks out, nearest first, a few milliseconds a frame
    const tb = performance.now()
    while (performance.now() - tb < BUILD_BUDGET) {
      if (!building) {
        const next = queue.shift()
        if (!next) break
        const map = MAPS[next.which]
        let ch = map.get(next.key)
        if (ch?.done) continue
        if (!ch) { ch = { ox: next.ox, oz: next.oz, byKind: new Map(), landmarks: [], done: false }; map.set(next.key, ch) }
        building = { ch, gen: layOut(next.ox, next.oz, ch, next.which), t: 0 }
      }
      const s0 = performance.now()
      const r = building.gen.next()
      const dt = performance.now() - s0
      building.t += dt
      if (dt > stats.buildMsMax) { stats.buildMsMax = dt; stats.slowest = stepLabel }
      if (dt > 8 && stats.slowSteps.length < 40) stats.slowSteps.push(`${stepLabel} ${dt.toFixed(1)}`)
      if (r.done) {
        building.ch.done = true
        building = null
        lastRefill.frame = -1000
        // and its bodies, if the player is already standing among them
        lastNear = { x: Infinity, z: Infinity }
      }
    }

    // bodies round the focus
    const f = focusOf(cam)
    if (bodiesOn && frame % 4 === 0 && Math.hypot(f.x - lastNear.x, f.z - lastNear.z) > 2.5) {
      lastNear = { x: f.x, z: f.z }
      const tn = performance.now()
      const addR2 = NEAR_R * NEAR_R, dropR2 = (NEAR_R + NEAR_SLACK) ** 2
      const want = []
      for (const map of [near, marks, far]) for (const ch of map.values()) {
        const far2 =ch.ox > f.x + NEAR_R + NEAR_SLACK || ch.ox + CHUNK < f.x - NEAR_R - NEAR_SLACK ||
                     ch.oz > f.z + NEAR_R + NEAR_SLACK || ch.oz + CHUNK < f.z - NEAR_R - NEAR_SLACK
        for (const list of ch.byKind.values()) for (const rec of list) {
          if (!rec.boxes) continue
          if (far2) { if (rec.bodies) dropBodies(rec); continue }
          const dx = rec.x - f.x, dz = rec.z - f.z, d2 = dx * dx + dz * dz
          if (rec.bodies) { if (d2 > dropR2) dropBodies(rec) }
          else if (d2 < addR2) want.push([d2, rec])
        }
        for (const b of ch.landmarks) {
          if (!b.boxes) continue
          const d = Math.hypot(b.x - f.x, b.z - f.z) - b.r
          if (b.bodies) { if (d > NEAR_R + NEAR_SLACK) dropBodies(b) }
          else if (d < NEAR_R) want.push([Math.max(0, d) ** 2, b])
        }
      }
      want.sort((a, b) => a[0] - b[0])
      for (const [, rec] of want) {
        if (performance.now() - tn > NEAR_BUDGET) { lastNear = { x: Infinity, z: Infinity }; break }
        makeBodies(rec)
      }
    }

    const moved = Math.hypot(cpos.x - lastRefill.x, cpos.z - lastRefill.z)
    if (moved > 5 || frame - lastRefill.frame > 45) {
      refill(cpos.x, cpos.z)
      lastRefill = { x: cpos.x, z: cpos.z, frame }
    }

    if (frame % 30 === 0) {
      let n = 0, l = 0
      for (const map of [near, marks, far]) for (const ch of map.values()) { for (const list of ch.byKind.values()) n += list.length; l += ch.landmarks.length }
      stats.records = n; stats.landmarks = l
      stats.near = near.size; stats.far = far.size; stats.marks = marks.size
      stats.bodies = bodyCount
      stats.queue = queue.length + (building ? 1 : 0)
    }
  }

  return {
    stats,
    /** Every landmark streamed in now: { kind, key, name, x, y, z, spots }. */
    landmarks() {
      const out = []
      for (const ch of marks.values()) for (const b of ch.landmarks) out.push(b.info)
      return out
    },
    dispose() {
      scene.onBeforeRenderObservable.remove(obs)
      for (const map of [near, marks, far]) { for (const ch of map.values()) dropChunk(ch); map.clear() }
      for (const e of variants.values()) for (const b of e.lods) b.mesh.dispose()
      variants.clear()
      for (const s of shapes.values()) s.dispose()
      shapes.clear()
      for (const m of mats.values()) m.dispose()
      mats.clear()
      disposeBloomSheets(scene)
    },
  }
}
