import { ShaderMaterial, Color3, Vector3, Vector4, Texture } from '@babylonjs/core'
import { FOG_UNIFORM_NAMES, FOG_UNIFORMS_GLSL, FOG_FACTOR_GLSL } from './fog'
import { propTexture, TEXTURE_MEAN } from './proctex'
import { trackMaterial } from './materials'
import { REALM_GLSL } from './realms'
import { SURFACE_GLSL, SURFACE_SHIFT_GLSL, SURFACE_UNIFORMS, SURFACE_SAMPLERS, surfaceFor, applySurface } from './surface'

// ── The forest's shader ─────────────────────────────────────────────────────
//
// Lit like everything else this package draws (the props' shader, the
// terrain): the host's own sun and ambient (syncTerrainLighting), the same fog
// (fog.js) - so a tree stands in the same light as the ground it grows from.
// On top of that, what makes foliage read as foliage:
//
//   WIND        the whole tree bends from its foot by height squared, in the
//               same breeze the grass bends in (grass.js - one direction, slow
//               gusts rolling across the land), and the leaves flutter on top
//               of it. Everything that grows moves together.
//   SUNLIGHT THROUGH LEAVES   looking toward the sun through a crown, its
//               leaves glow - light passing through, not reflecting off.
//   WRAPPED LIGHT   a crown is not a solid ball: light scatters round into
//               its shade side, so the dark side is never black.
//   EVERY TREE ITS OWN   brightness and a hue between yellow-green and
//               blue-green from a hash of where it stands, and whole groves of
//               broadleaf turned gold, orange and red (uAutumn) - the colour
//               accents that make a wood memorable.
//   BARK        procedural grain (proctex.js) on the wood, laid on in the
//               tree's own space so fissures run up the trunk - or, where
//               the host gave one (propTextures - surface.js), a real photo
//               of bark and its normal map: the wood's own colour, and the
//               sun catching its fissures up close.
//   LEAF PHOTO  optional (setFoliagePhoto - the bushes and the trees' crowns,
//               from the host's own leaf picture): the dense middle of a photo
//               of leaves wrapped round the leaves, mirror-tiled so no seam
//               shows, at the brightness the vertex colour already had - so
//               the crown keeps its baked shade, light and autumn, just made
//               of real leaves.
//   LEAF SHELLS with a photo on, the crown is drawn in layers (treegeo.js's
//               shells - the same faces again, pushed out a little): the solid
//               heart, where the picture's black is the shade inside the
//               plant, and outer layers where the black is CUT AWAY - so you
//               look between real leaf shapes at more leaves beneath, the
//               outline against the sky is leaves instead of facets, and each
//               layer shivers on its own in the wind. Without a photo the
//               layers aren't drawn at all.
//
// Vertex colour comes from treegeo.js: rgb the albedo (shading baked in),
// alpha the leaf mask (0 wood, 1 leaf, above 1: a leaf shell - 1 + how far out, 2 the outermost). Works drawn three ways: as a plain mesh, as an
// InstancedMesh's source (INSTANCES), and with thin instances (THIN_INSTANCES).
//
// NOTE ON GLSL COMMENTS: none may contain a semicolon - see fog.js.

const NOISE_GLSL = /* glsl */`
  float h21(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }
  float vn(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), u.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), u.x), u.y);
  }
`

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
  uniform vec3 uCamPos;
  uniform float uTime;
  uniform float uSway;
  uniform float uSwayHeight;
  uniform float uFlutter;
  uniform float uAutumn;
  uniform float uTintVar;
  uniform float uPhotoMix;
  uniform float uBlossom;
  uniform float uBare;
  varying vec3 vWorld;
  varying vec3 vObj;
  varying vec3 vObjN;
  varying vec4 vColor;
  varying float vAutumn;
  varying float vShell;
  varying vec3 vGlow;
#ifdef SURFACE
  // the tree's own axes (x and y - z is their cross) to bring the bark's
  // relief into the world (and its normal - there is no vNorm then), and in
  // w how far its picture is shifted. vTube: geo.js's tube mapping
  attribute vec3 aTube;
  varying vec4 vM0;
  varying vec4 vM1;
  varying vec3 vTube;
