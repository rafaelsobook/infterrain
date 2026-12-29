import { Mesh, VertexData, ShaderMaterial, Vector3, Color3 } from '@babylonjs/core'
import { terrainHeight, zoneBiomeAt, roadDistance, clearingAt, getMountainFactor, mesaTopBlend, campDirtAt, SPAWN_X, SPAWN_Z, spawnAreaSize, riverSplatAt, riverRockAt, lavaLevelAt, riverSurfaceY, riverStrength, WATER_LEVEL } from './world'
import { biomeWeightsAt } from './biomes'
import { lidHeightAt, setSiteGridStep } from './sites'
import { drawnHeight } from './ground'
import { riverCenterX, riverProfileAt } from './river'
import { groundSplatMaps, groundDetailMaps } from './textures'
import { setTerrainStep } from './river'
import { FOG_UNIFORM_NAMES, FOG_UNIFORMS_GLSL, FOG_FACTOR_GLSL, syncFogUniforms } from './fog'
import { forestCover } from './forestmap'
import { REALM_GLSL } from './realms'
import { setSurfaceRelief } from './surface'

const LOG_PREFIX = '[infterrain]'

// Same gate as index.js - progress tracing off by default, warn/error left
// unconditional so real failures still surface. Set both flags to true when
// diagnosing this module inside a host game.
const DEBUG = false
const log = (...args) => { if (DEBUG) console.log(...args) }

const VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec3 normal;
  attribute vec4 aSplat;
  attribute vec4 aBiome;
  attribute vec4 aBiome2;
  uniform mat4 worldViewProjection;
  uniform mat4 world;
  varying vec3 vPos;
  varying vec3 vNorm;
  varying vec4 vSplat;
  varying vec4 vBiome;
  varying vec4 vBiome2;
  // the realm coordinate (realms.js) - smooth over far more than a cell, so a
  // vertex's own is as good as a pixel's
  varying float vRealm;
${REALM_GLSL}
  void main() {
    vPos        = (world * vec4(position, 1.0)).xyz;
    vNorm       = normalize(mat3(world) * normal);
    vSplat      = aSplat;
    vBiome      = aBiome;
    vBiome2     = aBiome2;
    vRealm      = realmCoord(vPos.xz);
    gl_Position = worldViewProjection * vec4(position, 1.0);
  }
`

const FRAG = /* glsl */`
  precision highp float;

  uniform sampler2D grassTex;
  uniform sampler2D grassTex2;
  uniform sampler2D grassTex3;
  uniform sampler2D rockTex;
  uniform sampler2D rockTex2;
  uniform sampler2D roadTex;
  uniform sampler2D cliffTex;
  // the rocky realm's moss (grass2.jpg) between its stones (rockdirt = rock1.jpg)
  uniform sampler2D mossTex;
  // the bumps (normal maps, tangent space): grass (all three grasses),
  // rockdirt, rockdirt2, the cliff rock
  uniform sampler2D grassNrm;
  uniform sampler2D rockNrm;
  uniform sampler2D rockNrm2;
  uniform sampler2D cliffNrm;
  // emberfrost's rock (basalt.jpg - the dark_rock scan) and its bumps
  uniform sampler2D basaltTex;
  uniform sampler2D basaltNrm;

  uniform vec3  sunDir;
  uniform vec3  sunColor;
  uniform vec3  ambientColor;
  uniform float uDist;
  uniform float uTime;
  // bumps drawn out to uNormalFar (0: none, and none sampled), uNormalStrength
  // deep, catching uBumpLight of the sun; uNormalFlipY -1 for DirectX-style maps
  uniform float uNormalFar;
  uniform float uNormalStrength;
  uniform float uBumpLight;
  uniform float uNormalFlipY;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
  varying float vRealm;
