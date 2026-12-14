import { Mesh, MeshBuilder, ShaderMaterial, VertexData, Vector3, Color3, RawTexture, Engine, Texture } from '@babylonjs/core'
import { WATER_LEVEL, terrainHeight, riverStrength } from './world'
import { riverCenterX, riverProfileAt } from './river'
import { biomeWeightsAt } from './biomes'
import { drawnHeight } from './ground'
import { FOG_UNIFORM_NAMES, FOG_UNIFORMS_GLSL, FOG_FACTOR_GLSL, syncFogUniforms } from './fog'

// ── Lakes ─────────────────────────────────────────────────────────────────
//
// Every hollow in the land below WATER_LEVEL holds water. This used to be one
// 12km plane following the camera, which is right for the horizon and wrong
// at every shore: the terrain mesh is a 16-unit grid of flat triangles, so the
// plane met the ground in long straight polygon edges, and wherever the
// ground lay within a hair of the waterline the two fought for the depth
// buffer and the water flickered on top of the bank.
//
// So the water is now two things:
//
//   near   per-chunk patches over the hollows within NEAR_R of the camera,
//          each vertex knowing how deep the water is over the ground AS DRAWN
//          (the chunk's own triangles, not the ideal curve). The shader fades
//          out exactly where that depth reaches zero, so the shoreline is the
//          true line where water meets ground, soft, with a rim of scum on it.
//          The patch grid is half the terrain's, split along the same diagonal,
//          so that depth is exact everywhere, not just at its vertices
//   far    the old plane, beyond NEAR_R only, filling the horizon where the
//          shore is too far off and fogged to matter
//
// Both fog through fog.js like the terrain does. The plane used to apply its
// own LINEAR fog from fogStart/fogEnd, which a host using EXP fog (the vessel
// openworld does) never sets - so distant lakes fogged at a different rate
// from the land around them and stood out of it.
//
// NOTE ON GLSL COMMENTS: none may contain a semicolon - see fog.js.

const LOG_PREFIX = '[infterrain]'
const CHUNK_SIZE = 256
// the near patches cover this far from the camera, the plane everything past
// it. The camera is always inside the middle chunk of the 3x3 the patches are
// built for, so a 250 circle around it is always covered
const NEAR_R = 250
const LATTICE = 8
const FAR_SIZE = 12000

