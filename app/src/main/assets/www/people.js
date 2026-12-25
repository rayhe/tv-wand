// people.js — the people the camera sees, from one look to the next.
//
// The body tracker (ar-worker.js) looks at a frame now and then and says where
// everybody's joints are, in no particular order. This gives each person a
// name that lasts, takes the jitter out, and answers "where was everyone at
// this moment", so a costume can be drawn on the very frame it belongs to.
//
// Positions are in the AR scene's frame, in metres: the viewer's eye is at the
// origin, x is right on screen, y is up, and people stand at negative z. The
// picture is a mirror, so a person's left hand is on the left of the screen.

/** The tracker's joints, by its own numbering. L and R are the person's own left and right. */
export const J = {
  nose: 0, eyeL: 2, eyeR: 5, earL: 7, earR: 8, mouthL: 9, mouthR: 10,
  shoulderL: 11, shoulderR: 12, elbowL: 13, elbowR: 14, wristL: 15, wristR: 16,
  pinkyL: 17, pinkyR: 18, indexL: 19, indexR: 20, thumbL: 21, thumbR: 22,
  hipL: 23, hipR: 24, kneeL: 25, kneeR: 26, ankleL: 27, ankleR: 28,
};
export const JOINTS = 33;
/** Numbers per joint in a report: x y z seen (picture), x y z (metres, about the hips). */
export const FIELDS = 7;

const KEEP = 12; // looks remembered per person
const LOST_MS = 900; // not seen for this long: gone
const AHEAD_MS = 110; // how far past the last look a position is guessed
const MIN_TORSO = 0.07; // of the picture's height: smaller is too far away to dress
const LARGEST_STEP = 1.1; // torso lengths a person can move between two looks

/** How the picture lies on the screen (filling it, edges cropped) and how the screen lies in the scene. */
export class View {
  /** @param fov the scene camera's vertical angle, degrees */
  constructor(fov) {
    this.perMetre = 2 * Math.tan((fov * Math.PI) / 360); // screen heights of view per metre of distance
    this.aspect = 16 / 9;
    this.picture = 16 / 9;
  }

  /** Picture position (0..1, y down) to screen heights from the middle, mirrored, y up. */
  toScreen(x, y) {
    const wide = this.picture >= this.aspect;
    const h = wide ? 1 : this.aspect / this.picture;
    return [(0.5 - x) * this.picture * h, (0.5 - y) * h];
  }

  /** A point in the scene back to the picture: { at: [x, y] as above, size: a metre there, in picture heights }. */
  toPicture(x, y, depth) {
    const h = this.picture >= this.aspect ? 1 : this.aspect / this.picture;
    const size = 1 / (this.perMetre * depth) / h;
    return { at: [0.5 - (x * size) / this.picture, 0.5 - y * size], size };
  }
}

/** A filter that is smooth when a joint is still and quick when it moves ("one euro"). */
class Smooth {
  constructor(minCut, beta) {
    this.minCut = minCut;
    this.beta = beta;
    this.x = null;
    this.dx = 0;
  }

  next(v, dt) {
    if (this.x === null || dt <= 0) {
      this.x = v;
      return v;
    }
    const mix = (cut) => 1 / (1 + 1 / (2 * Math.PI * cut * dt));
    this.dx += ((v - this.x) / dt - this.dx) * mix(1);
    this.x += (v - this.x) * mix(this.minCut + this.beta * Math.abs(this.dx));
    return this.x;
  }
}

let nextId = 1;

class Person {
  constructor() {
    this.id = nextId++;
    this.looks = []; // { t, p: Float32Array(JOINTS * 4) } x y z seen, oldest first
    this.firstAt = 0;
    this.lastAt = 0;
    this.scale = 0; // screen heights per metre, smoothed
    this.middle = [0, 0]; // of the torso, in picture heights: for telling people apart
    this.torso = 0.3;
    this.filters = Array.from({ length: JOINTS * 3 }, (_, i) => new Smooth(i % 3 === 2 ? 0.7 : 2.2, i % 3 === 2 ? 0.6 : 9));
  }

