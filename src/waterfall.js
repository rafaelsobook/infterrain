import { ShaderMaterial } from '@babylonjs/core'
import { FOG_UNIFORM_NAMES, FOG_UNIFORMS_GLSL, FOG_FACTOR_GLSL } from './fog'
import { trackMaterial } from './materials'

// The waterfall's own surfaces (builders.js puts them together):
//   sheet    the falling water - streaks racing down it, foaming white where
//            it breaks, see-through at the edges
//   pool     the plunge pool - clearer and bluer than the swamp lakes, rings
//            of foam pulsing out from where the fall lands, soft shore
//            (aDepth over the drawn ground, the same idea as water.js)
//   creek    the stream a waterfall's pool spills into, running downhill
//            over the ground - streaks travelling along it, clear at the edges
//   column   the rising falls (builders.js) - water running UP a twisting
//            column out of its pond, thinning as it climbs
//   rainbow  a faint bow standing in the spray. Not physically placed
//            against the sun - just always there, the way you remember them
//
// NOTE ON GLSL COMMENTS: none may contain a semicolon - see fog.js.

const NOISE = /* glsl */`
  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
               mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
  }
`

// aSheet: x across the sheet 0..1, y down the sheet 0 (lip) .. 1 (pool)
const SHEET_VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec2 aSheet;
  uniform mat4 worldViewProjection;
  uniform mat4 world;
  uniform float uTime;
  varying vec3 vWorld;
  varying vec2 vSheet;
  void main() {
    vec3 p = position;
    p.x += sin(uTime * 3.0 + aSheet.y * 9.0 + aSheet.x * 5.0) * 0.08 * aSheet.y;
    vWorld = (world * vec4(p, 1.0)).xyz;
    vSheet = aSheet;
    gl_Position = worldViewProjection * vec4(p, 1.0);
  }
`
const SHEET_FRAG = /* glsl */`
  precision highp float;
  uniform float uTime;
  uniform vec3 sunColor;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
${NOISE}
  varying vec3 vWorld;
  varying vec2 vSheet;
  void main() {
    float across = vSheet.x, down = vSheet.y;
    vec2 p = vec2(across * 14.0, down * 5.0 - uTime * 2.6);
    float streak = vnoise(vec2(p.x, p.y * 0.25)) * 0.6 + vnoise(p * vec2(2.0, 0.6)) * 0.4;
    float foam = smoothstep(0.45, 0.85, streak + down * 0.35);
    vec3 water = vec3(0.32, 0.52, 0.55);
    vec3 col = mix(water, vec3(0.92, 0.97, 1.0), foam);
    float light = clamp(length(sunColor) * 1.2, 0.35, 1.1);
    col *= light;
    col += vec3(0.08, 0.1, 0.12) * foam;
    float edge = smoothstep(0.0, 0.12, across) * smoothstep(1.0, 0.88, across);
    float a = (0.55 + foam * 0.4) * edge * smoothstep(0.0, 0.04, down);
    col = mix(col, uFogColor, fogFactor(vWorld));
    gl_FragColor = vec4(col, a);
  }
