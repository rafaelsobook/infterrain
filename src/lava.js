import { Color3, Mesh, ShaderMaterial, Vector3, VertexData } from '@babylonjs/core'
import { FOG_UNIFORM_NAMES, FOG_UNIFORMS_GLSL, FOG_FACTOR_GLSL } from './fog'
import { biomeWeightsAt, emberFlowAt, LAVA_DEPTH } from './biomes'
import { groundSplatMaps, groundDetailMaps } from './textures'
import { lavaLevelAt } from './world'
import { drawnHeight } from './ground'
import { trackMaterial } from './materials'

// ── Lava ─────────────────────────────────────────────────────────────────────
//
// The molten rock in emberfrost's fissures (biomes.js cuts the fissures, and
// sets the lava a fixed drop under the land's native lie - lavaLevelAt - so it
// runs downhill through them like a slow flow rather than lying dead level).
//
// Built per chunk like the lakes (water.js): a lattice half the terrain's
// grid, each vertex knowing how deep the lava is over the DRAWN ground, and
// the shader fading to nothing where that reaches zero (crisply, a few cm of
// depth: a wide fade smeared it orange over the rock) - so the lava meets the
// basalt in a thin glowing seam, not a polygon edge. The melt is pure
// emission, the light itself - the rafts of crust riding on it (the ground's
// basalt scan, textures.js) are rock, and the sun lights them as it does the
// ground. Each vertex also carries the way the lava runs there (biomes.js
// emberFlowAt) for the shader's flow map.
//
// NOTE ON GLSL COMMENTS: none may contain a semicolon - see fog.js.

const CHUNK = 256
const LATTICE = 8

const VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec2 aLava;
  attribute vec2 aFlow;
  uniform mat4 worldViewProjection;
  varying vec3 vWorld;
  varying vec2 vLava;
  varying vec2 vFlow;
  void main() {
    vWorld = position;
    vLava = aLava;
    vFlow = aFlow;
    gl_Position = worldViewProjection * vec4(position, 1.0);
  }
