import {
  Mesh, SceneLoader, Texture, TransformNode, Vector3, Matrix, Quaternion, BoundingInfo,
  PhysicsBody, PhysicsMotionType, PhysicsShapeCylinder, PhysicsShapeBox,
  ParticleSystem, DynamicTexture, Color4, Color3, StandardMaterial, Material, VertexBuffer,
} from '@babylonjs/core'
import '@babylonjs/loaders/glTF'
import { hash } from './noise'
import { WATER_LEVEL, inRiverChannel, roadDistance, SPAWN_X, SPAWN_Z, getMountainFactor } from './world'
import { drawnHeight } from './ground'
import { inSiteFootprint } from './sites'
import { keepClearFactor } from './keepclear'
import { clearingAt } from './layout'
import { foliageSuppression } from './biomes'
import { forestDensity, speciesAt, pickSpecies, ancientTreesIn, ROAD_CLEAR, ROAD_VERGE } from './forestmap'
import { oakGeo, birchGeo, pineGeo, spruceGeo, elderGeo, bushGeo, fernGeo, logGeo, stumpGeo } from './treegeo'
import { foliageMaterial, autumnAt, setFoliagePhoto, disposeFoliagePhoto } from './foliage'
import { needleSheetUrl, NEEDLE_PHOTO } from './needles'
import { isSurface } from './surface'
import { realmWeightsAt, inRealmFootprint } from './realms'
import { lianaGeo } from './realmflora'
import { inCragFootprint } from './cragplace'

// THE LEAF PHOTOS, per scene: one for the bushes, one for the trees' crowns.
// setBushTexture / setTreeTexture may come before the forest is grown (kept
// until then) or after (laid on at once).
// The conifers have their own: needles.js's sheet of spruce sprigs, unless
// setConiferTexture says otherwise.
const LEAF_PHOTOS = new WeakMap()   // scene -> { bush: {url, opts}, tree: {url, opts}, conifer: {url, opts} | null | 'needles', forests: Set of mats }
const TREE_MATS = ['broadleaf', 'birch', 'conifer', 'elder']
function leafPhotos(scene) {
  let entry = LEAF_PHOTOS.get(scene)
  if (!entry) LEAF_PHOTOS.set(scene, entry = { bush: null, tree: null, conifer: 'needles', forests: new Set() })
  return entry
}
// the conifers' picture and its opts: the needles, a host's own, or none
function coniferPhoto(entry) {
  if (entry.conifer === 'needles') {
    const url = needleSheetUrl()
    return url ? { url, opts: NEEDLE_PHOTO } : null
  }
  return entry.conifer ? { url: entry.conifer.url, opts: { ...MATS.conifer.photo, ...entry.conifer.opts } } : null
}
// lay a forest's photos on its materials - each kind at its own size and tint (MATS[..].photo)
// (and on the lianas' own materials, where they have them - their leaves are the tree's)
function applyLeafPhotos(scene, mats, entry, which = null) {
  if (which !== 'tree') setFoliagePhoto(scene, mats.bush, entry.bush?.url, { ...MATS.bush.photo, ...entry.bush?.opts })
  if (which !== 'bush') {
    for (const name of TREE_MATS) {
      const photo = name === 'conifer' ? coniferPhoto(entry) : entry.tree && { url: entry.tree.url, opts: { ...MATS[name].photo, ...entry.tree.opts } }
      for (const m of [mats[name], mats[`liana_${name}`]]) if (m) setFoliagePhoto(scene, m, photo?.url, photo?.opts)
    }
  }
}

/**
 * Bushes made of a leaf picture (url - e.g. the host's grass bush1.jpg)
 * instead of plain green: foliage.js's setFoliagePhoto on every forest's bush
 * material in `scene`, the picture's black cut out of the bushes' outer leaf
 * layers. opts: { scale, crop, mix, tint, cut } (see setFoliagePhoto).
 * null url: plain green again.
 */
export function setBushTexture(scene, url, opts = {}) {
  const entry = leafPhotos(scene)
  entry.bush = url ? { url, opts } : null
  for (const mats of entry.forests) applyLeafPhotos(scene, mats, entry, 'bush')
}

/**
 * The same for the broadleaf trees' crowns - oak, birch and the ancient
 * trees - each at its own leaf size. opts override every species' own. null
 * url: plain crowns again. (The pines and spruces wear needles - see
 * setConiferTexture.)
 */
export function setTreeTexture(scene, url, opts = {}) {
  const entry = leafPhotos(scene)
  entry.tree = url ? { url, opts } : null
  for (const mats of entry.forests) applyLeafPhotos(scene, mats, entry, 'tree')
}

/**
 * The pines' and spruces' crowns: 'needles' (the default) - needles.js's
 * sheet of spruce sprigs, so their outlines break up into needles - or a
 * picture of the host's own (url, opts as setTreeTexture's), or null for
 * plain crowns. setTreeTexture leaves them alone.
 */
export function setConiferTexture(scene, url = 'needles', opts = {}) {
  const entry = leafPhotos(scene)
  entry.conifer = url === 'needles' ? 'needles' : url ? { url, opts } : null
  for (const mats of entry.forests) applyLeafPhotos(scene, mats, entry, 'tree')
}
import { shaftMaterial, shaftMesh } from './shafts'

// ── The forest ──────────────────────────────────────────────────────────────
//
// Woods where forestmap.js says the woods are - real forests and groves and
// glades, stands of oak, birch, pine and spruce, an ancient giant in some of
// the clearings - grown from treegeo.js's own low-poly trees, with bushes
// along the woods' edges, ferns, fallen logs and stumps on the forest floor.
// The host's own glb trees are kept too: the healthy one as the lone tree out
// in a meadow, the dead ones as snags in the far, dying country.
//
// HOW IT IS DRAWN, so that "infinite trees" never means an infinite cost:
//
//   STREAMED with the terrain: the chunks round the camera (viewRadius), each
//   laid out over several frames (a time budget a frame - a dense chunk is
//   hundreds of trees, laid out at once that was a visible hitch), and each
//   dropped - every instance, body and record of it - once it is UNLOAD_R
//   chunks away. Nothing about a chunk outlives it.
//
//   BATCHED, not one object per tree: every kind of tree is a few meshes (one
//   per variant per level of detail), each drawing all of its trees at once as
//   thin instances. A few times a second the batches are refilled from the
//   chunks' records - each tree by its own distance into lod 0 (full), lod 1
//   (reduced) or lod 2 (a far proxy) - so a thousand trees cost a handful of
//   draw calls, the faces drawn fall off with distance, and no per-tree object
//   sits in the scene for the engine to walk every frame.
//
//   REAL near the player: within NEAR_R of the camera's focus (the player, for
//   an orbit camera) every tree is also a plain InstancedMesh named
//   t<x>_<z> - what the vessel client looks for (its castles switch off trees
//   that grow inside them, its fireflies are born among them, its building
//   placement steps round them) - and has a static physics body round its
//   trunk, as do the logs and stumps, so you walk into a tree instead of
//   through it. Past NEAR_R + NEAR_SLACK both go again. A few hundred at most,
//   however big the forest.

const CHUNK = 256
const LOG = '[infterrain]'

// the woods' grid: one tree per cell at most, jittered inside it
const TREE_CELL = 8.5
// bushes' grid, separate so they stand between the trees
const BUSH_CELL = 7
// how many of the cells a full-density wood fills
const DENSITY = 0.95

// near the player: real instances and trunk bodies within NEAR_R, gone again past NEAR_R + NEAR_SLACK
const NEAR_R = 72
const NEAR_SLACK = 16