`

// aPool: x depth over the drawn ground, y distance from where the fall lands
const POOL_VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec2 aPool;
  uniform mat4 worldViewProjection;
  uniform mat4 world;
  varying vec3 vWorld;
  varying float vDepth;
  varying float vImpact;
  void main() {
    vWorld = (world * vec4(position, 1.0)).xyz;
    vDepth = aPool.x;
    vImpact = aPool.y;
    gl_Position = worldViewProjection * vec4(position, 1.0);
  }
`
const POOL_FRAG = /* glsl */`
  precision highp float;
  uniform float uTime;
  uniform vec3 sunColor;
  uniform vec3 uSunDir;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
${NOISE}
  varying vec3 vWorld;
  varying float vDepth;
  varying float vImpact;
  // A POOL (the host user, 2026-12-13: make the water realistic - it was a
  // flat turquoise with foam rings drawn on it). Rings spreading from where
  // the water lands, wind ripples past them, the sky in it where you look
  // along it, its own colour where you look down into it, clearer over the
  // shallows, the sun glinting, foam churning at the impact
  void main() {
    if (vDepth <= 0.0) discard;
    float d = vImpact;
    float near = 1.0 - smoothstep(1.0, 9.0, d);
    float churn = vnoise(vWorld.xz * 0.9 + vec2(uTime * 0.7, uTime * 0.4));
    float rings = sin(d * 2.2 - uTime * 4.0) * 0.5 + 0.5;
    float foam = clamp(near * (rings * 0.35 + churn * 0.75) - 0.25, 0.0, 1.0);
    float shore = 1.0 - smoothstep(0.0, 0.6, vDepth);
    foam = max(foam, shore * smoothstep(0.55, 0.85, churn) * 0.45);
    // the surface: small crossing ripples, broken up where the fall churns it
    vec2 q = vWorld.xz + vec2(vnoise(vWorld.xz * 0.2), vnoise(vWorld.xz * 0.2 + 4.0)) * 2.0;
    vec2 g = vec2(0.0);
    float ph;
    ph = dot(q, vec2(0.8, 0.6)) * 1.9 + uTime * 1.7;   g += 0.025 * 1.9 * cos(ph) * vec2(0.8, 0.6);
    ph = dot(q, vec2(-0.5, 0.87)) * 3.1 + uTime * 2.3; g += 0.016 * 3.1 * cos(ph) * vec2(-0.5, 0.87);
    ph = dot(q, vec2(0.95, -0.3)) * 5.3 + uTime * 3.2; g += 0.009 * 5.3 * cos(ph) * vec2(0.95, -0.3);
    g += vec2(churn - 0.5) * 0.25 * near;
    vec3 N = normalize(vec3(-g.x, 1.0, -g.y));
    vec3 V = normalize(uCamPos - vWorld);
    float fres = 0.02 + 0.98 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
    vec3 R = reflect(-V, N);
    float light = clamp(length(sunColor) * 1.2, 0.35, 1.1);
    vec3 sky = mix(uFogColor, mix(uFogColor, vec3(0.26, 0.44, 0.74), 0.65) * light, pow(clamp(R.y, 0.0, 1.0), 0.55));
    vec3 deep = vec3(0.02, 0.09, 0.1), shallow = vec3(0.1, 0.25, 0.22);
    vec3 col = mix(shallow, deep, clamp(vDepth * 0.4, 0.0, 1.0)) * light;
    col = mix(col, sky, fres);
    col += sunColor * pow(max(dot(R, normalize(uSunDir)), 0.0), 220.0) * 2.2;
    col = mix(col, vec3(0.88, 0.94, 0.96) * light, foam * 0.8);
    float a = mix(mix(0.5, 0.92, smoothstep(0.0, 1.6, vDepth)), 1.0, fres * 0.8);
    a = max(a * smoothstep(0.0, 0.25, vDepth), foam * 0.7 * step(0.0, vDepth));
    col = mix(col, uFogColor, fogFactor(vWorld));
    gl_FragColor = vec4(col, a);
  }
`

// aBow: x 0 inner edge .. 1 outer edge of the band, y along the arc 0..1
const BOW_VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec2 aBow;
  uniform mat4 worldViewProjection;
  uniform mat4 world;
  varying vec2 vBow;
  varying vec3 vWorld;
  void main() {
    vBow = aBow;
    vWorld = (world * vec4(position, 1.0)).xyz;
    gl_Position = worldViewProjection * vec4(position, 1.0);
  }
`
const BOW_FRAG = /* glsl */`
  precision highp float;
  uniform float uTime;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
  varying vec2 vBow;
  varying vec3 vWorld;
  vec3 spectrum(float t) {
    return clamp(vec3(
      abs(t * 6.0 - 3.0) - 1.0,
      2.0 - abs(t * 6.0 - 2.0),
      2.0 - abs(t * 6.0 - 4.0)), 0.0, 1.0);
  }
  void main() {
    vec3 c = spectrum(1.0 - vBow.x * 0.85);
    float band = smoothstep(0.0, 0.2, vBow.x) * smoothstep(1.0, 0.8, vBow.x);
    float ends = smoothstep(0.0, 0.25, vBow.y) * smoothstep(1.0, 0.75, vBow.y);
    float shimmer = 0.75 + 0.25 * sin(uTime * 0.8 + vBow.y * 6.0);
    float a = band * ends * shimmer * 0.32 * (1.0 - fogFactor(vWorld));
    gl_FragColor = vec4(c * a, a);
  }
