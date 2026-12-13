// spellmatch.js — which spell is this drawing?
//
// The wand has its own recogniser, but it only listens while all four grip
// pads are held, and small hands do not hold all four. This one runs in the
// page on the path the tip drew, however the wand was gripped, and it is
// built to forgive: a drawing may be any size, tilted, squashed, started with
// a wind-up or finished with an overshoot, and still be the spell it was
// meant to be.
//
// Method: both paths are resampled to the same number of points by length,
// centred and scaled to the same spread, turned to line up (within a limit),
// and compared with dynamic time warping, which lets one path run ahead of
// the other where the proportions differ.

import { SPELL_SHAPES } from './spell-shapes.js';

const N = 40; // points per path
/** Settings the test page sweeps; the values here are the ones it settled on. */
export const tuning = {
  band: 6, // how far one path may run ahead of the other, in points
  heading: 0.35, // weight of "going the same way" against "being in the same place"
  zero: 0.55, // a distance this large scores 0
  shortlist: 12, // spells that get the slower wind-up/overshoot search
};

// ---------- Geometry ----------

/** An SVG path of absolute M, L, Q and C commands, as [x, y] points. */
export function flattenPath(d) {
  const tokens = d.match(/[MLQC]|-?\d+(?:\.\d+)?/g) || [];
  const out = [];
  let cmd = 'M';
  let i = 0;
  let x = 0, y = 0;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/[MLQC]/.test(tokens[i])) cmd = tokens[i++];
    if (cmd === 'M' || cmd === 'L') {
      x = num(); y = num();
      out.push([x, y]);
      if (cmd === 'M') cmd = 'L';
    } else if (cmd === 'Q') {
      const cx = num(), cy = num(), ex = num(), ey = num();
      for (let k = 1; k <= 8; k++) {
        const t = k / 8, u = 1 - t;
        out.push([u * u * x + 2 * u * t * cx + t * t * ex, u * u * y + 2 * u * t * cy + t * t * ey]);
      }
      x = ex; y = ey;
    } else {
      const ax = num(), ay = num(), bx = num(), by = num(), ex = num(), ey = num();
      for (let k = 1; k <= 10; k++) {
        const t = k / 10, u = 1 - t;
        out.push([
          u * u * u * x + 3 * u * u * t * ax + 3 * u * t * t * bx + t * t * t * ex,
          u * u * u * y + 3 * u * u * t * ay + 3 * u * t * t * by + t * t * t * ey,
        ]);
      }
      x = ex; y = ey;
    }
  }
  return out;
}

/** Length of a polyline. */
export function pathLength(pts) {
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return len;
}

/** The part of a polyline between two fractions of its length. */
function slice(pts, from, to) {
  if (from <= 0 && to >= 1) return pts;
  const total = pathLength(pts);
  const a = from * total, b = to * total;
  const out = [];
  let run = 0;
  for (let i = 1; i < pts.length; i++) {
    const seg = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    const start = run, end = run + seg;
    run = end;
    if (end < a || seg === 0) continue;
    if (start > b) break;
    const at = (d) => {
      const f = (d - start) / seg;
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f];
    };
    if (!out.length) out.push(at(Math.max(a, start)));
    out.push(at(Math.min(b, end)));
  }
  return out.length >= 2 ? out : pts;
}

/** n points spaced evenly along a polyline, as { xs, ys }. */
function resample(pts, n) {
  const xs = new Float64Array(n), ys = new Float64Array(n);
  const total = pathLength(pts);
  if (!total) {
    xs.fill(pts[0][0]); ys.fill(pts[0][1]);
    return { xs, ys };
  }
  const step = total / (n - 1);
  let run = 0, k = 1;
  xs[0] = pts[0][0]; ys[0] = pts[0][1];
  for (let i = 1; i < pts.length && k < n; i++) {
    const seg = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    while (k < n && run + seg >= k * step - 1e-9) {
      const f = seg ? (k * step - run) / seg : 0;
      xs[k] = pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f;
      ys[k] = pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f;
      k++;
    }
    run += seg;
  }
  for (; k < n; k++) { xs[k] = pts[pts.length - 1][0]; ys[k] = pts[pts.length - 1][1]; }
  return { xs, ys };
}

/** Centre on the middle of the points and scale to a spread of 1, in place. */
function normalise(p) {
  const n = p.xs.length;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += p.xs[i]; my += p.ys[i]; }
  mx /= n; my /= n;
  let ss = 0;
  for (let i = 0; i < n; i++) {
    p.xs[i] -= mx; p.ys[i] -= my;
    ss += p.xs[i] * p.xs[i] + p.ys[i] * p.ys[i];
  }
  const k = 1 / (Math.sqrt(ss / n) || 1);
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) {
    p.xs[i] *= k; p.ys[i] *= k;
    sx += p.xs[i] * p.xs[i]; sy += p.ys[i] * p.ys[i];
  }
  p.sx = Math.sqrt(sx / n);
  p.sy = Math.sqrt(sy / n);
  return p;
}