`

const FRAG = /* glsl */`
#ifndef WEBGL2
#extension GL_OES_standard_derivatives : enable
#endif
  precision highp float;
  uniform float uTime;
  uniform vec3 sunDir;
  uniform vec3 sunColor;
  uniform vec3 ambientColor;
  uniform sampler2D crustTex;
  uniform sampler2D crustNrm;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
  varying vec3 vWorld;
  varying vec2 vLava;
  varying vec2 vFlow;

  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
               mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  // (all of these are read in world space, not turned to the flow - a
  // frame turning with the flow turns a point two thousand units out by
  // metres for a hair of a degree, and the surface broke into grain)
  // the slow warp both of the fields below are read through
  vec2 warp(vec2 p) {
    return vec2(vnoise(p * 0.07), vnoise(p * 0.07 + 4.1));
  }
  // high under a raft of crust, low where the melt is open. fine: the
  // smallest octave's share, let go where a pixel is wider than it
  float rafts(vec2 p, vec2 wp, float fine) {
    vec2 w = p + wp * 5.0;
    return vnoise(w * 0.17) * 0.56 + vnoise(w * 0.5 + 2.3) * 0.28 + mix(0.5, vnoise(w * 1.45 + 8.7), fine) * 0.16;
  }
  // the melt's heat, swirled, hot threads through it
  float swirl(vec2 p, vec2 wp, float fine) {
    vec2 w = p + wp.yx * 3.5;
    return vnoise(w * 0.22) * 0.5 + vnoise(w * 0.7 + 3.0) * 0.3 + mix(0.5, vnoise(w * 2.1 + 7.0), fine) * 0.2;
  }
  // chips of crust broken off and carried in the melt
  float chips(vec2 p) {
    return vnoise(p * 0.75) * 0.6 + vnoise(p * 2.1 + 5.0) * 0.4;
  }

  void main() {
    // A RIVER OF MELT (the host's user, 2026-12-13: the cells "looked
    // stupid", then the black sheet with thin lines read as a hole - "still
    // ugly and odd"). Molten rock running down its channel (vFlow), red at
    // the banks, orange to yellow in streaks drawn out along the fast
    // middle, carrying rafts of crust - the basalt scan, lit by the sun like
    // any rock - banked up against the shores where it is cooler, and chips
    // broken off them. A raft is red hot at its torn edge, the melt showing
    // in a thin bright line there, uneven along it.
    // The flow is a flow map: two copies of the surface carried along it,
    // each restarting every CYC seconds while the other is at its fullest,
    // the restarts staggered over the surface so it never pulses as one
    float depth = vLava.x;
    vec2 q = vWorld.xz;
    // the shore wanders instead of running along the ground's triangles
    float d = depth + (vnoise(q * 0.35) - 0.5) * 0.14 + (vnoise(q * 1.3 + 3.0) - 0.5) * 0.05;
    if (d <= 0.0) discard;
    vec2 flow = vFlow;
    float cyc = 8.0;
    // a pixel's width on the lava, in metres
    float pxM = max(length(vec2(length(dFdx(q)), length(dFdy(q)))), 0.002);
    float fine = 1.0 - smoothstep(0.04, 0.12, pxM);
    float stagger = vnoise(q * 0.025 + 1.7);
    float ph0 = fract(uTime / cyc + stagger), ph1 = fract(uTime / cyc + stagger + 0.5);
    float bl = abs(1.0 - 2.0 * ph0);
    vec2 qa = q - flow * ph0 * cyc, qb = q - flow * ph1 * cyc + vec2(31.0, 17.0);
    float norm = 1.0 / sqrt(bl * bl + (1.0 - bl) * (1.0 - bl));
    vec2 wa = warp(qa), wb = warp(qb);
    float f = 0.5 + (mix(rafts(qa, wa, fine), rafts(qb, wb, fine), bl) - 0.5) * norm;
    float deep = smoothstep(0.0, 0.5, d);
    // more crust toward the banks (cooler, slower), less in the fast middle
    float thr = mix(0.42, 0.57, deep);
    // the raft's edge from the field's own screen gradient - one pixel soft
    // at any distance
    float fw = max(length(vec2(dFdx(f), dFdy(f))), 1e-5);
    float crust = smoothstep(-1.0, 1.0, (f - thr) / fw);
    float distM = abs(f - thr) / fw * pxM;
    float w = 0.035, wv = max(w, pxM * 0.6);
    float edge = (1.0 - smoothstep(wv, wv + pxM * 1.3, distM)) * (w / wv);
    edge *= 0.25 + 0.75 * smoothstep(0.3, 0.7, vnoise(q * 0.7 + 2.0));

    // the melt
    float h = 0.5 + (mix(swirl(qa, wa, fine), swirl(qb + 9.0, wb, fine), bl) - 0.5) * norm;
    float hot = clamp(0.1 + 0.75 * h + 0.3 * deep - 0.25 * smoothstep(thr - 0.1, thr, f), 0.0, 1.0);
    vec3 red = vec3(0.55, 0.06, 0.01), orange = vec3(1.0, 0.3, 0.03), yellow = vec3(1.0, 0.66, 0.2);
    vec3 melt = mix(red, orange, smoothstep(0.15, 0.6, hot));
    melt = mix(melt, yellow, smoothstep(0.66, 0.95, hot) * 0.9);
    melt *= 0.9 + 0.1 * sin(uTime * 2.1 + h * 13.0);
    // a thin skin forming on it as it cools, crazed: the scan's own crevices
    // are the seams it splits along, the melt bright through them and dull
    // red over the skin between. Not on the hottest threads
    float sk = dot(mix(texture2D(crustTex, qa * 0.5 + 3.0).rgb, texture2D(crustTex, qb * 0.5 + 3.0).rgb, bl), vec3(0.299, 0.587, 0.114));
    float seamS = 1.0 - smoothstep(0.035, 0.11, sk);
    float skinW = (1.0 - smoothstep(0.5, 0.92, hot)) * (0.35 + 0.45 * fine);
    melt = mix(melt, mix(melt * vec3(0.5, 0.36, 0.34), melt * 1.12, seamS), skinW);

    // the crust: the basalt scan carried along, charcoal, lit by the sun and
    // the sky, red hot toward its torn edge
    vec2 ua = qa * 0.28, ub = qb * 0.28;
    vec3 cc = mix(texture2D(crustTex, ua).rgb, texture2D(crustTex, ub).rgb, bl);
    vec2 tn = mix(texture2D(crustNrm, ua).rg, texture2D(crustNrm, ub).rg, bl) * 2.0 - 1.0;
    vec3 n = normalize(vec3(tn.x * 1.6, 1.0, tn.y * 1.6));
    float ndl = max(dot(n, normalize(sunDir)), 0.0);
    float cl = dot(cc, vec3(0.299, 0.587, 0.114));
    vec3 crustAlb = mix(vec3(cl), cc, 0.35) * 2.3;
    vec3 crustC = crustAlb * (sunColor * ndl + ambientColor);
    float rim = exp(-max(f - thr, 0.0) / 0.06);
    crustC += mix(red, orange, rim * rim) * rim * 0.75;
    // the chips, small and cooler, only in the open melt
    // (one pixel soft, and gone before they shrink under a pixel)
    float g = 0.5 + (mix(chips(qa), chips(qb + 4.0), bl) - 0.5) * norm;
    float gw = max(length(vec2(dFdx(g), dFdy(g))), 1e-5);
    float chip = smoothstep(-1.0, 1.0, (g - 0.75) / gw) * (1.0 - crust) * (1.0 - smoothstep(0.7, 1.0, hot)) * fine;
    vec3 chipC = crustAlb * (sunColor * 0.6 + ambientColor) + red * 0.35;

    vec3 col = mix(melt, chipC, chip);
    col = mix(col, crustC, crust);
    col += mix(orange, yellow, 0.4) * edge * 0.55;
    // the shore: a hair of white heat where it meets the rock
    float seam = 1.0 - smoothstep(0.0, 0.03, d);
    col = mix(col, yellow, seam * 0.7);
    float a = smoothstep(0.0, 0.015, d) * smoothstep(0.25, 0.55, vLava.y);
    col = mix(col, uFogColor, fogFactor(vWorld) * 0.85);
    gl_FragColor = vec4(col, a);
  }
