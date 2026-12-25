// calibrate.js — lines a wand up with the arm that holds it.
//
// A wand knows which way is down, but not where the screen is, and it drifts.
// The camera sees the arm. A wand is held roughly in line with the forearm,
// and what a wrist adds to that averages out over a few seconds, so the
// camera can settle both of the things "Wands up!" (ritual.js) has to ask for:
//
//  - which way the wand is facing: the turn that lays the wand's headings on
//    the forearm's, and
//  - which end is the tip: the sensor axis that rises and falls with the arm.
//
// It can also see the light on the wand's tip. When a light near the hand
// moves just as the wand says its tip does, that is a better measure than the
// arm, and it is used instead. A lamp in the background fails that test.

import { eulerOf, tipOf, wrapAngle } from './orientation.js';
import { TIP_CANDIDATES, alignment } from './tracker.js';

const MEMORY_S = 7; // how long a heading measurement counts for
const ENOUGH = 1.2; // seconds of good looks before a heading is believed
const AGREE = 0.72; // how well they must agree (1 = perfectly)
const SETTLED = 0.12; // rad: closer than this is left alone
const SLOW = 0.3, FAST = 2.2; // rad/s the heading is turned: a small error, a big one

const LIGHT_MS = 3500; // how much of the tip light's path is compared
const LIGHT_LOOKS = 12;
const LIGHT_SPREAD = 0.1; // metres it must have moved about
const LIGHT_ERROR = 0.075; // metres: a typical miss that still counts as the same path
const WAND_REACH = [0.18, 0.24, 0.3, 0.36, 0.42]; // metres from fist to tip

export class Calibrator {
  constructor(tracker) {
    this.tracker = tracker;
    this.reset();
  }

  reset() {
    this.sumX = 0;
    this.sumY = 0;
    this.weight = 0;
    this.lastT = 0;
    this.lights = []; // { t, x, y, dir }
    this.lightHeading = null; // { yaw, reach, error, at }
    this.tips = TIP_CANDIDATES.map(() => 0); // mean squared miss per axis
    this.tipWeight = 0;
    this.lift = { mean: 0, square: 0 };
  }

  /** How sure the heading from the arm is, 0..1. */
  get agreement() { return this.weight ? Math.hypot(this.sumX, this.sumY) / this.weight : 0; }

  /** A heading has been found and is in use. */
  get ready() { return this.weight > ENOUGH && this.agreement > AGREE; }

  /**
   * One look at the arm.
   * @param t when the frame was taken
   * @param arm unit vector along the forearm (people.js forearm)
   * @param seen how well it can be seen, 0..1
   */
  look(t, arm, seen) {
    const past = this.tracker.at(t);
    if (!past) return;
    const dt = this.lastT ? Math.min(0.4, Math.max(0, (t - this.lastT) / 1000)) : 0.1;
    this.lastT = t;
    const keep = Math.exp(-dt / MEMORY_S);
    this.sumX *= keep;
    this.sumY *= keep;
    this.weight *= keep;

    const tip = tipOf(past.q);
    const armLevel = Math.hypot(arm[0], arm[1]);
    const wandLevel = Math.hypot(tip[0], tip[1]);
    // An arm or wand pointing up or down has no heading to speak of.
    const w = Math.max(0, armLevel - 0.35) * Math.max(0, wandLevel - 0.35) * seen * dt * 2.4;
    if (w > 0) {
      const turn = Math.atan2(arm[1], arm[0]) - Math.atan2(tip[1], tip[0]);
      this.sumX += w * Math.cos(turn);
      this.sumY += w * Math.sin(turn);
      this.weight += w;
    }

    // Which end is the tip: the axis that rises when the arm rises.
    const g = Math.hypot(...past.up);
    if (g > 0.75 && g < 1.25 && seen > 0.5) {
      const k = Math.min(0.2, dt / 8);
      TIP_CANDIDATES.forEach((axis, i) => {
        const v = ((axis[0] === '-' ? -1 : 1) * past.up['xyz'.indexOf(axis[1])]) / g;
        this.tips[i] += ((v - arm[2]) ** 2 - this.tips[i]) * k;
      });
      this.lift.mean += (arm[2] - this.lift.mean) * k;
      this.lift.square += (arm[2] ** 2 - this.lift.square) * k;
      this.tipWeight += dt;
    }
  }