// (MATS below - photo: how a leaf picture lies on that kind, see setTreeTexture)
// what each kind is drawn as, and how far each level of detail reaches.
//   lods  [end of lod 0, end of lod 1] - past the last one: lod 2 if `far`, else not drawn
//   keep  how much of the woods' density this species takes (big crowns stand further apart)
//   tree  it is a tree: named instance near the player, and a trunk body
const KINDS = {
  oak:    { build: oakGeo,    variants: 4, mat: 'broadleaf', lods: [95, 215], far: true, tree: true, keep: 0.7, scale: [0.82, 1.22] },
  birch:  { build: birchGeo,  variants: 3, mat: 'birch',     lods: [95, 215], far: true, tree: true, keep: 1.0, scale: [0.8, 1.15] },
  pine:   { build: pineGeo,   variants: 3, mat: 'conifer',   lods: [95, 215], far: true, tree: true, keep: 0.82, scale: [0.85, 1.2] },
  spruce: { build: spruceGeo, variants: 4, mat: 'conifer',   lods: [95, 215], far: true, tree: true, keep: 1.0, scale: [0.72, 1.2] },
  elder:  { build: elderGeo,  variants: 2, mat: 'elder',     lods: [150, 300], far: true, tree: true, scale: [0.95, 1.1] },
  bush:   { build: bushGeo,   variants: 5, mat: 'bush',      lods: [65, 150] },
  fern:   { build: fernGeo,   variants: 3, mat: 'fern',      lods: [48], single: true },
  log:    { build: logGeo,    variants: 3, mat: 'wood',      lods: [75, 160] },
  stump:  { build: stumpGeo,  variants: 2, mat: 'wood',      lods: [60, 130] },
}
const SPECIES_KINDS = ['oak', 'birch', 'pine', 'spruce']

// (blossom: how much it flowers in Bloomvale, bare: how often it has lost
// every leaf in the Hollow Graves - realms.js, foliage.js)
const MATS = {
  broadleaf: { sway: 0.55, swayHeight: 12, flutter: 0.05, autumn: 1, trans: 0.9, texScale: 1.1, texMix: 0.6, blossom: 1, bare: 1, photo: { scale: 0.5, tint: 0.2 } },
  birch:     { sway: 0.7, swayHeight: 11, flutter: 0.06, autumn: 1, trans: 1.0, texScale: 1.6, texMix: 0.35, lift: 0.07, blossom: 1, bare: 1, photo: { scale: 0.62, tint: 0.3 } },
  conifer:   { sway: 0.38, swayHeight: 16, flutter: 0.02, autumn: 0, trans: 0.35, texScale: 0.9, texMix: 0.6, photo: { scale: 0.8, tint: 1 } },
  elder:     { sway: 0.3, swayHeight: 34, flutter: 0.07, autumn: 0.35, trans: 0.95, texScale: 0.45, texMix: 0.7, tintVar: 0.1, blossom: 0.7, photo: { scale: 0.34, tint: 0.15 } },
  bush:      { sway: 0.12, swayHeight: 1.6, flutter: 0.04, autumn: 1, trans: 0.5, texMix: 0, blossom: 0.3, bare: 0.6, photo: { scale: 0.9 }, surface: false },
  fern:      { sway: 0.14, swayHeight: 1, flutter: 0.035, autumn: 0.6, trans: 0.7, texMix: 0, twoSided: true, surface: false },
  wood:      { texScale: 1.2, texMix: 0.7, tintVar: 0.25 },
}

// trunk bodies: a cylinder this tall, sunk this far into the ground. Tall
// enough nobody jumps over one
const TRUNK_BODY_H = 7
const TRUNK_SINK = 1
// how far round an ancient tree's trunk nothing else grows
const GIANT_CLEAR = 11
// light shafts (shafts.js): one candidate per SHAFT_CELL, where the canopy is
// broken (not open land, not the darkest heart of the wood), drawn out to SHAFT_FAR
const SHAFT_CELL = 30
const SHAFT_FAR = 240
// an ancient tree within this of the camera has spores drifting round its crown
const GIANT_AIR_R = 150

// The host's glb trees (createOpenWorld's treePaths): [0] the healthy tree -
// grown here as the lone tree out in a meadow, [1] and [2] dead trees - snags
// in the dying land far from spawn and up on the mountains
const GLB_LONE = 0

// Relative (not root-absolute) - resolves against wherever index.html is
// served from. Callers that pass their own paths to createOpenWorld() /
// createForest() aren't affected.
export const DEFAULT_TREE_PATHS = [
  './models/trees/tree_1.glb',
  './models/trees/dead_tree_1.glb',
  './models/trees/deadtree1.glb',
]

// The far trees used to be a billboard cut-out (this image) mixed in among
// the real ones; every tree now has its own far level of detail instead.
// Still accepted, so existing calls keep working - no longer drawn.
export const DEFAULT_FAKE_TREE_PATH = './images/fakeprops/faketree.webp'

// Leaf textures in the glb trees are photo cutouts on a white background - the
// white bleeds into the leaf colour once mipmaps average it in, turning far
// canopies pale. Bilinear-only sampling keeps every instance on the top level.
function disableFoliageMips(material) {
  const mats = material?.subMaterials ?? (material ? [material] : [])
  mats.forEach(m => {
    const tex = m?.diffuseTexture ?? m?.albedoTexture
    if (tex) tex.updateSamplingMode(Texture.LINEAR_LINEAR)
  })
}

// a glb's own colour scaled - the dead trees' bleached bark glared white
// against the woods. These materials are the forest's own (loaded for it)
function tintGlb(material, k) {
  const mats = material?.subMaterials ?? (material ? [material] : [])
  mats.forEach(m => {
    if (m?.diffuseColor) m.diffuseColor.scaleInPlace(k)
    if (m?.albedoColor) m.albedoColor.scaleInPlace(k)
  })
}

async function loadGlb(scene, path, tint = 1) {
  const { meshes } = await SceneLoader.ImportMeshAsync('', '', path, scene)
  const geom = meshes.filter(m => m.getTotalVertices() > 0)
  const master = Mesh.MergeMeshes(geom, true, true, undefined, false, true) ?? geom[0]
  master.name = `master_${path}`
  master.refreshBoundingInfo()
  disableFoliageMips(master.material)
  if (tint !== 1) tintGlb(master.material, tint)
  const bb = master.getBoundingInfo().boundingBox
  master.isVisible = false
  master.isPickable = false
  meshes.filter(m => m.getTotalVertices() === 0).forEach(m => m.dispose())
  return { master, groundOffset: -bb.minimum.y, height: bb.maximum.y - bb.minimum.y, radius: Math.max(bb.extendSize.x, bb.extendSize.z) }
}

// ── the host's special glb trees (createOpenWorld's specialGlb) ──
// A glb made of named parts - e.g. "leaves" and "trunk" - each part getting
// its own picture: entry.meshTextures [{ meshName, texturePath, alpha? }],
// meshName matched case-insensitively as a piece of the part's name ("leave"
// finds "leaves"). A part with no entry keeps the glb's own material. The
// parts are merged into one mesh with a sub-material each, so a special tree
// still costs one draw call per part for all of them.
//
// A picture with an alpha channel (png/webp, unless alpha: false) is cut out
// where it is see-through. The glb's double-sided parts stay double-sided.
function specialPartMaterial(scene, name, t, old) {
  const mat = new StandardMaterial(`infterrain_special_${name}`, scene)
  const tex = new Texture(t.texturePath, scene)
  mat.diffuseTexture = tex
  mat.specularColor = new Color3(0.04, 0.04, 0.04)
  if (t.alpha ?? /\.(png|webp)(\?|$)/i.test(t.texturePath)) {
    // with transparencyMode set, StandardMaterial tests alpha after all its
    // alpha computations - and the picture's alpha only reaches that test
    // with useAlphaFromDiffuseTexture (without it the see-through texels
    // drew black). ALPHATEST mode keeps it cut out, never blended
    tex.hasAlpha = true
    mat.useAlphaFromDiffuseTexture = true
    mat.transparencyMode = Material.MATERIAL_ALPHATEST
    mat.alphaCutOff = t.alphaCutOff ?? 0.4
  } else {
    mat.transparencyMode = Material.MATERIAL_OPAQUE
  }
  if (old && old.backFaceCulling === false) {
    mat.backFaceCulling = false
    mat.twoSidedLighting = true
  }
  return mat
}

