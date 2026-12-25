// ar.js — AR mode: the screen as a magic mirror.
//
// While somebody has a wand in their hand, the camera looks for people. When it
// finds them the moonlit circle gives way to the camera's picture, everybody in
// it is in a witch's or wizard's costume (outfit.js), and spells fly from the
// wands they are really holding. Whoever holds a wand wears its character's
// costume with their score on it; the others get one from the wardrobe. When
// nobody can be seen the circle comes back. With no wand in anybody's hand the
// camera is off.
//
//   ar-worker.js   finds people's joints in a frame
//   people.js      keeps track of who is who, and where they were at any moment
//   pairing.js     works out whose hand each wand is in
//   calibrate.js   lines each wand up with the arm that holds it
//
// Finding people takes longer than a frame lasts, so the picture is shown a
// fraction of a second late: late enough that the costume can be drawn on the
// very frame it was measured from, and does not swim about on the person.
//
// The picture is used for that and nothing else. It is not recorded, and it
// does not leave this page.

import * as THREE from 'three';
import { designFor } from './avatar.js';
import { Outfit } from './outfit.js';
import { J, JOINTS, People, View, forearm, handAt, handSeen } from './people.js';
import { Pairing, WandMotion } from './pairing.js';
import { Calibrator } from './calibrate.js';
import { quatFromYaw, quatMultiply, tipOf } from './orientation.js';
import { recall, remember, setTip } from './tracker.js';

const FILES = 'vendor/mediapipe/';
const HELD_MS = 45_000; // a wand that moved this recently is in somebody's hand
const LINGER_MS = 20_000; // the camera stays on this long after the last of them
const UNLOAD_MS = 5 * 60_000; // and the tracker stays loaded for this long
const MATCH_MS = 250;
const LADDER = [1, 2, 4]; // how many people each tracker can follow: the more, the slower
const COUNT_MS = 2500; // how often to look whether there are more than the one in use can follow
const ALONE_MS = 4000; // people who left are expected back for this long
const HIDE_MS = 3500; // nobody to dress for this long: back to the circle
const FRAMES = 11; // of the picture kept, to show it late
const LATEST_MS = [240, 280, 330]; // the latest it is shown, by tracker
const UNWORN_MS = 700; // a wand that lost sight of its holder keeps them for this long
const GLANCE_MS = 1200; // how often to check that the camera can see anything at all
const DARK = 14; // of 255: nothing brighter than this in the whole picture means the camera is covered
const LIGHT_REACH = 0.48; // metres around the fist to look for the light on the tip
const RETRY_MS = 30_000;

const QUAD_VS = 'uniform vec2 uCrop; varying vec2 vAt; void main(){ vAt = vec2(0.5 - position.x * 0.5 * uCrop.x, 0.5 - position.y * 0.5 * uCrop.y); gl_Position = vec4(position.xy, 0.0, 1.0); }';
const QUAD_FS = 'uniform sampler2D uPicture; uniform float uDim; varying vec2 vAt; void main(){ gl_FragColor = vec4(texture2D(uPicture, vAt).rgb * uDim, 1.0); }';

const absolute = (name) => new URL(FILES + name, location.href).href;

/** One tracker in a worker of its own. It takes one frame at a time. */
class Looker {
  constructor(people, onReport, onFail) {
    this.ready = false;
    this.busy = false;
    this.ms = 0;
    this.looks = 0;
    this.people = people;
    this.worker = new Worker('ar-worker.js');
    this.worker.onerror = (e) => onFail(e.message || 'the tracker did not load');
    this.worker.onmessage = ({ data }) => {
      if (data.ready) this.ready = true;
      else if (data.failed) onFail(data.failed);
      else if (data.stumbled) console.log(`AR: the tracker stumbled: ${data.stumbled}`);
      else {
        this.busy = false;
        if (!data.only && this.looks++) this.ms += (data.ms - this.ms) * (this.ms ? 0.1 : 1); // the first look is slow, and says nothing about the rest
        onReport(data);
      }
    };
    this.worker.postMessage({
      start: {
        people,
        files: {
          bundle: absolute('vision_bundle.mjs'), loader: absolute('vision_wasm_internal.js'),
          wasm: absolute('vision_wasm_internal.wasm'), model: absolute('pose_landmarker_lite.task'),
        },
      },
    });
  }