${REALM_GLSL}

  // Sampling with gradients worked out ONCE for the whole pixel (WebGL2).
  // Every layer and projection below is skipped where it adds nothing - on
  // open grass that is 5 of the 6 layers and 2 of the 3 projections - and a
  // texture read inside a branch can't find its own mip level reliably
  // (neighbouring pixels may not have taken the branch). With the gradient
  // handed in it doesn't need to: textureGrad is exact anywhere. It also
  // keeps the jump in uv at a stochastic cell's border (each cell has its own
  // offset) from passing for a huge gradient and picking the smallest mip.
  #ifdef WEBGL2
    #define TEX(s, uv, g) textureGrad(s, uv, (g).xy, (g).zw)
  #else
    #define TEX(s, uv, g) texture2D(s, uv)
  #endif

  // per pixel, set in main(): the projections' weights (those under 2% dropped),
  // the world position's screen gradients on each projection's plane, and each
  // projection's normal-map tilt as the layers add theirs in
  vec3 tB;
  vec4 gX, gY, gZ;
  vec2 nAccX, nAccY, nAccZ;

  varying vec3 vPos;
  varying vec3 vNorm;
  varying vec4 vSplat;
  varying vec4 vBiome;
  varying vec4 vBiome2;

  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
               mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }

  vec2 cells(vec2 p) {
    vec2 g = floor(p), f = fract(p);
    float f1 = 8.0, f2 = 8.0;
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec2 o = vec2(float(i), float(j));
        vec2 r = o + vec2(hash21(g + o), hash21(g + o + 17.3)) - f;
        float d = dot(r, r);
        if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }
      }
    }
    return vec2(sqrt(f1), sqrt(f2));
  }

  vec2 hashCell(vec2 p) {
    p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
    return fract(sin(p) * 43758.5453);
  }

  // Anti-tiling: the plane is cut into cells, each drawing the picture at its
  // own random offset, blended into its neighbours only in a band round the
  // cell's border (STOCH_BAND either side of the middle line). The old blend
  // ran across the whole cell, so every pixel averaged four offsets - four
  // reads, and the picture's contrast averaged away with them, which on a
  // normal map would have flattened the bumps to half. Now the middle of a
  // cell is one read, its borders two, its corners four.
  const float STOCH_BAND = 0.2;

  // one layer on one projection plane: its colour, and - when nw > 0 - its
  // normal map's tilt added into acc, weighted nw
  vec3 stochastic(sampler2D tex, sampler2D nrm, vec2 p, vec4 g, float cellSize, float freq, float nw, inout vec2 acc) {
    vec2 q  = p / cellSize;
    vec2 c  = floor(q);
    vec2 bl = smoothstep(0.5 - STOCH_BAND, 0.5 + STOCH_BAND, fract(q));
    vec2 uv = p * freq;
    vec4 gg = g * freq;
    float w00 = (1.0 - bl.x) * (1.0 - bl.y), w10 = bl.x * (1.0 - bl.y);
    float w01 = (1.0 - bl.x) * bl.y,         w11 = bl.x * bl.y;
    vec2 o00 = hashCell(c), o10 = hashCell(c + vec2(1.0, 0.0));
    vec2 o01 = hashCell(c + vec2(0.0, 1.0)), o11 = hashCell(c + vec2(1.0, 1.0));
    bool bump = nw > 0.002;
    vec3 col = vec3(0.0);
    vec2 t = vec2(0.0);
    if (w00 > 0.0) { col += TEX(tex, uv + o00, gg).rgb * w00; if (bump) t += TEX(nrm, uv + o00, gg).rg * w00; }
    if (w10 > 0.0) { col += TEX(tex, uv + o10, gg).rgb * w10; if (bump) t += TEX(nrm, uv + o10, gg).rg * w10; }
    if (w01 > 0.0) { col += TEX(tex, uv + o01, gg).rgb * w01; if (bump) t += TEX(nrm, uv + o01, gg).rg * w01; }
    if (w11 > 0.0) { col += TEX(tex, uv + o11, gg).rgb * w11; if (bump) t += TEX(nrm, uv + o11, gg).rg * w11; }
    if (bump) acc += (t * 2.0 - 1.0) * vec2(1.0, uNormalFlipY) * nw;
    return col;
  }

  // stochastic() with a TURN as well as an offset per cell - for a picture
  // with a grain to it (the basalt scan's strata), which only shifted would
  // still rule the whole plane in parallel rows. The gradients turn with the
  // picture, and its bumps turn back into the plane's own axes
  vec3 stochTurn(sampler2D tex, sampler2D nrm, vec2 p, vec4 g, float cellSize, float freq, float nw, inout vec2 acc) {
    // the cells' borders wander - straight bands between turned copies
    // ruled the ground in a grid
    vec2 q  = (p + (vec2(vnoise(p * 0.045), vnoise(p * 0.045 + 7.0)) - 0.5) * cellSize * 0.9) / cellSize;
    vec2 c  = floor(q);
    vec2 bl = smoothstep(0.5 - STOCH_BAND, 0.5 + STOCH_BAND, fract(q));
    bool bump = nw > 0.002;
    vec3 col = vec3(0.0);
    vec2 t = vec2(0.0);
    for (int k = 0; k < 4; k++) {
      float ox = float(k - (k / 2) * 2), oy = float(k / 2);
      float w = (ox > 0.5 ? bl.x : 1.0 - bl.x) * (oy > 0.5 ? bl.y : 1.0 - bl.y);
      if (w <= 0.0) continue;
      vec2 h = hashCell(c + vec2(ox, oy));
      float cs = cos(h.x * 6.2832), sn = sin(h.x * 6.2832);
      vec2 uv = vec2(cs * p.x - sn * p.y, sn * p.x + cs * p.y) * freq + h;
      vec4 gg = vec4(cs * g.x - sn * g.y, sn * g.x + cs * g.y, cs * g.z - sn * g.w, sn * g.z + cs * g.w) * freq;
      col += TEX(tex, uv, gg).rgb * w;
      if (bump) {
        vec2 tn = (TEX(nrm, uv, gg).rg * 2.0 - 1.0) * vec2(1.0, uNormalFlipY);
        t += vec2(cs * tn.x + sn * tn.y, -sn * tn.x + cs * tn.y) * w;
      }
    }
    if (bump) acc += t * nw;
    return col;
  }

  // a layer across the three projections, each skipped where it adds nothing
  vec3 triplanar(sampler2D tex, sampler2D nrm, float cellSize, float freq, float nw) {
    vec3 col = vec3(0.0);
    if (tB.x > 0.0) col += stochastic(tex, nrm, vPos.yz, gX, cellSize, freq, nw * tB.x, nAccX) * tB.x;
    if (tB.y > 0.0) col += stochastic(tex, nrm, vPos.xz, gY, cellSize, freq, nw * tB.y, nAccY) * tB.y;
    if (tB.z > 0.0) col += stochastic(tex, nrm, vPos.xy, gZ, cellSize, freq, nw * tB.z, nAccZ) * tB.z;
    return col;
  }

  // how deep each kind of ground's bumps read. grassnormal.jpg is a gentle
  // map (average tilt 0.13, the rock maps 0.25-0.39), so it is pushed harder
  const float GRASS_BUMP = 1.6;
  const float ROCK_BUMP  = 1.4;

  void main() {
    vec3 N = normalize(vNorm);
    vec3 tBlend = pow(abs(N), vec3(4.0));
    tBlend /= dot(tBlend, vec3(1.0));
    // the projections actually sampled: under 2% is dropped, and the rest
    // renormalised by taking the 2% off each - continuous, no visible line
    // where a projection starts to count
    tB = max(tBlend - 0.02, 0.0);
    tB /= dot(tB, vec3(1.0));
  #ifdef WEBGL2
    vec3 dpx = dFdx(vPos), dpy = dFdy(vPos);
    gX = vec4(dpx.yz, dpy.yz);
    gY = vec4(dpx.xz, dpy.xz);
    gZ = vec4(dpx.xy, dpy.xy);
  #else
    gX = vec4(0.0); gY = gX; gZ = gX;
  #endif
    nAccX = vec2(0.0); nAccY = vec2(0.0); nAccZ = vec2(0.0);
    float camD = length(vPos - uCamPos);

    // ── what this pixel needs, before any texture is read
    float wE = vBiome.x;
    float wT = vBiome.y;
    float wM = vBiome.z;
    float wC = vBiome.w;
    float wN = vBiome2.x;
    float wsum = wE + wT + wM + wC + wN;

    // the realms (realms.js): what this ring of the world has made of the
    // native land - x vine, y garden, z rocky, w grave, and the alien world
    vec4 rw = realmWeights(vRealm);
    float rV = rw.x, rG = rw.y, rR = rw.z, rY = rw.w;
    float rA = realmRamp(vRealm, 5.0);
    // fine detail (grain, ivy, blossoms, cracks, spores) only near the camera:
    // past ~110 it is smaller than a pixel and deep in the fog
    float near = 1.0 - smoothstep(70.0, 110.0, camD);
    bool fine = near > 0.0;

    float steepness = tBlend.x + tBlend.z;
    float rockBlend = steepness * smoothstep(15.0, 60.0, vPos.y) * 0.70;
    // the steepest faces are bare cliff rock (rock.jpg) - from ~37 degrees,
    // all of it by ~48 (the 16 m ground grid rarely gets much steeper)
    float cliffW = smoothstep(0.3, 0.65, steepness);
    float highRock = smoothstep(90.0, 130.0, vPos.y) * 0.65;
    float hr = highRock * (1.0 - vSplat.y);
    float snowW = smoothstep(155.0, 185.0, vPos.y) * 0.50;

    // the bumps: full near the camera, gone by uNormalFar (and no normal map
    // read past it); snow and sand lie smooth
    float nFade = uNormalFar > 0.0 ? (1.0 - smoothstep(uNormalFar * 0.6, uNormalFar, camD)) * uNormalStrength : 0.0;
    float bumpKeep = nFade * (1.0 - snowW) * (1.0 - wT * 0.85) * (1.0 - wE);

    // ── grass - one of the three pictures, or two while one gives way to the
    // next far from spawn (uDist - the same for every pixel, so these
    // branches cost nothing); the grass bumps ride along with the first
    float t1 = smoothstep(4000.0, 7000.0, uDist);
    float t2 = smoothstep(13000.0, 17000.0, uDist);
    float wG1 = (1.0 - t1) * (1.0 - t2), wG2 = t1 * (1.0 - t2), wG3 = t2;
    vec3 cGrass = vec3(0.0);
    // the rocky realm has stone and moss for ground instead of grass
    float grassW = vSplat.x * (1.0 - rR);
    if (grassW + wM + wN > 0.002) {
      float nwG = grassW * (1.0 - hr) * bumpKeep * GRASS_BUMP;
      if (wG1 > 0.0) { cGrass += triplanar(grassTex,  grassNrm, 48.0, 0.034, nwG) * wG1; nwG = 0.0; }
      if (wG2 > 0.0) { cGrass += triplanar(grassTex2, grassNrm, 48.0, 0.034, nwG) * wG2; nwG = 0.0; }
      if (wG3 > 0.0) { cGrass += triplanar(grassTex3, grassNrm, 48.0, 0.034, nwG) * wG3; }
    }
    // ── the Cragstone Heights: rock1 (rockdirt.jpg - an aerial picture of
    // stony upland, laid out larger than on the slopes so its outcrops read
    // as outcrops) with moss (grass2.jpg) between, the stone the most of it
    if (vSplat.x * rR > 0.002) {
      float stone = rockyStoneShare(vPos.xz);
      float nwS = vSplat.x * rR * (1.0 - hr) * bumpKeep;
      vec3 cStone = vec3(0.0), cMoss = vec3(0.0);
      if (stone > 0.002) cStone = triplanar(rockTex, rockNrm, 40.0, 0.03, nwS * stone * ROCK_BUMP) * 1.15;
      if (stone < 0.998) cMoss = triplanar(mossTex, grassNrm, 44.0, 0.06, nwS * (1.0 - stone) * GRASS_BUMP);
      cGrass = mix(cGrass, mix(cMoss, cStone, stone) * vec3(1.04, 1.0, 0.94), rR);
    }

    // ── road - no bumps of its own; the sand reads its colour too
    vec3 cRoad = vec3(0.0);
    if (vSplat.y > 0.002 || wT > 0.003) cRoad = triplanar(roadTex, roadTex, 36.0, 0.042, 0.0) * vec3(1.12, 0.98, 0.80);

    // ── rock: rockdirt, rockdirt2 up the steep high ground, cliff rock on the
    // steepest faces. The ember and crystal lands read rockdirt's brightness
    float needRock = vSplat.z + hr;
    float nwR = (vSplat.z * (1.0 - hr) + hr) * bumpKeep * ROCK_BUMP;
    float wBase = (1.0 - rockBlend) * (1.0 - cliffW), wDirt = rockBlend * (1.0 - cliffW);
    vec3 cRockBase = vec3(0.0), cRockDirt = vec3(0.0), cCliff = vec3(0.0);
    if ((needRock > 0.002 && wBase > 0.002) || wC > 0.003) cRockBase = triplanar(rockTex, rockNrm, 32.0, 0.095, nwR * wBase);
    if (needRock > 0.002 && wDirt > 0.002) cRockDirt = triplanar(rockTex2, rockNrm2, 44.0, 0.060, nwR * wDirt);
    if (needRock > 0.002 && cliffW > 0.002) cCliff = triplanar(cliffTex, cliffNrm, 40.0, 0.07, nwR * cliffW);
    vec3 cRock = mix(mix(cRockBase, cRockDirt, rockBlend), cCliff, cliffW);

    // emberfrost's basalt (the dark_rock scan, ~2.4 m, laid ~7.5 m to a
    // repeat on the flat - its fine cracks at 3 m read as dried mud - and
    // ~6 m on the walls): turned as well as shifted per cell on the flat, where its
    // strata would rule a plate in rows - on the walls they lie as strata do.
    // Full bumps wherever it is, whatever the splat: it is all rock
    vec3 cBasalt = vec3(0.0);
    if (wE > 0.003) {
      float nwB = wE * nFade * (1.0 - snowW) * ROCK_BUMP;
      if (tB.x > 0.0) cBasalt += stochastic(basaltTex, basaltNrm, vPos.yz, gX, 20.0, 0.17, nwB * tB.x, nAccX) * tB.x;
      if (tB.y > 0.0) cBasalt += stochTurn(basaltTex, basaltNrm, vPos.xz, gY, 18.0, 0.13, nwB * tB.y, nAccY) * tB.y;
      if (tB.z > 0.0) cBasalt += stochastic(basaltTex, basaltNrm, vPos.xy, gZ, 20.0, 0.17, nwB * tB.z, nAccZ) * tB.z;
    }

    // ── each realm's look, laid over the native land's grass and rock (the
    // strange lands paint over it below, wherever they lie)
    vec3 realmGlow = vec3(0.0);
    vec3 alienPal = vec3(1.0);
    float rH = 1.0 - clamp(rV + rG + rR + rY + rA, 0.0, 1.0);
    if (rH > 0.002) {
      // the Heartlands: living meadow. The photo alone is dry straw, one brown
      // from hill to hill - so green where the ground holds water (hollows,
      // banks, the noise's own wet patches), gold where it dries out, turning
      // from one to the other over tens of metres and never in a pattern
      float lie = vnoise(vPos.xz * 0.009 + 21.0) * 0.55 + vnoise(vPos.xz * 0.037 + 2.0) * 0.3 + vnoise(vPos.xz * 0.16) * 0.15;
      float bank = 1.0 - smoothstep(1.0, 12.0, abs(vPos.y - vBiome2.z));
      float lush = smoothstep(0.28, 0.62, lie + bank * 0.25 + (N.y - 0.95) * 1.2);
      vec3 meadow = cGrass * mix(vec3(1.05, 1.03, 0.76), vec3(0.76, 1.02, 0.62), lush) + vec3(0.0, 0.010, 0.0) * lush;
      cGrass = mix(cGrass, meadow, rH);
    }
    if (rV > 0.002) {
      // the Vinewood Tangle: lusher and darker, deep undergrowth in patches,
      // and up close ivy - tendrils and leaves - creeping over it all
      float und = vnoise(vPos.xz * 0.018) * 0.6 + vnoise(vPos.xz * 0.07 + 5.0) * 0.4;
      vec3 lush = cGrass * vec3(0.6, 0.92, 0.5) + vec3(0.0, 0.018, 0.004);
      lush = mix(lush, lush * vec3(0.62, 0.72, 0.6), smoothstep(0.45, 0.8, und));
      if (fine) {
        vec2 q = vPos.xz * 0.5;
        float wv = vnoise(q * 0.45) * 3.0;
        float l1 = abs(fract(q.x * 0.33 + wv) - 0.5);
        float l2 = abs(fract(q.y * 0.29 - wv * 0.8 + 0.3) - 0.5);
        float tendril = 1.0 - smoothstep(0.012, 0.04, min(l1, l2));
        vec2 lc = floor(vPos.xz * 2.1);
        float leafDot = step(0.45, hash21(lc)) * (1.0 - smoothstep(0.16, 0.34, length(fract(vPos.xz * 2.1) - 0.5)));
        float ivy = max(tendril * 0.85, leafDot) * smoothstep(0.3, 0.6, und) * near;
        lush = mix(lush, mix(vec3(0.07, 0.2, 0.05), vec3(0.2, 0.4, 0.1), hash21(lc + 3.0)), ivy);
      }
      cGrass = mix(cGrass, lush, rV);
      cRock = mix(cRock, cRock * vec3(0.6, 0.86, 0.5), rV * 0.65);
    }
    if (rG > 0.002) {
      // Bloomvale: fresher grass, and beds of flowers in bands of colour
      // (realms.js bedPhase / bedMask - the flower props fill the same bands
      // up close). From afar a bed is its colour with leaves showing through
      // - but within ~45 m, where the flowers themselves stand (realmprops.js,
      // the host's photos), the ground under them is their leaves and soil,
      // the colour only a hint: painted petals under real ones read as
      // dyed earth. (No painted blossoms on the ground any more - round
      // dots of petal colour in the beds and wild between them, taken out
      // 2026-12: the host wants flowers only from its own photos)
      vec3 fresh = cGrass * vec3(0.92, 1.16, 0.74) + vec3(0.012, 0.03, 0.0);
      float bed = bedMask(vPos.xz);
      float ph = bedPhase(vPos.xz);
      vec3 bc = bedColor(floor(ph));
      float bedPaint = mix(0.1, 0.62, smoothstep(28.0, 58.0, camD));
      vec3 gg = mix(fresh, mix(fresh * 0.74, bc, bedPaint), bed);
      if (fine) {
        float rows = abs(fract(ph * 5.0) - 0.5) * 2.0;
        gg = mix(gg, fresh * 0.62, bed * (1.0 - smoothstep(0.1, 0.4, rows)) * near);
      }
      cGrass = mix(cGrass, gg, rG);
    }
    if (rY > 0.002) {
      // the Hollow Graves: the grass dead and grey, bare earth showing
      // through, the stone gone cold
      float l = luma(cGrass);
      vec3 dead = vec3(l) * vec3(1.1, 0.98, 0.8) * 0.82 + vec3(0.02, 0.015, 0.0);
      float soil = smoothstep(0.5, 0.78, vnoise(vPos.xz * 0.045 + 9.0));
      dead = mix(dead, vec3(0.15, 0.12, 0.1) * (0.7 + l), soil * 0.65);
      cGrass = mix(cGrass, dead, rY);
      cRock = mix(cRock, vec3(luma(cRock)) * vec3(0.86, 0.9, 1.0), rY * 0.75);
    }
    if (rA > 0.002) {
      // the Starfallen Beyond: violet, teal and rose for green, blue stone,
      // and under it all a net of veins pulsing with light - brighter, and
      // the net finer, the further from home (realmStrange)
      float st = realmStrange(vRealm);
      float hueF = vnoise(vPos.xz * 0.0035 + 3.0) * 0.6 + vnoise(vPos.xz * 0.013) * 0.4;
      alienPal = mix(vec3(0.55, 0.3, 0.9), vec3(0.16, 0.74, 0.7), smoothstep(0.38, 0.62, hueF));
      alienPal = mix(alienPal, vec3(0.92, 0.3, 0.6), smoothstep(0.68, 0.84, hueF) * 0.85);
      cGrass = mix(cGrass, alienPal * (0.3 + luma(cGrass) * 1.5), rA);
      cRock = mix(cRock, vec3(luma(cRock)) * vec3(0.42, 0.5, 0.92) * 1.5, rA);
      cRoad = mix(cRoad, vec3(luma(cRoad)) * vec3(0.9, 0.8, 1.05), rA * 0.65);
      vec2 vw = vPos.xz * 0.055 + vec2(vnoise(vPos.xz * 0.018), vnoise(vPos.xz * 0.018 + 4.0)) * 2.2;
      vec2 cc = cells(vw);
      float vein = 1.0 - smoothstep(0.0, 0.03 + 0.02 * st, cc.y - cc.x);
      float pulse = 0.55 + 0.45 * sin(uTime * 1.2 + cc.x * 9.0 + vPos.x * 0.02);
      vec3 vc = mix(vec3(0.25, 1.0, 0.9), vec3(1.0, 0.3, 0.85), smoothstep(0.3, 0.7, hueF));
      realmGlow += vc * vein * pulse * rA * (0.55 + 0.45 * st) * 0.9;
      cGrass *= 1.0 - vein * 0.15 * rA;
      if (fine) {
        // spores glowing in the moss
        vec2 sc = floor(vPos.xz * 1.7);
        float spot = step(0.93, hash21(sc + 7.0)) * (1.0 - smoothstep(0.06, 0.2, length(fract(vPos.xz * 1.7) - 0.5))) * near;
        realmGlow += mix(vec3(0.4, 1.0, 0.8), vec3(1.0, 0.5, 0.9), hash21(sc)) * spot * rA * (0.5 + 0.5 * sin(uTime * 2.0 + hash21(sc + 2.0) * 30.0));
      }
    }

    float gv = 0.88 + vSplat.w * 0.24;
    cGrass *= gv;

    vec3 alb = cGrass * vSplat.x
             + cRoad  * vSplat.y
             + cRock  * vSplat.z;

    alb = mix(alb, cRock, hr);
    alb = mix(alb, vec3(0.88, 0.90, 0.94), snowW);

    // ── biomes (biomes.js) - recoloured from the textures already sampled
    // above rather than new ones, so a strange land costs arithmetic, not
    // twelve more texture taps per layer
    // the realms' light - only on native land off the roads (a strange land
    // keeps its own look, and a road reads as a road)
    vec3 glow = realmGlow * (1.0 - clamp(wsum, 0.0, 1.0)) * (1.0 - vSplat.y * 0.6);
    if (wsum > 0.003) {
      // Each biome's look is worked out only where that biome is - they used
      // to be computed everywhere in the wilds and weighted to nothing, about
      // a hundred noise lookups a pixel. And the fine detail (grain, ripples,
      // pebbles, cracks, blossoms, glints) only near the camera (near, fine)
      float detail = 0.5;
      if (fine && wE + wC > 0.003) detail = mix(0.5, vnoise(vPos.xz * 0.35) * 0.5 + vnoise(vPos.xz * 1.7) * 0.5, near);
      vec3 b = vec3(0.0);
      if (wE > 0.003) {
        // basalt: the scan, lifted a little (it is near black) and varied
        // over tens of metres so no stretch of it repeats another, with ash
        // settled in drifts on the flats - burnt off near the lava
        // (charcoal, not the scan's brown - under a warm sun it read as mud),
        // with rust-red scoria showing through in places
        float macro = vnoise(vPos.xz * 0.011 + 2.0) * 0.6 + vnoise(vPos.xz * 0.043) * 0.4;
        vec3 basalt = mix(vec3(luma(cBasalt)), cBasalt, 0.4) * vec3(0.94, 0.96, 1.04) * (0.95 + 0.65 * macro);
        float scoria = smoothstep(0.6, 0.82, vnoise(vPos.xz * 0.016 + 31.0) * 0.7 + vnoise(vPos.xz * 0.07 + 2.0) * 0.3);
        basalt = mix(basalt, vec3(0.2, 0.095, 0.065) * (0.55 + luma(cBasalt) * 3.0), scoria * 0.55);
        float ash = smoothstep(0.52, 0.78, vnoise(vPos.xz * 0.021 + 17.0) * 0.65 + vnoise(vPos.xz * 0.085 + 4.0) * 0.35)
                  * smoothstep(0.78, 0.95, N.y) * smoothstep(1.5, 4.0, vPos.y - vBiome2.y);
        basalt = mix(basalt, vec3(0.25, 0.235, 0.22) * (0.7 + luma(cBasalt) * 2.4), ash * 0.75);
        b += basalt * wE;
      }
      if (wT > 0.003) {
        // sand - ripples that wander and fade in and out rather than ruling
        // the whole dune field in parallel lines, darker drifts, a few pebbles
        float drift = vnoise(vPos.xz * 0.018);
        float ripple = 0.0;
        if (fine) {
          float rp = dot(vPos.xz, vec2(0.8, 0.6)) * 1.5 + vnoise(vPos.xz * 0.09) * 7.0;
          ripple = (sin(rp) * 0.5 + 0.5) * smoothstep(0.3, 0.8, vnoise(vPos.xz * 0.04 + 3.0)) * max(near, 0.45);
        }
        // (a real sand's tone, the photo's grain in it, the ripples' shade - it was a near-white yellow under the sun, blank)
        vec3 sand = vec3(0.7, 0.6, 0.47) * (0.66 + luma(cRoad) * 0.75) * (0.8 + drift * 0.36) * (0.9 + ripple * 0.16);
        if (fine) {
          float pebble = step(0.985, hash21(floor(vPos.xz * 2.2)));
          sand = mix(sand, vec3(0.32, 0.27, 0.22), pebble * 0.7 * near);
        }
        b += sand * wT;
      }
      if (wM > 0.003) {
        // meadow - bright grass (the round painted blossoms that dotted it
        // were taken out in 2026-12 - flowers only from the host's photos)
        // (a meadow green, not a neon one)
        vec3 meadow = vec3(0.33, 0.56, 0.3) * (0.62 + luma(cGrass) * 1.1);
        b += meadow * wM;
      }
      if (wC > 0.003) {
        // crystal - pale stone, a few long thin cracks in it (the cell net
        // that split all of it read as cheap tiling - the host's user,
        // 2026-12-13): an isoline of warped noise, its distance in metres,
        // at least a pixel wide far off
        float crack = 0.0;
        {
          vec2 cq = vPos.xz + vec2(vnoise(vPos.xz * 0.02), vnoise(vPos.xz * 0.02 + 9.0)) * 24.0;
          float c0 = vnoise(cq * 0.06);
          float cgx = vnoise((cq + vec2(0.3, 0.0)) * 0.06) - c0;
          float cgz = vnoise((cq + vec2(0.0, 0.3)) * 0.06) - c0;
          float cd = abs(c0 - 0.5) / max(length(vec2(cgx, cgz)) / 0.3, 0.0005);
          float cpx = max(length(vec2(length(dpx.xz), length(dpy.xz))), 0.002);
          float cw = 0.03 + 0.05 * vnoise(vPos.xz * 0.05 + 2.0);
          float cwv = max(cw, cpx * 0.6);
          crack = (1.0 - smoothstep(cwv, cwv + cpx * 1.3, cd)) * (cw / cwv) * smoothstep(0.35, 0.6, vnoise(vPos.xz * 0.015 + 5.0));
        }
        vec3 pale = mix(vec3(0.76, 0.75, 0.82), vec3(luma(cRockBase)) * vec3(1.0, 1.0, 1.08), 0.35) * (0.74 + luma(cRockBase) * 0.5) * (0.88 + detail * 0.24) * (1.0 - crack * 0.55);
        b += pale * wC;
      }
      if (wN > 0.003) b += (cGrass * vec3(0.38, 0.58, 0.42) + vec3(0.012, 0.03, 0.022)) * wN;
      alb = mix(alb, b / max(wsum, 0.0001), clamp(wsum, 0.0, 1.0) * (1.0 - vSplat.y * 0.75));

      if (wE > 0.003) {
        // THE LAVA'S HEAT ON THE ROCK (the host's user, 2026-12-13, twice: the
        // plate net and the orange smear "looks stupid", then thin glowing
        // lines laid over the hills "still ugly and odd" - fire has no
        // business on cold rock twenty metres over the melt, and cracks of it
        // in the banks read as worms of neon). The plates are cold basalt.
        // The heat is only at the lava: the rock it touches red hot in a
        // thin skin, brightest in the scan's own crevices, and the melt's
        // light on the rock above - LIGHT, the rock's own colour times it, so
        // it shows the rock instead of painting over it, gone within metres
        float over = vPos.y - vBiome2.y;
        if (over < 4.5 && over > -0.4) {
          float px = max(length(vec2(length(dpx.xz), length(dpy.xz))), 0.002);
          float flick = 0.82 + 0.18 * sin(uTime * 1.3 + vnoise(vPos.xz * 0.15) * 9.0);
          vec3 deep = vec3(0.7, 0.09, 0.015);
          glow += alb * vec3(1.0, 0.4, 0.13) * 2.6 * exp(-max(over, 0.0) / 1.0) * flick * wE;
          float seam = 1.0 - smoothstep(0.035, 0.12, luma(cBasalt));
          float skin = 1.0 - smoothstep(0.0, 0.3 + px, over);
          glow += deep * skin * (0.2 + 0.8 * seam) * flick * wE;
        }
      }
      if (wC > 0.003 && fine) {
        // shards of crystal in the stone catching the light
        vec2 sc = floor(vPos.xz * 2.5);
        vec2 so = fract(vPos.xz * 2.5) - 0.5;
        float shard = step(0.965, hash21(sc)) * (1.0 - smoothstep(0.05, 0.16, length(so))) * near;
        float tw = 0.45 + 0.55 * sin(uTime * 2.4 + hash21(sc + 9.0) * 40.0);
        vec3 tintC = mix(vec3(0.45, 0.85, 1.0), vec3(0.85, 0.45, 1.0), hash21(sc + 4.0));
        glow += tintC * shard * tw * wC * 0.8;
        alb = mix(alb, tintC * 0.6, shard * wC * 0.6);
      }
    }

    // the forest floor - under the canopy (forestmap.js) the grass gives way
    // to leaf litter and moss, browner and darker and mottled, and the sun
    // reaches it only in patches. Kept off the roads and the rock
    float canopy = vBiome2.w * (1.0 - vSplat.y) * (1.0 - vSplat.z * 0.7);
    float shade = 0.0;
    if (canopy > 0.003) {
      float litter = vnoise(vPos.xz * 0.55) * 0.6 + vnoise(vPos.xz * 2.1) * 0.4;
      vec3 floorC = mix(vec3(0.27, 0.22, 0.14), vec3(0.34, 0.32, 0.17), litter);
      floorC = mix(floorC, vec3(0.2, 0.28, 0.11), smoothstep(0.55, 0.8, vnoise(vPos.xz * 0.12 + 5.0)) * 0.7);
      // litter of the realm's own trees - grey in the graves, alien further out
      floorC = mix(floorC, vec3(luma(floorC)) * vec3(1.0, 0.94, 0.84), rY * 0.6);
      floorC = mix(floorC, vec3(luma(floorC)) * alienPal * 1.9, rA);
      alb = mix(alb, mix(alb, floorC * 1.1, 0.55), canopy * 0.7);
      float dapple = smoothstep(0.35, 0.75, vnoise(vPos.xz * 0.19 + 13.0));
      shade = canopy * (0.2 - dapple * 0.16);
    }

    // wet shore - the ground darkens over the last stretch above any water
    // line, lake or river, so a shore reads as one instead of grass running
    // straight into the water
    float wetLine = vBiome2.z;
    float wet = 1.0 - smoothstep(wetLine - 0.2, wetLine + 1.6, vPos.y);
    alb = mix(alb, alb * vec3(0.52, 0.56, 0.5), wet * 0.85);

    // ── light. The bumps: each projection's tilt laid onto the ground's own
    // normal along that projection's two axes (a "UDN" blend - the plane's
    // u and v run along world axes, so the tilt needs no tangent frame).
    // The ground's broad soft light is kept as it was (0.68 + 0.32 n.l), and
    // the bumps add the CHANGE in n.l they make, at uBumpLight - a fuller
    // share of the sun than the soft light gives the land, or the detail
    // would hardly read. Crevice walls see less of the sky (cavity).
    vec3 L = normalize(sunDir);
    vec3 Nb = N;
    if (nFade > 0.0) Nb = normalize(N + vec3(nAccY.x + nAccZ.x, nAccX.x + nAccZ.y, nAccX.y + nAccY.y));
    float ndl = dot(N, L);
    float hemi = ndl * 0.32 + 0.68 + (dot(Nb, L) - ndl) * uBumpLight;
    float cavity = mix(1.0, clamp(dot(Nb, N), 0.0, 1.0), 0.7);
    vec3 lit   = alb * (sunColor * hemi * (1.0 - shade) + ambientColor * cavity) + glow;

    // fog.js owns the distance and curve maths, shared with grass.js so the
    // two cannot drift into fogging at different rates in the same scene
    gl_FragColor  = vec4(mix(lit, uFogColor, fogFactor(vPos)), 1.0);
  }
