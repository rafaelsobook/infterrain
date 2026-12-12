import { RawTexture, Texture, Vector3 } from '@babylonjs/core'

// ── Real surfaces: a host's photo and its normal map, laid on in 3D ──────────
//
// The props (materials.js) and the forest's wood (foliage.js) are coloured by
// their vertices with a grey grain on top - fine far off, flat and toy-like up
// close. A host can hand a SURFACE instead of a grain, in createOpenWorld's
// `propTextures` - a photo and the normal map made for it:
//
//   { color: 'rock.jpg', normal: 'rocknormal.jpg', scale, tint, relief, far, flipY }
//
// and every material of that key (a material's `surface`, or its `texture`)
// is then drawn with it:
//
//   PHOTO    the picture's own colour, laid on in the thing's own space on all
//            three axes (triplanar - no uvs needed, an instance carries its
//            picture with it however it is turned), mirrored on the faces that
//            look away so it never reads backwards, `scale` repeats a metre
//            whatever size the instance was grown to, and shifted per instance
//            so no two rocks show the same patch. It is shown at the vertex
//            colour's brightness (the shading baked into the geometry stays),
//            and `tint` says how much the vertex colour's hue rules it: 0 the
//            photo as it is .. 1 the vertex colour, the photo only its pattern
//            (a desert's sandstone stays orange, a Tangle vine green).
//   TUBES    trunks, limbs and vines carry their own mapping (geo.js - round
//            the tube and along it): there the picture runs along the vine
//            and up the branch, read once (not three times), its relief in
//            the frame that mapping runs in. `tubeScale`: a whole number of
//            times finer on tubes (1).
//   RELIEF   the normal map in the same projections, blended "whiteout" style
//            (Ben Golus, "Normal Mapping for a Triplanar Shader"), turned into
//            the world with the instance - so the sun catches every crack and
//            fissure and the hollows hold their shade. `relief` deep, fading
//            out by `far` metres (nothing of it shows further off - and nothing
//            of it is read there either). flipY for DirectX-style maps.
//
// Only what a pixel needs is read: a projection under 2% of the blend is
// skipped, the relief beyond `far` - with each read's gradients worked out
// once for the whole pixel (textureGrad, WebGL2), so a read inside a branch
// still finds its right mip level. A material without a surface compiles
// exactly the shader it had (all of this is behind #ifdef SURFACE).
//
// Nothing shows until the pictures have loaded and the photo's average colour
// is measured: the material keeps its old grain meanwhile (a ShaderMaterial
// draws NOTHING while a texture it holds is still loading - so the real ones
// are only bound once they are in, and a missing file leaves the grain).
//
// NOTE ON GLSL COMMENTS: none may contain a semicolon - see fog.js.

export const SURFACE_UNIFORMS = ['uSfMix', 'uSfScale', 'uSfMean', 'uSfTint', 'uSfRelief', 'uSfFar', 'uSfBump', 'uSfFlipY', 'uSfTube']
export const SURFACE_SAMPLERS = ['uSurf', 'uSurfN']