// How thick the trunk is where a body goes round it, and where its middle
// is (a trunk is rarely exactly on the glb's origin): the trunk part's
// vertices between TRUNK_BAND above its foot - above the flared roots, which
// are twice as wide - their median distance from the middle, so one branch
// stub doesn't fatten it. Measured in the glb's world space, the same space
// the merged master ends up in.
const TRUNK_BAND = [1, 3]
function trunkBase(parts) {
  let minY = Infinity
  const pts = []
  for (const m of parts) {
    const wm = m.computeWorldMatrix(true)
    const pos = m.getVerticesData(VertexBuffer.PositionKind)
    if (!pos) continue
    const v = new Vector3()
    for (let i = 0; i < pos.length; i += 3) {
      Vector3.TransformCoordinatesFromFloatsToRef(pos[i], pos[i + 1], pos[i + 2], wm, v)
      pts.push(v.x, v.y, v.z)
      if (v.y < minY) minY = v.y
    }
  }
  let sx = 0, sz = 0, n = 0
  const band = []
  for (let i = 0; i < pts.length; i += 3) {
    const h = pts[i + 1] - minY
    if (h < TRUNK_BAND[0] || h > TRUNK_BAND[1]) continue
    band.push(pts[i], pts[i + 2])
    sx += pts[i]; sz += pts[i + 2]; n++
  }
  if (!n) return null
  const cx = sx / n, cz = sz / n
  const ds = []
  for (let i = 0; i < band.length; i += 2) ds.push(Math.hypot(band[i] - cx, band[i + 1] - cz))
  ds.sort((a, b) => a - b)
  return { cx, cz, r: ds[ds.length >> 1] * 1.05 }
}

async function loadSpecialGlb(scene, entry, index) {
  const { meshes } = await SceneLoader.ImportMeshAsync('', '', entry.path, scene)
  const geom = meshes.filter(m => m.getTotalVertices() > 0)
  const made = []
  const replaced = new Set()
  for (const m of geom) {
    const t = (entry.meshTextures ?? []).find(t => t?.meshName && t.texturePath &&
      m.name.toLowerCase().includes(String(t.meshName).toLowerCase()))
    if (!t) continue
    if (m.material) replaced.add(m.material)
    m.material = specialPartMaterial(scene, `${index}_${t.meshName}`, t, m.material)
    made.push(m.material)
  }
  // the glb's own materials nothing wears any more (only those - disposing a
  // material still worn strips every mesh wearing it)
  for (const old of replaced) if (!geom.some(m => m.material === old)) old.dispose(true, true)

  // the trunk: the part named entry.trunkMeshName (default "trunk"), else the whole tree
  const trunkName = String(entry.trunkMeshName ?? 'trunk').toLowerCase()
  const trunkParts = geom.filter(m => m.name.toLowerCase().includes(trunkName))
  const base = trunkBase(trunkParts.length ? trunkParts : geom)

  const master = Mesh.MergeMeshes(geom, true, true, undefined, true, true) ?? geom[0]
  master.name = `master_special_${entry.path}`
  master.refreshBoundingInfo()
  const bb = master.getBoundingInfo().boundingBox
  master.isVisible = false
  master.isPickable = false
  meshes.filter(m => m.getTotalVertices() === 0).forEach(m => m.dispose())
  return {
    master, made,
    groundOffset: -bb.minimum.y,
    height: bb.maximum.y - bb.minimum.y,
    radius: Math.max(bb.extendSize.x, bb.extendSize.z),
    trunk: base ?? { cx: 0, cz: 0, r: 0.4 },
  }
}

// a far-off, tiny bounding box for every batch mesh: the engine never culls
// them (alwaysSelectAsActiveMesh - the forest picks what to draw itself), and
// a host walking scene.meshes by bounding box (the vessel's building
// placement, intersection triggers) never finds a forest-sized box round itself
const batchBox = () => new BoundingInfo(new Vector3(999999.5, -100000.5, 999999.5), new Vector3(1000000.5, -99999.5, 1000000.5))

export class Batch {
  constructor(mesh) {
    this.mesh = mesh
    mesh.isPickable = false
    mesh.alwaysSelectAsActiveMesh = true
    mesh.doNotSyncBoundingInfo = true
    mesh.setBoundingInfo(batchBox())
    mesh.freezeWorldMatrix()
    mesh.setEnabled(false)
    this.cap = 64
    this.data = new Float32Array(this.cap * 16)
    this.count = 0
    this.sized = false
  }
  push(m) {
    if (this.count >= this.cap) {
      const bigger = new Float32Array(this.cap * 2 * 16)
      bigger.set(this.data)
      this.data = bigger
      this.cap *= 2
      this.sized = false
    }
    this.data.set(m, this.count * 16)
    this.count++
  }
  upload() {
    const mesh = this.mesh
    if (!this.count) {
      if (mesh.isEnabled()) mesh.setEnabled(false)
      return
    }
    if (!this.sized) {
      mesh.thinInstanceSetBuffer('matrix', this.data, 16, false)
      this.sized = true
    }
    mesh.thinInstanceCount = this.count
    mesh.thinInstanceBufferUpdated('matrix')
    if (!mesh.isEnabled()) mesh.setEnabled(true)
  }
}

const TMP_Q = new Quaternion()
const TMP_S = new Vector3()
const TMP_T = new Vector3()
const TMP_M = new Matrix()
const UP = new Vector3(0, 1, 0)
const ID_Q = Quaternion.Identity()

/**
 * Start growing the forest. Called by createOpenWorld; a custom setup calls it
 * after createInfiniteTerrain.
 *
 * options
 *   viewRadius     chunks round the camera that have trees (the terrain's own)
 *   unloadRadius   chunks further than this are dropped (default viewRadius + 1)
 *   physics        false: no trunk bodies even with a physics engine
 *   cameraPassMask collision-filter bit the host camera's ray skips (colliders.js) -
 *                  trunk bodies are in it, so a tree passing behind the player
 *                  never snaps the camera in
 *   density        a multiplier on how thick the woods grow (1)
 *   undergrowth    false: no bushes, ferns, logs or stumps
 *   ambience       false: no falling leaves or drifting motes in the woods
 *   lightShafts    false: no shafts of sunlight through the canopy
 *   focus          () => {x, z} - whose surroundings get real trees and trunk
 *                  bodies (default: an orbit camera's target, else the camera)
 *   specialGlb     the host's own extra trees, each scattered countPerChunk to
 *                  a chunk wherever a tree can stand: [{
 *                    path,                 the glb
 *                    meshTextures,         [{ meshName, texturePath, alpha?, alphaCutOff? }]
 *                                          - a picture per named part
 *                    countPerChunk,        how many to a 256 m chunk (10)
 *                    scale,                a number or [min, max] ([0.85, 1.15])
 *                    drawDistance,         drawn out to this (350)
 *                    spacing,              kept this far from any other tree (4)
 *                    trunkMeshName,        the part its trunk body goes round ("trunk")
 *                    trunkRadius,          that body's radius, instead of measuring the trunk
 *                  }]
 */