  take(t, raw, seen, view) {
    const dt = this.lastAt ? (t - this.lastAt) / 1000 : 0;
    // How big a metre is at this person's distance: the picture against the
    // tracker's own metres, over the parts of the body that bend least.
    let num = 0, den = 0;
    const body = [J.shoulderL, J.shoulderR, J.hipL, J.hipR, J.nose];
    const at = (i, f) => raw[i * FIELDS + f];
    const mean = [0, 0, 0, 0];
    const flat = body.map((i) => [...view.toScreen(at(i, 0), at(i, 1)), -at(i, 4), -at(i, 5)]);
    for (const f of flat) for (let c = 0; c < 4; c++) mean[c] += f[c] / flat.length;
    for (const f of flat) {
      num += (f[0] - mean[0]) * (f[2] - mean[2]) + (f[1] - mean[1]) * (f[3] - mean[3]);
      den += (f[2] - mean[2]) ** 2 + (f[3] - mean[3]) ** 2;
    }
    const scale = Math.max(0.05, num / Math.max(1e-6, den));
    this.scale = this.scale ? this.scale + (scale - this.scale) * (1 - Math.exp(-dt / 0.35)) : scale;
    const away = 1 / (this.scale * view.perMetre);
    const p = new Float32Array(JOINTS * 4);
    for (let i = 0; i < JOINTS; i++) {
      const [sx, sy] = view.toScreen(at(i, 0), at(i, 1));
      const x = this.filters[i * 3].next(sx, dt);
      const y = this.filters[i * 3 + 1].next(sy, dt);
      const near = this.filters[i * 3 + 2].next(Math.max(-0.7, Math.min(0.7, at(i, 6))), dt);
      const depth = Math.max(0.25, away + near);
      p[i * 4] = x * view.perMetre * depth;
      p[i * 4 + 1] = y * view.perMetre * depth;
      p[i * 4 + 2] = -depth;
      p[i * 4 + 3] = at(i, 3);
    }
    this.looks.push({ t, p });
    if (this.looks.length > KEEP) this.looks.shift();
    if (!this.firstAt) this.firstAt = t;
    this.lastAt = t;
    this.middle = seen.middle;
    this.torso = seen.torso;
  }

  /** Where every joint was at time t: a Float32Array of x y z seen, reused by the next call. */
  at(t) {
    const looks = this.looks;
    const n = looks.length;
    this._out ??= new Float32Array(JOINTS * 4);
    let i = n - 1;
    while (i > 0 && looks[i].t > t) i--;
    const a = looks[i];
    const b = looks[i + 1];
    if (b && t >= a.t) {
      const f = (t - a.t) / Math.max(1, b.t - a.t);
      for (let k = 0; k < this._out.length; k++) this._out[k] = a.p[k] + (b.p[k] - a.p[k]) * f;
    } else if (!b && n > 1 && t > a.t) {
      // Past the last look: carry on the way it was going, less and less surely.
      const prev = looks[n - 2];
      const ahead = Math.min(AHEAD_MS, t - a.t);
      const f = (ahead * (1 - ahead / (3 * AHEAD_MS))) / Math.max(30, a.t - prev.t);
      for (let k = 0; k < this._out.length; k++) this._out[k] = k % 4 === 3 ? a.p[k] : a.p[k] + (a.p[k] - prev.p[k]) * f;
    } else {
      this._out.set(a.p);
    }
    return this._out;
  }

  get last() { return this.looks[this.looks.length - 1]; }
}

export class People {
  constructor(view) {
    this.view = view;
    this.list = [];
  }

