// lessons.js — the practice card: one spell to try, how to draw it, and the
// caster's own drawing laid over it as they go.
//
// The spells come in an order a child can climb: a swipe, then a corner, then
// curves, then shapes with two parts. Getting one moves on to the next.

import { SPELL_SHAPES } from './spell-shapes.js';
import { fitToOutline, spellKey } from './spellmatch.js';

const SVG = 'http://www.w3.org/2000/svg';
let markerCount = 0;

/** Look up a shape by the name the wand reports ("wingardium leviosa", "Expecto_Patronum", …). */
export function shapeFor(name) {
  return SPELL_SHAPES[spellKey(name)] ?? null;
}

function el(tag, attrs = {}) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

/**
 * An <svg> of the gesture: a dot where it starts, an arrowhead where it ends.
 * The strokes draw themselves on whenever the element is (re)inserted.
 */
export function renderShape(shape) {
  const [, , w, h] = shape.box;
  const unit = Math.max(w, h) / 100; // so line widths look the same at any size
  const svg = el('svg', { viewBox: shape.box.join(' '), class: 'shape', role: 'img', 'aria-label': `${shape.name} gesture` });
  const id = `shape-arrow-${++markerCount}`;
  const marker = el('marker', { id, viewBox: '0 0 10 10', refX: '6', refY: '5', markerWidth: '4', markerHeight: '4', orient: 'auto-start-reverse' });
  marker.append(el('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: 'shape-arrow' }));
  const defs = el('defs');
  defs.append(marker);
  svg.append(defs);

  shape.strokes.forEach((d, i) => {
    svg.append(el('path', {
      d,
      class: 'shape-stroke',
      pathLength: '1',
      'stroke-width': (3.4 * unit).toFixed(2),
      'marker-end': `url(#${id})`,
      style: `--delay:${(i * 1.1).toFixed(1)}s`,
    }));
    const [sx, sy] = d.match(/-?\d+(\.\d+)?/g).slice(0, 2).map(Number);
    svg.append(el('circle', { cx: sx, cy: sy, r: (5 * unit).toFixed(2), class: 'shape-start' }));
  });
  return svg;
}

/**
 * The lessons, easiest first. `how` is shown on the card; `say` is spoken, so
 * it is written for the ear.
 */
export const LESSONS = [
  { key: 'protego', how: 'Swipe straight down', say: 'Swipe your wand straight down.' },
  { key: 'impedimenta', how: 'Swipe sideways', say: 'Swipe your wand sideways, from right to left.' },
  { key: 'lumos', how: 'Draw a mountain', say: 'Draw a mountain. Up, then down.' },
  { key: 'ventus', how: 'Draw a big V', say: 'Draw a big letter V. Down, then up.' },
  { key: 'expelliarmus', how: 'Across, then down', say: 'Go across, then straight down.' },
  { key: 'stupefy', how: 'Slide down, then across', say: 'Slide down to the left, then go across.' },
  { key: 'aguamenti', how: 'Draw a rainbow', say: 'Draw a rainbow, from left to right.' },
  { key: 'accio', how: 'A rainbow, the other way', say: 'Draw a rainbow the other way, from right to left.' },
  { key: 'reducto', how: 'Down, across, up', say: 'Go down, across, and up. Like a cup.' },
  { key: 'confringo', how: 'Draw a Z', say: 'Draw a letter Z.' },
  { key: 'wingardium_leviosa', how: 'A smile, then down', say: 'Draw a smile, then a long line down.' },
  { key: 'incendio', how: 'A mountain with a floor', say: 'Draw a mountain, then close the bottom.' },
  { key: 'ascendio', how: 'A loop, then up', say: 'Make a loop, then shoot straight up.' },
  { key: 'alohomora', how: 'A circle, then down', say: 'Draw a circle, then a line down the middle.' },
].filter((l) => SPELL_SHAPES[l.key]);

/** What to say about a near miss (see tipFor in caster.js). */
export const TIPS = {
  bigger: { show: 'Bigger!', say: 'Make it bigger. Really big!' },
  start: { show: 'Start at the dot', say: 'Start at the gold dot.' },
  slow: { show: 'Slower, then freeze', say: 'Slow down. Draw the shape, then freeze.' },
  tilt: { show: 'Keep it the right way up', say: 'Keep it the right way up, like the picture.' },
  clean: { show: 'Just the shape, then freeze', say: 'Just the shape. Then hold still.' },
  trace: { show: 'So close! Follow the line', say: 'So close! Follow the glowing line.' },
};

const MOVE_ON_MS = 75_000; // a spell nobody is getting makes way for the next one
const CHEER_MS = 3200; // how long a success stays on the card

/**
 * The card.
 *
 * @param root the card element (see #lesson in index.html)
 * @param onLesson called with the new lesson whenever the card turns to one
 */
export function startLessons(root, { onLesson = () => {} } = {}) {
  const art = root.querySelector('.lesson-art');
  const title = root.querySelector('.lesson-name');
  const how = root.querySelector('.lesson-how');
  const pips = root.querySelector('.lesson-pips');
  const inks = new Map(); // owner -> { line, colour, fade }
  let index = -1;
  let current = null; // the lesson on the card: one of LESSONS, or a spell somebody asked for
  let round = 0; // goes up every time the card changes
  let shape = null;
  let svg = null;
  let turnTimer = 0;
  let cheerTimer = 0;
  const done = new Set();

  pips.replaceChildren(...LESSONS.map(() => document.createElement('i')));

  function show(i) {
    index = ((i % LESSONS.length) + LESSONS.length) % LESSONS.length;
    present(LESSONS[index], false);
  }

  function present(lesson, asked) {
    current = lesson;
    round++;
    shape = SPELL_SHAPES[lesson.key];
    svg = renderShape(shape);
    // A spark that keeps running along the line, to show which way it goes.
    const unit = Math.max(shape.box[2], shape.box[3]) / 100;
    const spark = el('circle', { r: (3.2 * unit).toFixed(2), class: 'shape-spark' });
    const run = el('animateMotion', { dur: '2.6s', begin: '1.6s', repeatCount: 'indefinite', path: shape.strokes.join(' '), calcMode: 'paced' });
    spark.append(run);
    svg.append(spark, el('g', { class: 'ink' }));
    art.replaceChildren(svg);
    inks.clear();
    title.textContent = shape.name;
    how.textContent = lesson.how;
    root.classList.remove('won', 'nearly');
    [...pips.children].forEach((pip, k) => {
      pip.classList.toggle('done', done.has(k));
      pip.classList.toggle('now', lesson === LESSONS[k]);
    });
    clearTimeout(turnTimer);
    clearTimeout(cheerTimer);
    turnTimer = setTimeout(() => show(lesson === LESSONS[index] ? index + 1 : index), MOVE_ON_MS);
    onLesson(lesson, { asked });
  }

  /** A caster's line on the card, made on first use. */
  function inkFor(owner, colour) {
    let ink = inks.get(owner);
    if (!ink && svg) {
      const unit = Math.max(shape.box[2], shape.box[3]) / 100;
      const line = el('polyline', { class: 'ink-line', 'stroke-width': (2.6 * unit).toFixed(2) });
      line.style.stroke = colour;
      svg.querySelector('.ink').append(line);
      ink = { line, fade: 0 };
      inks.set(owner, ink);
    }
    return ink;
  }

  const plot = (ink, pts) => ink.line.setAttribute('points', pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' '));

  show(0);

  return {
    /** The spell on the card. */
    get lesson() { return current; },
    get aim() { return current.key; },
    /** Counts the cards shown, so a caster is rewarded once per card. */
    get round() { return round; },

    /**
     * Show a drawing in progress. The points are in radians on the caster's
     * sheet; they are fitted to the card, so any size of drawing fills it.
     */
    ink(owner, colour, points) {
      const ink = inkFor(owner, colour);
      if (!ink || points.length < 2) return;
      clearTimeout(ink.fade);
      ink.line.classList.remove('fading', 'good', 'off');
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const [x, y] of points) {
        x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      // A drawing that has only just begun is not blown up to fill the card.
      const span = Math.max(x1 - x0, y1 - y0, 0.5);
      const [bx, by, bw, bh] = shape.box;
      const k = (Math.min(bw, bh) * 0.62) / span;
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      plot(ink, points.map(([x, y]) => [bx + bw / 2 + (x - cx) * k, by + bh / 2 + (y - cy) * k]));
    },

    /**
     * A drawing is finished: lay it over the outline if it was (nearly) the
     * card's spell, colour it by how it went, and let it fade.
     */
    settle(owner, colour, points, verdict) {
      const ink = inkFor(owner, colour);
      if (!ink) return;
      if (verdict !== 'none') {
        const fitted = points && fitToOutline(points, current.key);
        if (fitted) plot(ink, fitted);
      }
      ink.line.classList.toggle('good', verdict === 'cast');
      ink.line.classList.toggle('off', verdict === 'none');
      ink.line.classList.add('fading');
      clearTimeout(ink.fade);
      ink.fade = setTimeout(() => ink.line.setAttribute('points', ''), 1600);
    },

    /** Somebody cast the card's spell: celebrate, then turn to the next. */
    won(who) {
      how.textContent = who ? `${who} did it!` : 'You did it!';
      if (root.classList.contains('won')) return; // already cheering: the card turns when it was going to
      const lesson = LESSONS.indexOf(current);
      if (lesson >= 0) {
        done.add(lesson);
        pips.children[lesson].classList.add('done');
      }
      root.classList.remove('nearly');
      root.classList.add('won');
      clearTimeout(turnTimer);
      clearTimeout(cheerTimer);
      cheerTimer = setTimeout(() => show(lesson >= 0 ? index + 1 : index), CHEER_MS);
    },

    /** A near miss: show what to change, briefly. */
    nearly(tip) {
      if (root.classList.contains('won')) return;
      how.textContent = TIPS[tip]?.show ?? TIPS.trace.show;
      root.classList.remove('nearly');
      void root.offsetWidth; // restart the wiggle
      root.classList.add('nearly');
      clearTimeout(cheerTimer);
      cheerTimer = setTimeout(() => {
        root.classList.remove('nearly');
        how.textContent = current.how;
      }, 3500);
    },

    /** Turn to the next (or previous) spell now; 0 shows the same one again. */
    skip(step = 1) {
      show(index + step);
    },

    /** Somebody asked for a spell by name: show it, whether or not it is one of the lessons. */
    request(key) {
      const wanted = spellKey(key);
      if (!SPELL_SHAPES[wanted]) return false;
      const i = LESSONS.findIndex((l) => l.key === wanted);
      if (i >= 0) {
        index = i;
        present(LESSONS[i], true);
      } else {
        present({ key: wanted, how: 'Follow the glowing line', say: 'Follow the glowing line. Start at the gold dot.' }, true);
      }
      return true;
    },
  };
}
