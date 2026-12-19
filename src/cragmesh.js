// ── Crag mesher ──────────────────────────────────────────────────────────
//
// Turns a formation's distance field (cragshape.js) into triangles: SURFACE
// NETS over a regular grid - a vertex in every grid cell the surface passes
// through, at the average of where it crosses the cell's edges, and a quad
// across every grid edge it crosses. Smooth, watertight where it matters,
// and every quad roughly the grid's size.
//
// The grid's floor lies under the ground, inside the rock, and makes no
// faces: the mesh is open underneath, where nobody can see.
//
// Each vertex carries, besides its normal (the field's own gradient, so the
// light catches the rock's small breaks the grid is too coarse to model):
//   aux.x  occlusion - how shut in it is (the field sampled out along the
//          normal: deep in a gully, under a ledge, inside the arch)
//   aux.y  how far below the turf on top it is (metres)
//   aux.z  how far above the ground it is (metres)
//   aux.w  the bed coordinate - its whole part names the bed of rock
// and land: how much of the Thornvine Barrens, the Cloudstep Meadow and the
// Skyneedle Grove it stands in (biomes.js), so a crag wears the land's colours.
//
// Pure: no Babylon, no world. Runs in cragworker.js; the same code runs on
// the main thread where there are no workers.

import { cragColumn, cragPoint } from './cragshape.js'

/**
 * The drawn ground over a formation's bounds, sampled on a lattice by the
 * main thread (which knows the host's world) and read back here bilinearly.
 */
// the strange lands' weights over the bounds, on the grid's coarser land
// lattice (landStep): [thornvine, cloudmeadow, skyneedle]
function landReader(grid) {
  const { x0, z0, landStep: step, landN: n, land } = grid
  if (!land) return () => [0, 0, 0]
  return (x, z) => {
    let fx = (x - x0) / step, fz = (z - z0) / step
    fx = fx < 0 ? 0 : fx > n - 1.001 ? n - 1.001 : fx
    fz = fz < 0 ? 0 : fz > n - 1.001 ? n - 1.001 : fz
    const ix = fx | 0, iz = fz | 0
    const tx = fx - ix, tz = fz - iz
    const out = [0, 0, 0]
    for (let c = 0; c < 3; c++) {
      const a = land[(iz * n + ix) * 3 + c], b = land[(iz * n + ix + 1) * 3 + c]
      const d = land[((iz + 1) * n + ix) * 3 + c], e = land[((iz + 1) * n + ix + 1) * 3 + c]
      out[c] = (a + (b - a) * tx) * (1 - tz) + (d + (e - d) * tx) * tz
    }
    return out
  }
}

export function groundReader(grid) {
  const { x0, z0, step, nx, nz, h } = grid
  return (x, z) => {
    let fx = (x - x0) / step, fz = (z - z0) / step
    fx = fx < 0 ? 0 : fx > nx - 1.001 ? nx - 1.001 : fx
    fz = fz < 0 ? 0 : fz > nz - 1.001 ? nz - 1.001 : fz
    const ix = fx | 0, iz = fz | 0
    const tx = fx - ix, tz = fz - iz
    const a = h[iz * nx + ix], b = h[iz * nx + ix + 1]
    const c = h[(iz + 1) * nx + ix], d = h[(iz + 1) * nx + ix + 1]
    return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz
  }
}

const EDGES = [
  [0, 1], [2, 3], [4, 5], [6, 7],   // along x
  [0, 2], [1, 3], [4, 6], [5, 7],   // along y
  [0, 4], [1, 5], [2, 6], [3, 7],   // along z
]

/**
 * Mesh formation `f` at grid spacing `h`. `opts.ao` bakes occlusion (the
 * far level skips it). Returns { positions, normals, aux, land, indices } with
 * positions relative to (f.x, 0, f.z) - the mesh is placed there.
 */
