// ar-worker.js — finds people in camera frames, off the page's own thread.
//
// Google's MediaPipe pose tracker runs here, on the device. Its files are
// fetched by tools/get_tracker.py, which also takes out the part of it that
// reports usage to Google: nothing about the picture, or that there was one,
// leaves the device. A frame is looked at once and thrown away.
//
// In:  { start: { files, people } }            load the tracker, for up to this many people
//      { frame, t, lights, glance, only }      look at a frame (VideoFrame or ImageBitmap); lights:
//                                              [{ id, x, y, r }] places (0..1 of the picture, r of
//                                              its height) to look for the light on a wand's tip;
//                                              glance: also say how bright it gets; only: just that
// Out: { ready }, { failed }, { t, people, lights, ms, bright }
//      people: Float32Array(33 * 7) each, see people.js FIELDS

/* global importScripts */
const FIELDS = 7;
const SPOT = 48; // pixels each place is scaled to
let tracker = null;
let spots = null; // a small canvas the places are copied to
let pen = null;
let tiny = null;

self.onmessage = async ({ data }) => {
  if (data.start) {
    try {
      const { files, people } = data.start;
      const { PoseLandmarker } = await import(files.bundle);
      tracker = await PoseLandmarker.createFromOptions(
        { wasmLoaderPath: files.loader, wasmBinaryPath: files.wasm },
        {
          baseOptions: { modelAssetPath: files.model, delegate: 'GPU' },
          canvas: new OffscreenCanvas(1, 1),
          runningMode: 'VIDEO',
          numPoses: people,
          minPoseDetectionConfidence: 0.55,
          minPosePresenceConfidence: 0.55,
          minTrackingConfidence: 0.5,
        },
      );
      postMessage({ ready: true });
    } catch (err) {
      postMessage({ failed: String(err?.message ?? err) });
    }
    return;
  }
  const { frame, t, lights, glance, only } = data;
  const began = performance.now();
  let people = [];
  let found = [];
  const bright = glance ? brightest(frame) : null;
  if (only) {
    frame.close();
    postMessage({ t, only, bright });
    return;
  }
  try {
    const seen = tracker.detectForVideo(frame, t);
    people = seen.landmarks.map((joints, i) => {
      const out = new Float32Array(joints.length * FIELDS);
      const metres = seen.worldLandmarks[i];
      joints.forEach((j, k) => {
        const m = metres[k];
        out.set([j.x, j.y, j.z, j.visibility ?? 1, m.x, m.y, m.z], k * FIELDS);
      });
      return out;
    });
    if (lights?.length) found = lookForLights(frame, lights);
  } catch (err) {
    postMessage({ stumbled: String(err?.message ?? err) });
  }
  frame.close();
  postMessage({ t, people, lights: found, bright, ms: performance.now() - began }, people.map((p) => p.buffer));
};

/** The strongest colour anywhere in the picture, 0..255. */
function brightest(frame) {
  tiny ??= new OffscreenCanvas(16, 9).getContext('2d', { willReadFrequently: false });
  tiny.drawImage(frame, 0, 0, 16, 9);
  return tiny.getImageData(0, 0, 16, 9).data.reduce((a, v, i) => (i % 4 === 3 ? a : Math.max(a, v)), 0);
}

/** The brightest small spot in each place, if one stands out from its surroundings. */
function lookForLights(frame, places) {
  const n = places.length;
  if (!spots || spots.width < n * SPOT) {
    spots = new OffscreenCanvas(Math.max(2, n) * SPOT, SPOT);
    pen = spots.getContext('2d', { willReadFrequently: false }); // the frame is on the graphics chip: shrink it there, and fetch only that
  }
  pen.fillStyle = '#000';
  pen.fillRect(0, 0, spots.width, SPOT);
  places.forEach(({ x, y, r }, i) => {
    const w = frame.displayWidth ?? frame.width, h = frame.displayHeight ?? frame.height;
    const side = 2 * r * h;
    pen.drawImage(frame, x * w - side / 2, y * h - side / 2, side, side, i * SPOT, 0, SPOT, SPOT);
  });
  const px = pen.getImageData(0, 0, n * SPOT, SPOT).data;
  const out = [];
  places.forEach(({ id }, i) => {
    const lum = new Float32Array(SPOT * SPOT);
    let mean = 0;
    for (let y = 0; y < SPOT; y++) {
      for (let x = 0; x < SPOT; x++) {
        const o = (y * n * SPOT + i * SPOT + x) * 4;
        // The strongest colour, not grey: a red light is as good as a white one.
        const v = Math.max(px[o], px[o + 1], px[o + 2]);
        lum[y * SPOT + x] = v;
        mean += v;
      }
    }
    mean /= SPOT * SPOT;
    let top = 0, at = -1;
    for (let y = 1; y < SPOT - 1; y++) {
      for (let x = 1; x < SPOT - 1; x++) {
        const k = y * SPOT + x;
        const v = (lum[k] * 2 + lum[k - 1] + lum[k + 1] + lum[k - SPOT] + lum[k + SPOT]) / 6;
        if (v > top) { top = v; at = k; }
      }
    }
    if (at < 0 || top < 200 || top - mean < 70) return;
    // Its middle, and how much of the place is that bright: a window is not a spark.
    let sx = 0, sy = 0, s = 0, big = 0;
    const bar = top - 0.35 * (top - mean);
    const cx = at % SPOT, cy = Math.floor(at / SPOT);
    for (let y = 0; y < SPOT; y++) {
      for (let x = 0; x < SPOT; x++) {
        const v = lum[y * SPOT + x];
        if (v < bar) continue;
        big++;
        if (Math.abs(x - cx) > 5 || Math.abs(y - cy) > 5) continue;
        const w = v - bar + 1;
        sx += x * w; sy += y * w; s += w;
      }
    }
    if (big > SPOT * SPOT * 0.06) return;
    // From the middle of the place, in its own half-widths: x right in the picture, y down.
    out.push({ id, x: (sx / s + 0.5) / (SPOT / 2) - 1, y: (sy / s + 0.5) / (SPOT / 2) - 1 });
  });
  return out;
}
