// pairing.js — whose hand is each wand in?
//
// A wand says how it is turning; the camera sees how every hand moves. The
// wand is in the hand that does the same thing at the same time. Three things
// are compared over the last few seconds: how fast (the wand's tip against the
// hand), up and down, and side to side. None of them needs the wand to be
// calibrated: which way a wand is facing does not change which way it turns.

import { tipOf } from './orientation.js';
import { forearm, handAt, handSeen, J } from './people.js';

const BIN_MS = 50;
const BINS = 128; // remembered per series: 6.4 s
const WINDOW = 80; // compared: 4 s
const LAGS = [-1, 0, 1, 2, 3, 4]; // the camera is behind the wand by up to this many bins
const FLIPPED = 0.1; // taken off a likeness that only works with the wand's ends swapped
const BUSY = 0.55; // rad/s: a wand turning less than this on average says nothing
const LONGEST_MS = 750; // between two looks at a hand; over longer it can have been anywhere
const REACH = 0.38; // metres of hand travel that go with a radian of wand

// In simulated waving a wand and the hand holding it come out at about 0.9, and
// a hand that has nothing to do with it nearly always below 0.5, or 0.6 when
// there are only three looks a second (several people on a Portal).
const SURE = 0.64; // likeness it takes to say a wand is in a hand...
const CLEAR = 0.12; // ...and by how much it must beat the next person's
const SWITCH = 0.18; // and to take it out of a hand it was thought to be in
const SWITCH_LOOKS = 5; // for this many looks running
// Children wave from the wrist, and then the hand does only part of what the
// wand does: no single moment is convincing, but the holder is still ahead of
// everybody else over several seconds.
const TRUST_S = 10; // seconds of waving that are weighed
const TRUST_FROM_S = 4; // and how many it takes to say anything
const TRUST = 0.35; // likeness over that time it takes to think a wand is a person's...
const AHEAD = 0.12; // ...and by how much they must be ahead of everybody else
const DOUBT = 0.25; // below this it is probably not theirs...
const DOUBT_LOOKS = 5; // ...if that goes on for this many looks

/** A value per 50 ms, by the clock. */
class Series {
  constructor(width) {
    this.width = width;
    this.v = new Float32Array(BINS * width);
    this.bin = new Int32Array(BINS).fill(-1);
    this.part = new Int32Array(BINS); // bins with the same number were measured in one go
  }

  set(bin, values, part = bin) {
    const i = ((bin % BINS) + BINS) % BINS;
    this.bin[i] = bin;
    this.part[i] = part;
    for (let c = 0; c < this.width; c++) this.v[i * this.width + c] = values[c];
  }

  has(bin) { return this.bin[((bin % BINS) + BINS) % BINS] === bin; }
  partOf(bin) { return this.part[((bin % BINS) + BINS) % BINS]; }
  get(bin, c) { return this.v[(((bin % BINS) + BINS) % BINS) * this.width + c]; }
}

/** What one wand has been doing: [tip speed, up, left], each rad/s. */
export class WandMotion {
  constructor() {
    this.series = new Series(3);
    this._bin = -1;
    this._sum = 0;
    this._n = 0;
    this._from = null; // where the tip pointed when this bin began
    this.lastAt = 0;
  }

  /** One sample from MotionTracker.onSample. */
  sample(t, q, tipSpeed) {
    const bin = Math.floor(t / BIN_MS);
    this.lastAt = t;
    if (bin !== this._bin) {
      const d = tipOf(q);
      if (this._from && this._n && bin - this._bin <= 4) {
        const f = this._from;
        const dt = ((bin - this._bin) * BIN_MS) / 1000;
        const level = Math.hypot(f[0], f[1]) || 1;
        const left = (-f[1] * (d[0] - f[0]) + f[0] * (d[1] - f[1])) / level / dt;
        const row = [this._sum / this._n, (d[2] - f[2]) / dt, left];
        for (let b = this._bin; b < bin; b++) this.series.set(b, row);
      }
      this._bin = bin;
      this._from = d;
      this._sum = 0;
      this._n = 0;
    }
    this._sum += tipSpeed;
    this._n++;
  }
}