#else
  varying vec3 vNorm;
#endif
${NOISE_GLSL}
${REALM_GLSL}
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
    vec3 root = w[3].xyz;
    float sc = length(w[1].xyz);
    vec4 wp = w * vec4(position, 1.0);
    vec3 nW = normalize(mat3(w) * normal);
    vec4 c = vec4(1.0, 1.0, 1.0, 0.0);
#ifdef VERTEXCOLOR
    c = color;
#endif
    float leaf = min(c.a, 1.0);
    float shell = max(c.a - 1.0, 0.0);
    c.a = leaf;
    vShell = shell;
    // the leaf shells are only there to be cut into leaves by a photo
    if (shell > 0.1 && uPhotoMix <= 0.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    float r = h21(root.xz * 0.37 + 11.0);
    float r2 = h21(root.zx * 0.53 + 3.0);

    // the breeze - grass.js blows the same way
    float far = length(root.xz - uCamPos.xz);
    float windFade = 1.0 - smoothstep(170.0, 260.0, far);
    if (uSway > 0.0 && windFade > 0.0) {
      vec2 windDir = vec2(0.34, 0.94);
      float hn = clamp(position.y / uSwayHeight, 0.0, 1.25);
      float gust = sin(uTime * 0.45 - mod(dot(root.xz, windDir) * 0.035, 6.2832)) * 0.5 + 0.5;
      float sway = sin(uTime * (0.6 + r * 0.25) + r * 6.2832) * 0.6
                 + sin(uTime * (1.05 + r * 0.3) + r * 17.0) * 0.4;
      vec2 bend = windDir * (gust * 0.55 + sway * (0.35 + 0.65 * gust))
                + vec2(-windDir.y, windDir.x) * sin(uTime * 0.8 + r * 9.0) * 0.18;
      vec2 off = bend * hn * hn * uSway * sc * windFade;
      wp.xz += off;
      wp.y -= dot(off, off) * 0.08 / max(hn * uSwayHeight * sc, 0.5);
      if (leaf > 0.5) {
        float fl = sin(uTime * (2.6 + r * 1.4) + dot(position, vec3(2.1, 1.7, 2.9)));
        wp.xyz += nW * fl * uFlutter * sc * (0.35 + 0.65 * gust) * windFade * (1.0 + shell * 1.1);
      }
    }

    // this tree its own - brightness, and its leaves a hue of their own
    float bright = 1.0 + (r - 0.5) * uTintVar;
    vec3 hue = mix(vec3(1.07, 1.0, 0.78), vec3(0.86, 1.0, 1.14), r2);
    c.rgb *= bright * mix(vec3(1.0), hue, leaf);
    // the realms (realms.js) - what each ring of the world has done to its
    // trees, judged at the tree's foot so a whole tree changes together
    float rt = realmCoord(root.xz);
    vec4 rw = realmWeights(rt);
    float rA = realmRamp(rt, 5.0);
    // no autumn in the Tangle - it is always high summer there
    float autumnHere = uAutumn * (1.0 - rw.x);
    // whole groves turned - gold, orange, and here and there a red one
    if (autumnHere > 0.0 && leaf > 0.5) {
      float region = vn(root.xz * 0.0032 + 7.3) * 0.65 + vn(root.xz * 0.011 - 3.1) * 0.35;
      float a = smoothstep(0.6, 0.71, region) * autumnHere * (0.3 + 0.7 * r2);
      vec3 au = mix(vec3(0.6, 0.13, 0.04), vec3(0.85, 0.46, 0.07), smoothstep(0.15, 0.6, r));
      au = mix(au, vec3(0.9, 0.7, 0.15), smoothstep(0.6, 1.0, r));
      float lum = dot(c.rgb, vec3(0.3, 0.55, 0.15));
      c.rgb = mix(c.rgb, au * (0.42 + lum * 2.3), a);
    }

    float realmCol = 0.0;
    vGlow = vec3(0.0);
    if (leaf > 0.5) {
      float lum = dot(c.rgb, vec3(0.3, 0.55, 0.15));
      // the Vinewood Tangle: deep, wet green
      c.rgb = mix(c.rgb, c.rgb * vec3(0.7, 0.94, 0.66), rw.x * 0.85);
      // Bloomvale: two trees in three in blossom - pink, white, a few violet
      if (uBlossom > 0.0) {
        float b = rw.y * uBlossom * step(0.33, r2);
        vec3 bl = r < 0.45 ? vec3(1.0, 0.6, 0.76) : (r < 0.8 ? vec3(1.0, 0.9, 0.93) : vec3(0.8, 0.62, 1.0));
        c.rgb = mix(c.rgb, bl * (0.42 + lum * 1.9), b);
        realmCol = max(realmCol, b);
      }
      // the Hollow Graves: most broadleaf trees bare - not a leaf left, the
      // limbs against the sky - and the rest grey-brown and dying
      if (uBare > 0.0 && r2 < 0.7 * rw.w * uBare) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
      }
      c.rgb = mix(c.rgb, vec3(lum) * vec3(1.05, 0.92, 0.7) * 0.9, rw.w * 0.85);
      realmCol = max(realmCol, rw.w);
      // the Starfallen Beyond: violet, teal, rose and the odd amber crown,
      // lit faintly from inside, the light breathing
      if (rA > 0.0) {
        vec3 ac = r2 < 0.33 ? vec3(0.62, 0.3, 0.95) : (r2 < 0.66 ? vec3(0.2, 0.85, 0.8) : vec3(0.98, 0.42, 0.66));
        ac = mix(ac, vec3(1.0, 0.75, 0.3), step(0.88, r));
        c.rgb = mix(c.rgb, ac * (0.35 + lum * 1.8), rA);
        realmCol = max(realmCol, rA);
        vGlow = ac * rA * (0.1 + 0.12 * realmStrange(rt)) * (0.75 + 0.25 * sin(uTime * 1.3 + r * 20.0));
      }
    } else {
      // the wood: grey in the Graves, pale and strange in the Beyond
      float lw = dot(c.rgb, vec3(0.3, 0.55, 0.15));
      c.rgb = mix(c.rgb, vec3(lw) * vec3(0.92, 0.9, 0.88), rw.w * 0.6);
      c.rgb = mix(c.rgb, vec3(lw) * vec3(0.75, 0.62, 1.0) * 1.3, rA * 0.8);
    }

    vWorld = wp.xyz;
