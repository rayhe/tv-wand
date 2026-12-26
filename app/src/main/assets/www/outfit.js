// outfit.js — a witch's or wizard's costume, worn by a person in the camera's picture.
//
// A hat, a robe closed over the chest and open below the waist, sleeves, and a
// beard for the wizards: the same colours and the same hat as the avatar the
// wand has in the circle (avatar.js). It is put on the joints people.js
// reports, in metres, in front of the camera's picture.
//
// The score is part of the robe: its front is a piece of cloth of its own, with
// a star, the number of spells won in it, and the wizard's name embroidered on
// it. It bends, turns and is lit with the rest.
//
// To the stage it is just another caster: it has a root, a design and a wand
// tip, so every spell, trail and shower of stars works on it as on an Avatar.

import * as THREE from 'three';
import { beardFor, glowMap, hatFor, mat } from './avatar.js';
import { discard, fuse } from './fuse.js';
import { J, forearm, handAt } from './people.js';

const GAP = 0.46; // half the angle the skirt stands open at the front, radians
const CHEST = 0.8; // half the angle the embroidered front goes round
const LOOM = [512, 640]; // pixels of its cloth
const GLOW = 0.22; // of its own colours the front gives off, to be readable in a dim room
const DOWN = new THREE.Vector3(0, -1, 0);

const easeOutBack = (t) => 1 + 2.70158 * (t - 1) ** 3 + 1.70158 * (t - 1) ** 2;

/** A coat of revolution, open at the front (+z). Points are [radius, height], from the bottom up. */
function open(points, material, gap = GAP, segments = 18) {
  return new THREE.Mesh(
    new THREE.LatheGeometry(points.map(([r, y]) => new THREE.Vector2(r, y)), segments, gap, 2 * Math.PI - 2 * gap), material);
}

/** The bands down both edges of the opening. */
function edges(points, material, gap = GAP, width = 0.13) {
  const g = new THREE.Group();
  const pts = points.map(([r, y]) => new THREE.Vector2(r * 1.015, y));
  g.add(new THREE.Mesh(new THREE.LatheGeometry(pts, 1, gap, width), material));
  g.add(new THREE.Mesh(new THREE.LatheGeometry(pts, 1, 2 * Math.PI - gap - width, width), material));
  return g;
}

/** The robe's front: a curved piece between the shoulders and the waist, for a picture that fills it. */
function front(points) {
  const g = new THREE.LatheGeometry(points.map(([r, y]) => new THREE.Vector2(r, y)), 12, -CHEST, 2 * CHEST);
  const low = points[0][1], high = points[points.length - 1][1];
  const { position, uv } = g.attributes;
  for (let i = 0; i < uv.count; i++) uv.setY(i, (position.getY(i) - low) / (high - low));
  return g;
}

const css = (hex, lighter = 0) => `#${new THREE.Color(hex).lerp(new THREE.Color(lighter < 0 ? 0 : 0xffffff), Math.abs(lighter)).getHexString()}`;

function star(g, x, y, r, inner = 0.46) {
  g.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = (i * Math.PI) / 5 - Math.PI / 2;
    const d = i % 2 ? r * inner : r;
    g.lineTo(x + Math.cos(a) * d, y + Math.sin(a) * d);
  }
  g.closePath();
}

/**
 * Embroider the front of a robe.
 * @param score { stars, name, low } for somebody with a wand, or null: a moon and stars
 */