const SHARED_FRAG_TOP = /* glsl */`
  precision highp float;
  uniform float uTime;
  uniform vec3  sunDir;
  uniform vec3  sunColor;
  uniform float uNearR;
  uniform sampler2D uNightTex;
  uniform float uNight;
  uniform float uNightTile;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}

  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
               mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
  }

  // the night surface - a host's texture, two layers of it drifting past each other
  vec3 nightSurface(vec3 wpos) {
    vec2 p = wpos.xz * uNightTile;
    vec3 a = texture2D(uNightTex, p + vec2(0.011, 0.006) * uTime).rgb;
    vec3 b = texture2D(uNightTex, p * 0.63 + vec2(0.37, 0.21) + vec2(-0.007, 0.009) * uTime).rgb;
    return (a + b) * 0.65;
  }

  // A LAKE (the host's user, 2026-12-13, of the dark green sheet with two
  // sine ripples it was: make the water realistic). Small wind-waves - six
  // trains crossing, each its own way, size and speed, bent by noise so none
  // runs straight, the small ones let go with distance before they can
  // shimmer - and on them the sky where you look along the water
  // (fresnel), the water's own dark colour where you look down into it,
  // clearer over the shallows, and the sun glittering
  vec3 lakeNormal(vec2 p, float dist) {
    vec2 q = p + vec2(vnoise(p * 0.09), vnoise(p * 0.09 + 3.7)) * 4.5 + vec2(vnoise(p * 0.31 + 1.3), vnoise(p * 0.31 + 8.1)) * 1.2;
    float far = 1.0 - smoothstep(25.0, 140.0, dist);
    vec2 g = vec2(0.0);
    vec2 d;
    float ph;
    // (gentle long ones - big ones printed stripes of sky across the whole lake - and most of the
    // roughness in the small ones, many ways at once)
    d = vec2(0.82, 0.57);  ph = dot(q, d) * 0.55 + uTime * 0.9;  g += 0.03 * 0.55 * cos(ph) * d;
    d = vec2(-0.45, 0.89); ph = dot(q, d) * 0.85 + uTime * 1.1;  g += 0.025 * 0.85 * cos(ph) * d;
    d = vec2(0.97, -0.24); ph = dot(q, d) * 1.4 + uTime * 1.45;  g += 0.022 * 1.4 * cos(ph) * d;
    d = vec2(-0.71, -0.7); ph = dot(q, d) * 2.3 + uTime * 1.9;   g += 0.017 * 2.3 * cos(ph) * d * (0.4 + 0.6 * far);
    d = vec2(0.2, 0.98);   ph = dot(q, d) * 3.8 + uTime * 2.4;   g += 0.012 * 3.8 * cos(ph) * d * far;
    d = vec2(0.93, 0.36);  ph = dot(q, d) * 6.1 + uTime * 3.1;   g += 0.008 * 6.1 * cos(ph) * d * far;
    d = vec2(-0.3, -0.95); ph = dot(q, d) * 9.3 + uTime * 3.8;   g += 0.005 * 9.3 * cos(ph) * d * far;
    d = vec2(-0.96, 0.27); ph = dot(q, d) * 13.7 + uTime * 4.6;  g += 0.0032 * 13.7 * cos(ph) * d * far;
    // gusts: patches of rougher water drifting across it
    g *= 0.7 + 0.6 * vnoise(p * 0.03 + vec2(uTime * 0.04, -uTime * 0.03));
    return normalize(vec3(-g.x, 1.0, -g.y));
  }
  vec3 lakeColor(vec3 wpos, float depth, out float alpha) {
    vec3 toEye = uCamPos - wpos;
    float dist = length(toEye);
    vec3 V = toEye / max(dist, 0.001);
    vec3 N = lakeNormal(wpos.xz, dist);
    float cosV = max(dot(N, V), 0.0);
    float fres = 0.02 + 0.98 * pow(1.0 - cosV, 5.0);
    vec3 R = reflect(-V, N);
    float bright = clamp(length(sunColor) * 1.4, 0.25, 1.0);
    vec3 horizon = uFogColor;
    vec3 zenith = mix(uFogColor, vec3(0.26, 0.44, 0.74), 0.65) * bright;
    vec3 sky = mix(horizon, zenith, pow(clamp(R.y, 0.0, 1.0), 0.55));
    float shallow = 1.0 - smoothstep(0.0, 3.0, depth);
    vec3 body = mix(vec3(0.02, 0.075, 0.085), vec3(0.07, 0.19, 0.17), shallow) * bright;
    vec3 col = mix(body, sky, fres);
    vec3 L = normalize(sunDir);
    float sharp = pow(max(dot(R, L), 0.0), 260.0);
    float soft = pow(max(dot(R, L), 0.0), 36.0);
    col += sunColor * (sharp * 2.6 + soft * 0.12);
    alpha = mix(mix(0.55, 0.93, smoothstep(0.0, 2.5, depth)), 1.0, fres * 0.8);
    return col;
  }
`

const NEAR_VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute float aDepth;
  uniform mat4 worldViewProjection;
  varying vec3 vWorld;
  varying float vDepth;
  void main() {
    vWorld = position;
    vDepth = aDepth;
    gl_Position = worldViewProjection * vec4(position, 1.0);
  }