export function meshFormation(f, grid, h, opts = {}) {
  const ground = groundReader(grid)
  const landAt = landReader(grid)
  const { ao = true } = opts
  const x0 = f.x - f.R, z0 = f.z - f.R
  let gMin = Infinity
  for (let i = 0; i < grid.h.length; i++) gMin = Math.min(gMin, grid.h[i])
  // the grid's floor 6 m under the lowest ground, its roof over the top
  const y0 = gMin - 6
  const y1 = f.top + 8
  const nx = Math.ceil((2 * f.R) / h) + 1
  const nz = nx
  const ny = Math.ceil((y1 - y0) / h) + 1
  const N = nx * ny * nz
  const field = new Float32Array(N)
  const at = (i, j, k) => (k * ny + j) * nx + i

  // ── the field, a column at a time
  for (let k = 0; k < nz; k++) {
    const z = z0 + k * h
    for (let i = 0; i < nx; i++) {
      const x = x0 + i * h
      const col = cragColumn(f, ground, x, z)
      if (col.near > h * 2) {
        // nothing within reach of this column - its distance is at least
        // `near` all the way up, which is all the mesher needs to know
        for (let j = 0; j < ny; j++) field[at(i, j, k)] = col.near
        continue
      }
      for (let j = 0; j < ny; j++) {
        const y = y0 + j * h
        // above the turf the field is just the height over it
        field[at(i, j, k)] = y > col.top + 6 ? y - col.top : cragPoint(f, col, x, y, z)
      }
    }
  }
  // (no faces along the grid's own floor: quads only cross edges between
  // samples, so the walls simply stop there - the mesh is open underneath)

  // ── a vertex in every cell the surface crosses
  const cnx = nx - 1, cny = ny - 1, cnz = nz - 1
  const cellVert = new Int32Array(cnx * cny * cnz).fill(-1)
  const cAt = (i, j, k) => (k * cny + j) * cnx + i
  let pos = []
  const corner = new Float32Array(8)
  for (let k = 0; k < cnz; k++)
    for (let j = 0; j < cny; j++)
      for (let i = 0; i < cnx; i++) {
        let mask = 0
        for (let c = 0; c < 8; c++) {
          const v = field[at(i + (c & 1), j + ((c >> 1) & 1), k + ((c >> 2) & 1))]
          corner[c] = v
          if (v < 0) mask |= 1 << c
        }
        if (mask === 0 || mask === 255) continue
        let sx = 0, sy = 0, sz = 0, n = 0
        for (const [a, b] of EDGES) {
          const va = corner[a], vb = corner[b]
          if ((va < 0) === (vb < 0)) continue
          const t = va / (va - vb)
          sx += (a & 1) + (((b & 1) - (a & 1)) * t)
          sy += ((a >> 1) & 1) + ((((b >> 1) & 1) - ((a >> 1) & 1)) * t)
          sz += ((a >> 2) & 1) + ((((b >> 2) & 1) - ((a >> 2) & 1)) * t)
          n++
        }
        cellVert[cAt(i, j, k)] = pos.length / 3
        pos.push(x0 + (i + sx / n) * h, y0 + (j + sy / n) * h, z0 + (k + sz / n) * h)
      }

  // ── a quad across every grid edge the surface crosses, wound so its
  // front faces out of the rock
  let idx = []
  const quad = (a, b, c, d, flip) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return
    // Babylon takes a triangle counter-clockwise on screen as its front
    if (flip) idx.push(a, b, c, a, c, d)
    else idx.push(a, c, b, a, d, c)
  }
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const v0 = field[at(i, j, k)]
        const in0 = v0 < 0
        // edge along x: the four cells round it (j-1..j, k-1..k)
        if (i < cnx && j > 0 && k > 0 && j < cny && k < cnz) {
          if (in0 !== (field[at(i + 1, j, k)] < 0))
            quad(cellVert[cAt(i, j - 1, k - 1)], cellVert[cAt(i, j, k - 1)], cellVert[cAt(i, j, k)], cellVert[cAt(i, j - 1, k)], !in0)
        }
        // along y
        if (j < cny && i > 0 && k > 0 && i < cnx && k < cnz) {
          if (in0 !== (field[at(i, j + 1, k)] < 0))
            quad(cellVert[cAt(i - 1, j, k - 1)], cellVert[cAt(i - 1, j, k)], cellVert[cAt(i, j, k)], cellVert[cAt(i, j, k - 1)], !in0)
        }
        // along z
        if (k < cnz && i > 0 && j > 0 && i < cnx && j < cny) {
          if (in0 !== (field[at(i, j, k + 1)] < 0))
            quad(cellVert[cAt(i - 1, j - 1, k)], cellVert[cAt(i, j - 1, k)], cellVert[cAt(i, j, k)], cellVert[cAt(i - 1, j, k)], !in0)
        }
      }

  // ── drop the crumbs: pieces of rock joined to nothing (a bed standing out
  // past the one under it at a headland's tip, a scrap of scree poking out
  // of the ground) - every piece under 5% of the biggest goes
  {
    const nv0 = pos.length / 3
    const parent = new Int32Array(nv0)
    for (let i = 0; i < nv0; i++) parent[i] = i
    const find = a => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a] } return a }
    for (let t = 0; t < idx.length; t += 3) {
      const a = find(idx[t]), b = find(idx[t + 1]), c = find(idx[t + 2])
      if (a !== b) parent[a] = b
      const b2 = find(b)
      if (b2 !== c) parent[c] = b2
    }
    const count = new Map()
    for (let t = 0; t < idx.length; t += 3) { const r = find(idx[t]); count.set(r, (count.get(r) || 0) + 1) }
    let biggest = 0
    for (const c of count.values()) biggest = Math.max(biggest, c)
    const keepMin = Math.max(biggest * 0.05, 30)
    const kept = []
    for (let t = 0; t < idx.length; t += 3) {
      if (count.get(find(idx[t])) >= keepMin) kept.push(idx[t], idx[t + 1], idx[t + 2])
    }
    const remap = new Int32Array(nv0).fill(-1)
    const np = []
    for (let i = 0; i < kept.length; i++) {
      const v = kept[i]
      if (remap[v] < 0) { remap[v] = np.length / 3; np.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]) }
      kept[i] = remap[v]
    }
    pos = np
    idx = kept
  }

  // ── per vertex: the field's gradient for a normal, occlusion, and what
  // the shader needs to know about where on the rock it is
  const nv = pos.length / 3
  const positions = new Float32Array(nv * 3)
  const normals = new Float32Array(nv * 3)
  const aux = new Float32Array(nv * 4)
  const land = new Float32Array(nv * 3)
  const e = Math.max(0.35, h * 0.4)
  const out = {}
  const F = (x, y, z) => cragPoint(f, cragColumn(f, ground, x, z), x, y, z)
  for (let n = 0; n < nv; n++) {
    const x = pos[n * 3], y = pos[n * 3 + 1], z = pos[n * 3 + 2]
    const col = cragColumn(f, ground, x, z)
    cragPoint(f, col, x, y, z, out)
    let gx = F(x + e, y, z) - F(x - e, y, z)
    let gy = cragPoint(f, col, x, y + e, z) - cragPoint(f, col, x, y - e, z)
    let gz = F(x, y, z + e) - F(x, y, z - e)
    const gl = Math.hypot(gx, gy, gz) || 1
    gx /= gl; gy /= gl; gz /= gl
    let occ = 1
    if (ao) {
      // how much rock the normal runs into within 1.5 - 14 m
      let shut = 0
      // (none nearer than 2.5 m: a joint's narrow groove would read as a
      // black smudge on the face)
      for (const [k, w] of [[2.5, 0.35], [5, 0.3], [9, 0.22], [15, 0.14]]) {
        const d = F(x + gx * k, y + gy * k, z + gz * k)
        shut += Math.max(0, k - d) / k * w
      }
      occ = Math.max(0.25, 1 - shut * 1.1)
    }
    positions[n * 3] = x - f.x
    positions[n * 3 + 1] = y
    positions[n * 3 + 2] = z - f.z
    normals[n * 3] = gx; normals[n * 3 + 1] = gy; normals[n * 3 + 2] = gz
    aux[n * 4] = occ
    aux[n * 4 + 1] = out.belowTop
    aux[n * 4 + 2] = out.aboveGround
    aux[n * 4 + 3] = out.strata
    const lw = landAt(x, z)
    land[n * 3] = lw[0]; land[n * 3 + 1] = lw[1]; land[n * 3 + 2] = lw[2]
  }
  const indices = nv > 65535 ? new Uint32Array(idx) : new Uint16Array(idx)
  return { positions, normals, aux, land, indices }
}