`

// aFlow: x distance along the creek in units, y across it -1..1, z how
// steeply it is running here 0..1
const CREEK_VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec3 aFlow;
  uniform mat4 worldViewProjection;
  uniform mat4 world;
  varying vec3 vWorld;
  varying vec3 vFlow;
  void main() {
    vWorld = (world * vec4(position, 1.0)).xyz;
    vFlow = aFlow;
    gl_Position = worldViewProjection * vec4(position, 1.0);
  }
`
const CREEK_FRAG = /* glsl */`
  precision highp float;
  uniform float uTime;
  uniform vec3 sunColor;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
${NOISE}
  varying vec3 vWorld;
  varying vec3 vFlow;
  void main() {
    float along = vFlow.x, across = vFlow.y, steep = vFlow.z;
    float speed = 1.2 + steep * 3.0;
    vec2 p = vec2(across * 2.2, along * 0.35 - uTime * speed);
    float n = vnoise(p * vec2(1.0, 1.0)) * 0.6 + vnoise(p * vec2(2.3, 2.0) + 3.1) * 0.4;
    float foam = smoothstep(0.62 - steep * 0.25, 0.95, n) * (0.35 + steep * 0.65);
    float bank = smoothstep(0.55, 1.0, abs(across));
    foam = max(foam, bank * smoothstep(0.4, 0.8, n) * 0.5);
    vec3 col = mix(vec3(0.12, 0.3, 0.32), vec3(0.85, 0.93, 0.92), foam);
    float light = clamp(length(sunColor) * 1.2, 0.35, 1.1);
    col *= light;
    float a = (0.72 + foam * 0.25) * (1.0 - smoothstep(0.7, 1.0, abs(across)));
    col = mix(col, uFogColor, fogFactor(vWorld));
    gl_FragColor = vec4(col, a);
  }
`

// aCol: x round the column 0..1, y up it 0 (pond) .. 1 (top)
// THE RISING COLUMN - a rope of water pouring up (the host's user, 2026-12-13:
// "make the water here more realistic" - it was a tube printed with a blocky
// noise times nine stripes, which read as a checkerboard). Now: clear where you
// look straight into it, white and frothing at its sides (fresnel), thin
// threads of foam running up it each at its own speed, aerated bands climbing,
// bulges travelling up its skin, and the sun glinting off it. aCol: x round
// it 0..1, y up it 0..1
const COLUMN_VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec2 aCol;
  uniform mat4 worldViewProjection;
  uniform mat4 world;
  uniform float uTime;
  varying vec3 vWorld;
  varying vec2 vCol;
  varying vec3 vNrm;
  void main() {
    vec3 p = position;
    float h = aCol.y;
    float a = aCol.x * 6.2831;
    vec2 radial = vec2(cos(a), sin(a));
    // bulges running up its skin, and a slow twist of it
    float bulge = 0.07 * sin(h * 38.0 - uTime * 5.5 + a * 2.0) + 0.04 * sin(h * 71.0 - uTime * 8.0 - a * 3.0);
    p.xz += radial * length(p.xz) * bulge;
    p.x += sin(uTime * 0.7 + h * 4.0) * h * 1.3;
    p.z += cos(uTime * 0.55 + h * 3.1) * h * 1.0;
    vWorld = (world * vec4(p, 1.0)).xyz;
    vNrm = normalize((world * vec4(radial.x, 0.0, radial.y, 0.0)).xyz);
    vCol = aCol;
    gl_Position = worldViewProjection * vec4(p, 1.0);
  }
`
const COLUMN_FRAG = /* glsl */`
  precision highp float;
  uniform float uTime;
  uniform vec3 sunColor;
  uniform vec3 uEye;
  uniform vec3 uSunDir;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
