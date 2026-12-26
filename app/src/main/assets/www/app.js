// app.js — every wand that connects gets an avatar that holds it.
//
// Wands arrive from the Android side (MainActivity/WandManager) as batched
// events on window.tvwand.onNative. In a desktop browser, or after pressing
// Menu on the remote, demo wands stand in, using web-wand's packet-level demo.

import { Stage } from './stage.js';
import { Avatar, WITCH_NAMES, WIZARD_NAMES, designFor, hashString } from './avatar.js';
import { NativeWand, bridge, hexToBytes, nativeTransport, nullTransport } from './native-wand.js';
import { startRelay } from './relay.js';
import { MotionTracker, alignment, bodyToRaw, recall, remember, tipSource } from './tracker.js';
import { startRitual } from './ritual.js';
import { startAr } from './ar.js';
import { eulerOf } from './orientation.js';
import { Macro, LED, BUTTON_SENSITIVITY } from './wand.js';
import { castFromPolylines, startDemo } from './demo.js';
import { EASE, StrokeCatcher, closeEnough, joined, judge, judgeLive } from './caster.js';
import { spellKey, spellName, spellOutline } from './spellmatch.js';
import { LESSONS, TIPS, renderShape, shapeFor, startLessons } from './lessons.js';
import { LINES, castersFor, listenInBrowser, recorded, say, spellInWords, voiceWhen } from './voice.js';
import { SPELL_SHAPES } from './spell-shapes.js';
import { chime } from './sounds.js';

const $ = (s) => document.querySelector(s);
const hex6 = (n) => n.toString(16).padStart(6, '0');

const stage = new Stage($('#stage'));
const players = new Map(); // id -> Player
const departing = new Set(); // players whose avatar is still animating out
const connecting = new Map(); // id -> name, found but not ready yet
// What each source of wands (this device's Bluetooth, the relay) last said was
// wrong with it. A source that is working clears its own entry.
const trouble = new Map();
let wandTransport = nativeTransport; // replaced by the relay when one is configured
const params = new URLSearchParams(location.search);
const relayUrl = params.get('relay'); // ws://host:port (or several, comma-separated), or null
// Grip sensitivity to write to every wand, e.g. ?grip=7/10 (what the official
// app writes). Off by default: a wand whose grip already works is left alone.
const gripPreset = BUTTON_SENSITIVITY[params.get('grip')] ? params.get('grip') : null;
// How forgiving spell casting is: ?ease=easy (the default, for small children),
// normal, or strict.
const easeName = EASE[params.get('ease')] ? params.get('ease') : 'easy';
const ease = EASE[easeName];
// Witches or wizards: ?kind=witch (the default), wizard, or mixed (decided by
// each wand's name). Tapping a name tag swaps that one, and the wand keeps it.
const defaultKind = params.get('kind') === 'wizard' ? 'wizard' : params.get('kind') === 'mixed' ? null : 'witch';
let lastProgressAt = performance.now(); // when a spell was last cast or the card last turned
let ritual = null; // "Wands up!" (ritual.js), made below
let ar = null; // AR mode (ar.js), made below
const lessons = startLessons($('#lesson'), { onLesson: introduce });
// The circle only talks when somebody real is holding a wand.
voiceWhen(() => [...players.values()].some((p) => !p.demo));

/** Say what the card now shows and how to draw it. */
function introduce(lesson, { asked = false } = {}) {
  lastProgressAt = performance.now();
  if (ritual?.active) return; // the card is covered; it is introduced when the wands are ready
  if (asked) chime('page');
  say(introLine(lesson, asked), { now: asked });
}

/**
 * What the teacher says about a spell. The lessons are recorded whole ("Now
 * try Lumos. Draw a mountain."); a spell somebody asked for by name is its
 * name, then how to draw it.
 */
function introLine(lesson, asked = false) {
  const name = spellName(lesson.key);
  const taught = LESSONS.some((l) => l.key === lesson.key);
  return taught && !asked ? `Now try ${name}. ${lesson.say}` : [`${name}.`, lesson.say];
}

// Said by the herald, after the caster has called out the spell.
const CHEERS = ['Yes!', 'Brilliant!', 'You did it!', 'Wow!', 'Amazing!', 'Magic!', 'Wonderful!', 'Well done!', 'Splendid!', 'Hooray!'];

/**
 * The voice a witch or wizard calls out spells in. There are a few of each;
 * a newcomer gets one that nobody of its kind in the circle is using yet,
 * where there are enough to go round, and keeps it.
 */
function casterVoice(player) {
  const choices = castersFor(player.design.kind);
  if (!choices.length) return null; // no recordings: the device's own voice says it
  if (choices.includes(player.voiceName)) return player.voiceName;
  const used = (voice) => [...players.values()].filter((p) => p !== player && p.voiceName === voice).length;
  const first = hashString(player.wand.name) % choices.length;
  let best = null;
  for (let i = 0; i < choices.length; i++) {
    const voice = choices[(first + i) % choices.length];
    if (best === null || used(voice) < used(best)) best = voice;
  }
  player.voiceName = best;
  return best;
}

/** Every line the circle can say, and who says it. */
function spokenLines() {
  const lines = [];
  const add = (voice, text) => lines.push({ voice, text });
  for (const lesson of LESSONS) {
    add('teacher', `Now try ${spellName(lesson.key)}. ${lesson.say}`);
    add('teacher', lesson.say);
  }
  for (const key of Object.keys(SPELL_SHAPES)) add('teacher', `${spellName(key)}.`);
  for (const line of Object.values(LINES)) add('teacher', line);
  for (const tip of Object.values(TIPS)) add('teacher', tip.say);
  for (const cheer of CHEERS) add('herald', cheer);
  for (const name of [...WITCH_NAMES, ...WIZARD_NAMES]) {
    add('herald', `Welcome, ${name}!`);
    add('herald', `Hello, ${name}!`);
  }
  for (const kind of ['witch', 'wizard']) {
    for (const voice of castersFor(kind)) {
      for (const key of Object.keys(SPELL_SHAPES)) add(voice, `${spellName(key)}!`);
    }
  }
  return lines;
}

