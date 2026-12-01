import { Mesh, VertexData, ShaderMaterial, RawTexture, Engine, Texture, Vector3, Color3 } from '@babylonjs/core'
import { FOG_UNIFORM_NAMES, FOG_UNIFORMS_GLSL, FOG_FACTOR_GLSL } from './fog'
import { trackMaterial } from './materials'
import { rng } from './geo'

// ── Flowers made of a photo ─────────────────────────────────────────────────
//
// Bloomvale's flowers (realmprops.js) are not modelled petals: they are a
// host's own photos of flowers shot on black (a SHEET), cut up the way a
// florist would arrange them - every head in the picture a head of its own on
// a thin bending stem, the picture's leaves a spray at the clump's foot:
//
//   FACE    a head seen from the front (a daisy): laid on a small domed disc
//           tipped up at the sky - a flower from above, a flower from the side
//   SIDE    a head seen from the side (a rose): a card that turns about its
//           foot to face the camera (tipping back as the camera rises), so
//           the bloom is always the picture's own, never a cut-out edge-on
//   LEAVES  the picture's leaf spray, two cards crossed at the foot
//
// A sheet (createRealmProps' options.flowerSheets = { daisy, rose }):
//   url      the picture
//   size     [w, h] its size in pixels - everything below is in its pixels
//   faces    [[cx, cy, reach], ...]  front-on heads: centre and petal reach
//   sides    [{ box: [x0, y0, x1, y1], foot: [x, y], bud }, ...]  side-on heads
//            and buds: the box round each, and where its stem meets it
//   leaves   [x0, y0, x1, y1] the leaf spray
//   stem     [r, g, b] the stems' colour
//   cut      how bright a pixel's brightest channel (0..1) must be to be flower,
//            not backdrop (0.12) - lower keeps a rainbow rose's deep blues
//
// The picture is keyed off its black once, on the CPU: alpha 1 where it is
// flower, 0 where it is backdrop, and the flower's colour bled out over the
// backdrop - so the mipmaps far off average flower with flower, never with
// black, and a clump 40 m away is the colour it is up close, not a dark smudge.
//
// One mesh per clump shape, every part of it one material (the stems are
// vertex colour, the rest the picture): thin-instanced by realmprops.js, a
// meadow of them is a few draw calls.
//
// Vertex colour: rgb a tint, alpha what the vertex is - 0 a stem (its
// colour, no picture), 1 the picture, 2 the picture on a card turning to the
// camera (its normal's x and y are then the corner's offset from the foot,
// in metres - the foot is its position).
//
// NOTE ON GLSL COMMENTS: none may contain a semicolon - see fog.js.

const TAU = Math.PI * 2

const VERT = /* glsl */`
  precision highp float;
  attribute vec3 position;
  attribute vec3 normal;
  attribute vec2 uv;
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
  varying vec3 vWorld;
  varying vec3 vNorm;
  varying vec2 vUV;
  varying vec4 vColor;
  float h21(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }
  void main() {
#ifdef INSTANCES
    mat4 w = mat4(world0, world1, world2, world3);
#ifdef THIN_INSTANCES
    w = world * w;
#endif
#else
    mat4 w = world;
#endif
    vec4 c = vec4(1.0, 1.0, 1.0, 1.0);
#ifdef VERTEXCOLOR
    c = color;
#endif
    vec3 root = w[3].xyz;
    float sc = length(w[1].xyz);
    vec3 wp;
    vec3 nW;
    if (c.a > 1.5) {
      // a card turning to the camera about its foot - upright, tipped half
      // way back toward a camera above it
      vec3 foot = (w * vec4(position, 1.0)).xyz;
      vec3 toCam = uCamPos - foot;
      vec2 flat2 = toCam.xz;
      float fl = length(flat2);
      flat2 = fl > 0.0001 ? flat2 / fl : vec2(0.0, 1.0);
      vec3 right = vec3(-flat2.y, 0.0, flat2.x);
      vec3 view = normalize(toCam);
      vec3 up = normalize(mix(vec3(0.0, 1.0, 0.0), cross(right, view), 0.5));
      wp = foot + (right * normal.x + up * normal.y) * sc;
      nW = normalize(view + vec3(0.0, 0.35, 0.0));
    } else {
      wp = (w * vec4(position, 1.0)).xyz;
      nW = normalize(mat3(w) * normal);
    }

    // the breeze - the grass and the trees bend the same way (grass.js,
    // foliage.js) - each stem on its own beat, the whole of it bending from
    // the ground by height squared
    float far = length(root.xz - uCamPos.xz);
    float windFade = 1.0 - smoothstep(70.0, 110.0, far);
    if (uSway > 0.0 && windFade > 0.0) {
      vec2 windDir = vec2(0.34, 0.94);
      float r = h21(root.xz * 0.37 + 11.0);
      float hn = clamp(position.y / uSwayHeight, 0.0, 1.5);
      float ph = r * 6.2832 + dot(position.xz, vec2(1.7, 2.3));
      float gust = sin(uTime * 0.45 - mod(dot(root.xz, windDir) * 0.035, 6.2832)) * 0.5 + 0.5;
      float sway = sin(uTime * (1.1 + r * 0.4) + ph) * 0.6 + sin(uTime * (1.9 + r * 0.5) + ph * 1.7) * 0.4;
      vec2 bend = windDir * (gust * 0.5 + sway * (0.4 + 0.6 * gust))
                + vec2(-windDir.y, windDir.x) * sin(uTime * 1.3 + ph * 2.1) * 0.25;
      vec2 off = bend * hn * hn * uSway * sc * windFade;
      wp.xz += off;
      wp.y -= dot(off, off) * 0.5 / max(hn * uSwayHeight * sc, 0.05);
    }

    vWorld = wp;
    vNorm = nW;
    vUV = uv;
    vColor = c;
    gl_Position = viewProjection * vec4(wp, 1.0);
  }
`

