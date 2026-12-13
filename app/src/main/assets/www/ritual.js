// ritual.js — "Wands up!": everybody holds their wand the same way for a
// moment, and the circle takes its bearings from that.
//
// It settles two things nothing inside a wand can know.
//
//  1. Which end is the tip. Everyone points at the ceiling; the sensor axis
//     that then points up is the tip. The wands are all built alike, so this
//     is one setting, and the wands vote on it: one wand left dangling at
//     somebody's side (which looks exactly like a wand pointing up with the
//     other end as its tip) cannot outvote the ones held up properly, and a
//     wand has to be held very straight, for longer, to vote against the
//     setting already in use.
//  2. Where the screen is. Everyone then points at the screen, and that
//     heading becomes "straight ahead" for each wand.
//
// It runs by itself the first time a real wand joins a circle whose tip
// setting has never been checked, and again whenever somebody taps the
// "Wands up!" button, presses Up on a remote, or says "wands ready".

import { eulerOf } from './orientation.js';
import { alignment, setTip, tipSource } from './tracker.js';

const NEAR_UP = 0.84; // cos 33°: pointing at the ceiling, give or take
const SURE_UP = 0.9; // cos 26°: what it takes to vote against the setting in use
const HOLD_MS = 450; // how long a wand is held there to count
const DOUBT_HOLD_MS = 1200; // ...and to vote against the setting in use
const STEADY = 1.2; // rad/s: slower than this is "holding it there"
const LEVEL = 0.6; // rad (35°): pointing at the screen, give or take
const UP_MS = 14_000; // nobody is made to wait longer than this for the ceiling...
const AIM_MS = 9000; // ...or this for the screen
const AFTER_FIRST_MS = 5000; // once one wand is there, the others have this long
const REMIND_MS = 6000;

const SVG = 'http://www.w3.org/2000/svg';

function el(tag, attrs = {}, children = []) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

/** A wand that swings up to the ceiling (or level, at a little screen), over and over. */
function picture(phase) {
  const wand = el('g', {}, [
    el('line', { x1: 0, y1: 0, x2: 0, y2: -62, class: 'ritual-wand' }),
    el('line', { x1: 0, y1: 6, x2: 0, y2: -14, class: 'ritual-handle' }),
    el('circle', { cx: 0, cy: -64, r: 5, class: 'ritual-tip' }),
  ]);
  const from = phase === 'up' ? '70 0 0' : '0 0 0';
  const to = phase === 'up' ? '0 0 0' : '78 0 0';
  wand.append(el('animateTransform', {
    attributeName: 'transform', type: 'rotate', dur: '2.2s', repeatCount: 'indefinite',
    values: `${from}; ${to}; ${to}; ${from}`, keyTimes: '0; 0.4; 0.85; 1', calcMode: 'spline',
    keySplines: '0.3 0 0.2 1; 0 0 1 1; 0.4 0 0.6 1',
  }));
  const hand = el('g', { transform: 'translate(-22 34)' }, [wand]);
  const extras = phase === 'up'
    ? [el('path', { d: 'M -22 -62 l -9 12 h 6 v 12 h 6 v -12 h 6 z', class: 'ritual-arrow' }),
      el('path', { d: 'M 30 -50 l 3 7 7 3 -7 3 -3 7 -3 -7 -7 -3 7 -3 z', class: 'ritual-star' }),
      el('path', { d: 'M -52 -30 l 2 5 5 2 -5 2 -2 5 -2 -5 -5 -2 5 -2 z', class: 'ritual-star' })]
    : [el('rect', { x: 46, y: -4, width: 30, height: 44, rx: 4, class: 'ritual-screen' }),
      el('path', { d: 'M 61 8 l 2.5 6 6 2.5 -6 2.5 -2.5 6 -2.5 -6 -6 -2.5 6 -2.5 z', class: 'ritual-star' })];
  return el('svg', { viewBox: '-80 -80 160 160', class: 'ritual-svg', role: 'img' }, [...extras, hand]);
}

/**
 * @param root the card element (#ritual in index.html)
 * @param wands returns the players who take part: each has { tracker, tag }
 * @param say voice.js's say
 * @param chime sounds.js's chime
 * @param onLock(player, phase) a wand got there
 * @param onPhase(phase) it moved on to 'up', 'aim' or null (over)
 * @param onEnd({ tip, changed, votes }) it is over
 */
