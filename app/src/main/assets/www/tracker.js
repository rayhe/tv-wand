// tracker.js — one wand's orientation, from its raw IMU samples.
//
// Gyro + accel are fused with a Mahony filter (orientation.js), and a yaw
// offset keeps "pointing at the screen" reading as straight ahead.

import {
  OrientationFilter, alignmentMatrix, applyMatrix, eulerOf, quatFromYaw, quatMultiply, transpose, validAlignment,
} from './orientation.js';

// How the sensor sits in a Magic Caster Wand. The hardware is the same in
// every wand, so this is one setting for all of them.
//
// Measured from recordings of two wands in two children's hands:
//  - Lying on a table, gravity falls on raw z: the wand's length is x or y.
//  - Fitting where the sensor sits relative to the point each wand is swung
//    about puts it 5 cm (one child) and 11 cm (the other) out along raw +y,
//    and about 0 cm along x and z, at every swing speed. A wand is swung from
//    behind its handle, so the sensor is in front of that point: +y is the tip.
//  - Which side of raw x faces up differs from child to child (one held -x up,
//    the other +x up). That is only how each rolls the wand in the hand, and
//    it is what an earlier version of this file mistook for the tip.
// Which side "up" is does not matter (a wand is round); +z completes the frame.
//
// That is a measurement, not a certainty, so the setting can be checked by the
// people holding the wands: "Wands up!" (ritual.js) asks everyone to point at
// the ceiling, and the axis that then points up is the tip. What that finds is
// remembered. ?tip=-y (and ?up=) overrides everything.
export const WAND_ALIGNMENT = { tip: '+y', up: '+z' };

/** The raw axes a wand's length could lie along. Not z: that is the one that points up when a wand lies flat. */
export const TIP_CANDIDATES = ['+x', '-x', '+y', '-y'];

const STORE = 'tv-wand:';

// What earlier versions of the app remembered, under the page's old address
// (see MainActivity.carry). Anything remembered since then counts for more.
try {
  for (const [key, value] of Object.entries(JSON.parse(window.TvWandNative?.carried?.() || '{}'))) {
    if (key.startsWith(STORE) && localStorage.getItem(key) === null) localStorage.setItem(key, value);
  }
} catch { /* start afresh */ }

export function recall(name) {
  try { return localStorage.getItem(STORE + name); } catch { return null; }
}

export function remember(name, value) {
  try { localStorage.setItem(STORE + name, value); } catch { /* not fatal */ }
}

function axisParam(params, name) {
  const raw = params.get(name);
  if (!raw) return null;
  const s = raw.trim().toLowerCase(); // "+x" arrives as " x": a plus is a space in a query string
  const axis = s.slice(-1);
  return 'xyz'.includes(axis) ? (s.startsWith('-') ? '-' : '+') + axis : null;
}

const params = new URLSearchParams(location.search);
const forcedTip = axisParam(params, 'tip');
const forcedUp = axisParam(params, 'up');

function alignmentFor(tip) {
  const wanted = { tip, up: forcedUp ?? WAND_ALIGNMENT.up };
  if (validAlignment(wanted)) return wanted;
  // The tip may collide with the usual "up": any other axis will do.
  return { tip, up: ['+z', '+y', '+x'].find((u) => u[1] !== tip[1]) };
}

function storedTip() {
  const tip = recall('tip');
  return TIP_CANDIDATES.includes(tip) ? tip : null;
}

let current = alignmentFor(forcedTip ?? storedTip() ?? WAND_ALIGNMENT.tip);
let matrix = alignmentMatrix(current);
let inverse = transpose(matrix);
let generation = 0; // goes up when the alignment changes, so every tracker starts afresh

/** The alignment in use: { tip, up }, each a signed raw axis such as '+y'. */
export const alignment = () => current;

/** Where the tip setting came from: 'url', 'checked' (a "Wands up!" confirmed it) or 'measured' (the default). */
export const tipSource = () => (forcedTip ? 'url' : storedTip() ? 'checked' : 'measured');

/**
 * Set which raw axis is the tip, for every wand, and remember it.
 * @returns whether that changed anything
 */
export function setTip(tip) {
  if (forcedTip || !TIP_CANDIDATES.includes(tip)) return false;
  remember('tip', tip);
  if (tip === current.tip) return false;
  current = alignmentFor(tip);
  matrix = alignmentMatrix(current);
  inverse = transpose(matrix);
  generation++;
  return true;
}