`

const NEAR_FRAG = SHARED_FRAG_TOP + /* glsl */`
  varying vec3 vWorld;
  varying float vDepth;
  void main() {
    if (length(vWorld.xz - uCamPos.xz) > uNearR) discard;
    if (vDepth <= 0.0) discard;
    float body;
    vec3 col = lakeColor(vWorld, vDepth, body);
    // froth and a little weed collected along the waterline, broken up so it
    // never reads as a drawn outline
    float n = vnoise(vWorld.xz * 0.45 + vec2(uTime * 0.05, 0.0)) * 0.6 + vnoise(vWorld.xz * 1.9) * 0.4;
    float rim = (1.0 - smoothstep(0.0, 0.6, vDepth)) * smoothstep(0.5, 0.9, n);
    col = mix(col, vec3(0.42, 0.46, 0.38) * clamp(length(sunColor) * 1.4, 0.25, 1.0), rim * 0.35);
    col = mix(col, nightSurface(vWorld), uNight);
    float a = smoothstep(0.0, 0.5, vDepth) * body;
    a = max(a, rim * 0.5 * smoothstep(0.0, 0.12, vDepth));
    col = mix(col, uFogColor, fogFactor(vWorld));
    gl_FragColor = vec4(col, a);
  }
`

const FAR_VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  uniform mat4 worldViewProjection;
  uniform mat4 world;
  varying vec3 vWorld;
  void main() {
    vWorld = (world * vec4(position, 1.0)).xyz;
    gl_Position = worldViewProjection * vec4(position, 1.0);
  }
`

const FAR_FRAG = SHARED_FRAG_TOP + /* glsl */`
  varying vec3 vWorld;
  void main() {
    if (length(vWorld.xz - uCamPos.xz) <= uNearR) discard;
    float body;
    vec3 col = lakeColor(vWorld, 8.0, body);
    col = mix(col, nightSurface(vWorld), uNight);
    col = mix(col, uFogColor, fogFactor(vWorld));
    gl_FragColor = vec4(col, 0.93);
  }
`

function waterMaterial(scene, name, vert, frag, attributes) {
  const mat = new ShaderMaterial(name, scene,
    { vertexSource: vert, fragmentSource: frag },
    {
      attributes,
      uniforms: ['worldViewProjection', 'world', 'uTime', 'sunDir', 'sunColor', 'uNearR', 'uNight', 'uNightTile', ...FOG_UNIFORM_NAMES],
      samplers: ['uNightTex'],
      needAlphaBlending: true,
    })
  // no night surface until a host gives one (setNightSurface) - a dark teal pixel stands in
  mat.setTexture('uNightTex', plainNight(scene))
  mat.setFloat('uNight', 0)
  mat.setFloat('uNightTile', 0.14)
  mat.setVector3('sunDir', new Vector3(0.4, 1, 0.3).normalize())
  mat.setColor3('sunColor', new Color3(1, 0.98, 0.88))
  mat.setFloat('uTime', 0)
  mat.setFloat('uNearR', NEAR_R)
  mat.backFaceCulling = false
  return mat
}

let plain = null
function plainNight(scene) {
  if (plain && plain.getScene() === scene && !plain.isDisposed?.()) return plain
  plain = new RawTexture(new Uint8Array([18, 52, 60, 255]), 1, 1, Engine.TEXTUREFORMAT_RGBA, scene, false, false, Texture.NEAREST_SAMPLINGMODE)
  plain.name = 'waterNightPlain'
  return plain
}

// lake water stays out of the river's own channel - the river carries its
// own surface (rivermesh.js), and a second sheet under it would show through
function inRiverBed(x, z) {
  const off = Math.abs(x - riverCenterX(z))
  if (off > 120) return false
  const p = riverProfileAt(z)
  return off < p.halfWidth + 6 && riverStrength(x, z) > 0.15
}