/** For checking the recordings against the app: how many lines there are, and which have none. */
function voiceCheck() {
  const lines = spokenLines();
  return { lines: lines.length, missing: lines.filter((l) => !recorded(l.voice, l.text)) };
}

// Lights and buzz answered on the wand itself, from web-wand.
const EFFECTS = {
  lumos: () => new Macro().buzz(150).ledHex(LED.TIP, 'ffffff', 2000),
  nox: () => new Macro().buzz(100).ledHex(LED.TIP, '330033', 200).delay(100).clear(),
  incendio: () => new Macro().buzz(200).ledHex(LED.TIP, 'ff4500', 300).ledHex(LED.MID_UPPER, 'ff6600', 200).delay(100).ledHex(LED.TIP, 'ff0000', 300).delay(200).clear(),
  aguamenti: () => new Macro().buzz(200).ledHex(LED.TIP, '0066ff', 400).ledHex(LED.MID_UPPER, '00aaff', 300).delay(200).clear(),
  'expecto patronum': () => new Macro().buzz(400)
    .ledHex(LED.TIP, 'e0e0ff', 300).ledHex(LED.MID_UPPER, 'c0c0ff', 300).ledHex(LED.MID_LOWER, 'a0a0ff', 300).ledHex(LED.POMMEL, '8080ff', 300)
    .delay(500).ledHex(LED.TIP, 'ffffff', 1000).delay(500).clear(),
  expelliarmus: () => new Macro().buzz(300).ledHex(LED.TIP, 'ff0000', 200).ledHex(LED.MID_UPPER, 'ff0000', 150).ledHex(LED.POMMEL, 'ff0000', 100).delay(300).clear(),
  stupefy: () => new Macro().buzz(250).ledHex(LED.TIP, 'ff0000', 150).delay(50).ledHex(LED.TIP, '880000', 150).delay(50).ledHex(LED.TIP, 'ff0000', 150).delay(100).clear(),
  'wingardium leviosa': () => new Macro().buzz(150).ledHex(LED.TIP, 'ffffaa', 300).delay(200).ledHex(LED.TIP, 'ffff66', 300).delay(200).ledHex(LED.TIP, 'ffffaa', 300).delay(300).clear(),
  ascendio: () => new Macro().buzz(250)
    .ledHex(LED.POMMEL, '88aaff', 100).delay(50).ledHex(LED.MID_LOWER, '88aaff', 100).delay(50)
    .ledHex(LED.MID_UPPER, '88aaff', 100).delay(50).ledHex(LED.TIP, 'aaccff', 200).delay(100).clear(),
  colovaria: () => new Macro().buzz(200).ledHex(LED.TIP, 'ff0000', 200).delay(100).ledHex(LED.TIP, '00ff00', 200).delay(100).ledHex(LED.TIP, '0000ff', 200).delay(100).clear(),
  'avada kedavra': () => new Macro().buzz(500)
    .ledHex(LED.TIP, '00ff00', 100).ledHex(LED.MID_UPPER, '00ff00', 100).ledHex(LED.MID_LOWER, '00ff00', 100).ledHex(LED.POMMEL, '00ff00', 100)
    .delay(200).clear(),
};
const DEFAULT_EFFECT = () => new Macro().buzz(200).ledHex(LED.TIP, '00ff00', 300).delay(200).clear();

// A wand that stops streaming still holds its pose for this long (it may only
// report while moving), then the avatar lowers it.
const HOLD_POSE_MS = 20_000;
const IMU_RESTART_MS = 6_000;

// After a cast, the same wizard's next drawing is the follow-through, not a failed try.
const AFTER_CAST_MS = 2500;
const PEEK_EVERY_MS = 180; // how often a wand that is still moving is checked for the card's spell
const PEEK_BACK_MS = 3500; // and how far back that check looks
const INK_KEEP = 900; // points of a drawing kept for showing (about five radians of waving)
const INK_SHOW = 160; // and how many of them are plotted

/** A long list of points, thinned to its recent part for drawing on the card. */
function thin(points) {
  const from = Math.max(0, points.length - INK_KEEP);
  const step = Math.max(1, Math.ceil((points.length - from) / INK_SHOW));
  const out = [];
  for (let i = from; i < points.length; i += step) out.push(points[i]);
  out.push(points[points.length - 1]);
  return out;
}

// A wand that drops out for a moment (out of reach, or low on charge) comes back
// as who it was, stars and all. After this long it is somebody's new game.
const KEEP_MS = 10 * 60_000;
const BLINK_MS = 60_000; // away for less than this, and nobody is welcomed again
const kept = new Map(); // wand name -> what its player left behind

/** What this wand's player had when it dropped out, if that was not long ago. */
function keptFor(name) {
  const k = kept.get(name);
  return k && performance.now() - k.at < KEEP_MS ? k : null;
}