  /**
   * One look at the picture.
   * @param t when the frame was taken, ms
   * @param reports one Float32Array (JOINTS * FIELDS) per person seen
   */
  take(t, reports) {
    const seen = [];
    for (const raw of reports) {
      const at = (i, f) => raw[i * FIELDS + f];
      if (Math.max(at(J.shoulderL, 3), at(J.shoulderR, 3)) < 0.5) continue;
      const mid = (i, j) => [((at(i, 0) + at(j, 0)) / 2) * this.view.picture, (at(i, 1) + at(j, 1)) / 2];
      const s = mid(J.shoulderL, J.shoulderR), h = mid(J.hipL, J.hipR);
      const torso = Math.hypot(s[0] - h[0], s[1] - h[1]);
      if (torso < MIN_TORSO) continue;
      const middle = [(s[0] + h[0]) / 2, (s[1] + h[1]) / 2];
      // The tracker sometimes reports one person twice.
      if (seen.some((o) => Math.hypot(o.middle[0] - middle[0], o.middle[1] - middle[1]) < 0.3 * torso)) continue;
      seen.push({ raw, middle, torso });
    }
    // Nearest first, so a crossing pair is matched the likelier way round.
    const pairs = [];
    for (const person of this.list) {
      if (t <= person.lastAt) continue;
      for (const s of seen) {
        const step = Math.hypot(s.middle[0] - person.middle[0], s.middle[1] - person.middle[1]) / Math.max(s.torso, person.torso);
        const growth = Math.abs(Math.log(s.torso / person.torso));
        if (step < LARGEST_STEP) pairs.push({ person, s, cost: step + growth * 0.5 });
      }
    }
    pairs.sort((a, b) => a.cost - b.cost);
    const done = new Set();
    for (const { person, s } of pairs) {
      if (done.has(person) || done.has(s)) continue;
      done.add(person);
      done.add(s);
      person.take(t, s.raw, s, this.view);
    }
    for (const s of seen) {
      if (done.has(s)) continue;
      const person = new Person();
      person.take(t, s.raw, s, this.view);
      this.list.push(person);
    }
    this.list = this.list.filter((p) => t - p.lastAt < LOST_MS);
  }

  /** Forget people nobody has reported for a while (when no looks are arriving at all). */
  expire(now) {
    this.list = this.list.filter((p) => now - p.lastAt < LOST_MS + 600);
  }

  get(id) { return this.list.find((p) => p.id === id) ?? null; }
}

const HANDS = {
  L: { shoulder: J.shoulderL, elbow: J.elbowL, wrist: J.wristL, index: J.indexL, pinky: J.pinkyL, thumb: J.thumbL },
  R: { shoulder: J.shoulderR, elbow: J.elbowR, wrist: J.wristR, index: J.indexR, pinky: J.pinkyR, thumb: J.thumbR },
};

/** The middle of a fist, where a wand is held. */
export function handAt(p, side, out = [0, 0, 0]) {
  const h = HANDS[side];
  for (let c = 0; c < 3; c++) {
    out[c] = 0.34 * p[h.wrist * 4 + c] + 0.3 * p[h.index * 4 + c] + 0.18 * p[h.pinky * 4 + c] + 0.18 * p[h.thumb * 4 + c];
  }
  return out;
}

/** How sure the tracker is that it can see this hand and forearm. */
export const handSeen = (p, side) => Math.min(p[HANDS[side].elbow * 4 + 3], p[HANDS[side].wrist * 4 + 3]);

/**
 * Which way a forearm points, from elbow to fist, as a unit vector in the
 * wand's own terms (orientation.js): x towards the screen, y to the person's
 * left, z up. In the mirror their left is the left of the screen.
 */
export function forearm(p, side) {
  const e = HANDS[side].elbow * 4;
  const h = handAt(p, side);
  const x = h[0] - p[e], y = h[1] - p[e + 1], z = h[2] - p[e + 2];
  const n = Math.hypot(x, y, z) || 1;
  return [z / n, -x / n, y / n];
}