const FRAG = /* glsl */`
  precision highp float;
  uniform sampler2D uSheet;
  uniform vec3  sunDir;
  uniform vec3  sunColor;
  uniform vec3  ambientColor;
  uniform float uLift;
  uniform float uTrans;
${FOG_UNIFORMS_GLSL}
${FOG_FACTOR_GLSL}
  varying vec3 vWorld;
  varying vec3 vNorm;
  varying vec2 vUV;
  varying vec4 vColor;
  void main() {
    vec3 alb = vColor.rgb;
    float pic = step(0.5, vColor.a);
    if (pic > 0.5) {
      vec4 t = texture2D(uSheet, vUV);
      if (t.a < 0.5) discard;
      alb *= t.rgb;
    }
    vec3 n = normalize(vNorm);
    vec3 v = normalize(uCamPos - vWorld);
    if (dot(n, v) < 0.0) n = -n;
    vec3 L = normalize(sunDir);
    // light wraps round a petal - a flower is never black on its shade side
    float diff = clamp((dot(n, L) + 0.55) / 1.55, 0.0, 1.0);
    float sky = 0.74 + 0.26 * n.y;
    vec3 col = alb * (sunColor * (0.3 + 0.7 * diff) + ambientColor * sky + uLift);
    // the sun through the petals and leaves
    float back = pow(clamp(dot(-v, L), 0.0, 1.0), 3.0);
    col += alb * sunColor * back * uTrans * mix(0.4, 1.0, pic);
    gl_FragColor = vec4(mix(col, uFogColor, fogFactor(vWorld)), 1.0);
  }
`

const UNIFORMS = ['world', 'viewProjection', 'sunDir', 'sunColor', 'ambientColor', 'uTime', 'uSway', 'uSwayHeight', 'uLift', 'uTrans', ...FOG_UNIFORM_NAMES]

// ── the sheets' pictures, keyed off their black (one per url per scene) ─────
const SHEETS = new WeakMap()   // scene -> Map(url -> { tex, mats: Set, gone })

// nothing at all until the picture is in - every pixel cut away
function emptySheet(scene) {
  const t = new RawTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, Engine.TEXTUREFORMAT_RGBA, scene, false, false, Texture.NEAREST_SAMPLINGMODE)
  t.name = 'infterrain_bloomsheet_empty'
  return t
}