/** What one hand has been doing, in the same terms, relative to its owner's shoulders. */
class HandMotion {
  constructor() {
    this.series = new Series(3);
    this.last = null;
  }

  take(t, p, side) {
    if (handSeen(p, side) < 0.35) {
      this.last = null;
      return;
    }
    const h = handAt(p, side);
    const a = J.shoulderL * 4, b = J.shoulderR * 4;
    // Leaving out the body's own movement also leaves out the camera's.
    const rel = [h[0] - (p[a] + p[b]) / 2, h[1] - (p[a + 1] + p[b + 1]) / 2];
    const arm = forearm(p, side);
    const prev = this.last;
    this.last = { t, rel, arm };
    if (!prev || t - prev.t > LONGEST_MS || t <= prev.t) return;
    const dt = (t - prev.t) / 1000;
    const right = (rel[0] - prev.rel[0]) / dt / REACH;
    const up = (rel[1] - prev.rel[1]) / dt / REACH;
    const turn = Math.hypot(arm[0] - prev.arm[0], arm[1] - prev.arm[1], arm[2] - prev.arm[2]) / dt;
    const row = [Math.hypot(right, up) + turn * 0.4, up, -right]; // the screen's left is their left
    for (let bin = Math.floor(prev.t / BIN_MS); bin < Math.floor(t / BIN_MS); bin++) this.series.set(bin, row, Math.floor(prev.t / BIN_MS));
  }
}

/** How alike two series are, -1..1, at the best small delay; null with too little to go on. */
export function likeness(wand, hand, now) {
  const end = Math.floor(now / BIN_MS) - LAGS[LAGS.length - 1] - 1;
  let best = null;
  for (const lag of LAGS) {
    const r = [0, 0, 0], moved = [0, 0, 0];
    let n = 0;
    for (let c = 0; c < 3; c++) {
      let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, k = 0;
      // Two looks at a hand say what it did on the whole in between, so that
      // is what the wand is asked for too: not every flick of it.
      let part = null, held = 0, y = 0, m = 0;
      const add = () => {
        if (!m) return;
        let x = held / m;
        if (c === 0) { x = Math.log1p(x); y = Math.log1p(y); }
        sx += x * m; sy += y * m; sxx += x * x * m; syy += y * y * m; sxy += x * y * m; k += m;
        held = m = 0;
      };
      for (let b = end - WINDOW; b < end; b++) {
        if (!wand.has(b - 1) || !wand.has(b) || !wand.has(b + 1) || !hand.has(b + lag)) continue;
        if (hand.partOf(b + lag) !== part) {
          add();
          part = hand.partOf(b + lag);
          y = hand.get(b + lag, c);
        }
        held += (wand.get(b - 1, c) + wand.get(b, c) + wand.get(b + 1, c)) / 3;
        m++;
      }
      add();
      if (k < WINDOW * 0.4) continue;
      n++;
      const vx = sxx - (sx * sx) / k, vy = syy - (sy * sy) / k;
      if (vx > 1e-6 && vy > 1e-6) r[c] = (sxy - (sx * sy) / k) / Math.sqrt(vx * vy);
      moved[c] = Math.sqrt(Math.max(0, vx));
    }
    if (n < 3) continue;
    // A wand going up and down says next to nothing about side to side, and the other way about.
    const upShare = Math.min(0.85, Math.max(0.15, moved[1] / (moved[1] + moved[2] || 1)));
    const upright = r[1] * 0.64 * upShare;
    let score = r[0] * 0.36 + upright + r[2] * 0.64 * (1 - upShare);
    // A wand whose tip is set to the wrong end goes down when the hand goes up.
    // It should still be matched, so that calibrate.js can find that out.
    score = Math.max(score, score - 2 * upright - FLIPPED);
    if (best === null || score > best) best = score;
  }
  return best;
}

export class Pairing {
  constructor() {
    this.hands = new Map(); // "person:side" -> HandMotion
    this.belief = new Map(); // "wand|person:side" -> smoothed likeness
    this.held = new Map(); // wand id -> { person, side, sure }
    this.rival = new Map(); // wand id -> { key, looks }
    this.trust = new Map(); // "wand|person" -> { v, secs }: likeness of their better hand, over seconds of waving
    this.matchedAt = 0;
    this.doubts = new Map(); // wand id -> looks the only person in view has moved nothing like it
  }

