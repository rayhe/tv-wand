// ar.js — AR mode: the screen as a magic mirror.
//
// While somebody has a wand in their hand, the camera looks for them. When it
// finds them the moonlit circle gives way to the camera's picture, the person
// holding the wand is in a witch's or wizard's costume (outfit.js), and spells
// fly from the wand they are really holding. When nobody can be seen the
// circle comes back. With no wand in anybody's hand the camera is off.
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
const COUNT_MS = 2000; // how often, with one person in view, to look whether there are more
const ALONE_MS = 4000; // two people are expected back for this long
const HIDE_MS = 3500; // nobody to dress for this long: back to the circle
const FRAMES = 9; // of the picture kept, to show it late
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
    this.people = people;
    this.worker = new Worker('ar-worker.js');
    this.worker.onerror = (e) => onFail(e.message || 'the tracker did not load');
    this.worker.onmessage = ({ data }) => {
      if (data.ready) this.ready = true;
      else if (data.failed) onFail(data.failed);
      else if (data.stumbled) console.log(`AR: the tracker stumbled: ${data.stumbled}`);
      else {
        this.busy = false;
        this.ms += (data.ms - this.ms) * (this.ms ? 0.1 : 1);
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

  async look(video, t, lights) {
    this.busy = true;
    try {
      const frame = await createImageBitmap(video);
      this.worker.postMessage({ frame, t, lights }, [frame]);
    } catch {
      this.busy = false; // the picture went away under us
    }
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
  const wands = new Map(); // player -> { motion, cal, outfit, seenAt, match, heldAt }
  let supported = false; // the tracker's files are in this build, and the page may use a camera
  let enabled = recall('ar') !== 'off';
  let screenOn = true;
  let state = '';
  let camera = null; // { video, stream }
  let opening = false;
  let retryAt = 0;
  let allowed = permission; // the device's answer about the camera, as last heard
  let refused = permission === 'refused' || permission === 'blocked'; // wait to be asked
  let solo = null; // quick, one person
  let crowd = null; // slower, several
  let several = false; // which of them is in charge
  let severalAt = -Infinity;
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

  function keepFrame(video, t) {
    let f = frames[nextFrame];
    if (!f) {
      const texture = new THREE.Texture(video);
      texture.generateMipmaps = false;
      texture.minFilter = texture.magFilter = THREE.LinearFilter;
      texture.flipY = false;
      frames[nextFrame] = f = { t: 0, texture };
    }
    f.t = t;
    f.texture.image = video;
    f.texture.needsUpdate = true;
    stage.renderer.initTexture(f.texture); // copied now: the video will have moved on when it is drawn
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
    people.list = [];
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
    solo ??= new Looker(1, (r) => report(r, false), failed);
    // The second is only loaded once the first is up: two at once would stop the game.
    if (solo.ready) crowd ??= new Looker(wandsHeld().length > 2 ? 3 : 2, (r) => report(r, true), failed);
  }

  function unload() {
    solo?.stop();
    crowd?.stop();
    solo = crowd = null;
    several = false;
  }

  function onFrame(now, meta) {
    if (!camera) return;
    const { video } = camera;
    video.requestVideoFrameCallback(onFrame);
    const t = meta.captureTime ?? now;
    view.picture = video.videoWidth / Math.max(1, video.videoHeight);
    if (now - checkedDarkAt > 1200) {
      checkedDarkAt = now;
      dark = brightest(video) < DARK ? dark + 1 : 0;
      if (dark === 2) {
        people.list = [];
        dropMatches();
        dressedAt = -Infinity;
        show(false);
        set('covered');
      } else if (!dark && state === 'covered') {
        set('looking');
      }
    }
    if (dark >= 2) return; // nothing to see, and a tracker sees people in the dark
    if (people.list.length || shown) keepFrame(video, t);
    if (several && crowd?.idle) crowd.look(video, t, lightsWanted(t));
    else if (!several && solo?.idle) solo.look(video, t, lightsWanted(t));
    if (!several && crowd?.idle && now - countedAt > COUNT_MS) {
      countedAt = now;
      crowd.look(video, t, null);
    }
  }

  let tiny = null;
  function brightest(video) {
    tiny ??= Object.assign(document.createElement('canvas'), { width: 16, height: 9 }).getContext('2d', { willReadFrequently: true });
    tiny.drawImage(video, 0, 0, 16, 9);
    return tiny.getImageData(0, 0, 16, 9).data.reduce((a, v, i) => (i % 4 === 3 ? a : Math.max(a, v)), 0);
  }

  // ---------- What the trackers saw ----------

  function report({ t, people: seen, lights }, fromCrowd) {
    const now = performance.now();
    if (!camera || dark >= 2) return;
    if (fromCrowd) {
      if (seen.length > 1) {
        severalAt = now;
        several = true;
      } else if (several && now - severalAt > ALONE_MS) {
        several = false;
      }
    }
    if (fromCrowd !== several && !(fromCrowd && seen.length > 1)) return; // only the one in charge says where people are
    if (t <= lastLook) return;
    if (lastLook && t - lastLook < 1000) lookEvery += (t - lastLook - lookEvery) * 0.1;
    lastLook = t;
    looks++;
    // Late enough to have been measured, and a little more so that frames
    // between two looks fall between two measurements; but still a mirror.
    const wanted = Math.min(240, Math.max(60, now - t + lookEvery * 0.35));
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
      if (heading && past && w.outfit) {
        const d = toScene(player, past.q);
        const dx = x - d[0] * heading.reach, dy = y - d[1] * heading.reach;
        if (Math.hypot(dx, dy) < 0.13) w.offBy = { x: dx, y: dy, at: now };
        w.outfit.reach += (heading.reach - w.outfit.reach) * 0.1;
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
      w = { motion: new WandMotion(), cal: new Calibrator(player.tracker), outfit: null, match: null, seenAt: -Infinity, heldAt: -Infinity, offBy: null };
      wands.set(player, w);
    }
    return w;
  }

  function match(now) {
    const here = wandsHeld();
    const held = pairing.match(here.map((p) => ({ id: p.wand.id, motion: entry(p).motion })), people.list, now);
    const votes = [];
    for (const [player, w] of wands) {
      const m = held.get(player.wand.id) ?? null;
      if (m && w.match && m.person !== w.match.person) w.cal.reset();
      w.match = m;
      if (!m) continue;
      w.seenAt = now;
      dressedAt = now;
      if (!w.outfit) {
        w.outfit = new Outfit(player.design);
        layer.add(w.outfit.parts);
      }
      w.outfit.stay();
      if (m.sure) votes.push(w.cal.tipVote());
      if (m.sure && now - w.heldAt > 4000 && now - player.movedAt < 10_000) {
        w.heldAt = now;
        onHeld(player);
      }
    }
    // Which end is the tip is one setting for all the wands, so most must agree.
    const sure = votes.filter(Boolean);
    if (sure.length * 2 > votes.length && sure.every((v) => v === sure[0]) && setTip(sure[0])) {
      for (const w of wands.values()) w.cal.reset();
      onTip();
    }
  }

  // ---------- On and off ----------

  function show(on) {
    if (on === shown) return;
    shown = on;
    layer.visible = on;
    stage.setAr(on);
    for (const [player, w] of wands) player.avatar.worn = Boolean(on && w.outfit && w.outfit.gone === null);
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

  const last = new Float32Array(JOINTS * 4);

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
    if (!camera && solo && now - wantedAt > UNLOAD_MS) unload();

    people.expire(now - delay);
    if (camera && now - matchedAt > MATCH_MS) {
      matchedAt = now;
      match(now);
      if (shown) placeCard();
    }
    const at = now - delay;
    view.aspect = stage.camera.aspect;
    for (const [player, w] of wands) {
      if (!players.has(player.wand.id) || players.get(player.wand.id) !== player) {
        w.outfit?.dispose();
        w.outfit?.parts.removeFromParent();
        wands.delete(player);
        pairing.drop(player.wand.id);
        continue;
      }
      if (w.match) w.cal.steer(dt);
      else player.tracker.autoRecenter = true;
      const { outfit } = w;
      if (!outfit) continue;
      const person = w.match && people.get(w.match.person);
      // A person lost for a moment keeps the costume on; for longer, it goes.
      if (!person && now - w.seenAt > 700) outfit.leave();
      if (outfit.leftOver) {
        outfit.dispose();
        outfit.parts.removeFromParent();
        w.outfit = null;
        player.avatar.worn = false;
        continue;
      }
      if (person) (w.pose ??= last.slice()).set(person.at(at));
      if (!w.pose) continue;
      if (w.match && w.side !== w.match.side) {
        w.side = w.match.side;
        outfit.trailFrom = null; // the line it was drawing does not leap from hand to hand
      }
      const past = player.tracker.at(at);
      const q = past?.q ?? (now - player.tracker.lastSampleAt < 20_000 && player.tracker.filter.ready ? player.tracker.filter.q : null);
      const near = w.offBy && now - w.offBy.at < 500 ? w.offBy : { x: 0, y: 0 };
      outfit.nudge.x += (near.x - outfit.nudge.x) * (1 - Math.exp(-dt * 8));
      outfit.nudge.y += (near.y - outfit.nudge.y) * (1 - Math.exp(-dt * 8));
      if (outfit.design !== player.design) outfit.restyle(player.design);
      outfit.update(dt, w.pose, w.side, q && outfit.dir.clone().fromArray(toScene(player, q)));
      player.avatar.worn = shown && outfit.gone === null;
    }

    const f = frameFor(at);
    if (f) {
      quad.visible = true;
      quad.material.uniforms.uPicture.value = f.texture;
      const { aspect, picture } = view;
      quad.material.uniforms.uCrop.value.set(Math.min(1, aspect / picture), Math.min(1, picture / aspect));
    }
    if (camera && f && now - dressedAt < 300 && [...wands.values()].some((w) => w.outfit && w.pose)) show(true);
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
      const o = shown ? wands.get(player)?.outfit : null;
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
        state, shown, allowed, failure, several, people: people.list.length, looks, delay: Math.round(delay), every: Math.round(lookEvery),
        ms: [solo?.ms, crowd?.ms].map((m) => Math.round(m ?? 0)), loaded: [Boolean(solo?.ready), Boolean(crowd?.ready)],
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
