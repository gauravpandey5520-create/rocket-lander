import * as THREE from 'three';
import type { Indices, LayoutPart, PartDef, PlanetConfig, SimEvent, VisualState } from '../api/types';
import { CameraRig } from './cameras';
import { curveUniforms } from './curvature';
import { Effects } from './effects';
import { Pad } from './pad';
import type { Renderer } from './renderer';
import { ShipModel } from './shipModel';
import { Sky } from './sky';
import { TerrainView } from './terrain';

const R_GAS = 8.314462618;

export interface FrameInput {
  vs: VisualState;
  temps: number[] | null;
  velocity?: THREE.Vector3 | null;
  events?: SimEvent[];
}

/** The 3D world of a flight: planet, terrain, sky, pad, ship, debris and effects. */
export class WorldView {
  readonly scene = new THREE.Scene();
  readonly sky = new Sky();
  readonly terrain = new TerrainView();
  readonly effects = new Effects();
  readonly cam = new CameraRig();
  readonly origin = new THREE.Vector3();
  ship: ShipModel | null = null;
  planet: PlanetConfig | null = null;
  private pad: Pad | null = null;
  private scaleHeight = 8000;
  private wind = new THREE.Vector3();
  private focus = new THREE.Vector3();
  private prev: VisualState | null = null;
  private vel = new THREE.Vector3();
  private time = 0;
  private hadContact = false;
  private lastVs: VisualState | null = null;

  constructor() {
    this.scene.add(this.sky.group, this.terrain.group, this.effects.group);
  }

  setPlanet(planet: PlanetConfig): void {
    this.planet = planet;
    this.sky.setPlanet(planet);
    this.terrain.setPlanet(planet);
    if (this.pad) this.scene.remove(this.pad.group);
    this.pad = new Pad(planet.terrain.pad_radius);
    this.scene.add(this.pad.group);
    curveUniforms.uPlanetR.value = planet.radius;
    this.scaleHeight = planet.surface_pressure > 0
      ? (R_GAS * planet.surface_temperature) / (planet.molar_mass * planet.surface_gravity)
      : 8000;
    const d = THREE.MathUtils.degToRad(planet.wind.direction);
    this.wind.set(-Math.sin(d), 0, Math.cos(d)).multiplyScalar(planet.surface_pressure > 0 ? planet.wind.speed : 0);
    this.effects.clear();
  }

  setShip(layout: LayoutPart[], parts: Map<string, PartDef> | Record<string, PartDef>, indices: Indices): void {
    this.ship?.dispose();
    this.ship = new ShipModel(layout, parts, indices);
    this.scene.add(this.ship.root, this.ship.debrisRoot);
    this.cam.fitTo(Math.max(this.ship.height, this.ship.radius * 2));
    this.prev = null;
    this.hadContact = false;
    this.effects.clear();
  }

  /** Forget motion history and particles after a discontinuous time jump (replay seek). */
  jump(resetDebris: boolean): void {
    this.prev = null;
    this.hadContact = true;
    this.effects.clear();
    if (resetDebris) this.ship?.resetDebris();
  }

  densityRatio(alt: number): number {
    if (!this.planet || this.planet.surface_pressure <= 0) return 0;
    return Math.exp(-Math.max(alt, -3 * this.scaleHeight) / this.scaleHeight);
  }

  /** Apply part separations from events; `effects` = false skips explosions (replay seeking). */
  handleEvents(events: SimEvent[], effects = true): void {
    const ship = this.ship;
    if (!ship) return;
    for (const e of events) {
      const parts = (e.parts as number[] | undefined) ?? [];
      const debris = e.debris as number | null | undefined;
      if ((e.type === 'stage' || e.type === 'ripped' || e.type === 'destroyed') && debris != null && parts.length) {
        ship.assignDebris(debris, parts);
      }
      if (!effects) continue;
      if (e.type === 'destroyed' && Array.isArray(e.pos)) {
        const p = e.pos as number[];
        const lp = ship.parts.get(e.uid as number)?.lp;
        const size = lp ? Math.max(1, lp.radial ? lp.span : Math.max(lp.r_top, lp.r_bot) * 1.5) : 2;
        this.effects.explode(new THREE.Vector3(p[0], p[1], p[2]), size);
      }
      if (e.type === 'debris_explode' && Array.isArray(e.pos)) {
        const p = e.pos as number[];
        this.effects.explode(new THREE.Vector3(p[0], p[1], p[2]), 2);
      }
    }
  }

