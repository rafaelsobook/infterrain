import { RawTexture, Texture } from '@babylonjs/core'
import { registerPreload } from './preload'
import { loadTexture } from './loader'

let _grass      = null
let _darkGrass1 = null
let _darkGrass2 = null
let _rockdirt   = null
let _rockdirt2  = null
let _road       = null

// The ground's bumps (normal maps) and its cliff rock - OPTIONAL: a host
// without these files still gets its ground, flat-lit as before. Each one is
// a stand-in until it has loaded (a flat normal, or the rockdirt picture for
// the cliffs), because a ShaderMaterial draws nothing at all while any of its
// textures is still loading - a missing file would have blanked the terrain.
//
//   grass      grassnormal.jpg      the three grass pictures share it
//   rockdirt   rockdirtnormal.jpg
//   rockdirt2  rockdirt2normal.jpg
//   cliff      rock.jpg + rocknormal.jpg - the steepest rock faces
// The road has none - it is meant to read smooth.
const NORMAL_PATHS = {
  grass:     './textures/grassnormal.jpg',
  rockdirt:  './textures/rockdirtnormal.jpg',
  rockdirt2: './textures/rockdirt2normal.jpg',
  cliff:     './textures/rocknormal.jpg',
  basalt:    './textures/basaltnormal.jpg',
}
const CLIFF_PATH = './textures/rock.jpg'
// the rocky realm's moss between the stones (realms.js) - its stone is
// rockdirt.jpg (the same picture as the game's rock1.jpg)
const MOSS_PATH = './textures/grass2.jpg'
// emberfrost's rock and the crust on its lava: Poly Haven's CC0 "dark_rock"
// (a 2.4 m scan of charcoal fractured rock, its AO baked into the colour)
const BASALT_PATH = './textures/basalt.jpg'

let _normals = {}      // key -> optional entry
let _cliff = null      // optional entry
let _moss = null       // optional entry
let _basalt = null     // optional entry
let _flat = null       // the 1x1 flat normal every bump starts as

// relative (not root-absolute) - resolves against wherever index.html is
// actually being served from, instead of assuming the app sits at the
// domain root. Matters for anything that serves a subpath as its own root
// (e.g. VSCode Live Server serving a whole workspace, with the app nested
// under client/dist/), not just the final production deploy.
registerPreload(scene => {
  _grass      = loadTexture(scene, './textures/grass.jpg')
  _darkGrass1 = loadTexture(scene, './textures/first_dark_grass.jpg')
  _darkGrass2 = loadTexture(scene, './textures/second_dark_grass.jpg')
  _rockdirt   = loadTexture(scene, './textures/rockdirt.jpg')
  _rockdirt2  = loadTexture(scene, './textures/rockdirt2.jpg')
  _road       = loadTexture(scene, './textures/road.jpg')

  _flat = RawTexture.CreateRGBATexture(new Uint8Array([128, 128, 255, 255]), 1, 1, scene, false, false, Texture.NEAREST_SAMPLINGMODE)
  _flat.name = 'infterrain_flatNormal'
  _normals = {}
  for (const [key, path] of Object.entries(NORMAL_PATHS)) _normals[key] = loadOptional(scene, path)
  _cliff = loadOptional(scene, CLIFF_PATH)
  _moss = loadOptional(scene, MOSS_PATH)
  _basalt = loadOptional(scene, BASALT_PATH)
})

// A texture that may not be there: whenReady(fn) calls fn(texture) once it
// has loaded (at once if it already has), never if it fails
export function loadOptionalTexture(scene, path) { return loadOptional(scene, path) }
function loadOptional(scene, path) {
  const entry = { tex: null, ready: false, failed: false, waiters: [] }
  const tex = new Texture(path, scene, false, true, Texture.TRILINEAR_SAMPLINGMODE,
    () => {
      entry.ready = true
      for (const fn of entry.waiters.splice(0)) fn(tex)
    },
    (message) => {
      entry.failed = true
      entry.waiters.length = 0
      console.warn(`[infterrain] ${path} did not load - the ground goes without it`, message ?? '')
    })
  tex.wrapU = Texture.WRAP_ADDRESSMODE
  tex.wrapV = Texture.WRAP_ADDRESSMODE
  entry.tex = tex
  entry.whenReady = fn => {
    if (entry.ready) fn(tex)
    else if (!entry.failed) entry.waiters.push(fn)
  }
  return entry
}

export function groundSplatMaps() {
  return { grass: _grass, darkGrass1: _darkGrass1, darkGrass2: _darkGrass2, rockdirt: _rockdirt, rockdirt2: _rockdirt2, road: _road }
}

/**
 * The ground's optional textures: { flat, normals: { grass, rockdirt,
 * rockdirt2, cliff, basalt }, cliff, moss, basalt } - flat is the stand-in
 * normal, the others optional entries (whenReady(fn)).
 */
export function groundDetailMaps() {
  return { flat: _flat, normals: _normals, cliff: _cliff, moss: _moss, basalt: _basalt }
}
