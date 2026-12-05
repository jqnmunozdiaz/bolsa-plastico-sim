/**
 * Reads an STL file (binary or ASCII) into a flat list of triangles (9 floats each) and prepares
 * it as an obstacle: upright, standing on the floor, centred, outward-facing and scaled so its
 * largest dimension is `size` metres. Everything happens in the browser; the file is not uploaded.
 */

export function parseSTL(buffer) {
  const bytes = new Uint8Array(buffer);
  const dv = new DataView(buffer);
  // Binary STL: 80-byte header + count + 50 bytes per triangle. ASCII starts with "solid" and
  // does not match that size (some binary files also start with "solid", so check the size).
  if (buffer.byteLength >= 84) {
    const n = dv.getUint32(80, true);
    if (84 + 50 * n === buffer.byteLength) {
      const tris = new Float32Array(9 * n);
      for (let t = 0; t < n; t++) {
        const o = 84 + 50 * t + 12;
        for (let k = 0; k < 9; k++) tris[9 * t + k] = dv.getFloat32(o + 4 * k, true);
      }
      return tris;
    }
  }
  const text = new TextDecoder().decode(bytes);
  const nums = [];
  const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
  let m;
  while ((m = re.exec(text))) nums.push(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
  if (nums.length < 9 || nums.length % 9 !== 0) throw new Error('no parece un archivo STL válido');
  return new Float32Array(nums);
}

/**
 * @param tris   Float32Array from parseSTL
 * @param zUp    the file has Z pointing up (usual for STL / 3D printing); the scene uses Y up
 * @param size   largest dimension after fitting, in metres
 */
export function prepareObstacleMesh(tris, { zUp = true, size = 0.35 } = {}) {
  const out = new Float32Array(tris.length);
  for (let i = 0; i < tris.length; i += 3) {
    const x = tris[i], y = tris[i + 1], z = tris[i + 2];
    if (zUp) {
      out[i] = x;
      out[i + 1] = z;
      out[i + 2] = -y;
    } else {
      out[i] = x;
      out[i + 1] = y;
      out[i + 2] = z;
    }
  }
  // Drop degenerate / non-finite triangles
  let kept = 0;
  for (let t = 0; t < out.length / 9; t++) {
    let ok = true;
    for (let k = 0; k < 9; k++) if (!Number.isFinite(out[9 * t + k])) ok = false;
    if (ok) {
      const o = 9 * t;
      const ux = out[o + 3] - out[o], uy = out[o + 4] - out[o + 1], uz = out[o + 5] - out[o + 2];
      const vx = out[o + 6] - out[o], vy = out[o + 7] - out[o + 1], vz = out[o + 8] - out[o + 2];
      ok = (uy * vz - uz * vy) ** 2 + (uz * vx - ux * vz) ** 2 + (ux * vy - uy * vx) ** 2 > 0;
    }
    if (ok) {
      if (kept !== t) out.copyWithin(9 * kept, 9 * t, 9 * t + 9);
      kept++;
    }
  }
  const res = out.slice(0, 9 * kept);
  if (!kept) throw new Error('el archivo no tiene triángulos válidos');

  // Bounding box -> centre on X/Z, base on the floor, scale to `size`
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < res.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (res[i + k] < mn[k]) mn[k] = res[i + k];
      if (res[i + k] > mx[k]) mx[k] = res[i + k];
    }
  }
  const s = size / Math.max(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]);
  const cx = (mn[0] + mx[0]) / 2, cz = (mn[2] + mx[2]) / 2;
  for (let i = 0; i < res.length; i += 3) {
    res[i] = (res[i] - cx) * s;
    res[i + 1] = (res[i + 1] - mn[1]) * s;
    res[i + 2] = (res[i + 2] - cz) * s;
  }

  // Outward-facing: a closed mesh has positive signed volume when its triangles face out
  let vol = 0;
  for (let o = 0; o < res.length; o += 9) {
    vol += res[o] * (res[o + 4] * res[o + 8] - res[o + 5] * res[o + 7]) -
      res[o + 1] * (res[o + 3] * res[o + 8] - res[o + 5] * res[o + 6]) +
      res[o + 2] * (res[o + 3] * res[o + 7] - res[o + 4] * res[o + 6]);
  }
  if (vol < 0) {
    for (let o = 0; o < res.length; o += 9) {
      for (let k = 0; k < 3; k++) {
        const tmp = res[o + 3 + k];
        res[o + 3 + k] = res[o + 6 + k];
        res[o + 6 + k] = tmp;
      }
    }
  }
  return { tris: res, triangles: kept };
}

/**
 * Simplified copy of a mesh for collisions (vertex clustering): vertices are snapped to a grid
 * (3 mm or coarser) and merged; triangles that collapse are dropped, until at most
 * `maxTriangles` remain. Keeps building the obstacle's distance field quick (about a second) for
 * detailed scans. The drawn model keeps every triangle.
 */
export function simplifyForCollision(tris, cell = 0.003, maxTriangles = 15000) {
  if (tris.length / 9 <= maxTriangles) return tris;
  // Coarsen until it fits (each pass ~30 % bigger cells)
  for (;;) {
    const out = clusterOnce(tris, cell);
    if (out.length / 9 <= maxTriangles) return out;
    cell *= 1.3;
  }
}

function clusterOnce(tris, cell) {
  const inv = 1 / cell;
  const key = (i) => `${Math.round(tris[i] * inv)},${Math.round(tris[i + 1] * inv)},${Math.round(tris[i + 2] * inv)}`;
  const ids = new Map(), sum = [], cnt = [];
  const idOf = (i) => {
    const k = key(i);
    let id = ids.get(k);
    if (id === undefined) {
      id = cnt.length;
      ids.set(k, id);
      sum.push(0, 0, 0);
      cnt.push(0);
    }
    sum[3 * id] += tris[i]; sum[3 * id + 1] += tris[i + 1]; sum[3 * id + 2] += tris[i + 2];
    cnt[id]++;
    return id;
  };
  const faces = [];
  const seen = new Set();
  for (let o = 0; o < tris.length; o += 9) {
    const a = idOf(o), b = idOf(o + 3), c = idOf(o + 6);
    if (a === b || b === c || a === c) continue;
    const sorted = [a, b, c].sort((x, y) => x - y).join(',');
    if (seen.has(sorted)) continue;
    seen.add(sorted);
    faces.push(a, b, c);
  }
  const out = new Float32Array(faces.length * 3);
  for (let f = 0; f < faces.length; f++) {
    const id = faces[f];
    out[3 * f] = sum[3 * id] / cnt[id];
    out[3 * f + 1] = sum[3 * id + 1] / cnt[id];
    out[3 * f + 2] = sum[3 * id + 2] / cnt[id];
  }
  return out;
}