export const SURFACE_GLSL = /* glsl */`
#ifdef SURFACE
  uniform sampler2D uSurf;
  uniform sampler2D uSurfN;
  uniform float uSfMix;
  uniform float uSfScale;
  uniform vec3  uSfMean;
  uniform float uSfTint;
  uniform float uSfRelief;
  uniform float uSfFar;
  uniform float uSfBump;
  uniform float uSfFlipY;
  uniform float uSfTube;
  #ifdef WEBGL2
    #define SF_TEX(s, uv, g) textureGrad(s, uv, (g).xy, (g).zw)
  #else
    #define SF_TEX(s, uv, g) texture2D(s, uv)
  #endif
  // set by sfBegin for the pixel: the projections' weights (those under 2%
  // dropped), which way the surface faces on each axis, and each
  // projection's uv gradients
  vec3 sfB;
  vec3 sfS;
  vec4 sfGX, sfGY, sfGZ;
  // q the point in the picture's space (repeats), N the surface's normal in
  // that same space. Call it where every pixel runs it (not in a branch)
  void sfBegin(vec3 q, vec3 N) {
    vec3 b = pow(abs(N), vec3(4.0));
    b /= dot(b, vec3(1.0));
    sfB = max(b - 0.02, 0.0);
    sfB /= dot(sfB, vec3(1.0));
    sfS = vec3(N.x < 0.0 ? -1.0 : 1.0, N.y < 0.0 ? -1.0 : 1.0, N.z < 0.0 ? -1.0 : 1.0);
  #ifdef WEBGL2
    vec3 dx = dFdx(q), dy = dFdy(q);
    sfGX = vec4(dx.z * sfS.x, dx.y, dy.z * sfS.x, dy.y);
    sfGY = vec4(dx.x * sfS.y, dx.z, dy.x * sfS.y, dy.z);
    sfGZ = vec4(-dx.x * sfS.z, dx.y, -dy.x * sfS.z, dy.y);
  #else
    sfGX = vec4(0.0);
    sfGY = sfGX;
    sfGZ = sfGX;
  #endif
  }
  // the photo, each projection's u mirrored on the side facing away so the
  // picture reads the right way round
  vec3 sfPhoto(vec3 q) {
    vec3 c = vec3(0.0);
    if (sfB.x > 0.0) c += SF_TEX(uSurf, vec2(q.z * sfS.x, q.y), sfGX).rgb * sfB.x;
    if (sfB.y > 0.0) c += SF_TEX(uSurf, vec2(q.x * sfS.y, q.z), sfGY).rgb * sfB.y;
    if (sfB.z > 0.0) c += SF_TEX(uSurf, vec2(-q.x * sfS.z, q.y), sfGZ).rgb * sfB.z;
    return c;
  }
  // a tangent-space normal read off the map, its tilt times k
  vec3 sfTilt(vec2 uv, vec4 g, float flipX, float k) {
    vec3 t = SF_TEX(uSurfN, uv, g).xyz * 2.0 - 1.0;
    t.y *= uSfFlipY;
    t.x *= flipX;
    t.xy *= k;
    return t;
  }
  // the relief: the surface's normal N (same space as q) with the map's
  // bumps on it, k deep. Whiteout blend - each projection's tilt added to
  // the normal turned into that projection's plane
  vec3 sfRelief(vec3 q, vec3 N, float k) {
    vec3 acc = vec3(0.0);
    if (sfB.x > 0.0) {
      vec3 t = sfTilt(vec2(q.z * sfS.x, q.y), sfGX, sfS.x, k);
      t = vec3(t.xy + N.zy, abs(t.z) * N.x);
      acc += t.zyx * sfB.x;
    }
    if (sfB.y > 0.0) {
      vec3 t = sfTilt(vec2(q.x * sfS.y, q.z), sfGY, sfS.y, k);
      t = vec3(t.xy + N.xz, abs(t.z) * N.y);
      acc += t.xzy * sfB.y;
    }
    if (sfB.z > 0.0) {
      vec3 t = sfTilt(vec2(-q.x * sfS.z, q.y), sfGZ, -sfS.z, k);
      t = vec3(t.xy + N.xy, abs(t.z) * N.z);
      acc += t * sfB.z;
    }
    return normalize(acc);
  }
  // the albedo off the photo: the picture at the vertex colour's brightness,
  // or (tint) the vertex colour in the picture's pattern of light and dark
  vec3 sfAlbedo(vec3 photo, vec3 vcol) {
    const vec3 LW = vec3(0.3, 0.55, 0.15);
    float pm = max(dot(uSfMean, LW), 0.02);
    float vl = dot(vcol, LW);
    float pl = dot(photo, LW);
    return mix(photo * (vl / pm), vcol * (pl / pm), uSfTint);
  }
  // ── tubes (geo.js's tube mapping) ──
  // set by sfTubeBegin for the pixel: on a tube or not, where on its picture,
  // that point's screen gradients, and the world position's
  float sfOnTube;
  vec2 sfTuv;
  vec4 sfTG;
  vec3 sfDP1;
  vec3 sfDP2;
  // t the tube mapping (round, along in metres, density), p the world
  // position. Call it where every pixel runs it (not in a branch). WebGL1:
  // no tubes (the three projections instead)
  void sfTubeBegin(vec3 t, vec3 p) {
  #ifdef WEBGL2
    sfOnTube = t.z > 0.0 ? 1.0 : 0.0;
    sfTuv = vec2(t.x, t.y * t.z) * uSfTube;
    sfTG = vec4(dFdx(sfTuv), dFdy(sfTuv));
    sfDP1 = dFdx(p);
    sfDP2 = dFdy(p);
  #else
    sfOnTube = 0.0;
    sfTuv = vec2(0.0);
    sfTG = vec4(0.0);
    sfDP1 = vec3(0.0);
    sfDP2 = vec3(0.0);
  #endif
  }
  vec3 sfTubePhoto() {
    return SF_TEX(uSurf, sfTuv, sfTG).rgb;
  }
  // the relief on a tube, n its world normal: the map's tilt laid in the
  // frame the mapping runs in - the cotangent frame off the screen gradients
  // (Christian Schuler, "Normal Mapping Without Precomputed Tangents")
  vec3 sfTubeRelief(vec3 n, float k) {
    vec3 t = SF_TEX(uSurfN, sfTuv, sfTG).xyz * 2.0 - 1.0;
    t.y *= uSfFlipY;
    t.xy *= k;
    vec3 p2 = cross(sfDP2, n);
    vec3 p1 = cross(n, sfDP1);
    vec3 T = p2 * sfTG.x + p1 * sfTG.z;
    vec3 B = p2 * sfTG.y + p1 * sfTG.w;
    float im = inversesqrt(max(max(dot(T, T), dot(B, B)), 1e-24));
    return normalize(T * (im * t.x) + B * (im * t.y) + n * t.z);
  }
  // how deep the relief is at this distance (0 past uSfFar, none at all
  // with uSfFar 0)
  float sfReliefAt(float dist) {
    if (uSfFar <= 0.0) return 0.0;
    return uSfRelief * (1.0 - smoothstep(uSfFar * 0.55, uSfFar, dist));
  }
#endif
`