/** Body-frame vector (X = tip) to the sensor's raw axes; for making pretend samples. */
export const bodyToRaw = (v) => applyMatrix(inverse, v);

// Automatic re-centring. With no compass the heading slowly drifts, so a wand
// that is held still slowly turns its avatar. While the wand is nearly still,
// "still" is taken to mean "pointing forward" and the offset is pulled back at
// a slow, steady rate — enough to undo drift, too slow to fight a deliberate pose.
const STILL_RATE = 0.35; // rad/s of body motion that still counts as resting
const STILL_MS = 1200; // how long it must rest before correcting
const CORRECT_RATE = 0.09; // rad/s the heading is pulled back (about 5°/s)

// Gyro offset. These wands' gyros read up to 0.09 rad/s (5° a second) when
// they are not turning at all, and the figure wanders as they warm up. Left
// in, the avatar's heading creeps round by that much all the time. Whenever a
// wand is truly at rest (on a table, or in a very steady hand) its reading is
// the offset, so it is measured then and taken off every sample.
const REST_SPREAD = 0.05; // rad/s: the gyro may wobble this much, peak to peak, and still be at rest
const REST_SECONDS = 0.6; // for this long
const OFFSET_MAX = 0.3; // rad/s: more than this is not an offset, it is a slow turn
const OFFSET_SAVE_MS = 20_000;

const SMOOTH_S = 0.12; // the readings "Wands up!" looks at are averaged over about this long

export class MotionTracker {
  /** @param key a stable name for the wand, to remember its gyro offset by; null for pretend wands */
  constructor(key = null) {
    this.key = key;
    this.filter = new OrientationFilter();
    this.yawOffset = 0;
    this.recenterNext = true;
    this.q = [1, 0, 0, 0]; // body -> world, after recentring
    this.rate = 0; // body-frame angular speed of the latest sample, rad/s
    this.steady = 0; // the same, averaged over a moment
    this.rawUp = [0, 0, 0]; // what the accelerometer reads (g, raw axes), averaged over a moment
    this.offset = [0, 0, 0]; // the gyro's reading at rest, rad/s, raw axes
    this.offsetKnown = false;
    this.period = 1 / 220; // seconds per sample, re-measured every second
    this.lastSampleAt = 0;
    this.autoRecenter = true;
    this._past = []; // the last second: { t, q, up }, for lining up with the camera (see at)
    /**
     * Called for every sample once the orientation is known:
     * (timeMs, q, tipSpeed, yawOffset) where q is body -> world *before*
     * recentring (so it never jumps), tipSpeed is how fast the tip is sweeping,
     * rad/s, with any twist about the wand's own length left out, and
     * yawOffset is what turns q's world to face the screen.
     */
    this.onSample = null;
    this._generation = generation;
    this._rest = { n: 0, sum: [0, 0, 0], min: [0, 0, 0], max: [0, 0, 0] };
    this._offsetSavedAt = 0;
    this._stillMs = 0;
    this._lastPushAt = 0;
    this._count = 0;
    this._windowStart = performance.now();
    try {
      const saved = key && JSON.parse(recall(`offset:${key}`));
      if (Array.isArray(saved) && saved.length === 3 && saved.every((v) => Math.abs(v) < OFFSET_MAX)) {
        this.offset = saved;
        this.offsetKnown = true;
      }
    } catch { /* start from zero */ }
  }

  /** Samples arrived recently. A sleeping or idle wand stops streaming. */
  get live() {
    return performance.now() - this.lastSampleAt < 1500;
  }

  /**
   * How the wand was held at time t (ms), within the last second: { q, up },
   * where q is before recentring and up is the accelerometer's reading (g, raw
   * axes). Null when nothing is known from around then.
   */
  at(t) {
    const past = this._past;
    let i = past.length - 1;
    while (i > 0 && past[i].t > t) i--;
    return i >= 0 && Math.abs(past[i].t - t) < 400 ? past[i] : null;
  }

  /** Turn "straight ahead" by this much (radians, to the left). */
  turn(angle) {
    this.yawOffset = Math.atan2(Math.sin(this.yawOffset + angle), Math.cos(this.yawOffset + angle));
    this.q = quatMultiply(quatFromYaw(this.yawOffset), this.filter.q);
  }

