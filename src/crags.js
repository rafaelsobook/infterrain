// ── Crags ────────────────────────────────────────────────────────────────
//
// Rock formations standing up out of the native land: flat-topped MESAS with
// turf on top, tall narrow BUTTES, ARCHES you can walk through, SPIRES, and
// CANYONS - a plateau with a winding slot cut through it and a natural bridge
// of rock left across the slot. Sheer walls laid in beds of rock, ledges and
// overhangs, gullies down the faces, scree at the foot.
//
// They are meshes standing ON the ground (shaped in cragshape.js, meshed in a
// worker by cragmesh.js), not a change to it: terrainHeight does not move, so
// nothing a host generated from the ground - its hidden places, its ore, its
// world map - moves either. What does change is that nothing else grows
// inside one: inCragFootprint() is the test the forest, the grass, the realm
// props and the landmarks ask, the way they ask inSiteFootprint().
//
// WHERE. One candidate per CELL, in native land or the meadows, barrens and
// needle groves (never the lava rift, nor the Crystal Hollows, whose crystals
// a host may mine) - each crag in that land's colours - out of every road by
// ROAD_GAP, out of the spawn hub, the river, lakes, the forest clearings, the
// special places, a realm's landmarks, the host's kept-clear spots and any
// spots the host names in `avoid`. The Cragstone Heights realm, the rocky
// ring, gets them most often; the alien world none.
//
// STREAMING. A formation is meshed when it comes within the terrain's view
// and dropped when it is well out of it; it has two levels of detail and,
// when the scene runs Havok, a collider made from the coarse one.

import { Mesh, VertexData, ShaderMaterial, PhysicsAggregate, PhysicsShapeType } from '@babylonjs/core'
import { keepClearVersion } from './keepclear'
import { REALM_GLSL } from './realms'
import { groundSplatMaps, groundDetailMaps, loadOptionalTexture } from './textures'
import { FOG_UNIFORM_NAMES, FOG_UNIFORMS_GLSL, FOG_FACTOR_GLSL, syncFogUniforms } from './fog'
import { syncTerrainLighting, registerBumpMaterial } from './terrain'
import { meshFormation } from './cragmesh'
import { cragsNear, groundAt, avoidVersion } from './cragplace'
import { biomeWeightsAt } from './biomes'
import CragWorker from './cragworker.js?worker&inline'

export { CRAG_CELL, cragsNear, inCragFootprint, setCragAvoid, setCragsEnabled } from './cragplace'

const LOG_PREFIX = '[infterrain]'


// ── the look ──────────────────────────────────────────────────────────────

const VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec3 normal;
  attribute vec4 aux;
  attribute vec3 land;
  uniform mat4 world;
  uniform mat4 viewProjection;
  varying vec3 vPos;
  varying vec3 vNorm;
  varying vec4 vAux;
  varying vec3 vLand;
  varying float vRealm;
${REALM_GLSL}
  void main() {
    vec4 wp = world * vec4(position, 1.0);
    vPos = wp.xyz;
    vNorm = normalize(mat3(world) * normal);
    vAux = aux;
    vLand = land;
    vRealm = realmCoord(vPos.xz);
    gl_Position = viewProjection * wp;
  }
`

// NOTE: no semicolon in any comment inside these strings (see fog.js)
const FRAG = /* glsl */`
  precision highp float;
  uniform sampler2D rockTex;
  uniform sampler2D rockNrm;
  uniform sampler2D slabTex;
  uniform sampler2D slabNrm;
  uniform sampler2D grassTex;
  uniform sampler2D grassNrm;
  uniform sampler2D mossTex;
  uniform sampler2D dirtTex;
  uniform sampler2D dirtNrm;
  uniform sampler2D sandTex;
  uniform vec3 sunDir;
  uniform vec3 sunColor;
  uniform vec3 ambientColor;
  uniform float uNormalFar;
  uniform float uNormalStrength;
  uniform float uBumpLight;
  uniform float uNormalFlipY;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
  varying vec3 vPos;
  varying vec3 vNorm;
  varying vec4 vAux;
  varying vec3 vLand;
  varying float vRealm;