function embroider(canvas, design, score) {
  const [w, h] = LOOM;
  const g = canvas.getContext('2d');
  const thread = css(design.trim, 0.12);
  g.fillStyle = css(design.robe);
  g.fillRect(0, 0, w, h);
  // Folds, and a weave that shows up close.
  for (let i = 0; i < 9; i++) {
    const x = (i + 0.5) * (w / 9);
    const fold = g.createLinearGradient(x - w / 18, 0, x + w / 18, 0);
    fold.addColorStop(0, 'rgba(0,0,0,0.16)');
    fold.addColorStop(0.45, 'rgba(255,255,255,0.05)');
    fold.addColorStop(1, 'rgba(0,0,0,0.16)');
    g.fillStyle = fold;
    g.fillRect(x - w / 18, 0, w / 9, h);
  }
  g.fillStyle = 'rgba(0,0,0,0.07)';
  for (let y = 0; y < h; y += 6) g.fillRect(0, y, w, 2);
  // Bands at the collar and the waist.
  g.fillStyle = thread;
  g.fillRect(0, 0, w, 20);
  g.fillRect(0, h - 44, w, 44);
  g.fillStyle = css(design.robe, -0.25);
  for (let x = 22; x < w; x += 44) {
    star(g, x, h - 22, 13);
    g.fill();
  }

  g.lineJoin = 'round';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const stitched = (width, colour) => { // a sewn edge
    g.setLineDash([13, 8]);
    g.lineWidth = width;
    g.strokeStyle = colour;
    g.stroke();
    g.setLineDash([]);
  };
  const cx = w / 2, cy = 272;
  if (!score) {
    g.fillStyle = thread;
    g.beginPath();
    g.arc(cx, cy, 105, 0.35 * Math.PI, 1.65 * Math.PI);
    g.arc(cx + 62, cy, 105 * 0.82, 1.62 * Math.PI, 0.38 * Math.PI, true);
    g.closePath();
    g.fill();
    for (const [x, y, r] of [[cx + 62, cy - 10, 40], [cx - 150, cy - 130, 22], [cx + 150, cy + 125, 22], [cx + 140, cy - 140, 16], [cx - 145, cy + 140, 16]]) {
      star(g, x, y, r);
      g.fill();
    }
    return;
  }
  const { stars, name, low } = score;
  star(g, cx, cy, 226, 0.6);
  g.fillStyle = css(design.robe, -0.35);
  g.fill();
  star(g, cx, cy, 212, 0.6);
  g.fillStyle = thread;
  g.fill();
  star(g, cx, cy, 188, 0.6);
  stitched(5, css(design.trim, -0.45));
  const digits = String(stars);
  g.fillStyle = css(design.robe, -0.45);
  g.font = `800 ${[250, 190, 136][Math.min(2, digits.length - 1)]}px system-ui, sans-serif`;
  g.fillText(digits, cx, cy + 16);
  // The name, as large as it fits.
  let size = 92;
  do {
    size -= 4;
    g.font = `700 ${size}px Georgia, "Noto Serif", serif`;
  } while (size > 40 && g.measureText(name).width > w - 70);
  g.lineWidth = 9;
  g.strokeStyle = css(design.robe, -0.45);
  g.strokeText(name, cx, 534);
  g.fillStyle = css(design.trim, 0.3);
  g.fillText(name, cx, 534);
  if (low) { // the wand wants charging
    g.fillStyle = '#ff7a66';
    g.font = '700 40px system-ui, sans-serif';
    g.fillText('low battery', cx, 484);
  }
}

/** Something that hides whatever is behind it but is not itself seen: here, the person. */
function ghost(geometry) {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ colorWrite: false }));
  mesh.renderOrder = -5;
  return mesh;
}

const v = () => new THREE.Vector3();

export class Outfit {
  constructor(design) {
    this.root = new THREE.Group(); // stands where the person's feet are; nothing hangs from it
    this.parts = new THREE.Group(); // the costume, placed in the scene's own frame
    this.age = 0;
    this.gone = null; // seconds into taking it off
    this.tipLit = 0;
    this.levitate = 0; // (people cannot be made to float)
    this.casting = false;
    this.phase = Math.random() * 10;
    this.tip = v();
    this.dir = v().set(0, 0, 1);
    this.nudge = v(); // where the light on the tip was really seen, against where it was expected
    this.reach = 0.3; // metres from the fist to the wand's tip
    this.width = 0; // across the shoulders, smoothed
    this.headWidth = 0;
    this.sway = v();
    this.shine = 0;
    this._score = null;
    this._hips = null;
    this.restyle(design);
  }

  /**
   * Sew the score on.
   * @param score { stars, name, low } or null for somebody without a wand
   */
  wear(score) {
    const key = JSON.stringify(score);
    if (key === this._worn) return;
    if (score && this._score && score.stars > this._score.stars) this.shine = 1;
    this._worn = key;
    this._score = score;
    embroider(this.cloth.image, this.design, score);
    this.cloth.needsUpdate = true;
  }