export async function createForest(scene, treePaths = DEFAULT_TREE_PATHS, fakeTreePath = DEFAULT_FAKE_TREE_PATH, verts = 17, options = {}) {
  void fakeTreePath
  const {
    viewRadius = 1,
    unloadRadius,
    physics = true,
    cameraPassMask = 1 << 30,
    density: densityScale = 1,
    undergrowth = true,
    ambience = true,
    lightShafts = true,
    focus = null,
    specialGlb = [],
    // the host's surfaces (surface.js): 'bark' on the trees' wood, logs and
    // stumps, 'vine' on the Tangle's lianas
    propTextures = {},
  } = options
  const VIEW_R = viewRadius
  const UNLOAD_R = unloadRadius ?? viewRadius + 1
  const step = CHUNK / (verts - 1)
  const t0 = performance.now()

  // ── materials and the meshes every tree is drawn with ──
  const mats = {}
  for (const [name, o] of Object.entries(MATS)) mats[name] = foliageMaterial(scene, name, o, propTextures)
  // the lianas wear the host's vine surface if it gave one - on a material of
  // their own made with their tree's options, so they still bend in its wind
  if (isSurface(propTextures.vine)) {
    for (const name of ['broadleaf', 'birch', 'elder']) {
      mats[`liana_${name}`] = foliageMaterial(scene, `liana_${name}`, { ...MATS[name], surface: 'vine' }, propTextures)
    }
  }
  // the leaf photos (setBushTexture, setTreeTexture), now or whenever they're set
  const photos = leafPhotos(scene)
  photos.forests.add(mats)
  applyLeafPhotos(scene, mats, photos)

  // per kind, per variant: { lods: [Batch, Batch, Batch?], source: Mesh (trees), info }
  const kinds = {}
  for (const [kind, spec] of Object.entries(KINDS)) {
    if (!undergrowth && !spec.tree) continue
    kinds[kind] = []
    for (let v = 0; v < spec.variants; v++) {
      const seed = (9001 + v * 7919 + kind.length * 104729 + kind.charCodeAt(0) * 31) >>> 0
      const lodCount = spec.single ? 1 : spec.far ? 3 : 2
      const lods = []
      let info = null
      for (let l = 0; l < lodCount; l++) {
        const built = spec.build(seed, l)
        if (l === 0) info = built
        const mesh = built.geo.toMesh(`infterrain_woods_${kind}${v}_l${l}`, scene, mats[spec.mat])
        lods.push(new Batch(mesh))
      }
      let source = null
      if (spec.tree) {
        // the InstancedMesh source for near trees - its own copy of lod 0, as
        // a mesh cannot be both thin-instanced and instanced
        source = spec.build(seed, 0).geo.toMesh(`infterrain_wood_${kind}${v}`, scene, mats[spec.mat])
        source.isVisible = false
        source.isPickable = false
      }
      kinds[kind].push({ lods, source, info })
    }
  }

  // ── lianas (the Vinewood Tangle - realms.js): strands hanging from under a
  // broadleaf tree's crown and a vine up its trunk (realmflora.js), one set
  // per tree variant at that tree's own size, drawn with the tree's own
  // material from the tree's own matrix - so they bend in exactly the wind
  // the tree does. Built the first time a tree in the Tangle needs them.
  const LIANA_KINDS = ['oak', 'birch', 'elder']
  const LIANA_LODS = [80, 150]
  const lianas = {}
  function lianaFor(kind, v) {
    const list = lianas[kind] ?? (lianas[kind] = [])
    let e = list[v]
    if (!e) {
      const info = kinds[kind][v].info
      const seed = (7001 + v * 131 + kind.length * 17) >>> 0
      const lods = LIANA_LODS.map((_, l) =>
        new Batch(lianaGeo(seed, info, l).geo.toMesh(`infterrain_woods_liana_${kind}${v}_l${l}`, scene, mats[`liana_${KINDS[kind].mat}`] ?? mats[KINDS[kind].mat])))
      e = list[v] = { lods }
      batches.push(...lods)
    }
    return e
  }
  function lianaRecord(out, kind, v, tree) {
    out.push({ kind: 'liana', lk: kind, v, x: tree.x, y: tree.y, z: tree.z, m: tree.m, near: null, e: lianaFor(kind, v) })
  }

  // the light coming down through the canopy
  const shaftBatch = lightShafts ? new Batch(shaftMesh(scene, shaftMaterial(scene))) : null

  // the host's glb trees - each one optional: a missing file costs that kind, nothing else
  const glbs = []
  for (let i = 0; i < Math.min(3, treePaths?.length ?? 0); i++) {
    try {
      const g = await loadGlb(scene, treePaths[i], i === GLB_LONE ? 1 : 0.5)
      const copy = g.master.clone(`infterrain_woods_glb${i}`)
      copy.makeGeometryUnique()
      copy.isVisible = true
      glbs[i] = { ...g, batch: new Batch(copy), lods: i === GLB_LONE ? [400] : [260] }
    } catch (err) {
      console.warn(`${LOG} forest: could not load ${treePaths[i]} - growing without it`, err)
    }
  }

  // the host's special trees - each one optional, like the glbs above
  const specials = []
  const specialList = Array.isArray(specialGlb) ? specialGlb : []
  for (let i = 0; i < specialList.length; i++) {
    const entry = specialList[i]
    if (!entry?.path) continue
    try {
      const g = await loadSpecialGlb(scene, entry, i)
      const copy = g.master.clone(`infterrain_woods_special${i}`)
      copy.makeGeometryUnique()
      copy.isVisible = true
      const sc = entry.scale ?? [0.85, 1.15]
      specials[i] = {
        ...g,
        batch: new Batch(copy),
        lods: [entry.drawDistance ?? 350],
        count: Math.max(0, Math.round((entry.countPerChunk ?? 10) * densityScale)),
        scale: Array.isArray(sc) ? sc : [sc, sc],
        spacing: entry.spacing ?? 4,
        trunkR: entry.trunkRadius ?? g.trunk.r,
      }
    } catch (err) {
      console.warn(`${LOG} forest: could not load special tree ${entry.path} - growing without it`, err)
    }
  }

  // ── physics ──
  const engine = scene.getPhysicsEngine?.()
  const bodiesOn = physics && !!engine && (engine.getPluginVersion?.() ?? 2) === 2
  const shapes = new Map()
  function cylinderShape(radius, height) {
    const r = Math.max(0.12, Math.round(radius * 20) / 20)
    const key = `c${r}_${height}`
    let s = shapes.get(key)
    if (!s) {
      s = new PhysicsShapeCylinder(new Vector3(0, -height / 2, 0), new Vector3(0, height / 2, 0), r, scene)
      s.material = { friction: 0.3, restitution: 0 }
      if (cameraPassMask) s.filterMembershipMask = cameraPassMask
      shapes.set(key, s)
    }
    return s
  }
  function boxShape(key, w, h, d) {
    let s = shapes.get(key)
    if (!s) {
      s = new PhysicsShapeBox(Vector3.Zero(), Quaternion.Identity(), new Vector3(w, h, d), scene)
      s.material = { friction: 0.5, restitution: 0 }
      if (cameraPassMask) s.filterMembershipMask = cameraPassMask
      shapes.set(key, s)
    }
    return s
  }

  // ── laying a chunk out ──
  // A record per thing that grows: where, how turned and sized (its matrix,
  // made once), what draws it (kind, variant - or glb index), and for the
  // near set its name and body.
  function record(out, kind, v, x, y, z, yaw, s, tilt, extra = {}) {
    Quaternion.RotationYawPitchRollToRef(yaw, tilt?.[0] ?? 0, tilt?.[1] ?? 0, TMP_Q)
    TMP_S.set(s, s, s)
    TMP_T.set(x, y, z)
    Matrix.ComposeToRef(TMP_S, TMP_Q, TMP_T, TMP_M)
    const m = new Float32Array(16)
    TMP_M.copyToArray(m)
    out.push({ kind, v, x, y, z, yaw, s, tilt, m, near: null, ...extra })
  }

  function ground(x, z) {
    const g = drawnHeight(x, z, step)
    const gx = drawnHeight(x + 1.5, z, step), gz = drawnHeight(x, z + 1.5, step)
    return { g, slope: Math.hypot(gx - g, gz - g) / 1.5 }
  }

  // far from spawn the land is dying: dead snags creep into the woods (as
  // the old forest's dead trees did, from 4000 out)
  // - and in the Hollow Graves (realms.js) a third of what stands is dead
  const deadShare = (x, z) => Math.min(0.3, Math.max(0, (Math.hypot(x - SPAWN_X, z - SPAWN_Z) - 4000) / 9000)) + 0.012 + realmWeightsAt(x, z).grave * 0.32

  // the giants standing in or just beside the chunk being laid out - nothing
  // else grows inside one's trunk and roots
  let giants = []
  const underGiant = (x, z) => giants.some(a => (x - a.x) ** 2 + (z - a.z) ** 2 < GIANT_CLEAR * GIANT_CLEAR)

  function* layOut(ox, oz, out) {
    giants = ancientTreesIn(ox - GIANT_CLEAR, oz - GIANT_CLEAR, CHUNK + GIANT_CLEAR * 2)
    const c = TREE_CELL
    const i0 = Math.ceil(ox / c), i1 = Math.floor((ox + CHUNK - 1e-6) / c)
    const j0 = Math.ceil(oz / c), j1 = Math.floor((oz + CHUNK - 1e-6) / c)
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) tree(i, j, out)
      yield
    }
    if (undergrowth) {
      const b = BUSH_CELL
      const bi0 = Math.ceil(ox / b), bi1 = Math.floor((ox + CHUNK - 1e-6) / b)
      const bj0 = Math.ceil(oz / b), bj1 = Math.floor((oz + CHUNK - 1e-6) / b)
      for (let j = bj0; j <= bj1; j++) {
        for (let i = bi0; i <= bi1; i++) bush(i, j, out)
        if ((j & 3) === 0) yield
      }
    }
    for (const a of ancientTreesIn(ox, oz, CHUNK)) ancient(a, out)
    if (specials.length) {
      specialTrees(ox, oz, out)
      yield
    }
    if (shaftBatch) {
      const sc = SHAFT_CELL
      for (let j = Math.ceil(oz / sc); j <= Math.floor((oz + CHUNK - 1e-6) / sc); j++)
        for (let i = Math.ceil(ox / sc); i <= Math.floor((ox + CHUNK - 1e-6) / sc); i++) shaft(i, j, out)
    }
  }

  // a shaft where the canopy is broken - partway into the woods, or at a
  // glade's edge - never out in the open or in the darkest heart of them
  function shaft(i, j, out) {
    const sc = SHAFT_CELL
    const x = (i + 0.15 + hash(i, j, 301) * 0.7) * sc
    const z = (j + 0.15 + hash(i, j, 302) * 0.7) * sc
    const d = forestDensity(x, z)
    if (d < 0.32 || d > 0.9) return
    if (hash(i, j, 303) > 0.2) return
    if (roadDistance(x, z) < ROAD_CLEAR) return
    shaftAt(out, x, z, 2.4 + hash(i, j, 304) * 2.8, 24 + hash(i, j, 305) * 12)
  }
  function shaftAt(out, x, z, width, length) {
    const g = drawnHeight(x, z, step)
    if (g < WATER_LEVEL + 1) return
    TMP_S.set(width, length, 1)
    TMP_T.set(x, g - 0.4, z)
    Matrix.ComposeToRef(TMP_S, ID_Q, TMP_T, TMP_M)
    const m = new Float32Array(16)
    TMP_M.copyToArray(m)
    out.push({ kind: 'shaft', x, y: g, z, m, near: null })
  }

  function tree(i, j, out) {
    const c = TREE_CELL
    const x = (i + 0.1 + hash(i, j, 101) * 0.8) * c
    const z = (j + 0.1 + hash(i, j, 102) * 0.8) * c
    const dens = forestDensity(x, z) * densityScale
    if (dens < 0.015) return lone(i, j, x, z, out)
    const roll = hash(i, j, 104)
    // the cheapest test first - most cells of thin woods end here
    if (roll > dens * DENSITY) return
    const { g, slope } = ground(x, z)
    if (g < WATER_LEVEL + 1.5) return
    const w = speciesAt(x, z, g)
    let kind = pickSpecies(w, hash(i, j, 103))
    if (roll > dens * DENSITY * KINDS[kind].keep) return
    if (slope > (kind === 'spruce' ? 0.6 : 0.45)) return
    const rd = roadDistance(x, z)
    if (rd < ROAD_CLEAR) return
    if (rd < ROAD_VERGE && hash(i, j, 105) > 0.3 + 0.7 * (rd - ROAD_CLEAR) / (ROAD_VERGE - ROAD_CLEAR)) return
    if (inRiverChannel(x, z, 4)) return
    if (inSiteFootprint(x, z, 6) || inCragFootprint(x, z, 4)) return
    if (giants.length && underGiant(x, z)) return
    // a realm's landmark keeps its own ground (realms.js)
    if (inRealmFootprint(x, z, 3)) return

    const yaw = hash(i, j, 106) * Math.PI * 2
    const tilt = [(hash(i, j, 107) - 0.5) * 0.06, (hash(i, j, 108) - 0.5) * 0.06]
    // a dead snag now and then (more the further out), from the host's glbs
    const deadRoll = hash(i, j, 109)
    if ((glbs[1] || glbs[2]) && (deadRoll < deadShare(x, z) || (getMountainFactor(x, z) > 0.4 && deadRoll < 0.25))) {
      const gi = glbs[1] && (!glbs[2] || hash(i, j, 110) < 0.5) ? 1 : 2
      const G = glbs[gi]
      const s = 0.85 + hash(i, j, 111) * 0.5
      record(out, 'glb', gi, x, g + G.groundOffset * s - 0.3, z, yaw, s, null, { tree: true, trunkR: 0.35 * s })
      return
    }
    const spec = KINDS[kind]
    const v = Math.floor(hash(i, j, 112) * spec.variants) % spec.variants
    const info = kinds[kind][v].info
    // younger and smaller at the woods' edge, older in the heart
    const age = 0.82 + dens * 0.25
    const s = (spec.scale[0] + hash(i, j, 113) * (spec.scale[1] - spec.scale[0])) * age
    const sink = slope * info.trunkR * s * 1.4 + 0.08
    record(out, kind, v, x, g - sink, z, yaw, s, tilt, { tree: true, trunkR: info.trunkR * s * 1.1 })
    // in the Vinewood Tangle the broadleaf trees hang with lianas
    if (LIANA_KINDS.includes(kind)) {
      const vw = realmWeightsAt(x, z).vine
      if (vw > 0.05 && hash(i, j, 116) < vw * 0.85) lianaRecord(out, kind, v, out[out.length - 1])
    }

    if (!undergrowth) return
    // the forest floor round it
    const u = hash(i, j, 114)
    if (dens > 0.42 && u < 0.55 && rd > ROAD_CLEAR + 6) {
      const n = u < 0.25 ? 2 : 1
      for (let k = 0; k < n; k++) {
        const a = hash(i, j, 120 + k) * Math.PI * 2, d = 2.2 + hash(i, j, 122 + k) * 3
        const fx = x + Math.cos(a) * d, fz = z + Math.sin(a) * d
        const fg = drawnHeight(fx, fz, step)
        if (fg < WATER_LEVEL + 1) continue
        record(out, 'fern', Math.floor(hash(i, j, 124 + k) * 3) % 3, fx, fg - 0.05, fz, hash(i, j, 126 + k) * 6.283, 0.8 + hash(i, j, 128 + k) * 0.6, null)
      }
    } else if (dens > 0.5 && u > 0.955 && rd > ROAD_CLEAR + 8 && !inRiverChannel(x, z, 12)) {
      // a fallen log or a stump beside it
      const a = hash(i, j, 130) * Math.PI * 2
      const lx = x + Math.cos(a) * 4.2, lz = z + Math.sin(a) * 4.2
      const lg = ground(lx, lz)
      if (lg.slope > 0.3 || inSiteFootprint(lx, lz, 5) || inCragFootprint(lx, lz, 3)) return
      if (u > 0.975) {
        const lv = Math.floor(hash(i, j, 131) * 3) % 3
        const L = kinds.log[lv].info
        record(out, 'log', lv, lx, lg.g - 0.12 - lg.slope * L.length * 0.3, lz, hash(i, j, 132) * Math.PI * 2, 1, null,
          { body: { box: true, key: `log${lv}`, w: L.length * 0.92, h: L.trunkR * 1.7, d: L.trunkR * 1.7, y: L.trunkR * 0.82 } })
      } else {
        const sv = Math.floor(hash(i, j, 133) * 2) % 2
        const S = kinds.stump[sv].info
        record(out, 'stump', sv, lx, lg.g - 0.1, lz, hash(i, j, 134) * Math.PI * 2, 1, null,
          { body: { cyl: true, r: S.trunkR * 1.1, h: 2, top: S.height } })
      }
    }
  }

  // a lone tree out in the open - the host's own healthy tree, or an oak
  function lone(i, j, x, z, out) {
    if (hash(i, j, 140) > 0.0045 * densityScale) return
    const dHub = Math.hypot(x - SPAWN_X, z - SPAWN_Z)
    if (dHub < 380) return
    if (keepClearFactor(x, z) < 0.6) return
    if (clearingAt(x, z) > 0.2) return
    if (foliageSuppression(x, z, 'tree') > 0.4) return
    if (roadDistance(x, z) < ROAD_CLEAR + 4) return
    if (inRiverChannel(x, z, 6) || inSiteFootprint(x, z, 8) || inCragFootprint(x, z, 6)) return
    const { g, slope } = ground(x, z)
    if (g < WATER_LEVEL + 2 || slope > 0.35) return
    const yaw = hash(i, j, 141) * Math.PI * 2
    const G = glbs[GLB_LONE]
    if (G && hash(i, j, 142) < 0.6) {
      const s = 0.9 + hash(i, j, 143) * 0.45
      record(out, 'glb', GLB_LONE, x, g + G.groundOffset * s - 0.4, z, yaw, s, null, { tree: true, trunkR: 0.5 * s })
    } else {
      const v = Math.floor(hash(i, j, 144) * 4) % 4
      const info = kinds.oak[v].info
      const s = 1.1 + hash(i, j, 145) * 0.3
      record(out, 'oak', v, x, g - slope * info.trunkR * s * 1.4 - 0.08, z, yaw, s, null, { tree: true, trunkR: info.trunkR * s * 1.1 })
    }
  }

  function bush(i, j, out) {
    const b = BUSH_CELL
    const x = (i + 0.15 + hash(i, j, 201) * 0.7) * b
    const z = (j + 0.15 + hash(i, j, 202) * 0.7) * b
    const d = forestDensity(x, z) * densityScale
    if (d < 0.06) return
    // thickest along the woods' edge, a scatter under the canopy
    const p = 4 * d * (1 - d) * 0.32 + d * 0.05
    if (hash(i, j, 203) > p) return
    const { g, slope } = ground(x, z)
    if (g < WATER_LEVEL + 1 || slope > 0.55) return
    if (roadDistance(x, z) < ROAD_CLEAR - 1) return
    if (inRiverChannel(x, z, 3) || inSiteFootprint(x, z, 4) || inCragFootprint(x, z, 2)) return
    const v = Math.floor(hash(i, j, 204) * KINDS.bush.variants) % KINDS.bush.variants
    record(out, 'bush', v, x, g - 0.15, z, hash(i, j, 205) * Math.PI * 2, 0.75 + hash(i, j, 206) * 0.6, null)
  }

  // The host's special trees: countPerChunk of each at seeded spots in the
  // chunk (the same chunk always gets the same trees), wherever a tree can
  // stand - out of the water, off steep ground, the roads, the river, the
  // special places, the giants, the host's kept-clear spots and the spawn
  // hub - and `spacing` clear of every tree already there. A spot that
  // fails is tried again elsewhere, up to 6 tries a tree, so a chunk that is
  // mostly lake or road gets fewer.
  const SPECIAL_HUB_CLEAR = 330
  function specialTrees(ox, oz, out) {
    const ci = Math.round(ox / CHUNK), cj = Math.round(oz / CHUNK)
    const others = []
    for (const rec of out) if (rec.tree) others.push(rec)
    for (let si = 0; si < specials.length; si++) {
      const S = specials[si]
      if (!S || !S.count) continue
      const tries = Math.min(S.count * 6, 600)
      const sp2 = S.spacing * S.spacing
      let placed = 0
      for (let k = 0; k < tries && placed < S.count; k++) {
        const hi = ci * 1021 + k, seed = 700 + si * 37
        const x = ox + hash(hi, cj, seed) * CHUNK
        const z = oz + hash(hi, cj, seed + 1) * CHUNK
        if (Math.hypot(x - SPAWN_X, z - SPAWN_Z) < SPECIAL_HUB_CLEAR) continue
        // a host's own tree is of this world - it thins out in the alien one (realms.js)
        if (hash(hi, cj, seed + 5) < realmWeightsAt(x, z).alien * 0.85) continue
        if (inRealmFootprint(x, z, 3)) continue
        if (keepClearFactor(x, z) < 0.6) continue
        if (foliageSuppression(x, z, 'tree') > 0.4) continue
        if (roadDistance(x, z) < ROAD_CLEAR + 2) continue
        if (inRiverChannel(x, z, 5) || inSiteFootprint(x, z, 8) || inCragFootprint(x, z, 6)) continue
        if (giants.length && underGiant(x, z)) continue
        if (others.some(r => (r.x - x) ** 2 + (r.z - z) ** 2 < sp2)) continue
        const { g, slope } = ground(x, z)
        if (g < WATER_LEVEL + 1.5 || slope > 0.45) continue
        const yaw = hash(hi, cj, seed + 2) * Math.PI * 2
        const s = S.scale[0] + hash(hi, cj, seed + 3) * (S.scale[1] - S.scale[0])
        // the trunk body round the trunk's own middle, turned and sized with the tree
        const tx = S.trunk.cx * s, tz = S.trunk.cz * s
        const c = Math.cos(yaw), sn = Math.sin(yaw)
        record(out, 'special', si, x, g + S.groundOffset * s - 0.15 - slope * S.trunkR * s * 1.4, z, yaw, s, null, {
          tree: true, trunkR: Math.max(0.15, S.trunkR * s),
          bodyDx: tx * c + tz * sn, bodyDz: -tx * sn + tz * c,
        })
        others.push(out[out.length - 1])
        placed++
      }
    }
  }

  // forestmap.js has already made sure a giant can stand where it is listed
  function ancient(a, out) {
    const { g, slope } = ground(a.x, a.z)
    const v = a.seed % KINDS.elder.variants
    const info = kinds.elder[v].info
    const s = 0.95 + (a.seed % 100) / 100 * 0.15
    record(out, 'elder', v, a.x, g - 1.0 - slope * info.trunkR * s, a.z, (a.seed % 628) / 100, s, null,
      { tree: true, trunkR: info.trunkR * s * 1.05, bodyH: 16 })
    if (realmWeightsAt(a.x, a.z).vine > 0.3) lianaRecord(out, 'elder', v, out[out.length - 1])
    // light falling past the giant's crown
    if (shaftBatch) for (let k = 0; k < 3; k++) {
      const ang = (a.seed % 360) / 57.3 + k * 2.1
      const r = info.crownR * s * (0.75 + k * 0.1)
      shaftAt(out, a.x + Math.cos(ang) * r, a.z + Math.sin(ang) * r, 4 + k, 34 + k * 4)
    }
  }

  // ── the near set ──
  let nearCount = 0, bodyCount = 0
  function makeNear(rec) {
    const near = { inst: null, body: null, node: null }
    if (rec.tree) {
      const source = rec.kind === 'glb' ? glbs[rec.v]?.master
        : rec.kind === 'special' ? specials[rec.v]?.master
        : kinds[rec.kind][rec.v].source
      if (source) {
        const inst = source.createInstance(`t${Math.round(rec.x)}_${Math.round(rec.z)}`)
        inst.position.set(rec.x, rec.y, rec.z)
        inst.rotationQuaternion = Quaternion.RotationYawPitchRoll(rec.yaw, rec.tilt?.[0] ?? 0, rec.tilt?.[1] ?? 0)
        inst.scaling.setAll(rec.s)
        inst.isPickable = false
        inst.freezeWorldMatrix()
        near.inst = inst
      }
    }
    if (bodiesOn) {
      let shape = null, y = rec.y, yaw = 0
      if (rec.tree) {
        const h = rec.bodyH ?? TRUNK_BODY_H
        shape = cylinderShape(rec.trunkR, h)
        y = rec.y + h / 2 - TRUNK_SINK
      } else if (rec.body?.cyl) {
        shape = cylinderShape(rec.body.r, rec.body.h)
        y = rec.y + rec.body.top - rec.body.h / 2
      } else if (rec.body?.box) {
        shape = boxShape(rec.body.key, rec.body.w, rec.body.h, rec.body.d)
        y = rec.y + rec.body.y
        yaw = rec.yaw
      }
      if (shape) {
        const node = new TransformNode('infterrain_woodbody', scene)
        node.position.set(rec.x + (rec.bodyDx ?? 0), y, rec.z + (rec.bodyDz ?? 0))
        if (yaw) node.rotationQuaternion = Quaternion.RotationAxis(UP, yaw)
        node.computeWorldMatrix(true)
        const body = new PhysicsBody(node, PhysicsMotionType.STATIC, false, scene)
        body.shape = shape
        near.body = body
        near.node = node
        bodyCount++
      }
    }
    rec.near = near
    nearCount++
  }
  function dropNear(rec) {
    const n = rec.near
    if (!n) return
    n.inst?.dispose()
    if (n.body) { n.body.dispose(); bodyCount-- }
    n.node?.dispose()
    rec.near = null
    nearCount--
  }
  // only things worth a body or a name come near: trees, logs, stumps
  const wantsNear = rec => rec.tree || rec.body

  // ── streaming ──
  const chunks = new Map()   // key -> { ox, oz, items, gen, done }
  const queue = []
  let batchesDirty = true
  function update(cx0, cz0) {
    for (const [key, ch] of chunks) {
      const [cx, cz] = key.split(',').map(Number)
      if (Math.abs(cx - cx0) > UNLOAD_R || Math.abs(cz - cz0) > UNLOAD_R) {
        for (const rec of ch.items) if (rec.near) dropNear(rec)
        ch.items.length = 0
        chunks.delete(key)
        batchesDirty = true
      }
    }
    queue.length = 0
    for (let dz = -VIEW_R; dz <= VIEW_R; dz++)
      for (let dx = -VIEW_R; dx <= VIEW_R; dx++) {
        const key = `${cx0 + dx},${cz0 + dz}`
        const ch = chunks.get(key)
        if (!ch || !ch.done) queue.push({ key, ox: (cx0 + dx) * CHUNK, oz: (cz0 + dz) * CHUNK, d: dx * dx + dz * dz })
      }
    queue.sort((a, b) => a.d - b.d)
  }

  // ── refilling the batches ──
  const allBatches = () => {
    const list = []
    for (const variants of Object.values(kinds)) for (const v of variants) list.push(...v.lods)
    for (const G of glbs) if (G) list.push(G.batch)
    for (const S of specials) if (S) list.push(S.batch)
    if (shaftBatch) list.push(shaftBatch)
    return list
  }
  const batches = allBatches()
  const drawn = { lod0: 0, lod1: 0, lod2: 0 }
  function refill(cx, cz) {
    for (const b of batches) b.count = 0
    drawn.lod0 = drawn.lod1 = drawn.lod2 = 0
    for (const ch of chunks.values()) {
      for (const rec of ch.items) {
        if (rec.near?.inst) continue
        const dx = rec.x - cx, dz = rec.z - cz
        const d2 = dx * dx + dz * dz
        if (rec.kind === 'shaft') {
          if (d2 < SHAFT_FAR * SHAFT_FAR) shaftBatch.push(rec.m)
          continue
        }
        if (rec.kind === 'glb' || rec.kind === 'special') {
          const G = rec.kind === 'glb' ? glbs[rec.v] : specials[rec.v]
          if (d2 < G.lods[0] * G.lods[0]) { G.batch.push(rec.m); drawn.lod0++ }
          continue
        }
        if (rec.kind === 'liana') {
          if (d2 < LIANA_LODS[0] * LIANA_LODS[0]) rec.e.lods[0].push(rec.m)
          else if (d2 < LIANA_LODS[1] * LIANA_LODS[1]) rec.e.lods[1].push(rec.m)
          continue
        }
        const spec = KINDS[rec.kind]
        const L = spec.lods
        const lods = kinds[rec.kind][rec.v].lods
        if (d2 < L[0] * L[0]) { lods[0].push(rec.m); drawn.lod0++ }
        else if (L.length > 1 && d2 < L[1] * L[1]) { lods[1].push(rec.m); drawn.lod1++ }
        else if (spec.far) { lods[2].push(rec.m); drawn.lod2++ }
      }
    }
    for (const b of batches) b.upload()
  }

  // ── the woods' air ──
  const air = ambience ? createForestAir(scene) : null

  // ── every frame ──
  const stats = {
    chunks: 0, items: 0, near: 0, bodies: 0, drawn,
    buildMsLast: 0, buildMsMax: 0, refillMs: 0, setupMs: 0, queue: 0,
  }
  let prevCX = null, prevCZ = null
  let lastRefill = { x: Infinity, z: Infinity, frame: -1000 }
  let lastNear = { x: Infinity, z: Infinity }
  let frame = 0
  let building = null   // { key, gen, ch }
  const BUILD_BUDGET = 3
  const NEAR_BUDGET = 2.5

  const focusOf = cam => {
    if (focus) return focus()
    if (cam.getClassName?.() === 'ArcRotateCamera' && cam.target) return cam.target
    return cam.position
  }

  // Never let the forest stop the host's frames: an exception out of an
  // onBeforeRender observer aborts scene.render(), and Babylon's render loop
  // then never queues another frame - the whole game freezes. A chunk whose
  // layout throws is closed as it stands, and the error said once a second
  let lastError = 0
  const obs = scene.onBeforeRenderObservable.add(() => {
    try {
      tick()
    } catch (err) {
      if (building) { building.ch.done = true; building = null }
      const now = performance.now()
      if (now - lastError > 1000) { lastError = now; console.error(`${LOG} forest:`, err) }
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
        let ch = chunks.get(next.key)
        if (ch?.done) continue
        if (!ch) { ch = { ox: next.ox, oz: next.oz, items: [], done: false }; chunks.set(next.key, ch) }
        ch.items.length = 0
        building = { key: next.key, ch, gen: layOut(next.ox, next.oz, ch.items), t: 0 }
      }
      const s0 = performance.now()
      const r = building.gen.next()
      building.t += performance.now() - s0
      if (r.done) {
        building.ch.done = true
        stats.buildMsLast = building.t
        stats.buildMsMax = Math.max(stats.buildMsMax, building.t)
        building = null
        batchesDirty = true
      }
    }

    // the real trees and bodies round the focus
    const f = focusOf(cam)
    if (frame % 4 === 0 && (batchesDirty || Math.hypot(f.x - lastNear.x, f.z - lastNear.z) > 2.5)) {
      lastNear = { x: f.x, z: f.z }
      const tn = performance.now()
      const addR2 = NEAR_R * NEAR_R, dropR2 = (NEAR_R + NEAR_SLACK) ** 2
      const want = []
      let changed = false
      for (const ch of chunks.values()) {
        if (!ch.done) continue
        if (ch.ox > f.x + NEAR_R + NEAR_SLACK || ch.ox + CHUNK < f.x - NEAR_R - NEAR_SLACK ||
            ch.oz > f.z + NEAR_R + NEAR_SLACK || ch.oz + CHUNK < f.z - NEAR_R - NEAR_SLACK) {
          for (const rec of ch.items) if (rec.near) { dropNear(rec); changed = true }
          continue
        }
        for (const rec of ch.items) {
          if (!wantsNear(rec)) continue
          const dx = rec.x - f.x, dz = rec.z - f.z
          const d2 = dx * dx + dz * dz
          if (rec.near) { if (d2 > dropR2) { dropNear(rec); changed = true } }
          else if (d2 < addR2) want.push([d2, rec])
        }
      }
      // nearest first, so a teleport puts the trees you are standing among
      // right first
      want.sort((a, b) => a[0] - b[0])
      for (const [, rec] of want) {
        if (performance.now() - tn > NEAR_BUDGET) { lastNear = { x: Infinity, z: Infinity }; break }
        makeNear(rec)
        changed = true
      }
      if (changed) batchesDirty = true
    }

    // refill the batches when anything changed, the camera has moved on, or
    // now and then anyway
    const moved = Math.hypot(cpos.x - lastRefill.x, cpos.z - lastRefill.z)
    if (batchesDirty || moved > 6 || frame - lastRefill.frame > 30) {
      const tr = performance.now()
      refill(cpos.x, cpos.z)
      stats.refillMs = performance.now() - tr
      lastRefill = { x: cpos.x, z: cpos.z, frame }
      batchesDirty = false
    }

    if (air && frame % 15 === 0) {
      air.update(cpos.x, cpos.z)
      // the nearest giant gets its spores
      let giant = null, best = GIANT_AIR_R * GIANT_AIR_R
      for (const ch of chunks.values()) for (const rec of ch.items) {
        if (rec.kind !== 'elder') continue
        const d2 = (rec.x - cpos.x) ** 2 + (rec.z - cpos.z) ** 2
        if (d2 < best) { best = d2; giant = rec }
      }
      air.giant(giant ? { x: giant.x, y: giant.y + kinds.elder[giant.v].info.height * giant.s * 0.62, z: giant.z, r: kinds.elder[giant.v].info.crownR * giant.s } : null)
    }
    if (air) air.follow(cpos)

    stats.chunks = chunks.size
    stats.near = nearCount
    stats.bodies = bodyCount
    stats.queue = queue.length + (building ? 1 : 0)
    if (frame % 30 === 0) {
      let n = 0
      for (const ch of chunks.values()) n += ch.items.length
      stats.items = n
    }
  }

  stats.setupMs = performance.now() - t0

  return {
    stats,
    chunks,
    /** Every thing growing within r of (x, z): { kind, x, y, z, s } - for a host's map or quests. */
    near(x, z, r) {
      const out = []
      for (const ch of chunks.values()) for (const rec of ch.items) {
        if (rec.kind === 'shaft' || rec.kind === 'liana') continue
        if (Math.hypot(rec.x - x, rec.z - z) < r) out.push({ kind: rec.kind === 'glb' ? `glb${rec.v}` : rec.kind === 'special' ? `special${rec.v}` : rec.kind, x: rec.x, y: rec.y, z: rec.z, s: rec.s })
      }
      return out
    },
    dispose() {
      scene.onBeforeRenderObservable.remove(obs)
      for (const ch of chunks.values()) for (const rec of ch.items) if (rec.near) dropNear(rec)
      chunks.clear()
      for (const b of batches) b.mesh.dispose()
      for (const variants of Object.values(kinds)) for (const v of variants) v.source?.dispose()
      for (const G of glbs) G?.master.dispose()
      // masters first, then their materials (a material disposed while
      // still worn strips the mesh wearing it)
      for (const S of specials) {
        if (!S) continue
        const multi = S.master.material
        S.master.dispose()
        for (const m of S.made) m.dispose(true, true)
        multi?.dispose()
      }
      for (const s of shapes.values()) s.dispose()
      shapes.clear()
      photos.forests.delete(mats)
      for (const m of Object.values(mats)) disposeFoliagePhoto(m)
      for (const m of Object.values(mats)) m.dispose()
      shaftBatch?.mesh.material?.dispose()
      air?.dispose()
    },
  }
}