function sheetEntry(scene, sheet) {
  let byUrl = SHEETS.get(scene)
  if (!byUrl) { byUrl = new Map(); SHEETS.set(scene, byUrl) }
  let e = byUrl.get(sheet.url)
  if (e) return e
  e = { tex: emptySheet(scene), mats: new Set(), gone: false }
  byUrl.set(sheet.url, e)
  keyedPixels(sheet).then(({ data, w, h }) => {
    if (e.gone || scene.isDisposed) return
    const tex = new RawTexture(data, w, h, Engine.TEXTUREFORMAT_RGBA, scene, true, false, Texture.TRILINEAR_SAMPLINGMODE)
    tex.name = `infterrain_bloomsheet (${sheet.url})`
    tex.anisotropicFilteringLevel = 4
    tex.wrapU = Texture.CLAMP_ADDRESSMODE
    tex.wrapV = Texture.CLAMP_ADDRESSMODE
    const old = e.tex
    e.tex = tex
    for (const m of e.mats) m.setTexture('uSheet', tex)
    old.dispose()
  }).catch(err => console.warn('[infterrain] flower sheet: could not load', sheet.url, err?.message ?? err))
  return e
}

/** Frees the flower sheets' pictures made for `scene` (realmprops.js dispose). */
export function disposeBloomSheets(scene) {
  const byUrl = SHEETS.get(scene)
  if (!byUrl) return
  for (const e of byUrl.values()) { e.gone = true; e.tex.dispose(); e.mats.clear() }
  SHEETS.delete(scene)
}

// the picture's pixels: alpha 1 on flower, 0 on backdrop - and the backdrop
// filled with the colour of the flower NEAREST it (pull-push: a pyramid of
// the picture halved and halved again, each pixel the mean of the flower
// under it, and a backdrop pixel takes the finest level with flower under
// it). The mips far off then average a white daisy with white, a leaf with
// green - not with the black, and not with the whole picture's mean (that
// turned far daisies beige)
async function keyedPixels(sheet, maxSize = 1024) {
  const res = await fetch(sheet.url)
  if (!res.ok) throw new Error(`${res.status}`)
  const blob = await res.blob()
  const img = await createImageBitmap(blob)
  const k = Math.min(1, maxSize / Math.max(img.width, img.height))
  const w = Math.max(1, Math.round(img.width * k)), h = Math.max(1, Math.round(img.height * k))
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h })
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(img, 0, 0, w, h)
  img.close?.()
  const px = ctx.getImageData(0, 0, w, h).data
  const n = w * h
  const cut = Math.round((sheet.cut ?? 0.12) * 255)
  // level 0: the flower's colour and coverage, summed
  let lw = w, lh = h
  let R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n), A = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const o = i * 4
    if (Math.max(px[o], px[o + 1], px[o + 2]) >= cut) {
      px[o + 3] = 255
      R[i] = px[o]; G[i] = px[o + 1]; B[i] = px[o + 2]; A[i] = 1
    } else px[o + 3] = 0
  }
  // pull: each level the sums of 2x2 of the one below
  const levels = [{ w: lw, h: lh, R, G, B, A }]
  while (lw > 1 || lh > 1) {
    const nw = Math.max(1, Math.ceil(lw / 2)), nh = Math.max(1, Math.ceil(lh / 2))
    const r2 = new Float32Array(nw * nh), g2 = new Float32Array(nw * nh), b2 = new Float32Array(nw * nh), a2 = new Float32Array(nw * nh)
    for (let y = 0; y < lh; y++) {
      const row = (y >> 1) * nw
      for (let x = 0; x < lw; x++) {
        const i = y * lw + x
        if (!A[i]) continue
        const j = row + (x >> 1)
        r2[j] += R[i]; g2[j] += G[i]; b2[j] += B[i]; a2[j] += A[i]
      }
    }
    lw = nw; lh = nh; R = r2; G = g2; B = b2; A = a2
    levels.push({ w: lw, h: lh, R, G, B, A })
  }
  // push: every backdrop pixel the mean flower colour of the finest level that has some under it
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4
      if (px[o + 3]) continue
      for (let l = 1; l < levels.length; l++) {
        const L = levels[l]
        const j = (y >> l) * L.w + (x >> l)
        const a = L.A[j]
        if (!a) continue
        px[o] = L.R[j] / a; px[o + 1] = L.G[j] / a; px[o + 2] = L.B[j] / a
        break
      }
    }
  }
  return { data: new Uint8Array(px.buffer, px.byteOffset, px.byteLength), w, h }
}

/**
 * The flowers' material for one sheet. Options: sway (metres of bend at
 * swayHeight), swayHeight, lift (extra ambient), trans (sun through petals).
 */