function buildLakeChunk(scene, mat, ox, oz, step) {
  const n = CHUNK_SIZE / LATTICE + 1
  const ground = (x, z) => drawnHeight(x, z, step)

  // cheap reject first: nothing in this chunk near the waterline
  let any = false
  for (let gz = Math.floor(oz / step); gz <= Math.ceil((oz + CHUNK_SIZE) / step) && !any; gz++)
    for (let gx = Math.floor(ox / step); gx <= Math.ceil((ox + CHUNK_SIZE) / step) && !any; gx++)
      if (terrainHeight(gx * step, gz * step) < WATER_LEVEL + 0.5) any = true
  if (!any) return null

  const depth = new Float32Array(n * n)
  for (let iz = 0; iz < n; iz++)
    for (let ix = 0; ix < n; ix++) {
      const x = ox + ix * LATTICE, z = oz + iz * LATTICE
      // nor in emberfrost: its lava channels can dip under the waterline,
      // and a pond lay in the melt
      depth[iz * n + ix] = inRiverBed(x, z) || biomeWeightsAt(x, z).emberfrost > 0.25 ? -1 : WATER_LEVEL - ground(x, z)
    }

  const positions = [], depths = [], indices = []
  const index = new Map()
  const vert = (ix, iz) => {
    const k = iz * n + ix
    let i = index.get(k)
    if (i === undefined) {
      i = positions.length / 3
      positions.push(ox + ix * LATTICE, WATER_LEVEL, oz + iz * LATTICE)
      depths.push(depth[k])
      index.set(k, i)
    }
    return i
  }
  for (let iz = 0; iz < n - 1; iz++)
    for (let ix = 0; ix < n - 1; ix++) {
      const d00 = depth[iz * n + ix], d10 = depth[iz * n + ix + 1]
      const d01 = depth[(iz + 1) * n + ix], d11 = depth[(iz + 1) * n + ix + 1]
      if (Math.max(d00, d10, d01, d11) <= 0) continue
      const a = vert(ix, iz), b = vert(ix + 1, iz), c = vert(ix, iz + 1), d = vert(ix + 1, iz + 1)
      // the terrain's own diagonal, so depth interpolates exactly as the
      // ground under it does
      indices.push(a, b, c, b, d, c)
    }
  if (!indices.length) return null

  const vd = new VertexData()
  vd.positions = positions
  vd.indices = indices
  vd.normals = new Float32Array(positions.length).map((_, i) => i % 3 === 1 ? 1 : 0)
  const mesh = new Mesh('water', scene)
  vd.applyToMesh(mesh)
  mesh.setVerticesData('aDepth', new Float32Array(depths), false, 1)
  mesh.material = mat
  mesh.isPickable = false
  mesh.alphaIndex = 0
  return mesh
}

/**
 * The lakes: soft-shored water over every hollow near the camera, and a plane
 * to the horizon beyond. `verts` must match the terrain's, so the shoreline is
 * computed against the ground that is actually drawn.
 *
 * Returns { far, chunks, dispose } - `far` is the horizon plane mesh, named
 * 'water' as the single plane always was; the near patches are named 'water'
 * too, so a host skipping that name (picking, placement) skips all of it.
 */