// a stable per-instance shift of the picture (its foot's position, hashed),
// so neighbouring rocks of one mesh don't show the same patch - for the
// vertex shaders (w the instance's world matrix)
export const SURFACE_SHIFT_GLSL = /* glsl */`
#ifdef SURFACE
  vec3 sfShift(vec3 foot) {
    vec2 k = floor(foot.xz * 0.5);
    return fract(vec3(sin(dot(k, vec2(12.9898, 78.233))), sin(dot(k, vec2(39.3468, 11.135))), sin(dot(k, vec2(73.156, 52.235)))) * 43758.5453) * 13.0;
  }
#endif
`

// ── textures: one per url per scene, and the stand-ins while there are none ──

const textures = new WeakMap()   // scene -> Map(url -> { tex, ready })
function textureFor(scene, url) {
  let m = textures.get(scene)
  if (!m) { m = new Map(); textures.set(scene, m); scene.onDisposeObservable.addOnce(() => textures.delete(scene)) }
  let e = m.get(url)
  if (!e || e.tex.isDisposed?.()) {
    e = {}
    e.ready = new Promise((resolve, reject) => {
      e.tex = new Texture(url, scene, false, true, Texture.TRILINEAR_SAMPLINGMODE,
        () => resolve(), (msg, ex) => reject(ex ?? new Error(msg ?? `could not load ${url}`)))
    })
    e.tex.wrapU = Texture.WRAP_ADDRESSMODE
    e.tex.wrapV = Texture.WRAP_ADDRESSMODE
    // read at a slant (a cliff face, the side of a trunk) and still sharp
    e.tex.anisotropicFilteringLevel = 8
    m.set(url, e)
  }
  return e
}

const standIns = new WeakMap()   // scene -> { white, flat }
/** A 1x1 white and a 1x1 flat normal - bound while the real pictures load (a sampler always needs something). */
export function surfaceStandIns(scene) {
  let s = standIns.get(scene)
  if (!s) {
    s = {
      white: RawTexture.CreateRGBATexture(new Uint8Array([255, 255, 255, 255]), 1, 1, scene, false, false, Texture.NEAREST_SAMPLINGMODE),
      flat: RawTexture.CreateRGBATexture(new Uint8Array([128, 128, 255, 255]), 1, 1, scene, false, false, Texture.NEAREST_SAMPLINGMODE),
    }
    s.white.name = 'infterrain_surface_white'
    s.flat.name = 'infterrain_surface_flat'
    standIns.set(scene, s)
    scene.onDisposeObservable.addOnce(() => standIns.delete(scene))
  }
  return s
}

// a photo's average colour, measured once per url off a small copy
const means = new Map()   // url -> Promise<[r, g, b]>
function measureMean(url) {
  if (!means.has(url)) {
    means.set(url, new Promise((resolve, reject) => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => {
        const W = 64, H = 64
        const c = document.createElement('canvas')
        c.width = W; c.height = H
        const ctx = c.getContext('2d', { willReadFrequently: true })
        ctx.drawImage(img, 0, 0, W, H)
        const d = ctx.getImageData(0, 0, W, H).data
        const sum = [0, 0, 0]
        for (let i = 0; i < d.length; i += 4) { sum[0] += d[i]; sum[1] += d[i + 1]; sum[2] += d[i + 2] }
        resolve(sum.map(v => Math.max(0.02, v / (W * H * 255))))
      }
      img.onerror = () => { means.delete(url); reject(new Error(`could not load ${url}`)) }
      img.src = url
    }))
  }
  return means.get(url)
}