class Player {
  constructor(wand, { demo = false, design = null, was = null } = {}) {
    this.wand = wand;
    this.demo = demo;
    // A demo wizard, or one of the relay's pretend wands: nobody is holding it.
    this.pretend = demo || /^MCW-SIM/.test(wand.name);
    this.design = design ?? designFor(wand.name);
    this.colour = '#' + hex6(this.design.trim);
    this.avatar = new Avatar(this.design);
    this.tracker = new MotionTracker(this.pretend ? null : wand.name);
    this.moved = false; // has anybody picked it up yet
    this.movedAt = -Infinity; // when it was last in somebody's hand
    this.catcher = new StrokeCatcher();
    this.info = {};
    this.battery = null;
    this.restartingImu = false;
    this.banners = new Set();
    this.grip = 0; // bit per grip pad touched
    this.thresholds = null; // grip sensitivity as read back from the wand
    this.spells = 0;
    this.stars = 0; // spells from the card this wizard got
    this.wonRound = -1;
    this.lastSpell = null;
    this.voiceName = null; // which caster's voice calls out its spells (see casterVoice)
    this.lastCast = { key: null, at: -1e9 };
    this.verdict = null; // what the last drawing was taken for (telemetry)
    this.lastDrawing = null; // the drawing before this one, if it came to nothing
    this.ink = []; // the drawing in progress
    this.inkDirty = false;
    this.peekedAt = 0;
    this.matchMs = 0; // what one look for the card's spell costs, smoothed (telemetry)
    if (was) {
      const { spells, stars, wonRound, lastSpell, voiceName } = was;
      Object.assign(this, { spells, stars, wonRound, lastSpell, voiceName });
    }

    this.tag = document.createElement('div');
    this.tag.className = 'tag';
    this.tag.style.setProperty('--trim', this.colour);
    this.tag.innerHTML = '<div class="tag-name"></div><div class="tag-stars"></div><div class="tag-sub"></div>';
    this.tag.querySelector('.tag-name').textContent = this.design.name;
    this.tag.addEventListener('click', () => this.swapKind());
    $('#tags').append(this.tag);

    this.tracker.onSample = (t, q, speed, yawOffset) => {
      this.catcher.sample(t, q, speed, yawOffset);
      if (!this.pretend) ar?.sample(this, t, q, speed);
    };
    this.catcher.onStart = () => {
      this.ink = [];
      this.setCasting(true);
      this.tag.classList.add('casting');
    };
    this.catcher.onMove = (point) => {
      this.ink.push(point);
      this.inkDirty = true;
    };
    this.catcher.onEnd = (drawing) => this.onDrawing(drawing);

    wand.addEventListener('imu', (e) => {
      this.tracker.push(e.detail.samples);
      // Picked up: a wand lying on a table turns at nothing like this rate.
      if (this.tracker.steady > 0.8) this.movedAt = performance.now();
      if (!this.moved && this.tracker.steady > 0.8) {
        this.moved = true;
        wandIsMoving(this);
      }
    });
    wand.addEventListener('buttons', (e) => this.onButtons(e.detail));
    wand.addEventListener('thresholds', (e) => { this.thresholds = e.detail.values; });
    wand.addEventListener('spell', (e) => this.onWandSpell(e.detail.name));
    wand.addEventListener('battery', (e) => { this.battery = e.detail; this.renderTag(); });
    wand.addEventListener('info', (e) => { this.info = e.detail; this.renderTag(); dropDuplicate(this); });
    wand.addEventListener('connect', () => this.greet());

    stage.add(this.avatar);
    this.renderTag();
    if (!demo) {
      chime('join');
      if (!was || performance.now() - was.at > BLINK_MS) {
        say([['herald', `Welcome, ${this.design.name.split(' ')[0]}!`]], { now: true });
        say(introLine(lessons.lesson));
      }
      lastProgressAt = performance.now();
    }
  }

  /** Whoever is casting on screen: the person in costume in AR mode, else the avatar. */
  get figure() {
    return ar?.figure(this) ?? this.avatar;
  }

  setCasting(on) {
    this.avatar.casting = on;
    this.figure.casting = on;
  }

  async greet() {
    if (this.demo) return;
    // Colour the wand up in its avatar's colour, tip to pommel, so everyone can
    // see which one is theirs; then start the IMU stream.
    const colour = hex6(this.design.trim);
    const raise = new Macro().clear().buzz(120);
    [LED.TIP, LED.MID_UPPER, LED.MID_LOWER, LED.POMMEL].forEach((group, i) => {
      raise.ledHex(group, colour, 2200 - i * 200).delay(140);
    });
    try {
      await this.wand.runMacro(raise.delay(1200).clear());
      await this.wand.startImu();
      // The wand's own spell detection needs the grip: write the sensitivity if
      // one was asked for, otherwise just read it back for telemetry.
      if (gripPreset) await this.wand.setButtonSensitivity(gripPreset);
      else await this.wand.readButtonThresholds();
    } catch (err) {
      console.log(`greet failed for ${this.design.name}: ${err}`);
    }
  }

  /** The grip pads. Casting does not need them; holding them just says "I mean it". */
  onButtons({ mask }) {
    this.grip = mask & 0x0f;
    this.catcher.setPads(mask);
  }

  renderTag() {
    const parts = [];
    if (this.demo) parts.push('Demo');
    else if (this.info.wandType && this.info.wandType !== 'Unknown') parts.push(`${this.info.wandType} wand`);
    else parts.push(this.wand.name);
    if (this.battery) parts.push(this.battery.state === 'charging' ? 'Charging' : `${this.battery.level}%`);
    this.tag.querySelector('.tag-sub').textContent = parts.join(' · ');
    this.tag.querySelector('.tag-stars').textContent = '★'.repeat(Math.min(this.stars, 8)) + (this.stars > 8 ? ` ${this.stars}` : '');
    this.tag.classList.toggle('low', this.battery?.state === 'low' || this.battery?.state === 'critical');
  }

  /** Witch or wizard: tapping the name tag swaps this one, and the wand keeps it. */
  swapKind() {
    const kind = this.design.kind === 'witch' ? 'wizard' : 'witch';
    if (!this.demo) remember(`kind:${this.wand.name}`, kind);
    this.design = freshDesign(this.wand.name, kind, this);
    this.colour = '#' + hex6(this.design.trim);
    this.tag.style.setProperty('--trim', this.colour);
    this.tag.querySelector('.tag-name').textContent = this.design.name;
    this.avatar.restyle(this.design);
    stage.joinFx(this.figure);
    chime('page');
    say([['herald', `Hello, ${this.design.name.split(' ')[0]}!`]], { now: true });
  }

  /** The wand recognised a spell by itself (all four pads were held). */
  onWandSpell(name) {
    if (ritual.active) return;
    const key = spellKey(name);
    this.cast(key, { aimed: key === lessons.aim, name: shapeFor(name)?.name ?? name.replace(/_/g, ' ') });
  }