export function bloomMaterial(scene, name, sheet, o = {}) {
  const mat = new ShaderMaterial(`infterrain_bloom_${name}`, scene, { vertexSource: VERT, fragmentSource: FRAG }, {
    attributes: ['position', 'normal', 'uv'],
    uniforms: UNIFORMS,
    samplers: ['uSheet'],
  })
  const e = sheetEntry(scene, sheet)
  e.mats.add(mat)
  mat.onDisposeObservable.add(() => e.mats.delete(mat))
  mat.setTexture('uSheet', e.tex)
  mat.setFloat('uSway', o.sway ?? 0.08)
  mat.setFloat('uSwayHeight', o.swayHeight ?? 0.6)
  mat.setFloat('uLift', o.lift ?? 0.06)
  mat.setFloat('uTrans', o.trans ?? 0.65)
  mat.setFloat('uTime', 0)
  mat.setVector3('uCamPos', Vector3.Zero())
  mat.setVector3('sunDir', new Vector3(0.4, 1, 0.3).normalize())
  mat.setColor3('sunColor', new Color3(1, 0.98, 0.88))
  mat.setColor3('ambientColor', new Color3(0.24, 0.35, 0.18))
  mat.backFaceCulling = false
  trackMaterial(scene, mat)
  return mat
}

// ── geometry ────────────────────────────────────────────────────────────────
/** Geometry with a picture on it: positions, normals, uvs, colours (see above). */
export class BloomGeo {
  constructor(sheet) {
    this.sheet = sheet
    this.pos = []
    this.nrm = []
    this.uv = []
    this.col = []
    this.idx = []
  }
  get vertexCount() { return this.pos.length / 3 }
  vert(x, y, z, nx, ny, nz, u, v, c) {
    this.pos.push(x, y, z)
    this.nrm.push(nx, ny, nz)
    this.uv.push(u, v)
    this.col.push(c[0], c[1], c[2], c[3])
    return this.pos.length / 3 - 1
  }
  // a pixel of the sheet as uv (the picture is uploaded top row first, v down)
  uvOf(x, y) { return [x / this.sheet.size[0], y / this.sheet.size[1]] }
  toMesh(name, scene, material) {
    const vd = new VertexData()
    vd.positions = this.pos
    vd.normals = this.nrm
    vd.uvs = this.uv
    vd.colors = this.col
    vd.indices = this.idx
    const mesh = new Mesh(name, scene)
    vd.applyToMesh(mesh)
    if (material) mesh.material = material
    mesh.isPickable = false
    return mesh
  }
}

const UP = new Vector3(0, 1, 0)

// a stem: two ribbons crossed through a bending line, thinner toward the top
function stem(g, points, width, color) {
  const c = [color[0], color[1], color[2], 0]
  for (const [sx, sz] of [[1, 0], [0, 1]]) {
    const first = g.vertexCount
    points.forEach((p, i) => {
      const half = width * (1 - 0.45 * i / (points.length - 1)) / 2
      g.vert(p.x - sx * half, p.y, p.z - sz * half, 0, 1, 0, 0, 0, c)
      g.vert(p.x + sx * half, p.y, p.z + sz * half, 0, 1, 0, 0, 0, c)
    })
    for (let i = 0; i < points.length - 1; i++) {
      const a = first + i * 2
      g.idx.push(a, a + 1, a + 3, a, a + 3, a + 2)
    }
  }
}

// a round stem along `pts` (Vector3s), radius r0 at the foot to r1 at the top
function tubeStem(g, pts, r0, r1, sides, color) {
  const c = [color[0], color[1], color[2], 0]
  const rings = []
  pts.forEach((p, i) => {
    const t = pts[Math.min(pts.length - 1, i + 1)].subtract(pts[Math.max(0, i - 1)]).normalize()
    const a = Vector3.Cross(t, Math.abs(t.y) < 0.9 ? UP : new Vector3(1, 0, 0)).normalize()
    const b = Vector3.Cross(t, a)
    const rad = r0 + (r1 - r0) * i / (pts.length - 1)
    const ring = []
    for (let s = 0; s <= sides; s++) {
      const ang = s / sides * TAU
      const nx = a.x * Math.cos(ang) + b.x * Math.sin(ang), ny = a.y * Math.cos(ang) + b.y * Math.sin(ang), nz = a.z * Math.cos(ang) + b.z * Math.sin(ang)
      // a stem's shading runs along it - a darker side, a lit side, a paler foot
      const k = 0.85 + 0.15 * Math.sin(ang * 2 + 0.7)
      ring.push(g.vert(p.x + nx * rad, p.y + ny * rad, p.z + nz * rad, nx, ny, nz, 0, 0, [c[0] * k, c[1] * k, c[2] * k, 0]))
    }
    rings.push(ring)
  })
  for (let i = 0; i < rings.length - 1; i++)
    for (let s = 0; s < sides; s++) {
      const a = rings[i][s], b = rings[i][s + 1], d = rings[i + 1][s], e = rings[i + 1][s + 1]
      g.idx.push(a, d, b, b, d, e)
    }
}

