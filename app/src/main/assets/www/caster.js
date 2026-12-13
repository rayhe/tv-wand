// caster.js — turns a moving wand into drawings, and drawings into spells.
//
// The wand's own way of casting is to hold all four grip pads, draw, and let
// go. A recording of children using one showed why that fails them: a small
// hand keeps flickering one pad on and off, and in four minutes of trying the
// wand recognised nothing. So here a drawing needs no pads at all:
//
//   a drawing starts when the tip starts to move,
//   and ends when the tip stops ("draw it, then freeze").
//
// The pads still count when they are used: letting go of a full grip ends the
// drawing straight away, the way the wand itself works.

import { tipOf } from './orientation.js';
import { findAtEnd, matchSpells, pathLength } from './spellmatch.js';

const START_SPEED = 0.6; // rad/s the tip must sweep to begin a drawing...
const START_MS = 45; // ...for this long
const STOP_SPEED = 0.3; // rad/s below which the tip counts as stopped...
const PAUSE_MS = 260; // ...and for this long, to end the drawing
const MAX_MS = 5000; // nobody draws one spell for longer than this
const PREROLL_MS = 140; // kept from before the start, so the first stroke is whole
const MIN_PATH = 0.45; // rad of tip travel: less is a twitch, not a drawing
const MIN_SPAN = 0.2; // rad across: likewise
const JOIN_MS = 900; // two drawings this close together may be one spell with a pause in it
const SMOOTH_MS = 50; // the speed is averaged over about this long
const LIVE_SPAN = 0.35; // rad across: the smallest shape noticed while the wand is still moving
const UPRIGHT = 0.82; // sin(55°): steeper than this, "up" on the drawing needs another reference

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v) => {
  const n = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
};

/**
 * The flat sheet a drawing is made on: the plane square to where the wand
 * points, with "right" and "up" as the caster sees them.
 *
 * Pointing roughly forward, up is simply up. Held upright like a torch (or
 * pointed at the floor) there is no up left, so the wand is read like a
 * joystick instead: tipping it away from the caster, towards the screen, is
 * up, and the caster's right is right.
 *
 * @param f unit vector the wand points along (world frame)
 * @param forward level unit vector from the caster to the screen, used only when upright
 */
export function sheetFor(f, forward = [1, 0, 0]) {
  if (Math.abs(f[2]) < UPRIGHT) {
    const right = unit(cross(f, [0, 0, 1]));
    return { f, right, up: cross(right, f), upright: false };
  }
  const side = cross(forward, [0, 0, 1]); // the caster's right
  const along = dot(side, f);
  const right = unit([side[0] - f[0] * along, side[1] - f[1] * along, side[2] - f[2] * along]);
  return { f, right, up: f[2] > 0 ? cross(f, right) : cross(right, f), upright: true };
}

/**
 * Where a pointing direction lands on the sheet, in radians from its centre:
 * [x right, y down], matching spell-shapes.js. The angle from the centre is
 * kept true, so a big sweep is not stretched at its edges.
 */
export function onSheet(sheet, d) {
  const x = dot(d, sheet.right), y = dot(d, sheet.up);
  const r = Math.hypot(x, y);
  if (r < 1e-9) return [0, 0];
  const angle = Math.atan2(r, dot(d, sheet.f));
  return [(x / r) * angle, -(y / r) * angle];
}

/**
 * Watches one wand's samples and reports each drawing.
 *
 *   onStart(sheet)            a drawing began
 *   onMove(point)             the tip moved: [x, y] on the drawing's sheet
 *   onEnd(drawing | null)     it ended; null if it was too small to be one
 *
 * A drawing is { points, dirs, sheet, ms, path, span, gripped, reason }.
 */
export class StrokeCatcher {
  constructor() {
    this.onStart = null;
    this.onMove = null;
    this.onEnd = null;
    this.drawing = false;
    this.speed = 0;
    this.pads = 0;
    this._lastT = 0;
    this._fastSince = 0;
    this._slowSince = 0;
    this._recent = []; // [t, dir] from just before a drawing starts
    this._forward = [1, 0, 0]; // level, from the caster to the screen
    this._dirs = [];
    this._times = [];
    this._sheet = null;
    this._startedAt = 0;
    this._grippedMs = 0;
    this._fullGrip = false; // all four pads were held at some point in this drawing
    this._releasedAt = 0;
  }

  /** The grip pads changed (a bit per pad). */
  setPads(mask) {
    const before = this.pads;
    this.pads = mask & 0x0f;
    if (this.pads === 0x0f) this._fullGrip = true;
    if (before && !this.pads) this._releasedAt = this._lastT;
    else if (this.pads) this._releasedAt = 0;
  }

