import { Mesh, VertexData, ShaderMaterial, RawTexture, Texture, BoundingInfo, Vector2, Vector3, Vector4 } from '@babylonjs/core'
import { forestDensity, forestCover } from './forestmap'
import { hash, fbm, smoothstep } from './noise'
import { roadDistance, WATER_LEVEL, inRiverChannel } from './world'
import { drawnHeight } from './ground'
import { foliageSuppression } from './biomes'
import { inSiteFootprint } from './sites'
import { REALM_GLSL, realmWeightsAt, inRealmFootprint } from './realms'
import { FOG_UNIFORMS_GLSL, FOG_FACTOR_GLSL, FOG_UNIFORM_NAMES } from './fog'
import { trackMaterial } from './materials'
import { inCragFootprint } from './cragplace'

// ── The forest's grass ──────────────────────────────────────────────────────
//
// A thick floor of grass through the woods and out along their edges, and here
// and there a stand of TALL grass - up to about a person's height (1.25 - 1.7 m)
// - to wade through. grass.js scatters a few tufts a chunk over the whole
// world, one engine object each; this is thousands of tufts round the camera,
// so it is drawn the way the forest draws its trees (forest.js): ONE mesh, all
// of it thin instances, refilled as the camera moves.
//
//   WHERE: forestmap.js's forestDensity - the grass starts at a wood's edge and
//   is full a little way in. A slow noise mottles it into thicker and thinner
//   stretches, and another picks out the tall stands (TALL_*). Kept off the
//   roads, the river, the water, steep ground, the special places, the realms'
//   landmarks and the strange lands' own growth - as grass.js is.
//
//   WHAT: the host's grass photos (tufts shot on black - the same pictures
//   grass.js uses) cut out and packed, several tufts to a clump, into a 2x2
//   atlas on a canvas. A clump is three cards crossed at 60 degrees, standing on
//   its foot. Lit by the scene's sun like the ground under it (terrain.js),
//   with the same sun-dapple in the woods' shade, and fogged with it.
//
//   COST: cells of CELL metres laid out a few blocks at a time (a frame
//   budget), kept while the camera is near and dropped behind it. Every tuft
//   has its own reach (its rank): from `near` out the grass thins, one tuft
//   after another sinking into the ground, until `far` - so the far grass
//   costs few pixels. A cell keeps its tufts sorted by reach, so the mesh's
//   refill (every REFILL_MOVE metres the camera goes) copies a near cell whole
//   and a far one only the start of its list - no per-tuft work. Within reach
//   of the camera itself it dithers away, so tall grass never fills the screen.
//   Measured in the lab on the Intel UHD at 1600x900: +2.0 ms GPU a frame in a
//   tall stand, +1.5 in ordinary woods; layout under 3 ms a frame, refill 0.3.
//   The mesh is named master_grass_forest, so a host shedding grass by name
//   (the vessel's frameGuard) sheds this too.
//
//   THE PLAYER: whoever the camera follows (an orbit camera's target, or
//   options.focus) parts the grass round them as they walk through it.

const CELL = 16
// the candidate lattice inside a cell - one tuft at most per SPACING metres
const SPACING = 0.66
const SEED = 6151
// the tall stands: where a slow noise crosses TALL_FROM..TALL_TO
const TALL_FREQ = 0.0095
const TALL_FROM = 0.575
const TALL_TO = 0.64
const LOG = '[infterrain]'

// a host can thin it (a low graphics setting) - read when cells are laid out,
// so setting it lays the grass out again
let densityScale = 1
let rangeScale = 1
const live = new Set()

/**
 * How thick the forest's grass grows: density 0..1+ (1 = as designed, 0 = none),
 * range - a multiplier on how far out it is drawn (1). Holds for every forest
 * grass made later too. A new density lays the grass out again; the same numbers
 * again change nothing.
 */
export function setForestGrass({ density, range } = {}) {
  const d = density != null ? Math.max(0, density) : densityScale
  const r = range != null ? Math.max(0.3, range) : rangeScale
  if (d === densityScale && r === rangeScale) return
  const relay = d !== densityScale
  densityScale = d
  rangeScale = r
  // a new range only changes what is loaded and drawn - the cells already laid out stay
  for (const fg of live) relay ? fg.relayout() : fg.reach()
}
export function getForestGrass() { return { density: densityScale, range: rangeScale } }