  /** Is the card's spell at the end of what this wand has drawn so far? */
  peek() {
    if (ritual.active) return;
    const began = performance.now();
    const found = judgeLive(this.catcher.peek(PEEK_BACK_MS), lessons.aim, ease);
    this.matchMs += (performance.now() - began - this.matchMs) * 0.1;
    if (!found) return;
    this.verdict = found;
    lessons.settle(this, this.colour, found.points, 'cast');
    this.catcher.cut();
    this.ink = [];
    this.lastDrawing = null;
    this.cast(found.key, { aimed: true });
  }

  /** The wand stopped: what was that? */
  onDrawing(drawing) {
    this.setCasting(false);
    this.tag.classList.remove('casting');
    const followThrough = performance.now() - this.lastCast.at < AFTER_CAST_MS;
    if (!drawing || ritual.active) {
      lessons.settle(this, this.colour, null, 'none');
      return;
    }
    let result = judge(drawing, lessons.aim, ease);
    // A pause at a corner splits one spell into two drawings: try the two as one.
    if (result.verdict !== 'cast' && closeEnough(this.lastDrawing, drawing)) {
      const whole = joined(this.lastDrawing, drawing);
      const together = judge(whole, lessons.aim, ease);
      if (together.verdict === 'cast' || (together.verdict === 'nearly' && result.verdict === 'none')) {
        result = together;
        drawing = whole;
      }
    }
    this.lastDrawing = result.verdict === 'cast' ? null : drawing;
    this.verdict = result;
    if (result.verdict === 'cast') {
      lessons.settle(this, this.colour, drawing.points, result.aimed ? 'cast' : 'none');
      this.cast(result.key, { aimed: result.aimed });
    } else if (followThrough) {
      lessons.settle(this, this.colour, null, 'none');
    } else if (result.verdict === 'nearly') {
      lessons.settle(this, this.colour, drawing.points, 'nearly');
      lessons.nearly(result.tip);
      chime('nearly');
      say(TIPS[result.tip].say, { every: 9000, quietFor: 2500 });
    } else {
      lessons.settle(this, this.colour, null, 'none');
      if (result.tip) {
        lessons.nearly(result.tip);
        say(TIPS[result.tip].say, { every: 12_000, quietFor: 4000 });
      }
    }
  }

  cast(key, { aimed = false, name = spellName(key) } = {}) {
    const now = performance.now();
    // The wand and the app can both recognise the same drawing: one cast, not two.
    if (this.lastCast.key === key && now - this.lastCast.at < AFTER_CAST_MS) return;
    this.lastCast = { key, at: now };
    lastProgressAt = now;
    this.spells++;
    this.lastSpell = name;
    stage.spell(this.figure, name);
    showBanner(this, name);
    if (!this.demo) this.wand.runMacro((EFFECTS[name.toLowerCase()] || DEFAULT_EFFECT)()).catch(() => {});
    if (aimed && key === lessons.aim) {
      if (this.wonRound !== lessons.round) {
        this.wonRound = lessons.round;
        this.stars++;
        this.renderTag();
        stage.celebrate(this.figure);
      }
      lessons.won(this.design.name.split(' ')[0]);
      chime('win');
      // The caster calls the spell; the herald cheers.
      say([[() => casterVoice(this), `${name}!`], ['herald', CHEERS[this.spells % CHEERS.length]]], { now: true });
    } else {
      chime('cast');
      say([[() => casterVoice(this), `${name}!`]], { quietFor: 1200 });
    }
  }