  /** Is the wand at rest? If it has been for long enough, its gyro reading is the offset. */
  _watchRest(gyro, now) {
    const r = this._rest;
    if (!r.n) {
      r.sum = [0, 0, 0];
      r.min = gyro.slice();
      r.max = gyro.slice();
    }
    for (let i = 0; i < 3; i++) {
      r.sum[i] += gyro[i];
      if (gyro[i] < r.min[i]) r.min[i] = gyro[i];
      if (gyro[i] > r.max[i]) r.max[i] = gyro[i];
      if (r.max[i] - r.min[i] > REST_SPREAD) {
        r.n = 0;
        return;
      }
    }
    r.n++;
    if (r.n * this.period < REST_SECONDS) return;
    const mean = r.sum.map((s) => s / r.n);
    r.n = 0;
    if (mean.some((v) => Math.abs(v) > OFFSET_MAX)) return;
    const blend = this.offsetKnown ? 0.5 : 1;
    this.offset = this.offset.map((v, i) => v + (mean[i] - v) * blend);
    this.offsetKnown = true;
    if (this.key && now - this._offsetSavedAt > OFFSET_SAVE_MS) {
      this._offsetSavedAt = now;
      remember(`offset:${this.key}`, JSON.stringify(this.offset.map((v) => +v.toFixed(4))));
    }
  }

  /** @param now when the packet arrived (ms); only a replay of a recording passes it */
  push(samples, now = performance.now()) {
    this._count += samples.length;
    if (now - this._windowStart >= 1000) {
      const perSecond = (this._count * 1000) / (now - this._windowStart);
      if (perSecond > 20 && perSecond < 2000) this.period = 1 / perSecond;
      this._count = 0;
      this._windowStart = now;
    }
    this.lastSampleAt = now;
    if (this._generation !== generation) {
      // The tip turned out to be a different axis: start again from the next sample.
      this._generation = generation;
      this.filter.reset();
      this.recenterNext = true;
      this._past = [];
    }

    // A packet's samples were taken one period apart, ending about now.
    const n = samples.length;
    const stepMs = this.period * 1000;
    const k = 1 - Math.exp(-this.period / SMOOTH_S);
    for (let i = 0; i < n; i++) {
      const s = samples[i];
      this._watchRest(s.gyro, now);
      const o = this.offset;
      const gyro = applyMatrix(matrix, [s.gyro[0] - o[0], s.gyro[1] - o[1], s.gyro[2] - o[2]]);
      const accel = applyMatrix(matrix, s.accel);
      for (let c = 0; c < 3; c++) this.rawUp[c] += (s.accel[c] - this.rawUp[c]) * k;
      this.filter.update(gyro, accel, this.period);
      if (this.recenterNext && this.filter.ready) {
        this.yawOffset = -eulerOf(this.filter.q).yaw;
        this.recenterNext = false;
      }
      this.rate = Math.hypot(...gyro);
      this.steady += (this.rate - this.steady) * k;
      if (this.onSample && this.filter.ready) {
        this.onSample(now - (n - 1 - i) * stepMs, this.filter.q, Math.hypot(gyro[1], gyro[2]), this.yawOffset);
      }
    }
    this.q = quatMultiply(quatFromYaw(this.yawOffset), this.filter.q);
    if (this.filter.ready) {
      this._past.push({ t: now, q: this.filter.q, up: this.rawUp.slice() });
      while (now - this._past[0].t > 1000) this._past.shift();
    }

    // Undo yaw drift whenever the wand is resting (see CORRECT_RATE above).
    const dt = this._lastPushAt ? Math.max(0, (now - this._lastPushAt) / 1000) : 0;
    this._lastPushAt = now;
    if (!this.autoRecenter || this.recenterNext || !this.filter.ready || dt <= 0) return;
    this._stillMs = this.rate < STILL_RATE ? this._stillMs + dt * 1000 : 0;
    if (this._stillMs < STILL_MS) return;
    const yaw = eulerOf(this.q).yaw;
    const step = Math.sign(yaw) * Math.min(Math.abs(yaw), CORRECT_RATE * dt);
    this.yawOffset -= step;
    this.q = quatMultiply(quatFromYaw(this.yawOffset), this.filter.q);
  }

  /** Make the wand's current heading count as "pointing at the screen". */
  recenter() {
    if (!this.filter.ready) {
      this.recenterNext = true;
      return;
    }
    this.yawOffset = -eulerOf(this.filter.q).yaw;
    this.q = quatMultiply(quatFromYaw(this.yawOffset), this.filter.q);
  }
}