  /** One sample from MotionTracker.onSample. */
  sample(t, q, tipSpeed, yawOffset = 0) {
    const dt = this._lastT ? Math.min(100, Math.max(0, t - this._lastT)) : 0;
    this._lastT = t;
    this.speed += (tipSpeed - this.speed) * (1 - Math.exp(-dt / SMOOTH_MS));
    const dir = tipOf(q);
    // q's world is turned by yawOffset to face the screen, so seen from q's world the screen is this way.
    this._forward = [Math.cos(yawOffset), -Math.sin(yawOffset), 0];

    if (!this.drawing) {
      this._recent.push([t, dir]);
      while (this._recent.length && t - this._recent[0][0] > PREROLL_MS) this._recent.shift();
      if (this.speed < START_SPEED) {
        this._fastSince = 0;
        return;
      }
      if (!this._fastSince) this._fastSince = t;
      if (t - this._fastSince < START_MS) return;
      this._begin();
      return;
    }

    // Keep a point whenever the tip has moved a third of a degree.
    const last = this._dirs[this._dirs.length - 1];
    if (dot(dir, last) < 0.999983) {
      this._dirs.push(dir);
      this._times.push(t);
      this.onMove?.(onSheet(this._sheet, dir));
    }
    if (this.pads & (this.pads - 1)) this._grippedMs += dt; // two or more pads

    if (this.speed < STOP_SPEED) {
      if (!this._slowSince) this._slowSince = t;
      if (t - this._slowSince >= PAUSE_MS) return this._finish(this._slowSince, 'pause');
    } else {
      this._slowSince = 0;
    }
    if (this._fullGrip && this._releasedAt && t - this._releasedAt >= 120) return this._finish(this._releasedAt, 'release');
    if (t - this._startedAt >= MAX_MS) return this._finish(t, 'long');
  }

  _begin() {
    this.drawing = true;
    this._startedAt = this._recent[0][0];
    this._dirs = [];
    this._times = [];
    for (const [time, d] of this._recent) {
      const prev = this._dirs[this._dirs.length - 1];
      if (!prev || dot(d, prev) < 0.999983) {
        this._dirs.push(d);
        this._times.push(time);
      }
    }
    this._recent = [];
    this._sheet = sheetFor(this._dirs[0], this._forward);
    this._slowSince = 0;
    this._grippedMs = 0;
    this._fullGrip = this.pads === 0x0f;
    this._releasedAt = 0;
    this.onStart?.(this._sheet);
    for (const d of this._dirs) this.onMove?.(onSheet(this._sheet, d));
  }

  /**
   * What has been drawn in the last `ms`, laid out like a finished drawing,
   * while the wand is still moving. Null when that is too little to judge.
   */
  peek(ms) {
    if (!this.drawing) return null;
    const from = this._lastT - ms;
    let i = this._times.length;
    while (i > 0 && this._times[i - 1] >= from) i--;
    if (this._dirs.length - i < 8) return null;
    return describe(this._dirs.slice(i), this._forward, this._lastT - this._times[i], 'peek', false);
  }

  /** Forget what has been drawn so far; the drawing carries on from here. */
  cut() {
    if (!this.drawing) return;
    this._dirs = this._dirs.slice(-1);
    this._times = this._times.slice(-1);
    this._startedAt = this._lastT;
    this._grippedMs = 0;
  }

  _finish(endT, reason) {
    this.drawing = false;
    this._fastSince = 0;
    this._slowSince = 0;
    // Leave out whatever was recorded after the tip had stopped.
    let n = this._dirs.length;
    while (n > 2 && this._times[n - 1] > endT) n--;
    const dirs = this._dirs.slice(0, n);
    const ms = endT - this._startedAt;
    const drawing = dirs.length >= 4 ? describe(dirs, this._forward, ms, reason, this._grippedMs / Math.max(1, ms) > 0.5) : null;
    this.onEnd?.(drawing && drawing.path >= MIN_PATH && drawing.span >= MIN_SPAN ? drawing : null);
  }
}

/** Lay recorded pointing directions out on a sheet centred on the drawing. */
function describe(dirs, forward, ms, reason, gripped) {
  const mid = unit(dirs.reduce((s, d) => [s[0] + d[0], s[1] + d[1], s[2] + d[2]], [0, 0, 0]));
  const sheet = sheetFor(mid, forward);
  const points = dirs.map((d) => onSheet(sheet, d));
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of points) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  return {
    points, dirs, sheet, forward: forward.slice(), ms, reason, gripped, at: performance.now(),
    path: pathLength(points),
    span: Math.max(x1 - x0, y1 - y0),
  };
}

