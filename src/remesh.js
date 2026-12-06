/**
 * Carries a running simulation over to a finer (or coarser) mesh of the same object, so a shape
 * found at low resolution can be continued at high resolution.
 *
 * Both meshes come from the same generator, so their rest shapes are the same surface. Each new
 * vertex is matched to the closest point of the old rest surface (preferring triangles that face
 * the same way, so the coincident layers of the bag stay apart) and takes the old mesh's current
 * position and velocity there, interpolated. The new mesh then starts with the old, coarser shape
 * and adds its own detail as it keeps simulating.
 *
 * Plastic creases are carried as "how much of the current bend is permanent" (old hinge nearest
 * in the rest shape), applied to the new mesh's own bend angles.
 */

/** Area-weighted vertex normals of a triangle mesh. */
function vertexNormals(P, I, N) {
  const n = new Float32Array(3 * N);
  for (let t = 0; t < I.length; t += 3) {
    const a = 3 * I[t], b = 3 * I[t + 1], c = 3 * I[t + 2];
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const o of [a, b, c]) { n[o] += nx; n[o + 1] += ny; n[o + 2] += nz; }
  }
  for (let i = 0; i < N; i++) {
    const l = Math.hypot(n[3 * i], n[3 * i + 1], n[3 * i + 2]) || 1;
    n[3 * i] /= l; n[3 * i + 1] /= l; n[3 * i + 2] /= l;
  }
  return n;
}

/** Closest point on triangle (a, b, c) to p, as barycentric weights (Ericson 5.1.5). */
function closestBary(P, ia, ib, ic, px, py, pz, out) {
  const a = 3 * ia, b = 3 * ib, c = 3 * ic;
  const abx = P[b] - P[a], aby = P[b + 1] - P[a + 1], abz = P[b + 2] - P[a + 2];
  const acx = P[c] - P[a], acy = P[c + 1] - P[a + 1], acz = P[c + 2] - P[a + 2];
  const apx = px - P[a], apy = py - P[a + 1], apz = pz - P[a + 2];
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let u, v, w;
  if (d1 <= 0 && d2 <= 0) { u = 1; v = 0; w = 0; }
  else {
    const bpx = apx - abx, bpy = apy - aby, bpz = apz - abz;
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = apx - acx, cpy = apy - acy, cpz = apz - acz;
    const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) { u = 0; v = 1; w = 0; }
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) { const t = d1 / (d1 - d3); u = 1 - t; v = t; w = 0; }
    else if (d6 >= 0 && d5 <= d6) { u = 0; v = 0; w = 1; }
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) { const t = d2 / (d2 - d6); u = 1 - t; v = 0; w = t; }
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const t = (d4 - d3) / (d4 - d3 + (d5 - d6)); u = 0; v = 1 - t; w = t; }
    else { const den = 1 / (va + vb + vc); v = vb * den; w = vc * den; u = 1 - v - w; }
  }
  out[0] = u; out[1] = v; out[2] = w;
  const qx = u * P[a] + v * P[b] + w * P[c], qy = u * P[a + 1] + v * P[b + 1] + w * P[c + 1], qz = u * P[a + 2] + v * P[b + 2] + w * P[c + 2];
  return (qx - px) ** 2 + (qy - py) ** 2 + (qz - pz) ** 2;
}

/** Grid of the old triangles (rest shape) for nearest-triangle queries. */
function triGrid(P, I, cell) {
  const map = new Map();
  const inv = 1 / cell;
  for (let t = 0; t < I.length / 3; t++) {
    const lo = [0, 1, 2].map((k) => Math.floor(Math.min(P[3 * I[3 * t] + k], P[3 * I[3 * t + 1] + k], P[3 * I[3 * t + 2] + k]) * inv));
    const hi = [0, 1, 2].map((k) => Math.floor(Math.max(P[3 * I[3 * t] + k], P[3 * I[3 * t + 1] + k], P[3 * I[3 * t + 2] + k]) * inv));
    for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) {
      const key = `${x},${y},${z}`;
      let l = map.get(key);
      if (!l) map.set(key, (l = []));
      l.push(t);
    }
  }
  return { map, inv };
}

/**
 * Old-mesh sample for every new vertex: { tri: Int32Array, bary: Float32Array } (3 old vertex
 * ids and 3 weights per new vertex).
 */
function matchVertices(from, to) {
  const P = from.restPos, I = from.indices, Q = to.restPos, N = to.numVerts;
  const cell = Math.max(0.01, 2 * from.meanEdge);
  const g = triGrid(P, I, cell);
  const nNew = vertexNormals(Q, to.indices, N);
  // Face normals of the old triangles (vertex normals are meaningless on welded seams)
  const triN = new Float32Array(I.length);
  for (let t = 0; t < I.length / 3; t++) {
    const a = 3 * I[3 * t], b = 3 * I[3 * t + 1], c = 3 * I[3 * t + 2];
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    triN[3 * t] = uy * vz - uz * vy; triN[3 * t + 1] = uz * vx - ux * vz; triN[3 * t + 2] = ux * vy - uy * vx;
  }
  const tri = new Int32Array(3 * N), bary = new Float32Array(3 * N);
  const w = new Float64Array(3);
  for (let i = 0; i < N; i++) {
    const px = Q[3 * i], py = Q[3 * i + 1], pz = Q[3 * i + 2];
    const cx = Math.floor(px * g.inv), cy = Math.floor(py * g.inv), cz = Math.floor(pz * g.inv);
    let best = -1, bestScore = Infinity, bw = [1, 0, 0];
    for (let r = 1; r <= 4 && best < 0; r++) {
      for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) for (let z = cz - r; z <= cz + r; z++) {
        const l = g.map.get(`${x},${y},${z}`);
        if (!l) continue;
        for (const t of l) {
          const d2 = closestBary(P, I[3 * t], I[3 * t + 1], I[3 * t + 2], px, py, pz, w);
          // Facing the other way (a coincident layer of the bag): only if nothing better is near
          const dot = triN[3 * t] * nNew[3 * i] + triN[3 * t + 1] * nNew[3 * i + 1] + triN[3 * t + 2] * nNew[3 * i + 2];
          const score = d2 + (dot < 0 ? 1e-4 : 0);
          if (score < bestScore) { bestScore = score; best = t; bw = [w[0], w[1], w[2]]; }
        }
      }
    }
    if (best < 0) best = 0;
    for (let k = 0; k < 3; k++) { tri[3 * i + k] = I[3 * best + k]; bary[3 * i + k] = bw[k]; }
  }
  return { tri, bary };
}

