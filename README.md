# infterrain

Procedural, infinitely-streaming terrain for [Babylon.js](https://www.babylonjs.com/) — chunked heightmap terrain with triplanar splat-mapped materials (grass/road/rock/snow), soft-shored lakes, a meandering river that changes character every 100 units, strange **biomes** out in the wilds (lava fields with trees of ice, giant cacti under arching thornvines, glowing crystal hollows, groves of trees thinner than your arm that rise out of sight, meadows of low clouds), **special places** (deep wells with plank stairs spiralling out, horned skull-faced crags with a maze inside and a treasure walled away in it, waterfalls with a cave behind the water and a creek running off downhill, a pond pouring its water up into the sky, cloud stairs to a sky island), scattered mountain/volcano/hill landmarks, and real **forests** - woods and groves and glades of oak, birch, pine and spruce, ancient giants in the clearings, undergrowth, light shafts through the canopy, with physics on every trunk near the player (see [Forest](#forest)). Chunks build and dispose automatically as the camera moves.

## Install

```
npm install infterrain
```

### Peer dependencies

This package does not bundle Babylon.js — it expects your project to already have it installed:

```
npm install @babylonjs/core @babylonjs/loaders
```

Requires `@babylonjs/core` and `@babylonjs/loaders` version `>=9.0.0`.

## Quick start

```js
import { Scene, Color3 } from '@babylonjs/core'
import { createOpenWorld } from 'infterrain'

const scene = new Scene(engine)

// infterrain's terrain and water shaders read the scene's fog settings.
// Set these before calling createOpenWorld, or they'll fall back to defaults.
scene.fogMode  = Scene.FOGMODE_LINEAR
scene.fogColor = new Color3(0.65, 0.78, 0.88)
scene.fogStart = 400
scene.fogEnd   = 1400

const { chunks, mat } = await createOpenWorld(scene)
```

`createOpenWorld` sets up terrain, water, and forest scattering together, and starts streaming chunks in around the world's spawn point (`SPAWN_X`, `SPAWN_Z`). Call it once, after your scene exists.

### `createOpenWorld(scene, treePaths?, fakeTreePath?, specialGlb?, options?)`

`specialGlb` is optional; the old call `createOpenWorld(scene, treePaths, fakeTreePath, options)` still works.

| Param | Type | Default | Description |
|---|---|---|---|
| `scene` | `Scene` | — | Your Babylon.js scene. |
| `treePaths` | `string[3]` | `DEFAULT_TREE_PATHS` | `[healthyTree, deadTreeVariantA, deadTreeVariantB]` glb paths - the healthy one grows as the lone tree in a meadow, the dead ones as snags far out. The forest itself is the module's own trees. Any that fails to load is left out. |
| `fakeTreePath` | `string` | `DEFAULT_FAKE_TREE_PATH` | Still accepted, no longer drawn - every tree has its own far level of detail now. |
| `specialGlb` | `object[]` | `[]` | Your own extra trees, scattered `countPerChunk` to every 256 m chunk wherever a tree can stand (off water, roads, the river, special places, kept-clear spots, the spawn hub and steep ground; `spacing` m from other trees). Each: `{ path, meshTextures: [{ meshName, texturePath, alpha?, alphaCutOff? }], countPerChunk = 10, scale = [0.85, 1.15], drawDistance = 350, spacing = 4, trunkMeshName = 'trunk', trunkRadius? }`. `meshName` is matched case-insensitively as part of each glb part's name (`"leave"` finds `leaves`) and that part gets a StandardMaterial with the picture; a png/webp is alpha-cut. Near the player each one is a real `t<x>_<z>` instance with a trunk body (measured from the trunk part's base unless `trunkRadius` is given). |
| `options.showStatsUI` | `boolean` | `false` | Overlay showing chunk/build stats. |
| `options.verts` | `number` | `17` | Vertices per chunk edge (mesh resolution). |
| `options.viewRadius` | `number` | `2` | Chunk radius kept built around the camera. |
| `options.unloadRadius` | `number` | `viewRadius + 2` | Chunk radius before a chunk is disposed. |
| `options.onChunkBuilt` | `(mesh) => void` | — | Called after each terrain chunk mesh is built (e.g. to attach physics). |
| `options.onChunkDisposed` | `(mesh) => void` | — | Called just before a chunk mesh is disposed. |
| `options.features` | `boolean` | `true` | Biome props, lava and the special places (see [Biomes](#biomes) and [Special places](#special-places)). |
| `options.physics` | `boolean` | `true` | Static box colliders for the features, when the scene runs Babylon's v2 physics (Havok). Ignored without a physics engine. |
| `options.cameraPassMask` | `number` | `1 << 30` | Collision-filter membership bit put on colliders a follow camera should see through (clouds, stair rails, thin trunks). |
| `options.keepClear` | `{x, z, r}[]` | vessel sites | Circles nothing new may touch - see [Keeping a host's places clear](#keeping-a-hosts-places-clear). |
| `options.propTextures` | `object` | procedural | Per key - `rock`, `cliff`, `stone`, `wood`, `bark`, `vine`, `ice`, `cactus`, `cloud` - an image path (a grain instead of the built-in one) or a **surface**: a real photo and its normal map, `{ color, normal, scale, tint, relief, far, flipY, tubeScale }` - see [Real surfaces](#real-surfaces). |
| `options.onFeatureBuilt` | `(info) => void` | — | Called as each special place streams in: `{ kind, key, x, y, z, spots }`. |
| `options.scatterDensity` | `object` | `{}` | Multiplier per growth kind, e.g. `{ crystal: 0.5, cactus: 0 }`; 0 leaves that kind out. Kinds: icewood, obsidian, cactus, thornvine, sandstone, crystal, palestone, skyneedle, glowcap, cloudlet. |
| `options.ambience` | `boolean` | `true` | Particles in the air of each biome (embers and snow, glints, fireflies, seed-fluff, blowing sand). |
| `options.forest` | `object` | `{}` | The forest's own options: `density` (1), `undergrowth`, `ambience`, `lightShafts` (all `true`), `focus` (`() => {x, z}`, whose surroundings get real trees and trunk bodies - default an orbit camera's target). See [Forest](#forest). |
| `options.normalMaps` | `boolean \| object` | on, 140 m | The ground's bumps - see [Ground textures and bumps](#ground-textures-and-bumps). |
| `options.realms` | `boolean \| object` | `true` | The realms' props, set pieces and alien sky - see [Realms](#realms). `false` for none of them (the ground, trees, grass and air still follow the realms); or `{ density, kinds, landmarks, sky, onLandmarkBuilt, flowerSheets }` (`flowerSheets`: Bloomvale's flowers, from your own photos - see [Flowers from photos](#flowers-from-photos)). |

Returns `{ chunks, mat, river, features, forest, realms, water }` — `chunks` is the live `Map` of currently-built chunk meshes, `mat` is the shared terrain `ShaderMaterial`, `river`, `features` and `forest` the streaming handles (each with `dispose()`; `forest.stats` reports what it is drawing), `realms` `{ props, sky }` (`props.stats`, `props.landmarks()`).

## Individual exports

For custom setups you don't have to use `createOpenWorld` — the pieces are exported separately:

```js
import {
  createInfiniteTerrain, sampleTerrainSurfaceHeight,
  createWater,
  createForest, DEFAULT_TREE_PATHS, DEFAULT_FAKE_TREE_PATH,
  createOpenWorldGrass, createMountainsInOpenWorld,
  createWorldFeatures,
  runPreloads,
  terrainHeight, surfaceHeight, backgroundTerrainHeight, roadDistance, getMountainFactor,
  biomeWeightsAt, biomeName, listFeatures, describeLocation, lavaLevelAt,
  SPAWN_X, SPAWN_Z, WATER_LEVEL,
} from 'infterrain'
```

- **`createInfiniteTerrain(scene, options)`** — just the streaming terrain mesh/material (same `options` as above minus tree/water/forest concerns).
- **`sampleTerrainSurfaceHeight(x, z, verts)`** — height of the rendered terrain surface at a world position: exactly the chunk's own triangles, which is also exactly what a Havok heightfield built from the chunk mesh (`PhysicsShapeGroundMesh`) collides with. Use this instead of raw `terrainHeight` when you need a position flush with what's drawn, e.g. spawning something on the surface. (Before 1.1 it blended the four grid corners bilinearly, which on rough ground was metres off the triangles - things placed with it sank into the ground or floated.)
- **`createWater(scene, { verts, viewRadius })`** — the lakes at `WATER_LEVEL`: soft-shored patches near the camera, a plane to the horizon (see [Lakes](#lakes)).
- **`createWorldFeatures(scene, terrainMat, options)`** — biome props, lava and special places, for a custom setup (`createOpenWorld` calls it for you). Same options as `createOpenWorld`'s feature options.
- **`surfaceHeight(x, z)`** — `terrainHeight`, except over a well's lid, where it is the lid.
- **`createForest(scene, treePaths, fakeTreePath, verts, options)`** / **`createOpenWorldGrass(...)`** — vegetation. `options` are `options.forest`'s plus `viewRadius`, `physics` and `cameraPassMask`.
- **Forest grass and tall stands:** `createOpenWorldGrass(scene, types, { forestGrass: { textures: ['./grass1.jpg', './grass2.jpg'] } })` (or `createForestGrass(scene, opts)`) grows a thick floor of grass through every wood and along its edges, and here and there a stand of tall grass (1.25 - 1.7 m) that parts round the player (an orbit camera's target, or `opts.focus`). Tufts on black are cut out and packed several to a clump into an atlas; one thin-instanced mesh, `master_grass_forest`, refilled as the camera moves, thinning from `near` (18 m) and gone by `far` (55). Other opts: `density` (tufts a m², 1.8), `tall` (0..1), `height`, `tallHeight`, `brightness`, `verts`. `setForestGrass({ density, range })` thins it live for a graphics setting (the same numbers again do nothing).
- **Leaf pictures on bushes and trees:** crowns and bushes are plain colour unless given a picture of leaves (a cutout on black works). Trees: `createOpenWorld(..., { treeTexturePath: './images/leaves.jpg' })` or `setTreeTexture(scene, url, opts)`. Bushes: an entry `{ bushTexturePath: './images/leaves.jpg' }` in `createOpenWorldGrass`'s types (or `createOpenWorld`'s `bushTexturePath`, or `setBushTexture(scene, url, opts)`). The picture's densest middle is mirror-tiled round each crown at the crown's own brightness; its black becomes the shade inside the plant, and is cut out of the outer leaf layers (shells), so outlines are leaves, not facets. Autumn groves and berries keep their own colour. `opts`: `scale` (repeats per metre), `crop` (`[u0, v0, w, h]`), `tint` (0 the picture's colour .. 1 the plant's), `cut` (how dark counts as a gap, 0.42), `mix`. Before or after the forest is grown, either way.
- **Needles on the conifers:** pines and spruces don't take the tree picture - they wear a sheet of spruce sprigs drawn on a canvas at start-up (`needles.js`, about 0.15 s once), its black cut out of their leaf shells the same way, so their outlines break up into needles; each spruce tier also hangs a ragged fringe of needles off its rim, so the tiers don't read as plates. They keep their own colour. `setConiferTexture(scene, url, opts)` lays a picture of your own on them instead, `setConiferTexture(scene, null)` leaves them plain, `setConiferTexture(scene)` goes back to the needles.
- **`forestDensity(x, z)`**, **`forestCover(x, z)`**, **`speciesAt(x, z, groundY)`**, **`ancientTreesIn(ox, oz, size)`** — where the woods are and what grows in them, pure like `listFeatures`.
- **`createMountainsInOpenWorld(scene, counts, types, options)`** — mountain/volcano/hill landmark meshes, see above.
- **`terrainHeight(x, z)`** / **`backgroundTerrainHeight(x, z, hillSize)`** — raw procedural height sampling.
- **`roadDistance(x, z)`**, **`getMountainFactor(x, z)`** — world-shape queries used for splat/vegetation placement, useful if you're placing your own objects.
- **`SPAWN_X`**, **`SPAWN_Z`**, **`WATER_LEVEL`** — world constants.
- **`setTerrainNormalMaps(opts)`** / **`getTerrainNormalMaps()`** — the ground's bumps, live, for every terrain at once (see below).
- **`realmAt(x, z)`**, **`realmWeightsAt`**, **`realmCoordAt`**, **`realmStrangeness`**, **`realmLandmarksNear`**, **`inRealmFootprint`**, **`REALM_KINDS`**, **`REALM_INFO`** — the realms, pure (see [Realms](#realms)); **`createRealmProps(scene, options)`** / **`createRealmSky(scene)`** for a custom setup.

## Ground textures and bumps

The ground is painted from pictures in the host's `public/textures/`, each laid three ways (triplanar) so cliffs don't smear, at a random offset per cell so it never visibly tiles:

| Ground | Picture | Bumps (normal map) |
|---|---|---|
| grass (near spawn, then the two darker grasses further out) | `grass.jpg`, `first_dark_grass.jpg`, `second_dark_grass.jpg` | `grassnormal.jpg` (all three) |
| road | `road.jpg` | none - it reads smooth |
| rock | `rockdirt.jpg` | `rockdirtnormal.jpg` |
| high steep rock | `rockdirt2.jpg` | `rockdirt2normal.jpg` |
| cliffs (faces steeper than ~37°, all of it by ~48°) | `rock.jpg` | `rocknormal.jpg` |

The bump maps and `rock.jpg` are optional: a missing one costs only its bumps (or the cliffs fall back to `rockdirt.jpg`), with a warning. Maps are read OpenGL-style (green = up); pass `flipY: true` for DirectX-style ones.

**Bumps** are drawn near the camera only - full out to 60% of `distance`, gone by `distance` - and past that no bump texture is read at all. Snow and sand lie smooth. They light with the scene's sun and darken their own crevices.

```js
setTerrainNormalMaps(false)                    // off
setTerrainNormalMaps({ distance: 70 })         // a cheaper setting
setTerrainNormalMaps({ strength: 1.5, light: 1.2 })
// defaults: { enabled: true, distance: 140, strength: 1, light: 1, flipY: false }
```

**What it costs.** The shader reads only what a pixel needs: a layer whose weight is zero is skipped, and so is a projection under 2% (open ground reads one, not three); each stochastic cell blends its neighbours only in a band round its border (one read in its middle, not four). On WebGL2 every read takes gradients worked out once per pixel (`textureGrad`), which keeps that branching exact and stops the jump in offset at a cell border from picking a wrong mip level there. Measured in the demo lab on an Intel UHD at 1920x1080, the terrain's own GPU time per frame went from 26.7 to 3.3 ms on grass at eye height, 21.2 to 5.3 ms on a rock slope and 32.8 to 1.1 ms from above - with the bumps on. The shader takes about half a second to a second longer to compile the first time (Direct3D, measured ~0.9 s against ~0.35 s), so hosts should keep compiled effects (`Effect.PersistentMode = true`) or every reload of the terrain recompiles it. WebGL1 still works (plain sampling, the same result).

## Real surfaces

Everything the features, realms and forest build - boulders, crags, caves, wells, ruins, planks, trunks, logs, vines - is coloured by its vertices with a procedural grain on top. Hand `propTextures` a **surface** for a key instead, and every material of that key wears a real photo and its normal map:

```js
createOpenWorld(scene, trees, fake, specials, {
  propTextures: {
    rock:  { color: 'rock2.jpg', normal: 'rock2normal.jpg', scale: 0.42, tint: 0.55, relief: 2.2 },
    cliff: { color: 'rock.jpg', normal: 'rocknormal.jpg', scale: 0.2 },        // crags and caves (else rock)
    stone: { color: 'blocks.jpg', normal: 'blocksnormal.jpg', scale: 0.5 },   // wells, ruins, worked stone
    wood:  { color: 'planks.jpg', normal: 'planksnormal.jpg' },
    bark:  { color: 'bark.jpg', normal: 'barknormal.jpg' },                    // trunks, limbs, logs, stumps
    vine:  { color: 'vine.jpg', normal: 'fissures.jpg', flipY: true, tint: 0.85 }, // the Tangle's vines and lianas, the thornvines
  },
})
```

| Field | Default | |
|---|---|---|
| `color` | - | the photo |
| `normal` | - | its normal map (OpenGL-style; `flipY: true` for DirectX-style) |
| `scale` | `0.4` | repeats a metre, whatever size an instance was grown to |
| `tint` | `0.5` | `0` the photo's own colour .. `1` the thing's own colour with the photo's pattern (a desert's sandstone stays orange) - always at the vertex colour's brightness |
| `relief` | `1` | how deep the normal map reads |
| `far` | `70` | the relief fades out by this many metres |
| `tubeScale` | `1` | a whole number of times finer on tubes |

- **Laid on in 3D** - triplanar, in each thing's own space, so an instance carries its picture however it is turned; mirrored on faces that look away; shifted per instance so no two rocks show the same patch.
- **Tubes** (trunks, limbs, vines, beams, ropes) carry their own mapping from the geometry - round the tube a whole number of times, and along it - so bark runs up every branch and along every vine, read once instead of three times, its relief in the frame that mapping runs in.
- **Relief** catches the sun and darkens its own hollows. It follows `setTerrainNormalMaps`: off there, off here, and not one normal map is read.
- Nothing changes until a photo has loaded and its average colour is measured; a missing file keeps the grain. Materials without a surface compile exactly the shader they had.
- Cost, measured in the game on an Intel UHD: 0.1-0.3 ms a frame in the heaviest close views.

## Realms

The further you travel from the spawn (`SPAWN_X`, `SPAWN_Z` = 0, 500), the stranger the world becomes - in rings 600 m apart, each coming in over its first ~180 m, the rings bent in and out by up to ~150 m so from above they read as country, not circles:

| From | Realm | What changes |
|---|---|---|
| 0 | **The Heartlands** | nothing - the land as it always was |
| 600 | **The Vinewood Tangle** | lusher, darker green with ivy creeping over the ground; dense broadleaf jungle, no autumn; lianas hanging from the trees and winding up their trunks; vines crawling along the ground, leafy vine arches; overgrown ruins; fireflies and falling leaves |
| 1200 | **Bloomvale** | beds of flowers in bands curving across the land like bulb fields - rainbow roses and daisies in turn (magenta, violet, coral; white, cream, blush from afar); up close the flowers themselves, made of the host's photos ([Flowers from photos](#flowers-from-photos)); trees in pink, white and violet blossom; flowers taller than a house; avenues of rose arches; drifting petals |
| 1800 | **The Cragstone Heights** | the ground is stone and moss (`rockdirt.jpg` = the game's `rock1.jpg`, the most of it, and `grass2.jpg`); sparse pines and spruce; boulders, outcrops, standing stones, rock arches, cairns, stone circles; grit on the wind |
| 2400 | **The Hollow Graves** | dead grey grass and bare earth; most broadleaf trees bare, the rest dying, dead snags; fenced cemeteries with lanterns and the odd mausoleum, crypts, little knots of graves, lone headstones; wisps and mist |
| 3000 | **The Starfallen Beyond** | violet, teal and rose ground veined with pulsing light; alien-coloured trees glowing faintly; giant mushrooms, crystal spires, tentacle plants, glowing pods, black monoliths with burning runes; rocks and islands floating in the sky; skystairs - floating stepping stones spiralling up to an island; a ringed planet and two moons rising in the sky (seen first from the Graves); rising spores. Stranger still the further out (`realmStrangeness`). |

**A layer, nothing more.** Realms never change the height of the ground, the strange lands (biomes) or where the special places stand - data a host generated from those (hidden loot, ore spots, the world map's biome regions) stays true. The forest's density does change by realm, so a world map drawn from `forestDensity` should be rebuilt. The strange lands keep their own look wherever they lie.

**Asking where you are** - pure, a server can too:

```js
realmAt(x, z)            // { key: 'garden', name: 'Bloomvale', tagline, index: 2, t, weights, strangeness }
realmWeightsAt(x, z)     // { home, vine, garden, rocky, grave, alien, t } - sum to 1
realmLandmarksNear(x, z, 800)   // the set pieces: { kind, name, key, x, z, r, distance }
describeLocation(x, z)   // now names the realm too
```

A host can use these for a "now entering" banner when `realmAt(...).key` changes, for enemies that grow harder further out (`index`, `strangeness`), or to put loot and monsters at the set pieces (`options.realms.onLandmarkBuilt` gets each one's `spots`: a skystair's summit, a crypt's door, a cemetery's heart).

**What it costs.** The props stream round the camera like the forest - thin-instance batches per kind, variant and level of detail (a meadow of ten thousand flowers is a few draw calls), each variant built the first time it is needed, static bodies only within 70 m of the player. Measured in the demo lab on an Intel UHD at 1920x1080: the realms' props, set pieces and sky take 0.2-0.7 ms of GPU a frame; the terrain shader's realm work brings the ground to 2.2-4.6 ms at eye level in the outer realms (3.7 at home); no streaming step over 8 ms after the first one. The terrain shader takes ~2 s to compile the first time on Direct3D (keep `Effect.PersistentMode = true`).

### Flowers from photos

Bloomvale's flowers aren't modelled: they're made of your own photos of flowers shot on black ("sheets"), cut up and arranged by `bloomsheet.js`. Each head in a picture becomes a head on its own thin bending stem, and the picture's leaves become a spray at the clump's foot:
- A **face** is a head seen from the front, like a daisy. It's laid on a small domed disc tipped up at the sky.
- A **side** is a head or bud seen from the side, like a rose. It's a card that turns about its foot to face the camera, so the bloom always reads as the picture's own.

Without sheets there are no flower props: the ground still paints its beds, and the arbors are only leaves.

```js
createOpenWorld(scene, trees, fake, glbs, {
  realms: { flowerSheets: {
    daisy: { url: 'flower1.jpg', size: [622, 1024],             // the picture and its size in pixels
             faces: [[472, 555, 150], [174, 591, 148]],         // front-on heads: centre x, y and petal reach
             leaves: [135, 765, 605, 1005],                     // the leaf spray's box
             stem: [0.2, 0.27, 0.09], cut: 0.28 },              // stem colour; brightest channel that counts as flower
    rose:  { url: 'rainbowflower.jpg', size: [1024, 1536],
             sides: [{ box: [380, 92, 872, 432], foot: [585, 432] },               // side-on head: its box, and where the stem meets it
                     { box: [272, 18, 386, 182], foot: [338, 180], bud: true }],
             leaves: [40, 940, 920, 1530], stem: [0.24, 0.33, 0.13], cut: 0.1 },
  } },
})
```

What uses them:
- **Beds** alternate roses and daisies (white, cream, blush), with daisies and the odd rose between the beds.
- **Giant flowers** are a giant daisy or a giant rose.
- **Arbors** are climbed by roses.

How it's built:
- The picture is keyed off its black once, on the CPU. Each backdrop pixel takes the colour of the nearest flower (pull-push), so far-off mipmaps stay the flower's colour instead of fading to dark or to the picture's average.
- Each clump shape is one mesh with one material, thin-instanced and swaying in the same wind as the grass.
- The far shape of a clump is the near one with stems left out, so nothing jumps at the switch.
- Within ~45 m, where the flowers stand, the ground under a bed is its leaves and soil. The bed's colour is painted only further out.

`sheetClumpGeo`, `giantSheetFlowerGeo`, `bloomMaterial`, `BloomGeo` and `sideBloom` are exported for your own planting, such as a set piece or a cinematic's foreground.

Cost: in a dense bed, ~1.5 ms a frame on an Intel UHD at 1280x720 (86 → 76 fps uncapped).

## Forest

**Where.** `forestmap.js` lays real woods over the land: big forests hundreds of metres across with ragged edges, groves out in the open, glades inside the woods, and a ragged wall of trees round every clearing. One kind of tree dominates each stand - spruce on high ground and mountains, pine on its own stretches, oak in the lowlands, birch by the river and in bright groves. They keep off the spawn hub (groves from ~330 out, full woods by ~720), the roads (nothing within 12 of a centreline, thinner along the verges - a road through a wood is a tunnel of trees), the river, the special places, steep slopes, the strange lands' own growth, and the host's kept-clear spots. Some clearings, and rarely the deepest woods, hold an **ancient tree** - a giant three times anything round it, a landmark with spores drifting round its crown.

**What.** Every tree is the module's own low-poly geometry (`treegeo.js`): a trunk that flares into roots and tapers, limbs, a crown of clumps shaded as one soft volume, baked shading, and three levels of detail of the same structure. With them: bushes along the woods' edges, ferns, fallen logs and stumps. The shader (`foliage.js`) sways them in the same wind as the grass, lets the sun glow through the leaves, gives every tree its own shade of green and turns whole broadleaf groves gold and red. The terrain darkens to leaf litter under the canopy. Shafts of sunlight come down through gaps in the canopy along the host's real sun (`shafts.js`) and fade at night; leaves fall and motes drift in the woods by day.

**How it is drawn.** Streamed with the terrain's chunks, each laid out over several frames, dropped completely (instances, bodies, records) once out of range. Every kind is a few meshes drawing all of its trees at once as thin instances, refilled a few times a second with each tree in its own level of detail - a dense forest costs a few dozen draw calls. Within ~72 of the player every tree is also a plain `InstancedMesh` named `t<x>_<z>` and has a static cylinder body round its trunk (logs and stumps get bodies too), in the `cameraPassMask` group so a follow camera is never pulled in by a trunk passing behind the player.

## Biomes

The wilds between the roads are cut into regions about 760 units across, each drawn by hash from:

| Biome | The ground | What grows there |
|---|---|---|
| **Emberfrost Rift** | black basalt plates split by fissures of slow, crusted lava; live magma veins pulse in the cracks | trees of ice, obsidian shards; embers rising and snow falling through them |
| **Thornvine Barrens** | wind-rippled dunes | giant ribbed saguaros; vines thicker than a house arching out of the sand and back in; blowing sand |
| **Cloudstep Meadow** | bright meadow | clouds hovering a jump off the grass (you can stand on them), drifting seed-fluff |
| **Crystal Hollows** | pale cracked stone with crystal shards that glint | glowing crystal clusters in violet, teal and rose; glints in the air |
| **Skyneedle Grove** | dark moss | skyneedles - trees thinner than your arm that rise out of sight into the sky - and giant glowing mushrooms; fireflies |
| *The Wilds* | the land as it always was | — |

A biome is only ever allowed in the **wilds**: away from every road, the spawn hub, the river, the forest clearings and the host's [kept-clear spots](#keeping-a-hosts-places-clear). Those are where a host's own content sits, so a host that built along the roads keeps exactly the ground it built on. Regions blend into each other, and into native land, over ~150 units either side of their edge, and the first regions you reach are gentler versions of what lies further out.

Biomes reshape `terrainHeight` itself (plates and fissures, dunes, knolls), so physics, the host's own height queries and everything else see the same ground. The ground colours are recoloured from the textures the terrain already samples, so a strange land costs arithmetic, not more texture taps.

```js
import { biomeWeightsAt, dominantBiome, biomeName, BIOME_INFO } from 'infterrain'
biomeName(x, z)                      // 'Emberfrost Rift'
biomeWeightsAt(x, z).emberfrost      // 0..1
```

## Special places

One-off things you come across in the wilds, deterministic by position like everything else:

- **Well** — a wide, square-cut stone well (14 × 10 units inside) with a windlass across it, on a flattened green. Fall in and it is ~30 units deep; railed plank stairs climb its walls in straight flights, with a landing in each corner, back up to a gap in the rim.
- **Grotto** — a crack in the ground among boulders, a ramp down into it, and under the field a glowing cave: crystals, glowworms, a still lit pool.
- **Falls** — a crag of layered rock, stepping in tier by tier over mossy ledges to a broken skyline, with a waterfall pouring from a notch in its top into a plunge pool, spray and a rainbow standing in it, and fallen blocks round its foot. Behind the falling water a ledge leads into the rock, to a hidden crystal shrine. The pool spills into a creek that finds its own way downhill until it reaches a lake, the river or a hollow.
- **Rising falls** — a still pond whose water pours *up* out of it in a twisting column, breaking into rain far overhead, with stones floating loose around it.
- **Cloudstep** — clouds low enough to jump onto, climbing as stepping stones to a sky island.
- **Needle** — a lone skyneedle, hundreds of units tall.

```js
import { listFeatures, describeLocation } from 'infterrain'
listFeatures(x, z, 2000)   // [{ kind, x, y, z, distance, key }, ...] nearest first
describeLocation(x, z)     // ['Cloudstep Meadow', 'nearest: well 212m away']
```

**Going underground on a heightfield.** A heightfield has no holes, so a well cannot be one. Instead the grid vertex under it is pushed far down (a funnel), and a *lid* — a patch drawn with the terrain's own material, with colliders — covers the funnel at ground level, open only at the well mouth. The shaft has its own floor and walls clear of the funnel. For this to line up, those sites sit exactly on the terrain grid, so pass the same `verts` everywhere. `sampleTerrainSurfaceHeight` and `surfaceHeight` return the lid where one covers a pit, so things placed by height stand on it.

**Walking.** With physics on, everything walkable is built for a box-bodied character that can walk up a slope of about 0.65 but not step up a ledge more than a few centimetres (a typical capsule/box controller): stairs are smooth ramps under the planks, and every joint is kept under 0.04. Nothing is dug below y = -44, so a host that rescues players who fall out of the world (below -50, say) never mistakes the bottom of a well for the void.

**Hooks.** `onFeatureBuilt` reports each place as it streams in, with named `spots` inside it — the bottom of a well, a grotto's jaws, heart and treasure room, the shrine behind the falls, a cloud island's summit — for a host's loot, monsters or quests.

**Stash spots.** The hidden places — wells, grottos, the caves behind the falls — each keep three spots of open floor (`chest`, `weapon`, `patch`) clear of their fallen stones, crystals, stalagmites and cargo, so whatever a host leaves there stands on bare floor; a grotto keeps five more for ore veins (`ore0`–`ore4`), and its `chest` spot is in the treasure room no passage reaches — the way in is a window high in a wall, two cargo-box jumps up. `siteStashSpots(key)` gives them in the world, `y` being that floor (far below the lid over a well, so place things at it rather than on the ground height; a grotto's maze and the cave behind the falls stand on the ground itself). Pure, like `listFeatures` — a game server with no scene can lay out its loot with it:

```js
import { listFeatures, siteStashSpots } from 'infterrain'
for (const place of listFeatures(x, z, 3000).filter(p => p.kind === 'well'))
  siteStashSpots(place.key)   // [{ name: 'chest', x, y, z }, { name: 'weapon', ... }, { name: 'patch', ... }]
```

## Keeping a host's places clear

Biomes and special places are placed by hash, so a host with content at fixed coordinates names those spots and nothing new will touch them:

```js
await createOpenWorld(scene, trees, fakeTree, {
  keepClear: [{ x: 1200, z: 800, r: 60 }, /* ... */],
})
```

Inside `r` the ground is exactly what it always was; the new terrain eases in over 160 units beyond it. The default list is the fixed sites of the vessel open world (its castles, witch towers and graveyards) — `DEFAULT_KEEP_CLEAR`; pass `[]` for none.

## Bridges

Nobody has to wade. Built with the special places as they stream in (bridges.js), deterministic like everything else:

- **Road bridges** - wherever a road runs through water: a stone bridge for a long crossing (dressed slabs between parapet walls, on piers with cutwaters, lanterns on tall posts at its ends), a timber one for a short.
- **Boardwalks** - across every lake of any size (from ~1300 m²), shore to shore along its length; the big ones get a second across their width.
- **River footbridges** - every 450 m of the river's length, bank to bank (the roads cross it at fords).

Each rises from its shores in a gentle arch just high enough to clear the water (more over the river, which runs higher in its bed), its deck a chain of walkable ramp colliders that starts under the ground at both ends (no step to climb, wherever the drawn ground is), its rails and parapets solid and frictionless, all in the camera-pass group. They use the `wood` and `stone` materials, so a host's [real surfaces](#real-surfaces) are on them too. Never inside a kept-clear spot, a special place's footprint, or the lava fields. `onFeatureBuilt` reports each (`kind: 'bridge'`, its ends, length, deck height).

## Lakes

Every hollow below `WATER_LEVEL` holds water. Near the camera it is laid in per-chunk patches whose vertices know how deep the water is over the ground *as drawn* — the terrain's own triangles, not the ideal curve — so it fades out exactly at the shoreline, soft, with a rim of scum; beyond ~250 units a plane fills the horizon as before. Both fog through the scene's own fog mode.

## The demo lab

```
npm run demo
```

then open http://localhost:5199. A test bed set up the way the vessel client sets its open world up (same fog, lights, verts and Havok heightfield physics), with a stand-in player: **WASD** to move, **Shift** to sprint, **Space** to jump, **F** to toggle a free camera, and a *go to* list of every special place nearby. It serves the module's `src/` directly. `?look=clear` thins the fog; `?x=..&z=..` starts somewhere else. Ground textures and tree models are borrowed from a host's `public/` folder — set `INFTERRAIN_ASSETS` to point at one.

## Mountains, volcanoes and hills

`createMountainsInOpenWorld` scatters landmark **meshes** over the world, streamed per chunk the same way `createOpenWorldGrass` streams its cards. It is separate from `createOpenWorld` and does **not** build or alter terrain — these stand on whatever ground is already there, so adding or removing them never changes a height query anywhere in your game.

```js
await createMountainsInOpenWorld(scene,
  { mountainPerChunk: 2, volcanoPerChunk: 2, hillsPerChunk: 10 },
  [
    { mountaintexturePath: './images/textures/rock/rock1.jpg', qnty: 10, size: 'small'  },
    { volcanotexturePath:  './images/textures/rock/black.jpg', qnty: 10, size: 'medium' },
    { hillstexturePath:    './images/textures/grass/bush1.jpg', qnty: 10, size: 'large' },
  ],
  { viewRadius: 1, verts: OPENWORLD_TERRAIN_VERTS })
```

- **counts** — how many of each kind land in every loaded 256×256 chunk. Not a world total; the world streams infinitely, so there is no total.
- **types** — the texture key is what declares the kind. `size` is `"small" | "medium" | "large"`. `qnty` is a relative **weight**, used only to choose between several entries of the same kind — how many are placed is the counts argument's job, so the two numbers can never contradict each other. Optional per-entry `snow` and `glow` (0–1) override the defaults, which are snow on mountain tops and lava in volcano craters.
- **options** — `viewRadius`, `unloadRadius`, and `verts`, which must match what you passed to `createOpenWorld()`/`createInfiniteTerrain()` or landmarks ground against a surface that isn't the one being drawn.

Returns `{ chunks, pools, dispose }`.

Each kind is a radial mesh built from its own silhouette profile plus circular ridge noise — a mountain is a ridged peak, a volcano is a broader cone with a real crater that glows, a hill is a smooth dome. Three distinct masters are built per entry and instanced, so a field of ten hills is ten silhouettes rather than one repeated, at one draw call per entry rather than one per hill. They're lit by the host scene's own lights through the same `syncTerrainLighting` the ground uses, so they never look lit by a different sun.

Placement avoids roads, the river, water, cliffs too steep to sit on, and the spawn hub, and each footprint stays inside its own chunk so neighbours can't collide. Sites are chosen by hash, so a chunk streaming out and back in rebuilds identically.

One thing to know: a 256-unit chunk has finite room. Ten `large` hills is ten 96-unit footprints, which simply will not fit — they'll pack tighter and overlap (which reads fine, like a ridge), and past a point you'll get fewer than you asked for. Rather than under-delivering silently, it measures the average over the first 16 chunks and logs one `[infterrain]` warning telling you what was asked, what fitted, and the sizes involved.

## The river

A single river runs along Z and meanders in X, infinite in both directions because every part of it is a pure function of position — there is nothing to stream or store. It is carved into `terrainHeight` itself, so anything already sampling the terrain (your own object placement, physics, the forest) sees the channel for free.

Its character is drawn fresh **every 100 units** from seven variants — `calm`, `wide`, `narrow`, `rapids`, `gorge`, `shallows`, `pool` — each with its own width, depth, bank profile, flow speed, turbulence and bed rockiness. Neighbouring stretches cross-fade rather than switching at a line, so a stretch reads as *widening into shallows* instead of changing width instantly. The water shader reads the same values, so a rapid runs fast and broken with whitewater while a pool sits nearly still, and the terrain splat reads them too, so a gorge gets a boulder bed and a pool gets mud.

Practical behaviour worth knowing:

- The water surface follows the **lowest** untouched ground along the centreline within a window either side, so it descends with the landscape and stays below its own banks.
- The water ribbon is laid out to where the **drawn** bank comes up through it, per row and per side, rather than to the ideal channel width — the 16-unit grid cannot draw a bank that steep, so cutting the water at the ideal width left it ending in an edge hanging over lower ground. It fades out by its depth over the drawn ground, so the shore is soft.
- Where a road crosses, the river shallows into a wadeable **ford** rather than cutting the road in two — the same mechanism that already punches passes through the ridges.
- It fades out inside the spawn hub and as the mountains take over.
- Channel widths are sized against the terrain's own grid spacing. A carve finer than the mesh can draw is invisible however deep it is, so `createInfiniteTerrain` tells the river its real grid step and the narrow variants are clamped to stay renderable — raise `verts` and you get a proportionally finer river.

```js
import {
  createRiver,
  riverSurfaceY, riverDepthAt, riverCenterX, riverProfileAt,
  inRiverChannel, RIVER_VARIANTS, RIVER_SEGMENT,
} from 'infterrain'
```

- **`createRiver(scene)`** — streams the water surface. `createOpenWorld` already calls it and returns it as `river`; call it yourself only for a custom setup. Returns `{ chunks, mat, dispose }`.
- **`riverSurfaceY(z)`** — height of the water at this Z. Constant across the channel's width.
- **`riverDepthAt(x, z)`** — how deep the water is here, `0` on dry land. One call for "am I in the river, and how far in".
- **`inRiverChannel(x, z, margin?)`** — keep your own scattering out of the water, the way the bundled grass and forest already do.
- **`riverCenterX(z)`** / **`riverProfileAt(z)`** — the path itself, and the blended variant values (including `variantId`) at a point, for placing your own rocks, crossings or fishing spots.

## Logging

infterrain logs sanity-check messages prefixed with `[infterrain]` (texture load status, first chunk built, missing scene fog config, etc.) via `console.log`/`console.warn`/`console.error`, so integration issues are visible without a debugger attached.

## License

ISC