// a bending stem from `base` up `tall`, leaning `lean` toward `dir` - its points
function stemLine(base, tall, lean, dir, bow = 0.25) {
  const top = base.add(dir.scale(lean)).addInPlaceFromFloats(0, tall, 0)
  const mid = base.add(dir.scale(lean * bow)).addInPlaceFromFloats(0, tall * 0.55, 0)
  return [base, mid, top]
}

// a front-on head (a daisy) on a domed disc: `face` = [cx, cy, reach]
function faceHead(g, center, normal, radius, face, spin, tint) {
  const t = Vector3.Cross(normal, Math.abs(normal.y) > 0.9 ? new Vector3(1, 0, 0) : UP).normalize()
  const b = Vector3.Cross(normal, t)
  const SIDES = 8
  // circumscribed, so the petal tips aren't clipped by the octagon's flats
  const rim = radius / Math.cos(Math.PI / SIDES)
  const [cx, cy, reach] = face
  const uvRim = reach / Math.cos(Math.PI / SIDES)
  const c = [tint[0], tint[1], tint[2], 1]
  const top = center.add(normal.scale(radius * 0.12))
  const first = g.vert(top.x, top.y, top.z, normal.x, normal.y, normal.z, ...g.uvOf(cx, cy), c)
  for (let i = 0; i < SIDES; i++) {
    const a = spin + i / SIDES * TAU
    const p = center.add(t.scale(Math.cos(a) * rim)).addInPlace(b.scale(Math.sin(a) * rim)).addInPlace(normal.scale(-radius * 0.12))
    // the petals' side of the dome leans out a little - lit as a cup, not a plate
    const n = normal.add(t.scale(Math.cos(a) * 0.35)).addInPlace(b.scale(Math.sin(a) * 0.35)).normalize()
    const ua = i / SIDES * TAU
    g.vert(p.x, p.y, p.z, n.x, n.y, n.z, ...g.uvOf(cx + Math.cos(ua) * uvRim, cy + Math.sin(ua) * uvRim), c)
  }
  for (let i = 0; i < SIDES; i++) g.idx.push(first, first + 1 + i, first + 1 + (i + 1) % SIDES)
}

// a side-on head (a rose, a bud): a card about `foot` that turns to the
// camera - `width` metres across its box
function sideHead(g, foot, width, side, tint) {
  const [x0, y0, x1, y1] = side.box
  const [fx, fy] = side.foot
  const k = width / (x1 - x0)
  const c = [tint[0], tint[1], tint[2], 2]
  const first = g.vertexCount
  // corners: offsets from the foot (x right, y up), the picture's y runs down
  for (const [px, py] of [[x0, y1], [x1, y1], [x1, y0], [x0, y0]]) {
    g.vert(foot.x, foot.y, foot.z, (px - fx) * k, (fy - py) * k, 0, ...g.uvOf(px, py), c)
  }
  g.idx.push(first, first + 1, first + 2, first, first + 2, first + 3)
}

// the leaf spray: two cards crossed at `at`, `width` across, darker low down
function leafSpray(g, at, width, turn, sheet, tint = [1, 1, 1]) {
  const [x0, y0, x1, y1] = sheet.leaves
  const height = width * (y1 - y0) / (x1 - x0)
  const lo = [0.42 * tint[0], 0.46 * tint[1], 0.4 * tint[2], 1]
  const hi = [0.9 * tint[0], 0.94 * tint[1], 0.84 * tint[2], 1]
  for (const angle of [turn, turn + Math.PI / 2]) {
    const dx = Math.cos(angle) * width / 2, dz = Math.sin(angle) * width / 2
    const first = g.vertexCount
    // a little below the ground, so no edge shows where it meets it
    g.vert(at.x - dx, at.y - 0.02, at.z - dz, 0, 1, 0, ...g.uvOf(x0, y1), lo)
    g.vert(at.x + dx, at.y - 0.02, at.z + dz, 0, 1, 0, ...g.uvOf(x1, y1), lo)
    g.vert(at.x + dx, at.y + height, at.z + dz, 0, 1, 0, ...g.uvOf(x1, y0), hi)
    g.vert(at.x - dx, at.y + height, at.z - dz, 0, 1, 0, ...g.uvOf(x0, y0), hi)
    g.idx.push(first, first + 1, first + 2, first, first + 2, first + 3)
  }
}

