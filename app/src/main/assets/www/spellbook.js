// spellbook.js — what to draw to cast a spell.
//
// The wand recognises a spell by the shape its tip draws while all four grip
// buttons are held. Nobody remembers sixty shapes, so the corner of the screen
// keeps showing one to try, and a spell that is cast shows the shape it was.
// The shapes are web-wand's (spell-shapes.js), drawn as the caster sees them.

import { SPELL_SHAPES } from './spell-shapes.js';

const SVG = 'http://www.w3.org/2000/svg';
let markerCount = 0;

/** Look up a shape by the name the wand reports ("wingardium leviosa", "Expecto_Patronum", …). */
export function shapeFor(name) {
  return SPELL_SHAPES[String(name).toLowerCase().replace(/[\s-]+/g, '_')] ?? null;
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

// Shown first, in this order: short strokes that are easy to land, then the
// rest of the book alphabetically.
const STARTERS = ['lumos', 'nox', 'incendio', 'aguamenti', 'wingardium_leviosa', 'alohomora', 'accio', 'protego', 'stupefy', 'expelliarmus', 'ascendio', 'reparo'];

/**
 * The corner card. It turns a page every few seconds; when somebody casts, it
 * shows what they cast for a while instead.
 *
 * @param root the card element (see #spellbook in index.html)
 */
export function startSpellbook(root, { pageMs = 9000, castMs = 6000 } = {}) {
  const art = root.querySelector('.spellbook-art');
  const title = root.querySelector('.spellbook-name');
  const note = root.querySelector('.spellbook-note');
  const order = [
    ...STARTERS.filter((k) => SPELL_SHAPES[k]),
    ...Object.keys(SPELL_SHAPES).filter((k) => !STARTERS.includes(k)).sort(),
  ];
  let page = -1;
  let timer = 0;

  function show(key, text, cast) {
    const shape = SPELL_SHAPES[key];
    if (!shape) return false;
    art.replaceChildren(renderShape(shape));
    title.textContent = shape.name;
    note.textContent = text;
    root.classList.toggle('cast', Boolean(cast));
    return true;
  }

  function turn() {
    page = (page + 1) % order.length;
    show(order[page], 'Hold all four grip buttons, draw, let go', false);
    clearTimeout(timer);
    timer = setTimeout(turn, pageMs);
  }

  turn();

  return {
    /** Somebody cast `name`: show its shape and who drew it, then go back to the book. */
    cast(name, who) {
      const key = String(name).toLowerCase().replace(/[\s-]+/g, '_');
      if (!show(key, who ? `Cast by ${who}` : 'Cast!', true)) return;
      clearTimeout(timer);
      timer = setTimeout(turn, castMs);
    },
    get size() { return order.length; },
  };
}
