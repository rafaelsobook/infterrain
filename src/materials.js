import { ShaderMaterial, Color3, Vector3 } from '@babylonjs/core'
import { FOG_UNIFORM_NAMES, FOG_UNIFORMS_GLSL, FOG_FACTOR_GLSL, syncFogUniforms } from './fog'
import { syncTerrainLighting } from './terrain'
import { propTexture, TEXTURE_MEAN } from './proctex'
import { SURFACE_GLSL, SURFACE_SHIFT_GLSL, SURFACE_UNIFORMS, SURFACE_SAMPLERS, surfaceFor, applySurface } from './surface'

// ── The props' shader ───────────────────────────────────────────────────────
//
// One shader for everything features.js builds - cacti, ice trees, crystals,
// well stones, planks, cliffs - so they all sit in the same light as the
// ground under them: the same sun and ambient terrain.js reads off the host's
// real lights (syncTerrainLighting), the same fog (fog.js), the same
// hemispheric falloff the terrain uses. A StandardMaterial would be lit by a
// different model entirely and look pasted on.
//
// Colour comes from the geometry (geo.js bakes a per-vertex RGBA: rgb tint,
// alpha a glow mask); the grain from a procedural texture (proctex.js) laid
// on in object space on all three axes, so an instance carries its texture
// with it however it is turned - or, where the host gave one, a real photo
// and its normal map (surface.js: propTextures { color, normal }) - the
// stone's own colour, and the sun catching its every crack. Per material: a fresnel rim (ice, crystal),
// a glow colour scaled by the vertex glow mask (magma, crystal hearts), a
// slow pulse, and wind sway for tall thin things.
//
// Instancing and vertex colour are switched on by Babylon itself - a
// ShaderMaterial defines INSTANCES and VERTEXCOLOR (and binds world0..3 and
// color) whenever the mesh being drawn needs them.
//
// NOTE ON GLSL COMMENTS: none may contain a semicolon - see fog.js.

const VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec3 normal;
#ifdef VERTEXCOLOR
  attribute vec4 color;
#endif
#ifdef INSTANCES
  attribute vec4 world0;
  attribute vec4 world1;
  attribute vec4 world2;
  attribute vec4 world3;
#endif
  uniform mat4 world;
  uniform mat4 viewProjection;
  uniform float uTime;
  uniform float uSway;
  uniform float uSwayHeight;
  uniform float uBob;
  uniform float uSpin;
  varying vec3 vWorld;
  varying vec3 vObj;
  varying vec3 vObjN;
  varying vec4 vColor;
#ifdef SURFACE
  // the instance's own axes (turn and size, and its spin) to bring the
  // relief into the world (and its normal - there is no vNorm then) - and
  // in w, how far its picture is shifted. vTube: geo.js's tube mapping
  attribute vec3 aTube;
  varying vec4 vM0;
  varying vec4 vM1;
  varying vec4 vM2;
  varying vec3 vTube;
#else
  varying vec3 vNorm;
#endif
${SURFACE_SHIFT_GLSL}
  void main() {
#ifdef INSTANCES
    mat4 w = mat4(world0, world1, world2, world3);
#ifdef THIN_INSTANCES
    w = world * w;
#endif
#else
    mat4 w = world;
#endif
    // floating things (the realms' islands) turn slowly on their own axis and
    // rise and fall, each out of step with the next
    vec3 lp = position;
    vec3 ln = normal;
    float ph0 = w[3].x * 0.031 + w[3].z * 0.047;
    if (uSpin != 0.0) {
      float a = uTime * uSpin + ph0 * 7.0;
      float ca = cos(a), sa = sin(a);
      lp.xz = vec2(lp.x * ca - lp.z * sa, lp.x * sa + lp.z * ca);
      ln.xz = vec2(ln.x * ca - ln.z * sa, ln.x * sa + ln.z * ca);
    }
    vec4 wp = w * vec4(lp, 1.0);
    if (uBob > 0.0) wp.y += sin(uTime * 0.45 + ph0 * 11.0) * uBob;
    // wind - grows with height up the object, out of phase from one
    // instance to the next
    if (uSway > 0.0) {
      float h = clamp(position.y / uSwayHeight, 0.0, 1.0);
      float ph = w[3].x * 0.071 + w[3].z * 0.053;
      float s = sin(uTime * 0.9 + ph) + 0.35 * sin(uTime * 2.3 + ph * 1.7);
      wp.x += s * uSway * h * h;
      wp.z += cos(uTime * 0.7 + ph) * uSway * 0.6 * h * h;
    }
    vWorld = wp.xyz;
#ifndef SURFACE
    vNorm = normalize(mat3(w) * ln);
#endif
    vObj = position;
    vObjN = normal;
#ifdef SURFACE
    vTube = aTube;
    vec3 c0 = w[0].xyz;
    vec3 c2 = w[2].xyz;
    if (uSpin != 0.0) {
      float a2 = uTime * uSpin + ph0 * 7.0;
      float ca2 = cos(a2), sa2 = sin(a2);
      vec3 t0 = c0 * ca2 + c2 * sa2;
      c2 = c2 * ca2 - c0 * sa2;
      c0 = t0;
    }
    vec3 sh = sfShift(w[3].xyz);
    vM0 = vec4(c0, sh.x);
    vM1 = vec4(w[1].xyz, sh.y);
    vM2 = vec4(c2, sh.z);
#endif
#ifdef VERTEXCOLOR
    vColor = color;
#else
    vColor = vec4(1.0, 1.0, 1.0, 0.0);
#endif
    gl_Position = viewProjection * wp;
  }
