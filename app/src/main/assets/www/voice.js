// voice.js — the circle talks, and understands spell words.
//
// Talking: the circle has a cast of voices, recorded ahead of time with a
// speech model (tools/make_voices.py): a teacher who explains, a herald who
// greets and cheers, and a voice for each witch and wizard, who call out their
// own spells. The lines are short sound files in voices/, found by what is
// said. Anything without a recording (a new line, a missing file, a browser
// that will not play sound yet) is spoken by the device's own text-to-speech,
// as everything used to be. Young children cannot read "start at the dot", so
// every hint on screen is also said aloud.
//
// Listening: whatever hears speech (the keyword model on the Android side, or
// the browser's recogniser with ?listen) hands the words to spellInWords(),
// which finds the spell that was meant. Recognisers have never heard of
// "Wingardium Leviosa", so they return near-misses ("wing guardian levy oh
// sir"); matching is done on how the words sound, loosely.

import { bridge } from './native-wand.js';
import { speechOutput } from './sounds.js';
import { SPELL_SHAPES } from './spell-shapes.js';

const params = new URLSearchParams(location.search);
const setting = params.get('voice'); // off | on | (unset: speak when real wands are present)
const deviceOnly = params.has('tts'); // ?tts: the device's text-to-speech for everything

/** Lines said from more than one place. (tools/make_voices.py reads this list too.) */
export const LINES = {
  wandsUp: 'Wands up! Point your wand at the ceiling.',
  toScreen: 'Now point your wand at the screen.',
  holdUp: 'Point your wand straight up, and hold it still.',
  holdScreen: 'Point at the screen, and hold it still.',
  ready: 'Ready!',
  follow: 'Follow the glowing line. Start at the gold dot.',
};

let allowed = () => true;
let lastAt = 0;
const lastSaid = new Map(); // text -> when

/** Give voice.js a way to ask whether anybody is there to hear it. */
export function voiceWhen(fn) {
  allowed = fn;
}

// ---------- The cast ----------

// voices/manifest.json: { casters: { witch: [voice…], wizard: [voice…] },
// voices: { voice: { "what is said": [file, milliseconds] } } }
let cast = null;
// Settles once the list has been read, or turned out not to be there.
const castRead = deviceOnly || setting === 'off'
  ? Promise.resolve()
  : fetch('voices/manifest.json')
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => { cast = m; })
    .catch(() => {});

/** What a line is filed under: its letters and digits, lower case. */
const keyOf = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function clipFor(voice, text) {
  const found = cast?.voices?.[voice]?.[keyOf(text)];
  return found ? { url: `voices/${voice}/${found[0]}.ogg`, ms: found[1], text } : null;
}

/** The voices a witch or a wizard can have, for app.js to hand out. */
export function castersFor(kind) {
  return cast?.casters?.[kind] ?? [];
}

/** Whether there is a recording of this line in this voice (for checking the cast is complete). */
export function recorded(voice, text) {
  return !!clipFor(voice, text);
}

const sounds = new Map(); // url -> Promise<AudioBuffer | null>, most recently used last
const KEEP = 90;

function load(ac, clip) {
  let sound = sounds.get(clip.url);
  if (sound) {
    sounds.delete(clip.url);
  } else {
    sound = fetch(clip.url)
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`${r.status}`))))
      .then((bytes) => ac.decodeAudioData(bytes))
      .catch((err) => {
        console.log(`voice: ${clip.url} will not play: ${err?.message ?? err}`);
        return null;
      });
  }
  sounds.set(clip.url, sound);
  if (sounds.size > KEEP) sounds.delete(sounds.keys().next().value);
  return sound;
}

// ---------- One thing said at a time ----------

const GAP_MS = 130; // between two recordings in one remark
const waiting = []; // remarks not begun: { parts: [{ voice, text }], whole }
let running = false;
let turn = 0; // goes up whenever everything being said is cut off
let current = null; // the recording playing now
let deviceUntil = 0; // when the device's own speech should be over
let level = null; // where recordings are played
const sleepers = new Set();

const lengthOf = (text) => Math.min(15000, 900 + 85 * text.length);

function sleep(ms) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      sleepers.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    sleepers.add(done);
  });
}

