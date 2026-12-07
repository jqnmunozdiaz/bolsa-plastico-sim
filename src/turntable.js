import * as THREE from 'three';

/**
 * Axes gizmo and turntable for filming the bag.
 *
 * The axes follow the convention of CAD programs and of the printable STL: X to the right,
 * Y into the screen, Z up (three.js itself has Y up, so user Y = -three Z, user Z = three Y).
 * They are drawn through the centre of the bag and stay fixed in the world, like Fusion's.
 *
 * Turning is only visual: everything in `turnGroup` (the bag, its fixed points and the obstacle)
 * is rotated about the chosen axis through the bag's centre, while the physics keeps running in
 * its own frame (the bag keeps hanging and moving in the wind as it turns). Exports are not
 * affected. Every motion eases in and out, so the turn starts, changes speed and stops softly.
 */
const AXES = {
  x: { dir: new THREE.Vector3(1, 0, 0), color: '#dc2626', label: 'X' },
  y: { dir: new THREE.Vector3(0, 0, -1), color: '#16a34a', label: 'Y' },
  z: { dir: new THREE.Vector3(0, 1, 0), color: '#2563eb', label: 'Z' },
};
const HALF = 0.3; // axis half-length (m)

function labelSprite(text, color) {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 64;
  const g = c.getContext('2d');
  g.font = '600 40px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = color;
  g.fillText(text, 64, 34);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  s.scale.set(0.06, 0.03, 1);
  s.renderOrder = 1001;
  return s;
}

function buildGizmo() {
  const root = new THREE.Group();
  root.name = 'ejes';
  const parts = {};
  const shaftGeo = new THREE.CylinderGeometry(0.0022, 0.0022, 2 * HALF, 10);
  const tipGeo = new THREE.ConeGeometry(0.009, 0.03, 16);
  const pickGeo = new THREE.CylinderGeometry(0.014, 0.014, 2 * HALF + 0.06, 8);
  for (const [key, a] of Object.entries(AXES)) {
    const g = new THREE.Group();
    const mat = new THREE.MeshBasicMaterial({ color: a.color, depthTest: false, transparent: true });
    const shaft = new THREE.Mesh(shaftGeo, mat);
    const tipP = new THREE.Mesh(tipGeo, mat);
    tipP.position.y = HALF + 0.015;
    const tipN = new THREE.Mesh(tipGeo, mat);
    tipN.position.y = -HALF - 0.015;
    tipN.rotation.z = Math.PI;
    const pick = new THREE.Mesh(pickGeo, new THREE.MeshBasicMaterial({ visible: false }));
    pick.userData.axis = key;
    for (const m of [shaft, tipP, tipN]) m.renderOrder = 1000;
    g.add(shaft, tipP, tipN, pick);
    // Cylinders point along +Y: turn them onto the axis
    g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), a.dir);
    const lp = labelSprite(`+${a.label}`, a.color);
    lp.position.copy(a.dir).multiplyScalar(HALF + 0.06);
    const ln = labelSprite(`−${a.label}`, a.color);
    ln.position.copy(a.dir).multiplyScalar(-HALF - 0.06);
    root.add(g, lp, ln);
    parts[key] = { group: g, mat, pick, labels: [lp, ln] };
  }
  // Horizontal grid (user XY plane), like the reference drawing
  const grid = new THREE.GridHelper(2 * HALF, 20, '#9ca3af', '#d1d5db');
  grid.material.transparent = true;
  grid.material.opacity = 0.45;
  grid.material.depthWrite = false;
  root.add(grid);
  return { root, parts, grid };
}

const smooth = (k) => k * k * k * (k * (6 * k - 15) + 10); // smootherstep: zero speed and acceleration at both ends