${NOISE}
  varying vec3 vWorld;
  varying vec2 vCol;
  varying vec3 vNrm;
  float hash31(vec3 p) {
    p = fract(p * 0.3183099 + 0.1);
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
  }
  float vn3(vec3 x) {
    vec3 i = floor(x), f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash31(i), hash31(i + vec3(1.0, 0.0, 0.0)), f.x), mix(hash31(i + vec3(0.0, 1.0, 0.0)), hash31(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
               mix(mix(hash31(i + vec3(0.0, 0.0, 1.0)), hash31(i + vec3(1.0, 0.0, 1.0)), f.x), mix(hash31(i + vec3(0.0, 1.0, 1.0)), hash31(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
  }
  void main() {
    float a = vCol.x * 6.2831;
    float h = vCol.y;
    vec2 c = vec2(cos(a), sin(a));
    vec3 V = normalize(uEye - vWorld);
    vec3 N = normalize(vNrm);
    if (dot(N, V) < 0.0) N = -N;
    float facing = clamp(dot(N, V), 0.0, 1.0);
    float fres = pow(1.0 - facing, 2.2);
    // threads of foam running up it (round it with no seam: the noise is
    // read on the circle), each layer at its own speed
    float t1 = vn3(vec3(c * 7.5, h * 9.0 - uTime * 2.4));
    float t2 = vn3(vec3(c * 16.0 + 3.0, h * 20.0 - uTime * 3.9));
    float threads = smoothstep(0.62, 0.92, t1 * 0.55 + t2 * 0.45);
    // aerated bands climbing it
    float band = smoothstep(0.58, 0.86, vn3(vec3(c * 2.2 + 7.0, h * 4.5 - uTime * 1.6)));
    // churning white at its foot, where it tears up out of the pond
    float foot = (1.0 - smoothstep(0.0, 0.035, h)) * (0.5 + 0.5 * t1);
    float foam = clamp(threads * 0.8 + band * 0.5 + foot * 0.9, 0.0, 1.0);
    float light = clamp(length(sunColor) * 1.2, 0.4, 1.15);
    vec3 deep = vec3(0.12, 0.34, 0.4);
    vec3 skin = vec3(0.62, 0.8, 0.86);
    vec3 white = vec3(0.93, 0.97, 1.0);
    vec3 col = mix(deep, skin, fres);
    col = mix(col, white, foam);
    col *= light;
    // the sun off its skin
    vec3 L = normalize(uSunDir);
    float glint = pow(max(dot(reflect(-L, N), V), 0.0), 60.0) * (0.4 + t2);
    col += sunColor * glint * 0.5;
    float alpha = mix(0.32, 0.9, max(foam, fres * 0.85));
    alpha *= smoothstep(1.0, 0.8, h) * smoothstep(0.0, 0.02, h);
    col = mix(col, uFogColor, fogFactor(vWorld));
    gl_FragColor = vec4(col, alpha);
  }
`

function shader(scene, name, vert, frag, attributes, extraUniforms = []) {
  const mat = new ShaderMaterial(name, scene, { vertexSource: vert, fragmentSource: frag }, {
    attributes,
    uniforms: ['worldViewProjection', 'world', 'uTime', 'sunColor', 'uEye', 'uSunDir', ...extraUniforms, ...FOG_UNIFORM_NAMES],
    needAlphaBlending: true,
  })
  mat.setFloat('uTime', 0)
  mat.backFaceCulling = false
  // brightness only - lit:true would also push sunDir/ambient, which these
  // shaders do not declare, so the light colour is synced by hand below
  trackMaterial(scene, mat, { lit: false })
  scene.onBeforeRenderObservable.add(() => {
    let sun = null
    for (const l of scene.lights) if (l.isEnabled() && l.getClassName?.() === 'DirectionalLight' && (!sun || l.intensity > sun.intensity)) sun = l
    if (sun) mat.setColor3('sunColor', sun.diffuse.scale(sun.intensity * 1.6))
    if (sun) mat.setVector3('uSunDir', sun.direction.scale(-1))
    const cam = scene.activeCamera
    if (cam) mat.setVector3('uEye', cam.globalPosition ?? cam.position)
  })
  return mat
}

const cache = new WeakMap()
export function fallsMaterials(scene) {
  let m = cache.get(scene)
  if (m) return m
  m = {
    sheet: shader(scene, 'infterrain_fallsSheet', SHEET_VERT, SHEET_FRAG, ['position', 'aSheet']),
    pool: shader(scene, 'infterrain_fallsPool', POOL_VERT, POOL_FRAG, ['position', 'aPool']),
    bow: shader(scene, 'infterrain_rainbow', BOW_VERT, BOW_FRAG, ['position', 'aBow']),
    column: shader(scene, 'infterrain_risingColumn', COLUMN_VERT, COLUMN_FRAG, ['position', 'aCol']),
    creek: shader(scene, 'infterrain_creek', CREEK_VERT, CREEK_FRAG, ['position', 'aFlow']),
  }
  // drawn just over the ground it is draped on - pulled toward the camera in
  // depth so the two never fight over the same pixels
  m.creek.zOffset = -2
  m.bow.alphaMode = 1 // additive - a rainbow only ever adds light
  m.bow.disableDepthWrite = true
  cache.set(scene, m)
  return m
}