  frame(dt) {
    const t = this.tracker;
    const holding = t.filter.ready && performance.now() - t.lastSampleAt < HOLD_POSE_MS;
    if (!this.avatar.worn) this.avatar.update(dt, holding ? t.q : null);
    // The character faces the viewer and leans a little into where the wand points.
    this.avatar.yawHint = t.filter.ready ? eulerOf(t.q).yaw : 0;
    const { figure } = this;
    if (this.catcher.drawing) {
      stage.trail(figure);
      if (this.inkDirty) {
        this.inkDirty = false;
        lessons.ink(this, this.colour, thin(this.ink));
      }
      const now = performance.now();
      if (now - this.peekedAt >= PEEK_EVERY_MS) {
        this.peekedAt = now;
        this.peek();
      }
    } else {
      stage.trailEnd(figure);
    }

    // In costume, the name and the score are on the robe. The tag stays there
    // unseen, so that tapping it still swaps witch and wizard.
    this.tag.classList.toggle('sewn', figure !== this.avatar && !ritual.active);
    const p = this.labelAt();
    if (p) this.tag.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px) translate(-50%, -100%)`;
    this.tag.classList.toggle('resting', !holding);
    this.placeBanners();
  }

  /** Where the name tag goes: over the caster's head, but always on the screen. */
  labelAt() {
    const { figure } = this;
    const p = stage.project(this.tag.classList.contains('sewn') && !this.banners.size ? figure.crest() : figure.tagAnchor());
    if (!p || !stage.ar) return p;
    const w = window.innerWidth, h = window.innerHeight;
    return { x: Math.max(w * 0.09, Math.min(w * 0.91, p.x)), y: Math.max(h * 0.14, Math.min(h * 0.86, p.y)) };
  }

  /** Spell names follow their caster across the screen. */
  placeBanners() {
    this.tag.classList.toggle('quiet', stage.ar && this.banners.size > 0); // no room for both over a real head
    if (!this.banners.size) return;
    const p = this.labelAt();
    if (!p) return;
    for (const el of this.banners) {
      el.style.left = `${p.x.toFixed(1)}px`;
      el.style.top = `${Math.max(2, p.y - 14).toFixed(1)}px`;
    }
  }

  /** Nudge a quiet wand to start streaming again. */
  watchdog() {
    if (this.demo || this.restartingImu || !this.wand.connected) return;
    if (performance.now() - this.tracker.lastSampleAt < IMU_RESTART_MS) return;
    this.restartingImu = true;
    this.wand.startImu({ attempts: 1 }).catch(() => {}).finally(() => { this.restartingImu = false; });
  }

  leave() {
    if (!this.demo) {
      const { design, spells, stars, wonRound, lastSpell, voiceName } = this;
      kept.set(this.wand.name, { at: performance.now(), design, spells, stars, wonRound, lastSpell, voiceName });
    }
    ritual.leave(this);
    stage.remove(this.avatar);
    lessons.settle(this, this.colour, null, 'none');
    this.tag.classList.add('gone');
    setTimeout(() => this.tag.remove(), 900);
    this.demoCtl?.stop();
    departing.add(this);
  }
}

// ---------- HUD ----------

function showBanner(player, name) {
  const el = document.createElement('div');
  el.className = 'banner';
  el.style.setProperty('--trim', player.colour);
  const shape = shapeFor(name);
  if (shape) el.append(renderShape(shape));
  el.append(name.replace(/\b\w/g, (c) => c.toUpperCase()) + '!');
  $('#banners').append(el);
  player.banners.add(el);
  player.placeBanners();
  setTimeout(() => {
    el.remove();
    player.banners.delete(el);
  }, 2600);
}

let toastTimer = 0;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function renderStatus() {
  const n = players.size;
  const main = $('#status-main');
  const sub = $('#status-sub');
  const problem = trouble.size ? [...trouble.values()][0] : null;
  if (problem && n === 0) {
    main.textContent = problem;
    sub.textContent = '';
  } else if (n === 0) {
    main.textContent = connecting.size ? `Summoning ${[...connecting.values()].join(', ')}…` : 'Wake a wand to join the circle';
    sub.textContent = 'Give it a flick or squeeze the grip. Wands connect by themselves.';
  } else if (ritual?.active) {
    main.textContent = ritual.phase === 'up' ? 'Wands up! Point at the ceiling' : 'Now point at the screen';
    sub.textContent = 'Hold it still until your name lights up';
  } else {
    main.textContent = 'Draw the shape with your wand, then freeze!';
    sub.textContent = connecting.size
      ? `Summoning ${[...connecting.values()].join(', ')}…`
      : problem || `${n} ${n === 1 ? 'wand' : 'wands'} in the circle  ·  Tap a name to swap witch and wizard`;
  }
  document.body.classList.toggle('empty', n === 0);
  // Past a handful of characters the name tags would cover the whole screen.
  document.body.classList.toggle('crowded', n > 8);
  frameScene();
}

/** The practice card takes the left of the screen; the wizards move over for it. */
function frameScene() {
  const n = players.size;
  const card = n > 0 && n <= 8 && telemetry.hidden;
  stage.setShift(card && !stage.ar ? 0.14 : 0);
}

// ---------- Native events ----------

/** A design whose first name nobody in the circle has yet: collisions re-roll with a salt. */
function freshDesign(name, kind = null, except = null) {
  const first = (full) => full.split(' ')[0];
  const taken = new Set([...players.values()].filter((p) => p !== except).map((p) => first(p.design.name)));
  let design = designFor(name, kind);
  for (let i = 2; taken.has(first(design.name)) && i < 40; i++) design = designFor(`${name}#${i}`, kind);
  return design;
}

/** The costume a wand had before it dropped out, unless somebody has taken the name meanwhile. */
function designAgain(was) {
  if (!was) return null;
  const first = was.design.name.split(' ')[0];
  return [...players.values()].some((p) => p.design.name.split(' ')[0] === first) ? null : was.design;
}

/** Witch or wizard for this wand: what it was last swapped to, else the default. */
function kindFor(name) {
  const kept = recall(`kind:${name}`);
  return kept === 'witch' || kept === 'wizard' ? kept : defaultKind;
}

/** A wand's BLE address rotates, so one wand can join the circle twice. The serial is stable. */
function dropDuplicate(player) {
  const serial = player.info && player.info.serial;
  if (!serial) return;
  for (const other of players.values()) {
    if (other === player) continue;
    if (other.info && String(other.info.serial) === String(serial)) {
      toast(`${player.design.name} is the same wand twice — releasing the newer link`);
      player.wand.disconnect?.();
      removeWand(player.wand.id);
      renderStatus();
      return;
    }
  }
}

function addNativeWand(id, name) {
  connecting.delete(id);
  if (players.has(id)) return;
  const wand = new NativeWand(id, name, wandTransport);
  const was = keptFor(wand.name);
  const player = new Player(wand, { was, design: designAgain(was) ?? freshDesign(wand.name, kindFor(wand.name)) });
  players.set(id, player);
  wand.open().catch(() => {});
}

function removeWand(id) {
  connecting.delete(id);
  const p = players.get(id);
  if (!p) return;
  players.delete(id);
  stats.delete(id);
  p.wand.lost();
  p.leave();
}

/** Status codes that mean a wand source is doing its job. */
const WORKING = new Set(['scanning', 'relay', 'known-wand']);

const handlers = {
  status(ev) {
    if (ev.code === 'wake-wand') {
      toast(ev.text); // a wand dozed off: worth a mention, not a standing problem
      return;
    }
    const source = String(ev.code).startsWith('relay') ? 'relay' : 'native';
    if (WORKING.has(ev.code)) trouble.delete(source);
    else trouble.set(source, ev.text);
    renderStatus();
  },
  found(ev) {
    connecting.set(ev.id, ev.name);
    renderStatus();
  },
  connected(ev) {
    addNativeWand(ev.id, ev.name);
    renderStatus();
  },
  notify(ev) {
    const s = statFor(ev.id);
    s.times.push(performance.now());
    s.bytes += ev.hex.length >> 1;
    s.last = performance.now();
    const kind = ev.hex.slice(0, 2);
    s.kinds.set(kind, (s.kinds.get(kind) || 0) + 1);
    players.get(ev.id)?.wand.inject(hexToBytes(ev.hex));
  },
  battery(ev) {
    players.get(ev.id)?.wand.setBatteryLevel(ev.level);
  },
  disconnected(ev) {
    removeWand(ev.id);
    renderStatus();
  },
  key(ev) {
    onKey(ev.key);
  },
  heard(ev) {
    const ears = $('#ears');
    ears.classList.remove('heard');
    void ears.offsetWidth; // start the little jump again
    ears.classList.add('heard');
    heard(ev.text);
  },
  listening(ev) {
    showEars(ev.code);
  },
  /** The app went off screen or came back. */
  screen(ev) {
    ar.screen(ev.on);
  },
  /** The device's own question about the camera was answered, or its settings were changed. */
  camera(ev) {
    const news = ev.code === 'allowed' && ar.allowed !== 'allowed';
    ar.answered(ev.code);
    if (news) toast('AR mode is on: pick up a wand and step into view');
  },
};