/** Which way a path is heading at each point, as unit vectors written into hx, hy. */
function headings(xs, ys, hx, hy) {
  const n = xs.length;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
    const dx = xs[b] - xs[a], dy = ys[b] - ys[a];
    const len = Math.hypot(dx, dy) || 1;
    hx[i] = dx / len; hy[i] = dy / len;
  }
}

const prepared = (pts) => normalise(resample(pts, N));

// ---------- Templates ----------

const TEMPLATES = Object.entries(SPELL_SHAPES).map(([key, shape]) => {
  const pts = flattenPath(shape.strokes.join(' '));
  const t = { key, name: shape.name, pts, ...prepared(pts), hx: new Float64Array(N), hy: new Float64Array(N) };
  headings(t.xs, t.ys, t.hx, t.hy);
  return t;
});
const BY_KEY = new Map(TEMPLATES.map((t) => [t.key, t]));

export const spellKey = (name) => String(name).toLowerCase().replace(/[\s-]+/g, '_');
export const spellName = (key) => BY_KEY.get(key)?.name ?? key;
/** A spell's outline as points, in the shape's own coordinates. */
export const spellOutline = (key) => BY_KEY.get(spellKey(key))?.pts ?? null;

// ---------- Comparing ----------

const row0 = new Float64Array(N + 1);
const row1 = new Float64Array(N + 1);
const rx = new Float64Array(N);
const ry = new Float64Array(N);
const rhx = new Float64Array(N);
const rhy = new Float64Array(N);

/**
 * Mean cost between the turned drawing (rx, ry, rhx, rhy) and a template along
 * their best warping. A step costs the gap between the two points plus a
 * charge for heading different ways there.
 */
function warpDistance(t) {
  const band = tuning.band, w = tuning.heading;
  let prev = row0, cur = row1;
  prev.fill(Infinity);
  prev[0] = 0;
  for (let i = 1; i <= N; i++) {
    cur.fill(Infinity);
    const lo = Math.max(1, i - band), hi = Math.min(N, i + band);
    const x = rx[i - 1], y = ry[i - 1], hx = rhx[i - 1], hy = rhy[i - 1];
    for (let j = lo; j <= hi; j++) {
      const best = Math.min(prev[j], cur[j - 1], prev[j - 1]);
      cur[j] = best + Math.hypot(x - t.xs[j - 1], y - t.ys[j - 1]) + w * (1 - hx * t.hx[j - 1] - hy * t.hy[j - 1]);
    }
    const swap = prev; prev = cur; cur = swap;
  }
  return prev[N] / N;
}

/**
 * How far a drawing is from a template once it has been turned (by at most
 * maxTurn) and stretched a little to suit it. Returns { dist, turn }.
 */
function compare(c, t, maxTurn) {
  // The turn that lines the two up best, point for point.
  let a = 0, b = 0;
  for (let i = 0; i < N; i++) {
    a += c.xs[i] * t.xs[i] + c.ys[i] * t.ys[i];
    b += c.xs[i] * t.ys[i] - c.ys[i] * t.xs[i];
  }
  const turn = Math.max(-maxTurn, Math.min(maxTurn, Math.atan2(b, a)));
  const cos = Math.cos(turn), sin = Math.sin(turn);
  let sx = 0, sy = 0;
  for (let i = 0; i < N; i++) {
    rx[i] = c.xs[i] * cos - c.ys[i] * sin;
    ry[i] = c.xs[i] * sin + c.ys[i] * cos;
    sx += rx[i] * rx[i]; sy += ry[i] * ry[i];
  }
  // Children squash and stretch: move the proportions part of the way to the template's.
  sx = Math.sqrt(sx / N) || 1e-6; sy = Math.sqrt(sy / N) || 1e-6;
  const fx = Math.max(0.7, Math.min(1.43, Math.pow(t.sx / sx, 0.6)));
  const fy = Math.max(0.7, Math.min(1.43, Math.pow(t.sy / sy, 0.6)));
  let ss = 0;
  for (let i = 0; i < N; i++) {
    rx[i] *= fx; ry[i] *= fy;
    ss += rx[i] * rx[i] + ry[i] * ry[i];
  }
  const k = 1 / (Math.sqrt(ss / N) || 1);
  for (let i = 0; i < N; i++) { rx[i] *= k; ry[i] *= k; }
  headings(rx, ry, rhx, rhy);
  return { dist: warpDistance(t), turn };
}

const TRIMS = [];
for (const start of [0, 0.1, 0.2, 0.3]) for (const end of [0, 0.1, 0.2]) if (start || end) TRIMS.push([start, end]);

