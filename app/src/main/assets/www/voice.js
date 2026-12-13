// voice.js — the circle talks, and understands spell words.
//
// Talking: the Android side speaks through the device's own text-to-speech
// (MainActivity.Bridge.speak); a desktop browser uses speechSynthesis. Young
// children cannot read "start at the dot", so every hint on screen is also
// said aloud.
//
// Listening: whatever hears speech (a recogniser on the Android side, or the
// browser's with ?listen) hands the words to spellInWords(), which finds the
// spell that was meant. Recognisers have never heard of "Wingardium Leviosa",
// so they return near-misses ("wing guardian levy oh sir"); matching is done
// on how the words sound, loosely.

import { bridge } from './native-wand.js';
import { SPELL_SHAPES } from './spell-shapes.js';

const params = new URLSearchParams(location.search);
const setting = params.get('voice'); // off | on | (unset: speak when real wands are present)

let allowed = () => true;
let lastAt = 0;
const lastSaid = new Map(); // text -> when

/** Give voice.js a way to ask whether anybody is there to hear it. */
export function voiceWhen(fn) {
  allowed = fn;
}

const nativeSpeak = bridge && typeof bridge.speak === 'function';

/**
 * Say something.
 *
 * @param text what to say
 * @param now cut off whatever is being said (for news: a spell was cast)
 * @param every do not repeat this exact line within this many ms
 * @param quietFor skip it if anything at all was said within this many ms (for hints)
 * @returns whether it was said
 */
export function say(text, { now = false, every = 0, quietFor = 0 } = {}) {
  if (setting === 'off' || !text) return false;
  if (setting !== 'on' && !allowed()) return false;
  const t = performance.now();
  if (quietFor && t - lastAt < quietFor) return false;
  if (every && lastSaid.has(text) && t - lastSaid.get(text) < every) return false;
  lastAt = t;
  lastSaid.set(text, t);
  if (nativeSpeak) {
    bridge.speak(text, now);
  } else if ('speechSynthesis' in window) {
    if (now) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 0.95;
    u.pitch = 1.1;
    speechSynthesis.speak(u);
  } else {
    return false;
  }
  return true;
}

// ---------- Spell words ----------

/**
 * Boil a phrase down to roughly how it sounds: lower case, letters only,
 * common sound-alikes folded together, doubled letters and most vowels'
 * differences dropped. "Expelliarmus" and "expel your arm us" both come out
 * close to "ekspeliarmus".
 */
function soundOf(text) {
  return text.toLowerCase()
    .replace(/[^a-z ]/g, '')
    .replace(/ph/g, 'f').replace(/ck|q/g, 'k').replace(/x/g, 'ks')
    .replace(/c(?=[eiy])/g, 's').replace(/c/g, 'k')
    .replace(/y/g, 'i').replace(/z/g, 's').replace(/w/g, 'u').replace(/h/g, '')
    .replace(/ee|ea|ie/g, 'i').replace(/oo|ou/g, 'u').replace(/[ao]+/g, 'a')
    .replace(/(.)\1+/g, '$1')
    .replace(/ /g, '');
}

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

const SPOKEN = Object.entries(SPELL_SHAPES).map(([key, shape]) => ({
  key,
  name: shape.name,
  sound: soundOf(shape.name.replace(/^the /i, '')),
}));

/**
 * The spell somebody said, if any: tries every run of one to four words in
 * what was heard against every spell name.
 *
 * @returns { key, name, closeness 0..1 } or null
 */
export function spellInWords(heard) {
  const words = String(heard).toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).filter(Boolean).slice(-12);
  let best = null;
  for (let i = 0; i < words.length; i++) {
    for (let n = 1; n <= 4 && i + n <= words.length; n++) {
      const sound = soundOf(words.slice(i, i + n).join(' '));
      if (sound.length < 3) continue;
      for (const spell of SPOKEN) {
        if (Math.abs(spell.sound.length - sound.length) > 3) continue;
        const closeness = 1 - editDistance(sound, spell.sound) / Math.max(sound.length, spell.sound.length);
        if (!best || closeness > best.closeness) best = { key: spell.key, name: spell.name, closeness };
      }
    }
  }
  // Short names need to be nearly exact; long ones may be mangled a good deal.
  return best && best.closeness >= 0.7 ? best : null;
}

/**
 * Listen with the browser's own recogniser, where it has one and ?listen asks
 * for it. (It sends the audio to the browser maker's servers, so it is never
 * on by default. An Android WebView has none: there the native side listens
 * and calls window.tvwand.onNative with { type: 'heard', text }.)
 *
 * @returns whether listening started
 */
export function listenInBrowser(onWords) {
  const Recogniser = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recogniser || !params.has('listen')) return false;
  const rec = new Recogniser();
  rec.continuous = true;
  rec.interimResults = false;
  rec.lang = 'en-US';
  rec.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) onWords(e.results[i][0].transcript);
  };
  rec.onend = () => setTimeout(() => { try { rec.start(); } catch { /* already running */ } }, 500);
  try {
    rec.start();
    return true;
  } catch {
    return false;
  }
}
