import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';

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
 * Records the 3D canvas to a video file.
 *
 * Preferred: MP4 (H.264), encoded frame by frame with the browser's own video encoder
 * (WebCodecs) and packed with mp4-muxer. That is a plain MP4 that phones, Instagram and video
 * editors open. Browsers without WebCodecs H.264 fall back to MediaRecorder (MP4 if it can,
 * otherwise WebM). `onStop(blob, ext, mime)` receives the finished file.
 *
 * With WebCodecs, call `captureFrame()` right after each render: every drawn frame goes into
 * the video with its real time stamp, so the clip plays at the speed you saw.
 */
export function createRecorder(canvas, { onStop }) {
  const hasWebCodecs = typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
  const hasMediaRecorder = typeof MediaRecorder !== 'undefined' && !!canvas.captureStream;
  let session = null; // the running recording
  let started = 0;

  // H.264 needs even sizes; level 5.2 covers up to 4096 x 2304
  const avcCodec = 'avc1.640034';
  const supportCache = new Map();
  async function canEncode(w, h, bitrate) {
    const key = `${w}x${h}`;
    if (!supportCache.has(key)) {
      supportCache.set(
        key,
        VideoEncoder.isConfigSupported({ codec: avcCodec, width: w, height: h, bitrate, framerate: 60 })
          .then((r) => !!r.supported)
          .catch(() => false)
      );
    }
    return supportCache.get(key);
  }

  function startWebCodecs(w, h, bitrate) {
    const muxer = new Muxer({
      target: new ArrayBufferTarget(),
      video: { codec: 'avc', width: w, height: h, frameRate: 60 },
      fastStart: 'in-memory', // index at the start: plays and uploads everywhere
      firstTimestampBehavior: 'offset',
    });
    const s = { kind: 'mp4', w, h, muxer, frames: 0, t0: -1, lastKey: -1e9, failed: false };
    s.encoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (e) => {
        console.warn('Video encoder error', e);
        s.failed = true;
      },
    });
    s.encoder.configure({ codec: avcCodec, width: w, height: h, bitrate, framerate: 60, latencyMode: 'quality' });
    return s;
  }

  function startMediaRecorder(bitrate) {
    const mime = ['video/mp4;codecs=avc1.640034', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(
      (m) => MediaRecorder.isTypeSupported(m)
    );
    const stream = canvas.captureStream(60);
    const s = { kind: 'mr', chunks: [], stream, mime: mime?.startsWith('video/mp4') ? 'video/mp4' : 'video/webm' };
    s.rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: bitrate } : undefined);
    s.rec.ondataavailable = (e) => {
      if (e.data && e.data.size) s.chunks.push(e.data);
    };
    s.rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      onStop(new Blob(s.chunks, { type: s.mime }), s.mime === 'video/mp4' ? 'mp4' : 'webm', s.mime);
    };
    s.rec.start(250);
    return s;
  }

  return {
    get active() {
      return !!session;
    },
    get seconds() {
      return session ? (performance.now() - started) / 1000 : 0;
    },
    supported: hasWebCodecs || hasMediaRecorder,
    /** Size the canvas must have while recording: even numbers for H.264. */
    evenSize: (w, h) => [Math.max(2, w - (w % 2)), Math.max(2, h - (h % 2))],
    /** Starts recording; resolves once it really started (checking the encoder takes a moment). */
    async start({ bitrate = 8e6 } = {}) {
      const w = canvas.width, h = canvas.height;
      session = { kind: 'pending' };
      started = performance.now();
      const mp4 = hasWebCodecs && w % 2 === 0 && h % 2 === 0 && (await canEncode(w, h, bitrate));
      if (!session) return; // stopped while checking
      session = mp4 ? startWebCodecs(w, h, bitrate) : hasMediaRecorder ? startMediaRecorder(bitrate) : null;
      started = performance.now();
    },
    /** Adds the frame just drawn on the canvas (WebCodecs recordings only). */
    captureFrame() {
      const s = session;
      if (!s || s.kind !== 'mp4' || s.failed || s.encoder.state !== 'configured') return;
      if (canvas.width !== s.w || canvas.height !== s.h) return; // size changed for a moment: skip
      if (s.encoder.encodeQueueSize > 4) return; // the encoder is behind: drop this frame
      const now = performance.now();
      if (s.t0 < 0) s.t0 = now;
      const ts = Math.round((now - s.t0) * 1000); // microseconds
      const frame = new VideoFrame(canvas, { timestamp: ts });
      const key = ts - s.lastKey >= 2e6; // a key frame every 2 s
      if (key) s.lastKey = ts;
      s.encoder.encode(frame, { keyFrame: key });
      frame.close();
      s.frames++;
    },
    stop() {
      const s = session;
      session = null;
      if (!s || s.kind === 'pending') return;
      if (s.kind === 'mr') {
        s.rec.stop();
        return;
      }
      s.encoder
        .flush()
        .then(() => {
          s.encoder.close();
          s.muxer.finalize();
          onStop(new Blob([s.muxer.target.buffer], { type: 'video/mp4' }), 'mp4', 'video/mp4');
        })
        .catch((e) => {
          console.warn(e);
          window.alert(`No se pudo terminar el vídeo: ${e.message ?? e}`);
        });
    },
  };
}
