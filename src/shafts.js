import { ShaderMaterial, Mesh, VertexData, Vector3, Color3, Constants } from '@babylonjs/core'
import { FOG_UNIFORM_NAMES, FOG_UNIFORMS_GLSL, FOG_FACTOR_GLSL } from './fog'
import { trackMaterial } from './materials'

// ── Shafts of light ─────────────────────────────────────────────────────────
//
// Sun coming down through the gaps in the canopy, a soft beam from where the
// crowns open to the forest floor - what murky forest air does to light, and
// the single most "come and look" thing a wood can show.
//
// Each shaft is one quad turned round its own axis to face the camera, laid
// along the host's REAL sun: the axis is sunDir (syncTerrainLighting keeps it
// in step with the host's DirectionalLight), so as a day-night cycle moves
// the sun the shafts lean with it - and as the sun weakens they fade, and at
// night (or with the sun under the horizon) there are none. Additive, drawn
// after everything solid, behind trees where trees are in front of them.
//
// Per thin instance: translation = the shaft's foot on the ground, x scale =
// its width, y scale = its length up toward the sun.
//
// NOTE ON GLSL COMMENTS: none may contain a semicolon - see fog.js.

const VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
#ifdef INSTANCES
  attribute vec4 world0;
  attribute vec4 world1;
  attribute vec4 world2;
  attribute vec4 world3;
#endif
  uniform mat4 world;
  uniform mat4 viewProjection;
  uniform vec3 uCamPos;
  uniform vec3 sunDir;
  uniform float uTime;
  varying vec2 vUV;
  varying vec3 vWorld;
  varying float vFade;
  void main() {
#ifdef INSTANCES
    mat4 w = mat4(world0, world1, world2, world3);
#ifdef THIN_INSTANCES
    w = world * w;
#endif
#else
    mat4 w = world;
#endif
    vec3 foot = w[3].xyz;
    float width = length(w[0].xyz);
    float len = length(w[1].xyz);
    vec3 axis = normalize(sunDir);
    vec3 along = foot + axis * (position.y * len);
    vec3 toCam = normalize(uCamPos - along);
    vec3 side = cross(axis, toCam);
    float sl = length(side);
    side = sl > 0.001 ? side / sl : vec3(1.0, 0.0, 0.0);
    // a little wider up top, where the light comes in through the crowns
    vec3 p = along + side * position.x * width * (0.75 + 0.5 * position.y);
    vUV = vec2(position.x + 0.5, position.y);
    vWorld = p;
    // edge-on to the camera a quad is a line - fade it out rather than show that
    vFade = sl;
    gl_Position = viewProjection * vec4(p, 1.0);
  }
`

const FRAG = /* glsl */`
  precision highp float;
  uniform vec3 sunColor;
  uniform float uTime;
  uniform float uStrength;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
  varying vec2 vUV;
  varying vec3 vWorld;
  varying float vFade;
  void main() {
    float across = 1.0 - abs(vUV.x * 2.0 - 1.0);
    across = across * across * (3.0 - 2.0 * across);
    float along = smoothstep(0.0, 0.22, vUV.y) * (1.0 - smoothstep(0.55, 1.0, vUV.y));
    float shimmer = 0.82 + 0.18 * sin(uTime * 0.7 + vWorld.x * 0.21 + vWorld.z * 0.17 + vUV.y * 3.0);
    float d = length(uCamPos - vWorld);
    float nearFade = smoothstep(4.0, 14.0, d);
    float sunUp = smoothstep(0.08, 0.3, dot(sunColor, vec3(0.3, 0.55, 0.15)));
    float a = across * along * shimmer * nearFade * sunUp * smoothstep(0.05, 0.35, vFade) * (1.0 - fogFactor(vWorld)) * uStrength;
    vec3 c = sunColor * vec3(1.15, 1.05, 0.8) * a;
    gl_FragColor = vec4(c, 1.0);
  }
`

/** The shafts' one material - additive, no depth writes, both sides. */
export function shaftMaterial(scene, strength = 0.6) {
  const mat = new ShaderMaterial('infterrain_shafts', scene, { vertexSource: VERT, fragmentSource: FRAG }, {
    attributes: ['position'],
    uniforms: ['world', 'viewProjection', 'sunDir', 'sunColor', 'uTime', 'uStrength', ...FOG_UNIFORM_NAMES],
    needAlphaBlending: true,
  })
  mat.alphaMode = Constants.ALPHA_ADD
  mat.disableDepthWrite = true
  mat.backFaceCulling = false
  mat.setFloat('uStrength', strength)
  mat.setFloat('uTime', 0)
  mat.setVector3('uCamPos', Vector3.Zero())
  mat.setVector3('sunDir', new Vector3(0.4, 1, 0.3).normalize())
  mat.setColor3('sunColor', new Color3(1, 0.98, 0.88))
  trackMaterial(scene, mat)
  return mat
}

/** The unit shaft: a quad across x (-0.5..0.5), along y (0..1). */
export function shaftMesh(scene, material) {
  const vd = new VertexData()
  vd.positions = [-0.5, 0, 0, 0.5, 0, 0, -0.5, 1, 0, 0.5, 1, 0]
  vd.indices = [0, 2, 1, 1, 2, 3]
  const mesh = new Mesh('infterrain_woods_shafts', scene)
  vd.applyToMesh(mesh)
  mesh.material = material
  mesh.isPickable = false
  return mesh
}