#ifndef SURFACE
    vNorm = nW;
#endif
    vObj = position;
    vObjN = normal;
#ifdef SURFACE
    vTube = aTube;
    vec3 sh = sfShift(root);
    vM0 = vec4(w[0].xyz, sh.x);
    vM1 = vec4(w[1].xyz, sh.y);
#endif
    vColor = c;
    vAutumn = 0.0;
    if (autumnHere > 0.0 && leaf > 0.5) {
      float region2 = vn(root.xz * 0.0032 + 7.3) * 0.65 + vn(root.xz * 0.011 - 3.1) * 0.35;
      vAutumn = smoothstep(0.6, 0.71, region2) * autumnHere * (0.3 + 0.7 * r2);
    }
    // a leaf photo keeps a realm's colour, as it keeps an autumn grove's
    vAutumn = max(vAutumn, realmCol);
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
  uniform float uTrans;
  uniform float uTwoSided;
  uniform sampler2D uPhoto;
  uniform float uPhotoMix;
  uniform float uPhotoScale;
  uniform vec4  uPhotoCrop;
  uniform float uPhotoMean;
  uniform float uPhotoTint;
  uniform float uPhotoCut;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
${SURFACE_GLSL}
  varying vec3 vWorld;
  varying vec3 vObj;
  varying vec3 vObjN;
  varying vec4 vColor;
  varying float vAutumn;
  varying float vShell;
  varying vec3 vGlow;
#ifdef SURFACE
  varying vec4 vM0;
  varying vec4 vM1;
  varying vec3 vTube;
  // the grain is skipped on the bark - read with its gradients, as it may be
  // inside that branch
  #define GRAIN(uv, gx, gy) SF_TEX(uTex, uv, vec4(gx, gy))