/** Is this propTextures entry a surface ({ color and/or normal }) rather than a plain grain picture's path? */
export function isSurface(spec) {
  return !!spec && typeof spec === 'object' && (!!spec.color || !!spec.normal)
}

/**
 * The surface a material draws with, if the host gave one: its `surface` key
 * - or the first of a list the host has (['cliff', 'rock']) - false for none,
 * else its `texture`'s.
 */
export function surfaceFor(o, textures, fallbackKey) {
  if (o.surface === false) return null
  for (const key of [].concat(o.surface ?? o.texture ?? fallbackKey)) {
    if (isSurface(textures?.[key])) return textures[key]
  }
  return null
}

// ── how far the relief reaches: the host's ground-bumps setting ─────────────
// terrain.js's setTerrainNormalMaps passes its state on, so one setting (and
// a frame-rate guard turning it off) rules the ground's bumps and these alike:
// off, every surface is drawn flat and not one normal map is read. A
// surface's own `far` is the most it ever reaches.
let reliefState = { enabled: true, distance: Infinity }
const reliefMats = new Map()   // material -> its own far
function applyReliefFar(mat, ownFar) {
  mat.setFloat('uSfFar', reliefState.enabled ? Math.min(ownFar, reliefState.distance ?? Infinity) : 0)
}
/** { enabled, distance } - see terrain.js's setTerrainNormalMaps, which calls this. */
export function setSurfaceRelief(state) {
  reliefState = { enabled: state?.enabled ?? true, distance: state?.distance ?? Infinity }
  for (const [mat, far] of reliefMats) applyReliefFar(mat, far)
}

/**
 * Lays a surface on a ShaderMaterial compiled with SURFACE (SURFACE_UNIFORMS
 * and SURFACE_SAMPLERS among its own). `o` the material's own options, which
 * may override the surface's: photoScale, photoTint, relief, reliefFar.
 * The stand-ins go on at once and the real pictures as each comes in.
 */
export function applySurface(scene, mat, spec, o = {}) {
  const s = surfaceStandIns(scene)
  mat.setTexture('uSurf', s.white)
  mat.setTexture('uSurfN', s.flat)
  mat.setFloat('uSfMix', 0)
  mat.setFloat('uSfScale', o.photoScale ?? spec.scale ?? 0.4)
  mat.setVector3('uSfMean', new Vector3(0.5, 0.5, 0.5))
  mat.setFloat('uSfTint', o.photoTint ?? spec.tint ?? 0.5)
  mat.setFloat('uSfRelief', 0)
  const ownFar = o.reliefFar ?? spec.far ?? 70
  reliefMats.set(mat, ownFar)
  applyReliefFar(mat, ownFar)
  mat.setFloat('uSfBump', o.bumpLight ?? spec.bumpLight ?? 0.85)
  mat.setFloat('uSfFlipY', spec.flipY ? -1 : 1)
  // a whole number of times finer on tubes - a whole number, so no seam round them
  mat.setFloat('uSfTube', Math.max(1, Math.round(o.tubeScale ?? spec.tubeScale ?? 1)))
  let gone = false
  mat.onDisposeObservable.addOnce(() => { gone = true; reliefMats.delete(mat) })
  if (spec.color) {
    const t = textureFor(scene, spec.color)
    Promise.all([t.ready, measureMean(spec.color)]).then(([, mean]) => {
      if (gone) return
      mat.setTexture('uSurf', t.tex)
      mat.setVector3('uSfMean', new Vector3(mean[0], mean[1], mean[2]))
      mat.setFloat('uSfMix', o.photoMix ?? spec.mix ?? 1)
    }).catch(err => console.warn('[infterrain] surface photo: could not load', spec.color, err))
  }
  if (spec.normal) {
    const t = textureFor(scene, spec.normal)
    t.ready.then(() => {
      if (gone) return
      mat.setTexture('uSurfN', t.tex)
      mat.setFloat('uSfRelief', o.relief ?? spec.relief ?? 1)
    }).catch(err => console.warn('[infterrain] surface normal map: could not load', spec.normal, err))
  }
}