/** Two drawings made one after the other, as one. */
export function joined(a, b) {
  return describe(a.dirs.concat(b.dirs), b.forward, a.ms + b.ms, b.reason, a.gripped || b.gripped);
}

export const closeEnough = (a, b) => a && b && b.at - b.ms - a.at < JOIN_MS;

// ---------- Judging ----------

/** How much is forgiven. "easy" is for small children; "strict" is close to the wand's own standard. */
export const EASE = {
  easy: { turn: 0.9, aimScore: 0.3, aimMargin: 0.14, freeScore: 0.5, liveScore: 0.55, nearly: 0.14 },
  normal: { turn: 0.6, aimScore: 0.36, aimMargin: 0.1, freeScore: 0.56, liveScore: 0.62, nearly: 0.2 },
  strict: { turn: 0.45, aimScore: 0.45, aimMargin: 0.06, freeScore: 0.62, liveScore: 0.7, nearly: 0.3 },
};

/**
 * Has a wand that is still moving just finished drawing the spell on the
 * card? Only the card's spell is looked for this way: a child waving in loops
 * should get the spell they were going for the moment its shape appears, but
 * should not set off every other spell on the way.
 *
 * @param peek from StrokeCatcher.peek
 * @returns { verdict: 'cast', key, name, score, aimed: true, points } or null
 */
export function judgeLive(peek, aim, ease = EASE.easy) {
  if (!peek || !aim || peek.span < LIVE_SPAN) return null;
  const maxTurn = peek.sheet.upright ? Math.PI : ease.turn;
  const found = findAtEnd(peek.points, aim, { maxTurn, minSpan: LIVE_SPAN });
  if (!found || found.score < ease.liveScore) return null;
  return { verdict: 'cast', key: found.key, name: found.name, score: found.score, aimed: true, points: found.points, match: found };
}

/**
 * Decide what a drawing was.
 *
 * @param drawing from StrokeCatcher
 * @param aim the spell on the practice card (a key), or null
 * @param ease one of EASE
 * @returns { verdict: 'cast' | 'nearly' | 'none', key, name, score, aimed, tip }
 *   - cast: it was `key`. `aimed` says whether that was the spell on the card.
 *   - nearly: it was close to the spell on the card; `tip` says what to change.
 *   - none: nothing recognisable.
 */
export function judge(drawing, aim, ease = EASE.easy) {
  // Held upright there is no dependable "up", so any way round is accepted.
  const maxTurn = drawing.sheet.upright ? Math.PI : ease.turn;
  const ranked = matchSpells(drawing.points, { maxTurn, favour: aim ? [aim] : [] });
  if (!ranked.length) return { verdict: 'none' };
  const best = ranked[0];
  const mine = aim ? ranked.find((r) => r.key === aim) : null;
  const slack = drawing.gripped ? 0.05 : 0; // a held grip says "I mean it"

  if (mine && mine.score >= ease.aimScore - slack && mine.total <= best.total + ease.aimMargin) {
    return { verdict: 'cast', key: mine.key, name: mine.name, score: mine.score, aimed: true, match: mine };
  }
  if (best.score >= ease.freeScore - slack) {
    return { verdict: 'cast', key: best.key, name: best.name, score: best.score, aimed: best.key === aim, match: best };
  }
  if (mine && mine.score >= ease.nearly) {
    return { verdict: 'nearly', key: mine.key, name: mine.name, score: mine.score, tip: tipFor(drawing, mine, ranked, ease), match: mine };
  }
  return { verdict: 'none', score: best.score, tip: drawing.reason === 'long' ? 'slow' : drawing.span < 0.3 ? 'bigger' : null };
}

/** The one thing most worth changing about a near miss. */
function tipFor(drawing, mine, ranked, ease) {
  if (drawing.span < 0.3) return 'bigger';
  if (mine.reversed) return 'start';
  if (drawing.reason === 'long') return 'slow';
  // Would it have passed if it could be turned any way round? Then it was tilted.
  if (!drawing.sheet.upright) {
    const free = matchSpells(drawing.points, { maxTurn: Math.PI, favour: [mine.key] }).find((r) => r.key === mine.key);
    if (free && free.score >= ease.aimScore && Math.abs(free.turn) > ease.turn) return 'tilt';
  }
  if (mine.trimStart + mine.trimEnd >= 0.3) return 'clean';
  return 'trace';
}