/** The microphone badge: on (listening), silent (switched off at the device), denied, off, failed. */
const EARS = {
  on: ['on', 'Say a spell!'],
  silent: ['muted', 'Microphone is off'],
  denied: ['muted', 'Tap to let me listen'],
};
function showEars(code) {
  const ears = $('#ears');
  const [look, words] = EARS[code] || [];
  ears.hidden = !look;
  ears.className = look || '';
  $('#ears-text').textContent = words || '';
}
$('#ears').addEventListener('click', () => bridge?.listen?.());

/**
 * Somebody said something. A spell's name turns the card to that spell and
 * says how to draw it; "next" and "back" turn the card.
 */
function heard(text) {
  const words = ` ${String(text).toLowerCase()} `;
  // The app's own listener names the spell outright; anything else is matched by ear.
  const key = String(text).trim().toLowerCase().replace(/ /g, '_');
  const spell = SPELL_SHAPES[key] ? { key, name: SPELL_SHAPES[key].name } : spellInWords(text);
  if (spell) {
    lessons.request(spell.key);
    return spell.name;
  }
  if (/ wands? (up|ready) /.test(words)) {
    // Only for somebody with a wand in their hand: "hands up!" across the room
    // sounds much the same, and should not stop a game nobody is playing.
    const held = [...players.values()].some((p) => !p.pretend && performance.now() - p.movedAt < 20000);
    if (!held) return null;
    ritual.begin();
    return 'wands up';
  }
  if (/ (next|skip|another) /.test(words)) lessons.skip(1);
  else if (/ (back|again|before) /.test(words)) lessons.skip(/ again /.test(words) ? 0 : -1);
  else return null;
  return 'turned';
}

window.tvwand = {
  onNative(events) {
    for (const ev of events) handlers[ev.type]?.(ev);
  },
};

// ---------- Wands up! ----------

ritual = startRitual($('#ritual'), {
  wands: () => [...players.values()].filter((p) => !p.pretend),
  say,
  chime,
  onLock: (player) => stage.joinFx(player.figure),
  onPhase: () => renderStatus(),
  onEnd({ changed }) {
    lastProgressAt = performance.now();
    renderStatus();
    if (changed) toast('The wands were the other way round. Fixed, and remembered.');
    say(LINES.ready, { now: true });
    lessons.skip(0); // show the card again and say what is on it
  },
});

// ---------- AR mode ----------

// The badge: [look, words]. Tapping it turns AR mode on and off, or asks for the camera.
const AR_BADGE = {
  ask: ['wanted', 'Tap for AR mode'],
  ready: ['on', 'AR mode'],
  looking: ['on', 'AR mode: step into view'],
  on: ['on live', 'AR mode'],
  off: ['muted', 'AR mode off'],
  denied: ['wanted', 'Tap to allow the camera'],
  blocked: ['muted', 'Camera blocked in Settings'],
  covered: ['muted', 'AR mode: camera is covered'],
  failed: ['muted', 'AR mode: no camera'],
};

ar = startAr({
  stage,
  players,
  permission: bridge?.camera?.(),
  onState(code) {
    const badge = $('#ar');
    const [look, words] = AR_BADGE[code] || [];
    badge.hidden = !look;
    badge.className = look || '';
    $('#ar-text').textContent = words || '';
  },
  onShow(on) {
    document.body.classList.toggle('ar', on);
    frameScene();
    chime('page');
    for (const p of players.values()) {
      p.setCasting(p.catcher.drawing);
      if (on && !p.pretend && p.figure !== p.avatar) stage.joinFx(p.figure);
    }
  },
  // Light the tip in its wizard's colour: pretty, and something for the camera to follow.
  onHeld(player) {
    if (performance.now() - player.lastCast.at < AFTER_CAST_MS) return;
    player.wand.runMacro(new Macro().ledHex(LED.TIP, hex6(player.design.trim), 5000)).catch(() => {});
  },
  onTip: () => toast('The wands were the other way round. Fixed, and remembered.'),
});
$('#ar').addEventListener('click', () => {
  const blocked = ar.state === 'blocked';
  const on = ar.toggle();
  if (blocked) toast('For AR mode, allow the camera for Wand Circle in Settings, under Apps');
  if (on && ar.allowed && ar.allowed !== 'allowed') bridge.look(); // the device puts its question; camera() has the answer
  else if (!blocked) toast(on ? 'AR mode is on: pick up a wand and step into view' : 'AR mode is off, and so is the camera');
});

// The first time real wands meet a circle whose tip setting nobody has
// checked, ask for a "Wands up!" without being told to. Once per launch.
let ritualOffered = false;
function wandIsMoving(player) {
  if (player.pretend) return;
  if (ritual.active) {
    ritual.join(player);
    return;
  }
  if (ritualOffered || tipSource() !== 'measured') return;
  ritualOffered = true;
  setTimeout(() => ritual.begin(), 1500);
}

$('#wands-up').addEventListener('click', () => ritual.begin());

// ---------- Remote control ----------

function recenterAll() {
  let n = 0;
  for (const p of players.values()) {
    p.tracker.recenter();
    n++;
  }
  if (n) toast('Re-centred: straight ahead is wherever the wands point now');
}

let demoCount = 0;
function addDemo() {
  const id = `demo-${demoCount}`;
  const wand = new NativeWand(id, `MCW-DEMO-${['A', 'B', 'C', 'D', 'E', 'F'][demoCount % 6]}${demoCount}`, nullTransport);
  demoCount++;
  const player = new Player(wand, { demo: true });
  players.set(id, player);
  player.demoCtl = startDemo(wand, { toRaw: bodyToRaw, next: demoCast });
  renderStatus();
}