/**
 * Rank every spell against a drawing.
 *
 * @param points [x, y] pairs as the caster sees them (x right, y down), any units
 * @param maxTurn how far the drawing may be tilted, radians (Math.PI = any way up)
 * @param favour spell keys that always get the full search (the one being practised)
 * @returns [{ key, name, score 0..1, dist, turn, reversed, trimStart, trimEnd }], best first
 */
export function matchSpells(points, { maxTurn = 0.6, favour = [] } = {}) {
  if (!points || points.length < 4 || pathLength(points) === 0) return [];
  const best = new Map();
  const backwards = points.slice().reverse();
  const consider = (templates, reversed, trimStart, trimEnd) => {
    // A wind-up comes before the shape and an overshoot after it, whichever way it was drawn.
    const c = prepared(slice(reversed ? backwards : points, trimStart, 1 - trimEnd));
    const handicap = 0.25 * (trimStart + trimEnd) + (reversed ? 0.07 : 0);
    for (const t of templates) {
      const { dist, turn } = compare(c, t, maxTurn);
      const total = dist + handicap + 0.03 * Math.abs(turn);
      const had = best.get(t.key);
      if (!had || total < had.total) best.set(t.key, { key: t.key, name: t.name, total, dist, turn, reversed, trimStart, trimEnd });
    }
  };
  // Every spell against the whole drawing, both ways round...
  consider(TEMPLATES, false, 0, 0);
  consider(TEMPLATES, true, 0, 0);
  // ...then the likeliest few again with a wind-up or an overshoot cut off.
  const short = [...best.values()].sort((p, q) => p.total - q.total).slice(0, tuning.shortlist).map((r) => BY_KEY.get(r.key));
  for (const key of favour) {
    const t = BY_KEY.get(spellKey(key));
    if (t && !short.includes(t)) short.push(t);
  }
  for (const [start, end] of TRIMS) {
    consider(short, false, start, end);
    consider(short, true, start, end);
  }
  return [...best.values()]
    .map((r) => ({ ...r, score: Math.max(0, 1 - r.total / tuning.zero) }))
    .sort((p, q) => q.score - p.score);
}

/**
 * Does a drawing that is still going on end with this spell? Children wave a
 * wand in big loops without stopping; when the shape they were shown turns up
 * at the end of what they have drawn so far, this finds where it began.
 *
 * @param minSpan the smallest stretch worth looking at, in the drawing's units
 * @returns { key, name, score, total, turn, from, to, points } (from/to as fractions of the path), or null
 */
export function findAtEnd(points, key, { maxTurn = 0.6, minSpan = 0 } = {}) {
  const t = BY_KEY.get(spellKey(key));
  if (!t || !points || points.length < 6) return null;
  // Lay the whole path out once at even spacing; every stretch tried below is
  // then a run of these, which keeps this cheap enough to do several times a
  // second for every wand that is moving.
  const STEPS = 16, PER = 6;
  const even = resample(points, STEPS * PER + 1);
  const run = (i, j) => {
    const part = [];
    for (let k = i * PER; k <= j * PER; k++) part.push([even.xs[k], even.ys[k]]);
    return part;
  };
  let best = null;
  // The shape may have ended a moment ago (a little overshoot), and may have begun anywhere.
  for (let j = STEPS; j >= STEPS - 1; j--) {
    for (let i = 0; i < j - 1; i++) {
      const part = run(i, j);
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const [x, y] of part) {
        x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      if (Math.max(x1 - x0, y1 - y0) < minSpan) continue;
      const { dist, turn } = compare(prepared(part), t, maxTurn);
      const total = dist + 0.03 * Math.abs(turn) + 0.01 * (STEPS - j);
      if (!best || total < best.total) best = { key: t.key, name: t.name, total, turn, from: i / STEPS, to: j / STEPS, points: part };
    }
  }
  if (best) best.score = Math.max(0, 1 - best.total / tuning.zero);
  return best;
}

/**
 * A drawing laid over a spell's outline: the drawing's points moved and
 * scaled (not turned) to sit where the outline sits, in the shape's own
 * coordinates. For showing a caster how close they came.
 */
export function fitToOutline(points, key) {
  const t = BY_KEY.get(spellKey(key));
  if (!t || points.length < 2) return null;
  const centre = (pts) => {
    const r = resample(pts, N);
    let mx = 0, my = 0;
    for (let i = 0; i < N; i++) { mx += r.xs[i]; my += r.ys[i]; }
    mx /= N; my /= N;
    let ss = 0;
    for (let i = 0; i < N; i++) ss += (r.xs[i] - mx) ** 2 + (r.ys[i] - my) ** 2;
    return { mx, my, spread: Math.sqrt(ss / N) || 1 };
  };
  const a = centre(points), b = centre(t.pts);
  const k = b.spread / a.spread;
  return points.map(([x, y]) => [b.mx + (x - a.mx) * k, b.my + (y - a.my) * k]);
}