${REALM_GLSL}

  #ifdef WEBGL2
    #define TEX(s, uv, g) textureGrad(s, uv, (g).xy, (g).zw)
  #else
    #define TEX(s, uv, g) texture2D(s, uv)
  #endif

  float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  vec2 hash22(vec2 p) {
    p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
    return fract(sin(p) * 43758.5453);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
               mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }

  // one picture on one plane, read at a random offset per cell and blended
  // into the next cell only in a band at the border (as terrain.js does) -
  // its normal map's tilt added into acc, weighted nw
  vec3 cellRead(sampler2D tex, sampler2D nrm, vec2 p, vec4 g, float cell, float freq, float nw, inout vec2 acc) {
    vec2 q = p / cell;
    vec2 c = floor(q);
    vec2 bl = smoothstep(0.3, 0.7, fract(q));
    vec2 uv = p * freq;
    vec4 gg = g * freq;
    vec3 col = vec3(0.0);
    vec2 t = vec2(0.0);
    bool bump = nw > 0.002;
    for (int k = 0; k < 4; k++) {
      float ox = float(k - (k / 2) * 2), oy = float(k / 2);
      float w = (ox > 0.5 ? bl.x : 1.0 - bl.x) * (oy > 0.5 ? bl.y : 1.0 - bl.y);
      if (w <= 0.0) continue;
      vec2 o = hash22(c + vec2(ox, oy));
      col += TEX(tex, uv + o, gg).rgb * w;
      if (bump) t += TEX(nrm, uv + o, gg).rg * w;
    }
    if (bump) acc += (t * 2.0 - 1.0) * vec2(1.0, uNormalFlipY) * nw;
    return col;
  }

  void main() {
    vec3 N = normalize(vNorm);
    vec3 tw = pow(abs(N), vec3(4.0));
    tw /= dot(tw, vec3(1.0));
    vec3 tB = max(tw - 0.02, 0.0);
    tB /= dot(tB, vec3(1.0));
  #ifdef WEBGL2
    vec3 dpx = dFdx(vPos), dpy = dFdy(vPos);
    vec4 gX = vec4(dpx.zy, dpy.zy), gY = vec4(dpx.xz, dpy.xz), gZ = vec4(dpx.xy, dpy.xy);
  #else
    vec4 gX = vec4(0.0), gY = gX, gZ = gX;
  #endif
    vec2 aX = vec2(0.0), aY = vec2(0.0), aZ = vec2(0.0), aNone = vec2(0.0);
    float camD = length(vPos - uCamPos);
    float nFade = uNormalFar > 0.0 ? (1.0 - smoothstep(uNormalFar * 0.6, uNormalFar, camD)) * uNormalStrength : 0.0;

    float ao = vAux.x;
    float below = vAux.y;
    float above = vAux.z;
    float bed = vAux.w;
    // the strange land it stands in - the barrens' sandstone keeps its
    // orange and has sand on top, the meadow's turf is bright, the needle
    // grove's dark and mossy
    float lT = vLand.x, lM = vLand.y, lN = vLand.z;

    // the turf on top - what faces up near the top, its edge broken
    float edgeN = vnoise(vPos.xz * 0.21) * 0.6 + vnoise(vPos.xz * 0.9) * 0.4;
    float grassW = smoothstep(0.58, 0.78, N.y + (edgeN - 0.5) * 0.25) * (1.0 - smoothstep(2.5, 5.5, below + (edgeN - 0.5) * 3.0));
    // bare rock breaking through the turf here and there
    float outcrop = smoothstep(0.6, 0.76, vnoise(vPos.xz * 0.045 + 7.0) * 0.65 + vnoise(vPos.xz * 0.17) * 0.35);
    grassW *= 1.0 - outcrop * 0.85;
    // ledges and slopes further down - broken mossy rock
    float slabW = smoothstep(0.42, 0.75, N.y + (edgeN - 0.5) * 0.3) * (1.0 - grassW);
    // the scree at the foot
    float footN = vnoise(vPos.xz * 0.13 + 3.0);
    float dirtW = (1.0 - smoothstep(0.6, 3.8 + footN * 2.5, above)) * (1.0 - grassW);

    // the rock - the bedded cliff photo on the walls (its beds lying level),
    // broken rock where a face turns up toward the sky
    vec3 rock = vec3(0.0);
    float nwR = nFade * 1.25;
    if (tB.x > 0.0) rock += cellRead(rockTex, rockNrm, vPos.zy, gX, 21.0, 1.0 / 7.0, nwR * tB.x, aX) * tB.x;
    if (tB.z > 0.0) rock += cellRead(rockTex, rockNrm, vPos.xy, gZ, 21.0, 1.0 / 7.0, nwR * tB.z, aZ) * tB.z;
    if (tB.y > 0.0) rock += cellRead(slabTex, slabNrm, vPos.xz, gY, 40.0, 1.0 / 22.0, nwR * tB.y, aY) * tB.y;
    // from the photo's warm orange toward the grey-brown of weathered stone
    float rl = luma(rock);
    rock = mix(vec3(rl), rock, mix(0.42, 0.95, lT)) * mix(vec3(1.02, 0.97, 0.9), vec3(1.04, 0.96, 0.88), lT);
    rock = mix(rock, rock * vec3(0.8, 0.9, 0.82), lN * 0.6);
    // each bed its own stone (grey, buff, cold grey, rust) and a dark seam
    // under each ledge where the bed above overhangs
    float bi = floor(bed);
    float bh = hash21(vec2(bi, 7.3));
    vec3 bedTint = mix(vec3(0.95, 0.92, 0.88), vec3(1.08, 0.94, 0.78), smoothstep(0.3, 0.6, bh));
    bedTint = mix(bedTint, vec3(0.84, 0.86, 0.88), step(0.75, bh));
    bedTint = mix(bedTint, vec3(1.05, 0.82, 0.68), step(0.9, bh));
    rock *= bedTint * (0.86 + hash21(vec2(bi, 1.9)) * 0.22);
    float fb = fract(bed);
    rock *= 1.0 - smoothstep(0.84, 0.97, fb) * 0.32 * (1.0 - tw.y);
    // stains run down from the top (water, lichen)
    float streak = vnoise(vec2(dot(vPos.xz, vec2(0.7, 0.7)) * 0.35, vPos.y * 0.02));
    rock *= 0.88 + streak * 0.2;
    // and big patches lighter or darker, so no two faces are alike
    rock *= (0.82 + vnoise(vPos.xz * 0.012 + vPos.y * 0.008) * 0.36) * 1.1;

    // broken mossy rock on the ledges
    vec3 slab = vec3(0.0);
    if (slabW > 0.002) slab = cellRead(slabTex, slabNrm, vPos.xz, gY, 40.0, 1.0 / 22.0, 0.0, aNone) * vec3(0.92, 0.95, 0.85);
    slab = mix(slab, vec3(luma(slab)) * vec3(1.2, 1.0, 0.78), lT);

    // the turf - the ground's own grass at the ground's scale, the realm's
    // colour on it as on the land round it
    vec3 turf = vec3(0.0);
    if (grassW > 0.002) {
      turf = cellRead(grassTex, grassNrm, vPos.xz, gY, 48.0, 0.034, nFade * 1.6 * grassW, aY);
      vec4 rw = realmWeights(vRealm);
      vec3 lush = turf * vec3(0.6, 0.92, 0.5) + vec3(0.0, 0.018, 0.004);
      turf = mix(turf, lush, rw.x);
      turf = mix(turf, turf * vec3(0.92, 1.16, 0.74) + vec3(0.012, 0.03, 0.0), rw.y);
      if (rw.z > 0.002) turf = mix(turf, cellRead(mossTex, grassNrm, vPos.xz, gY, 44.0, 0.06, 0.0, aNone), rw.z);
      float l = luma(turf);
      turf = mix(turf, vec3(l) * vec3(1.1, 0.98, 0.8) * 0.82 + vec3(0.02, 0.015, 0.0), rw.w);
      // the strange lands' own ground, as terrain.js paints it
      float ls = lT + lM + lN;
      if (ls > 0.003) {
        vec3 b = vec3(0.0);
        if (lT > 0.003) {
          vec3 road = cellRead(sandTex, sandTex, vPos.xz, gY, 36.0, 0.042, 0.0, aNone) * vec3(1.12, 0.98, 0.80);
          b += vec3(0.7, 0.6, 0.47) * (0.66 + luma(road) * 0.75) * (0.8 + vnoise(vPos.xz * 0.018) * 0.36) * lT;
        }
        if (lM > 0.003) b += vec3(0.33, 0.56, 0.3) * (0.62 + luma(turf) * 1.1) * lM;
        if (lN > 0.003) b += (turf * vec3(0.38, 0.58, 0.42) + vec3(0.012, 0.03, 0.022)) * lN;
        turf = mix(turf, b / ls, clamp(ls, 0.0, 1.0));
      }
      // patches of longer, darker grass
      turf *= 0.84 + vnoise(vPos.xz * 0.028 + 2.0) * 0.3;
    }

    // scree and earth at the foot
    vec3 dirt = vec3(0.0);
    // (the earth photo only where the foot faces up - laid on a wall from
    // above it smears into streaks, so a wall foot is its own rock, earthier)
    if (dirtW > 0.002) {
      float up = smoothstep(0.3, 0.7, N.y);
      dirt = rock * vec3(0.8, 0.72, 0.6) + vec3(0.02, 0.015, 0.0);
      if (up > 0.002) dirt = mix(dirt, cellRead(dirtTex, dirtNrm, vPos.xz, gY, 30.0, 0.07, nFade * dirtW * up, aY) * vec3(1.0, 0.9, 0.8), up);
    }

    vec3 alb = rock;
    alb = mix(alb, slab, slabW);
    alb = mix(alb, dirt, dirtW);
    // moss and turf hang over the lip and run down in streaks
    float drip = (1.0 - smoothstep(0.0, (2.0 + streak * 7.0) * (1.0 + lN * 1.5), below)) * (1.0 - grassW) * step(-0.3, N.y) * (1.0 - lT);
    alb = mix(alb, alb * vec3(0.55, 0.72, 0.42), drip * 0.75);
    alb = mix(alb, turf, grassW);

    // light - the rock takes the sun harder than the ground does, so its
    // faces read as faces, and the turf is lit as the ground beside it is
    vec3 L = normalize(sunDir);
    vec3 Nb = N;
    if (nFade > 0.0) Nb = normalize(N + vec3(aZ.x + aY.x, aX.y + aZ.y, aX.x + aY.y));
    float ndl = dot(Nb, L);
    float ndl0 = dot(N, L);
    // (a face turned from the sun keeps a third of it - the ground beside it
    // never drops under two thirds, and a wall left near black read as a hole
    // in the meadow under the game's soft sun)
    float wrapS = clamp((ndl + 0.35) / 1.35, 0.0, 1.0);
    float rockSun = mix(0.34, 1.0, wrapS * wrapS * (3.0 - 2.0 * wrapS)) * mix(0.6, 1.0, ao);
    float turfSun = ndl0 * 0.32 + 0.68 + (ndl - ndl0) * uBumpLight;
    float sunK = mix(rockSun * 1.12, turfSun, grassW);
    float sky = mix(0.62 + 0.38 * Nb.y, 1.0, grassW) * mix(0.4, 1.0, ao);
    vec3 lit = alb * (sunColor * sunK + ambientColor * sky * 1.05);
    gl_FragColor = vec4(mix(lit, uFogColor, fogFactor(vPos)), 1.0);
  }