  /** A person was just seen: note what their hands did. */
  watch(person) {
    const { t, p } = person.last;
    for (const side of ['L', 'R']) {
      const key = `${person.id}:${side}`;
      let hand = this.hands.get(key);
      if (!hand) this.hands.set(key, hand = new HandMotion());
      hand.take(t, p, side);
    }
  }

  /**
   * Work out who holds what. Call a few times a second.
   * @param wands [{ id, motion: WandMotion }] the wands in somebody's hand
   * @param people from People.list
   * @param away from People.away: what is known of their hands is kept until they are back
   * @returns this.held
   */
  match(wands, people, now, away = []) {
    const handsOf = (some) => new Set(some.flatMap((p) => [`${p.id}:L`, `${p.id}:R`]));
    const here = handsOf(people), alive = handsOf([...people, ...away]);
    for (const key of this.hands.keys()) if (!alive.has(key)) this.hands.delete(key);
    const ids = new Set(wands.map((w) => w.id));
    for (const key of this.belief.keys()) {
      const [wand, hand] = key.split('|');
      if (!ids.has(wand) || !alive.has(hand)) this.belief.delete(key);
    }
    for (const [wand, h] of this.held) if (!ids.has(wand) || !here.has(`${h.person}:${h.side}`)) this.held.delete(wand);

    const dt = Math.min(0.5, Math.max(0, (now - this.matchedAt) / 1000));
    this.matchedAt = now;
    const known = new Set([...people, ...away].map((p) => String(p.id)));
    for (const key of this.trust.keys()) {
      const [wand, person] = key.split('|');
      if (!ids.has(wand) || !known.has(person)) this.trust.delete(key);
    }
    const trustOf = (wand, person) => {
      const x = this.trust.get(`${wand}|${person}`);
      return x && x.secs >= TRUST_FROM_S ? x.v : null;
    };

    const offers = [];
    for (const { id, motion } of wands) {
      let busy = 0;
      const end = Math.floor(now / BIN_MS) - 2;
      for (let b = end - 30; b < end; b++) if (motion.series.has(b)) busy += motion.series.get(b, 0) / 30;
      for (const person of people) {
        let best = null;
        for (const side of ['L', 'R']) {
          const key = `${id}|${person.id}:${side}`;
          let b = this.belief.get(key);
          const like = busy > BUSY ? likeness(motion.series, this.hands.get(`${person.id}:${side}`)?.series ?? EMPTY, now) : null;
          if (like !== null) {
            best = Math.max(best ?? -1, like);
            const k = 0.14 + 0.2 * Math.min(1, busy / 2.5);
            b = b === undefined ? like * 0.6 : b + (like - b) * k;
            this.belief.set(key, b);
          }
          offers.push({ wand: id, person: person.id, side, key: `${person.id}:${side}`, like: b ?? null, fresh: like !== null });
        }
        if (best !== null) {
          const x = this.trust.get(`${id}|${person.id}`) ?? { v: 0, secs: 0 };
          x.secs = Math.min(TRUST_S, x.secs + dt);
          x.v += (best - x.v) * Math.min(1, dt / Math.max(dt, x.secs));
          this.trust.set(`${id}|${person.id}`, x);
        }
      }
    }
    offers.sort((a, b) => (b.like ?? -9) - (a.like ?? -9));

    const taken = new Set(); // people with a wand already: one costume each
    // Wands already placed stay put unless another hand is clearly better, for a while.
    for (const [wand, h] of [...this.held]) {
      const mine = offers.filter((o) => o.wand === wand);
      const current = mine.find((o) => o.key === `${h.person}:${h.side}`);
      const top = mine.find((o) => o.like !== null && !this._heldByOther(o.person, wand));
      const better = top && current && top.key !== current.key && top.like > SURE * 0.8 && top.like > (current.like ?? 0) + SWITCH;
      if (better) {
        const r = this.rival.get(wand);
        const looks = r?.key === top.key ? r.looks + 1 : 1;
        this.rival.set(wand, { key: top.key, looks });
        if (looks >= (h.sure ? SWITCH_LOOKS : 1)) { // a guess is given up at once
          this.held.set(wand, { person: top.person, side: top.side, sure: true });
          this.rival.delete(wand);
        }
      } else {
        this.rival.delete(wand);
        if (current?.like > SURE) h.sure = true;
      }
      const now_ = this.held.get(wand);
      if (!now_.sure && current && current.like === null) now_.side = this._likelyHand(people.find((p) => p.id === now_.person), now_.side, now);
      // Moving nothing like the wand: somebody out of view has it. (Only while
      // the wand is busy: a wand held still says nothing either way.)
      const trust = trustOf(wand, now_.person);
      const busy = mine.some((o) => o.fresh);
      const doubted = this.doubts.get(wand) ?? 0;
      const doubt = trust === null || trust >= DOUBT ? 0 : busy ? doubted + 1 : doubted;
      this.doubts.set(wand, doubt);
      if (doubt >= DOUBT_LOOKS) this.held.delete(wand);
      else taken.add(now_.person);
    }
    // The rest: the likeliest pairs first.
    for (const o of offers) {
      if (this.held.has(o.wand) || taken.has(o.person) || o.like === null || o.like < SURE) continue;
      const next = offers.find((x) => x.wand === o.wand && x.person !== o.person && !taken.has(x.person) && x.like !== null);
      if (next && o.like - next.like < CLEAR) continue;
      this.held.set(o.wand, { person: o.person, side: o.side, sure: true });
      this.doubts.delete(o.wand);
      taken.add(o.person);
    }
    // Then whoever has been most like the wand for a while: a guess, given up
    // at once for a better one. People who were here a moment ago count too:
    // while one of them is missing, their wand does not go to somebody else.
    for (const { id } of wands) {
      if (this.held.has(id)) continue;
      const free = people.filter((p) => !taken.has(p.id));
      const ranks = [...free, ...away].map((p) => ({ p, trust: trustOf(id, p.id) })).filter((x) => x.trust !== null).sort((a, b) => b.trust - a.trust);
      let person = null;
      if (ranks.length) {
        if (ranks[0].trust >= TRUST && ranks[0].trust - (ranks[1]?.trust ?? 0) >= AHEAD && free.includes(ranks[0].p)) person = ranks[0].p;
      } else if (free.length === 1 && !away.length && wands.filter((w) => !this.held.has(w.id)).length === 1) {
        person = free[0]; // nothing to go by yet, and nobody else it could be
      }
      if (!person) continue;
      const mine = offers.filter((o) => o.wand === id && o.person === person.id && o.like !== null);
      this.held.set(id, { person: person.id, side: mine.length ? mine[0].side : this._likelyHand(person, null, now), sure: false });
      this.doubts.delete(id);
      taken.add(person.id);
    }
    return this.held;
  }