#else
  varying vec3 vNorm;
  #define GRAIN(uv, gx, gy) texture2D(uTex, uv)
#endif
  // the photo's crop, mirrored at every edge (a triangle wave, so no seam)
  vec3 photoAt(vec2 q) {
    vec2 m = abs(fract(q * 0.5) * 2.0 - 1.0);
    return texture2D(uPhoto, uPhotoCrop.xy + m * uPhotoCrop.zw).rgb;
  }
  void main() {
#ifdef SURFACE
    vec3 c0 = vM0.xyz;
    vec3 c1 = vM1.xyz;
    mat3 M = mat3(c0, c1, cross(c0, c1) / max(length(c0), 0.0001));
    vec3 N0 = normalize(vObjN);
    vec3 n = normalize(M * N0);
#else
    vec3 n = normalize(vNorm);
#endif
    vec3 v = normalize(uCamPos - vWorld);
    if (uTwoSided > 0.5 && dot(n, v) < 0.0) n = -n;
    float leaf = vColor.a;

    // grain - bark fissures up the wood, a faint mottle on the leaves
    vec3 bw = pow(abs(normalize(vObjN)), vec3(4.0));
    bw /= dot(bw, vec3(1.0));
    vec3 p = vObj * uTexScale;
    float g = 1.0;
#ifdef SURFACE
    // the host's bark: its photo in metres whatever size the tree grew to,
    // shifted its own way - on the wood, once it is in
    vec3 q = (vObj * length(vM1.xyz) + vec3(vM0.w, vM1.w, vM0.w + vM1.w)) * uSfScale;
    sfBegin(q, N0);
    // a trunk, a limb, a vine: the bark running along it
    sfTubeBegin(vTube, vWorld);
  #ifdef WEBGL2
    vec3 pdx = dFdx(p), pdy = dFdy(p);
  #endif
    bool bark = leaf < 0.5 && uSfMix > 0.0;
    if (!bark) {
#endif
      g = GRAIN(p.zy, pdx.zy, pdy.zy).r * bw.x + GRAIN(p.xz, pdx.xz, pdy.xz).r * bw.y + GRAIN(p.xy, pdx.xy, pdy.xy).r * bw.z;
      g = mix(1.0, g / ${TEXTURE_MEAN.toFixed(3)}, uTexMix * (1.0 - leaf * 0.8));
#ifdef SURFACE
    }
#endif
    vec3 alb = vColor.rgb * g;
#ifdef SURFACE
    if (bark) alb = mix(vColor.rgb, sfAlbedo(sfOnTube > 0.5 ? sfTubePhoto() : sfPhoto(q), vColor.rgb), uSfMix);
#endif

    // the leaf photo - its pattern and colour (uPhotoTint: how much the
    // plant's own colour instead), at the vertex colour's own brightness, and
    // in an autumn grove the grove's colour
    if (uPhotoMix > 0.0 && leaf > 0.5) {
      // each side's projection shifted its own way, so the mirroring doesn't
      // line up into a pattern - and each shell its own way, so the layers
      // don't line up either
      vec3 q = vObj * uPhotoScale + vShell * vec3(0.43, 0.27, 0.61);
      vec3 ph = photoAt(q.zy + vec2(0.37, 0.11)) * bw.x + photoAt(q.xz + vec2(0.71, 1.53)) * bw.y + photoAt(q.yx * vec2(1.0, -1.0) + vec2(1.29, 0.62)) * bw.z;
      vec3 lw = vec3(0.3, 0.55, 0.15);
      float pl = dot(ph, lw);
      float rel = pl / max(uPhotoMean, 0.001);
      // an outer layer of leaves: nothing where the picture is dark - and the
      // further out the layer, the fewer leaves are bright enough to be on
      // it, so the outline thins out into single leaves. (Far off the
      // picture blurs to its mean, and the layers close up - never vanish)
      if (vShell > 0.1 && rel < uPhotoCut * mix(1.0, 2.0, vShell)) discard;
      float vl = max(dot(vColor.rgb, lw), 0.001);
      vec3 leafCol = mix(ph, vColor.rgb * (pl / vl), max(vAutumn, uPhotoTint)) * (vl / max(uPhotoMean, 0.001));
      if (vShell > 0.1) {
        // further out, more in the light
        leafCol *= 1.0 + 0.14 * vShell;
      } else {
        // the solid heart: the picture's black is the shade inside the plant
        float lit = smoothstep(uPhotoCut * 0.35, uPhotoCut * 1.7, rel);
        leafCol = mix(vColor.rgb * 0.3, leafCol, lit) * 0.84;
      }
      // berries and blossom (a leaf vertex redder than it is green, outside
      // an autumn grove) keep their own colour
      float green = max(vAutumn, smoothstep(-0.02, 0.05, vColor.g - vColor.r));
      // (a leaf green, not a neon one: the photo a little less saturated and less bright - the host user, 2026-12-13,
      // of the open world looking generated. Autumn keeps its own colour)
      leafCol = mix(leafCol, mix(vec3(dot(leafCol, lw)), leafCol, 0.76) * vec3(0.8, 0.88, 0.78), 1.0 - vAutumn);
      alb = mix(alb, leafCol, uPhotoMix * green);
    }

    vec3 L = normalize(sunDir);
    float ndl = dot(n, L);
    float cav = 1.0;
#ifdef SURFACE
    // the bark's relief, near enough to show: its fissures catch the sun,
    // and hold some shade
    if (leaf < 0.5) {
      float k = sfReliefAt(length(uCamPos - vWorld));
      if (k > 0.0) {
        vec3 nr = sfOnTube > 0.5 ? sfTubeRelief(n, k) : normalize(M * sfRelief(q, N0, k));
        ndl += (dot(nr, L) - ndl) * uSfBump;
        cav = clamp(1.0 - (1.0 - dot(nr, n)) * 1.4, 0.55, 1.0);
      }
    }
#endif
    // (a crown has a side away from the sun: at 0.6 the wrap lit it nearly as bright as the near side - flat, no form)
    float wrap = mix(0.3, 0.38, leaf);
    float diff = clamp((ndl + wrap) / (1.0 + wrap), 0.0, 1.0);
    float sky = 0.72 + 0.28 * n.y;
    // the shade inside a crown: its inner layers of leaves and its underside in its own shadow
    float occ = 1.0 - leaf * (0.36 * (1.0 - smoothstep(0.0, 0.85, vShell)) + 0.22 * smoothstep(0.15, -0.65, n.y));
    vec3 col = alb * (sunColor * (0.32 + 0.68 * diff) * mix(1.0, cav, 0.5) + ambientColor * sky * cav + uLift) * occ;

    // the sun through the leaves
    float back = pow(clamp(dot(-v, L), 0.0, 1.0), 3.0) * leaf;
    col += alb * sunColor * back * uTrans * 0.75 * (0.8 + 0.7 * (1.0 - diff));
    // an alien crown's own light (the realms)
    col += vGlow;

    gl_FragColor = vec4(mix(col, uFogColor, fogFactor(vWorld)), 1.0);
  }
