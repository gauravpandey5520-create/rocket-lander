import * as THREE from 'three';

export type CamMode = 'chase' | 'tower' | 'onboard' | 'free';
export const CAM_MODES: CamMode[] = ['chase', 'tower', 'onboard', 'free'];
export const CAM_LABELS: Record<CamMode, string> = { chase: 'Chase', tower: 'Pad tower', onboard: 'Onboard', free: 'Free' };

/** Camera controller. Works in world coordinates; the render origin is subtracted at the end. */
export class CameraRig {
  readonly camera = new THREE.PerspectiveCamera(55, 1, 0.1, 3e7);
  mode: CamMode = 'chase';
  // Default view looks east-south-east so the sun (north-west, see Sky.sunDir) lights the ship from behind the camera.
  yaw = 1.83; // heading of the look direction: 0 = north (-Z), +pi/2 = east (+X)
  pitch = 0.3;
  dist = 30;
  minDist = 3;
  private worldPos = new THREE.Vector3();
  private freePos = new THREE.Vector3();
  private drag: { x: number; y: number } | null = null;
  private el: HTMLElement | null = null;
  private listeners: [string, EventListener][] = [];
  shake = 0;

  attach(el: HTMLElement): void {
    this.detach();
    this.el = el;
    const on = (type: string, fn: EventListener) => {
      el.addEventListener(type, fn, { passive: false } as AddEventListenerOptions);
      this.listeners.push([type, fn]);
    };
    on('pointerdown', ((e: PointerEvent) => {
      this.drag = { x: e.clientX, y: e.clientY };
      el.setPointerCapture(e.pointerId);
    }) as EventListener);
    on('pointermove', ((e: PointerEvent) => {
      if (!this.drag) return;
      const dx = e.clientX - this.drag.x;
      const dy = e.clientY - this.drag.y;
      this.drag = { x: e.clientX, y: e.clientY };
      this.yaw += dx * 0.006;
      this.pitch = THREE.MathUtils.clamp(this.pitch + dy * 0.006, -1.45, 1.45);
    }) as EventListener);
    const end = ((e: PointerEvent) => {
      this.drag = null;
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    }) as EventListener;
    on('pointerup', end);
    on('pointercancel', end);
    on('wheel', ((e: WheelEvent) => {
      e.preventDefault();
      this.dist = THREE.MathUtils.clamp(this.dist * Math.pow(1.0015, e.deltaY), this.minDist, 2e6);
    }) as EventListener);
  }

  detach(): void {
    if (this.el) for (const [t, fn] of this.listeners) this.el.removeEventListener(t, fn);
    this.listeners = [];
    this.el = null;
  }

  setMode(mode: CamMode): void {
    if (mode === 'free') this.freePos.copy(this.worldPos);
    this.mode = mode;
  }

  cycle(): CamMode {
    const i = CAM_MODES.indexOf(this.mode);
    this.setMode(CAM_MODES[(i + 1) % CAM_MODES.length]);
    return this.mode;
  }

  /** Horizontal camera heading used for camera-relative ship controls. */
  heading(): number {
    if (this.mode === 'chase') return this.yaw;
    const d = new THREE.Vector3();
    this.camera.getWorldDirection(d);
    return Math.atan2(d.x, -d.z);
  }

  fitTo(size: number): void {
    this.minDist = Math.max(size * 0.6, 2);
    this.dist = Math.max(size * 2.6, 12);
  }

  get world(): THREE.Vector3 {
    return this.worldPos;
  }

  /**
   * focus: world point to look at; shipQ: ship orientation; shipSize: rough size (m);
   * groundAt: ground height at a world (x, z); padRadius for the tower camera.
   */
  update(dt: number, focus: THREE.Vector3, shipQ: THREE.Quaternion, shipSize: number, origin: THREE.Vector3,
    groundAt: (x: number, z: number) => number, padRadius: number): void {
    const cam = this.camera;
    const up = new THREE.Vector3(0, 1, 0);
    let lookAt = focus.clone();
    cam.fov = 55;
    switch (this.mode) {
      case 'chase': {
        const f = new THREE.Vector3(Math.sin(this.yaw), 0, -Math.cos(this.yaw));
        this.worldPos.copy(focus).addScaledVector(f, -this.dist * Math.cos(this.pitch)).addScaledVector(up, this.dist * Math.sin(this.pitch));
        break;
      }
      case 'tower': {
        const d = Math.hypot(focus.x, focus.z);
        // Near the pad the tower stands north-north-west of it, on the sunny side.
        const base = d < 3000
          ? new THREE.Vector3(-(padRadius * 1.5 + 15), 0, -(padRadius * 4.5 + 45))
          : new THREE.Vector3(focus.x, 0, focus.z).addScaledVector(new THREE.Vector3(-focus.x, 0, -focus.z).normalize(), 400);
        base.y = groundAt(base.x, base.z) + 2.5;
        this.worldPos.copy(base);
        const range = this.worldPos.distanceTo(focus);
        cam.fov = THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(2 * Math.atan((shipSize * 2.2) / Math.max(range, 1))), 1.5, 60);
        break;
      }
      case 'onboard': {
        const off = new THREE.Vector3(shipSize * 0.35, shipSize * 0.15, 0).applyQuaternion(shipQ);
        this.worldPos.copy(focus).add(off);
        lookAt = focus.clone().add(new THREE.Vector3(0, -shipSize * 3, 0).applyQuaternion(shipQ)).add(off.clone().multiplyScalar(0.6));
        up.set(0, 0, -1).applyQuaternion(shipQ);
        break;
      }
      case 'free':
        this.worldPos.copy(this.freePos);
        break;
    }
    if (this.mode !== 'onboard') {
      const gy = groundAt(this.worldPos.x, this.worldPos.z);
      if (this.worldPos.y < gy + 1.5) this.worldPos.y = gy + 1.5;
    }
    const s = this.shake;
    const jitter = new THREE.Vector3((Math.random() - 0.5) * s, (Math.random() - 0.5) * s, (Math.random() - 0.5) * s)
      .multiplyScalar(Math.min(this.worldPos.distanceTo(focus) * 0.01, 1.5));
    cam.position.set(this.worldPos.x - origin.x, this.worldPos.y - origin.y, this.worldPos.z - origin.z).add(jitter);
    cam.up.copy(up);
    cam.lookAt(lookAt.x - origin.x, lookAt.y - origin.y, lookAt.z - origin.z);
    cam.updateProjectionMatrix();
    void dt;
  }
}