`

const FRAG = /* glsl */`
  precision highp float;
  uniform sampler2D uTex;
  uniform float uTexScale;
  uniform float uTexMix;
  uniform vec3  sunDir;
  uniform vec3  sunColor;
  uniform vec3  ambientColor;
  uniform float uLift;
  uniform vec3  uRimColor;
  uniform float uRimPower;
  uniform vec3  uGlowColor;
  uniform float uPulse;
  uniform float uTime;
  uniform float uFogScale;
  uniform float uGlowSelf;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
${SURFACE_GLSL}
  varying vec3 vWorld;
  varying vec3 vObj;
  varying vec3 vObjN;
  varying vec4 vColor;
#ifdef SURFACE
  varying vec4 vM0;
  varying vec4 vM1;
  varying vec4 vM2;
  varying vec3 vTube;
#else
  varying vec3 vNorm;
#endif
  void main() {
#ifdef SURFACE
    mat3 M = mat3(vM0.xyz, vM1.xyz, vM2.xyz);
    vec3 N0 = normalize(vObjN);
    vec3 n = normalize(M * N0);
#else
    vec3 n = normalize(vNorm);
#endif
    vec3 L = normalize(sunDir);
    float hemi = dot(n, L) * 0.32 + 0.68;
    float cav = 1.0;
    vec3 alb;
#ifdef SURFACE
    // the photo, in metres whatever size this one was grown to, shifted its
    // own way - in place of the grain once it is in
    vec3 q = (vObj * length(vM1.xyz) + vec3(vM0.w, vM1.w, vM2.w)) * uSfScale;
    sfBegin(q, N0);
    // a tube (a beam, a vine, a rope) has the picture running along it
    sfTubeBegin(vTube, vWorld);
    if (uSfMix > 0.0) {
      vec3 ph = sfOnTube > 0.5 ? sfTubePhoto() : sfPhoto(q);
      alb = mix(vColor.rgb, sfAlbedo(ph, vColor.rgb), uSfMix);
    } else {
#endif
      vec3 bw = pow(abs(normalize(vObjN)), vec3(4.0));
      bw /= dot(bw, vec3(1.0));
      vec3 p = vObj * uTexScale;
      float d = texture2D(uTex, p.yz).r * bw.x + texture2D(uTex, p.xz).r * bw.y + texture2D(uTex, p.xy).r * bw.z;
      d = mix(1.0, d / ${TEXTURE_MEAN.toFixed(3)}, uTexMix);
      alb = vColor.rgb * d;
#ifdef SURFACE
    }
    // the relief, near enough to show: its bumps catch the sun harder than
    // the soft light the face itself gets, and the hollows hold some shade
    float k = sfReliefAt(length(uCamPos - vWorld));
    if (k > 0.0) {
      vec3 nr = sfOnTube > 0.5 ? sfTubeRelief(n, k) : normalize(M * sfRelief(q, N0, k));
      hemi += (dot(nr, L) - dot(n, L)) * uSfBump;
      cav = clamp(1.0 - (1.0 - dot(nr, n)) * 1.4, 0.55, 1.0);
    }
#endif

    vec3 col = alb * (sunColor * hemi * mix(1.0, cav, 0.5) + ambientColor * cav + uLift);

    vec3 v = normalize(uCamPos - vWorld);
    float rim = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), uRimPower);
    col += uRimColor * rim;

    float pulse = 1.0 + uPulse * sin(uTime * 1.6 + vWorld.x * 0.13 + vWorld.z * 0.11);
    // the glow: the material's colour, and (uGlowSelf) the vertex's own -
    // so one alien plant can glow teal at one tip and rose at the next
    col += (uGlowColor + vColor.rgb * uGlowSelf) * vColor.a * pulse;

    gl_FragColor = vec4(mix(col, uFogColor, fogFactor(vWorld) * uFogScale), 1.0);
  }