/** Pretend wizards draw whatever is on the card, so the preview runs the real recogniser. */
function demoCast() {
  const key = lessons.aim;
  const outline = spellOutline(key);
  if (!outline) return null;
  const cast = castFromPolylines(key, [outline.map(([x, y]) => ({ x, y }))], 0.85);
  return { ...cast, announce: false, seconds: Math.max(0.7, cast.length / 1.5) };
}

/** Demo wizards exist for the desktop preview and for explicit ?demo, nothing else. */
function demosAllowed() {
  if (params.has('demo')) return true;
  return !bridge && !relayUrl;
}

function toggleDemo() {
  if (!demosAllowed()) return;
  const demos = [...players.entries()].filter(([, p]) => p.demo);
  if (demos.length) {
    for (const [id] of demos) removeWand(id);
    toast('Demo wizards dismissed');
  } else {
    [0, 900, 1800].forEach((ms) => setTimeout(addDemo, ms));
    toast('Demo wizards summoned (Menu again to dismiss)');
  }
  renderStatus();
}

function onKey(key) {
  if (key === 'center') recenterAll();
  else if (key === 'menu' && demosAllowed()) toggleDemo();
  else if (key === 'right') lessons.skip(1);
  else if (key === 'left') lessons.skip(-1);
  else if (key === 'up') ritual.begin();
}

// Keyboard equivalents, for testing in a desktop browser.
window.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') onKey('center');
  else if (e.key === 'm' || e.key === 'ContextMenu') onKey('menu');
  else if (e.key === 'ArrowRight') onKey('right');
  else if (e.key === 'ArrowLeft') onKey('left');
  else if (e.key === 'ArrowUp' || e.key === 'u') onKey('up');
});

// Touchscreens (Portal and similar): a tap on the picture re-centres, where
// there is no remote or keyboard. The things made for tapping (a name tag, the
// "Wands up!" button, the version label) do their own job instead.
{
  let downAt = 0;
  window.addEventListener('touchstart', () => { downAt = Date.now(); }, { passive: true });
  window.addEventListener('touchend', (e) => {
    if (!downAt) return;
    const control = e.target instanceof Element && e.target.closest('.tag, button, #version');
    if (!control && e.touches.length === 0 && Date.now() - downAt < 600) onKey('center');
    downAt = 0;
  }, { passive: true });
  window.addEventListener('touchcancel', () => { downAt = 0; }, { passive: true });
}

// ---------- Telemetry ----------

// Per-wand receive stats, for the debug panel. Nothing here is needed to play.
const stats = new Map(); // id -> {times, bytes, kinds, last, seenBytes, seenAt, bps}
let frames = 0;
let fps = 0;

function statFor(id) {
  let s = stats.get(id);
  if (!s) {
    s = { times: [], bytes: 0, kinds: new Map(), last: 0, seenBytes: 0, seenAt: 0, bps: 0 };
    stats.set(id, s);
  }
  return s;
}

const telemetry = $('#telemetry');

function setTelemetry(on) {
  telemetry.hidden = on === undefined ? !telemetry.hidden : !on;
  document.body.classList.toggle('telemetry', !telemetry.hidden); // the practice card makes room
  frameScene();
  if (telemetry.hidden) return;
  refreshTelemetry();
}

const deg = (rad) => `${(rad * 180 / Math.PI).toFixed(0)}°`;

function formatUptime(ms) {
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m} min` : m < 2880 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 1440)} days`;
}