`

// Pushes the host scene's REAL lights into the terrain material.
//
// These three uniforms used to be hardcoded literals set once at material
// creation, which meant the terrain was lit by a fixed imaginary sun and had
// no connection to the scene's actual lights at all - a host could change
// every light it owned and the ground would not shift by one shade. That also
// made a day/night cycle or weather-driven lighting impossible for terrain
// while working fine for everything else in the same scene.
//
// The shader only has one directional term plus a flat ambient, so this picks
// the single strongest DirectionalLight for the sun and folds every
// HemisphericLight into the ambient. Anything else (point, spot) is ignored -
// they are local lights and this shader has no position-dependent term to feed
// them into. Falls back to the previous literals when a scene has neither.
export function syncTerrainLighting(mat, scene) {
  let sun = null
  let ambient = null

  for (const light of scene.lights) {
    if (!light.isEnabled()) continue
    // duck-typed rather than instanceof, so this does not force the host to
    // share the exact same @babylonjs/core module instance as this package
    if (light.direction && light.getClassName?.() === 'DirectionalLight') {
      if (!sun || light.intensity > sun.intensity) sun = light
    } else if (light.getClassName?.() === 'HemisphericLight') {
      if (!ambient || light.intensity > ambient.intensity) ambient = light
    }
  }

  if (sun) {
    // negated: a Babylon DirectionalLight.direction points the way light
    // TRAVELS, while the shader's sunDir is the direction TOWARD the sun
    mat.setVector3('sunDir', sun.direction.negate().normalize())
    mat.setColor3('sunColor', sun.diffuse.scale(sun.intensity))
  }

  if (ambient) {
    // groundColor is what a HemisphericLight bounces up from below, which is
    // the closest thing it has to an ambient floor for ground geometry
    const base = ambient.groundColor ?? ambient.diffuse
    mat.setColor3('ambientColor', base.scale(ambient.intensity))
  }
}

function lerpSplat(w, layer, t) {
  if (t <= 0) return
  w[0] -= w[0] * t;  w[1] -= w[1] * t
  w[2] -= w[2] * t;  w[3] -= w[3] * t
  w[layer] += t
}

const CHUNK_SIZE = 256
const BAKE_RES   = 8
const BAKE_N     = (CHUNK_SIZE / BAKE_RES | 0) + 1

function bakeGrid(ox, oz, fn) {
  const g = new Float32Array(BAKE_N * BAKE_N)
  for (let iz = 0; iz < BAKE_N; iz++)
    for (let ix = 0; ix < BAKE_N; ix++)
      g[iz * BAKE_N + ix] = fn(ox + ix * BAKE_RES, oz + iz * BAKE_RES)
  return g
}

function sampleBaked(g, ox, oz, wx, wz) {
  const gx = (wx - ox) / BAKE_RES,  gz = (wz - oz) / BAKE_RES
  const c0 = gx | 0,  c1 = Math.min(c0 + 1, BAKE_N - 1)
  const r0 = gz | 0,  r1 = Math.min(r0 + 1, BAKE_N - 1)
  const fx = gx - c0, fz = gz - r0
  return g[r0 * BAKE_N + c0] * (1-fx) * (1-fz)
       + g[r0 * BAKE_N + c1] *  fx    * (1-fz)
       + g[r1 * BAKE_N + c0] * (1-fx) *  fz
       + g[r1 * BAKE_N + c1] *  fx    *  fz
}

const ROCK_THRESH = { vale: 0.32, marsh: 0.38, peaks: 0.25 }
const ROCK_SCALE  = 4

function splatAt(x, z, slope, rd, clr) {
  const w = [1, 0, 0, 0]
  const biome = zoneBiomeAt(z)
  let thresh  = ROCK_THRESH[biome] ?? 0.32
  const mf    = getMountainFactor(x, z)
  if (mf > 0) thresh = Math.max(0.15, thresh - mf * 0.15)
  if (slope > thresh) lerpSplat(w, 2, Math.min(1, (slope - thresh) * ROCK_SCALE))

  const dHub     = Math.hypot(x - SPAWN_X, z - SPAWN_Z)
  const dirtR    = spawnAreaSize * 2
  const dirtFade = spawnAreaSize * 0.5
  if (dHub < dirtR) lerpSplat(w, 1, 0.75 * Math.min(1, (dirtR - dHub) / dirtFade))

  if (mf < 0.15 && clr > 0) lerpSplat(w, 1, clr * 0.65)

  const mesa = mesaTopBlend(x, z, slope)
  if (mesa > 0) {
    lerpSplat(w, 0, mesa * 0.80)
    const camp = campDirtAt(x, z)
    if (camp > 0) lerpSplat(w, 1, camp * 0.55 * mesa)
  }

  if (rd < 3.0) {
    lerpSplat(w, 1, 0.85)
  } else if (rd < 5.0) {
    lerpSplat(w, 1, 0.85 * (1 - (rd - 3.0) / 2.0))
  }

  // the river bed and its shore. Applied LAST so it wins over the road and
  // clearing passes above - where a road fords the river you are looking at a
  // gravel crossing, not a dirt track that happens to be wet.
  //
  // Two layers, not one: dirt for the silt of a slow channel, rock on top of
  // it scaled by the stretch's own rockiness, so a rapid or a gorge reads as
  // a boulder bed while a pool reads as mud. That is river.js's per-100-unit
  // variety showing up in the GROUND as well as in the water.
  const riv = riverSplatAt(x, z)
  if (riv > 0) {
    lerpSplat(w, 1, riv * 0.9)
    const rock = riverRockAt(x, z)
    if (rock > 0) lerpSplat(w, 2, rock * 0.85)
  }

  return w
}

// The biome attributes for one ground vertex:
//   aBiome   emberfrost, thornvine, cloudmeadow, crystal weights
//   aBiome2  skyneedle weight, lava level (emberfrost only, far below
//            elsewhere so it never lights anything), the water line the
//            shore darkens toward, and the canopy over it (forestmap.js) -
//            what the forest floor is painted by
function biomeAttributes(wx, wz, out4a, out4b, ia) {
  const w = biomeWeightsAt(wx, wz)
  out4a[ia]     = w.emberfrost
  out4a[ia + 1] = w.thornvine
  out4a[ia + 2] = w.cloudmeadow
  out4a[ia + 3] = w.crystal
  out4b[ia]     = w.skyneedle
  out4b[ia + 1] = w.emberfrost > 0.005 ? lavaLevelAt(wx, wz) : -1000
  out4b[ia + 2] = waterLineAt(wx, wz)
  out4b[ia + 3] = forestCover(wx, wz)
}

// the water surface the shore darkens toward: the river's own surface along
// its valley, the sea level everywhere else. Chosen over a wide band around
// the river, so where the two meet the switch happens on high ground that
// neither line reaches
function waterLineAt(wx, wz) {
  const off = Math.abs(wx - riverCenterX(wz))
  if (off < 160) {
    const p = riverProfileAt(wz)
    if (off < p.halfWidth + p.bank + 70 && riverStrength(wx, wz) > 0.05) {
      return Math.max(WATER_LEVEL, riverSurfaceY(wz))
    }
  }
  return WATER_LEVEL
}

/** What a ground vertex looks like, as the chunk mesh builds it. */
function groundVertex(wx, wz, slope) {
  const rd = roadDistance(wx, wz)
  const clr = clearingAt(wx, wz)
  const w = splatAt(wx, wz, slope, rd, clr)
  const tint = (Math.sin(wx * 0.21) * Math.cos(wz * 0.17) + 1) * 0.5
  const a = new Float32Array(4), b = new Float32Array(4)
  biomeAttributes(wx, wz, a, b, 0)
  return { splat: [w[0], w[1], w[2], tint], biome: a, biome2: b }
}

// ── The bumps (normal maps) - for every terrain material at once ───────────
//   enabled   false: none drawn, and none of their textures read
//   distance  drawn out to this from the camera, fading over its last 40% (140)
//   strength  how deep they read (1)
//   light     how much of the sun they catch (1)
//   flipY     true for DirectX-style maps (green = down). The game's four are
//             OpenGL-style (checked against their pictures), so false
// A host's quality setting turns them down or off live, e.g.
// setTerrainNormalMaps({ distance: 70 }) or setTerrainNormalMaps(false).
const NORMAL_DEFAULTS = { enabled: true, distance: 140, strength: 1, light: 1, flipY: false }
let normalState = { ...NORMAL_DEFAULTS }
const terrainMats = new Set()

function applyNormalState(mat) {
  const s = normalState
  mat.setFloat('uNormalFar', s.enabled && s.distance > 0 ? s.distance : 0)
  mat.setFloat('uNormalStrength', s.strength)
  mat.setFloat('uBumpLight', s.light)
  mat.setFloat('uNormalFlipY', s.flipY ? -1 : 1)
}

/** true / false, or { enabled, distance, strength, light, flipY } - see NORMAL_DEFAULTS. */
export function setTerrainNormalMaps(opts) {
  if (typeof opts === 'boolean') normalState = { ...normalState, enabled: opts }
  else if (opts && typeof opts === 'object') normalState = { ...normalState, enabled: opts.enabled ?? true, ...opts }
  for (const mat of terrainMats) applyNormalState(mat)
  // the props' and the forest's relief (surface.js) go with the ground's
  setSurfaceRelief(normalState)
}
export function getTerrainNormalMaps() { return { ...normalState } }

/** Another material reading the same bump uniforms (the crags' rock) - it follows setTerrainNormalMaps too. */
export function registerBumpMaterial(mat) {
  terrainMats.add(mat)
  applyNormalState(mat)
  mat.onDisposeObservable.add(() => terrainMats.delete(mat))
}

function createMaterial(scene) {
  const mat = new ShaderMaterial('terrainMat', scene, {
    vertexSource:   VERT,
    fragmentSource: FRAG,
  }, {
    attributes: ['position', 'normal', 'aSplat', 'aBiome', 'aBiome2'],
    uniforms:   ['worldViewProjection', 'world', 'sunDir', 'sunColor', 'ambientColor', 'uDist', 'uTime',
                 'uNormalFar', 'uNormalStrength', 'uBumpLight', 'uNormalFlipY', ...FOG_UNIFORM_NAMES],
    samplers:   ['grassTex', 'grassTex2', 'grassTex3', 'rockTex', 'rockTex2', 'roadTex', 'cliffTex', 'mossTex',
                 'grassNrm', 'rockNrm', 'rockNrm2', 'cliffNrm', 'basaltTex', 'basaltNrm'],
  })

  const { grass, darkGrass1, darkGrass2, rockdirt, rockdirt2, road } = groundSplatMaps()
  const textures = { grass, darkGrass1, darkGrass2, rockdirt, rockdirt2, road }
  const missing = Object.entries(textures).filter(([, tex]) => !tex).map(([name]) => name)
  if (missing.length) {
    console.warn(`${LOG_PREFIX} missing texture(s) from groundSplatMaps():`, missing.join(', '))
  } else {
    log(`${LOG_PREFIX} textures loaded ok (grass, darkGrass1, darkGrass2, rockdirt, rockdirt2, road)`)
  }
  mat.setTexture('grassTex',  grass)
  mat.setTexture('grassTex2', darkGrass1)
  mat.setTexture('grassTex3', darkGrass2)
  mat.setTexture('rockTex',   rockdirt)
  mat.setTexture('rockTex2',  rockdirt2)
  mat.setTexture('roadTex',   road)

  // the optional ones: stand-ins now, the real ones as they arrive
  // (textures.js - a ShaderMaterial waits for every texture it holds)
  const { flat, normals, cliff, moss, basalt } = groundDetailMaps()
  mat.setTexture('cliffTex', rockdirt)
  cliff?.whenReady(tex => mat.setTexture('cliffTex', tex))
  mat.setTexture('mossTex', grass)
  moss?.whenReady(tex => mat.setTexture('mossTex', tex))
  // emberfrost's basalt (and the lava's crust, lava.js) - rockdirt till it loads
  mat.setTexture('basaltTex', rockdirt)
  basalt?.whenReady(tex => mat.setTexture('basaltTex', tex))
  for (const [sampler, key] of [['grassNrm', 'grass'], ['rockNrm', 'rockdirt'], ['rockNrm2', 'rockdirt2'], ['cliffNrm', 'cliff'], ['basaltNrm', 'basalt']]) {
    if (flat) mat.setTexture(sampler, flat)
    normals?.[key]?.whenReady(tex => mat.setTexture(sampler, tex))
  }
  terrainMats.add(mat)
  mat.onDisposeObservable.add(() => terrainMats.delete(mat))
  applyNormalState(mat)

  // Starting values only - syncTerrainLighting() and the per-frame block in
  // createOpenWorld both overwrite these from the host scene's real lights and
  // fog. They stay here so a scene with no lights at all still renders
  // something reasonable rather than pitch black.
  const dir = new Vector3(0.4, 1, 0.3).normalize()
  mat.setVector3('sunDir',      dir)
  mat.setColor3('sunColor',     new Color3(1.00, 0.98, 0.88))
  mat.setColor3('ambientColor', new Color3(0.24, 0.35, 0.18))
  mat.setFloat('uDist', 0)
  mat.setFloat('uTime', 0)
  mat.setVector3('uCamPos',  Vector3.Zero())
  mat.setColor3('uFogColor', new Color3(0.65, 0.78, 0.88))
  mat.setFloat('uFogStart',  400)
  mat.setFloat('uFogEnd',    1400)
  mat.setFloat('uFogMode',    3)
  mat.setFloat('uFogDensity', 0.01)

  return mat
}

function buildChunk(scene, mat, ox, oz, verts) {
  const step  = CHUNK_SIZE / (verts - 1)
  const total = verts * verts
  const rdGrid  = bakeGrid(ox, oz, roadDistance)
  const clrGrid = bakeGrid(ox, oz, clearingAt)

  const hGrid = new Float32Array(total)
  // the WALKABLE surface, for normals and slope: the same as hGrid except at
  // a pit dug under a site's lid (sites.js), where it is the lid. Shading
  // the ground around a well off the pit itself would light the grass beside
  // it like a 60-unit cliff
  const sGrid = new Float32Array(total)
  for (let iz = 0; iz < verts; iz++)
    for (let ix = 0; ix < verts; ix++) {
      const wx = ox + ix * step, wz = oz + iz * step
      const h = terrainHeight(wx, wz)
      hGrid[iz * verts + ix] = h
      sGrid[iz * verts + ix] = lidHeightAt(wx, wz) ?? h
    }

  const positions = new Float32Array(total * 3)
  const normals   = new Float32Array(total * 3)
  const splats    = new Float32Array(total * 4)
  const biomes    = new Float32Array(total * 4)
  const biomes2   = new Float32Array(total * 4)
  let vi = 0, ni = 0, si = 0

  for (let iz = 0; iz < verts; iz++) {
    for (let ix = 0; ix < verts; ix++) {
      const wx = ox + ix * step
      const wz = oz + iz * step
      positions[vi++] = wx - ox
      positions[vi++] = hGrid[iz * verts + ix]
      positions[vi++] = wz - oz

      const ixL = Math.max(0, ix - 1), ixR = Math.min(verts - 1, ix + 1)
      const izD = Math.max(0, iz - 1), izU = Math.min(verts - 1, iz + 1)
      const dx  = (sGrid[iz * verts + ixR] - sGrid[iz * verts + ixL]) / ((ixR - ixL) * step)
      const dz  = (sGrid[izU * verts + ix] - sGrid[izD * verts + ix]) / ((izU - izD) * step)
      const len = Math.sqrt(dx * dx + 1 + dz * dz)
      normals[ni++] = -dx / len
      normals[ni++] =   1 / len
      normals[ni++] = -dz / len

      const slope = Math.sqrt(dx * dx + dz * dz)
      const rd  = sampleBaked(rdGrid,  ox, oz, wx, wz)
      const clr = sampleBaked(clrGrid, ox, oz, wx, wz)
      const w   = splatAt(wx, wz, slope, rd, clr)
      const tint = (Math.sin(wx * 0.21) * Math.cos(wz * 0.17) + 1) * 0.5
      biomeAttributes(wx, wz, biomes, biomes2, si)
      splats[si++] = w[0]; splats[si++] = w[1]
      splats[si++] = w[2]; splats[si++] = tint
    }
  }

  const idxCount = (verts - 1) * (verts - 1) * 6
  const indices  = new Int32Array(idxCount)
  let ii = 0
  for (let iz = 0; iz < verts - 1; iz++)
    for (let ix = 0; ix < verts - 1; ix++) {
      const i = iz * verts + ix
      indices[ii++] = i;       indices[ii++] = i + 1;          indices[ii++] = i + verts
      indices[ii++] = i + 1;   indices[ii++] = i + verts + 1;  indices[ii++] = i + verts
    }

  const vd     = new VertexData()
  vd.positions = positions
  vd.indices   = indices
  vd.normals   = normals

  const mesh = new Mesh(`chunk_${ox}_${oz}`, scene)
  mesh.position.set(ox, 0, oz)
  vd.applyToMesh(mesh)
  mesh.setVerticesData('aSplat', splats, false, 4)
  mesh.setVerticesData('aBiome', biomes, false, 4)
  mesh.setVerticesData('aBiome2', biomes2, false, 4)
  mesh.material = mat
  return mesh
}

/**
 * A patch of ground drawn with the terrain's own material, for a site's lid
 * (sites.js): flat at `lid.H` over the rectangle, minus whatever `isOpen`
 * says is open (the well mouth).
 *
 * Its attributes are interpolated from the surrounding GRID vertices with the
 * chunk's own triangle split rather than evaluated at its own vertices, so
 * along its border it matches the chunk mesh it meets exactly - evaluating
 * them freshly would put a faint seam round every lid wherever the true
 * splat curves between two grid vertices.
 *
 *   extraLines  {x: [...], z: [...]} world coordinates to add as grid lines,
 *               so a rectangular opening gets exact straight edges
 */
export function buildGroundPatch(scene, mat, lid, isOpen, verts, res = 1, extraLines = {}) {
  const step = CHUNK_SIZE / (verts - 1)
  const lines = (a0, a1, extra = []) => {
    const out = []
    const n = Math.max(1, Math.round((a1 - a0) / res))
    for (let i = 0; i <= n; i++) out.push(a0 + (a1 - a0) * i / n)
    for (const e of extra) if (e > a0 && e < a1) out.push(e)
    return [...new Set(out.map(v => +v.toFixed(5)))].sort((a, b) => a - b)
  }
  const xs = lines(lid.x0, lid.x1, extraLines.x)
  const zs = lines(lid.z0, lid.z1, extraLines.z)

  // grid-vertex attributes, cached for the cells this patch spans
  const gridCache = new Map()
  const gridVertex = (gx, gz) => {
    const key = gx + ',' + gz
    let v = gridCache.get(key)
    if (!v) {
      const wx = gx * step, wz = gz * step
      const hC = lidHeightAt(wx, wz) ?? terrainHeight(wx, wz)
      const hX = lidHeightAt(wx + step, wz) ?? terrainHeight(wx + step, wz)
      const hZ = lidHeightAt(wx, wz + step) ?? terrainHeight(wx, wz + step)
      const slope = Math.hypot((hX - hC) / step, (hZ - hC) / step)
      v = groundVertex(wx, wz, slope)
      gridCache.set(key, v)
    }
    return v
  }
  // the chunk splits each cell along its (x+1, z) - (x, z+1) diagonal
  const attrInto = (x, z, i, splats, biomes, biomes2) => {
    const gx = Math.floor(x / step + 1e-9), gz = Math.floor(z / step + 1e-9)
    const fx = x / step - gx, fz = z / step - gz
    let A, B, C, wa, wb, wc
    if (fx + fz <= 1) {
      A = gridVertex(gx, gz); B = gridVertex(gx + 1, gz); C = gridVertex(gx, gz + 1)
      wa = 1 - fx - fz; wb = fx; wc = fz
    } else {
      A = gridVertex(gx + 1, gz + 1); B = gridVertex(gx, gz + 1); C = gridVertex(gx + 1, gz)
      wa = fx + fz - 1; wb = 1 - fx; wc = 1 - fz
    }
    for (let k = 0; k < 4; k++) {
      splats[i + k] = A.splat[k] * wa + B.splat[k] * wb + C.splat[k] * wc
      biomes[i + k] = A.biome[k] * wa + B.biome[k] * wb + C.biome[k] * wc
      biomes2[i + k] = A.biome2[k] * wa + B.biome2[k] * wb + C.biome2[k] * wc
    }
  }

  const nx = xs.length, nz = zs.length
  const positions = new Float32Array(nx * nz * 3)
  const normals = new Float32Array(nx * nz * 3)
  const splats = new Float32Array(nx * nz * 4)
  const biomes = new Float32Array(nx * nz * 4)
  const biomes2 = new Float32Array(nx * nz * 4)
  for (let iz = 0; iz < nz; iz++)
    for (let ix = 0; ix < nx; ix++) {
      const i = iz * nx + ix
      const x = xs[ix], z = zs[iz]
      positions[i * 3] = x; positions[i * 3 + 1] = lid.H; positions[i * 3 + 2] = z
      normals[i * 3 + 1] = 1
      attrInto(x, z, i * 4, splats, biomes, biomes2)
    }
  const indices = []
  for (let iz = 0; iz < nz - 1; iz++)
    for (let ix = 0; ix < nx - 1; ix++) {
      const cx = (xs[ix] + xs[ix + 1]) / 2, cz = (zs[iz] + zs[iz + 1]) / 2
      if (isOpen(cx, cz)) continue
      const i = iz * nx + ix
      indices.push(i, i + 1, i + nx, i + 1, i + nx + 1, i + nx)
    }
  const vd = new VertexData()
  vd.positions = positions
  vd.normals = normals
  vd.indices = indices
  const mesh = new Mesh('groundLid', scene)
  vd.applyToMesh(mesh)
  mesh.setVerticesData('aSplat', splats, false, 4)
  mesh.setVerticesData('aBiome', biomes, false, 4)
  mesh.setVerticesData('aBiome2', biomes2, false, 4)
  mesh.material = mat
  mesh.isPickable = false
  return mesh
}

// The rendered chunk mesh only samples terrainHeight() at its (sparse, verts x
// verts) grid vertices and flat-shades the triangles between them — it does
// NOT follow the full analytic curve. Anything placed with the raw
// terrainHeight(x, z) value (e.g. trees) can end up floating above, or
// sunk below, that flat-interpolated surface whenever the true curve bulges
// away from the straight line connecting the grid points — most visible on
// rolling hills with a low `verts` count. This reproduces the same grid +
// bilinear interpolation the mesh uses, so anything sampling through here
// sits flush with what's actually drawn.
export function sampleTerrainSurfaceHeight(x, z, verts) {
  // exactly the ground that is drawn AND that the host's physics heightfield
  // is built from: the chunk's own triangles (ground.js - lid-aware, so over
  // a well's lid it is the lid, not the pit under it). It used to
  // blend the cell's four corners bilinearly instead, which on rough ground
  // is metres off the flat triangles everyone actually stands on - up to 4.6
  // in the biomes - and anything a host put at that height (enemies, bots,
  // buildings) sank into the ground or floated over it
  return drawnHeight(x, z, CHUNK_SIZE / (verts - 1))
}

export function createInfiniteTerrain(scene, options = {}) {
  const {
    onChunkBuilt,
    onChunkDisposed,
    viewRadius   = 2,
    unloadRadius,
    verts        = 17,
    normalMaps,
  } = options
  if (normalMaps !== undefined) setTerrainNormalMaps(normalMaps)
  const VIEW_R   = viewRadius
  const UNLOAD_R = unloadRadius ?? (viewRadius + 2)

  if (!scene) {
    console.error(`${LOG_PREFIX} createInfiniteTerrain() called without a scene — terrain will not render`)
  }
  log(`${LOG_PREFIX} init: viewRadius=${VIEW_R} unloadRadius=${UNLOAD_R} verts=${verts} chunkSize=${CHUNK_SIZE}`)

  // the river sizes its narrow variants against the real grid spacing, so a
  // channel can never end up finer than the mesh is able to draw - see
  // river.js's own note on RIVER_VARIANTS for the measurement that prompted it
  setTerrainStep(CHUNK_SIZE / (verts - 1))
  // and the sites (sites.js) snap their pits to the same grid
  setSiteGridStep(CHUNK_SIZE / (verts - 1))

  const mat        = createMaterial(scene)
  const chunks     = new Map()
  const buildQueue = []
  const QUEUE_BATCH = 4
  let builtCount   = 0
  let loggedFirstChunk = false
  let warnedNoCamera   = false

  function enqueue(key, ox, oz, dist2) {
    let lo = 0, hi = buildQueue.length
    while (lo < hi) { const mid = (lo + hi) >>> 1; buildQueue[mid].dist2 < dist2 ? lo = mid + 1 : hi = mid }
    buildQueue.splice(lo, 0, { key, ox, oz, dist2 })
  }

  function update(camX, camZ) {
    const cx0 = Math.floor(camX / CHUNK_SIZE)
    const cz0 = Math.floor(camZ / CHUNK_SIZE)
    for (const [key, mesh] of chunks) {
      const [cx, cz] = key.split(',').map(Number)
      if (Math.abs(cx - cx0) > UNLOAD_R || Math.abs(cz - cz0) > UNLOAD_R) {
        onChunkDisposed?.(mesh)
        mesh.dispose(); chunks.delete(key)
      }
    }
    for (let dz = -VIEW_R; dz <= VIEW_R; dz++) {
      for (let dx = -VIEW_R; dx <= VIEW_R; dx++) {
        const key = `${cx0 + dx},${cz0 + dz}`
        if (!chunks.has(key) && !buildQueue.some(q => q.key === key)) {
          enqueue(key, (cx0 + dx) * CHUNK_SIZE, (cz0 + dz) * CHUNK_SIZE, dx*dx + dz*dz)
        }
      }
    }
  }

  update(SPAWN_X, SPAWN_Z)

  let prevCX = null, prevCZ = null, time = 0
  scene.onBeforeRenderObservable.add(() => {
    time += scene.getEngine().getDeltaTime() * 0.001
    mat.setFloat('uTime', time)
    const cam = scene.activeCamera
    if (!cam) {
      if (!warnedNoCamera) {
        warnedNoCamera = true
        console.warn(`${LOG_PREFIX} no scene.activeCamera set — terrain streaming is paused until one exists`)
      }
      return
    }
    for (let i = 0; i < QUEUE_BATCH && buildQueue.length; i++) {
      const { key, ox, oz } = buildQueue.shift()
      if (!chunks.has(key)) {
        const mesh = buildChunk(scene, mat, ox, oz, verts)
        chunks.set(key, mesh)
        builtCount++
        if (!loggedFirstChunk) {
          loggedFirstChunk = true
          log(`${LOG_PREFIX} first chunk built ok (${key}) — terrain generation is working`)
        } else if (builtCount % 25 === 0) {
          log(`${LOG_PREFIX} ${builtCount} chunks built, ${chunks.size} currently loaded`)
        }
        onChunkBuilt?.(mesh)
      }
    }
    const dist = Math.hypot(cam.position.x - SPAWN_X, cam.position.z - SPAWN_Z)
    mat.setFloat('uDist', dist)
    // fog.js pushes uCamPos along with the fog state, shared with grass.js
    syncFogUniforms(mat, scene, cam.position)
    // lights re-read every frame rather than once at creation, so weather, a
    // day/night cycle, or any runtime light change reaches the ground instead
    // of stopping at everything else in the scene
    syncTerrainLighting(mat, scene)
    const cx = Math.floor(cam.position.x / CHUNK_SIZE)
    const cz = Math.floor(cam.position.z / CHUNK_SIZE)
    if (cx !== prevCX || cz !== prevCZ) {
      prevCX = cx; prevCZ = cz
      update(cam.position.x, cam.position.z)
    }
  })

  return { chunks, mat }
}