  /** Advance visuals; `input` may be null when no state is available yet. */
  update(dt: number, input: FrameInput | null, renderer: Renderer): void {
    this.time += dt;
    const planet = this.planet;
    const ship = this.ship;
    if (input?.events?.length) this.handleEvents(input.events);
    const vs = input?.vs ?? this.lastVs;
    if (!planet || !ship || !vs) {
      this.cam.update(dt, this.focus, new THREE.Quaternion(), 10, this.origin, (x, z) => this.terrain.heightAt(x, z), 20);
      return;
    }
    this.lastVs = vs;
    const q = new THREE.Quaternion(vs.q[0], vs.q[1], vs.q[2], vs.q[3]);
    const originW = new THREE.Vector3(vs.o[0], vs.o[1], vs.o[2]);
    this.focus.copy(originW).add(new THREE.Vector3(0, ship.height * 0.5, 0).applyQuaternion(q));

    // Velocity: given (live) or estimated from consecutive states (replay).
    if (input?.velocity) {
      this.vel.copy(input.velocity);
    } else if (this.prev && vs.t > this.prev.t + 1e-6) {
      const dtv = vs.t - this.prev.t;
      const est = new THREE.Vector3(vs.o[0] - this.prev.o[0], vs.o[1] - this.prev.o[1], vs.o[2] - this.prev.o[2]).divideScalar(dtv);
      this.vel.lerp(est, Math.min(1, dtv * 8));
    }
    this.prev = vs;

    if (this.focus.distanceTo(this.origin) > 4000) this.origin.set(Math.round(this.focus.x), Math.round(this.focus.y), Math.round(this.focus.z));

    const alt = this.focus.y;
    const ratio = this.densityRatio(alt);
    ship.apply(vs, this.origin, input?.temps ?? null, Math.min(1, (planet.surface_pressure * ratio) / 101_325));

    const groundAt = (x: number, z: number) => this.terrain.heightAt(x, z);
    const size = Math.max(ship.height, ship.radius * 2);
    this.cam.shake = this.effects.shake;
    this.cam.update(dt, this.focus, q, size, this.origin, groundAt, planet.terrain.pad_radius);
    const camW = this.cam.world;
    curveUniforms.uCurveCenter.value.set(camW.x - this.origin.x, -this.origin.y, camW.z - this.origin.z);

    const camGround = groundAt(camW.x, camW.z);
    this.terrain.update(this.focus.x, this.focus.z, Math.max(camW.y - camGround, 1), this.origin);
    const focusR = this.focus.clone().sub(this.origin);
    this.sky.update(this.cam.camera, camW.y, this.densityRatio(camW.y), focusR, size * 1.3);
    this.scene.fog = this.sky.fog;
    this.pad?.update(dt, this.origin);

    this.emitEffects(dt, vs, q, originW, ratio, groundAt);
    const pixelScale = (renderer.gl.domElement.height || window.innerHeight) / (2 * Math.tan(THREE.MathUtils.degToRad(this.cam.camera.fov) / 2));
    this.effects.update(dt, this.origin, this.wind, pixelScale, groundAt(this.focus.x, this.focus.z));
  }

