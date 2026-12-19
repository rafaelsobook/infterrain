// The crag mesher's worker: a formation's spec and the ground under it in,
// its meshes out (one per level of detail), the arrays handed over rather
// than copied. Meshing a big formation takes a few hundred milliseconds -
// here, never on the frame.
import { meshFormation } from './cragmesh.js'

self.onmessage = e => {
  const { id, spec, grid, levels } = e.data
  try {
    const meshes = levels.map(l => meshFormation(spec, grid, l.h, l))
    const transfer = []
    for (const m of meshes) transfer.push(m.positions.buffer, m.normals.buffer, m.aux.buffer, m.land.buffer, m.indices.buffer)
    self.postMessage({ id, meshes }, transfer)
  } catch (err) {
    self.postMessage({ id, error: String(err?.stack ?? err) })
  }
}