// ── the atlas: clumps of tufts cut from the host's photos ──────────────────
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`could not load ${url}`))
    img.src = url
  })
}

// the box round the tuft in a photo on black - its margins are wasted texels
function contentBox(img) {
  const S = 160
  const c = document.createElement('canvas')
  c.width = S; c.height = S
  const ctx = c.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(img, 0, 0, S, S)
  const d = ctx.getImageData(0, 0, S, S).data
  let x0 = S, y0 = S, x1 = -1, y1 = -1
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const i = (y * S + x) * 4
    if (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114 > 30) {
      if (x < x0) x0 = x; if (x > x1) x1 = x
      if (y < y0) y0 = y; if (y > y1) y1 = y
    }
  }
  if (x1 < 0) return { x: 0, y: 0, w: img.width, h: img.height }
  const kx = img.width / S, ky = img.height / S
  return { x: x0 * kx, y: y0 * ky, w: (x1 - x0 + 1) * kx, h: Math.min(img.height - y0 * ky, (y1 - y0 + 2) * ky) }
}

// The four clumps: how many tufts, and how tall the smallest may be (a share of
// the clump). Cell 3 is the sparse one - a few tall blades, for the tall stands'
// edges as much as anywhere.
const CLUMPS = [
  { n: 4, minH: 0.62 },
  { n: 5, minH: 0.5 },
  { n: 3, minH: 0.75 },
  { n: 6, minH: 0.45 },
]

function buildAtlas(scene, imgs, size) {
  const half = size / 2
  const c = document.createElement('canvas')
  c.width = size; c.height = size
  const ctx = c.getContext('2d', { willReadFrequently: true })
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, size, size)
  const boxes = imgs.map(contentBox)
  const pad = Math.round(size * 0.012)
  CLUMPS.forEach((clump, k) => {
    const cx0 = (k % 2) * half, cy0 = Math.floor(k / 2) * half
    ctx.save()
    ctx.beginPath()
    ctx.rect(cx0 + pad, cy0 + pad, half - pad * 2, half - pad * 2)
    ctx.clip()
    // overlapping tufts keep the brighter blade - black is empty either way
    ctx.globalCompositeOperation = 'lighten'
    const inner = half - pad * 2
    for (let t = 0; t < clump.n; t++) {
      const r = s => hash(k * 31 + t, s, 4127)
      const ii = (k + t) % imgs.length
      const img = imgs[ii], b = boxes[ii]
      // the first tuft is the clump's full height, the rest shorter
      let h = inner * (t === 0 ? 0.97 : clump.minH + r(1) * (0.95 - clump.minH))
      let w = h * b.w / b.h
      if (w > inner * 0.9) { h *= inner * 0.9 / w; w = inner * 0.9 }
      const x = cx0 + pad + w / 2 + r(2) * (inner - w)
      ctx.save()
      ctx.translate(x, cy0 + half - pad)
      if (r(3) < 0.5) ctx.scale(-1, 1)
      ctx.drawImage(img, b.x, b.y, b.w, b.h, -w / 2, -h, w, h)
      ctx.restore()
    }
    ctx.restore()
  })

  // the cut-out lives in alpha (how bright the photo is - black is nothing),
  // and the colour under it is pulled toward the grass's own mean colour where
  // it is see-through, so the mip levels average into grass, not into black
  const src = ctx.getImageData(0, 0, size, size).data
  let mr = 0, mg = 0, mb = 0, mn = 0
  for (let i = 0; i < src.length; i += 4) {
    const l = (src[i] * 0.299 + src[i + 1] * 0.587 + src[i + 2] * 0.114) / 255
    if (l > 0.3) { mr += src[i]; mg += src[i + 1]; mb += src[i + 2]; mn++ }
  }
  if (mn) { mr /= mn; mg /= mn; mb /= mn } else { mr = 90; mg = 120; mb = 50 }
  const out = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y++) {
    // written bottom row first: v = 0 is the foot of a clump
    const sy = size - 1 - y
    for (let x = 0; x < size; x++) {
      const i = (sy * size + x) * 4, o = (y * size + x) * 4
      const l = (src[i] * 0.299 + src[i + 1] * 0.587 + src[i + 2] * 0.114) / 255
      const a = smoothstep(0.09, 0.24, l)
      out[o] = Math.round(mr + (src[i] - mr) * a)
      out[o + 1] = Math.round(mg + (src[i + 1] - mg) * a)
      out[o + 2] = Math.round(mb + (src[i + 2] - mb) * a)
      out[o + 3] = Math.round(a * 255)
    }
  }
  const tex = RawTexture.CreateRGBATexture(out, size, size, scene, true, false, Texture.TRILINEAR_SAMPLINGMODE)
  tex.wrapU = tex.wrapV = Texture.CLAMP_ADDRESSMODE
  tex.anisotropicFilteringLevel = 4
  tex.name = 'infterrain_forestGrassAtlas'
  return tex
}