  private emitEffects(dt: number, vs: VisualState, q: THREE.Quaternion, originW: THREE.Vector3, ratio: number,
    groundAt: (x: number, z: number) => number): void {
    const ship = this.ship!;
    const fx = this.effects;
    const planet = this.planet!;
    const toWorld = (p: THREE.Vector3) => p.clone().applyQuaternion(q).add(originW);
    const ground = new THREE.Color(planet.ground_color);
    const padDust = new THREE.Color(0.66, 0.66, 0.63);
    const soilDust = ground.clone().lerp(new THREE.Color(0.82, 0.78, 0.7), 0.3);
    // Dust over the concrete pad is grey; elsewhere it takes the (lightened) ground colour.
    const dustAt = (x: number, z: number) => (Math.hypot(x, z) < planet.terrain.pad_radius * 1.1 ? padDust : soilDust);
    const g = planet.surface_gravity;
    const frames = Math.min(dt * 60, 3);
    let shake = 0;

    ship.firingEngines(vs, (exitD, dirD, thr, exitR) => {
      const exit = toWorld(exitD);
      const dir = dirD.clone().applyQuaternion(q);
      shake = Math.max(shake, thr * 0.25);
      const flameSpeed = 60 + 120 * thr;
      for (let i = 0; i < 2 * frames; i++) {
        const s = exitR * (0.8 + Math.random() * 0.8);
        fx.fire.emit(exit.x, exit.y, exit.z, dir.x * flameSpeed + (Math.random() - 0.5) * 12 + this.vel.x,
          dir.y * flameSpeed + (Math.random() - 0.5) * 12 + this.vel.y, dir.z * flameSpeed + (Math.random() - 0.5) * 12 + this.vel.z,
          0.12 + Math.random() * 0.12, s, s * 2.5, 1.0, 0.55, 0.2, 0.5 * thr, 3, 0);
      }
      if (ratio > 0.002) {
        const n = Math.ceil(thr * 3 * frames * Math.min(1, ratio * 4 + 0.2));
        for (let i = 0; i < n; i++) {
          const sp = 25 + Math.random() * 40;
          const c = 0.78 + Math.random() * 0.15;
          fx.smoke.emit(exit.x, exit.y, exit.z, this.vel.x + dir.x * sp + (Math.random() - 0.5) * 6, this.vel.y + dir.y * sp + (Math.random() - 0.5) * 6,
            this.vel.z + dir.z * sp + (Math.random() - 0.5) * 6, 2.5 + Math.random() * 3.5, exitR * 2, exitR * 14, c, c, c * 1.02, 0.35 * Math.min(1, ratio * 3 + 0.15), 1.2, 1.2);
        }
      }
      // Dust kicked up when the plume reaches the ground.
      const gy = groundAt(exit.x, exit.z);
      const height = exit.y - gy;
      const reach = exitR * 40 + 10;
      if (height < reach && dir.y < -0.5) {
        const k = 1 - height / reach;
        const n = Math.ceil(k * thr * 6 * frames);
        const dust = dustAt(exit.x, exit.z);
        for (let i = 0; i < n; i++) {
          const a = Math.random() * Math.PI * 2;
          const sp = (12 + Math.random() * 25) * (0.4 + k);
          const c = 0.75 + Math.random() * 0.3;
          fx.smoke.emit(exit.x + Math.cos(a) * exitR, gy + 0.3, exit.z + Math.sin(a) * exitR, Math.cos(a) * sp, 1 + Math.random() * 4, Math.sin(a) * sp,
            2 + Math.random() * 2.5, 1 + exitR, 5 + exitR * 6, dust.r * c, dust.g * c, dust.b * c, 0.55 * k,
            ratio > 0.002 ? 0.8 : 0.05, ratio > 0.002 ? 0.3 : -g * 0.4);
        }
      }
    });

    ship.rcsJets(vs, (posD, dirD, power) => {
      const p = toWorld(posD);
      const d = dirD.clone().applyQuaternion(q);
      fx.smoke.emit(p.x, p.y, p.z, this.vel.x + d.x * 18, this.vel.y + d.y * 18, this.vel.z + d.z * 18, 0.35, 0.15, 1.0, 0.95, 0.95, 1, 0.5 * power, 2, 0);
    });

    // Re-entry plasma sheath and trail.
    const heat = vs.heat ?? 0;
    const glow = THREE.MathUtils.clamp((heat - 40e3) / 1.2e6, 0, 0.85);
    const pm = fx.plasma.material as THREE.MeshBasicMaterial;
    pm.opacity = glow * (0.75 + 0.25 * Math.sin(this.time * 40));
    const speed = this.vel.length();
    if (glow > 0.01 && speed > 50) {
      const flow = this.vel.clone().normalize();
      const r = Math.max(ship.radius * 1.8, ship.height * 0.45);
      const center = this.focus.clone().addScaledVector(flow, r * 0.4);
      fx.plasma.position.copy(center).sub(this.origin);
      fx.plasma.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), flow);
      fx.plasma.scale.set(r, r * 1.6, r);
      pm.color.setRGB(1, 0.45 + 0.25 * glow, 0.3 + 0.4 * glow);
      for (let i = 0; i < Math.ceil(glow * 6 * frames); i++) {
        const j = () => (Math.random() - 0.5) * r;
        fx.fire.emit(center.x + j(), center.y + j(), center.z + j(), this.vel.x * 0.85, this.vel.y * 0.85, this.vel.z * 0.85,
          0.4 + Math.random() * 0.4, r * 0.9, r * 2.2, 1, 0.5, 0.35, 0.35 * glow, 2.5, 0);
      }
      shake = Math.max(shake, glow * 0.5);
    } else {
      fx.plasma.scale.setScalar(0.001);
    }

    // Touchdown dust puff.
    const contact = vs.st !== 'flying' || this.focus.y - groundAt(this.focus.x, this.focus.z) < ship.height * 0.6 + 0.5;
    if (contact && !this.hadContact && speed > 1) {
      const gy = groundAt(this.focus.x, this.focus.z);
      const dust = dustAt(this.focus.x, this.focus.z);
      for (let i = 0; i < 40; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = 3 + Math.random() * 6;
        fx.smoke.emit(this.focus.x, gy + 0.2, this.focus.z, Math.cos(a) * sp, 0.5 + Math.random(), Math.sin(a) * sp, 2.5, 1, 4,
          dust.r, dust.g, dust.b, 0.5, 1.0, 0.1);
      }
    }
    this.hadContact = contact;
    fx.shake = Math.max(fx.shake, shake);
  }

  render(renderer: Renderer): void {
    renderer.render(this.scene, this.cam.camera);
  }

  dispose(): void {
    this.cam.detach();
    this.ship?.dispose();
    this.terrain.dispose();
  }
}