const pick = (list, r) => list[Math.floor(r() * list.length) % list.length]

// a tuft of daisies: `n` stems from round `at`, heads tipped up at the sky
// (each tuft and bush draws from its own random stream, its leaves first - so a far clump's
// shape, fewer stems of the same tufts, is the near one's with stems left out: nothing jumps
// at the change, flowers only thin)
function daisyTuft(g, sheet, at, n, r, tint, { tall = [0.24, 0.5], size = [0.06, 0.085], leaves = true } = {}) {
  const spray = [0.17 + r() * 0.08, r() * Math.PI]
  if (leaves) leafSpray(g, at, spray[0], spray[1], sheet)
  for (let i = 0; i < n; i++) {
    const a = r() * TAU, off = r() * 0.06
    const base = new Vector3(at.x + Math.cos(a) * off, at.y, at.z + Math.sin(a) * off)
    const leanAt = a + (r() - 0.5) * 1.2
    const dir = new Vector3(Math.cos(leanAt), 0, Math.sin(leanAt))
    const line = stemLine(base, tall[0] + r() * (tall[1] - tall[0]), 0.02 + r() * 0.08, dir)
    stem(g, line, 0.009, sheet.stem)
    const tilt = 0.2 + r() * 0.55
    const tiltAt = leanAt + (r() - 0.5)
    const normal = new Vector3(Math.sin(tilt) * Math.cos(tiltAt), Math.cos(tilt), Math.sin(tilt) * Math.sin(tiltAt))
    faceHead(g, line[2], normal, size[0] + r() * (size[1] - size[0]), pick(sheet.faces, r), r() * TAU, tint)
  }
}

// a rose bush: `n` stems from round `at`, a bloom or a bud on each
function roseBush(g, sheet, at, n, r, tint, { tall = [0.34, 0.8], size = [0.16, 0.24], leaves = 2 } = {}) {
  const blooms = sheet.sides.filter(s => !s.bud), buds = sheet.sides.filter(s => s.bud)
  // both sprays' places drawn from the stream whether or not both are drawn
  const sprays = [0, 1].map(() => [r() * TAU, r() * 0.08, 0.34 + r() * 0.16, r() * Math.PI])
  for (const [a, d, width, turn] of sprays.slice(0, leaves)) leafSpray(g, new Vector3(at.x + Math.cos(a) * d, at.y, at.z + Math.sin(a) * d), width, turn, sheet)
  for (let i = 0; i < n; i++) {
    const a = r() * TAU, off = r() * 0.1
    const base = new Vector3(at.x + Math.cos(a) * off, at.y, at.z + Math.sin(a) * off)
    const dir = new Vector3(Math.cos(a), 0, Math.sin(a))
    const bud = buds.length && r() < 0.28
    const tallness = tall[0] + r() * (tall[1] - tall[0])
    const line = stemLine(base, bud ? tallness * 0.85 : tallness, 0.04 + r() * 0.12, dir, 0.4)
    stem(g, line, 0.012, sheet.stem)
    const width = (size[0] + r() * (size[1] - size[0])) * (bud ? 0.42 : 1)
    sideHead(g, line[2], width, pick(bud ? buds : blooms.length ? blooms : buds, r), tint)
  }
}

/**
 * A clump of flowers off a sheet, ~1.6 m across, standing on y = 0: daisy
 * tufts if the sheet has front-on heads, rose bushes if it has side-on ones.
 * lod 1 is the same clump thinned for further off - every other tuft, the
 * first few stems of each. `tint` multiplies the heads.
 */
