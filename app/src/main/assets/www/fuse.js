// fuse.js — many small parts into one.
//
// A character or a stone circle is easiest to build out of dozens of little
// shapes, but every shape that is drawn by itself costs the page some 0.05 ms
// a frame on a Portal, however small it is. Parts that never move against each
// other are therefore baked into one shape, with their colours in its corners.

import * as THREE from 'three';

const sheets = new Map();

/** The material of everything that is fused by colour. One for all of it: it is never thrown away. */
function sheet(side) {
  let m = sheets.get(side);
  if (!m) {
    m = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, side });
    m.userData.shared = true;
    sheets.set(side, m);
  }
  return m;
}

/**
 * Bake the meshes under `root` into one, in root's own frame, and take them out of it.
 * @param only fuse just the meshes with this material, and keep it; otherwise
 *        all of them, whatever their colour, into one matt material
 * @param side which side of the surfaces can be seen (without `only`)
 * @returns the new mesh, which is not in the scene yet
 */
export function fuse(root, { only = null, side = THREE.FrontSide } = {}) {
  const parts = [];
  const walk = (o, at) => {
    for (const child of [...o.children]) {
      child.updateMatrix();
      const there = at.clone().multiply(child.matrix);
      walk(child, there);
      if (!child.isMesh || (only && child.material !== only)) continue;
      if (child.isInstancedMesh) {
        const m = new THREE.Matrix4();
        for (let i = 0; i < child.count; i++) {
          child.getMatrixAt(i, m);
          parts.push({ mesh: child, at: there.clone().multiply(m) });
        }
      } else {
        parts.push({ mesh: child, at: there });
      }
    }
  };
  walk(root, new THREE.Matrix4());

  let corners = 0, steps = 0;
  for (const { mesh: { geometry: g } } of parts) {
    corners += g.attributes.position.count;
    steps += g.index ? g.index.count : g.attributes.position.count;
  }
  const position = new Float32Array(corners * 3);
  const color = only ? null : new Float32Array(corners * 3);
  const index = new (corners > 65535 ? Uint32Array : Uint16Array)(steps);
  const v = new THREE.Vector3();
  const c = new THREE.Color();
  let n = 0, k = 0;
  for (const { mesh, at } of parts) {
    const { attributes, index: order } = mesh.geometry;
    const from = attributes.position;
    if (color) {
      const { material } = mesh;
      c.copy(material.color);
      if (material.emissive) c.add(new THREE.Color(material.emissive).multiplyScalar(material.emissiveIntensity * 0.5));
    }
    for (let i = 0; i < (order ? order.count : from.count); i++) index[k++] = n + (order ? order.getX(i) : i);
    for (let i = 0; i < from.count; i++, n++) {
      v.fromBufferAttribute(from, i).applyMatrix4(at).toArray(position, n * 3);
      if (color) c.toArray(color, n * 3);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  if (color) geometry.setAttribute('color', new THREE.BufferAttribute(color, 3));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));

  for (const mesh of new Set(parts.map((p) => p.mesh))) {
    mesh.removeFromParent();
    mesh.geometry.dispose();
    if (!only) mesh.material.dispose();
  }
  const prune = (o) => {
    for (const child of [...o.children]) {
      prune(child);
      if (child.isGroup && !child.children.length) child.removeFromParent();
    }
  };
  prune(root);
  return new THREE.Mesh(geometry, only ?? sheet(side));
}

/** fuse() for a handful of parts that are in no group yet. */
export function fused(parts, options) {
  const g = new THREE.Group();
  g.add(...parts);
  return fuse(g, options);
}

/** Let go of what an object was drawn with, but for the materials others share. */
export function discard(object) {
  object.removeFromParent();
  object.traverse((o) => {
    o.geometry?.dispose();
    if (o.material && !o.material.userData.shared) o.material.dispose();
  });
}
