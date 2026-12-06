/**
 * XPBD (Extended Position Based Dynamics) Thin-Shell Plastic Film Solver
 *
 * Models an HDPE supermarket bag with:
 * - Near-inextensible membrane stretch/shear constraints
 * - Signed dihedral bending constraints with elasto-plastic crease memory
 * - Triangle aerodynamic drag & subtle internal air cushion
 * - Fast spatial-hash self-collision + floor collision
 */
export class XPBDBagSolver {
  constructor(bagMeshData, params = {}) {
    this.numVerts = bagMeshData.numVertices;
    this.numTris = bagMeshData.numTriangles;
    this.indices = bagMeshData.indices;
    this.leftTipIndices = bagMeshData.leftTipIndices ?? [];
    this.rightTipIndices = bagMeshData.rightTipIndices ?? [];
    this.handleArc = bagMeshData.handleArc ?? null;
    // Named groups of vertices that can be fixed in place (bag: the two handle tips)
    this.pinGroups = bagMeshData.pinGroups ?? { left: this.leftTipIndices, right: this.rightTipIndices };
    this.pinCandidates = Int32Array.from(new Set(Object.values(this.pinGroups).flat()));
    this.gussetIndices = bagMeshData.gussetIndices;
    this.dimensions = bagMeshData.dimensions;

    // Physics parameters
    this.params = {
      gravity: params.gravity ?? 9.8, // m/s²
      gravityTilt: params.gravityTilt ?? 0, // degrees away from straight down
      gravityAzimuth: params.gravityAzimuth ?? 0, // direction of the tilt (same convention as the wind)
      viscosity: params.viscosity ?? 1.7, // velocity damping, 1/s (1.7 = the original 0.996 per substep)
      windShadow: params.windShadow ?? true, // parts behind other parts (seen from the wind) get less wind
      // Material, in SI units
      density: params.density ?? 0.018, // areal density, kg/m² (HDPE film ~19 µm)
      bendStiffness: params.bendStiffness ?? 4.9e-6, // bending modulus D = E·t³/12, N·m
      stretchStiffness: params.stretchStiffness ?? 18000, // in-plane stiffness E·t, N/m
      plasticity: params.plasticity ?? 0.68, // 0..1 share of each excess fold that becomes permanent
      dragCoeff: params.dragCoeff ?? 1.0, // aerodynamic drag coefficient Cd of each facet
      pressure: params.pressure ?? 0, // overpressure inside the bag body, Pa
      friction: params.friction ?? 0.3, // floor friction 0..1
      selfCollision: params.selfCollision ?? true,
      thickness: params.thickness ?? 0.0085,
      floorY: params.floorY ?? -0.06,
      substeps: params.substeps ?? 7,
      // Steady wind: speed in m/s, direction it blows TOWARDS (azimuth in the floor plane, elevation
      // above it) and turbulence 0..1 (gusts that vary in time and across the film)
      windSpeed: params.windSpeed ?? 0,
      windAzimuth: params.windAzimuth ?? 0,
      windElevation: params.windElevation ?? 0,
      windTurbulence: params.windTurbulence ?? 0.4,
    };
    this.time = 0; // simulated seconds (drives the wind gusts)

    // Masses, forces and stiffnesses come from physical units, so they are resolution independent.
    // A few numerical settings still depend on the edge length (reference mesh: nx = 24, nv = 40).
    // edgeRatio ~ edge length / reference edge length, from the mean triangle area
    // (reference: the low-resolution bag, 9.757e-5 m² per triangle)
    let restArea = 0;
    for (let t = 0; t < this.numTris; t++) {
      restArea += this._triArea(bagMeshData.positions, this.indices[3 * t], this.indices[3 * t + 1], this.indices[3 * t + 2]);
    }
    const edgeRatio = Math.sqrt(restArea / this.numTris / 9.757e-5);
    this.meanEdge = Math.sqrt((2 * restArea) / this.numTris); // typical edge length (m)
    // Self-collision ignores pairs that are close in the rest shape (the same piece of film) and
    // pairs with a fixed vertex: where film is bunched (handle tips held together) they would
    // push each other forever and make that area flicker
    this.selfRestExcl = 0; // optional extra exclusion by rest distance (off: it also hid front/back faces)
    this.skipPinnedSelf = true;
    this.nearPinRings = 4; // self-collision is softer within this many mesh rings of a fixed vertex
    // Gap kept there (m): the grip packs film layers closer than the normal gap, so the normal one
    // would push them apart forever and make the handles flicker. A small gap still stops crossings.
    this.nearPinGap = 0.001;
    // Smaller hinges see smaller angles for the same curvature -> lower the plastic yield angle
    this.yieldAngle = 0.26 * edgeRatio;
    // Allow more candidates per hash cell when the mesh is denser
    this.cellCap = Math.round(24 / (edgeRatio * edgeRatio));
    // Gauss-Seidel converges more slowly on finer meshes: add cheap extra stretch passes
    this.baseStretchIters = params.stretchIters ?? (edgeRatio < 0.6 ? 3 : edgeRatio < 0.9 ? 2 : 1);
    this.stretchIters = this.baseStretchIters;

    const N = this.numVerts;
    this.restPos = new Float32Array(bagMeshData.positions);
    this.pos = new Float32Array(bagMeshData.positions);
    this.prevPos = new Float32Array(bagMeshData.positions);
    this.vel = new Float32Array(N * 3);
    this.invMass = new Float32Array(N);
    this.pinned = new Uint8Array(N);
    this.pinTarget = new Float32Array(N * 3);

    // Film area carried by each vertex (a third of each adjacent triangle, at rest)
    this.vertArea = new Float64Array(N);
    for (let t = 0; t < this.numTris; t++) {
      const a = this.indices[3 * t], b = this.indices[3 * t + 1], c = this.indices[3 * t + 2];
      const A = this._triArea(this.restPos, a, b, c);
      this.vertArea[a] += A / 3;
      this.vertArea[b] += A / 3;
      this.vertArea[c] += A / 3;
    }
    this.baseInvMass = new Float32Array(N);
    this.updateMasses();

    // Where internal pressure acts (per triangle, 0..1). Bag: its body below the handles
    if (bagMeshData.pressureMask) {
      this.pressureMask = bagMeshData.pressureMask;
    } else {
      const H = this.dimensions.H;
      this.pressureMask = new Float32Array(this.numTris);
      for (let t = 0; t < this.numTris; t++) {
        let y = 0;
        for (let k = 0; k < 3; k++) y += this.restPos[3 * this.indices[3 * t + k] + 1] / 3;
        this.pressureMask[t] = Math.max(0, 1 - Math.pow(y / (H * 0.72), 2));
      }
    }

    // Precompute stretch edges & rest lengths
    const edges = bagMeshData.stretchEdges;
    this.numStretch = edges.length;
    this.stretchA = new Int32Array(this.numStretch);
    this.stretchB = new Int32Array(this.numStretch);
    this.stretchRestLen = new Float32Array(this.numStretch);

    for (let i = 0; i < this.numStretch; i++) {
      const a = edges[i][0];
      const b = edges[i][1];
      this.stretchA[i] = a;
      this.stretchB[i] = b;
      const dx = this.restPos[3 * b] - this.restPos[3 * a];
      const dy = this.restPos[3 * b + 1] - this.restPos[3 * a + 1];
      const dz = this.restPos[3 * b + 2] - this.restPos[3 * a + 2];
      this.stretchRestLen[i] = Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    // Precompute dihedral bending hinges & rest angles
    const hinges = bagMeshData.bendingHinges;
    this.numBending = hinges.length;
    this.bendI0 = new Int32Array(this.numBending);
    this.bendI1 = new Int32Array(this.numBending);
    this.bendI2 = new Int32Array(this.numBending);
    this.bendI3 = new Int32Array(this.numBending);
    this.bendRestAngle = new Float32Array(this.numBending);
    this.bendInitialAngle = new Float32Array(this.numBending);
    this.bendGeom = new Float32Array(this.numBending);

    for (let i = 0; i < this.numBending; i++) {
      const [i0, i1, i2, i3] = hinges[i];
      this.bendI0[i] = i0;
      this.bendI1[i] = i1;
      this.bendI2[i] = i2;
      this.bendI3[i] = i3;
      const ang = this._computeDihedralAngle(this.restPos, i0, i1, i2, i3);
      this.bendRestAngle[i] = ang;
      this.bendInitialAngle[i] = ang;
      // Discrete-shell hinge stiffness: k = D · 3|e|² / (A1 + A2)  (Grinspun et al.)
      const ex = this.restPos[3 * i1] - this.restPos[3 * i0];
      const ey = this.restPos[3 * i1 + 1] - this.restPos[3 * i0 + 1];
      const ez = this.restPos[3 * i1 + 2] - this.restPos[3 * i0 + 2];
      const areas = this._triArea(this.restPos, i0, i1, i2) + this._triArea(this.restPos, i0, i1, i3);
      this.bendGeom[i] = areas > 1e-12 ? (3 * (ex * ex + ey * ey + ez * ez)) / areas : 0;
    }

    // Build 1-ring + 2-ring adjacency sets for self-collision exclusion
    const adj1 = Array.from({ length: N }, () => new Set());
    for (let i = 0; i < this.numStretch; i++) {
      adj1[this.stretchA[i]].add(this.stretchB[i]);
      adj1[this.stretchB[i]].add(this.stretchA[i]);
    }
    // Stored flat (CSR) so the collision pass can mark them in a typed array instead of Set lookups
    const exclLists = [];
    let exclTotal = 0;
    for (let i = 0; i < N; i++) {
      const s = new Set(adj1[i]);
      s.add(i);
      for (const n1 of adj1[i]) {
        for (const n2 of adj1[n1]) {
          s.add(n2);
        }
      }
      exclLists.push(s);
      exclTotal += s.size;
    }
    this.exclStart = new Int32Array(N + 1);
    this.exclIdx = new Int32Array(exclTotal);
    let off = 0;
    for (let i = 0; i < N; i++) {
      this.exclStart[i] = off;
      for (const j of exclLists[i]) this.exclIdx[off++] = j;
    }
    this.exclStart[N] = off;
    this.exclMark = new Int32Array(N).fill(-1);

    // 1-ring neighbours (CSR), used to find the film bunched around fixed points
    this.nbStart = new Int32Array(N + 1);
    let nbTotal = 0;
    for (let i = 0; i < N; i++) nbTotal += adj1[i].size;
    this.nbIdx = new Int32Array(nbTotal);
    let nb = 0;
    for (let i = 0; i < N; i++) {
      this.nbStart[i] = nb;
      for (const j of adj1[i]) this.nbIdx[nb++] = j;
    }
    this.nbStart[N] = nb;
    this.nearPin = new Uint8Array(N);
    this._pinVersion = 0;
    this._nearPinVersion = -1;

    // Per-frame aerodynamic impulses and pressure forces (reused to avoid allocations)
    this.aeroForces = new Float32Array(N * 3);
    this.pressForces = new Float32Array(N * 3);

    // Spatial hash buffers (zero-allocation per step)
    this.hashSize = 8192;
    while (this.hashSize < 2 * N) this.hashSize *= 2;
    this.cellStart = new Int32Array(this.hashSize + 1);
    this.cellEntries = new Int32Array(N);
    this.vertCellHash = new Int32Array(N);

    // Interactive mouse drag / wrinkle brush state
    this.dragVertex = -1;
    this.dragTarget = [0, 0, 0];
    this.dragPatch = []; // [{ idx, weight, ox, oy, oz }]
    this.dragHandleGroup = null; // 'left' | 'right' | null
    this.dragHandleStart = [0, 0, 0];
    this.dragPinStarts = []; // [{ idx, x, y, z }]
    this.wrinkleMode = false;

    // Temporary external sculpt/gust forces (used for reference pose warm-up or air gusts)
    this.extForces = new Float32Array(N * 3);

    // Optional obstacle made of solid pieces (see setCollider)
    this.collider = null;
    this.colliderTop = -Infinity;
  }

  _computeDihedralAngle(p, i0, i1, i2, i3) {
    const p0x = p[3 * i0], p0y = p[3 * i0 + 1], p0z = p[3 * i0 + 2];
    const ex = p[3 * i1] - p0x, ey = p[3 * i1 + 1] - p0y, ez = p[3 * i1 + 2] - p0z;
    const eLen = Math.sqrt(ex * ex + ey * ey + ez * ez);
    if (eLen < 1e-7) return 0;

    const a2x = p[3 * i2] - p0x, a2y = p[3 * i2 + 1] - p0y, a2z = p[3 * i2 + 2] - p0z;
    const a3x = p[3 * i3] - p0x, a3y = p[3 * i3 + 1] - p0y, a3z = p[3 * i3 + 2] - p0z;

    // n1 = e x a2, n2 = a3 x e
    let n1x = ey * a2z - ez * a2y;
    let n1y = ez * a2x - ex * a2z;
    let n1z = ex * a2y - ey * a2x;
    const n1Len = Math.sqrt(n1x * n1x + n1y * n1y + n1z * n1z);

    let n2x = a3y * ez - a3z * ey;
    let n2y = a3z * ex - a3x * ez;
    let n2z = a3x * ey - a3y * ex;
    const n2Len = Math.sqrt(n2x * n2x + n2y * n2y + n2z * n2z);

    if (n1Len < 1e-7 || n2Len < 1e-7) return 0;
    n1x /= n1Len; n1y /= n1Len; n1z /= n1Len;
    n2x /= n2Len; n2y /= n2Len; n2z /= n2Len;

    const cosT = Math.max(-1, Math.min(1, n1x * n2x + n1y * n2y + n1z * n2z));
    // Sign via (n1 x n2) . (e / eLen)
    const cx = n1y * n2z - n1z * n2y;
    const cy = n1z * n2x - n1x * n2z;
    const cz = n1x * n2y - n1y * n2x;
    const sinT = (cx * ex + cy * ey + cz * ez) / eLen;
    return Math.atan2(sinT, cosT);
  }

  _triArea(p, a, b, c) {
    const ux = p[3 * b] - p[3 * a], uy = p[3 * b + 1] - p[3 * a + 1], uz = p[3 * b + 2] - p[3 * a + 2];
    const vx = p[3 * c] - p[3 * a], vy = p[3 * c + 1] - p[3 * a + 1], vz = p[3 * c + 2] - p[3 * a + 2];
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    return 0.5 * Math.sqrt(cx * cx + cy * cy + cz * cz);
  }

  /** Vertex masses from the areal density (pinned vertices keep zero inverse mass). */
  updateMasses() {
    const rho = Math.max(1e-4, this.params.density);
    let mean = 0;
    for (let i = 0; i < this.numVerts; i++) mean += this.vertArea[i];
    mean /= this.numVerts;
    for (let i = 0; i < this.numVerts; i++) {
      const A = this.vertArea[i] > 0 ? this.vertArea[i] : mean;
      this.baseInvMass[i] = 1 / (rho * A);
      this.invMass[i] = this.pinned[i] ? 0 : this.baseInvMass[i];
    }
  }

  /** Sets a UI parameter; during warm-up, air settings are stored and applied when it ends. */
  setParam(key, value) {
    if (this.warmup && key in this.warmupSaved) this.warmupSaved[key] = value;
    else this.params[key] = value;
    if (key === 'density') this.updateMasses();
  }

  /** Back to the rest shape: no motion, no creases, nothing pinned. */
  resetToRest() {
    this.cancelReferencePose();
    this.pos.set(this.restPos);
    this.prevPos.set(this.restPos);
    this.vel.fill(0);
    this.extForces.fill(0);
    this.bendRestAngle.set(this.bendInitialAngle);
    this.clearPins();
  }

  /** Bag only: flat bag hanging from both handles. */
  resetFlat() {
    this.resetToRest();
    this.pinHandles(
      { x: -0.125, y: 0.56, z: 0.0 },
      { x: 0.125, y: 0.56, z: 0.0 }
    );
  }

  /** Radius of the "fingers" the handle loops hang from (m). */
  static HANDLE_ROD_R = 0.022;
  /**
   * A hand takes each handle with the fingers pointing towards the viewer, so the strap turns
   * about a quarter turn above the bag and the hole faces the front (as in photos of bags held
   * by the handles).
   */
  static HANDLE_TWIST = Math.PI / 2;

  /**
   * Marks the film within a few mesh rings (measured along the film) of any fixed vertex. Fixed
   * points are often gathered together (bag handles), so nearby film is bunched on purpose:
   * self-collision there would push it apart forever and make it flicker.
   */
  _updateNearPin() {
    if (this._nearPinVersion === this._pinVersion) return;
    this._nearPinVersion = this._pinVersion;
    const N = this.numVerts, near = this.nearPin;
    near.fill(0);
    let frontier = [];
    for (let i = 0; i < N; i++) if (this.pinned[i]) { near[i] = 1; frontier.push(i); }
    for (let ring = 0; ring < this.nearPinRings && frontier.length; ring++) {
      const next = [];
      for (const i of frontier) {
        for (let e = this.nbStart[i]; e < this.nbStart[i + 1]; e++) {
          const j = this.nbIdx[e];
          if (!near[j]) { near[j] = 1; next.push(j); }
        }
      }
      frontier = next;
    }
  }

  /** Fixes the given vertices where they are now. */
  pinVertices(list) {
    this._pinVersion++;
    for (const i of list) {
      if (this.pinned[i]) continue;
      this.pinned[i] = 1;
      this.invMass[i] = 0;
      for (let k = 0; k < 3; k++) {
        this.pinTarget[3 * i + k] = this.pos[3 * i + k];
        this.prevPos[3 * i + k] = this.pos[3 * i + k];
      }
      this.vel[3 * i] = this.vel[3 * i + 1] = this.vel[3 * i + 2] = 0;
    }
  }

  /** Releases the given vertices (they become ordinary film again). */
  releaseVertices(list) {
    this._pinVersion++;
    for (const i of list) {
      if (!this.pinned[i]) continue;
      this.pinned[i] = 0;
      this.invMass[i] = this.baseInvMass[i];
    }
  }

  /** Makes exactly this set of vertices fixed (new ones where they are now); releases all others. */
  setPinnedSet(want) {
    const release = [];
    for (let i = 0; i < this.numVerts; i++) if (this.pinned[i] && !want.has(i)) release.push(i);
    this.releaseVertices(release);
    this.pinVertices(want);
  }

  /** Fixes exactly the vertices of the named groups and releases every other vertex. */
  setPinnedGroups(names) {
    const want = new Set();
    for (const n of names) for (const i of this.pinGroups[n] ?? []) want.add(i);
    this.setPinnedSet(want);
  }

  /** Set of currently pinned vertices. */
  pinnedSet() {
    const out = new Set();
    for (let i = 0; i < this.numVerts; i++) if (this.pinned[i]) out.add(i);
    return out;
  }

  clearPins() {
    this._pinVersion++;
    this._pinAnim = null;
    this.pinned.fill(0);
    this.invMass.set(this.baseInvMass);
  }

  /**
   * Grip coordinates of a handle's held vertices before turning and placing: the top seal along
   * x on top of the bar (y = 0), the straps wrapped down its sides.
   */
  _gripLocal(indices) {
    const r = XPBDBagSolver.HANDLE_ROD_R, arc = this.handleArc;
    let cx = 0;
    for (const idx of indices) cx += this.restPos[3 * idx] / indices.length;
    const L = new Float64Array(3 * indices.length);
    indices.forEach((idx, n) => {
      const th = arc[idx] / r;
      L[3 * n] = (this.restPos[3 * idx] - cx) * 0.85; // the hand bunches the seal a little
      L[3 * n + 1] = r * Math.cos(th) - r;
      L[3 * n + 2] = r * Math.sin(th);
    });
    return L;
  }

  /**
   * After moving a simulation to another mesh of the bag: puts this mesh's held handle film in
   * exactly the grip `from`'s handles are in (position and turn fitted from its held vertices),
   * instead of an interpolation of the other mesh's few rows around the bar.
   */
  matchGrips(from) {
    if (!this.handleArc || !from.handleArc) return;
    const pairs = [[from.leftTipIndices, this.leftTipIndices], [from.rightTipIndices, this.rightTipIndices]];
    for (const [a, b] of pairs) {
      if (!a.length || !b.length || a.some((i) => !from.pinned[i])) continue;
      const La = from._gripLocal(a);
      const cl = [0, 0, 0], cw = [0, 0, 0];
      a.forEach((i, n) => {
        for (let k = 0; k < 3; k++) { cl[k] += La[3 * n + k] / a.length; cw[k] += from.pos[3 * i + k] / a.length; }
      });
      let num = 0, den = 0; // best turn about the vertical (2-D Procrustes)
      a.forEach((i, n) => {
        const lx = La[3 * n] - cl[0], lz = La[3 * n + 2] - cl[2];
        const wx = from.pos[3 * i] - cw[0], wz = from.pos[3 * i + 2] - cw[2];
        num += lx * wz - lz * wx;
        den += lx * wx + lz * wz;
      });
      const th = Math.atan2(num, den), c = Math.cos(th), sn = Math.sin(th);
      const Lb = this._gripLocal(b);
      b.forEach((i, n) => {
        if (!this.pinned[i]) return;
        const lx = Lb[3 * n] - cl[0], ly = Lb[3 * n + 1] - cl[1], lz = Lb[3 * n + 2] - cl[2];
        const p = [cw[0] + lx * c - lz * sn, cw[1] + ly, cw[2] + lx * sn + lz * c];
        for (let k = 0; k < 3; k++) this.pos[3 * i + k] = this.prevPos[3 * i + k] = this.pinTarget[3 * i + k] = p[k];
        this.vel[3 * i] = this.vel[3 * i + 1] = this.vel[3 * i + 2] = 0;
      });
    }
  }

  /**
   * Holds each handle like a hand does: the welded top seal lies on top of a finger-thick bar
   * (axis along the bag's width, turned by `yaw`), and the front and back straps wrap down its
   * two sides. The straps leave the bar apart, so the handle hangs as an open loop with a hole
   * between its front and back, as a real T-shirt bag handle does. `twist` turns each grip
   * further (left one way, right the other) so the holes face the viewer.
   */
  pinHandles(leftOffset, rightOffset, yaw = 0, twist = XPBDBagSolver.HANDLE_TWIST) {
    const r = XPBDBagSolver.HANDLE_ROD_R, arc = this.handleArc;
    // The hand closes over about 0.7 s: jumping straight to the grip would pull the film
    // through itself before collisions can act.
    const anim = { idx: [], from: [], to: [], step: 0, total: 40 };
    const wrapGroup = (indices, target, turn) => {
      if (indices.length === 0) return;
      const cy = Math.cos(turn), sy = Math.sin(turn);
      const L = this._gripLocal(indices);
      for (let n = 0; n < indices.length; n++) {
        const idx = indices[n];
        const lx = L[3 * n], ly = L[3 * n + 1], lz = L[3 * n + 2];
        this.pinned[idx] = 1;
        this.invMass[idx] = 0.0;
        anim.idx.push(idx);
        anim.from.push(this.pos[3 * idx], this.pos[3 * idx + 1], this.pos[3 * idx + 2]);
        anim.to.push(target.x + lx * cy - lz * sy, target.y + ly, target.z + lx * sy + lz * cy);
        for (let k = 0; k < 3; k++) {
          this.pinTarget[3 * idx + k] = this.pos[3 * idx + k];
          this.prevPos[3 * idx + k] = this.pos[3 * idx + k];
        }
        this.vel[3 * idx] = this.vel[3 * idx + 1] = this.vel[3 * idx + 2] = 0;
      }
    };
    if (arc) {
      wrapGroup(this.leftTipIndices, leftOffset, yaw + twist);
      wrapGroup(this.rightTipIndices, rightOffset, yaw - twist);
      this._pinAnim = anim;
      this._pinVersion++;
      return;
    }
    // Compute centroids of left and right handle tips in rest space
    const pinGroup = (indices, target) => {
      if (indices.length === 0) return;
      let cx = 0, cy = 0, cz = 0;
      for (const idx of indices) {
        cx += this.restPos[3 * idx];
        cy += this.restPos[3 * idx + 1];
        cz += this.restPos[3 * idx + 2];
      }
      cx /= indices.length;
      cy /= indices.length;
      cz /= indices.length;

      for (const idx of indices) {
        this.pinned[idx] = 1;
        this.invMass[idx] = 0.0;
        const dx = (this.restPos[3 * idx] - cx) * 0.45;
        const dy = (this.restPos[3 * idx + 1] - cy) * 0.45;
        const dz = (this.restPos[3 * idx + 2] - cz) * 0.45;
        this.pinTarget[3 * idx] = target.x + dx;
        this.pinTarget[3 * idx + 1] = target.y + dy;
        this.pinTarget[3 * idx + 2] = target.z + dz;
        this.pos[3 * idx] = this.pinTarget[3 * idx];
        this.pos[3 * idx + 1] = this.pinTarget[3 * idx + 1];
        this.pos[3 * idx + 2] = this.pinTarget[3 * idx + 2];
        this.prevPos[3 * idx] = this.pinTarget[3 * idx];
        this.prevPos[3 * idx + 1] = this.pinTarget[3 * idx + 1];
        this.prevPos[3 * idx + 2] = this.pinTarget[3 * idx + 2];
      }
    };

    pinGroup(this.leftTipIndices, leftOffset);
    pinGroup(this.rightTipIndices, rightOffset);
    this._pinVersion++;
  }

  /**
   * Runs a physically-driven warm-up that suspends the bag with the left handle
   * higher than the right handle and applies a temporary localized squeeze/tuck
   * on the lower-right corner so plastic creases & diagonal tension folds form
   * naturally before releasing into pure free-hanging equilibrium.
   */
  simulateReferencePose(steps = 170) {
    this.beginReferencePose(steps);
    while (this.isWarmingUp()) this.advanceReferencePose(steps);
  }

  /** Starts an incremental reference-pose warm-up (advance it with advanceReferencePose). */
  beginReferencePose(steps = 170) {
    this.pos.set(this.restPos);
    this.prevPos.set(this.restPos);
    this.vel.fill(0);
    this.extForces.fill(0);
    this.bendRestAngle.set(this.bendInitialAngle);
    this.clearPins();

    // Rotate 3/4 view angle (~26 deg) matching the reference photograph
    const cosR = Math.cos(0.45);
    const sinR = Math.sin(0.45);
    for (let i = 0; i < this.numVerts; i++) {
      const x = this.pos[3 * i];
      const z = this.pos[3 * i + 2];
      this.pos[3 * i] = x * cosR - z * sinR;
      this.pos[3 * i + 2] = x * sinR + z * cosR;
      this.pos[3 * i + 1] += 0.11; // Elevate so entire bag floats cleanly above floor shadow
      this.prevPos[3 * i] = this.pos[3 * i];
      this.prevPos[3 * i + 1] = this.pos[3 * i + 1];
      this.prevPos[3 * i + 2] = this.pos[3 * i + 2];
    }

    // Pin handles suspended in mid-air: left handle tall & forward, right handle lower & back
    this.pinHandles(
      { x: -0.105, y: 0.61, z: 0.05 },
      { x: 0.108, y: 0.495, z: -0.05 },
      0.45 // same turn as the bag
    );

    // If a warm-up was already running, keep the user's original values
    if (!this.warmup) {
      this.warmupSaved = {
        dragCoeff: this.params.dragCoeff,
        pressure: this.params.pressure,
        windSpeed: this.params.windSpeed,
        gravityTilt: this.params.gravityTilt,
      };
    }
    this.params.gravityTilt = 0; // and with gravity straight down
    // The reference pose always forms the same way: still air, no aerodynamic damping
    this.params.windSpeed = 0;
    this.params.dragCoeff = 0;
    this.params.pressure = 0;
    this.warmup = { step: 0, total: steps };
  }

  isWarmingUp() {
    return !!this.warmup;
  }

  /** Warm-up progress in [0, 1]. */
  warmupProgress() {
    return this.warmup ? this.warmup.step / this.warmup.total : 1;
  }

  /** Runs up to maxSteps warm-up steps; returns true when the warm-up has finished. */
  advanceReferencePose(maxSteps = 1) {
    if (!this.warmup) return true;
    const dt = 1 / 60;
    const steps = this.warmup.total;
    for (let n = 0; n < maxSteps && this.warmup.step < steps; n++) {
      const s = this.warmup.step++;
      this.extForces.fill(0);
      if (s < steps * 0.72) {
        const env = Math.sin((s / (steps * 0.72)) * Math.PI);
        const strength = env * 30.0;
        for (let i = 0; i < this.numVerts; i++) {
          if (this.pinned[i]) continue;
          const x = this.pos[3 * i];
          const y = this.pos[3 * i + 1];
          const z = this.pos[3 * i + 2];

          // 1. Lower-right inward tuck & upward crumple pocket
          if (x > 0.00 && y < 0.36) {
            const wx = Math.min(1, x / 0.13);
            const wy = Math.min(1, (0.36 - y) / 0.18);
            const w = wx * wy;
            this.extForces[3 * i] -= w * strength * 1.15;
            this.extForces[3 * i + 1] += w * strength * 0.85;
            this.extForces[3 * i + 2] -= w * strength * 0.75 * Math.sign(z || 1);
          }

          // 2. Crisp diagonal tension-fold buckling waves (upper-left mouth -> lower-right)
          const diag = (x + 0.06) * 0.88 + (y - 0.36);
          if (y > 0.13 && y < 0.46) {
            const wave = Math.sin(diag * 68.0) + 0.45 * Math.sin(diag * 115.0 + 0.8);
            this.extForces[3 * i + 2] += wave * strength * 0.65;
          }
        }
      }
      this.step(dt);
    }

    if (this.warmup.step >= steps) this.cancelReferencePose();
    return !this.warmup;
  }

  /** Ends the warm-up (finished or interrupted) and restores the user's air settings. */
  cancelReferencePose() {
    if (!this.warmup) return;
    this.extForces.fill(0);
    this.params.dragCoeff = this.warmupSaved.dragCoeff;
    this.params.pressure = this.warmupSaved.pressure;
    this.params.windSpeed = this.warmupSaved.windSpeed;
    this.params.gravityTilt = this.warmupSaved.gravityTilt;
    this.warmup = null;
  }

  /**
   * Applies a random crumple impulse & temporary inward squeeze, then lets go.
   */
  triggerCrumpleImpulse() {
    // Squeeze towards the centre of the free film
    let cx = 0, cy = 0, cz = 0, n = 0;
    for (let i = 0; i < this.numVerts; i++) {
      if (this.pinned[i]) continue;
      cx += this.pos[3 * i]; cy += this.pos[3 * i + 1]; cz += this.pos[3 * i + 2]; n++;
    }
    if (n === 0) return;
    cx /= n; cy /= n; cz /= n;
    for (let i = 0; i < this.numVerts; i++) {
      if (this.pinned[i]) continue;
      const dx = cx - this.pos[3 * i];
      const dy = cy - this.pos[3 * i + 1];
      const dz = cz - this.pos[3 * i + 2];
      const noise = (Math.sin(i * 12.9898) * 43758.5453) % 1;
      this.vel[3 * i] += dx * 4.5 + (noise - 0.5) * 0.8;
      this.vel[3 * i + 1] += dy * 3.5;
      this.vel[3 * i + 2] += dz * 6.0 + Math.cos(i * 7.13) * 0.6;
    }
  }

  triggerAirGust() {
    for (let i = 0; i < this.numVerts; i++) {
      if (this.pinned[i]) continue;
      const y = this.pos[3 * i + 1];
      const gust = (1.2 + 0.6 * Math.sin(y * 10.0));
      this.vel[3 * i] += gust * 0.9;
      this.vel[3 * i + 1] += 0.35;
      this.vel[3 * i + 2] += (Math.sin(i * 3.7) * 0.5 + 0.4) * 0.8;
    }
  }

  /** Advances one frame (all substeps at once). */
  step(dt) {
    this.beginStep(dt);
    for (let k = 0; k < this._st.substeps; k++) this.substep(k);
    this.endStep();
  }

  /**
   * First part of a frame: aerodynamics (once per frame) and the per-frame constants.
   * Then run substep(0 .. substeps-1) and endStep(). Split this way so a slow frame can be
   * spread over several screen refreshes and the page stays responsive.
   */
  beginStep(dt) {
    // Handles still closing into the hand's grip (see pinHandles)
    const A = this._pinAnim;
    if (A && !this.dragHandleGroup) {
      A.step++;
      const t0 = Math.min(1, A.step / A.total), t = t0 * t0 * (3 - 2 * t0);
      for (let k = 0; k < A.idx.length; k++) {
        const i = A.idx[k];
        if (!this.pinned[i]) continue;
        for (let c = 0; c < 3; c++) this.pinTarget[3 * i + c] = A.from[3 * k + c] + (A.to[3 * k + c] - A.from[3 * k + c]) * t;
      }
      if (t0 >= 1) this._pinAnim = null;
    }
    const substeps = this.params.substeps;
    const sdt = dt / substeps;
    const N = this.numVerts;

    // Aerodynamics, once per frame, as impulses (N·s) per vertex:
    //  - Drag of each facet against the air (still air or wind), normal to the facet:
    //    F = ½ ρ_air Cd A v_rel|v_rel|. Integrated implicitly over the frame
    //    (v' = v / (1 + k|v|dt), k = ½ ρ_air Cd / ρ_film) so it is stable even for very light film.
    //  - Internal overpressure p (Pa) on the bag body: F = p A along the facet normal.
    const impulses = this.aeroForces;
    impulses.fill(0);
    const press = this.pressForces; // pressure is a steady force: applied every substep, not as one kick
    press.fill(0);
    const P = this.params;
    const rhoFilm = Math.max(1e-4, P.density);
    const kDrag = (0.5 * 1.2 * Math.max(0, P.dragCoeff)) / rhoFilm; // 1/m
    const pressure = P.pressure;
    const windOn = P.windSpeed > 0.01;
    const az = (P.windAzimuth * Math.PI) / 180;
    const el = (P.windElevation * Math.PI) / 180;
    // Azimuth 0° = towards +X (right), 90° = towards -Z (away from the default camera)
    const wdx = Math.cos(el) * Math.cos(az), wdy = Math.sin(el), wdz = -Math.cos(el) * Math.sin(az);
    // Horizontal perpendicular (for gusts that swing sideways)
    const wpx = Math.sin(az), wpz = Math.cos(az);
    const turb = Math.max(0, Math.min(1, P.windTurbulence));
    const tm = this.time;
    const shadow = windOn && P.windShadow ? this._windShadow(wdx, wdy, wdz) : null;

    for (let t = 0; t < this.numTris; t++) {
      const i0 = this.indices[3 * t];
      const i1 = this.indices[3 * t + 1];
      const i2 = this.indices[3 * t + 2];

      const x0 = this.pos[3 * i0], y0 = this.pos[3 * i0 + 1], z0 = this.pos[3 * i0 + 2];
      const e1x = this.pos[3 * i1] - x0, e1y = this.pos[3 * i1 + 1] - y0, e1z = this.pos[3 * i1 + 2] - z0;
      const e2x = this.pos[3 * i2] - x0, e2y = this.pos[3 * i2 + 1] - y0, e2z = this.pos[3 * i2 + 2] - z0;

      let nx = e1y * e2z - e1z * e2y;
      let ny = e1z * e2x - e1x * e2z;
      let nz = e1x * e2y - e1y * e2x;
      const area2 = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (area2 < 1e-9) continue;
      const area = 0.5 * area2;
      nx /= area2; ny /= area2; nz /= area2;

      const vx = (this.vel[3 * i0] + this.vel[3 * i1] + this.vel[3 * i2]) / 3;
      const vy = (this.vel[3 * i0 + 1] + this.vel[3 * i1 + 1] + this.vel[3 * i2 + 1]) / 3;
      const vz = (this.vel[3 * i0 + 2] + this.vel[3 * i1 + 2] + this.vel[3 * i2 + 2]) / 3;

      const vn = vx * nx + vy * ny + vz * nz;

      const avgY = (y0 + this.pos[3 * i1 + 1] + this.pos[3 * i2 + 1]) / 3;
      const bodyMask = this.pressureMask[t]; // where internal pressure acts
      let wn = 0; // air velocity along the normal
      if (windOn) {
        const cx = (x0 * 3 + e1x + e2x) / 3, cy = avgY, cz = (z0 * 3 + e1z + e2z) / 3;
        let gust = 1, swing = 0, lift = 0;
        if (turb > 0) {
          // Smooth gusts: slow overall surges + faster ripples that travel across the film
          gust = 1 + turb * (0.45 * Math.sin(0.9 * tm + 0.3) + 0.35 * Math.sin(2.3 * tm + 7 * cx - 5 * cy) +
            0.25 * Math.sin(5.1 * tm - 9 * cz + 6 * cy));
          if (gust < 0) gust = 0;
          swing = turb * 0.35 * Math.sin(0.7 * tm + 3 * cy + 1.1);
          lift = turb * 0.25 * Math.sin(1.3 * tm + 4 * cx);
        }
        const sp = P.windSpeed * gust * (shadow ? shadow[t] : 1);
        const wx = sp * (wdx + swing * wpx);
        const wy = sp * (wdy + lift);
        const wz = sp * (wdz + swing * wpz);
        wn = wx * nx + wy * ny + wz * nz;
      }
      const vrel = vn - wn; // film speed relative to the air, along the normal
      const dvn = -vrel * (1 - 1 / (1 + kDrag * Math.abs(vrel) * dt)); // implicit quadratic drag
      // Drag impulse on the facet (its film mass times the velocity change), shared by its corners
      const F = (pressure * area * bodyMask) / 3;
      if (F !== 0) {
        press[3 * i0] += F * nx; press[3 * i0 + 1] += F * ny; press[3 * i0 + 2] += F * nz;
        press[3 * i1] += F * nx; press[3 * i1 + 1] += F * ny; press[3 * i1 + 2] += F * nz;
        press[3 * i2] += F * nx; press[3 * i2 + 1] += F * ny; press[3 * i2 + 2] += F * nz;
      }
      const J = (rhoFilm * area * dvn) / 3;
      if (J === 0) continue;
      const jx = J * nx, jy = J * ny, jz = J * nz;
      impulses[3 * i0] += jx; impulses[3 * i0 + 1] += jy; impulses[3 * i0 + 2] += jz;
      impulses[3 * i1] += jx; impulses[3 * i1 + 1] += jy; impulses[3 * i1 + 2] += jz;
      impulses[3 * i2] += jx; impulses[3 * i2 + 1] += jy; impulses[3 * i2 + 2] += jz;
    }
    for (let i = 0; i < N; i++) {
      const w = this.invMass[i];
      if (w === 0) continue;
      this.vel[3 * i] += impulses[3 * i] * w;
      this.vel[3 * i + 1] += impulses[3 * i + 1] * w;
      this.vel[3 * i + 2] += impulses[3 * i + 2] * w;
    }

    // Gravity vector: tilted away from straight down towards the azimuth (0° = +X, 90° = -Z)
    const gt = (P.gravityTilt * Math.PI) / 180, ga = (P.gravityAzimuth * Math.PI) / 180;
    const gx = P.gravity * Math.sin(gt) * Math.cos(ga);
    const gy = -P.gravity * Math.cos(gt);
    const gz = -P.gravity * Math.sin(gt) * Math.sin(ga);
    const damp = Math.exp(-Math.max(0, P.viscosity) * sdt); // viscous damping per substep
    // XPBD compliances (inverse stiffness) divided by the substep squared
    const stretchAlpha = 1 / (Math.max(1, P.stretchStiffness) * sdt * sdt);
    // The mesh cannot show wrinkles smaller than one cell: a film so soft that its own weight
    // would fold it over less than one cell (elastogravity length (D / rho g)^(1/3)) just
    // zig-zags triangle by triangle. Use at least the bending stiffness that avoids that.
    const minBend = Math.max(0, P.density) * Math.abs(P.gravity) * this.meanEdge ** 3;
    const bendAlphaScale = 1 / (Math.max(1e-10, P.bendStiffness, minBend) * sdt * sdt); // ÷ per-hinge geometry

    this._st = { dt, substeps, sdt, N, press, gx, gy, gz, damp, stretchAlpha, bendAlphaScale, P };
  }

  /** One substep: integrate, drag, constraints, collisions, velocities. */
  substep(step) {
    const { substeps, sdt, N, press, gx, gy, gz, damp, stretchAlpha, bendAlphaScale, P } = this._st;
    // 1. Integrate velocities & predict positions
    for (let i = 0; i < N; i++) {
      if (this.pinned[i]) {
        this.pos[3 * i] = this.pinTarget[3 * i];
        this.pos[3 * i + 1] = this.pinTarget[3 * i + 1];
        this.pos[3 * i + 2] = this.pinTarget[3 * i + 2];
        this.prevPos[3 * i] = this.pinTarget[3 * i];
        this.prevPos[3 * i + 1] = this.pinTarget[3 * i + 1];
        this.prevPos[3 * i + 2] = this.pinTarget[3 * i + 2];
        continue;
      }

      const ix = 3 * i, iy = ix + 1, iz = ix + 2;
      this.prevPos[ix] = this.pos[ix];
      this.prevPos[iy] = this.pos[iy];
      this.prevPos[iz] = this.pos[iz];

      // Gravity, warm-up sculpting and pressure (aerodynamic drag was applied above, per frame)
      const w = this.invMass[i];
      this.vel[ix] += (gx + this.extForces[ix] + press[ix] * w) * sdt;
      this.vel[iy] += (gy + this.extForces[iy] + press[iy] * w) * sdt;
      this.vel[iz] += (gz + this.extForces[iz] + press[iz] * w) * sdt;

      // Viscous damping (air viscosity / internal friction of the material)
      this.vel[ix] *= damp;
      this.vel[iy] *= damp;
      this.vel[iz] *= damp;

      this.pos[ix] += this.vel[ix] * sdt;
      this.pos[iy] += this.vel[iy] * sdt;
      this.pos[iz] += this.vel[iz] * sdt;
    }

    // Interactive handle-tip dragging (moves the suspended handle pin)
    if (this.dragHandleGroup) {
      const dx = this.dragTarget[0] - this.dragHandleStart[0];
      const dy = this.dragTarget[1] - this.dragHandleStart[1];
      const dz = this.dragTarget[2] - this.dragHandleStart[2];
      for (let k = 0; k < this.dragPinStarts.length; k++) {
        const item = this.dragPinStarts[k];
        this.pinTarget[3 * item.idx] = item.x + dx;
        this.pinTarget[3 * item.idx + 1] = item.y + dy;
        this.pinTarget[3 * item.idx + 2] = item.z + dz;
      }
    }

    // Interactive mouse drag / soft-radius pinch-wrinkle
    if (this.dragVertex >= 0) {
      for (let k = 0; k < this.dragPatch.length; k++) {
        const { idx, weight, ox, oy, oz } = this.dragPatch[k];
        if (this.pinned[idx]) continue;
        const pIdx = 3 * idx;
        if (this.wrinkleMode) {
          const px = this.dragTarget[0] - this.pos[pIdx];
          const py = this.dragTarget[1] - this.pos[pIdx + 1];
          const pz = this.dragTarget[2] - this.pos[pIdx + 2];
          const jitter = Math.sin(idx * 19.37) * 0.003;
          this.pos[pIdx] += px * 0.35 * weight;
          this.pos[pIdx + 1] += py * 0.35 * weight;
          this.pos[pIdx + 2] += (pz * 0.35 + jitter) * weight;
        } else {
          // Pull patch toward dragTarget + its initial offset so the bag follows the cursor cleanly
          const tx = this.dragTarget[0] + ox;
          const ty = this.dragTarget[1] + oy;
          const tz = this.dragTarget[2] + oz;
          const pull = 0.78 * weight;
          this.pos[pIdx] += (tx - this.pos[pIdx]) * pull;
          this.pos[pIdx + 1] += (ty - this.pos[pIdx + 1]) * pull;
          this.pos[pIdx + 2] += (tz - this.pos[pIdx + 2]) * pull;
        }
      }
    }

    // 2. Solve Stretch Constraints (extra passes on finer meshes keep the film from sagging)
    for (let it = 0; it < this.stretchIters; it++) {
      for (let c = 0; c < this.numStretch; c++) {
        const a = this.stretchA[c];
        const b = this.stretchB[c];
        const w1 = this.invMass[a];
        const w2 = this.invMass[b];
        const wSum = w1 + w2;
        if (wSum === 0) continue;

        const ia = 3 * a, ib = 3 * b;
        const dx = this.pos[ib] - this.pos[ia];
        const dy = this.pos[ib + 1] - this.pos[ia + 1];
        const dz = this.pos[ib + 2] - this.pos[ia + 2];
        const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (len < 1e-8) continue;

        const C = len - this.stretchRestLen[c];
        const lambda = -C / (wSum + stretchAlpha);
        const scale = lambda / len;

        if (w1 > 0) {
          this.pos[ia] -= dx * scale * w1;
          this.pos[ia + 1] -= dy * scale * w1;
          this.pos[ia + 2] -= dz * scale * w1;
        }
        if (w2 > 0) {
          this.pos[ib] += dx * scale * w2;
          this.pos[ib + 1] += dy * scale * w2;
          this.pos[ib + 2] += dz * scale * w2;
        }
      }
    }

    // 3. Solve Dihedral Bending Constraints
    this._solveBending(bendAlphaScale);

    // 4. Floor Collision
    const floorY = this.params.floorY;
    const keep = 1 - Math.max(0, Math.min(1, P.friction)); // share of sliding motion kept
    for (let i = 0; i < N; i++) {
      if (this.pinned[i]) continue;
      const iy = 3 * i + 1;
      if (this.pos[iy] < floorY) {
        this.pos[iy] = floorY;
        // Floor friction
        this.pos[3 * i] = this.prevPos[3 * i] + (this.pos[3 * i] - this.prevPos[3 * i]) * keep;
        this.pos[3 * i + 2] = this.prevPos[3 * i + 2] + (this.pos[3 * i + 2] - this.prevPos[3 * i + 2]) * keep;
      }
    }

    // 4b. Obstacle
    if (this.collider) this._solveCollider();

    // 4c. Film against film: vertices may not pass through triangles (every few substeps)
    const ptEvery = this.ptEvery ?? 3;
    // (edge midpoints only once per frame, on the last substep: they double the cost)
    if (this.params.selfCollision && (step % ptEvery === ptEvery - 1 || step === substeps - 1)) this._solvePointTriangle(step === substeps - 1);

    // 5. Self-Collision (run once per frame on last substep to prevent CPU spikes/stuttering)
    if (this.params.selfCollision && step === substeps - 1) {
      this._solveSelfCollision();
    }

    // 6. Update velocities from position change (with velocity clamp & NaN guard)
    const invSdt = 1.0 / sdt;
    const maxVel = 4.5;
    for (let i = 0; i < N; i++) {
      if (this.pinned[i]) continue;
      const ix = 3 * i, iy = ix + 1, iz = ix + 2;
      if (!Number.isFinite(this.pos[ix]) || !Number.isFinite(this.pos[iy]) || !Number.isFinite(this.pos[iz])) {
        this.pos[ix] = this.prevPos[ix];
        this.pos[iy] = this.prevPos[iy];
        this.pos[iz] = this.prevPos[iz];
        this.vel[ix] = 0; this.vel[iy] = 0; this.vel[iz] = 0;
        continue;
      }
      let vx = (this.pos[ix] - this.prevPos[ix]) * invSdt;
      let vy = (this.pos[iy] - this.prevPos[iy]) * invSdt;
      let vz = (this.pos[iz] - this.prevPos[iz]) * invSdt;
      const vLen = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (vLen > maxVel) {
        const s = maxVel / vLen;
        vx *= s; vy *= s; vz *= s;
      }
      this.vel[ix] = vx;
      this.vel[iy] = vy;
      this.vel[iz] = vz;
    }
  }

  /** Last part of a frame: simulated time and plastic crease memory. */
  endStep() {
    const dt = this._st.dt;
    this.time += dt;

    // 7. Elasto-Plastic Crease Memory Update (once per frame)
    if (this.params.plasticity > 0.001) {
      const plast = this.params.plasticity;
      const yieldAngle = this.yieldAngle; // ~15 deg (at reference resolution) elastic threshold before plastic creasing
      const maxPlastic = 2.15;
      for (let h = 0; h < this.numBending; h++) {
        const theta = this._computeDihedralAngle(
          this.pos,
          this.bendI0[h],
          this.bendI1[h],
          this.bendI2[h],
          this.bendI3[h]
        );
        let diff = theta - this.bendRestAngle[h];
        if (diff > Math.PI) diff -= 2 * Math.PI;
        if (diff < -Math.PI) diff += 2 * Math.PI;

        const absDiff = Math.abs(diff);
        if (absDiff > yieldAngle) {
          const excess = (absDiff - yieldAngle) * Math.sign(diff);
          let nextRest = this.bendRestAngle[h] + excess * plast * 0.14;
          if (nextRest > maxPlastic) nextRest = maxPlastic;
          if (nextRest < -maxPlastic) nextRest = -maxPlastic;
          this.bendRestAngle[h] = nextRest;
        }
      }
    }
  }

  /**
   * Obstacle made of solid pieces (see obstacles.js), placed at (x, z) on the floor, rotated about
   * the vertical axis by rot degrees and scaled uniformly. null / no pieces = no obstacle.
   */
  setCollider(c) {
    if (!c || !c.parts || c.parts.length === 0) {
      this.collider = null;
      this.colliderTop = -Infinity;
      return;
    }
    const rot = ((c.rot ?? 0) * Math.PI) / 180;
    const s = Math.max(0.01, c.scale ?? 1);
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    const grow = (p, r) => {
      for (let k = 0; k < 3; k++) {
        mn[k] = Math.min(mn[k], p[k] - r);
        mx[k] = Math.max(mx[k], p[k] + r);
      }
    };
    for (const q of c.parts) {
      if (q.type === 'box') { grow([q.c[0] - q.h[0], q.c[1] - q.h[1], q.c[2] - q.h[2]], 0); grow([q.c[0] + q.h[0], q.c[1] + q.h[1], q.c[2] + q.h[2]], 0); }
      else if (q.type === 'sphere') grow(q.c, q.r);
      else if (q.type === 'capsule') { grow(q.a, q.r); grow(q.b, q.r); }
      else if (q.type === 'cyl') { grow([q.c[0], q.y0, q.c[1]], q.r); grow([q.c[0], q.y1, q.c[1]], q.r); }
      else if (q.type === 'mesh') {
        const b = this._meshGrid(q, 0.006 / s);
        grow(b.min, 0);
        grow(b.max, 0);
      }
    }
    // Per-piece bounding boxes (local, grown by the margin) to skip far pieces quickly
    const m = 0.006 / s;
    const pb = new Float32Array(6 * c.parts.length);
    c.parts.forEach((q, k) => {
      let a, b;
      if (q.type === 'box') { a = q.c.map((v, i) => v - q.h[i]); b = q.c.map((v, i) => v + q.h[i]); }
      else if (q.type === 'sphere') { a = q.c.map((v) => v - q.r); b = q.c.map((v) => v + q.r); }
      else if (q.type === 'capsule') { a = q.a.map((v, i) => Math.min(v, q.b[i]) - q.r); b = q.a.map((v, i) => Math.max(v, q.b[i]) + q.r); }
      else if (q.type === 'mesh') { a = q._grid.min; b = q._grid.max; }
      else { a = [q.c[0] - q.r, q.y0, q.c[1] - q.r]; b = [q.c[0] + q.r, q.y1, q.c[1] + q.r]; }
      for (let i = 0; i < 3; i++) { pb[6 * k + i] = a[i] - m; pb[6 * k + 3 + i] = b[i] + m; }
    });
    this.collider = {
      parts: c.parts, x: c.x ?? 0, z: c.z ?? 0, scale: s, cos: Math.cos(rot), sin: Math.sin(rot),
      friction: c.friction ?? 0.8, min: mn, max: mx, pb,
    };
    // Highest point (world y): loose cloth starts above it
    this.colliderTop = this.params.floorY + mx[1] * s;
  }

  /**
   * Pushes a point (local obstacle frame, in L[0..2]) out of every piece it overlaps, along the
   * shortest way out. Returns true if it moved; the last surface normal is left in N[0..2].
   */
  _pushOutLocal(L, N, m) {
    const c = this.collider;
    const parts = c.parts, pb = c.pb;
    let lx = L[0], ly = L[1], lz = L[2];
    let hit = false;
    for (let k = 0; k < parts.length; k++) {
      const o = 6 * k;
      if (lx < pb[o] || lx > pb[o + 3] || ly < pb[o + 1] || ly > pb[o + 4] || lz < pb[o + 2] || lz > pb[o + 5]) continue;
      const q = parts[k];
      if (q.type === 'sphere') {
        const ex = lx - q.c[0], ey = ly - q.c[1], ez = lz - q.c[2];
        const R = q.r + m, d2 = ex * ex + ey * ey + ez * ez;
        if (d2 >= R * R) continue;
        const d = Math.sqrt(d2) || 1e-9;
        N[0] = ex / d; N[1] = ey / d; N[2] = ez / d;
        lx = q.c[0] + N[0] * R; ly = q.c[1] + N[1] * R; lz = q.c[2] + N[2] * R;
      } else if (q.type === 'box') {
        const ex = lx - q.c[0], ey = ly - q.c[1], ez = lz - q.c[2];
        const px = q.h[0] + m - Math.abs(ex), pz = q.h[2] + m - Math.abs(ez);
        let py = q.h[1] + m - Math.abs(ey);
        if (px <= 0 || py <= 0 || pz <= 0) continue;
        // A box standing on the floor never pushes downwards (the floor would push back: jitter)
        if (ey < 0 && q.c[1] - q.h[1] <= 1e-3) py = Infinity;
        N[0] = 0; N[1] = 0; N[2] = 0;
        if (py <= px && py <= pz) { N[1] = ey >= 0 ? 1 : -1; ly = q.c[1] + N[1] * (q.h[1] + m); }
        else if (px <= pz) { N[0] = ex >= 0 ? 1 : -1; lx = q.c[0] + N[0] * (q.h[0] + m); }
        else { N[2] = ez >= 0 ? 1 : -1; lz = q.c[2] + N[2] * (q.h[2] + m); }
      } else if (q.type === 'capsule') {
        const ax = q.a[0], ay = q.a[1], az = q.a[2];
        const bx = q.b[0] - ax, by = q.b[1] - ay, bz = q.b[2] - az;
        const bb = bx * bx + by * by + bz * bz;
        let t = bb > 0 ? ((lx - ax) * bx + (ly - ay) * by + (lz - az) * bz) / bb : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const cx = ax + bx * t, cy = ay + by * t, cz = az + bz * t;
        const ex = lx - cx, ey = ly - cy, ez = lz - cz;
        const R = q.r + m, d2 = ex * ex + ey * ey + ez * ez;
        if (d2 >= R * R) continue;
        const d = Math.sqrt(d2);
        if (d < 1e-9) { N[0] = 0; N[1] = 1; N[2] = 0; } else { N[0] = ex / d; N[1] = ey / d; N[2] = ez / d; }
        lx = cx + N[0] * R; ly = cy + N[1] * R; lz = cz + N[2] * R;
      } else if (q.type === 'cyl') {
        const ex = lx - q.c[0], ez = lz - q.c[1];
        const r = Math.sqrt(ex * ex + ez * ez);
        const R = q.r + m;
        if (r >= R || ly >= q.y1 + m || ly <= q.y0 - m) continue;
        const penTop = q.y1 + m - ly, penBot = q.y0 > 0 ? ly - (q.y0 - m) : Infinity, penSide = R - r;
        N[0] = 0; N[1] = 0; N[2] = 0;
        if (penTop <= penSide && penTop <= penBot) { N[1] = 1; ly = q.y1 + m; }
        else if (penBot <= penSide) { N[1] = -1; ly = q.y0 - m; }
        else {
          if (r < 1e-9) { N[0] = 1; } else { N[0] = ex / r; N[2] = ez / r; }
          lx = q.c[0] + N[0] * R; lz = q.c[1] + N[2] * R;
        }
      } else if (q.type === 'mesh') {
        if (!this._pushOutMesh(q, lx, ly, lz, m, N)) continue;
        lx = this._meshOut[0]; ly = this._meshOut[1]; lz = this._meshOut[2];
      } else continue;
      hit = true;
    }
    L[0] = lx; L[1] = ly; L[2] = lz;
    return hit;
  }

  /**
   * Signed distance field of a triangle-mesh obstacle, built once: a grid (4 mm, local units)
   * around the surface storing the distance to the closest triangle, negative inside. Only a
   * narrow band near the surface is computed exactly; farther cells hold +/-band. Queries are a
   * few array reads, whatever the mesh detail. Also returns the bounds.
   */
  _meshGrid(q, m) {
    const band = Math.max(0.02, 2 * m);
    if (q._grid && q._grid.band >= band) return q._grid;
    const tris = q.tris, T = tris.length / 9;
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (let o = 0; o < tris.length; o += 3) {
      for (let k = 0; k < 3; k++) {
        if (tris[o + k] < mn[k]) mn[k] = tris[o + k];
        if (tris[o + k] > mx[k]) mx[k] = tris[o + k];
      }
    }
    const hgrid = 0.004;
    const o0 = mn.map((v) => v - band - hgrid);
    const dims = [0, 1, 2].map((k) => Math.ceil((mx[k] - mn[k] + 2 * band + 2 * hgrid) / hgrid) + 1);
    const [nx, ny, nz] = dims;
    const dist = new Float32Array(nx * ny * nz).fill(band);
    const sideCos = new Float32Array(nx * ny * nz); // |cos| of the deciding triangle (tie-break)
    const sign = new Int8Array(nx * ny * nz).fill(1);
    const cp = new Float64Array(3);
    for (let t = 0; t < T; t++) {
      const o = 9 * t;
      const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
      const ux = tris[o + 3] - ax, uy = tris[o + 4] - ay, uz = tris[o + 5] - az;
      const vx = tris[o + 6] - ax, vy = tris[o + 7] - ay, vz = tris[o + 8] - az;
      let fnx = uy * vz - uz * vy, fny = uz * vx - ux * vz, fnz = ux * vy - uy * vx;
      const fl = Math.hypot(fnx, fny, fnz);
      if (fl < 1e-18) continue;
      fnx /= fl; fny /= fl; fnz /= fl;
      const lo = [0, 1, 2].map((k) => Math.max(0, Math.floor((Math.min(tris[o + k], tris[o + 3 + k], tris[o + 6 + k]) - band - o0[k]) / hgrid)));
      const hi = [0, 1, 2].map((k) => Math.min(dims[k] - 1, Math.ceil((Math.max(tris[o + k], tris[o + 3 + k], tris[o + 6 + k]) + band - o0[k]) / hgrid)));
      for (let i = lo[0]; i <= hi[0]; i++) {
        const px = o0[0] + i * hgrid;
        for (let j = lo[1]; j <= hi[1]; j++) {
          const py = o0[1] + j * hgrid;
          for (let k = lo[2]; k <= hi[2]; k++) {
            const pz = o0[2] + k * hgrid;
            this._closestOnTri(tris, o, px, py, pz, cp);
            const dx = px - cp[0], dy = py - cp[1], dz = pz - cp[2];
            const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
            const idx = (i * ny + j) * nz + k;
            if (d > dist[idx] + 1e-7) continue;
            const along = dx * fnx + dy * fny + dz * fnz;
            const c = d > 1e-9 ? Math.abs(along) / d : 1;
            if (d < dist[idx] - 1e-7 || c > sideCos[idx]) {
              dist[idx] = d;
              sideCos[idx] = c;
              sign[idx] = along >= 0 ? 1 : -1;
            }
          }
        }
      }
    }
    const sdf = new Float32Array(nx * ny * nz);
    for (let i = 0; i < sdf.length; i++) sdf[i] = dist[i] * sign[i];
    q._grid = { band, h: hgrid, o: o0, nx, ny, nz, sdf, min: mn.map((v) => v - band), max: mx.map((v) => v + band) };
    return q._grid;
  }

  /** Closest point on triangle `o` (in tris) to p (Ericson, Real-Time Collision Detection 5.1.5). */
  _closestOnTri(tris, o, px, py, pz, out) {
    const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
    const abx = tris[o + 3] - ax, aby = tris[o + 4] - ay, abz = tris[o + 5] - az;
    const acx = tris[o + 6] - ax, acy = tris[o + 7] - ay, acz = tris[o + 8] - az;
    const apx = px - ax, apy = py - ay, apz = pz - az;
    const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) { out[0] = ax; out[1] = ay; out[2] = az; return; }
    const bpx = apx - abx, bpy = apy - aby, bpz = apz - abz;
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { out[0] = ax + abx; out[1] = ay + aby; out[2] = az + abz; return; }
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); out[0] = ax + abx * v; out[1] = ay + aby * v; out[2] = az + abz * v; return; }
    const cpx = apx - acx, cpy = apy - acy, cpz = apz - acz;
    const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) { out[0] = ax + acx; out[1] = ay + acy; out[2] = az + acz; return; }
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); out[0] = ax + acx * w; out[1] = ay + acy * w; out[2] = az + acz * w; return; }
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
      out[0] = ax + abx + (acx - abx) * w; out[1] = ay + aby + (acy - aby) * w; out[2] = az + abz + (acz - abz) * w;
      return;
    }
    const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
    out[0] = ax + abx * v + acx * w; out[1] = ay + aby * v + acy * w; out[2] = az + abz * v + acz * w;
  }

  /** Trilinear sample of the obstacle's distance field (local units). */
  _sdfAt(g, x, y, z) {
    const fx = (x - g.o[0]) / g.h, fy = (y - g.o[1]) / g.h, fz = (z - g.o[2]) / g.h;
    let i = Math.floor(fx), j = Math.floor(fy), k = Math.floor(fz);
    if (i < 0 || j < 0 || k < 0 || i >= g.nx - 1 || j >= g.ny - 1 || k >= g.nz - 1) return g.band;
    const tx = fx - i, ty = fy - j, tz = fz - k;
    const s = g.sdf, ny = g.ny, nz = g.nz;
    const at = (a, b, c) => s[((i + a) * ny + (j + b)) * nz + (k + c)];
    const c00 = at(0, 0, 0) * (1 - tx) + at(1, 0, 0) * tx, c10 = at(0, 1, 0) * (1 - tx) + at(1, 1, 0) * tx;
    const c01 = at(0, 0, 1) * (1 - tx) + at(1, 0, 1) * tx, c11 = at(0, 1, 1) * (1 - tx) + at(1, 1, 1) * tx;
    return (c00 * (1 - ty) + c10 * ty) * (1 - tz) + (c01 * (1 - ty) + c11 * ty) * tz;
  }

  /**
   * Pushes a point out of a triangle-mesh obstacle using its distance field: if it is closer
   * than m (or inside, within the band), it moves along the field's gradient to distance m.
   * Result in this._meshOut, normal in N.
   */
  _pushOutMesh(q, px, py, pz, m, N) {
    const g = q._grid;
    const d = this._sdfAt(g, px, py, pz);
    if (d >= m || d <= -g.band + 1e-6) return false;
    const e = g.h * 0.5;
    let gx = this._sdfAt(g, px + e, py, pz) - this._sdfAt(g, px - e, py, pz);
    let gy = this._sdfAt(g, px, py + e, pz) - this._sdfAt(g, px, py - e, pz);
    let gz = this._sdfAt(g, px, py, pz + e) - this._sdfAt(g, px, py, pz - e);
    const gl = Math.hypot(gx, gy, gz);
    if (gl < 1e-12) return false;
    gx /= gl; gy /= gl; gz /= gl;
    N[0] = gx; N[1] = gy; N[2] = gz;
    const out = this._meshOut ?? (this._meshOut = new Float64Array(3));
    const push = m - d;
    out[0] = px + gx * push; out[1] = py + gy * push; out[2] = pz + gz * push;
    return true;
  }

  /**
   * Pushes free vertices out of the obstacle (plus a small margin for the film thickness) and
   * applies friction to the motion along its surface. Works in the obstacle's own frame
   * (unrotated, unscaled). After friction the point is projected once more, so on small curved
   * pieces (tubes) friction never leaves it slightly inside (which made the cloth jitter).
   */
  _solveCollider() {
    const c = this.collider;
    const s = c.scale, cs = c.cos, sn = c.sin;
    const m = 0.006 / s; // margin in local units
    const fr = Math.max(0, Math.min(1, c.friction));
    const fy = this.params.floorY;
    const p = this.pos;
    const L = this._colL ?? (this._colL = new Float64Array(3));
    const Nn = this._colN ?? (this._colN = new Float64Array(3));
    const toLocal = (wx, wy, wz) => {
      const dx = wx - c.x, dz = wz - c.z;
      L[0] = (dx * cs - dz * sn) / s;
      L[1] = (wy - fy) / s;
      L[2] = (dx * sn + dz * cs) / s;
    };
    const mu = 2 * fr; // friction coefficient (slider 0..1 -> 0..2)
    for (let i = 0; i < this.numVerts; i++) {
      if (this.pinned[i]) continue;
      const ix = 3 * i;
      const ox = p[ix], oy = p[ix + 1], oz = p[ix + 2];
      toLocal(ox, oy, oz);
      if (L[0] < c.min[0] - m || L[0] > c.max[0] + m || L[1] < c.min[1] - m || L[1] > c.max[1] + m ||
          L[2] < c.min[2] - m || L[2] > c.max[2] + m) continue;
      if (!this._pushOutLocal(L, Nn, m)) continue;
      // local -> world (scale, rotate by +rot)
      let wx0 = L[0] * s, wz0 = L[2] * s;
      const tx = c.x + wx0 * cs + wz0 * sn;
      const ty = fy + L[1] * s;
      const tz = c.z - wx0 * sn + wz0 * cs;
      const wnx = Nn[0] * cs + Nn[2] * sn, wny = Nn[1], wnz = -Nn[0] * sn + Nn[2] * cs;
      // Position-based friction (Macklin et al. 2014): the sliding of this substep is cancelled
      // while it is smaller than mu x penetration depth (static), otherwise reduced by that amount
      const depth = Math.hypot(tx - ox, ty - oy, tz - oz);
      const mx = tx - this.prevPos[ix], my = ty - this.prevPos[ix + 1], mz = tz - this.prevPos[ix + 2];
      const mn = mx * wnx + my * wny + mz * wnz;
      const sx = mx - mn * wnx, sy = my - mn * wny, sz = mz - mn * wnz; // tangential sliding
      const slide = Math.hypot(sx, sy, sz);
      const k = slide > 1e-12 ? Math.min(1, (mu * depth) / slide) : 0;
      let fx = tx - sx * k;
      let fyy = ty - sy * k;
      let fz = tz - sz * k;
      // Make sure friction did not put it back inside a curved piece
      toLocal(fx, fyy, fz);
      if (this._pushOutLocal(L, Nn, m)) {
        wx0 = L[0] * s; wz0 = L[2] * s;
        fx = c.x + wx0 * cs + wz0 * sn;
        fyy = fy + L[1] * s;
        fz = c.z - wx0 * sn + wz0 * cs;
      }
      p[ix] = fx;
      p[ix + 1] = fyy;
      p[ix + 2] = fz;
    }

    // Edge midpoints: a thin piece (bottle neck, bicycle tube, chair leg) could otherwise slip
    // between two vertices and pierce the film. If the midpoint is inside, move the edge out.
    for (let e = 0; e < this.numStretch; e++) {
      const a = this.stretchA[e], b = this.stretchB[e];
      const fa = !this.pinned[a], fb = !this.pinned[b];
      if (!fa && !fb) continue;
      const mx = (p[3 * a] + p[3 * b]) * 0.5, my = (p[3 * a + 1] + p[3 * b + 1]) * 0.5, mz = (p[3 * a + 2] + p[3 * b + 2]) * 0.5;
      toLocal(mx, my, mz);
      if (L[0] < c.min[0] - m || L[0] > c.max[0] + m || L[1] < c.min[1] - m || L[1] > c.max[1] + m ||
          L[2] < c.min[2] - m || L[2] > c.max[2] + m) continue;
      if (!this._pushOutLocal(L, Nn, m)) continue;
      const wx0 = L[0] * s, wz0 = L[2] * s;
      const dx = c.x + wx0 * cs + wz0 * sn - mx;
      const dy = fy + L[1] * s - my;
      const dz = c.z - wx0 * sn + wz0 * cs - mz;
      // Shift so the midpoint lands on the surface (a fixed end stays: the free end moves twice as far)
      const ka = fa ? (fb ? 1 : 2) : 0, kb = fb ? (fa ? 1 : 2) : 0;
      p[3 * a] += dx * ka; p[3 * a + 1] += dy * ka; p[3 * a + 2] += dz * ka;
      p[3 * b] += dx * kb; p[3 * b + 1] += dy * kb; p[3 * b + 2] += dz * kb;
    }
  }

  /**
   * Simulation quality: 'fast' (5 substeps), 'normal' (7) or 'high' (10 substeps and one more
   * stretch pass). More substeps = stiffer, more accurate film, but slower.
   */
  setQuality(q) {
    const substeps = { fast: 5, normal: 7, high: 10 }[q] ?? 7;
    this.params.substeps = substeps;
    this.stretchIters = this.baseStretchIters + (q === 'high' ? 1 : 0);
    // Film-film (point-triangle) check: once per frame, every 3rd substep, or every substep
    this.ptEvery = { fast: substeps, normal: 3, high: 1 }[q] ?? 3;
  }

  /**
   * Wind shadow: looking along the wind, a facet with another part of the film in front of it
   * (closer to where the wind comes from, on the same line of sight) only gets 25 % of the wind.
   * Uses a 2.5 cm grid on the plane perpendicular to the wind. Returns a factor per triangle.
   */
  _windShadow(dx, dy, dz) {
    const T = this.numTris, p = this.pos, I = this.indices;
    // Basis (u, v) perpendicular to the wind direction d
    let ux = -dz, uy = 0, uz = dx; // d x up
    let ul = Math.hypot(ux, uy, uz);
    if (ul < 1e-6) { ux = 1; uy = 0; uz = 0; ul = 1; } // wind straight up or down
    ux /= ul; uy /= ul; uz /= ul;
    const vx = dy * uz - dz * uy, vy = dz * ux - dx * uz, vz = dx * uy - dy * ux;
    const proj = this._shadowProj ?? (this._shadowProj = new Float32Array(3 * T));
    let umin = Infinity, umax = -Infinity, vmin = Infinity, vmax = -Infinity;
    for (let t = 0; t < T; t++) {
      const a = 3 * I[3 * t], b = 3 * I[3 * t + 1], c = 3 * I[3 * t + 2];
      const cx = (p[a] + p[b] + p[c]) / 3, cy = (p[a + 1] + p[b + 1] + p[c + 1]) / 3, cz = (p[a + 2] + p[b + 2] + p[c + 2]) / 3;
      const pu = cx * ux + cy * uy + cz * uz, pv = cx * vx + cy * vy + cz * vz;
      proj[3 * t] = pu; proj[3 * t + 1] = pv; proj[3 * t + 2] = cx * dx + cy * dy + cz * dz;
      if (pu < umin) umin = pu; if (pu > umax) umax = pu;
      if (pv < vmin) vmin = pv; if (pv > vmax) vmax = pv;
    }
    const cell = 0.025;
    const cols = Math.min(160, Math.floor((umax - umin) / cell) + 1);
    const rows = Math.min(160, Math.floor((vmax - vmin) / cell) + 1);
    const size = cols * rows;
    if (!this._shadowGrid || this._shadowGrid.length < size) this._shadowGrid = new Float32Array(size);
    const grid = this._shadowGrid;
    grid.fill(Infinity, 0, size);
    const cellOf = (t) => {
      const ci = Math.min(cols - 1, Math.floor((proj[3 * t] - umin) / cell));
      const cj = Math.min(rows - 1, Math.floor((proj[3 * t + 1] - vmin) / cell));
      return cj * cols + ci;
    };
    for (let t = 0; t < T; t++) {
      const k = cellOf(t);
      if (proj[3 * t + 2] < grid[k]) grid[k] = proj[3 * t + 2];
    }
    const out = this._shadowOut ?? (this._shadowOut = new Float32Array(T));
    for (let t = 0; t < T; t++) out[t] = proj[3 * t + 2] > grid[cellOf(t)] + 0.015 ? 0.25 : 1;
    return out;
  }

  _solveBending(alphaScale) {
    const p = this.pos;
    for (let h = 0; h < this.numBending; h++) {
      const geom = this.bendGeom[h];
      if (geom === 0) continue;
      const alpha = alphaScale / geom;
      const i0 = this.bendI0[h];
      const i1 = this.bendI1[h];
      const i2 = this.bendI2[h];
      const i3 = this.bendI3[h];

      const w0 = this.invMass[i0];
      const w1 = this.invMass[i1];
      const w2 = this.invMass[i2];
      const w3 = this.invMass[i3];
      if (w0 + w1 + w2 + w3 === 0) continue;

      const p0x = p[3 * i0], p0y = p[3 * i0 + 1], p0z = p[3 * i0 + 2];
      const ex = p[3 * i1] - p0x, ey = p[3 * i1 + 1] - p0y, ez = p[3 * i1 + 2] - p0z;
      const eLen = Math.sqrt(ex * ex + ey * ey + ez * ez);
      if (eLen < 1e-6) continue;

      const a2x = p[3 * i2] - p0x, a2y = p[3 * i2 + 1] - p0y, a2z = p[3 * i2 + 2] - p0z;
      const a3x = p[3 * i3] - p0x, a3y = p[3 * i3 + 1] - p0y, a3z = p[3 * i3 + 2] - p0z;

      // n1 = e x a2, n2 = a3 x e
      let n1x = ey * a2z - ez * a2y;
      let n1y = ez * a2x - ex * a2z;
      let n1z = ex * a2y - ey * a2x;
      const n1Len = Math.sqrt(n1x * n1x + n1y * n1y + n1z * n1z);

      let n2x = a3y * ez - a3z * ey;
      let n2y = a3z * ex - a3x * ez;
      let n2z = a3x * ey - a3y * ex;
      const n2Len = Math.sqrt(n2x * n2x + n2y * n2y + n2z * n2z);

      if (n1Len < 1e-6 || n2Len < 1e-6) continue;
      n1x /= n1Len; n1y /= n1Len; n1z /= n1Len;
      n2x /= n2Len; n2y /= n2Len; n2z /= n2Len;

      const cosT = Math.max(-0.9995, Math.min(0.9995, n1x * n2x + n1y * n2y + n1z * n2z));
      const cx = n1y * n2z - n1z * n2y;
      const cy = n1z * n2x - n1x * n2z;
      const cz = n1x * n2y - n1y * n2x;
      const sinT = (cx * ex + cy * ey + cz * ez) / eLen;
      const theta = Math.atan2(sinT, cosT);

      let C = theta - this.bendRestAngle[h];
      if (C > Math.PI) C -= 2 * Math.PI;
      if (C < -Math.PI) C += 2 * Math.PI;
      if (Math.abs(C) < 1e-4) continue;
      if (C > 0.8) C = 0.8; // limit a single correction for stability
      else if (C < -0.8) C = -0.8;

      // Exact dihedral angle gradients (Bridson et al.)
      // Moving i2 in +n1 or i3 in +n2 decreases theta, so gradients are -n1/h2 and -n2/h3
      const invH2 = eLen / n1Len;
      const invH3 = eLen / n2Len;

      const q2x = -n1x * invH2, q2y = -n1y * invH2, q2z = -n1z * invH2;
      const q3x = -n2x * invH3, q3y = -n2y * invH3, q3z = -n2z * invH3;

      const invE2 = 1.0 / (eLen * eLen);
      const u2 = (a2x * ex + a2y * ey + a2z * ez) * invE2;
      const u3 = (a3x * ex + a3y * ey + a3z * ez) * invE2;

      const q1x = -(u2 * q2x + u3 * q3x);
      const q1y = -(u2 * q2y + u3 * q3y);
      const q1z = -(u2 * q2z + u3 * q3z);

      const q0x = -(q1x + q2x + q3x);
      const q0y = -(q1y + q2y + q3y);
      const q0z = -(q1z + q2z + q3z);

      const denom =
        w0 * (q0x * q0x + q0y * q0y + q0z * q0z) +
        w1 * (q1x * q1x + q1y * q1y + q1z * q1z) +
        w2 * (q2x * q2x + q2y * q2y + q2z * q2z) +
        w3 * (q3x * q3x + q3y * q3y + q3z * q3z) +
        alpha;

      if (denom < 1e-10) continue;
      const dLambda = -C / denom;

      if (w0 > 0) { p[3 * i0] += w0 * dLambda * q0x; p[3 * i0 + 1] += w0 * dLambda * q0y; p[3 * i0 + 2] += w0 * dLambda * q0z; }
      if (w1 > 0) { p[3 * i1] += w1 * dLambda * q1x; p[3 * i1 + 1] += w1 * dLambda * q1y; p[3 * i1 + 2] += w1 * dLambda * q1z; }
      if (w2 > 0) { p[3 * i2] += w2 * dLambda * q2x; p[3 * i2 + 1] += w2 * dLambda * q2y; p[3 * i2 + 2] += w2 * dLambda * q2z; }
      if (w3 > 0) { p[3 * i3] += w3 * dLambda * q3x; p[3 * i3 + 1] += w3 * dLambda * q3y; p[3 * i3 + 2] += w3 * dLambda * q3z; }
    }
  }

  /**
   * Point-triangle self-collision. Every vertex is checked against the nearby triangles
   * (spatial hash of their bounding boxes). It keeps the side of each triangle it was on at the
   * start of the substep, at least `h` away; if it got closer or crossed, vertex and triangle are
   * pushed apart (weighted by mass and barycentric coordinates). Prevents the film from passing
   * through itself between vertices, which the vertex-vertex check alone cannot catch.
   */
  _solvePointTriangle(withEdges = true) {
    const h = 0.005; // minimum film-film distance (m)
    const skipPinned = this.skipPinnedSelf ?? true;
    const restExcl2 = (this.selfRestExcl ?? 0) ** 2;
    this._updateNearPin();
    const near = this.nearPin;
    const nearGap = this.nearPinGap ?? -1;
    const p = this.pos, q = this.prevPos, I = this.indices, T = this.numTris, N = this.numVerts;
    const cell = Math.max(0.012, (this.ptCell ?? 2) * this.meanEdge);
    const inv = 1 / cell;
    const HS = this.hashSize;
    if (!this._ptCount) {
      this._ptCount = new Int32Array(HS + 1);
      this._ptEntries = new Int32Array(8 * T);
      this._ptTriBox = new Float32Array(6 * T);
      this._ptMark = new Int32Array(N).fill(-1);
    }
    const count = this._ptCount, box = this._ptTriBox, mark = this._ptMark;
    let entries = this._ptEntries;
    const hashCell = (x, y, z) => {
      const k = (x * 92837111) ^ (y * 689287499) ^ (z * 283923481);
      return ((k % HS) + HS) % HS;
    };
    // 1. Triangle boxes (now and at the start of the substep, grown by h) -> hash cells
    count.fill(0);
    let total = 0;
    for (let t = 0; t < T; t++) {
      const a = 3 * I[3 * t], b = 3 * I[3 * t + 1], c = 3 * I[3 * t + 2];
      for (let k = 0; k < 3; k++) {
        box[6 * t + k] = Math.min(p[a + k], p[b + k], p[c + k], q[a + k], q[b + k], q[c + k]) - h;
        box[6 * t + 3 + k] = Math.max(p[a + k], p[b + k], p[c + k], q[a + k], q[b + k], q[c + k]) + h;
      }
      const x0 = Math.floor(box[6 * t] * inv), x1 = Math.floor(box[6 * t + 3] * inv);
      const y0 = Math.floor(box[6 * t + 1] * inv), y1 = Math.floor(box[6 * t + 4] * inv);
      const z0 = Math.floor(box[6 * t + 2] * inv), z1 = Math.floor(box[6 * t + 5] * inv);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
        count[hashCell(x, y, z)]++;
        total++;
      }
    }
    if (entries.length < total) entries = this._ptEntries = new Int32Array(Math.ceil(total * 1.5));
    let sum = 0;
    for (let k = 0; k < HS; k++) { sum += count[k]; count[k] = sum; }
    count[HS] = sum;
    for (let t = 0; t < T; t++) {
      const x0 = Math.floor(box[6 * t] * inv), x1 = Math.floor(box[6 * t + 3] * inv);
      const y0 = Math.floor(box[6 * t + 1] * inv), y1 = Math.floor(box[6 * t + 4] * inv);
      const z0 = Math.floor(box[6 * t + 2] * inv), z1 = Math.floor(box[6 * t + 5] * inv);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
        entries[--count[hashCell(x, y, z)]] = t;
      }
    }
    // 2. Query points against the triangles in their cell: every vertex and, unless turned off,
    //    every edge midpoint. Edge midpoints catch two edges passing through each other with all
    //    their vertices outside the other piece (crumpled coarse film does this a lot).
    if (!this._triEdges) {
      const seen = new Set(), list = [];
      for (let t = 0; t < T; t++) {
        for (let k = 0; k < 3; k++) {
          const u = I[3 * t + k], v = I[3 * t + (k + 1) % 3];
          const key = u < v ? u * N + v : v * N + u;
          if (!seen.has(key)) { seen.add(key); list.push(u, v); }
        }
      }
      this._triEdges = Int32Array.from(list);
    }
    const E = this.edgeMidpoints === false || !withEdges ? 0 : this._triEdges.length / 2;
    const TE = this._triEdges;
    for (let n = 0; n < N + E; n++) {
      // Query point = vertex i, or midpoint of edge (i, j) with weight 1/2 on each end
      let i, j = -1;
      if (n < N) i = n;
      else { i = TE[2 * (n - N)]; j = TE[2 * (n - N) + 1]; }
      const ix = 3 * i, jx = 3 * j;
      const wi = this.invMass[i], wj = j >= 0 ? this.invMass[j] : 0;
      const half = j >= 0 ? 0.5 : 1;
      let px, py, pz, qx, qy, qz;
      if (j < 0) {
        px = p[ix]; py = p[ix + 1]; pz = p[ix + 2];
        qx = q[ix]; qy = q[ix + 1]; qz = q[ix + 2];
      } else {
        px = 0.5 * (p[ix] + p[jx]); py = 0.5 * (p[ix + 1] + p[jx + 1]); pz = 0.5 * (p[ix + 2] + p[jx + 2]);
        qx = 0.5 * (q[ix] + q[jx]); qy = 0.5 * (q[ix + 1] + q[jx + 1]); qz = 0.5 * (q[ix + 2] + q[jx + 2]);
      }
      const hc = hashCell(Math.floor(px * inv), Math.floor(py * inv), Math.floor(pz * inv));
      const e0 = count[hc], e1 = count[hc + 1];
      if (e0 === e1) continue;
      if (j >= 0 && (wi === 0 || wj === 0) && skipPinned) continue;
      const nearQ = near[i] || (j >= 0 && near[j]);
      // Neighbours (2-ring) never collide with the point: they are the same piece of film
      for (let e = this.exclStart[i]; e < this.exclStart[i + 1]; e++) mark[this.exclIdx[e]] = n;
      if (j >= 0) for (let e = this.exclStart[j]; e < this.exclStart[j + 1]; e++) mark[this.exclIdx[e]] = n;
      for (let e = e0; e < e1; e++) {
        const t = entries[e];
        const o = 6 * t;
        if (px < box[o] || px > box[o + 3] || py < box[o + 1] || py > box[o + 4] || pz < box[o + 2] || pz > box[o + 5]) continue;
        const ia = I[3 * t], ib = I[3 * t + 1], ic = I[3 * t + 2];
        if (mark[ia] === n || mark[ib] === n || mark[ic] === n) continue;
        const wa = this.invMass[ia], wb = this.invMass[ib], wc = this.invMass[ic];
        if (wi + wj + wa + wb + wc === 0) continue;
        if (skipPinned && (wi === 0 || wa === 0 || wb === 0 || wc === 0)) continue;
        // Near the grip: keep only a small gap (none at all if nearPinGap is null)
        const hh = nearQ || near[ia] || near[ib] || near[ic] ? nearGap : h;
        if (hh < 0) continue;
        if (restExcl2 > 0) {
          const R = this.restPos;
          let close = false;
          for (const vv of [ia, ib, ic]) {
            const rx2 = R[3 * vv] - R[ix], ry2 = R[3 * vv + 1] - R[ix + 1], rz2 = R[3 * vv + 2] - R[ix + 2];
            if (rx2 * rx2 + ry2 * ry2 + rz2 * rz2 < restExcl2) close = true;
          }
          if (close) continue;
        }
        const a = 3 * ia, b = 3 * ib, c = 3 * ic;
        // Triangle normal now
        const e1x = p[b] - p[a], e1y = p[b + 1] - p[a + 1], e1z = p[b + 2] - p[a + 2];
        const e2x = p[c] - p[a], e2y = p[c + 1] - p[a + 1], e2z = p[c + 2] - p[a + 2];
        let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
        const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (nl < 1e-12) continue;
        nx /= nl; ny /= nl; nz /= nl;
        const rx = px - p[a], ry = py - p[a + 1], rz = pz - p[a + 2];
        const d = rx * nx + ry * ny + rz * nz;
        if (d > hh || d < -2 * hh) continue; // too far from the plane to matter
        // Barycentric coordinates of the projection (must fall inside the triangle)
        const d00 = e1x * e1x + e1y * e1y + e1z * e1z, d01 = e1x * e2x + e1y * e2y + e1z * e2z;
        const d11 = e2x * e2x + e2y * e2y + e2z * e2z;
        const d20 = rx * e1x + ry * e1y + rz * e1z, d21 = rx * e2x + ry * e2y + rz * e2z;
        const den = d00 * d11 - d01 * d01;
        if (den < 1e-16) continue;
        const v = (d11 * d20 - d01 * d21) / den, w = (d00 * d21 - d01 * d20) / den, u = 1 - v - w;
        if (u < 0 || v < 0 || w < 0) continue;
        // Which side was the point on at the start of the substep?
        const f1x = q[b] - q[a], f1y = q[b + 1] - q[a + 1], f1z = q[b + 2] - q[a + 2];
        const f2x = q[c] - q[a], f2y = q[c + 1] - q[a + 1], f2z = q[c + 2] - q[a + 2];
        const mx = f1y * f2z - f1z * f2y, my = f1z * f2x - f1x * f2z, mz = f1x * f2y - f1y * f2x;
        const side0 = (qx - q[a]) * mx + (qy - q[a + 1]) * my + (qz - q[a + 2]) * mz;
        const sgn = side0 >= 0 ? 1 : -1;
        const C = d * sgn - hh; // < 0: too close, or crossed during this substep
        if (C >= 0 || C < -2 * hh) continue; // fine, or deep behind (an old crossing: leave it)
        const W = (wi + wj) * half * half + wa * u * u + wb * v * v + wc * w * w;
        // Never move anything more than h in one correction (large jumps add energy)
        let lam = C / W;
        const maxW = Math.max(wi * half, wj * half, wa * u, wb * v, wc * w);
        if (-lam * maxW > hh) lam = -hh / maxW;
        const sx = sgn * nx * lam, sy = sgn * ny * lam, sz = sgn * nz * lam;
        const ki = wi * half;
        p[ix] -= ki * sx; p[ix + 1] -= ki * sy; p[ix + 2] -= ki * sz;
        if (j >= 0) {
          const kj = wj * half;
          p[jx] -= kj * sx; p[jx + 1] -= kj * sy; p[jx + 2] -= kj * sz;
        }
        p[a] += wa * u * sx; p[a + 1] += wa * u * sy; p[a + 2] += wa * u * sz;
        p[b] += wb * v * sx; p[b + 1] += wb * v * sy; p[b + 2] += wb * v * sz;
        p[c] += wc * w * sx; p[c + 1] += wc * w * sy; p[c + 2] += wc * w * sz;
      }
    }
  }

  _solveSelfCollision() {
    const N = this.numVerts;
    const skipPinned = this.skipPinnedSelf ?? true;
    const restExcl2 = (this.selfRestExcl ?? 0) ** 2;
    const R = this.restPos;
    this._updateNearPin();
    const near = this.nearPin;
    const thickness = this.params.thickness;
    const thicknessSq = thickness * thickness;
    const invCell = 1.0 / (thickness * 1.6);
    const HSIZE = this.hashSize;

    this.cellStart.fill(0);

    const hashCoord = (xi, yi, zi) => {
      const h = (xi * 92837111) ^ (yi * 689287499) ^ (zi * 283923481);
      return ((h % HSIZE) + HSIZE) % HSIZE;
    };

    for (let i = 0; i < N; i++) {
      const xi = Math.floor(this.pos[3 * i] * invCell);
      const yi = Math.floor(this.pos[3 * i + 1] * invCell);
      const zi = Math.floor(this.pos[3 * i + 2] * invCell);
      const h = hashCoord(xi, yi, zi);
      this.vertCellHash[i] = h;
      this.cellStart[h]++;
    }

    // Prefix sum
    let sum = 0;
    for (let i = 0; i < HSIZE; i++) {
      sum += this.cellStart[i];
      this.cellStart[i] = sum;
    }
    this.cellStart[HSIZE] = sum;

    // Fill entries
    for (let i = 0; i < N; i++) {
      const h = this.vertCellHash[i];
      this.cellStart[h]--;
      this.cellEntries[this.cellStart[h]] = i;
    }

    // Query neighbors
    for (let i = 0; i < N; i++) {
      const px = this.pos[3 * i];
      const py = this.pos[3 * i + 1];
      const pz = this.pos[3 * i + 2];
      const xi = Math.floor(px * invCell);
      const yi = Math.floor(py * invCell);
      const zi = Math.floor(pz * invCell);
      const exclMark = this.exclMark;
      for (let e = this.exclStart[i]; e < this.exclStart[i + 1]; e++) exclMark[this.exclIdx[e]] = i;
      const wi = this.invMass[i];

      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const h = hashCoord(xi + dx, yi + dy, zi + dz);
            const start = this.cellStart[h];
            const end = Math.min(this.cellStart[h + 1], start + this.cellCap);
            for (let k = start; k < end; k++) {
              const j = this.cellEntries[k];
              if (j <= i || exclMark[j] === i) continue;
              const wj = this.invMass[j];
              const wSum = wi + wj;
              if (wSum === 0) continue;
              if (skipPinned && (wi === 0 || wj === 0 || near[i] || near[j])) continue;
              if (restExcl2 > 0) {
                const qx = R[3 * j] - R[3 * i], qy = R[3 * j + 1] - R[3 * i + 1], qz = R[3 * j + 2] - R[3 * i + 2];
                if (qx * qx + qy * qy + qz * qz < restExcl2) continue;
              }

              const rx = this.pos[3 * j] - px;
              const ry = this.pos[3 * j + 1] - py;
              const rz = this.pos[3 * j + 2] - pz;
              const dSq = rx * rx + ry * ry + rz * rz;
              if (dSq < thicknessSq && dSq > 1e-12) {
                const d = Math.sqrt(dSq);
                const push = (thickness - d) / (d * wSum) * 0.55;
                if (wi > 0) {
                  this.pos[3 * i] -= rx * push * wi;
                  this.pos[3 * i + 1] -= ry * push * wi;
                  this.pos[3 * i + 2] -= rz * push * wi;
                }
                if (wj > 0) {
                  this.pos[3 * j] += rx * push * wj;
                  this.pos[3 * j + 1] += ry * push * wj;
                  this.pos[3 * j + 2] += rz * push * wj;
                }
              }
            }
          }
        }
      }
    }
  }
}