`

const UNIFORMS = ['world', 'viewProjection', 'sunDir', 'sunColor', 'ambientColor', 'uTime', 'uSway', 'uSwayHeight', 'uFlutter',
  'uAutumn', 'uTintVar', 'uTexScale', 'uTexMix', 'uLift', 'uTrans', 'uTwoSided', 'uBlossom', 'uBare',
  'uPhotoMix', 'uPhotoScale', 'uPhotoCrop', 'uPhotoMean', 'uPhotoTint', 'uPhotoCut', ...FOG_UNIFORM_NAMES]

/**
 * A foliage material. Options (all optional):
 *   sway       metres of bend at swayHeight      swayHeight  the tree's height
 *   flutter    metres the leaves shiver          autumn      0..1 how much its groves turn
 *   trans      sun-through-leaves strength       tintVar     brightness spread between trees
 *   texture    proctex.js grain for the wood     texScale, texMix
 *   lift       extra ambient                     twoSided    for thin things seen from both sides
 *   surface    which of the host's surfaces (`textures` - surface.js) the
 *              wood wears: a key, false for none ('bark' by default)
 *   photoScale, photoTint, photoMix, relief, reliefFar, bumpLight - its own
 *              take on that surface's
 */
export function foliageMaterial(scene, name, o = {}, textures = {}) {
  // the host's bark (or a vine's own - o.surface), if it gave one
  const surface = surfaceFor(o, textures, 'bark')
  const mat = new ShaderMaterial(`infterrain_foliage_${name}`, scene, { vertexSource: VERT, fragmentSource: FRAG }, {
    attributes: surface ? ['position', 'normal', 'aTube'] : ['position', 'normal'],
    uniforms: surface ? [...UNIFORMS, ...SURFACE_UNIFORMS] : UNIFORMS,
    samplers: surface ? ['uTex', 'uPhoto', ...SURFACE_SAMPLERS] : ['uTex', 'uPhoto'],
    defines: surface ? ['#define SURFACE'] : [],
  })
  const grain = propTexture(scene, o.texture ?? 'bark', textures)
  mat.setTexture('uTex', grain)
  // no leaf photo until setFoliagePhoto (the sampler still needs something bound)
  mat.setTexture('uPhoto', grain)
  GRAINS.set(mat, grain)
  mat.setFloat('uPhotoMix', 0)
  mat.setFloat('uPhotoScale', 1)
  mat.setVector4('uPhotoCrop', new Vector4(0, 0, 1, 1))
  mat.setFloat('uPhotoMean', 0.25)
  mat.setFloat('uPhotoTint', 0)
  mat.setFloat('uPhotoCut', 0.42)
  mat.setFloat('uTexScale', o.texScale ?? 0.9)
  mat.setFloat('uTexMix', o.texMix ?? 0.55)
  mat.setFloat('uSway', o.sway ?? 0)
  mat.setFloat('uSwayHeight', o.swayHeight ?? 12)
  mat.setFloat('uFlutter', o.flutter ?? 0)
  mat.setFloat('uAutumn', o.autumn ?? 0)
  // the realms: does it blossom in Bloomvale, go bare in the Graves
  mat.setFloat('uBlossom', o.blossom ?? 0)
  mat.setFloat('uBare', o.bare ?? 0)
  mat.setFloat('uTintVar', o.tintVar ?? 0.22)
  mat.setFloat('uTrans', o.trans ?? 0)
  mat.setFloat('uLift', o.lift ?? 0.05)
  mat.setFloat('uTwoSided', o.twoSided ? 1 : 0)
  mat.setFloat('uTime', 0)
  mat.setVector3('uCamPos', Vector3.Zero())
  mat.setVector3('sunDir', new Vector3(0.4, 1, 0.3).normalize())
  mat.setColor3('sunColor', new Color3(1, 0.98, 0.88))
  mat.setColor3('ambientColor', new Color3(0.24, 0.35, 0.18))
  mat.backFaceCulling = !o.twoSided
  if (surface) applySurface(scene, mat, surface, o)
  trackMaterial(scene, mat)
  return mat
}

// a material's leaf photo, and its grain texture to put back in its place
const PHOTOS = new WeakMap()   // mat -> { tex }
const GRAINS = new WeakMap()   // mat -> its grain texture

/** Frees a foliage material's leaf photo, if it has one (with the material). */
export function disposeFoliagePhoto(mat) {
  PHOTOS.get(mat)?.tex.dispose()
  PHOTOS.delete(mat)
}

// bush1.jpg-style leaf photos (a plant shot on black): where the leaves are
// thickest - the lower middle. u0, v0, width, height in texture space (v up)
export const DEFAULT_PHOTO_CROP = [0.36, 0.2, 0.32, 0.3]

/**
 * Leaves made of a photo: `url` (any picture of leaves - a cutout on black is
 * fine, the black between the leaves reads as the depth between them) laid
 * on `mat`'s leaves (a foliageMaterial). Options:
 *   scale  repeats per metre of the plant (0.9 - a leafy patch or two a bush)
 *   crop   [u0, v0, w, h] - the part of the picture used (DEFAULT_PHOTO_CROP)
 *   mix    0..1 how much of it (1)
 *   tint   0: the picture's own colour .. 1: the plant's colour, the picture
 *          only its pattern of leaf and shade (a blue-green spruce stays one)
 *   cut    how dark, against the picture's average, counts as "between the
 *          leaves" and is cut out of the outer layers (0.42)
 * Its brightness is measured once loaded, so the plant stays as bright as
 * its own colour made it. Returns the texture (the material's to keep - it
 * goes with the scene). null url takes the photo off again.
 */
export function setFoliagePhoto(scene, mat, url, { scale = 0.9, crop = DEFAULT_PHOTO_CROP, mix = 1, tint = 0, cut = 0.42 } = {}) {
  // the one it had before goes (the grain stays bound in its place meanwhile)
  const old = PHOTOS.get(mat)
  PHOTOS.delete(mat)
  mat.setFloat('uPhotoMix', 0)
  if (old) {
    mat.setTexture('uPhoto', GRAINS.get(mat))
    old.tex.dispose()
  }
  if (!url) return null
  const tex = new Texture(url, scene, false, true, Texture.TRILINEAR_SAMPLINGMODE)
  PHOTOS.set(mat, { tex })
  tex.anisotropicFilteringLevel = 4
  mat.setTexture('uPhoto', tex)
  mat.setFloat('uPhotoScale', scale)
  mat.setFloat('uPhotoTint', tint)
  mat.setFloat('uPhotoCut', cut)
  mat.setVector4('uPhotoCrop', new Vector4(crop[0], crop[1], crop[2], crop[3]))
  mat.setFloat('uPhotoMix', 0)
  // switched on once its brightness is known, so it never flashes too dark
  // or too bright for a frame
  measurePhoto(url, crop).then(mean => {
    if (PHOTOS.get(mat)?.tex !== tex) return   // replaced, or the material went
    mat.setFloat('uPhotoMean', mean)
    mat.setFloat('uPhotoMix', mix)
  }).catch(err => console.warn('[infterrain] leaf photo: could not load', url, err))
  return tex
}

// the crop's mean luminance (same weights as the shader), off a small copy
function measurePhoto(url, crop) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      const W = 64, H = 64
      const c = document.createElement('canvas')
      c.width = W; c.height = H
      const ctx = c.getContext('2d', { willReadFrequently: true })
      // texture v runs up, the picture's y down
      const sx = crop[0] * img.width, sw = crop[2] * img.width
      const sy = (1 - crop[1] - crop[3]) * img.height, sh = crop[3] * img.height
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, W, H)
      const d = ctx.getImageData(0, 0, W, H).data
      let sum = 0
      for (let i = 0; i < d.length; i += 4) sum += (0.3 * d[i] + 0.55 * d[i + 1] + 0.15 * d[i + 2]) / 255
      resolve(Math.max(0.02, sum / (W * H)))
    }
    img.onerror = reject
    img.src = url
  })
}

/**
 * The same autumn-grove field the shader turns leaves by, for anything on
 * the CPU that should agree with it (falling leaves). 0 green .. 1 turned.
 */
export function autumnAt(x, z) {
  const region = vn(x * 0.0032 + 7.3, z * 0.0032 + 7.3) * 0.65 + vn(x * 0.011 - 3.1, z * 0.011 - 3.1) * 0.35
  const t = Math.min(1, Math.max(0, (region - 0.6) / 0.11))
  return t * t * (3 - 2 * t)
}
function h21(x, y) {
  let a = (x * 0.1031) % 1, b = (y * 0.1031) % 1, c = (x * 0.1031) % 1
  if (a < 0) a += 1
  if (b < 0) b += 1
  if (c < 0) c += 1
  const d = a * (b + 33.33) + b * (c + 33.33) + c * (a + 33.33)
  a += d; b += d; c += d
  const f = ((a + b) * c) % 1
  return f < 0 ? f + 1 : f
}
function vn(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y)
  const fx = x - ix, fy = y - iy
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy)
  const a = h21(ix, iy), b = h21(ix + 1, iy), c = h21(ix, iy + 1), d = h21(ix + 1, iy + 1)
  return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uy
}