`

const UNIFORMS = ['world', 'viewProjection', 'sunDir', 'sunColor', 'ambientColor', 'uTime', 'uTexScale', 'uTexMix', 'uLift',
  'uRimColor', 'uRimPower', 'uGlowColor', 'uPulse', 'uSway', 'uSwayHeight', 'uFogScale', 'uGlowSelf', 'uBob', 'uSpin', ...FOG_UNIFORM_NAMES]

/**
 * A prop material. Options (all optional):
 *   texture   proctex.js pattern name     texScale  repeats per unit
 *   texMix    0 flat colour .. 1 full grain
 *   rim       [r,g,b] fresnel rim         rimPower
 *   glow      [r,g,b] times vertex alpha  pulse     0..1 glow throb
 *   sway      metres of wind at the top   swayHeight  where "the top" is
 *   lift      extra ambient               fogScale  1 normal, <1 cuts through fog
 *   glowSelf  the vertex colour glows too, times its alpha (0)
 *   bob       metres it rises and falls   spin      radians a second it turns
 *   backFaces true to draw both sides
 *   surface   which of the host's surfaces (`textures` - surface.js) it wears:
 *             a key, false for none (its `texture` key by default)
 *   photoScale, photoTint, photoMix, relief, reliefFar, bumpLight - this
 *             material's own take on its surface's (see surface.js)
 */
export function propMaterial(scene, name, o = {}, textures = {}) {
  const surface = surfaceFor(o, textures)
  const mat = new ShaderMaterial(`infterrain_${name}`, scene, { vertexSource: VERT, fragmentSource: FRAG }, {
    attributes: surface ? ['position', 'normal', 'aTube'] : ['position', 'normal'],
    uniforms: surface ? [...UNIFORMS, ...SURFACE_UNIFORMS] : UNIFORMS,
    samplers: surface ? ['uTex', ...SURFACE_SAMPLERS] : ['uTex'],
    defines: surface ? ['#define SURFACE'] : [],
  })
  mat.setTexture('uTex', propTexture(scene, o.texture ?? 'plain', textures))
  mat.setFloat('uTexScale', o.texScale ?? 0.25)
  mat.setFloat('uTexMix', o.texMix ?? 0.8)
  mat.setColor3('uRimColor', Color3.FromArray(o.rim ?? [0, 0, 0]))
  mat.setFloat('uRimPower', o.rimPower ?? 3)
  mat.setColor3('uGlowColor', Color3.FromArray(o.glow ?? [0, 0, 0]))
  mat.setFloat('uPulse', o.pulse ?? 0)
  mat.setFloat('uSway', o.sway ?? 0)
  mat.setFloat('uSwayHeight', o.swayHeight ?? 10)
  mat.setFloat('uLift', o.lift ?? 0.05)
  mat.setFloat('uFogScale', o.fogScale ?? 1)
  mat.setFloat('uGlowSelf', o.glowSelf ?? 0)
  mat.setFloat('uBob', o.bob ?? 0)
  mat.setFloat('uSpin', o.spin ?? 0)
  mat.setFloat('uTime', 0)
  mat.setVector3('sunDir', new Vector3(0.4, 1, 0.3).normalize())
  mat.setColor3('sunColor', new Color3(1, 0.98, 0.88))
  mat.setColor3('ambientColor', new Color3(0.24, 0.35, 0.18))
  mat.backFaceCulling = !o.backFaces
  // a real photo and normal map (surface.js), once they are in
  if (surface) applySurface(scene, mat, surface, o)
  trackMaterial(scene, mat)
  return mat
}

// ── one per-frame sync for every material the features own ─────────────────
const tracked = new WeakMap()

/** Keep a material's fog, lighting and time uniforms in step with the scene every frame. */
export function trackMaterial(scene, mat, { lit = true } = {}) {
  let entry = tracked.get(scene)
  if (!entry) {
    entry = { mats: new Map(), time: 0 }
    tracked.set(scene, entry)
    scene.onBeforeRenderObservable.add(() => {
      entry.time += scene.getEngine().getDeltaTime() * 0.001
      const cam = scene.activeCamera
      for (const [m, opts] of entry.mats) {
        if (m.isDisposed?.()) { entry.mats.delete(m); continue }
        m.setFloat('uTime', entry.time)
        if (cam) syncFogUniforms(m, scene, cam.position)
        if (opts.lit) syncTerrainLighting(m, scene)
      }
    })
  }
  entry.mats.set(mat, { lit })
  mat.onDisposeObservable.add(() => entry.mats.delete(mat))
}
