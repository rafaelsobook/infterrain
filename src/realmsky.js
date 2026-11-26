import { MeshBuilder, Mesh, ShaderMaterial, Vector3, Color3 } from '@babylonjs/core'
import { realmCoordAt } from './realms'

// ── The alien sky ───────────────────────────────────────────────────────────
//
// Out in the Starfallen Beyond (realms.js) there is another world in the sky:
// a great banded planet with a ring round it, low over the horizon, and two
// moons - one cold, one rose. They rise into view as you cross the Hollow
// Graves toward the Beyond, so the first sight of them is from the graves.
//
// Each is a disc facing the camera, far out along its own fixed direction
// (so it sits still in the sky as you walk), drawn with its own shader: lit
// as a sphere from a fixed sun, banded, an atmosphere glowing round its rim,
// no fog - nothing of this world's air is between you and it. Behind anything
// of the world (it is depth-tested), in front of the host's sky colour.
//
// NOTE ON GLSL COMMENTS: none may contain a semicolon - see fog.js.

const VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec2 uv;
  uniform mat4 worldViewProjection;
  varying vec2 vUV;
  void main() {
    vUV = uv;
    gl_Position = worldViewProjection * vec4(position, 1.0);
  }
`

const FRAG = /* glsl */`
  precision highp float;
  uniform float uAlpha;
  uniform float uRadius;
  uniform float uRing;
  uniform float uTilt;
  uniform float uBands;
  uniform float uTime;
  uniform vec3  uColA;
  uniform vec3  uColB;
  uniform vec3  uRingCol;
  uniform vec3  uLight;
  varying vec2 vUV;
  float band(float y) {
    return 0.5 + 0.5 * sin(y * uBands + sin(y * uBands * 0.37 + 1.3) * 1.8);
  }
  void main() {
    vec2 p = vUV * 2.0 - 1.0;
    float d = length(p) / uRadius;
    vec4 col = vec4(0.0);

    // the ring - an ellipse round the planet, tilted, banded
    float ringA = 0.0;
    vec3 ringC = vec3(0.0);
    bool front = false;
    if (uRing > 0.5) {
      float c = cos(uTilt), s = sin(uTilt);
      vec2 q = vec2(p.x * c - p.y * s, p.x * s + p.y * c);
      float e = length(vec2(q.x, q.y / 0.26)) / uRadius;
      float inner = smoothstep(1.35, 1.42, e), outer = 1.0 - smoothstep(2.05, 2.12, e);
      float gaps = 0.55 + 0.45 * sin(e * 38.0) * sin(e * 11.0 + 1.0);
      ringA = inner * outer * gaps * 0.85;
      ringC = uRingCol * (0.7 + 0.3 * sin(e * 23.0));
      front = q.y < 0.0;
    }

    if (d < 1.0) {
      // the planet: a lit sphere, banded, with storms turning slowly in it
      vec3 n = vec3(p / uRadius, sqrt(1.0 - d * d));
      float lit = max(dot(n, normalize(uLight)), 0.0);
      float b = band(n.y * 3.0 + 0.15 * sin(n.x * 6.0 + uTime * 0.02));
      vec3 base = mix(uColA, uColB, b);
      float storm = smoothstep(0.86, 0.92, 1.0 - length(n.xy - vec2(0.25, -0.18)) * 3.0);
      base = mix(base, uColB * 1.3, storm * 0.6);
      vec3 pc = base * (0.12 + 0.95 * lit);
      // atmosphere at the limb
      pc += uColB * pow(1.0 - n.z, 3.0) * 0.6 * (0.3 + lit);
      col = vec4(pc, 1.0);
      // the ring's shadow across the planet
      if (uRing > 0.5) {
        float c = cos(uTilt), s = sin(uTilt);
        vec2 q = vec2(p.x * c - p.y * s, p.x * s + p.y * c);
        float shadowBand = smoothstep(0.02, 0.0, abs(q.y + 0.05 * uRadius)) * 0.5;
        col.rgb *= 1.0 - shadowBand;
      }
      if (front && ringA > 0.0) col.rgb = mix(col.rgb, ringC, ringA);
    } else {
      // outside it: the ring, and the glow of its air
      float halo = exp(-(d - 1.0) * 9.0) * 0.55;
      col = vec4(uColB * halo, halo);
      if (ringA > 0.0) col = vec4(mix(col.rgb, ringC, ringA), max(col.a, ringA));
    }
    col.a *= uAlpha;
    if (col.a < 0.003) discard;
    gl_FragColor = col;
  }
