// sounds.js — a few chimes, made on the spot, and the way out for recorded speech.
//
// A child who cannot read the screen still hears at once whether the wand did
// something: a sparkle for a spell, a fanfare for the one on the card, two
// soft notes for "nearly".

const params = new URLSearchParams(location.search);
const muted = params.get('sound') === 'off'; // no chimes; the voices have their own switch

let ctx = null;
let out = null;

function running() {
  if (!ctx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    ctx = new Ctx();
    out = ctx.createGain();
    out.gain.value = 0.5;
    out.connect(ctx.destination);
  }
  // A desktop browser keeps audio asleep until the page is touched; the
  // Android side is allowed to start it by itself.
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx.state === 'running' ? ctx : null;
}

const audio = () => (muted ? null : running());

/** The audio context to play recorded speech through, or null while the browser will not make a sound. */
export function speechOutput() {
  return running();
}

/** One bell-like note: a sine with a quieter octave above, fading out. */
function note(ac, freq, at, length, level = 0.3) {
  for (const [mult, gain] of [[1, level], [2, level * 0.35], [3.01, level * 0.12]]) {
    const osc = ac.createOscillator();
    const env = ac.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq * mult;
    env.gain.setValueAtTime(0, at);
    env.gain.linearRampToValueAtTime(gain, at + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0008, at + length / mult);
    osc.connect(env).connect(out);
    osc.start(at);
    osc.stop(at + length / mult + 0.05);
  }
}

const C5 = 523.25, D5 = 587.33, E5 = 659.25, G5 = 783.99, A5 = 880, C6 = 1046.5, E6 = 1318.5, G6 = 1568;

const TUNES = {
  // [frequency, seconds after the start, how long it rings]
  cast: [[E5, 0, 0.5], [A5, 0.07, 0.5], [E6, 0.14, 0.8]],
  win: [[C5, 0, 0.5], [E5, 0.1, 0.5], [G5, 0.2, 0.5], [C6, 0.3, 0.7], [E6, 0.42, 0.7], [G6, 0.54, 1.4]],
  nearly: [[G5, 0, 0.35], [D5, 0.16, 0.6]],
  join: [[C5, 0, 0.4], [G5, 0.12, 0.5], [C6, 0.24, 0.9]],
  page: [[A5, 0, 0.25]],
  lock: [[G5, 0, 0.3], [C6, 0.09, 0.6]],
};

/** Play one of: cast, win, nearly, join, page, lock. */
export function chime(kind) {
  const ac = audio();
  const tune = TUNES[kind];
  if (!ac || !tune) return;
  const t0 = ac.currentTime + 0.02;
  for (const [freq, at, length] of tune) note(ac, freq, t0 + at, length, kind === 'nearly' ? 0.18 : 0.26);
}

// Wake the audio on the first touch or key, for browsers that insist on one.
for (const type of ['pointerdown', 'keydown', 'touchstart']) {
  window.addEventListener(type, () => running(), { once: true, passive: true });
}