// ── the clump: three cards crossed at 60 degrees, foot at y = 0 ──
function clumpGeometry() {
  const positions = [], uvs = [], indices = []
  for (let k = 0; k < 3; k++) {
    const a = k * Math.PI / 3
    const cx = Math.cos(a) * 0.5, cz = Math.sin(a) * 0.5
    const base = positions.length / 3
    positions.push(-cx, 0, -cz, cx, 0, cz, cx, 1, cz, -cx, 1, -cz)
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1)
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3)
  }
  const vd = new VertexData()
  vd.positions = positions
  vd.uvs = uvs
  vd.indices = indices
  return vd
}

// Per-tuft data rides in the instance matrix's spare column (an affine matrix's
// m3, m7, m11 are always 0): world0.w the canopy over it, world1.w its clump
// (0..3) + 4 if it is tall grass, world2.w its rank - how far out it still stands.
// The shader puts the zeros back before it uses the matrix.
const VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec2 uv;
  attribute vec4 world0;
  attribute vec4 world1;
  attribute vec4 world2;
  attribute vec4 world3;
  uniform mat4 viewProjection;
  uniform vec3 uCamPos;
  uniform float uTime;
  uniform vec2 uReach;
  uniform vec4 uPush;
  varying vec2 vUV;
  varying vec3 vWorld;
  varying float vH;
  varying float vShade;
  varying vec3 vTint;
  varying float vFog;
  varying float vRealm;