function deviceSay(text, interrupt) {
  if (typeof bridge?.speak === 'function') {
    bridge.speak(text, interrupt);
  } else if ('speechSynthesis' in window) {
    if (interrupt) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 0.95;
    u.pitch = 1.1;
    speechSynthesis.speak(u);
  } else {
    return false;
  }
  deviceUntil = performance.now() + lengthOf(text);
  return true;
}

/** Stop whatever is being said, and forget what was going to be. */
function hushAll() {
  turn++;
  waiting.length = 0;
  if (current) {
    const { source, gain, ac } = current;
    current = null;
    gain.gain.setTargetAtTime(0, ac.currentTime, 0.015);
    try { source.stop(ac.currentTime + 0.07); } catch { /* not started */ }
  }
  if (deviceUntil > performance.now()) {
    deviceUntil = 0;
    if (typeof bridge?.quiet === 'function') bridge.quiet();
    else if ('speechSynthesis' in window) speechSynthesis.cancel();
  }
  for (const wake of [...sleepers]) wake();
}

function play(ac, buffer) {
  return new Promise((resolve) => {
    if (!level || level.context !== ac) {
      level = ac.createGain();
      level.gain.value = 1;
      level.connect(ac.destination);
    }
    const source = ac.createBufferSource();
    const gain = ac.createGain();
    source.buffer = buffer;
    source.connect(gain).connect(level);
    const ms = buffer.duration * 1000;
    const done = () => {
      if (current?.source === source) current = null;
      resolve();
    };
    source.onended = done;
    setTimeout(done, ms + 800); // an audio context that stalls must not strand the queue
    current = { source, gain, ac };
    // The app must not take its own "Now try Lumos" for somebody asking for Lumos.
    bridge?.hush?.(Math.round(ms) + 600);
    source.start();
  });
}

async function run() {
  if (running) return;
  running = true;
  while (waiting.length) {
    const remark = waiting.shift();
    const mine = turn;
    // A wand can join before the list of recordings has been read. The welcome
    // waits a moment for it, or the first words would be in the device's voice.
    if (!cast) await Promise.race([castRead, sleep(1500)]);
    if (mine !== turn) continue;
    // Who says each part is settled only now: a caster's voice cannot be
    // chosen until the list says which voices there are.
    const clips = remark.parts.map((part) => clipFor(typeof part.voice === 'function' ? part.voice() : part.voice, part.text));
    if (!clips.every(Boolean) || !speechOutput()) {
      // Something has no recording, or the browser will not play sound yet: the device says all of it.
      if (deviceSay(remark.whole, false)) await sleep(lengthOf(remark.whole));
      continue;
    }
    for (const clip of clips) {
      const ac = speechOutput();
      const buffer = ac ? await load(ac, clip) : null;
      if (mine !== turn) break;
      if (buffer) {
        await play(ac, buffer);
      } else if (deviceSay(clip.text, false)) {
        await sleep(lengthOf(clip.text)); // the file is missing or broken: the device says this part
      }
      if (mine !== turn) break;
      await sleep(GAP_MS);
    }
  }
  running = false;
}

/** Whether something is being said, or about to be. */
function talking() {
  return running || waiting.length > 0 || performance.now() < deviceUntil;
}

/**
 * Say something.
 *
 * @param text what to say: a line, or several said one after another. Each
 *   may be [voice, line] to have somebody other than `voice` say it; that voice
 *   may be a function, asked when the line is about to be said.
 * @param voice who says it: 'teacher', 'herald', or a caster's voice (see castersFor)
 * @param now cut off whatever is being said (for news: a spell was cast)
 * @param every do not repeat this exact line within this many ms
 * @param quietFor skip it if anything is being said, or was begun within this many ms (for hints)
 * @returns whether it was said
 */
export function say(text, { voice = 'teacher', now = false, every = 0, quietFor = 0 } = {}) {
  const parts = (Array.isArray(text) ? text : [text])
    .map((part) => (Array.isArray(part) ? { voice: part[0], text: part[1] } : { voice, text: part }))
    .filter((part) => part.text);
  const whole = parts.map((part) => part.text).join(' ');
  if (setting === 'off' || !whole) return false;
  if (setting !== 'on' && !allowed()) return false;
  const t = performance.now();
  if (quietFor && (t - lastAt < quietFor || talking())) return false;
  if (every && lastSaid.has(whole) && t - lastSaid.get(whole) < every) return false;

  lastAt = t;
  lastSaid.set(whole, t);
  if (now) hushAll();
  waiting.push({ parts, whole });
  run();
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
