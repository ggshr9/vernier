import * as THREE from 'three';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';
import type { ParsedPart, FaceRange } from './glb.js';
import type { OverlayJson } from './overlay-types.js';
import { mapValuesToColors } from './colormap.js';

(THREE.BufferGeometry.prototype as any).computeBoundsTree = computeBoundsTree;
(THREE.BufferGeometry.prototype as any).disposeBoundsTree = disposeBoundsTree;
(THREE.Mesh.prototype as any).raycast = acceleratedRaycast;

const BASE: [number, number, number] = [0.75, 0.78, 0.8];
const HIGHLIGHT: [number, number, number] = [1, 0.5, 0];

export interface ViewerMeshes {
  group: THREE.Group;
  meshes: THREE.Mesh[];
  parts: ParsedPart[];
  vertexOffsets: number[];
  /** 内部状态 */
  _overlayColors: Float32Array | null;
  _selection: number[];
}

export function buildViewerMeshes(parts: ParsedPart[]): ViewerMeshes {
  const group = new THREE.Group();
  const meshes: THREE.Mesh[] = [];
  const vertexOffsets: number[] = [];
  let cursor = 0;
  for (const part of parts) {
    vertexOffsets.push(cursor);
    const count = part.positions.length / 3;
    cursor += count;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(part.positions.slice(), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(part.normals, 3));
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) colors.set(BASE, i * 3);
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    (geo as any).computeBoundsTree();
    (geo.userData as any).basePositions = part.positions;   // 变形还原基准
    const mat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = part.name;
    group.add(mesh);
    meshes.push(mesh);
  }
  return { group, meshes, parts, vertexOffsets, _overlayColors: null, _selection: [] };
}

export function pickFaceId(m: ViewerMeshes, raycaster: THREE.Raycaster): { faceId: number; partIndex: number } | null {
  const hits = raycaster.intersectObjects(m.meshes, false);
  const hit = hits[0];
  if (!hit || hit.faceIndex === undefined || hit.faceIndex === null) return null;
  const partIndex = m.meshes.indexOf(hit.object as THREE.Mesh);
  const range = m.parts[partIndex].faceMap.find(
    (r: FaceRange) => hit.faceIndex! >= r.start && hit.faceIndex! < r.start + r.count,
  );
  return range ? { faceId: range.faceId, partIndex } : null;
}

function repaint(m: ViewerMeshes): void {
  const selected = new Set(m._selection);
  m.meshes.forEach((mesh, pi) => {
    const attr = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    const offset = m.vertexOffsets[pi];
    const count = arr.length / 3;
    for (let v = 0; v < count; v++) {
      const src = m._overlayColors
        ? [m._overlayColors[(offset + v) * 3], m._overlayColors[(offset + v) * 3 + 1], m._overlayColors[(offset + v) * 3 + 2]]
        : BASE;
      arr.set(src, v * 3);
    }
    for (const range of m.parts[pi].faceMap) {
      if (!selected.has(range.faceId)) continue;
      for (let t = range.start; t < range.start + range.count; t++) {
        for (let k = 0; k < 3; k++) arr.set(HIGHLIGHT, (t * 3 + k) * 3);
      }
    }
    attr.needsUpdate = true;
  });
}

export function setSelection(m: ViewerMeshes, selection: number[]): void {
  m._selection = [...selection];
  repaint(m);
}

export function applyOverlay(m: ViewerMeshes, overlay: OverlayJson | null, field: 'vonMises' | 'displacement'): void {
  if (!overlay) {
    m._overlayColors = null;
    repaint(m);
    return;
  }
  const total = m.vertexOffsets[m.vertexOffsets.length - 1] + m.parts[m.parts.length - 1].positions.length / 3;
  if (overlay.vertexCount !== total) {
    throw new Error(`overlay 顶点数 ${overlay.vertexCount} 与模型 ${total} 不一致,拒绝渲染以免错染`);
  }
  const f = overlay.fields[field];
  m._overlayColors = mapValuesToColors(f.values, f.min, f.max);
  repaint(m);
}

export function applyDeformation(m: ViewerMeshes, overlay: OverlayJson | null, scale: number): void {
  m.meshes.forEach((mesh, pi) => {
    const attr = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    const base = (mesh.geometry.userData as any).basePositions as Float32Array;
    const offset = m.vertexOffsets[pi];
    if (!overlay || scale === 0) {
      arr.set(base);
    } else {
      for (let v = 0; v < base.length / 3; v++) {
        const g = (offset + v) * 3;
        arr[v * 3] = base[v * 3] + overlay.displacementVectors[g] * scale;
        arr[v * 3 + 1] = base[v * 3 + 1] + overlay.displacementVectors[g + 1] * scale;
        arr[v * 3 + 2] = base[v * 3 + 2] + overlay.displacementVectors[g + 2] * scale;
      }
    }
    attr.needsUpdate = true;
    mesh.geometry.computeBoundingSphere();
    // 变形不重算法线(可视化惯例, 微小变形下光照误差可忽略); BVH 只用于拾取未变形拓扑,
    // 变形显示是结果查看模式, 拾取仍按变形后顶点(BVH 需重建)——首版直接 disposeBoundsTree + computeBoundsTree
    (mesh.geometry as any).disposeBoundsTree();
    (mesh.geometry as any).computeBoundsTree();
  });
}