  get idle() { return this.ready && !this.busy; }

  /** @param frame a VideoFrame or ImageBitmap; it is the worker's from here on */
  look(frame, t, how) {
    this.busy = true;
    this.worker.postMessage({ frame, t, ...how }, [frame]);
  }

  stop() { this.worker.terminate(); }
}

/**
 * @param stage the Stage
 * @param players Map of id -> Player (app.js)
 * @param permission what the device says about the camera: allowed, ask, refused or blocked (undefined: it does not say)
 * @param onState(code) for the badge: unavailable, off, ask, ready, looking, on, denied, blocked, covered, failed
 * @param onShow(shown) AR mode came on or went off
 * @param onHeld(player) called every few seconds for a wand the camera is following
 * @param onTip() the camera found that the wands' ends were swapped, and put it right
 */
export function startAr({ stage, players, permission, onState = () => {}, onShow = () => {}, onHeld = () => {}, onTip = () => {} }) {
  const view = new View(stage.fov);
  const people = new People(view);
  const pairing = new Pairing();
  const wands = new Map(); // player -> { motion, cal, wears, match, heldAt }
  const wardrobe = new Map(); // person id -> a costume somebody is wearing, see dress()
  let supported = false; // the tracker's files are in this build, and the page may use a camera
  let enabled = recall('ar') !== 'off';
  let screenOn = true;
  let state = '';
  let camera = null; // { video, stream }
  let opening = false;
  let retryAt = 0;
  let allowed = permission; // the device's answer about the camera, as last heard
  let refused = permission === 'refused' || permission === 'blocked'; // wait to be asked
  const lookers = []; // one per step of the LADDER
  let rung = 0; // which of them is in charge
  let fullAt = -Infinity; // when it last had as many people as it is needed for
  let countedAt = -Infinity;
  let wantedAt = -Infinity;
  let shown = false;
  let dressedAt = -Infinity;
  let matchedAt = 0;
  let delay = 130; // ms the picture is shown late
  let lookEvery = 90;
  let lastLook = 0;
  let looks = 0;
  let checkedDarkAt = 0;
  let dark = 0;
  let failure = '';
  let lightsAsked = new Map(); // wand id -> where it was asked for, in scene metres

  // ---------- The picture ----------

  const frames = []; // { t, texture }, a ring
  let nextFrame = 0;
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    uniforms: { uPicture: { value: null }, uCrop: { value: new THREE.Vector2(1, 1) }, uDim: { value: 0.94 } },
    vertexShader: QUAD_VS, fragmentShader: QUAD_FS, depthTest: false, depthWrite: false, toneMapped: false,
  }));
  quad.frustumCulled = false;
  quad.renderOrder = -1000;
  quad.visible = false;
  const layer = new THREE.Group();
  layer.visible = false;
  layer.add(quad);
  stage.scene.add(layer);

  function keepFrame(picture, t) {
    let f = frames[nextFrame];
    if (!f) {
      const texture = new THREE.Texture(picture);
      // Sent whole each time, as three.js does for videos: a browser has a
      // short way to the graphics chip for that, and only for that.
      texture.isVideoTexture = true;
      texture.update = () => {};
      texture.generateMipmaps = false;
      texture.minFilter = texture.magFilter = THREE.LinearFilter;
      texture.flipY = false;
      frames[nextFrame] = f = { t: 0, texture };
    }
    f.t = t;
    f.texture.image = picture;
    f.texture.needsUpdate = true;
    stage.renderer.initTexture(f.texture); // copied now: the camera will have moved on when it is drawn
    nextFrame = (nextFrame + 1) % FRAMES;
  }

  function dropFrames() {
    for (const f of frames) f.texture.dispose();
    frames.length = 0;
    nextFrame = 0;
    quad.material.uniforms.uPicture.value = null;
    quad.visible = false;
  }

  /** The newest frame at least `delay` old (or the oldest there is). */
  function frameFor(t) {
    let best = null;
    for (const f of frames) if (f.t <= t && (!best || f.t > best.t)) best = f;
    return best ?? frames.reduce((a, b) => (!a || b.t < a.t ? b : a), null);
  }

  // ---------- The camera ----------

  function set(next) {
    if (next === state) return;
    state = next;
    onState(next);
  }

  /** The state with the camera off. What stands in the way is said at once, not when a wand is picked up. */
  function resting() {
    if (!supported) return 'unavailable';
    if (!enabled) return 'off';
    if (refused) return allowed === 'blocked' ? 'blocked' : 'denied';
    return allowed === 'ask' ? 'ask' : 'ready';
  }

  async function openCamera() {
    if (opening || camera || performance.now() < retryAt) return;
    opening = true;
    if (state !== 'covered') set('looking');
    try {
      let stream = await navigator.mediaDevices.getUserMedia(wish());
      // A device can have more than one camera facing its owner. The first is
      // the one meant to be shared; on a Portal the second belongs to the
      // system, and taking it would leave the first with no picture.
      const list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && /facing front/.test(d.label));
      const number = (d) => Number(/camera2? (\d+)/.exec(d.label)?.[1] ?? 99);
      const first = list.sort((a, b) => number(a) - number(b))[0];
      const got = stream.getVideoTracks()[0];
      if (first && got.getSettings().deviceId !== first.deviceId && got.label !== first.label) {
        stream.getTracks().forEach((t) => t.stop());
        stream = await navigator.mediaDevices.getUserMedia(wish(first.deviceId));
      }
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.className = 'ar-eye';
      video.srcObject = stream;
      document.body.append(video);
      camera = { video, stream };
      const track = stream.getVideoTracks()[0];
      track.addEventListener('ended', () => {
        closeCamera();
        retryAt = performance.now() + RETRY_MS;
        set('covered'); // a switch on the device, or something more important wanted it
      });
      await video.play();
      video.width = video.videoWidth;
      video.height = video.videoHeight;
      const s = track.getSettings();
      console.log(`AR: camera "${track.label}" ${video.videoWidth}x${video.videoHeight} at ${s.frameRate ?? '?'}`);
      video.requestVideoFrameCallback(onFrame);
      refused = false;
      allowed &&= 'allowed';
    } catch (err) {
      closeCamera();
      console.log(`AR: no camera: ${err.name}: ${err.message}`);
      refused = err.name === 'NotAllowedError';
      retryAt = performance.now() + RETRY_MS;
      failure = `${err.name}`;
      set(refused ? resting() : 'failed');
    } finally {
      opening = false;
    }
  }

  function wish(deviceId) {
    return {
      audio: false,
      video: {
        width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 },
        ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'user' } }),
      },
    };
  }

  function dropMatches() {
    for (const [player, w] of wands) {
      w.match = null;
      pairing.drop(player.wand.id);
    }
  }

  function closeCamera() {
    if (!camera) return;
    camera.stream.getTracks().forEach((t) => t.stop());
    camera.video.srcObject = null;
    camera.video.remove();
    camera = null;
    people.forget();
    dropMatches();
    dark = 0;
    show(false);
    dropFrames();
  }

  function load() {
    const failed = (why) => {
      console.log(`AR: ${why}`);
      failure = why;
      supported = false;
      closeCamera();
      unload();
      set('failed');
    };
    // One after the other: all at once would stop the game. The next one up is
    // loaded once the one in charge is at work, so that it is there when needed.
    const n = lookers.length;
    if (n < LADDER.length && (!n || (n <= rung + 1 && lookers[n - 1].looks))) lookers.push(new Looker(LADDER[n], (r) => report(r, n), failed));
  }

  function unload() {
    for (const l of lookers) l.stop();
    lookers.length = 0;
    rung = 0;
  }

  function onFrame(now, meta) {
    if (!camera) return;
    const { video } = camera;
    video.requestVideoFrameCallback(onFrame);
    const t = meta.captureTime ?? now;
    view.picture = video.videoWidth / Math.max(1, video.videoHeight);
    // One tracker looks at a time. Now and then it is the next one up, in case
    // somebody has joined the people the one in charge can follow.
    let who = lookers[rung];
    if (lookers.some((l) => l.busy)) who = null;
    else if (now - countedAt > COUNT_MS && lookers[rung + 1]?.idle && people.list.length >= LADDER[rung]) {
      countedAt = now;
      who = lookers[rung + 1];
    }
    const keep = dark < 2 && (people.list.length || shown);
    if (!keep && !who?.idle) return;
    // A handle on the frame, not a copy of it: whoever uses it does the work, and that is not this thread.
    let frame;
    try {
      frame = new VideoFrame(video);
    } catch {
      return; // the picture went away under us
    }
    if (keep) keepFrame(frame, t);
    if (!who?.idle) {
      frame.close();
      return;
    }
    const glance = now - checkedDarkAt > GLANCE_MS;
    if (glance) checkedDarkAt = now;
    // In the dark a tracker sees people who are not there, so then it only checks for light.
    if (dark < 2) who.look(frame, t, { lights: lightsWanted(t), glance });
    else if (glance) who.look(frame, t, { glance, only: true });
    else frame.close();
  }

  function glanced(bright) {
    dark = bright < DARK ? dark + 1 : 0;
    if (dark === 2) {
      people.forget();
      dropMatches();
      dressedAt = -Infinity;
      show(false);
      set('covered');
    } else if (!dark && state === 'covered') {
      set('looking');
    }
  }

  // ---------- What the trackers saw ----------

  function report({ t, people: seen, lights, bright, only }, from) {
    const now = performance.now();
    if (!camera) return;
    if (bright !== null) glanced(bright);
    if (only || dark >= 2) return;
    const needed = LADDER.findIndex((n) => n >= seen.length);
    if (from >= rung && needed >= rung) {
      rung = needed;
      fullAt = now;
    } else if (from === rung && now - fullAt > ALONE_MS) {
      rung = needed;
      fullAt = now;
    }
    // One that can only follow some of the people says nothing about the rest.
    if (from < rung || t <= lastLook) return;
    if (lastLook && t - lastLook < 1000) lookEvery += (t - lastLook - lookEvery) * 0.1;
    lastLook = t;
    looks++;
    // Late enough to have been measured, and a little more so that frames
    // between two looks fall between two measurements; but still a mirror.
    const wanted = Math.min(LATEST_MS[rung], Math.max(60, now - t + lookEvery * 0.35));
    delay += (wanted - delay) * 0.06;
    people.take(t, seen);
    for (const person of people.list) if (person.lastAt === t) pairing.watch(person);
    for (const [player, w] of wands) {
      const person = w.match && people.get(w.match.person);
      if (!person || person.lastAt !== t || !w.match.sure) continue;
      const { p } = person.last;
      const { side } = w.match;
      w.cal.look(t, forearm(p, side), Math.max(0, handSeen(p, side) - 0.3) / 0.7);
      const light = lights.find((l) => l.id === player.wand.id);
      const asked = lightsAsked.get(player.wand.id);
      if (!light || !asked) continue;
      const fist = handAt(p, side);
      // The picture is mirrored: right in it is left on screen.
      const x = asked[0] - light.x * LIGHT_REACH - fist[0], y = asked[1] - light.y * LIGHT_REACH - fist[1];
      w.cal.light(t, x, y);
      const heading = w.cal.lightHeading;
      const past = player.tracker.at(t);
      if (heading && past && w.wears) {
        const d = toScene(player, past.q);
        const dx = x - d[0] * heading.reach, dy = y - d[1] * heading.reach;
        if (Math.hypot(dx, dy) < 0.13) w.offBy = { x: dx, y: dy, at: now };
        w.wears.outfit.reach += (heading.reach - w.wears.outfit.reach) * 0.1;
      }
    }
  }

  /** Where to look for the light of each wand being followed. */
  function lightsWanted(t) {
    lightsAsked = new Map();
    const out = [];
    for (const [player, w] of wands) {
      const person = w.match?.sure && people.get(w.match.person);
      if (!person) continue;
      const [x, y, z] = handAt(person.at(t), w.match.side);
      const { at, size } = view.toPicture(x, y, -z);
      lightsAsked.set(player.wand.id, [x, y]);
      out.push({ id: player.wand.id, x: at[0], y: at[1], r: size * LIGHT_REACH });
    }
    return out;
  }

  /** Which way a wand points, in the scene: x right on screen, y up, z out of it. */
  function toScene(player, q) {
    const [x, y, z] = tipOf(quatMultiply(quatFromYaw(player.tracker.yawOffset), q));
    return [-y, z, x];
  }

  // ---------- Who has which wand ----------

  const wandsHeld = () => [...players.values()].filter((p) => !p.pretend && performance.now() - p.movedAt < HELD_MS);

  function entry(player) {
    let w = wands.get(player);
    if (!w) {
      w = { motion: new WandMotion(), cal: new Calibrator(player.tracker), wears: null, match: null, heldAt: -Infinity, offBy: null };
      wands.set(player, w);
    }
    return w;
  }

  function match(now) {
    const here = wandsHeld();
    const held = pairing.match(here.map((p) => ({ id: p.wand.id, motion: entry(p).motion })), people.list, now, people.away);
    const votes = [];
    for (const [player, w] of wands) {
      const m = held.get(player.wand.id) ?? null;
      if (m && w.match && m.person !== w.match.person) w.cal.reset();
      w.match = m;
      if (!m) continue;
      if (m.sure) votes.push(w.cal.tipVote());
      if (m.sure && now - w.heldAt > 4000 && now - player.movedAt < 10_000) {
        w.heldAt = now;
        onHeld(player);
      }
    }
    dress(now);
    // Which end is the tip is one setting for all the wands, so most must agree.
    const sure = votes.filter(Boolean);
    if (sure.length * 2 > votes.length && sure.every((v) => v === sure[0]) && setTip(sure[0])) {
      for (const w of wands.values()) w.cal.reset();
      onTip();
    }
  }

  // ---------- The wardrobe ----------

  /** A costume for somebody without a wand: the same again for whoever comes next, in a robe nobody else has on. */
  function spare(me) {
    const others = [...wardrobe.values()].filter((c) => c !== me);
    const person = people.get(me.person);
    const before = person?.spare; // somebody who was only out of view for a moment gets their own back
    if (before && !others.some((c) => c.slot === before.slot || c.outfit.design.robe === before.design.robe)) {
      me.slot = before.slot;
      return before.design;
    }
    let slot = 0;
    while (others.some((c) => c.slot === slot)) slot++;
    me.slot = slot;
    const robes = new Set(others.map((c) => c.outfit.design.robe));
    for (const p of players.values()) robes.add(p.design.robe);
    const kind = slot % 2 ? 'witch' : 'wizard'; // by turns, not by looking at anybody
    let design = designFor(`guest ${slot}`, kind);
    for (let i = 1; robes.has(design.robe) && i < 30; i++) design = designFor(`guest ${slot}.${i}`, kind);
    if (person) person.spare = { slot, design };
    return design;
  }

  /** What a player's robe says. */
  const scoreOf = (player) => ({
    stars: player.stars,
    name: player.design.name.split(' ')[0],
    low: ['low', 'critical'].includes(player.battery?.state),
  });

  /** Everybody in view is in costume: their wand's, or a spare one. */
  function dress(now) {
    const holders = new Map(); // person id -> player
    for (const [player, w] of wands) if (w.match) holders.set(w.match.person, player);
    for (const person of people.list) {
      if (person.looks.length < 2) continue; // seen once: perhaps not a person
      dressedAt = now;
      const player = holders.get(person.id) ?? null;
      let c = wardrobe.get(person.id);
      if (!c) {
        c = { person: person.id, player: null, playerAt: 0, slot: null, side: null, pose: null, outfit: null };
        c.outfit = new Outfit(player?.design ?? spare(c));
        layer.add(c.outfit.parts);
        wardrobe.set(person.id, c);
      }
      c.outfit.stay();
      if (player) {
        c.playerAt = now;
        if (c.player !== player) {
          for (const [other, w] of wands) if (w.wears === c || other === player) w.wears = null;
          for (const o of wardrobe.values()) if (o.player === player) undress(o);
          if (c.player) c.player.avatar.worn = false;
          c.player = player;
          c.slot = null;
          wands.get(player).wears = c;
          if (c.outfit.design !== player.design) c.outfit.restyle(player.design);
          if (shown && c.pose) stage.joinFx(c.outfit);
        }
      } else if (c.player && now - c.playerAt > UNWORN_MS) {
        undress(c);
      }
      c.outfit.wear(c.player ? scoreOf(c.player) : null);
    }
  }

  /** This person's wand is not theirs after all, or not any more. */
  function undress(c) {
    const w = wands.get(c.player);
    if (w?.wears === c) w.wears = null;
    c.player.avatar.worn = false;
    c.player = null;
    c.outfit.restyle(spare(c));
    c.outfit.wear(null);
  }

  function putAway(c) {
    if (c.player) {
      const w = wands.get(c.player);
      if (w?.wears === c) w.wears = null;
      c.player.avatar.worn = false;
    }
    c.outfit.dispose();
    c.outfit.parts.removeFromParent();
    wardrobe.delete(c.person);
  }

  // ---------- On and off ----------

  function show(on) {
    if (on === shown) return;
    shown = on;
    layer.visible = on;
    stage.setAr(on);
    for (const [player, w] of wands) player.avatar.worn = Boolean(on && w.wears && w.wears.outfit.gone === null);
    onShow(on);
    if (camera) set(on ? 'on' : 'looking');
  }

  // The spell card stands on the left, unless somebody does.
  let cardRight = false;
  let cardWrongFor = 0;
  function placeCard() {
    const inWay = (from, to) => people.list.some((person) => {
      const { p } = person.last;
      return [0, J.shoulderL, J.shoulderR, J.wristL, J.wristR].some((j) => {
        const x = 0.5 + p[j * 4] / (-p[j * 4 + 2] * 2 * Math.tan(THREE.MathUtils.degToRad(stage.fov) / 2) * view.aspect);
        return p[j * 4 + 3] > 0.4 && x > from && x < to;
      });
    });
    const left = inWay(0, 0.23), right = inWay(0.77, 1);
    cardWrongFor = (cardRight ? right && !left : left && !right) ? cardWrongFor + 1 : 0;
    if (cardWrongFor * MATCH_MS < 1500) return;
    cardWrongFor = 0;
    cardRight = !cardRight;
    document.body.classList.toggle('card-right', cardRight);
  }

  /** Call every frame, before the players are drawn. */
  function tick(dt) {
    const now = performance.now();
    if (supported && enabled && screenOn && wandsHeld().length) wantedAt = now;
    const want = supported && enabled && screenOn && now - wantedAt < LINGER_MS;
    if (want && !refused) {
      load();
      if (!camera) openCamera();
    } else if (camera) {
      closeCamera();
    }
    if (!camera && !opening && !['failed', 'covered'].includes(state)) set(resting());
    if (!camera && lookers.length && now - wantedAt > UNLOAD_MS) unload();

    people.expire(now - delay);
    if (camera && now - matchedAt > MATCH_MS) {
      matchedAt = now;
      match(now);
      if (shown) placeCard();
    }
    // The costumes are drawn for the very moment the picture behind them was taken.
    const f = frameFor(now - delay);
    const at = f && shown ? f.t : now - delay;
    view.aspect = stage.camera.aspect;
    for (const [player, w] of wands) {
      if (players.get(player.wand.id) !== player) { // the wand has left
        if (w.wears) undress(w.wears);
        wands.delete(player);
        pairing.drop(player.wand.id);
        continue;
      }
      if (w.match) w.cal.steer(dt);
      else player.tracker.autoRecenter = true;
    }
    for (const c of [...wardrobe.values()]) {
      const { outfit, player } = c;
      const person = people.get(c.person);
      if (!person) outfit.leave();
      if (outfit.leftOver || (!person && !c.pose)) {
        putAway(c);
        continue;
      }
      if (person) (c.pose ??= new Float32Array(JOINTS * 4)).set(person.at(at));
      if (!c.pose) continue;
      if (!player) {
        outfit.update(dt, c.pose, null, null);
        continue;
      }
      const w = wands.get(player);
      if (w.match && c.side !== w.match.side) {
        c.side = w.match.side;
        outfit.trailFrom = null; // the line it was drawing does not leap from hand to hand
      }
      const past = player.tracker.at(at);
      const q = past?.q ?? (now - player.tracker.lastSampleAt < 20_000 && player.tracker.filter.ready ? player.tracker.filter.q : null);
      const near = w.offBy && now - w.offBy.at < 500 ? w.offBy : { x: 0, y: 0 };
      outfit.nudge.x += (near.x - outfit.nudge.x) * (1 - Math.exp(-dt * 8));
      outfit.nudge.y += (near.y - outfit.nudge.y) * (1 - Math.exp(-dt * 8));
      if (outfit.design !== player.design) outfit.restyle(player.design);
      outfit.update(dt, c.pose, c.side ?? 'R', q && outfit.dir.clone().fromArray(toScene(player, q)));
      player.avatar.worn = shown && outfit.gone === null;
    }

    if (f) {
      quad.visible = true;
      quad.material.uniforms.uPicture.value = f.texture;
      const { aspect, picture } = view;
      quad.material.uniforms.uCrop.value.set(Math.min(1, aspect / picture), Math.min(1, picture / aspect));
    }
    if (camera && f && now - dressedAt < 300 && [...wardrobe.values()].some((c) => c.pose)) show(true);
    else if (shown && now - dressedAt > HIDE_MS) show(false);
  }

  (async () => {
    try {
      if (new URLSearchParams(location.search).has('noar')) throw new Error('turned off');
      const there = await fetch(absolute('vision_bundle.mjs'), { method: 'HEAD' });
      supported = there.ok && Boolean(navigator.mediaDevices?.getUserMedia) && 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
    } catch { /* not in this build */ }
    if (!supported) set('unavailable');
  })();

  return {
    tick,
    get shown() { return shown; },
    get state() { return state; },

    /** One wand sample, from MotionTracker.onSample. */
    sample(player, t, q, speed) { entry(player).motion.sample(t, q, speed); },

    /** The costume this player's person is wearing on screen, or null. */
    figure(player) {
      const o = shown ? wands.get(player)?.wears?.outfit : null;
      return o && o.gone === null && o.age > 0 ? o : null;
    },

    /** What the device last said about the camera (see `permission`). */
    get allowed() { return allowed; },

    /** The badge was tapped: turn AR mode on or off, or try the camera again. @returns whether it is on */
    toggle() {
      if (['ask', 'denied', 'blocked', 'failed'].includes(state)) {
        if (!allowed) refused = false; // no device to put the question: opening the camera does
        retryAt = 0;
        state = '';
        return true;
      }
      enabled = !enabled;
      remember('ar', enabled ? 'on' : 'off');
      retryAt = 0;
      if (state === 'covered') state = '';
      return enabled;
    },

    /** The app went off screen, or came back. Nobody looking: the camera is off. */
    screen(on) {
      screenOn = on;
      if (!on) closeCamera();
      else retryAt = 0;
    },

    /** The camera question on the device was answered, or its settings were changed. */
    answered(code) {
      if (code === allowed && refused === (code !== 'allowed' && code !== 'ask')) return;
      allowed = code;
      refused = code === 'refused' || code === 'blocked';
      retryAt = 0;
      if (refused) closeCamera();
      if (state === 'failed') state = '';
    },

    /** For the debug panel: how it is going, in numbers. No pictures. */
    get report() {
      return {
        state, shown, allowed, failure, following: LADDER[rung], people: people.list.length, dressed: wardrobe.size, looks,
        delay: Math.round(delay), every: Math.round(lookEvery),
        ms: LADDER.map((_, i) => Math.round(lookers[i]?.ms ?? 0)), loaded: LADDER.map((_, i) => Boolean(lookers[i]?.ready)),
        wands: [...wands].map(([player, w]) => ({
          name: player.wand.name, match: w.match && { ...w.match }, likes: pairing.likes(player.wand.id).map(([k, v]) => [k, +v.toFixed(2)]),
          heading: w.cal.target === null ? null : { by: w.cal.lightHeading ? 'light' : 'arm', agree: +w.cal.agreement.toFixed(2) },
          lights: w.cal.lights.length,
        })),
      };
    },
    wands,
  };
}