/**
 * Copies the state of solver `from` into solver `to` (another mesh of the same object).
 * Returns the set of new vertices that sit on fixed film of the old mesh.
 */
export function transferState(from, to) {
  // The matching only depends on the two rest shapes: kept on `to` for the next transfer
  let m = to._match;
  if (!m || m.from !== from.restPos) m = to._match = { from: from.restPos, ...matchVertices(from, to), hinge: null };
  const { tri, bary } = m;
  const N = to.numVerts;
  const onPinned = new Set();
  for (let i = 0; i < N; i++) {
    let x = 0, y = 0, z = 0, vx = 0, vy = 0, vz = 0, allPinned = true;
    for (let k = 0; k < 3; k++) {
      const o = tri[3 * i + k], b = bary[3 * i + k];
      x += b * from.pos[3 * o]; y += b * from.pos[3 * o + 1]; z += b * from.pos[3 * o + 2];
      vx += b * from.vel[3 * o]; vy += b * from.vel[3 * o + 1]; vz += b * from.vel[3 * o + 2];
      if (b > 0.01 && !from.pinned[o]) allPinned = false;
    }
    to.pos[3 * i] = x; to.pos[3 * i + 1] = y; to.pos[3 * i + 2] = z;
    to.vel[3 * i] = vx; to.vel[3 * i + 1] = vy; to.vel[3 * i + 2] = vz;
    if (allPinned) onPinned.add(i);
  }
  to.prevPos.set(to.pos);
  to.extForces.fill(0);

  // Plastic creases: share of each hinge's bend that has become permanent, from the nearest old
  // hinge (rest shape), applied to the new hinge's own current bend.
  const share = new Float32Array(from.numBending);
  const wrap = (d) => (d > Math.PI ? d - 2 * Math.PI : d < -Math.PI ? d + 2 * Math.PI : d);
  for (let h = 0; h < from.numBending; h++) {
    const cur = from._computeDihedralAngle(from.pos, from.bendI0[h], from.bendI1[h], from.bendI2[h], from.bendI3[h]);
    const bent = wrap(cur - from.bendInitialAngle[h]);
    const kept = wrap(from.bendRestAngle[h] - from.bendInitialAngle[h]);
    share[h] = Math.abs(bent) > 0.05 ? Math.max(0, Math.min(1, kept / bent)) : 0;
  }
  if (!m.hinge) m.hinge = matchHinges(from, to);
  for (let h = 0; h < to.numBending; h++) {
    const best = m.hinge[h];
    const init = to.bendInitialAngle[h];
    if (best < 0 || share[best] === 0) { to.bendRestAngle[h] = init; continue; }
    const cur = to._computeDihedralAngle(to.pos, to.bendI0[h], to.bendI1[h], to.bendI2[h], to.bendI3[h]);
    to.bendRestAngle[h] = init + share[best] * wrap(cur - init);
  }
  return onPinned;
}

/** Nearest old hinge (by rest-shape edge midpoint) of every new hinge, -1 if none near. */
function matchHinges(from, to) {
  const mid = (s, h) => {
    const a = 3 * s.bendI0[h], b = 3 * s.bendI1[h];
    return [(s.restPos[a] + s.restPos[b]) / 2, (s.restPos[a + 1] + s.restPos[b + 1]) / 2, (s.restPos[a + 2] + s.restPos[b + 2]) / 2];
  };
  const out = new Int32Array(to.numBending).fill(-1);
  const cell = Math.max(0.01, 2 * from.meanEdge), inv = 1 / cell;
  const hinges = new Map();
  for (let h = 0; h < from.numBending; h++) {
    const m = mid(from, h);
    const key = `${Math.floor(m[0] * inv)},${Math.floor(m[1] * inv)},${Math.floor(m[2] * inv)}`;
    let l = hinges.get(key);
    if (!l) hinges.set(key, (l = []));
    l.push(h);
  }
  for (let h = 0; h < to.numBending; h++) {
    const m = mid(to, h);
    const cx = Math.floor(m[0] * inv), cy = Math.floor(m[1] * inv), cz = Math.floor(m[2] * inv);
    let best = -1, bd = Infinity;
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (let z = cz - 1; z <= cz + 1; z++) {
      const l = hinges.get(`${x},${y},${z}`);
      if (!l) continue;
      for (const o of l) {
        const q = mid(from, o);
        const d = (q[0] - m[0]) ** 2 + (q[1] - m[1]) ** 2 + (q[2] - m[2]) ** 2;
        if (d < bd) { bd = d; best = o; }
      }
    }
    out[h] = best;
  }
  return out;
}
