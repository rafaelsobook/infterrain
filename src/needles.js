// ── Needles for the conifers ────────────────────────────────────────────────
//
// The pines and spruces wear this instead of the leaf photo the broadleaf
// trees get: a sheet of spruce sprigs drawn once on a canvas - twigs with
// side twigs, thin needles swept forward along both sides of each, shorter
// toward the tips - grey on black, the back ones dimmer than the front.
// foliage.js's setFoliagePhoto takes it like any photo: its black is the
// shade inside the crown and is cut out of the outer leaf layers, so a
// conifer's outline breaks up into needles rather than leaves. Only its
// pattern counts (the conifers keep their own colour - MATS.conifer's tint 1).
//
//     needleSheetUrl()   a data: URL, made on first use and kept

const SIZE = 1024
const SPRIGS = 340
const SEED = 9173

// how the sheet lies on a crown, for setFoliagePhoto: one mirrored tile is
// 2 / scale metres across - about half a centimetre a pixel, so a needle is
// 6-10 cm and a sprig 45-100 cm (bigger than life - from the follow camera
// smaller would only be a speckle). The whole sheet, no crop
export const NEEDLE_PHOTO = { scale: 0.4, crop: [0, 0, 1, 1], tint: 1, cut: 0.5 }

let url = null

export function needleSheetUrl() {
  if (url) return url
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = SIZE
  const g = canvas.getContext('2d')
  g.fillStyle = '#000'
  g.fillRect(0, 0, SIZE, SIZE)
  g.lineCap = 'round'

  let seed = SEED
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  // a few shades per sprig, each drawn as one path
  const SHADES = 4
  const paths = Array.from({ length: SHADES }, () => [])
  const woods = []
  const grey = v => { const c = Math.round(Math.min(1, Math.max(0, v)) * 255); return `rgb(${c},${c},${c})` }

  // one twig from (x, y) heading `ang`, `len` pixels long, its needles into
  // the shade buckets - and at the first level, side twigs off it
  function twig(x, y, ang, len, level) {
    const bend = (rnd() - 0.5) * 0.7 / (level + 1)
    const step = 2.6
    const n = Math.max(2, Math.floor(len / step))
    let px = x, py = y
    const wood = []
    woods.push(wood)
    for (let k = 0; k <= n; k++) {
      const t = k / n
      const a = ang + bend * t
      const cx = px, cy = py
      wood.push(cx, cy)
      px += Math.cos(a) * step
      py += Math.sin(a) * step
      if (k < 2) continue
      // needles both ways, swept toward the tip, shorter out there
      const nl = (15 + rnd() * 9) * (1 - 0.5 * t) * (level ? 0.85 : 1)
      for (const side of [-1, 1]) {
        if (rnd() < 0.12) continue
        const na = a + side * (0.62 + rnd() * 0.42)
        paths[Math.floor(rnd() * SHADES)].push(cx, cy, cx + Math.cos(na) * nl, cy + Math.sin(na) * nl)
      }
      // and one standing up off the twig, seen end-on: a short dash
      if (rnd() < 0.55) {
        const na = a + (rnd() - 0.5) * 1.4
        const sl = nl * (0.25 + rnd() * 0.25)
        paths[Math.floor(rnd() * SHADES)].push(cx, cy, cx + Math.cos(na) * sl, cy + Math.sin(na) * sl)
      }
      // side twigs off the main one, alternating, angled forward
      if (level === 0 && k > 4 && k % 9 === 4 && t < 0.8) {
        const side = (k / 9) % 2 < 1 ? -1 : 1
        twig(cx, cy, a + side * (0.55 + rnd() * 0.35), len * (0.35 + rnd() * 0.25) * (1 - t * 0.6), 1)
      }
    }
  }

  for (let i = 0; i < SPRIGS; i++) {
    // later sprigs lie in front - brighter
    const front = i / SPRIGS
    const lum = 0.22 + 0.7 * front * (0.7 + 0.3 * rnd())
    for (const p of paths) p.length = 0
    woods.length = 0
    twig(rnd() * SIZE, rnd() * SIZE, rnd() * Math.PI * 2, 90 + rnd() * 120, 0)
    // the twigs themselves, darker than their needles
    g.strokeStyle = grey(lum * 0.45)
    g.lineWidth = 2.2
    g.beginPath()
    for (const wood of woods) {
      g.moveTo(wood[0], wood[1])
      for (let k = 2; k < wood.length; k += 2) g.lineTo(wood[k], wood[k + 1])
    }
    g.stroke()
    g.lineWidth = 1.7
    paths.forEach((p, s) => {
      if (!p.length) return
      g.strokeStyle = grey(lum * (0.62 + 0.38 * s / (SHADES - 1)))
      g.beginPath()
      for (let k = 0; k < p.length; k += 4) { g.moveTo(p[k], p[k + 1]); g.lineTo(p[k + 2], p[k + 3]) }
      g.stroke()
    })
  }
  // a JPEG - a fifth of the PNG's size, and the needles survive it
  url = canvas.toDataURL('image/jpeg', 0.92)
  return url
}