  _heldByOther(person, wand) {
    for (const [w, h] of this.held) if (w !== wand && h.person === person) return true;
    return false;
  }

  /** With nothing to compare yet: the hand that is moving, or if neither is, the one held higher. */
  _likelyHand(person, before, now) {
    const end = Math.floor(now / BIN_MS);
    const [left, right] = ['L', 'R'].map((side) => {
      const s = this.hands.get(`${person.id}:${side}`)?.series;
      let sum = 0;
      for (let b = end - 40; s && b < end; b++) if (s.has(b)) sum += s.get(b, 0) / 40;
      return sum;
    });
    if (Math.max(left, right) > 0.25 && Math.max(left, right) > 1.7 * Math.min(left, right)) return left > right ? 'L' : 'R';
    if (before) return before;
    const { p } = person.last;
    return handAt(p, 'L')[1] > handAt(p, 'R')[1] ? 'L' : 'R';
  }

  /** How alike a wand and each hand are, for the debug panel. */
  likes(wand) {
    return [...this.belief].filter(([k]) => k.startsWith(`${wand}|`)).map(([k, v]) => [k.split('|')[1], v]);
  }

  drop(wand) {
    this.held.delete(wand);
    this.doubts.delete(wand);
    this.rival.delete(wand);
  }
}

const EMPTY = new Series(3);