function refreshTelemetry() {
  if (telemetry.hidden) return;
  const now = performance.now();
  const rows = [];

  const linkName = relayUrl ? 'relay' : bridge ? 'native BLE' : 'desktop preview';
  const relay = window.__relayStats;
  const linkState = relayUrl
    ? (relay?.connected ? '<span class="ok">up</span>' : '<span class="warn">down</span>')
    : (bridge ? '<span class="ok">up</span>' : '<span class="dim">—</span>');
  rows.push(`link    <span class="dim">${linkName}</span> ${linkState}`);
  if (relayUrl && relay) {
    rows.push(`relay   <span class="dim">${relay.url.replace(/^wss?:\/\//, '')}</span> ${relay.messages} msgs`
      + `${relay.lastAt ? ` · ${((now - relay.lastAt) / 1000).toFixed(1)}s ago` : ''}`
      + `${relay.rttMs === null ? '' : ` · ${relay.rttMs} ms`} · ${relay.drops} drop${relay.drops === 1 ? '' : 's'}`);
  }
  rows.push(`up      ${formatUptime(now)}${gripPreset ? ` · grip ${gripPreset}` : ''}`);
  rows.push(`casting <span class="dim">${easeName} · tip ${alignment().tip} (${tipSource()}${ritual.last.at ? `, ${ritual.last.votes} held up` : ''}) · card</span> ${spellName(lessons.aim)}`);
  rows.push(`scene   ${players.size} wand${players.size === 1 ? '' : 's'} · ${fps} fps`);
  const eye = ar.report;
  rows.push(`AR      ${eye.state}${eye.failure ? ` (${eye.failure})` : ''} · ${eye.people} in view · look ${eye.ms.join('/')} ms (following ${eye.following}) every ${eye.every} · shown ${eye.delay} ms late`);
  for (const w of eye.wands) {
    rows.push(`<span class="dim">        ${w.name} ${w.match ? `in hand ${w.match.person}${w.match.side}${w.match.sure ? '' : '?'}` : 'in nobody’s hand'}`
      + ` · ${w.likes.map(([k, v]) => `${k} ${v}`).join(' ')} · ${w.heading ? `heading by ${w.heading.by} ${w.heading.agree}` : 'heading not found yet'}</span>`);
  }

  for (const [id, p] of players) {
    const s = stats.get(id);
    const name = p.design.name;
    if (p.demo) {
      rows.push(`<div class="wand"><span class="name">${name}</span>\n<span class="dim">demo wand — no packets</span></div>`);
      continue;
    }

    // Packets and bytes per second, over a sliding second.
    if (s) {
      while (s.times.length && now - s.times[0] > 1000) s.times.shift();
      if (!s.seenAt) {
        s.seenAt = now;
        s.seenBytes = s.bytes;
      } else if (now - s.seenAt >= 1000) {
        s.bps = Math.round((s.bytes - s.seenBytes) * 1000 / (now - s.seenAt));
        s.seenAt = now;
        s.seenBytes = s.bytes;
      }
    }

    const rate = s ? `${s.times.length} pkt/s` : 'no packets';
    const age = s && s.last ? `${((now - s.last) / 1000).toFixed(2)}s` : '—';
    const batt = p.battery ? `${p.battery.level}%${p.battery.state === 'charging' ? ' ⚡' : ''}` : '—';
    const info = p.info || {};
    const meta = [info.wandType && info.wandType !== 'Unknown' ? info.wandType : null,
                  info.firmware ? `fw ${info.firmware}` : null,
                  info.serial ? `sn ${info.serial}` : null].filter(Boolean).join(' · ') || 'no device info yet';

    const e = eulerOf(p.tracker.q);
    const tilt = `tilt ${deg(e.pitch)} yaw ${deg(e.yaw)} roll ${deg(e.roll)}`;
    const kinds = s && s.kinds.size
      ? [...s.kinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => `0x${k}×${n}`).join(' ')
      : '—';

    const dots = [0, 1, 2, 3].map((i) => (p.grip & (1 << i) ? '●' : '○')).join('');
    const th = p.thresholds;
    const sens = th && th.some((v) => v !== null)
      ? [0, 1, 2, 3].map((i) => `${th[i] ?? '?'}/${th[i + 4] ?? '?'}`).join(' ')
      : '—';
    const cast = p.spells ? `${p.spells} cast · last ${p.lastSpell}` : 'no spells yet';
    const v = p.verdict;
    const drew = p.catcher.drawing ? '<span class="ok">drawing…</span>'
      : !v ? 'nothing drawn yet'
      : v.verdict === 'none' ? `no spell (best ${(v.score ?? 0).toFixed(2)})`
      : `${v.verdict} ${v.name} ${v.score.toFixed(2)}${v.tip ? ` · ${v.tip}` : ''}`;

    rows.push(`<div class="wand"><span class="name">${name}</span> <span class="dim">${id}</span>
<span>${rate} · ${s ? s.bps : 0} B/s · last ${age} · batt ${batt}</span>
<span class="dim">${meta}</span>
<span class="dim">${tilt} · ${kinds}</span>
<span class="dim">gyro at rest ${p.tracker.offsetKnown ? p.tracker.offset.map((v) => v.toFixed(3)).join(' ') : 'not measured yet'}</span>
<span>grip ${dots} <span class="dim">sens ${sens}</span> · ${cast}</span>
<span class="dim">tip ${p.catcher.speed.toFixed(1)} rad/s · look ${p.matchMs.toFixed(1)} ms · ${drew}</span></div>`);
  }

  $('#telemetry-body').innerHTML = rows.join('\n');
}

// Tap the version label, or press T, to show or hide the panel.
$('#version').addEventListener('click', () => setTelemetry());
window.addEventListener('keydown', (e) => {
  if (e.key === 't' || e.key === 'T') setTelemetry();
});
setInterval(() => {
  fps = frames;
  frames = 0;
  refreshTelemetry();
}, 1000);
if (params.has('telemetry')) setTelemetry(true);

// ---------- Run ----------

stage.onFrame((dt) => {
  frames++;
  ritual.tick();
  ar.tick(dt);
  for (const p of players.values()) p.frame(dt);
  for (const p of departing) {
    p.avatar.update(dt, null);
    if (p.avatar.leftOver) departing.delete(p);
  }
});
setInterval(() => { for (const p of players.values()) p.watchdog(); }, 2000);

// For poking at from chrome://inspect (adb) or a desktop devtools console.
window.wandCircle = { stage, players, lessons, heard, ritual, ar, voiceCheck };
listenInBrowser(heard);

// A card nobody has got for a while: say how to draw it again.
setInterval(() => {
  if (!players.size || ritual.active || performance.now() - lastProgressAt < 35_000) return;
  lastProgressAt = performance.now();
  say(lessons.lesson.say, { quietFor: 6000 });
}, 5000);

renderStatus();
// ?demowands=N stands in N demo wizards, handy for checking the layout of a crowd.
const extraDemos = Number(params.get('demowands') || 0);
if (extraDemos > 0) for (let i = 0; i < Math.min(extraDemos, 24); i++) setTimeout(addDemo, i * 150);
if (bridge) $('#version').textContent = `v${bridge.version()}`;
if (relayUrl) {
  // Wands are reached through a relay host; this device's own radio is left alone.
  wandTransport = startRelay(relayUrl, (ev) => handlers[ev.type]?.(ev));
}
// Always tell the native side the page is up: besides starting Bluetooth (which
// it skips by itself when a relay is set) this is what lets remote keys through.
if (bridge) bridge.ready();
else if (!relayUrl && !params.has('nodemo')) toggleDemo(); // a desktop preview: show demo wands

// ---------- Staying up ----------

// The page is left running for weeks. Two things can quietly wear it down: a
// lost WebGL context (the GPU process restarting leaves a black canvas), and
// whatever slow leak a browser accumulates. A reload cures both, and with no
// wand in the circle nobody sees it happen.
const REFRESH_AFTER_MS = 12 * 3600_000;
const QUIET_MS = 10 * 60_000;
let emptySince = performance.now();
$('#stage').addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  console.log('WebGL context lost: reloading');
  setTimeout(() => location.reload(), 1500);
});
setInterval(() => {
  const now = performance.now();
  if (players.size) {
    emptySince = 0;
    return;
  }
  if (!emptySince) emptySince = now;
  if (now > REFRESH_AFTER_MS && now - emptySince > QUIET_MS) location.reload();
}, 60_000);