export function setupTurntable({ scene, camera, renderer, turnGroup, getBagCenter, isBusy }) {
  const $ = (id) => document.getElementById(id);
  const { root, parts } = buildGizmo();
  root.visible = false;
  scene.add(root);

  const pivot = new THREE.Vector3();
  let axis = 'z';
  let mode = 'once'; // once | loop | sway
  let period = 12; // seconds per turn (or per back-and-forth)
  let swayAmp = THREE.MathUtils.degToRad(30);
  let reverse = false;
  let run = null; // running motion state
  let homing = null; // smooth return to the start position
  let lastAngle = 0; // angle already applied by the current motion

  const q = new THREE.Quaternion();
  const tmp = new THREE.Vector3();
  /** Turns turnGroup by `angle` about the world axis through the pivot. */
  function rotateBy(dir, angle) {
    if (!angle) return;
    q.setFromAxisAngle(dir, angle);
    turnGroup.quaternion.premultiply(q);
    tmp.copy(turnGroup.position).sub(pivot).applyQuaternion(q).add(pivot);
    turnGroup.position.copy(tmp);
    turnGroup.updateMatrixWorld(true);
  }

  function highlight() {
    for (const [key, p] of Object.entries(parts)) {
      const on = key === axis;
      p.mat.opacity = on ? 1 : 0.4;
      p.group.scale.set(on ? 1.8 : 1, 1, on ? 1.8 : 1);
      for (const l of p.labels) l.material.opacity = on ? 1 : 0.5;
    }
    for (const b of document.querySelectorAll('#axisSeg button')) b.classList.toggle('active', b.dataset.axis === axis);
  }

  function setAxis(key) {
    if (!AXES[key] || key === axis) return;
    // Change axis mid-turn: finish the current motion softly, then start again on the new axis
    const wasRunning = !!run;
    if (wasRunning) stop(true);
    axis = key;
    highlight();
    if (wasRunning) run.restartOnStop = true;
  }

  function start() {
    homing = null;
    getBagCenter(pivot);
    root.position.copy(pivot);
    const dir = AXES[axis].dir.clone().multiplyScalar(reverse ? -1 : 1);
    run = { dir, mode, t: 0, w: 0, env: 0, stopping: false, restartOnStop: false };
    lastAngle = 0;
    refreshButton();
  }

  /**
   * Plays exactly one cycle of the chosen motion, for a video: a turn that starts and ends at
   * rest (Una vuelta), one turn at constant speed whose end matches its start, so the clip
   * loops seamlessly (Continuo), or one full back-and-forth at full amplitude (Vaivén).
   * `onStart` runs right away and `onEnd` after a short still moment at each end.
   */
  const PAD = 0.4; // still seconds before and after the motion
  function playOne({ onStart, onEnd } = {}) {
    if (run) {
      run = null;
      lastAngle = 0;
    }
    start();
    run.mode = mode === 'once' ? 'once' : mode === 'loop' ? 'loopExact' : 'swayExact';
    run.t = -PAD;
    run.onEnd = onEnd;
    onStart?.();
    refreshButton();
  }

  function stop(keepButton = false) {
    if (!run) return;
    if (run.onEnd) {
      // Stopping a recorded cycle early: ease back out like a normal stop, then end the clip
      run.mode = run.mode === 'swayExact' ? 'sway' : 'loop';
      if (run.mode === 'sway') {
        run.env = 1;
        run.t = Math.max(run.t, 0);
      } else run.w = run.onceSpeed ?? (2 * Math.PI) / Math.max(0.5, period);
      run.stopping = true;
      if (!keepButton) refreshButton();
      return;
    }
    if (run.mode === 'once') {
      // A single turn finishes on its own; stopping early eases out from the current speed
      run.mode = 'loop';
      run.w = run.onceSpeed ?? 0;
    }
    run.stopping = true;
    if (!keepButton) refreshButton();
  }

  function refreshButton() {
    const b = $('btnSpin');
    const active = run && !run.stopping;
    b.textContent = active ? '■ Detener giro' : '▶ Girar';
    b.classList.toggle('toggled', !!active);
  }

  function update(dt) {
    if (!dt) return;
    if (homing) {
      homing.t = Math.min(1, homing.t + dt / homing.dur);
      const e = smooth(homing.t);
      turnGroup.quaternion.slerpQuaternions(homing.q0, homing.q1, e);
      turnGroup.position.lerpVectors(homing.p0, homing.p1, e);
      turnGroup.updateMatrixWorld(true);
      if (homing.t >= 1) homing = null;
    }
    if (!run) {
      // Axes follow the bag (gently) while nothing is turning
      if (root.visible) {
        getBagCenter(tmp);
        root.position.lerp(tmp, 1 - Math.exp(-dt / 0.4));
      }
      return;
    }
    const T = Math.max(0.5, period);
    if (run.tail !== undefined) {
      // Exact cycle finished: hold still a moment, then hand over (e.g. stop the recording)
      run.tail -= dt;
      if (run.tail <= 0) {
        const cb = run.onEnd;
        run = null;
        refreshButton();
        cb?.();
      }
      return;
    }
    run.t += dt;
    let angle = lastAngle;
    if (run.t < 0) {
      angle = 0; // lead-in
    } else if (run.mode === 'loopExact' || run.mode === 'swayExact') {
      const k = Math.min(1, run.t / T);
      angle = run.mode === 'loopExact' ? 2 * Math.PI * k : swayAmp * Math.sin(2 * Math.PI * k);
      if (k >= 1) {
        angle = run.mode === 'loopExact' ? 2 * Math.PI : 0;
        run.done = true;
      }
    } else if (run.mode === 'once') {
      const k = Math.min(1, run.t / T);
      angle = 2 * Math.PI * smooth(k);
      run.onceSpeed = (angle - lastAngle) / dt;
      if (k >= 1) run.done = true;
    } else if (run.mode === 'loop') {
      // Angular speed glides towards its target (start, speed changes and stop all ease)
      const target = run.stopping ? 0 : (2 * Math.PI) / T;
      run.w += (target - run.w) * (1 - Math.exp(-dt / 0.7));
      angle = lastAngle + run.w * dt;
      if (run.stopping && Math.abs(run.w) < 0.004) run.done = true;
    } else {
      // Back and forth: a sine whose amplitude fades in, and fades out when stopping
      const target = run.stopping ? 0 : 1;
      run.env += (target - run.env) * (1 - Math.exp(-dt / 0.8));
      angle = swayAmp * run.env * Math.sin((2 * Math.PI * run.t) / T);
      if (run.stopping && run.env < 0.005) {
        angle = 0;
        run.done = true;
      }
    }
    rotateBy(run.dir, angle - lastAngle);
    lastAngle = angle;
    if (run.done && run.onEnd) {
      run.tail = PAD;
      return;
    }
    if (run.done) {
      const again = run.restartOnStop;
      run = null;
      if (again) start();
      refreshButton();
    }
  }

  function goHome() {
    if (run) {
      run = null;
      refreshButton();
    }
    homing = {
      t: 0,
      dur: 1.1,
      q0: turnGroup.quaternion.clone(),
      q1: new THREE.Quaternion(),
      p0: turnGroup.position.clone(),
      p1: new THREE.Vector3(),
    };
  }

  // ---- Picking an axis by clicking it in the scene ----
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let down = null;
  renderer.domElement.addEventListener('pointerdown', (e) => {
    down = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
  });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!down || !root.visible || isBusy()) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
    down = null;
    if (moved) return;
    const r = renderer.domElement.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hit = ray.intersectObjects(Object.values(parts).map((p) => p.pick), false)[0];
    if (hit) setAxis(hit.object.userData.axis);
  });

  // ---- Panel ----
  $('chkAxes').addEventListener('change', (e) => {
    root.visible = e.target.checked;
    if (root.visible && !run) getBagCenter(root.position);
  });
  $('axisSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-axis]');
    if (b) setAxis(b.dataset.axis);
  });
  $('spinModeSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-spin]');
    if (!b) return;
    mode = b.dataset.spin;
    for (const x of document.querySelectorAll('#spinModeSeg button')) x.classList.toggle('active', x === b);
    $('swayAmpCtl').hidden = mode !== 'sway';
    if (run && !run.stopping) {
      stop(true);
      run.restartOnStop = true;
    }
  });
  $('sliderSpinPeriod').addEventListener('input', (e) => {
    period = parseFloat(e.target.value);
  });
  $('sliderSwayAmp').addEventListener('input', (e) => {
    swayAmp = THREE.MathUtils.degToRad(parseFloat(e.target.value));
  });
  $('chkSpinReverse').addEventListener('change', (e) => {
    reverse = e.target.checked;
    if (run && !run.stopping) {
      stop(true);
      run.restartOnStop = true;
    }
  });
  const toggle = () => (run && !run.stopping ? stop() : start());
  $('btnSpin').addEventListener('click', toggle);
  $('btnSpinHome').addEventListener('click', goHome);
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'g' && e.key !== 'G') return;
    if (e.target.closest?.('input, textarea, select')) return;
    toggle();
  });
  highlight();

  return { update, goHome, playOne, isRunning: () => !!run, isTurned: () => !!run || !!homing || turnGroup.quaternion.w < 0.999999 };
}