  /**
   * The camera thinks it sees a light near the hand.
   * @param x, y metres from the fist: right on screen, up
   */
  light(t, x, y) {
    const past = this.tracker.at(t);
    if (!past) return;
    this.lights.push({ t, x, y, dir: tipOf(past.q) });
    while (this.lights.length && t - this.lights[0].t > LIGHT_MS) this.lights.shift();
    if (this.lights.length >= LIGHT_LOOKS) this._fitLight(t);
  }

  /** Is there a heading and a wand length that make the light's path the wand's path? */
  _fitLight(now) {
    const L = this.lights;
    let best = null;
    for (let i = 0; i < 72; i++) {
      const yaw = (i / 72) * 2 * Math.PI - Math.PI;
      const c = Math.cos(yaw), s = Math.sin(yaw);
      for (const reach of WAND_REACH) {
        const miss = L.map((l) => Math.hypot(l.x + (s * l.dir[0] + c * l.dir[1]) * reach, l.y - l.dir[2] * reach)).sort((a, b) => a - b);
        const error = miss[Math.floor(miss.length * 0.6)];
        if (!best || error < best.error) best = { yaw, reach, error };
      }
    }
    const c = Math.cos(best.yaw), s = Math.sin(best.yaw);
    const side = L.map((l) => -(s * l.dir[0] + c * l.dir[1]) * best.reach);
    const mean = side.reduce((a, b) => a + b, 0) / side.length;
    const spread = Math.sqrt(side.reduce((a, b) => a + (b - mean) ** 2, 0) / side.length);
    if (best.error < LIGHT_ERROR && spread > LIGHT_SPREAD * 0.6 && best.error < spread * 0.75) this.lightHeading = { ...best, at: now };
    else if (this.lightHeading && now - this.lightHeading.at > 4000) this.lightHeading = null;
  }

  /** The heading to aim for, or null when there is nothing good enough. */
  get target() {
    if (this.lightHeading && this.lastT - this.lightHeading.at < 4000) return this.lightHeading.yaw;
    return this.ready ? Math.atan2(this.sumY, this.sumX) : null;
  }

  /** Turn the wand's heading towards where it should be. Call every frame. */
  steer(dt) {
    const target = this.target;
    this.tracker.autoRecenter = target === null; // "held still means pointing at the screen" is only a guess
    if (target === null || !this.tracker.filter.ready) return 0;
    const off = wrapAngle(target - this.tracker.yawOffset);
    if (Math.abs(off) < SETTLED) return off;
    const rate = Math.abs(off) > 0.6 ? FAST : SLOW;
    this.tracker.turn(Math.sign(off) * Math.min(Math.abs(off), rate * dt));
    return off;
  }

  /** The axis that is really the tip, if the camera is sure it is not the one in use; else null. */
  tipVote() {
    const varied = this.lift.square - this.lift.mean ** 2;
    if (this.tipWeight < 7 || varied < 0.05) return null;
    let i = 0;
    for (let k = 1; k < this.tips.length; k++) if (this.tips[k] < this.tips[i]) i = k;
    const inUse = this.tips[TIP_CANDIDATES.indexOf(alignment().tip)];
    return this.tips[i] < 0.3 && inUse > 0.5 && inUse > this.tips[i] * 2.2 ? TIP_CANDIDATES[i] : null;
  }

  /** The wand's heading now, for the debug panel. */
  get heading() { return eulerOf(this.tracker.q).yaw; }
}