// ── the woods' air ──────────────────────────────────────────────────────────
// Leaves coming down through the canopy round the camera - green, or gold in
// a turned grove - and motes of pollen drifting in the light, both as thick
// as the woods are where you stand and only in daylight. Out in the open
// there are none.
function leafTexture(scene) {
  const t = new DynamicTexture('infterrain_leaf', { width: 32, height: 32 }, scene, false)
  const c = t.getContext()
  c.clearRect(0, 0, 32, 32)
  c.fillStyle = 'rgba(255,255,255,1)'
  c.beginPath()
  c.moveTo(16, 2)
  c.bezierCurveTo(28, 10, 26, 24, 16, 30)
  c.bezierCurveTo(6, 24, 4, 10, 16, 2)
  c.fill()
  c.strokeStyle = 'rgba(150,150,150,0.8)'
  c.lineWidth = 1.2
  c.beginPath(); c.moveTo(16, 4); c.lineTo(16, 28); c.stroke()
  t.update()
  t.hasAlpha = true
  return t
}
function moteTexture(scene) {
  const t = new DynamicTexture('infterrain_mote', { width: 32, height: 32 }, scene, false)
  const c = t.getContext()
  const g = c.createRadialGradient(16, 16, 0, 16, 16, 16)
  g.addColorStop(0, 'rgba(255,255,255,1)')
  g.addColorStop(0.25, 'rgba(255,255,255,0.45)')
  g.addColorStop(1, 'rgba(255,255,255,0)')
  c.fillStyle = g
  c.fillRect(0, 0, 32, 32)
  t.update()
  t.hasAlpha = true
  return t
}