`

const BODIES = [
  // the great planet: violet and teal bands, a pale gold ring
  { dir: [-0.62, 0.3, 0.72], size: 1500, radius: 0.36, ring: 1, tilt: 0.38, bands: 9,
    colA: [0.34, 0.2, 0.55], colB: [0.35, 0.85, 0.85], ringCol: [0.95, 0.85, 0.62], light: [-0.55, 0.35, 0.75] },
  // a cold moon
  { dir: [0.55, 0.42, 0.68], size: 260, radius: 0.85, ring: 0, tilt: 0, bands: 4,
    colA: [0.55, 0.62, 0.72], colB: [0.78, 0.9, 1.0], ringCol: [0, 0, 0], light: [-0.6, 0.3, 0.75] },
  // a rose one, smaller and further
  { dir: [0.1, 0.55, -0.83], size: 160, radius: 0.85, ring: 0, tilt: 0, bands: 6,
    colA: [0.62, 0.3, 0.38], colB: [1.0, 0.62, 0.7], ringCol: [0, 0, 0], light: [0.5, 0.3, 0.8] },
]

/**
 * Hang the alien sky. Called by createOpenWorld (realms on); it shows itself
 * only near and in the Starfallen Beyond. options.distance: how far out the
 * bodies hang (3000 - inside the camera's far plane, past anything drawn).
 */
export function createRealmSky(scene, options = {}) {
  const { distance = 3000 } = options
  const meshes = BODIES.map((b, i) => {
    const mesh = MeshBuilder.CreatePlane(`infterrain_realmsky_${i}`, { size: b.size * distance / 3000 }, scene)
    const mat = new ShaderMaterial(`infterrain_realmsky_mat_${i}`, scene, { vertexSource: VERT, fragmentSource: FRAG }, {
      attributes: ['position', 'uv'],
      uniforms: ['worldViewProjection', 'uAlpha', 'uRadius', 'uRing', 'uTilt', 'uBands', 'uTime', 'uColA', 'uColB', 'uRingCol', 'uLight'],
      needAlphaBlending: true,
    })
    mat.setFloat('uRadius', b.radius)
    mat.setFloat('uRing', b.ring)
    mat.setFloat('uTilt', b.tilt)
    mat.setFloat('uBands', b.bands)
    mat.setColor3('uColA', Color3.FromArray(b.colA))
    mat.setColor3('uColB', Color3.FromArray(b.colB))
    mat.setColor3('uRingCol', Color3.FromArray(b.ringCol))
    mat.setVector3('uLight', Vector3.FromArray(b.light))
    mat.setFloat('uAlpha', 0)
    mat.setFloat('uTime', 0)
    mat.backFaceCulling = false
    mat.disableDepthWrite = true
    mesh.material = mat
    mesh.billboardMode = Mesh.BILLBOARDMODE_ALL
    mesh.isPickable = false
    mesh.alwaysSelectAsActiveMesh = true
    mesh.setEnabled(false)
    return { mesh, mat, dir: new Vector3(...b.dir).normalize() }
  })

  let time = 0, frame = 0, alpha = 0
  const obs = scene.onBeforeRenderObservable.add(() => {
    const cam = scene.activeCamera
    if (!cam) return
    time += scene.getEngine().getDeltaTime() * 0.001
    // how far into the realms the camera is - the bodies rise from the Graves on
    if (frame++ % 10 === 0) {
      const t = realmCoordAt(cam.position.x, cam.position.z)
      const k = Math.min(1, Math.max(0, (t - 4.45) / 0.85))
      alpha = k * k * (3 - 2 * k)
    }
    for (const m of meshes) {
      if (alpha <= 0.004) { if (m.mesh.isEnabled()) m.mesh.setEnabled(false); continue }
      if (!m.mesh.isEnabled()) m.mesh.setEnabled(true)
      m.mesh.position.set(cam.position.x + m.dir.x * distance, cam.position.y + m.dir.y * distance, cam.position.z + m.dir.z * distance)
      m.mat.setFloat('uAlpha', alpha)
      m.mat.setFloat('uTime', time)
    }
  })

  return {
    dispose() {
      scene.onBeforeRenderObservable.remove(obs)
      for (const m of meshes) { m.mesh.dispose(); m.mat.dispose() }
    },
  }
}