${REALM_GLSL}
  float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), u.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  void main() {
    mat4 W = mat4(vec4(world0.xyz, 0.0), vec4(world1.xyz, 0.0), vec4(world2.xyz, 0.0), world3);
    vec3 root = world3.xyz;
    float dist = length(root.xz - uCamPos.xz);
    // its own reach: past it the tuft has sunk into the ground
    float reach = mix(uReach.x, uReach.y, world2.w);
    float grow = 1.0 - smoothstep(reach - 7.0, reach, dist);
    if (grow <= 0.001) {
      gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
      return;
    }
    float clump = mod(world1.w, 4.0);
    float h = position.y;
    vUV = (uv * 0.96 + 0.02 + vec2(mod(clump, 2.0), 1.0 - floor(clump / 2.0))) * 0.5;
    vH = h;
    vec4 wp = W * vec4(position.x, position.y * grow, position.z, 1.0);
    float plantH = length(W[1].xyz) * grow;

    // the breeze - grass.js's, a little livelier for the tall stands
    vec3 p3 = fract(root.xzx * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    float r = fract((p3.x + p3.y) * p3.z);
    float windFade = 1.0 - smoothstep(40.0, 60.0, dist);
    vec2 windDir = vec2(0.34, 0.94);
    vec2 tip = vec2(0.0);
    if (windFade > 0.0) {
      float gust = sin(uTime * 0.45 - mod(dot(root.xz, windDir) * 0.5, 6.2832)) * 0.5 + 0.5;
      float sway = sin(uTime * (0.9 + r * 0.4) + r * 6.2832) * 0.65 + sin(uTime * (1.6 + r * 0.5) + r * 17.0) * 0.35;
      float flutter = sin(uTime * (1.3 + r * 0.7) + r * 29.0 + h * 3.0);
      vec2 bend = windDir * (gust * 0.7 + sway * (0.45 + 0.55 * gust)) + vec2(-windDir.y, windDir.x) * flutter * 0.3;
      float amount = world1.w >= 4.0 ? 0.11 : 0.08;
      tip = bend * amount * plantH * windFade;
    }
    // the player parts it: tips pushed out of the way within uPush.w metres
    vec2 away = root.xz - uPush.xz;
    float ad = length(away);
    if (ad < uPush.w && abs(root.y - uPush.y) < 3.0) {
      float k = 1.0 - ad / uPush.w;
      tip += (away / max(ad, 0.05)) * k * k * plantH * 0.42;
    }
    tip *= h * h;
    wp.xz += tip;
    wp.y -= dot(tip, tip) / max(2.0 * max(h, 0.05) * plantH, 0.05);

    vWorld = wp.xyz;
    vRealm = realmCoord(root.xz);
    // the woods' shade, dappled where the sun gets through - terrain.js's
    float dapple = smoothstep(0.35, 0.75, vnoise(root.xz * 0.19 + 13.0));
    vShade = world0.w * (0.3 - dapple * 0.22);
    // each clump a little its own colour - some greener, some dried at the tips
    float tv = h21(root.xz * 0.37 + 4.1);
    vTint = mix(vec3(0.9, 1.04, 0.86), vec3(1.08, 1.0, 0.8), tv) * (0.9 + 0.2 * h21(root.xz * 1.7));
    float fogDist = length(wp.xyz - uCamPos);
    vFog = fogDist;
    gl_Position = viewProjection * wp;
  }
`

const FRAG = /* glsl */`
  precision highp float;
  uniform sampler2D uAtlas;
  uniform vec3 sunDir;
  uniform vec3 sunColor;
  uniform vec3 ambientColor;
  uniform float uBright;
  varying vec2 vUV;
  varying vec3 vWorld;
  varying float vH;
  varying float vShade;
  varying vec3 vTint;
  varying float vFog;
  varying float vRealm;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
${REALM_GLSL}
  void main() {
    // within reach of the camera it dithers away - never a wall of blades in your face
    float camD = length(vWorld - uCamPos);
    if (camD < 1.7) {
      float n = fract(dot(gl_FragCoord.xy, vec2(0.7548777, 0.5698403)));
      if (n > smoothstep(0.7, 1.7, camD)) discard;
    }
    vec4 t = texture2D(uAtlas, vUV, -0.6);
    // the blades thin with mip distance - the cut drops so far clumps keep their body
    float cut = mix(0.5, 0.26, smoothstep(5.0, 40.0, vFog));
    if (t.a < cut) discard;
    vec3 alb = t.rgb * vTint * uBright;
    float luma = dot(alb, vec3(0.299, 0.587, 0.114));
    // each realm's grass, as grass.js tints it
    vec4 rw = realmWeights(vRealm);
    float rA = realmRamp(vRealm, 5.0);
    alb = mix(alb, alb * vec3(0.66, 0.92, 0.6), rw.x * 0.8);
    alb = mix(alb, vec3(luma) * vec3(1.12, 1.0, 0.7), rw.z * 0.45);
    alb = mix(alb, vec3(luma) * vec3(1.05, 0.95, 0.78) * 0.85, rw.w * 0.85);
    if (rA > 0.0) {
      float hueF = fract(sin(dot(floor(vWorld.xz * 0.02), vec2(12.9898, 78.233))) * 43758.5453);
      vec3 pal = mix(vec3(0.62, 0.34, 1.0), vec3(0.2, 0.85, 0.8), step(0.5, hueF));
      alb = mix(alb, pal * (0.25 + luma * 1.6), rA);
    }
    // lit as the ground under it is (terrain.js), darker down in the clump
    vec3 L = normalize(sunDir);
    float hemi = L.y * 0.32 + 0.68;
    float foot = mix(0.5, 1.0, smoothstep(0.0, 0.6, vH));
    vec3 col = alb * (sunColor * hemi * (1.0 - vShade) * foot + ambientColor * foot);
    // the sun through the blades, seen against it
    vec3 V = normalize(uCamPos - vWorld);
    float back = pow(clamp(dot(-V, L), 0.0, 1.0), 3.0);
    col += alb * sunColor * back * 0.45 * vH * (1.0 - vShade * 2.0);
    gl_FragColor = vec4(mix(col, uFogColor, fogFactor(vWorld)), 1.0);
  }
`

// far away and tiny, like forest.js's batches: never culled (the grass picks
// what is near itself) and no world-sized box for a host walking scene.meshes
const farBox = () => new BoundingInfo(new Vector3(999999.5, -100000.5, 999999.5), new Vector3(1000000.5, -99999.5, 1000000.5))

/**
 * Grow grass through the forests. createOpenWorldGrass calls it when given
 * options.forestGrass; a custom setup calls it after createOpenWorld.
 *
 * options
 *   textures   the grass photos (tufts on black) - at least one; all are mixed
 *   verts      the terrain's verts (17)
 *   density    tufts a square metre where the woods' grass is thickest (1.8)
 *   tall       0..1 how much of it grows into tall stands (1 = as designed, 0 none)
 *   height     [min, max] metres of the ordinary grass ([0.5, 0.95])
 *   tallHeight [min, max] metres of the tall stands ([1.25, 1.7])
 *   near, far  metres: it starts thinning at near, is gone by far (18, 55)
 *   brightness how bright the photos are taken (0.92)
 *   focus      () => {x, y, z} - who parts the grass (default: an orbit camera's target)
 *   atlasSize  the atlas's size in pixels (1024)
 * Returns { mesh, stats, dispose() }.
 */
export async function createForestGrass(scene, options = {}) {
  const {
    textures = [],
    verts = 17,
    density = 1.8,
    tall = 1,
    height = [0.5, 0.95],
    tallHeight = [1.25, 1.7],
    near = 18,
    far = 55,
    brightness = 0.92,
    focus = null,
    atlasSize = 1024,
  } = options
  const paths = (Array.isArray(textures) ? textures : [textures]).filter(Boolean)
  if (!paths.length) return null
  const step = 256 / (verts - 1)

  const imgs = []
  for (const p of paths) {
    try { imgs.push(await loadImage(p)) } catch (err) { console.warn(`${LOG} forest grass:`, err.message) }
  }
  if (!imgs.length) return null
  if (scene.isDisposed) return null
  const atlas = buildAtlas(scene, imgs, atlasSize)

  const mesh = new Mesh('master_grass_forest', scene)
  clumpGeometry().applyToMesh(mesh, false)
  const mat = new ShaderMaterial('infterrain_forestGrass', scene, { vertexSource: VERT, fragmentSource: FRAG }, {
    attributes: ['position', 'uv', 'world0', 'world1', 'world2', 'world3'],
    uniforms: ['viewProjection', 'uTime', 'uReach', 'uPush', 'uBright', 'sunDir', 'sunColor', 'ambientColor', ...FOG_UNIFORM_NAMES],
    samplers: ['uAtlas'],
  })
  mat.setTexture('uAtlas', atlas)
  mat.setFloat('uBright', brightness)
  mat.setVector4('uPush', new Vector4(0, -1e5, 0, 1.4))
  mat.setVector3('sunDir', new Vector3(0.4, 1, 0.3).normalize())
  mat.backFaceCulling = false
  // uTime, the fog and the scene's sun (materials.js) - the same as the trees get
  trackMaterial(scene, mat)
  mesh.material = mat
  mesh.isPickable = false
  mesh.alwaysSelectAsActiveMesh = true
  mesh.doNotSyncBoundingInfo = true
  mesh.setBoundingInfo(farBox())
  mesh.freezeWorldMatrix()
  mesh.setEnabled(false)

  // ── laying a cell out ──
  // In BLOCK-metre blocks: what changes slowly (the mottle, the tall stands,
  // the strange lands, the realm) is read once a block at its middle, and the
  // rare things to keep out of (a special place, the river, a landmark, a
  // road) are looked for once a block with the block's reach added - only a
  // block near one tests each tuft. A generator: a frame lays out blocks
  // until its budget is spent, wherever in a cell that leaves off.
  // A cell's tufts are stored by rank, farthest-reaching first, with the ranks
  // beside them - a far cell hands over only the start of its list (refill).
  const BLOCK = 4
  const BLOCK_R = BLOCK * 0.7072
  function* layOut(ci, cj, out) {
    const ox = ci * CELL, oz = cj * CELL
    // the forest's lattice is CELL-spaced too, so its four corners bound the cell
    const dmax = Math.max(forestDensity(ox, oz), forestDensity(ox + CELL, oz), forestDensity(ox, oz + CELL), forestDensity(ox + CELL, oz + CELL))
    if (dmax < 0.05 || densityScale <= 0) return
    const recs = []
    // the road's distance is costly (every road segment) - once a cell, and per
    // block and tuft only when a road is near
    const roadNear = roadDistance(ox + CELL / 2, oz + CELL / 2) < CELL * 0.71 + 7
    const nb = CELL / BLOCK
    const per = Math.round(BLOCK / SPACING), sp = BLOCK / per
    // tufts a square metre at the thickest, as a chance per lattice point
    const dens = density * densityScale * sp * sp
    for (let bj = 0; bj < nb; bj++) {
      for (let bi = 0; bi < nb; bi++) {
        const bx = ox + (bi + 0.5) * BLOCK, bz = oz + (bj + 0.5) * BLOCK
        // the block's slow fields
        const mottle = smoothstep(0.32, 0.62, fbm(bx * 0.045, bz * 0.045, SEED + 2, 2))
        const tallN = tall > 0 ? smoothstep(TALL_FROM, TALL_TO, fbm(bx * TALL_FREQ, bz * TALL_FREQ, SEED + 3, 3)) * Math.min(1, tall) : 0
        const crowded = foliageSuppression(bx, bz, 'grass')
        if (crowded > 0.999) continue
        const rw = realmWeightsAt(bx, bz)
        const thin = rw.rocky * 0.55 + rw.grave * 0.3 + rw.alien * 0.15
        // and whether anything to keep out of is near enough to test each tuft
        const nearRoad = roadNear && roadDistance(bx, bz) < 7 + BLOCK_R
        const nearRiver = inRiverChannel(bx, bz, 1 + BLOCK_R)
        const nearSite = inSiteFootprint(bx, bz, 2 + BLOCK_R)
        const nearMark = inRealmFootprint(bx, bz, 1 + BLOCK_R)
        const nearCrag = inCragFootprint(bx, bz, 1.5 + BLOCK_R)
        for (let j = 0; j < per; j++) {
          for (let i = 0; i < per; i++) {
            const gi = (ci * nb + bi) * per + i, gj = (cj * nb + bj) * per + j
            const x = ox + bi * BLOCK + (i + 0.1 + hash(gi, gj, SEED) * 0.8) * sp
            const z = oz + bj * BLOCK + (j + 0.1 + hash(gi, gj, SEED + 1) * 0.8) * sp
            const d = forestDensity(x, z)
            if (d < 0.05) continue
            const g = smoothstep(0.05, 0.3, d)
            const tallW = tallN * g
            const p = Math.max(g * (0.6 + 0.4 * mottle), tallW) * dens
            if (hash(gi, gj, SEED + 4) > p) continue
            if (nearRoad && roadDistance(x, z) < 4.5 + hash(gi, gj, SEED + 5) * 2.5) continue
            if (nearRiver && inRiverChannel(x, z, 1)) continue
            if (nearSite && inSiteFootprint(x, z, 2)) continue
            if (nearMark && inRealmFootprint(x, z, 1)) continue
            if (nearCrag && inCragFootprint(x, z, 0.8)) continue
            if (crowded > 0 && hash(gi, gj, SEED + 6) < crowded) continue
            if (thin > 0 && hash(gi, gj, SEED + 7) < thin) continue
            const gy = drawnHeight(x, z, step)
            if (gy < WATER_LEVEL + 0.8) continue
            const slope = Math.hypot(drawnHeight(x + 1, z, step) - gy, drawnHeight(x, z + 1, step) - gy)
            if (slope > 0.6) continue

            // how tall: the stands' tall grass, ordinary grass round them, and
            // a ragged edge between
            const tallHere = tallW > 0.02 && hash(gi, gj, SEED + 8) < tallW * 1.15
            const hr = hash(gi, gj, SEED + 9)
            const short = height[0] + hr * (height[1] - height[0])
            const h = tallHere ? short + (tallHeight[0] + hr * (tallHeight[1] - tallHeight[0]) - short) * Math.min(1, tallW * 1.3) : short
            // tall blades are drawn out, not just bigger tufts
            const w = h * (tallHere ? 0.75 + hash(gi, gj, SEED + 10) * 0.25 : 1.1 + hash(gi, gj, SEED + 10) * 0.35)
            const yaw = hash(gi, gj, SEED + 11) * Math.PI * 2
            const clump = Math.floor(hash(gi, gj, SEED + 12) * 4) % 4
            recs.push({ x, z, y: gy - 0.06 - slope * w * 0.5, w, h, yaw, clump: clump + (tallHere ? 4 : 0), rank: hash(gi, gj, SEED + 13), cover: forestCover(x, z) })
          }
        }
      }
      yield
    }
    if (!recs.length) return
    recs.sort((a, b) => b.rank - a.rank)
    const data = new Float32Array(recs.length * 16)
    const ranks = new Float32Array(recs.length)
    recs.forEach((r, k) => {
      const c = Math.cos(r.yaw), s = Math.sin(r.yaw), o = k * 16
      data[o] = c * r.w; data[o + 1] = 0; data[o + 2] = -s * r.w; data[o + 3] = r.cover
      data[o + 4] = 0; data[o + 5] = r.h; data[o + 6] = 0; data[o + 7] = r.clump
      data[o + 8] = s * r.w; data[o + 9] = 0; data[o + 10] = c * r.w; data[o + 11] = r.rank
      data[o + 12] = r.x; data[o + 13] = r.y; data[o + 14] = r.z; data[o + 15] = 1
      ranks[k] = r.rank
    })
    out.data = data
    out.ranks = ranks
  }

  // ── streaming ──
  // Cells within LOAD_PAD of `far` round the camera are laid out (nearest
  // first, BUDGET ms a frame) and dropped again a cell and a half beyond that.
  // The mesh is refilled when the camera has moved REFILL_MOVE since the last
  // refill, or when the cells waiting have all been laid out. A near cell is
  // copied in whole; a far one only as many of its (rank-sorted) tufts as can
  // still be standing that far out - the rest have sunk into the ground.
  const REFILL_MOVE = 8
  const LOAD_PAD = REFILL_MOVE + CELL * 0.75
  const cells = new Map()      // key -> { ci, cj, data, ranks } (data null: nothing grows there)
  const queue = []
  let building = null          // { key, cell, gen }
  let lastCI = null, lastCJ = null
  let lastRX = Infinity, lastRZ = Infinity
  let changed = false          // cells laid out or dropped since the last refill
  let buf = new Float32Array(16 * 4096)
  let bufSized = false
  const stats = { cells: 0, tufts: 0, stored: 0, layoutMs: 0, layoutMsMax: 0, refillMs: 0, refills: 0, queue: 0 }

  const reachOf = () => far * rangeScale
  const nearOf = () => Math.min(near, reachOf() * 0.5)
  function update(px, pz) {
    const R = reachOf() + LOAD_PAD
    const ci0 = Math.floor((px - R) / CELL), ci1 = Math.floor((px + R) / CELL)
    const cj0 = Math.floor((pz - R) / CELL), cj1 = Math.floor((pz + R) / CELL)
    // dropped with a margin, so walking along a cell edge doesn't churn
    const dropR = R + CELL * 1.5
    for (const [key, c] of cells) {
      const cx = (c.ci + 0.5) * CELL - px, cz = (c.cj + 0.5) * CELL - pz
      if (cx * cx + cz * cz > dropR * dropR) { cells.delete(key); changed = true }
    }
    if (building && !cells.has(building.key)) building = null
    queue.length = 0
    for (let cj = cj0; cj <= cj1; cj++) for (let ci = ci0; ci <= ci1; ci++) {
      const key = `${ci},${cj}`
      if (cells.has(key) || building?.key === key) continue
      const cx = (ci + 0.5) * CELL - px, cz = (cj + 0.5) * CELL - pz
      const d2 = cx * cx + cz * cz
      if (d2 > R * R) continue
      queue.push({ key, ci, cj, d2 })
    }
    queue.sort((a, b) => a.d2 - b.d2)
  }

  function refill(px, pz) {
    const t0 = performance.now()
    const R = reachOf(), N = nearOf()
    let n = 0
    const take = []
    let stored = 0
    for (const c of cells.values()) {
      if (!c.data || c === building?.cell) continue
      stored += c.ranks.length
      // the cell's nearest point, less the way the camera may come before the next refill
      const dx = Math.max(c.ci * CELL - px, 0, px - (c.ci + 1) * CELL)
      const dz = Math.max(c.cj * CELL - pz, 0, pz - (c.cj + 1) * CELL)
      const d = Math.hypot(dx, dz) - REFILL_MOVE
      if (d > R) continue
      let count = c.ranks.length
      if (d > N) {
        // ranks run high to low - keep those that reach past d
        const rMin = (d - N) / (R - N)
        let lo = 0, hi = count
        while (lo < hi) { const mid = (lo + hi) >>> 1; c.ranks[mid] > rMin ? lo = mid + 1 : hi = mid }
        count = lo
      }
      if (!count) continue
      take.push(count === c.ranks.length ? c.data : c.data.subarray(0, count * 16))
      n += count * 16
    }
    if (n > buf.length) {
      let cap = buf.length
      while (cap < n) cap *= 2
      buf = new Float32Array(cap)
      bufSized = false
    }
    let o = 0
    for (const data of take) { buf.set(data, o); o += data.length }
    const count = n / 16
    stats.tufts = count
    stats.stored = stored
    if (!count) {
      if (mesh.isEnabled()) mesh.setEnabled(false)
    } else {
      if (!bufSized) { mesh.thinInstanceSetBuffer('matrix', buf, 16, false); bufSized = true }
      mesh.thinInstanceCount = count
      mesh.thinInstanceBufferUpdated('matrix')
      if (!mesh.isEnabled()) mesh.setEnabled(true)
    }
    lastRX = px; lastRZ = pz
    changed = false
    stats.refillMs = performance.now() - t0
    stats.refills++
  }

  const focusOf = cam => {
    if (focus) return focus()
    if (cam.getClassName?.() === 'ArcRotateCamera' && cam.target) return cam.target
    return null
  }

  const BUDGET = 2
  const PUSH_R = 1.25
  const pushV = new Vector4(0, -1e5, 0, PUSH_R)
  const reachV = new Vector2(near, far)
  let lastError = 0
  function tick() {
    const cam = scene.activeCamera
    if (!cam) return
    const { x, z } = cam.position
    const ci = Math.floor(x / CELL), cj = Math.floor(z / CELL)
    if (ci !== lastCI || cj !== lastCJ) {
      lastCI = ci; lastCJ = cj
      update(x, z)
    }
    if (queue.length || building) {
      const t0 = performance.now()
      while (performance.now() - t0 < BUDGET) {
        if (!building) {
          const q = queue.shift()
          if (!q) break
          const cell = { ci: q.ci, cj: q.cj, data: null, ranks: null }
          cells.set(q.key, cell)
          building = { key: q.key, cell, gen: layOut(q.ci, q.cj, cell) }
        }
        if (building.gen.next().done) {
          building = null
          changed = true
        }
      }
      stats.layoutMs = performance.now() - t0
      if (stats.layoutMs > stats.layoutMsMax) stats.layoutMsMax = stats.layoutMs
    }
    stats.queue = queue.length + (building ? 1 : 0)
    const moved = (x - lastRX) ** 2 + (z - lastRZ) ** 2 > REFILL_MOVE * REFILL_MOVE
    // while the queue drains, the first cells (the nearest) show at once - then
    // nothing more until it is dry, rather than a refill every frame
    if (moved || (changed && (!stats.queue || stats.refills === 0))) refill(x, z)
    stats.cells = cells.size
    reachV.set(nearOf(), reachOf())
    mat.setVector2('uReach', reachV)
    const f = focusOf(cam)
    if (f) pushV.set(f.x, f.y, f.z, PUSH_R)
    else pushV.set(0, -1e5, 0, PUSH_R)
    mat.setVector4('uPush', pushV)
  }

  const obs = scene.onBeforeRenderObservable.add(() => {
    try {
      tick()
    } catch (err) {
      const now = performance.now()
      if (now - lastError > 1000) { lastError = now; console.error(`${LOG} forest grass:`, err) }
    }
  })

  const handle = {
    mesh, stats,
    // the camera's surroundings looked at again - a new range
    reach() {
      lastCI = lastCJ = null
      changed = true
    },
    relayout() {
      cells.clear()
      queue.length = 0
      building = null
      lastCI = lastCJ = null
      changed = true
    },
    dispose() {
      live.delete(handle)
      scene.onBeforeRenderObservable.remove(obs)
      mesh.dispose()
      mat.dispose()
      atlas.dispose()
      cells.clear()
    },
  }
  live.add(handle)
  scene.onDisposeObservable.addOnce(() => live.delete(handle))
  // for a look from outside (a lab, a profiler): the mesh knows its numbers
  mesh.metadata = { ...(mesh.metadata ?? {}), forestGrass: stats }
  return handle
}
