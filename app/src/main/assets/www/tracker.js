// tracker.js — one wand's orientation, from its raw IMU samples.
//
// Gyro + accel are fused with a Mahony filter (orientation.js), and a yaw
// offset keeps "pointing at the screen" reading as straight ahead.

import {
  OrientationFilter, alignmentMatrix, applyMatrix, eulerOf, quatFromYaw, quatMultiply, transpose, validAlignment,
} from './orientation.js';

// How the sensor sits in a Magic Caster Wand. It is the same in every wand, so
// it is a constant, not something to learn while people play: an earlier
// version guessed it from how the wand was swung, and children do not swing a
// wand the way that guess assumed.
//
// Measured from four minutes of a wand in use (56,000 samples):
//  - Lying flat, gravity falls on raw z, so the wand's length is x or y.
//  - Fitting where the sensor sits relative to the point the wand is swung
//    about puts it 2 to 5 cm away along raw +y and 0 cm along x, at every
//    swing speed. That is the forearm's direction in a fist grip, so y runs
//    across the wand and x along it.
//  - While all four grip pads are held, raw -x is above the horizon 76% of the
//    time and below it 11%: -x is the tip.
// Which side "up" is does not matter (a wand is round); +z completes the frame.
// ?tip=+x&up=+z overrides this, to check a wand that seems to disagree.
export const WAND_ALIGNMENT = { tip: '-x', up: '+z' };

function axisParam(params, name) {
  const raw = params.get(name);
  if (!raw) return null;
  const s = raw.trim().toLowerCase(); // "+x" arrives as " x": a plus is a space in a query string
  const axis = s.slice(-1);
  return 'xyz'.includes(axis) ? (s.startsWith('-') ? '-' : '+') + axis : null;
}

function alignmentFromUrl() {
  const params = new URLSearchParams(location.search);
  const a = { tip: axisParam(params, 'tip') ?? WAND_ALIGNMENT.tip, up: axisParam(params, 'up') ?? WAND_ALIGNMENT.up };
  if (validAlignment(a)) return a;
  // An overridden tip may collide with the default "up": any other axis will do.
  const up = ['+z', '+y', '+x'].find((u) => u[1] !== a.tip[1]);
  return { tip: a.tip, up };
}

export const ALIGNMENT = alignmentFromUrl();
const MATRIX = alignmentMatrix(ALIGNMENT);
const INVERSE = transpose(MATRIX);

/** Body-frame vector (X = tip) to the sensor's raw axes; for making pretend samples. */
export const bodyToRaw = (v) => applyMatrix(INVERSE, v);

// Automatic re-centring. A gyro's yaw bias accumulates, so a wand that is held
// still slowly turns its avatar. While the wand is nearly still, "still" is
// taken to mean "pointing forward" and the offset is pulled back at a slow,
// steady rate — enough to undo drift, too slow to fight a deliberate pose.
const STILL_RATE = 0.35; // rad/s of body motion that still counts as resting
const STILL_MS = 1200; // how long it must rest before correcting
const CORRECT_RATE = 0.09; // rad/s the heading is pulled back (about 5°/s)

export class MotionTracker {
  constructor() {
    this.filter = new OrientationFilter();
    this.yawOffset = 0;
    this.recenterNext = true;
    this.q = [1, 0, 0, 0]; // body -> world, after recentring
    this.rate = 0; // body-frame angular speed of the latest sample, rad/s
    this.period = 1 / 220; // seconds per sample, re-measured every second
    this.lastSampleAt = 0;
    this.autoRecenter = true;
    /**
     * Called for every sample once the orientation is known:
     * (timeMs, q, tipSpeed) where q is body -> world *before* recentring (so it
     * never jumps) and tipSpeed is how fast the tip is sweeping, rad/s, with
     * any twist about the wand's own length left out.
     */
    this.onSample = null;
    this._stillMs = 0;
    this._lastPushAt = 0;
    this._count = 0;
    this._windowStart = performance.now();
  }

  /** Samples arrived recently. A sleeping or idle wand stops streaming. */
  get live() {
    return performance.now() - this.lastSampleAt < 1500;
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

    // A packet's samples were taken one period apart, ending about now.
    const n = samples.length;
    const stepMs = this.period * 1000;
    for (let i = 0; i < n; i++) {
      const s = samples[i];
      const gyro = applyMatrix(MATRIX, s.gyro);
      const accel = applyMatrix(MATRIX, s.accel);
      this.filter.update(gyro, accel, this.period);
      if (this.recenterNext && this.filter.ready) {
        this.yawOffset = -eulerOf(this.filter.q).yaw;
        this.recenterNext = false;
      }
      this.rate = Math.hypot(...gyro);
      if (this.onSample && this.filter.ready) {
        this.onSample(now - (n - 1 - i) * stepMs, this.filter.q, Math.hypot(gyro[1], gyro[2]));
      }
    }
    this.q = quatMultiply(quatFromYaw(this.yawOffset), this.filter.q);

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