`

// the host's pictures for the rock, by default in its textures/ folder:
// the walls a bedded cliff (Poly Haven CC0 "cliff_side"), the ledges broken
// mossy rock (Poly Haven CC0 "aerial_rocks_02"). Optional: until each loads,
// or if it never does, the ground's own rockdirt and a flat bump stand in
const DEFAULT_TEXTURES = {
  rock: './textures/cragrock.jpg',
  rockNormal: './textures/cragrocknormal.jpg',
  slab: './textures/cragslab.jpg',
  slabNormal: './textures/cragslabnormal.jpg',
}

function createMaterial(scene, textures) {
  const mat = new ShaderMaterial('cragMat', scene, { vertexSource: VERT, fragmentSource: FRAG }, {
    attributes: ['position', 'normal', 'aux', 'land'],
    uniforms: ['world', 'viewProjection', 'sunDir', 'sunColor', 'ambientColor',
      'uNormalFar', 'uNormalStrength', 'uBumpLight', 'uNormalFlipY', ...FOG_UNIFORM_NAMES],
    samplers: ['rockTex', 'rockNrm', 'slabTex', 'slabNrm', 'grassTex', 'grassNrm', 'mossTex', 'dirtTex', 'dirtNrm', 'sandTex'],
  })
  const { grass, rockdirt, rockdirt2, road } = groundSplatMaps()
  const { flat, normals, moss } = groundDetailMaps()
  const paths = { ...DEFAULT_TEXTURES, ...(textures ?? {}) }
  const optional = (slot, standIn, entryOrPath) => {
    mat.setTexture(slot, standIn)
    const entry = typeof entryOrPath === 'string' ? loadOptionalTexture(scene, entryOrPath) : entryOrPath
    entry?.whenReady?.(t => mat.setTexture(slot, t))
  }
  optional('rockTex', rockdirt, paths.rock)
  optional('rockNrm', flat, paths.rockNormal)
  optional('slabTex', rockdirt, paths.slab)
  optional('slabNrm', flat, paths.slabNormal)
  mat.setTexture('grassTex', grass)
  optional('grassNrm', flat, normals.grass)
  optional('mossTex', grass, moss)
  mat.setTexture('dirtTex', rockdirt2)
  mat.setTexture('sandTex', road)
  optional('dirtNrm', flat, normals.rockdirt2)
  // the ground's bumps setting (setTerrainNormalMaps) reaches the rock too
  registerBumpMaterial(mat)
  return mat
}

// ── meshing, off the frame ────────────────────────────────────────────────
let worker = null
let jobId = 0
const jobs = new Map()

function getWorker() {
  if (worker === false) return null
  if (!worker) {
    try {
      worker = new CragWorker()
      worker.onmessage = e => {
        const done = jobs.get(e.data.id)
        if (done) { jobs.delete(e.data.id); done(e.data) }
      }
      worker.onerror = err => {
        console.warn(`${LOG_PREFIX} the crag worker failed - meshing on the main thread from now on`, err?.message ?? err)
        worker = false
        const waiting = [...jobs.values()]
        jobs.clear()
        for (const done of waiting) done({ retry: true })
      }
    } catch (err) {
      worker = false
      return null
    }
  }
  return worker
}

function meshAway(spec, grid, levels) {
  return new Promise(resolve => {
    const w = getWorker()
    const local = () => resolve({ meshes: levels.map(l => meshFormation(spec, grid, l.h, l)) })
    if (!w) { local(); return }
    const id = ++jobId
    jobs.set(id, res => res.retry ? local() : resolve(res))
    w.postMessage({ id, spec, grid, levels })
  })
}

// the drawn ground under a formation, on a 4 m lattice
function groundGrid(f) {
  const step = 4
  const n = Math.ceil((2 * f.R) / step) + 1
  const x0 = f.x - f.R, z0 = f.z - f.R
  const h = new Float32Array(n * n)
  for (let iz = 0; iz < n; iz++)
    for (let ix = 0; ix < n; ix++) h[iz * n + ix] = groundAt(x0 + ix * step, z0 + iz * step)
  // and the strange lands it stands in, coarser
  const landStep = 16
  const landN = Math.ceil((2 * f.R) / landStep) + 1
  const land = new Float32Array(landN * landN * 3)
  for (let iz = 0; iz < landN; iz++)
    for (let ix = 0; ix < landN; ix++) {
      const b = biomeWeightsAt(x0 + ix * landStep, z0 + iz * landStep)
      const k = (iz * landN + ix) * 3
      land[k] = b.thornvine; land[k + 1] = b.cloudmeadow; land[k + 2] = b.skyneedle
    }
  return { x0, z0, step, nx: n, nz: n, h, landStep, landN, land }
}

function makeMesh(scene, name, d, mat, f) {
  const m = new Mesh(name, scene)
  const vd = new VertexData()
  vd.positions = d.positions
  vd.normals = d.normals
  vd.indices = d.indices
  vd.applyToMesh(m, false)
  m.setVerticesData('aux', d.aux, false, 4)
  m.setVerticesData('land', d.land, false, 3)
  m.position.set(f.x, 0, f.z)
  m.material = mat
  m.isPickable = false
  m.computeWorldMatrix(true)
  return m
}

// grid spacing of each level (metres)
const NEAR_H = 1.3
const FAR_H = 3.2

/**
 * Stream the crags in round the camera. Called by createOpenWorld.
 *   viewRadius   the terrain's, in chunks - formations come in within its view
 *   physics      a static Havok collider per formation (its coarse mesh), when
 *                the scene runs Havok
 *   textures     { rock, rockNormal, slab, slabNormal } - the host's paths
 *   lodDistance  where the coarse mesh takes over (metres)
 */
export function createCrags(scene, { viewRadius = 1, physics = true, textures = {}, lodDistance = 240 } = {}) {
  const mat = createMaterial(scene, textures)
  const VIEW = (viewRadius + 0.6) * 256
  const DROP = VIEW + 220
  const engine = scene.getPhysicsEngine?.()
  const physicsOn = physics && !!engine && (engine.getPluginVersion?.() ?? 2) === 2
  const live = new Map()
  let frame = 0, lastX = Infinity, lastZ = Infinity, seenAvoid = avoidVersion, seenKeep = keepClearVersion()

  function build(f) {
    const entry = { f, disposed: false, near: null, far: null, agg: null }
    live.set(f.key, entry)
    meshAway(f, groundGrid(f), [{ h: NEAR_H, ao: true }, { h: FAR_H, ao: true }]).then(res => {
      if (entry.disposed || scene.isDisposed) return
      if (res.error || !res.meshes) { console.warn(`${LOG_PREFIX} crag ${f.key} failed to mesh`, res.error); return }
      const [nearData, farData] = res.meshes
      entry.near = makeMesh(scene, f.key, nearData, mat, f)
      entry.far = makeMesh(scene, `${f.key}_far`, farData, mat, f)
      entry.near.addLODLevel(lodDistance, entry.far)
      entry.near.freezeWorldMatrix()
      entry.far.freezeWorldMatrix()
      if (physicsOn) {
        try {
          entry.agg = new PhysicsAggregate(entry.far, PhysicsShapeType.MESH, { mass: 0, friction: 1, restitution: 0 }, scene)
        } catch (err) {
          console.warn(`${LOG_PREFIX} crag ${f.key}: no collider`, err?.message ?? err)
        }
      }
    })
  }

  function drop(entry) {
    entry.disposed = true
    entry.agg?.dispose()
    entry.far?.dispose()
    entry.near?.dispose()
    live.delete(entry.f.key)
  }

  const obs = scene.onBeforeRenderObservable.add(() => {
    const cam = scene.activeCamera
    if (!cam) return
    syncFogUniforms(mat, scene, cam.position)
    syncTerrainLighting(mat, scene)
    // the host changed where crags may stand - start over
    if (seenAvoid !== avoidVersion || seenKeep !== keepClearVersion()) {
      seenAvoid = avoidVersion; seenKeep = keepClearVersion()
      for (const e of [...live.values()]) drop(e)
      lastX = Infinity
    }
    const moved = Math.hypot(cam.position.x - lastX, cam.position.z - lastZ)
    if (++frame % 20 && moved < 40) return
    lastX = cam.position.x; lastZ = cam.position.z
    for (const c of cragsNear(lastX, lastZ, VIEW + 120)) {
      if (c.distance - c.r < VIEW && !live.has(c.key)) build(c.spec)
    }
    for (const e of [...live.values()]) {
      if (Math.hypot(e.f.x - lastX, e.f.z - lastZ) - e.f.R > DROP) drop(e)
    }
  })

  return {
    mat,
    live,
    /** Every formation built right now: [{ key, kind, x, z, near, far }]. */
    list: () => [...live.values()].map(e => ({ key: e.f.key, kind: e.f.kind, x: e.f.x, z: e.f.z, near: e.near, far: e.far })),
    dispose() {
      scene.onBeforeRenderObservable.remove(obs)
      for (const e of [...live.values()]) drop(e)
      mat.dispose()
    },
  }
}