export function createForestAir(scene) {
  const leafTex = leafTexture(scene)
  const moteTex = moteTexture(scene)
  const emitter = new Vector3()
  const leaves = new ParticleSystem('infterrain_woods_leaves', 220, scene)
  leaves.particleTexture = leafTex
  leaves.emitter = emitter
  leaves.minEmitBox = new Vector3(-26, 5, -26)
  leaves.maxEmitBox = new Vector3(26, 13, 26)
  leaves.minSize = 0.14; leaves.maxSize = 0.26
  leaves.minLifeTime = 6; leaves.maxLifeTime = 10
  leaves.direction1 = new Vector3(-0.4, -0.6, -0.2)
  leaves.direction2 = new Vector3(0.6, -0.9, 0.9)
  leaves.minEmitPower = 0.3; leaves.maxEmitPower = 0.7
  leaves.gravity = new Vector3(0.12, -0.18, 0.3)
  leaves.minAngularSpeed = -2.6; leaves.maxAngularSpeed = 2.6
  leaves.blendMode = ParticleSystem.BLENDMODE_STANDARD
  leaves.updateSpeed = 0.016
  leaves.emitRate = 0

  const motes = new ParticleSystem('infterrain_woods_motes', 160, scene)
  motes.particleTexture = moteTex
  motes.emitter = emitter
  motes.minEmitBox = new Vector3(-20, 0.5, -20)
  motes.maxEmitBox = new Vector3(20, 6, 20)
  motes.minSize = 0.04; motes.maxSize = 0.1
  motes.minLifeTime = 4; motes.maxLifeTime = 8
  motes.direction1 = new Vector3(-0.1, -0.03, -0.1)
  motes.direction2 = new Vector3(0.1, 0.08, 0.1)
  motes.minEmitPower = 0.05; motes.maxEmitPower = 0.2
  motes.gravity = new Vector3(0, 0.01, 0)
  motes.color1 = new Color4(1.0, 0.95, 0.7, 0.8)
  motes.color2 = new Color4(0.9, 1.0, 0.75, 0.6)
  motes.colorDead = new Color4(1, 1, 0.8, 0)
  motes.blendMode = ParticleSystem.BLENDMODE_ADD
  motes.updateSpeed = 0.016
  motes.emitRate = 0

  // round the nearest ancient tree: golden spores rising slowly off its crown -
  // brighter and thicker at night
  const sporeAt = new Vector3()
  const spores = new ParticleSystem('infterrain_woods_spores', 140, scene)
  spores.particleTexture = moteTex
  spores.emitter = sporeAt
  spores.minSize = 0.08; spores.maxSize = 0.2
  spores.minLifeTime = 5; spores.maxLifeTime = 9
  spores.direction1 = new Vector3(-0.15, 0.05, -0.15)
  spores.direction2 = new Vector3(0.15, 0.3, 0.15)
  spores.minEmitPower = 0.1; spores.maxEmitPower = 0.35
  spores.gravity = new Vector3(0, 0.03, 0)
  spores.color1 = new Color4(1.0, 0.86, 0.42, 0.9)
  spores.color2 = new Color4(0.85, 1.0, 0.55, 0.7)
  spores.colorDead = new Color4(1, 0.8, 0.4, 0)
  spores.blendMode = ParticleSystem.BLENDMODE_ADD
  spores.updateSpeed = 0.016
  spores.emitRate = 0

  const systems = [leaves, motes, spores]
  const running = new Set()
  const setRate = (ps, rate) => {
    ps.emitRate = rate
    if (rate > 0.3 && !running.has(ps)) { ps.start(); running.add(ps) }
    else if (rate <= 0.3 && running.has(ps) && ps.getActiveCount() === 0) { ps.stop(); running.delete(ps) }
  }
  // daylight from the host's own sun: the brightest DirectionalLight's strength
  const daylight = () => {
    let best = 0
    for (const l of scene.lights) {
      if (!l.isEnabled() || l.getClassName?.() !== 'DirectionalLight') continue
      const d = l.diffuse
      best = Math.max(best, l.intensity * (d.r * 0.3 + d.g * 0.55 + d.b * 0.15))
    }
    return Math.min(1, best / 0.35)
  }
  let lastDay = 1
  return {
    follow(p) { emitter.set(p.x, p.y - 1.5, p.z) },
    update(x, z) {
      const d = forestDensity(x, z)
      const woods = Math.max(0, (d - 0.25) / 0.6)
      const day = daylight()
      const turned = autumnAt(x, z)
      // green and olive, or gold and rust in a turned grove
      leaves.color1 = turned > 0.3 ? new Color4(0.85, 0.52, 0.1, 1) : new Color4(0.42, 0.56, 0.16, 1)
      leaves.color2 = turned > 0.3 ? new Color4(0.7, 0.24, 0.06, 1) : new Color4(0.28, 0.38, 0.1, 1)
      leaves.colorDead = turned > 0.3 ? new Color4(0.5, 0.25, 0.06, 0) : new Color4(0.24, 0.3, 0.1, 0)
      setRate(leaves, Math.min(1, woods) * (6 + turned * 14) * Math.max(0.25, day))
      setRate(motes, Math.min(1, woods) * 16 * day)
      lastDay = day
    },
    giant(g) {
      if (!g) { setRate(spores, 0); return }
      sporeAt.set(g.x, g.y, g.z)
      spores.minEmitBox = new Vector3(-g.r * 0.75, -g.r * 0.45, -g.r * 0.75)
      spores.maxEmitBox = new Vector3(g.r * 0.75, g.r * 0.25, g.r * 0.75)
      setRate(spores, 9 + (1 - lastDay) * 14)
    },
    dispose() {
      for (const ps of systems) ps.dispose(false)
      leafTex.dispose()
      moteTex.dispose()
    },
  }
}
