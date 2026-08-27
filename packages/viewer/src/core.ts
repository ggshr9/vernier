// core.ts —— 浏览器域, 不进单测
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { ParsedPart } from './glb.js';
import type { OverlayJson } from './overlay-types.js';
import {
  buildViewerMeshes,
  pickFaceId,
  setSelection as setMeshSelection,
  applyOverlay,
  applyDeformation,
  type ViewerMeshes,
} from './scene.js';

export interface ViewerCoreOptions {
  canvas: HTMLCanvasElement;
  onPick?: (pick: { faceId: number; partIndex: number } | null, additive: boolean) => void;
}

export class ViewerCore {
  private opts: ViewerCoreOptions;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private raycaster = new THREE.Raycaster();
  private meshes: ViewerMeshes | null = null;
  private rafId: number | null = null;
  private downPos: [number, number] | null = null;

  private readonly onPointerDown = (e: PointerEvent) => {
    this.downPos = [e.clientX, e.clientY];
  };

  private readonly onPointerUp = (e: PointerEvent) => {
    const downPos = this.downPos;
    if (!downPos) return;
    const moved = Math.hypot(e.clientX - downPos[0], e.clientY - downPos[1]);
    this.downPos = null;
    if (moved > 5 || !this.meshes) return; // 拖拽不算点选
    const canvas = this.opts.canvas;
    const rect = canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    this.opts.onPick?.(pickFaceId(this.meshes, this.raycaster), e.shiftKey);
  };

  constructor(opts: ViewerCoreOptions) {
    this.opts = opts;
    const canvas = opts.canvas;

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(typeof window !== 'undefined' ? window.devicePixelRatio : 1);

    this.scene = new THREE.Scene();

    const width = canvas.clientWidth || 1;
    const height = canvas.clientHeight || 1;
    this.camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 10000);
    this.camera.position.set(1, 1, 1);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;

    const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
    const dir = new THREE.DirectionalLight(0xffffff, 1);
    dir.position.set(5, 10, 7);
    this.scene.add(hemi, dir);

    this.renderer.setSize(width, height, false);

    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointerup', this.onPointerUp);

    const tick = () => {
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  load(parts: ParsedPart[]): void {
    if (this.meshes) {
      this.scene.remove(this.meshes.group);
      this.meshes.meshes.forEach((mesh) => {
        mesh.geometry.dispose();
        (mesh.geometry as any).disposeBoundsTree?.();
        (mesh.material as THREE.Material).dispose();
      });
    }
    const meshes = buildViewerMeshes(parts);
    this.meshes = meshes;
    this.scene.add(meshes.group);

    // 包围盒 fit 相机
    const box = new THREE.Box3().setFromObject(meshes.group);
    if (!box.isEmpty()) {
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z) || 1;
      const fov = (this.camera.fov * Math.PI) / 180;
      const distance = (maxDim / 2) / Math.tan(fov / 2) * 1.5;
      this.camera.position.copy(center).addScaledVector(new THREE.Vector3(1, 1, 1).normalize(), distance);
      this.camera.near = Math.max(distance / 100, 0.01);
      this.camera.far = distance * 100;
      this.camera.updateProjectionMatrix();
      this.controls.target.copy(center);
      this.controls.update();
    }
  }

  setSelection(faceIds: number[]): void {
    if (!this.meshes) return;
    setMeshSelection(this.meshes, faceIds);
  }

  setOverlay(overlay: OverlayJson | null, field: 'vonMises' | 'displacement'): void {
    if (!this.meshes) return;
    applyOverlay(this.meshes, overlay, field);
  }

  setDeformation(overlay: OverlayJson | null, scale: number): void {
    if (!this.meshes) return;
    applyDeformation(this.meshes, overlay, scale);
  }

  resize(w: number, h: number): void {
    this.camera.aspect = w / (h || 1);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  dispose(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    const canvas = this.opts.canvas;
    canvas.removeEventListener('pointerdown', this.onPointerDown);
    canvas.removeEventListener('pointerup', this.onPointerUp);
    this.controls.dispose();
    if (this.meshes) {
      this.meshes.meshes.forEach((mesh) => {
        mesh.geometry.dispose();
        (mesh.geometry as any).disposeBoundsTree?.();
        (mesh.material as THREE.Material).dispose();
      });
      this.meshes = null;
    }
    this.renderer.dispose();
  }
}
