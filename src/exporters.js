import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import { Output, MovOutputFormat, BufferTarget, CanvasSource, Quality, canEncodeVideo } from 'mediabunny';

/** Saves a Blob (or ArrayBuffer / string) as a file. */
export function downloadBlob(data, filename, type = 'application/octet-stream') {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * A detached copy of what is on screen now: the cloth (and optionally the obstacle), in metres,
 * with the floor at y = 0. The procedural ripple texture is left out (it would only bloat files).
 */
function snapshot(clothMesh, obstacleGroup, includeObstacle, floorY) {
  const g = new THREE.Group();
  const geo = clothMesh.geometry.clone();
  geo.computeVertexNormals();
  const mat = clothMesh.material.clone();
  mat.bumpMap = null;
  const cloth = new THREE.Mesh(geo, mat);
  cloth.name = 'tela';
  g.add(cloth);
  if (includeObstacle && obstacleGroup && obstacleGroup.visible) {
    const o = obstacleGroup.clone(true);
    o.name = 'obstaculo';
    g.add(o);
  }
  g.position.y = -floorY;
  g.updateMatrixWorld(true);
  return g;
}

export function exportGLB(clothMesh, obstacleGroup, includeObstacle, floorY) {
  const g = snapshot(clothMesh, obstacleGroup, includeObstacle, floorY);
  return new Promise((resolve, reject) => {
    new GLTFExporter().parse(g, resolve, reject, { binary: true });
  });
}

export function exportOBJ(clothMesh, obstacleGroup, includeObstacle, floorY) {
  const g = snapshot(clothMesh, obstacleGroup, includeObstacle, floorY);
  return new OBJExporter().parse(g);
}

/**
 * Records the 3D canvas to a single video file (QuickTime-style REC -> Stop).
 *
 * Preferred: QuickTime (.mov, H.264), encoded frame by frame with WebCodecs via `mediabunny`.
 * Browsers without WebCodecs H.264 fall back to MediaRecorder (MP4 if supported, otherwise WebM).
 * `onStop(blob, ext, mime)` receives the finished non-empty file.
 *
 * Call `captureFrame()` right after each render: every drawn frame goes into the video with its
 * real timestamp, so the clip plays at the speed you saw.
 */
export function createRecorder(canvas, { onStop }) {
  const hasWebCodecs = typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
  const hasMediaRecorder = typeof MediaRecorder !== 'undefined' && !!canvas.captureStream;
  let session = null; // the running recording
  let started = 0;
  let stopping = false;
  let cancelledWhileStarting = false;

  async function startMediabunny(w, h, bitrate) {
    const target = new BufferTarget();
    const output = new Output({
      format: new MovOutputFormat({ fastStart: 'in-memory' }),
      target,
    });
    const source = new CanvasSource(canvas, {
      codec: 'avc',
      quality: new Quality({ bitrate: Math.round(bitrate), bitrateMode: 'variable' }),
      alpha: 'discard',
      latencyMode: 'quality',
      keyFrameInterval: 2,
    });
    output.addVideoTrack(source, { frameRate: 60 });
    await output.start();
    return {
      kind: 'mov',
      w,
      h,
      output,
      target,
      source,
      frames: 0,
      inFlight: 0,
      lastAdd: Promise.resolve(),
      failed: false,
      error: null,
    };
  }

  function startMediaRecorder(bitrate) {
    const mime = ['video/mp4;codecs=avc1.640034', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(
      (m) => MediaRecorder.isTypeSupported(m)
    );
    const stream = canvas.captureStream(60);
    const s = {
      kind: 'mr',
      chunks: [],
      stream,
      mime: mime?.startsWith('video/mp4') ? 'video/mp4' : 'video/webm',
      resolveStop: null,
    };
    s.rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: bitrate } : undefined);
    s.rec.ondataavailable = (e) => {
      if (e.data && e.data.size) s.chunks.push(e.data);
    };
    s.rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(s.chunks, { type: s.mime });
      if (!s.chunks.length || !blob.size) {
        window.alert('No se pudo grabar el vídeo: el navegador no entregó ningún cuadro.');
      } else {
        onStop(blob, s.mime === 'video/mp4' ? 'mp4' : 'webm', s.mime);
      }
      s.resolveStop?.();
    };
    s.rec.start(250);
    return s;
  }

  return {
    get active() {
      return !!session;
    },
    get busy() {
      return stopping || session?.kind === 'pending';
    },
    get isFixedFps() {
      return session?.kind === 'mov' && !stopping;
    },
    get isBackpressured() {
      return session?.kind === 'mov' && session.inFlight >= 4;
    },
    get seconds() {
      if (!session || session.kind === 'pending') return 0;
      return session.kind === 'mov' ? session.frames / 60 : (performance.now() - started) / 1000;
    },
    supported: hasWebCodecs || hasMediaRecorder,
    /** Size the canvas must have while recording: even numbers, optionally upscaled/clamped for H.264. */
    evenSize(w, h, maxDim = 2560, minLongEdge = 0) {
      const m = Math.max(w, h) || 2;
      let scale = m > maxDim ? maxDim / m : 1;
      if (minLongEdge > 0 && m < minLongEdge) scale = Math.min(maxDim / m, minLongEdge / m);
      const rw = Math.max(2, Math.round(w * scale));
      const rh = Math.max(2, Math.round(h * scale));
      return [rw - (rw % 2), rh - (rh % 2)];
    },
    /** Starts recording; resolves to true once started (false if cancelled or unsupported). */
    async start({ bitrate = 18e6 } = {}) {
      if (session || stopping) return false;
      const w = canvas.width, h = canvas.height;
      session = { kind: 'pending' };
      started = performance.now();
      cancelledWhileStarting = false;

      let canMov = false;
      if (hasWebCodecs && w >= 2 && h >= 2 && w % 2 === 0 && h % 2 === 0) {
        try {
          canMov = await canEncodeVideo('avc', {
            width: w,
            height: h,
            frameRate: 60,
            quality: new Quality({ bitrate: Math.round(bitrate), bitrateMode: 'variable' }),
            latencyMode: 'quality',
          });
        } catch {
          canMov = false;
        }
      }

      if (cancelledWhileStarting || !session) {
        session = null;
        return false;
      }

      let nextSession = null;
      if (canMov) {
        try {
          nextSession = await startMediabunny(w, h, bitrate);
          if (cancelledWhileStarting) {
            await nextSession.output.cancel().catch(() => {});
            session = null;
            return false;
          }
        } catch (e) {
          console.warn('Mediabunny start failed, falling back to MediaRecorder', e);
          nextSession = null;
        }
      }

      if (!nextSession && hasMediaRecorder) {
        nextSession = startMediaRecorder(bitrate);
      }

      session = nextSession;
      started = performance.now();
      return !!session;
    },
    /** Adds the frame just drawn on the canvas at constant 60 FPS (Mediabunny recordings only). */
    captureFrame() {
      const s = session;
      if (!s || s.kind !== 'mov' || s.failed || stopping) return;
      if (canvas.width !== s.w || canvas.height !== s.h) return; // size changed for a moment: skip
      const ts = s.frames / 60;
      const duration = 1 / 60;

      s.inFlight++;
      s.frames++;
      try {
        s.lastAdd = s.source
          .add(ts, duration)
          .catch((e) => {
            console.warn('Video frame error', e);
            s.failed = true;
            s.error = e;
          })
          .finally(() => {
            s.inFlight--;
          });
      } catch (e) {
        console.warn('Video capture error', e);
        s.inFlight--;
        s.frames--;
        s.failed = true;
        s.error = e;
      }
    },
    async stop() {
      if (stopping) return;
      const s = session;
      if (!s) return;
      if (s.kind === 'pending') {
        cancelledWhileStarting = true;
        session = null;
        return;
      }
      stopping = true;
      session = null;
      try {
        if (s.kind === 'mr') {
          await new Promise((resolve) => {
            s.resolveStop = resolve;
            s.rec.stop();
          });
          return;
        }
        await s.lastAdd;
        if (s.frames === 0) {
          await s.output.cancel().catch(() => {});
          return;
        }
        if (s.failed) {
          await s.output.cancel().catch(() => {});
          throw s.error ?? new Error('falló la codificación de vídeo');
        }
        s.source.close();
        await s.output.finalize();
        const buf = s.target.buffer;
        if (!buf || !buf.byteLength) {
          throw new Error('el navegador no entregó ningún cuadro de vídeo');
        }
        onStop(new Blob([buf], { type: 'video/quicktime' }), 'mov', 'video/quicktime');
      } catch (e) {
        console.warn(e);
        window.alert(`No se pudo terminar el vídeo: ${e?.message ?? e}`);
      } finally {
        stopping = false;
      }
    },
  };
}