  restyle(design) {
    this.design = design;
    this.dispose();
    const robe = mat(design.robe);
    const cape = mat(new THREE.Color(design.robe).lerp(new THREE.Color(design.trim), 0.16));
    const trim = mat(design.trim, { roughness: 0.45, metalness: 0.3, emissive: design.trim, emissiveIntensity: 0.18 });
    const add = (o, to = this.parts) => { to.add(o); return o; };

    // Shoulders to hips. Heights run 0 (hips) to 1 (shoulders); 0.5 is half the coat's width.
    const coat = new THREE.Group();
    const top = [[0.5, -0.04], [0.47, 0.22], [0.5, 0.6], [0.53, 0.86], [0.44, 1.0], [0.25, 1.1], [0.19, 1.16]];
    coat.add(open(top, robe, CHEST), edges(top.slice(0, 5), trim, CHEST - 0.04, 0.08));
    // Hips to ankles, hung from the hips so that it swings.
    const skirt = new THREE.Group();
    const low = [[0.86, -1], [0.83, -0.93], [0.7, -0.5], [0.58, -0.18], [0.49, 0.02]];
    skirt.add(open(low, robe), edges(low, trim), open([[0.875, -1.005], [0.862, -0.95]], trim));
    // A cape over the shoulders; the witch's is longer.
    const long = design.kind === 'witch' ? 0.5 : 0.68;
    const over = [[0.74, long], [0.7, long + 0.12], [0.6, 0.93], [0.42, 1.06], [0.24, 1.14]];
    coat.add(open(over, cape, 0.9), open([[0.752, long - 0.01], [0.742, long + 0.035]], trim, 0.9));
    this.coat = add(fuse(coat));
    // The front, with the score.
    const canvas = Object.assign(document.createElement('canvas'), { width: LOOM[0], height: LOOM[1] });
    this.cloth = new THREE.CanvasTexture(canvas);
    this.cloth.colorSpace = THREE.SRGBColorSpace;
    this.cloth.anisotropy = 4;
    this.front = new THREE.Mesh(front(top.slice(0, 5)), new THREE.MeshLambertMaterial({
      map: this.cloth, emissiveMap: this.cloth, emissive: 0xffffff, emissiveIntensity: GLOW,
    }));
    this.coat.add(this.front);
    const was = this._score ?? null;
    this._worn = undefined;
    this.wear(was);
    // Little stars sewn on.
    const stars = new THREE.InstancedMesh(new THREE.OctahedronGeometry(0.021), trim, 16);
    const m = new THREE.Matrix4();
    for (let i = 0; i < 16; i++) {
      const y = -0.1 - 0.82 * ((i * 0.618) % 1);
      const a = GAP + 0.35 + ((i * 0.382 * 2.6) % 1) * (2 * Math.PI - 2 * GAP - 0.7);
      const r = 0.52 + 0.33 * -y;
      m.makeScale(1.5, 1, 1.5).setPosition(Math.sin(a) * r, y, Math.cos(a) * r);
      stars.setMatrixAt(i, m);
    }
    skirt.add(stars);
    this.skirt = add(fuse(skirt));

    this.arms = {};
    for (const side of ['L', 'R']) {
      const piece = (geometry) => add(fuse(new THREE.Group().add(new THREE.Mesh(geometry, robe))));
      const upper = piece(new THREE.CylinderGeometry(0.088, 0.078, 1, 10));
      const ball = piece(new THREE.SphereGeometry(0.094, 10, 7));
      const elbow = piece(new THREE.SphereGeometry(0.079, 9, 6));
      const lower = new THREE.Group();
      lower.add(new THREE.Mesh(new THREE.CylinderGeometry(0.077, 0.135, 1, 12, 1, true), robe));
      const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.128, 0.139, 0.09, 12, 1, true), trim);
      cuff.position.y = -0.46;
      lower.add(cuff);
      // The person's own hand stays in view when it is in front of the robe.
      const hand = add(ghost(new THREE.SphereGeometry(0.1, 9, 6)));
      this.arms[side] = { upper, ball, elbow, lower: add(fuse(lower)), hand };
    }

    // Hat and beard, in widths of the head.
    const head = new THREE.Group();
    const hat = add(hatFor(design), head);
    hat.position.set(0, 0.52, -0.02);
    hat.rotation.x = -0.1;
    hat.scale.setScalar(4.7);
    if (design.kind === 'wizard') {
      const beard = add(beardFor(design), head);
      beard.position.set(0, -0.42, 0.52);
      beard.scale.set(4.4, 3.4, 4.4);
    }
    this.head = add(fuse(head));

    this.skull = add(ghost(new THREE.SphereGeometry(1, 14, 10)));
    this.stick = add(ghost(new THREE.CylinderGeometry(0.016, 0.016, 1, 6))); // the real wand, in front of the robe

    this.glow = add(new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowMap(), color: design.trim, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, transparent: true,
    })));
  }

  dispose() {
    for (const part of [...this.parts.children]) discard(part);
    this.cloth?.dispose();
  }

  leave() { this.gone ??= 0; }
  stay() { this.gone = null; }
  get leftOver() { return this.gone !== null && this.gone > 0.4; }

  /**
   * @param dt seconds since the last frame
   * @param p where the person's joints are (people.js Person.at)
   * @param side which hand holds the wand, 'L' or 'R'; null for somebody without one
   * @param dir the way the wand points in the scene, or null when it has not said lately
   */
  update(dt, p, side, dir) {
    this.age += dt;
    this.phase += dt;
    if (this.gone !== null) this.gone += dt;
    const grow = Math.max(0.001, easeOutBack(Math.min(1, this.age / 0.6)) * (this.gone === null ? 1 : Math.max(0, 1 - this.gone / 0.4)));
    const at = (i, out = v()) => out.set(p[i * 4], p[i * 4 + 1], p[i * 4 + 2]);
    const seen = (i) => p[i * 4 + 3];
    const mid = (i, j) => at(i).add(at(j)).multiplyScalar(0.5);

    // The body's own directions. Across is towards the right of the screen when
    // the person faces it, and turns with them.
    const shoulders = mid(J.shoulderL, J.shoulderR);
    const hips = mid(J.hipL, J.hipR);
    const across = at(J.shoulderR).sub(at(J.shoulderL));
    const k = 1 - Math.exp(-dt / 0.3);
    const span = THREE.MathUtils.clamp(across.length(), 0.16, 0.5);
    this.width += (span - this.width) * (this.width ? k : 1);
    across.normalize();
    const up = shoulders.clone().sub(hips);
    const torso = THREE.MathUtils.clamp(up.length(), 0.22, 0.75);
    up.normalize();
    const front = v().crossVectors(across, up).normalize();
    across.crossVectors(up, front);
    const wide = (this.width + 0.13) * grow; // the coat's full width

    const basis = new THREE.Matrix4().makeBasis(across, up, front);
    this.coat.position.copy(hips);
    this.coat.quaternion.setFromRotationMatrix(basis);
    this.coat.scale.set(wide, torso, wide * 0.7);
    if (this.shine > 0) this.shine = Math.max(0, this.shine - dt / 1.6); // a new star
    this.front.material.emissiveIntensity = GLOW + 0.9 * this.shine * (0.6 + 0.4 * Math.sin(this.phase * 14));

    // The skirt hangs down, follows the legs a little, and trails behind a step.
    const ankles = mid(J.ankleL, J.ankleR);
    const legs = Math.min(seen(J.ankleL), seen(J.ankleR)) > 0.5 ? ankles.clone().sub(hips) : null;
    const hang = legs ? THREE.MathUtils.clamp(legs.length(), torso * 1.1, torso * 1.9) : torso * 1.6;
    const down = up.clone().multiplyScalar(-0.5).add(DOWN);
    if (legs) down.addScaledVector(legs.normalize(), 1);
    if (this._hips && dt > 0) {
      const pull = this._hips.clone().sub(hips).multiplyScalar(0.22 / Math.max(dt, 0.008)).clampLength(0, 0.4);
      this.sway.lerp(pull, 1 - Math.exp(-dt / 0.18));
    }
    this._hips = hips.clone();
    down.normalize().add(this.sway).normalize();
    const skirtUp = down.clone().negate();
    const skirtFront = v().crossVectors(across, skirtUp).normalize();
    this.skirt.position.copy(hips);
    this.skirt.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(v().crossVectors(skirtUp, skirtFront), skirtUp, skirtFront));
    this.skirt.scale.set(wide, hang * 0.94 * Math.min(1, grow), wide * 0.72);
    this.root.position.copy(hips).addScaledVector(down, hang);

    // Sleeves.
    const thick = grow * (this.width / 0.34);
    for (const s of ['L', 'R']) {
      const arm = this.arms[s];
      const a = at(J[`shoulder${s}`]), b = at(J[`elbow${s}`]);
      const h = v().fromArray(handAt(p, s));
      const wrist = b.clone().lerp(h, 0.84);
      arm.hand.position.copy(h);
      arm.hand.scale.setScalar(thick);
      arm.ball.position.copy(a);
      arm.elbow.position.copy(b);
      arm.ball.scale.setScalar(thick);
      arm.elbow.scale.setScalar(thick);
      this._bone(arm.upper, a, b, thick);
      this._bone(arm.lower, b, wrist, thick);
      const shown = seen(J[`elbow${s}`]) > 0.3;
      for (const o of [arm.upper, arm.elbow, arm.lower, arm.hand]) o.visible = shown;
    }

    // The head: a frame from the ears, eyes and mouth.
    const ears = at(J.earR).sub(at(J.earL));
    const headSpan = THREE.MathUtils.clamp(ears.length(), 0.1, 0.21);
    this.headWidth += (headSpan - this.headWidth) * (this.headWidth ? k : 1);
    const hw = this.headWidth;
    ears.normalize();
    const crown = mid(J.eyeL, J.eyeR).sub(mid(J.mouthL, J.mouthR)).normalize();
    const face = v().crossVectors(ears, crown).normalize();
    // The nose shows which way a face is turned better than the ears, whose distance from the camera is a guess.
    const nose = at(J.nose).sub(mid(J.earL, J.earR));
    nose.addScaledVector(crown, -nose.dot(crown));
    if (nose.length() > 0.02) face.addScaledVector(nose.normalize(), 1.6).normalize();
    ears.crossVectors(crown, face).normalize();
    crown.crossVectors(face, ears).normalize();
    const turn = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(ears, crown, face));
    const middle = mid(J.earL, J.earR);
    if (this.age === dt) this.head.quaternion.copy(turn);
    else this.head.quaternion.slerp(turn, 1 - Math.exp(-dt * 16));
    this.head.position.copy(middle);
    this.head.scale.setScalar(hw * grow);
    this.skull.position.copy(middle).addScaledVector(crown, hw * 0.12);
    this.skull.quaternion.copy(this.head.quaternion);
    this.skull.scale.set(hw * 0.55, hw * 0.78, hw * 0.6);

    this.stick.visible = this.glow.visible = Boolean(side);
    if (!side) return;
    // The wand's tip: the fist, and on from there the way the wand says it points.
    if (dir) this.dir.lerp(dir, 1 - Math.exp(-dt * 30)).normalize();
    else {
      const f = forearm(p, side);
      this.dir.lerp(v().set(-f[1], f[2], f[0]), 1 - Math.exp(-dt * 6)).normalize();
    }
    this.fist = v().fromArray(handAt(p, side));
    this.tip.copy(this.fist).addScaledVector(this.dir, this.reach).add(this.nudge);
    this._bone(this.stick, this.fist, this.tip, 1);
    if (this.tipLit > 0) this.tipLit -= dt;
    const lit = this.tipLit > 0;
    this.glow.position.copy(this.tip);
    this.glow.scale.setScalar((lit ? 0.8 : this.casting ? 0.36 : 0.2) * (0.86 + 0.14 * Math.sin(this.phase * 9)) * Math.min(1, grow));
    this.glow.material.color.set(lit ? 0xfff4d8 : this.design.trim);
  }

  /** Lay a unit-long part from a to b. */
  _bone(part, a, b, thick) {
    const d = b.clone().sub(a);
    const n = Math.max(0.02, d.length());
    part.position.copy(a).addScaledVector(d, 0.5);
    part.quaternion.setFromUnitVectors(DOWN, d.divideScalar(n));
    part.scale.set(thick, n, thick);
  }

  tipWorld(target = v()) { return target.copy(this.tip); }
  tipDirWorld(target = v()) { return target.copy(this.dir); }

  /** The middle of the robe's front, where the score is. */
  crest(target = v()) {
    return target.set(0, 0.5, 0.5).applyMatrix4(this.coat.matrixWorld);
  }

  /** Just above the hat, for the spells' names. */
  tagAnchor(target = v()) {
    return target.set(0, this.headWidth * 3.5, 0).applyQuaternion(this.head.quaternion).add(this.head.position);
  }
}