`

export function lavaMaterial(scene) {
  const mat = new ShaderMaterial('infterrain_lava', scene, { vertexSource: VERT, fragmentSource: FRAG }, {
    attributes: ['position', 'aLava', 'aFlow'],
    uniforms: ['worldViewProjection', 'uTime', 'sunDir', 'sunColor', 'ambientColor', ...FOG_UNIFORM_NAMES],
    samplers: ['crustTex', 'crustNrm'],
    needAlphaBlending: true,
  })
  mat.setFloat('uTime', 0)
  mat.setVector3('sunDir', new Vector3(0.4, 1, 0.3).normalize())
  mat.setColor3('sunColor', new Color3(1, 0.98, 0.9))
  mat.setColor3('ambientColor', new Color3(0.3, 0.3, 0.32))
  // the crust is emberfrost's basalt (textures.js) - rockdirt and a flat
  // normal till it loads, as the ground does
  const { rockdirt } = groundSplatMaps()
  const { flat, normals, basalt } = groundDetailMaps()
  mat.setTexture('crustTex', rockdirt)
  if (flat) mat.setTexture('crustNrm', flat)
  basalt?.whenReady(tex => mat.setTexture('crustTex', tex))
  normals?.basalt?.whenReady(tex => mat.setTexture('crustNrm', tex))
  mat.backFaceCulling = false
  trackMaterial(scene, mat, { lit: true })
  return mat
}

/** The lava over one terrain chunk, or null when the chunk has none. */
export function buildLavaPatch(scene, mat, ox, oz, step) {
  const n = CHUNK / LATTICE + 1
  // cheap reject: any emberfrost at all across the chunk
  let any = false
  for (let i = 0; i <= 4 && !any; i++)
    for (let j = 0; j <= 4 && !any; j++)
      if (biomeWeightsAt(ox + i * 64, oz + j * 64).emberfrost > 0.3) any = true
  if (!any) return null

  const weight = new Float32Array(n * n), level = new Float32Array(n * n), depth = new Float32Array(n * n)
  const flowX = new Float32Array(n * n), flowZ = new Float32Array(n * n)
  for (let iz = 0; iz < n; iz++)
    for (let ix = 0; ix < n; ix++) {
      const x = ox + ix * LATTICE, z = oz + iz * LATTICE, k = iz * n + ix
      const w = biomeWeightsAt(x, z).emberfrost
      weight[k] = w
      if (w < 0.2) { depth[k] = -1; continue }
      // capped over the DRAWN ground too - the grid you stand on can dip
      // a few metres under the exact land between its vertices
      const g = drawnHeight(x, z, step)
      level[k] = Math.min(lavaLevelAt(x, z), g + LAVA_DEPTH)
      depth[k] = level[k] - g
      if (depth[k] > -LATTICE) {
        const [fx, fz] = emberFlowAt(x, z, lavaLevelAt)
        flowX[k] = fx; flowZ[k] = fz
      }
    }
  const positions = [], attrs = [], flows = [], indices = []
  const index = new Map()
  const vert = (ix, iz) => {
    const k = iz * n + ix
    let i = index.get(k)
    if (i === undefined) {
      i = positions.length / 3
      positions.push(ox + ix * LATTICE, level[k], oz + iz * LATTICE)
      attrs.push(depth[k], weight[k])
      flows.push(flowX[k], flowZ[k])
      index.set(k, i)
    }
    return i
  }
  for (let iz = 0; iz < n - 1; iz++)
    for (let ix = 0; ix < n - 1; ix++) {
      const ks = [iz * n + ix, iz * n + ix + 1, (iz + 1) * n + ix, (iz + 1) * n + ix + 1]
      if (ks.some(k => weight[k] < 0.2)) continue
      if (Math.max(...ks.map(k => depth[k])) <= 0) continue
      const a = vert(ix, iz), b = vert(ix + 1, iz), c = vert(ix, iz + 1), d = vert(ix + 1, iz + 1)
      indices.push(a, b, c, b, d, c)
    }
  if (!indices.length) return null
  const vd = new VertexData()
  vd.positions = positions
  vd.indices = indices
  vd.normals = new Float32Array(positions.length).map((_, i) => i % 3 === 1 ? 1 : 0)
  const mesh = new Mesh('infterrain_lava', scene)
  vd.applyToMesh(mesh)
  mesh.setVerticesData('aLava', new Float32Array(attrs), false, 2)
  mesh.setVerticesData('aFlow', new Float32Array(flows), false, 2)
  mesh.material = mat
  mesh.isPickable = false
  mesh.alphaIndex = 1
  return mesh
}