export function sheetClumpGeo(sheet, seed, { lod = 0, tint = [1, 1, 1], spread = 1.15 } = {}) {
  const r = rng(seed)
  const g = new BloomGeo(sheet)
  const daisies = !!sheet.faces?.length
  // tufts (bushes) spread over the clump's round - each with its own stream
  const groups = daisies ? 6 + Math.floor(r() * 2) : 3 + Math.floor(r() * 2)
  for (let i = 0; i < groups; i++) {
    const a = (i + r() * 0.8) / groups * TAU, d = (0.25 + 0.75 * Math.sqrt(r())) * spread
    const stems = daisies ? 4 + Math.floor(r() * 4) : 4 + Math.floor(r() * 3)
    const at = new Vector3(Math.cos(a) * d, 0, Math.sin(a) * d)
    const own = rng((seed * 31 + i * 977 + 1) >>> 0)
    // the far shape: every other tuft (every bush), its first three stems
    if (lod > 0 && daisies && i % 2) continue
    if (daisies) daisyTuft(g, sheet, at, lod === 0 ? stems : Math.min(3, stems), own, tint, { leaves: lod === 0 || i % 4 === 0 })
    else roseBush(g, sheet, at, lod === 0 ? stems : Math.min(3, stems), own, tint, { leaves: lod === 0 ? 2 : 1 })
  }
  return { geo: g, height: daisies ? 0.5 : 0.9, radius: spread + 0.1 }
}

/**
 * A flower taller than a house, off a sheet: a stem like a young tree, a head
 * two to four metres across (a daisy's tipped up at the sky, a rose turning to
 * whoever looks), a giant leaf spray at its foot.
 */
export function giantSheetFlowerGeo(sheet, seed) {
  const r = rng(seed)
  const g = new BloomGeo(sheet)
  const daisy = !!sheet.faces?.length
  const H = 4.5 + r() * 4.5
  const bend = new Vector3((r() - 0.5) * 1.2, 0, (r() - 0.5) * 1.2)
  const pts = []
  for (let i = 0; i <= 8; i++) {
    const t = i / 8
    pts.push(new Vector3(bend.x * t * t, -0.3 + t * (H + 0.3), bend.z * t * t))
  }
  // a stem as thick as a sapling - round, it is walked past
  tubeStem(g, pts, 0.24, 0.12, 8, sheet.stem)
  const top = pts[pts.length - 1]
  const R = 1.1 + r() * 1.0
  if (daisy) {
    const dir = Math.atan2(bend.z, bend.x), tilt = 0.45 + r() * 0.3
    const normal = new Vector3(Math.sin(tilt) * Math.cos(dir), Math.cos(tilt), Math.sin(tilt) * Math.sin(dir))
    faceHead(g, top, normal, R, pick(sheet.faces, r), r() * TAU, [1, 1, 1])
  } else {
    const blooms = sheet.sides.filter(s => !s.bud)
    sideHead(g, top, R * 2, pick(blooms.length ? blooms : sheet.sides, r), [1, 1, 1])
    // a bud or two on side shoots
    const buds = sheet.sides.filter(s => s.bud)
    for (let k = 0; k < (buds.length ? 2 : 0); k++) {
      const from = pts[5 + k]
      const a = r() * TAU
      const out = new Vector3(Math.cos(a), 0, Math.sin(a))
      const line = [from, from.add(out.scale(0.5)).addInPlaceFromFloats(0, 0.6, 0), from.add(out.scale(0.9)).addInPlaceFromFloats(0, 1.4, 0)]
      stem(g, line, 0.12, sheet.stem)
      sideHead(g, line[2], 0.7 + r() * 0.3, pick(buds, r), [1, 1, 1])
    }
  }
  for (let k = 0; k < 2; k++) leafSpray(g, new Vector3((r() - 0.5) * 0.4, 0, (r() - 0.5) * 0.4), 2.6 + r() * 1.2, r() * Math.PI, sheet)
  return { geo: g, height: H + R, radius: R, boxes: [{ x: 0, y: 1.2, z: 0, w: 0.6, h: 2.4, d: 0.6, yaw: 0 }] }
}

/** One side-on bloom (a rose on an arbor) at (x, y, z), `width` across - no stem. */
export function sideBloom(g, x, y, z, width, r) {
  const sides = g.sheet.sides
  if (!sides?.length) return
  const blooms = sides.filter(s => !s.bud)
  const buds = sides.filter(s => s.bud)
  const bud = buds.length && r() < 0.3
  sideHead(g, new Vector3(x, y, z), bud ? width * 0.5 : width, pick(bud ? buds : blooms.length ? blooms : buds, r), [1, 1, 1])
}