export function startRitual(root, { wands, say, chime, onLock = () => {}, onPhase = () => {}, onEnd = () => {} }) {
  const art = root.querySelector('.ritual-art');
  const title = root.querySelector('.ritual-title');
  const how = root.querySelector('.ritual-how');
  let phase = null; // 'up' | 'aim' | null
  let waiting = new Map(); // player -> { axis, since }
  let votes = new Map(); // player -> the axis that pointed up
  let deadline = 0;
  let remindAt = 0;
  let changed = false;
  let last = { at: 0, tip: null, changed: false, votes: 0 };

  function show(next) {
    phase = next;
    document.body.classList.toggle('ritual', Boolean(next));
    for (const p of wands()) p.tag.classList.remove('ready');
    onPhase(next);
    if (!next) return;
    art.replaceChildren(picture(next));
    title.textContent = next === 'up' ? 'Wands up!' : 'Now the screen!';
    how.textContent = next === 'up' ? 'Point at the ceiling' : 'Point at the screen';
  }

  function enter(next, now) {
    show(next);
    waiting = new Map(wands().map((p) => [p, { axis: null, since: now }]));
    deadline = now + (next === 'up' ? UP_MS : AIM_MS);
    remindAt = now + REMIND_MS;
    chime('page');
    say(next === 'up' ? 'Wands up! Point your wand at the ceiling.' : 'Now point your wand at the screen.', { now: true });
  }

  function got(player, now) {
    waiting.delete(player);
    player.tag.classList.add('ready');
    chime('lock');
    onLock(player, phase);
    deadline = Math.min(deadline, now + AFTER_FIRST_MS);
  }

  /** Which way is this wand pointing up, if it is being held up at all? */
  function heldUp(tracker) {
    const u = tracker.rawUp;
    const g = Math.hypot(u[0], u[1], u[2]);
    if (!tracker.live || g < 0.8 || g > 1.2 || tracker.steady > STEADY) return null;
    const i = Math.abs(u[0]) > Math.abs(u[1]) ? 0 : 1; // x or y; see TIP_CANDIDATES
    const axis = (u[i] > 0 ? '+' : '-') + 'xy'[i];
    const agrees = axis === alignment().tip;
    return Math.abs(u[i]) / g >= (agrees ? NEAR_UP : SURE_UP) ? { axis, hold: agrees ? HOLD_MS : DOUBT_HOLD_MS } : null;
  }

  function count() {
    const tally = new Map();
    for (const axis of votes.values()) tally.set(axis, (tally.get(axis) || 0) + 1);
    const inUse = alignment().tip;
    let winner = inUse;
    let most = tally.get(inUse) || 0;
    for (const [axis, n] of tally) if (n > most) { winner = axis; most = n; }
    if (votes.size) changed = setTip(winner);
  }

  function finish() {
    last = { at: performance.now(), tip: alignment().tip, changed, votes: votes.size };
    show(null);
    onEnd(last);
  }

  return {
    get active() { return phase !== null; },
    get phase() { return phase; },
    /** What the last one found, for the debug panel. */
    get last() { return last; },

    /** Start it (again). Does nothing with no wand to hold up. */
    begin() {
      if (!wands().length) return false;
      votes = new Map();
      changed = false;
      enter(tipSource() === 'url' ? 'aim' : 'up', performance.now());
      return true;
    },

    /** A wand arrived while it was running. */
    join(player) {
      if (phase && !waiting.has(player) && !votes.has(player)) waiting.set(player, { axis: null, since: performance.now() });
    },

    leave(player) {
      waiting.delete(player);
      votes.delete(player);
    },

    /** Call every frame. */
    tick(now = performance.now()) {
      if (!phase) return;
      for (const [player, w] of waiting) {
        const t = player.tracker;
        if (phase === 'up') {
          const up = heldUp(t);
          if (!up || up.axis !== w.axis) {
            w.axis = up ? up.axis : null;
            w.since = now;
          } else if (now - w.since >= up.hold) {
            votes.set(player, up.axis);
            got(player, now);
          }
        } else {
          const level = t.live && t.filter.ready && t.steady < STEADY && Math.abs(eulerOf(t.filter.q).pitch) < LEVEL;
          if (!level) w.since = now;
          else if (now - w.since >= HOLD_MS) {
            t.recenter();
            got(player, now);
          }
        }
      }
      if (waiting.size && now < deadline) {
        if (now >= remindAt) {
          remindAt = now + REMIND_MS;
          say(phase === 'up' ? 'Point your wand straight up, and hold it still.' : 'Point at the screen, and hold it still.');
        }
        return;
      }
      if (phase === 'up' && votes.size) {
        count();
        enter('aim', now);
      } else {
        finish(); // also when nobody held a wand up: there is no one to point at the screen either
      }
    },
  };
}