export function createWater(scene, options = {}) {
  const { verts = 17, viewRadius = 1 } = options
  if (!scene) {
    console.error(`${LOG_PREFIX} createWater() called without a scene - water will not render`)
    return null
  }
  const step = CHUNK_SIZE / (verts - 1)

  const far = MeshBuilder.CreateGround('water', { width: FAR_SIZE, height: FAR_SIZE, subdivisions: 1 }, scene)
  far.position.y = WATER_LEVEL
  far.isPickable = false
  // always sorted first among transparent meshes, so it can never be drawn
  // after - and paint over - anything else transparent in the scene
  far.alphaIndex = 0
  const farMat = waterMaterial(scene, 'waterMat', FAR_VERT, FAR_FRAG, ['position'])
  farMat.needDepthPrePass = true
  far.material = farMat

  const nearMat = waterMaterial(scene, 'lakeMat', NEAR_VERT, NEAR_FRAG, ['position', 'aDepth'])
  const chunks = new Map()
  const queue = []

  function update(camX, camZ) {
    const cx0 = Math.floor(camX / CHUNK_SIZE), cz0 = Math.floor(camZ / CHUNK_SIZE)
    for (const [key, mesh] of chunks) {
      const [cx, cz] = key.split(',').map(Number)
      if (Math.abs(cx - cx0) > viewRadius + 1 || Math.abs(cz - cz0) > viewRadius + 1) {
        mesh?.dispose()
        chunks.delete(key)
      }
    }
    queue.length = 0
    for (let dz = -viewRadius; dz <= viewRadius; dz++)
      for (let dx = -viewRadius; dx <= viewRadius; dx++) {
        const key = `${cx0 + dx},${cz0 + dz}`
        if (!chunks.has(key)) queue.push({ key, ox: (cx0 + dx) * CHUNK_SIZE, oz: (cz0 + dz) * CHUNK_SIZE, d: dx * dx + dz * dz })
      }
    queue.sort((a, b) => a.d - b.d)
  }

  let t = 0, prevCX = null, prevCZ = null
  const obs = scene.onBeforeRenderObservable.add(() => {
    t += scene.getEngine().getDeltaTime() * 0.001
    const cam = scene.activeCamera
    if (!cam) return
    for (const mat of [farMat, nearMat]) {
      mat.setFloat('uTime', t)
      syncFogUniforms(mat, scene, cam.position)
    }
    syncWaterLight(scene, farMat, nearMat)
    far.position.x = cam.position.x
    far.position.z = cam.position.z
    const cx = Math.floor(cam.position.x / CHUNK_SIZE), cz = Math.floor(cam.position.z / CHUNK_SIZE)
    if (cx !== prevCX || cz !== prevCZ) { prevCX = cx; prevCZ = cz; update(cam.position.x, cam.position.z) }
    // two a frame - a patch costs a few hundred terrain samples
    for (let i = 0; i < 2 && queue.length; i++) {
      const { key, ox, oz } = queue.shift()
      if (!chunks.has(key)) chunks.set(key, buildLakeChunk(scene, nearMat, ox, oz, step))
    }
  })

  let night = 0
  return {
    far,
    chunks,
    /**
     * The lakes' night look: `texture` (a host's own - e.g. a still, dark water photo) drawn in two
     * layers drifting past each other, `tile` repeats a metre. setNight(0..1) blends to it - 0 the
     * lakes as by day, 1 all night surface (a day/night cycle drives it).
     */
    setNightSurface(texture, tile = 0.14) {
      for (const m of [farMat, nearMat]) { m.setTexture('uNightTex', texture); m.setFloat('uNightTile', tile) }
    },
    setNight(v) {
      v = Math.max(0, Math.min(1, v))
      if (Math.abs(v - night) < 0.002) return
      night = v
      for (const m of [farMat, nearMat]) m.setFloat('uNight', v)
    },
    dispose() {
      scene.onBeforeRenderObservable.remove(obs)
      for (const m of chunks.values()) m?.dispose()
      chunks.clear()
      far.dispose()
      farMat.dispose()
      nearMat.dispose()
    },
  }
}

// the sun's direction and strength from the host's real lights - the water
// used to keep a fixed imaginary sun, and stayed as bright at midnight
function syncWaterLight(scene, ...mats) {
  let sun = null
  for (const light of scene.lights) {
    if (!light.isEnabled() || light.getClassName?.() !== 'DirectionalLight') continue
    if (!sun || light.intensity > sun.intensity) sun = light
  }
  if (!sun) return
  const dir = sun.direction.negate().normalize()
  const col = sun.diffuse.scale(sun.intensity * 1.6)
  for (const m of mats) { m.setVector3('sunDir', dir); m.setColor3('sunColor', col) }
}
