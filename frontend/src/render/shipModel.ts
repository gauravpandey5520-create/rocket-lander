import * as THREE from 'three';
import type { Indices, LayoutPart, PartDef, VisualState } from '../api/types';
import { curved } from './curvature';

type MatOpts = { color: string; metalness?: number; roughness?: number; side?: THREE.Side };

function mat(o: MatOpts): THREE.MeshStandardMaterial {
  return curved(new THREE.MeshStandardMaterial({
    color: new THREE.Color(o.color), metalness: o.metalness ?? 0.35, roughness: o.roughness ?? 0.55, side: o.side ?? THREE.FrontSide,
  }));
}

function lathe(points: [number, number][], segments = 32): THREE.LatheGeometry {
  return new THREE.LatheGeometry(points.map(([r, y]) => new THREE.Vector2(Math.max(r, 1e-4), y)), segments);
}

function gridTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, 128, 128);
  g.strokeStyle = '#ffffff';
  g.lineWidth = 6;
  g.strokeRect(3, 3, 122, 122);
  g.lineWidth = 3;
  for (let i = 1; i < 8; i++) {
    g.beginPath(); g.moveTo(i * 16, 0); g.lineTo(i * 16, 128); g.stroke();
    g.beginPath(); g.moveTo(0, i * 16); g.lineTo(128, i * 16); g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
let GRID_TEX: THREE.CanvasTexture | null = null;

/** Blackbody-ish glow colour for a part temperature (K). */
export function heatColor(tempK: number, out: THREE.Color): THREE.Color {
  const t = (tempK - 750) / 1600;
  if (t <= 0) return out.setRGB(0, 0, 0);
  const x = Math.min(t, 1.2);
  return out.setRGB(Math.min(1, x * 2.2) * 1.4, Math.max(0, x * 1.6 - 0.35) * 1.1, Math.max(0, x * 1.5 - 0.9) * 1.2).multiplyScalar(0.5 + x);
}

export interface PartVisual {
  uid: number;
  lp: LayoutPart;
  def: PartDef;
  root: THREE.Group;
  mats: THREE.MeshStandardMaterial[];
  hinge?: THREE.Object3D;
  deflect?: THREE.Object3D;
  foot?: THREE.Object3D;
  bell?: THREE.Object3D;
  plume?: THREE.Group;
  plumeMats?: THREE.MeshBasicMaterial[];
  canopy?: THREE.Group;
  nozzles?: { pos: THREE.Vector3; dir: THREE.Vector3 }[];
  debris: number | null;
}

/** Procedural 3D model of a ship from its layout (design coordinates: +Y up the stack). */
export class ShipModel {
  readonly root = new THREE.Group();
  readonly debrisRoot = new THREE.Group();
  readonly parts = new Map<number, PartVisual>();
  private indices: Indices | null;
  private debrisGroups = new Map<number, THREE.Group>();
  private tmpColor = new THREE.Color();
  readonly engineLight = new THREE.PointLight(0xffa040, 0, 60, 1.6);
  height = 1;
  radius = 1;

  constructor(layout: LayoutPart[], defs: Map<string, PartDef> | Record<string, PartDef>, indices: Indices | null) {
    this.indices = indices;
    const lookup = (id: string) => (defs instanceof Map ? defs.get(id) : defs[id]);
    for (const lp of layout) {
      const def = lookup(lp.part);
      if (!def) continue;
      const v = this.buildPart(lp, def);
      this.parts.set(lp.uid, v);
      this.root.add(v.root);
      this.height = Math.max(this.height, lp.y_top);
      this.radius = Math.max(this.radius, Math.hypot(lp.attach[0], lp.attach[2]) + (lp.radial ? lp.span : Math.max(lp.r_top, lp.r_bot)));
    }
    this.root.traverse((o) => {
      if ((o as THREE.Mesh).isMesh && !(o.userData.noShadow)) {
        o.castShadow = true;
        o.receiveShadow = true;
      }
    });
    this.root.add(this.engineLight);
  }

  // ------------------------------------------------------------------ construction
  private buildPart(lp: LayoutPart, def: PartDef): PartVisual {
    const v: PartVisual = { uid: lp.uid, lp, def, root: new THREE.Group(), mats: [], debris: null };
    if (lp.radial) {
      v.root.position.set(lp.attach[0], lp.attach[1], lp.attach[2]);
      v.root.rotation.y = -lp.angle;
      this.buildRadial(v);
    } else {
      v.root.position.set(0, lp.y_bot, 0);
      this.buildStack(v);
    }
    v.root.userData.uid = lp.uid;
    return v;
  }

  private add(v: PartVisual, geom: THREE.BufferGeometry, m: THREE.MeshStandardMaterial, parent?: THREE.Object3D): THREE.Mesh {
    const mesh = new THREE.Mesh(geom, m);
    mesh.userData.uid = v.uid;
    (parent ?? v.root).add(mesh);
    if (!v.mats.includes(m)) v.mats.push(m);
    return mesh;
  }

  private buildStack(v: PartVisual): void {
    const { lp, def } = v;
    const L = lp.y_top - lp.y_bot;
    const rt = lp.r_top;
    const rb = lp.r_bot;
    const base = mat({ color: def.color });
    const dark = mat({ color: '#2a2d33', metalness: 0.6, roughness: 0.45 });
    switch (def.category) {
      case 'command': {
        if (def.crew > 0 || rt < rb * 0.8) {
          this.add(v, lathe([[0, 0], [rb * 0.92, 0], [rb, L * 0.05], [rt * 1.02, L * 0.9], [rt * 0.85, L * 0.98], [rt * 0.4, L], [0, L]]), base);
          // Windows.
          const win = mat({ color: '#0a1a2a', metalness: 0.9, roughness: 0.15 });
          for (let i = 0; i < Math.max(1, def.crew); i++) {
            const a = (i / Math.max(1, def.crew)) * Math.PI * 2 + Math.PI / 4;
            const r = (rb + rt) * 0.5 * 1.01;
            const w = this.add(v, new THREE.CircleGeometry(Math.min(0.12, rb * 0.15) * (rb > 1 ? 1.6 : 1), 12), win);
            w.position.set(Math.cos(a) * r, L * 0.55, Math.sin(a) * r);
            w.lookAt(new THREE.Vector3(Math.cos(a) * r * 2, L * 0.55 + (rb - rt) * 0.5, Math.sin(a) * r * 2));
          }
        } else {
          this.add(v, lathe([[0, 0], [rb, 0], [rb, L * 0.15], [rb * 0.97, L * 0.2], [rb * 0.97, L * 0.8], [rt, L * 0.85], [rt, L], [0, L]]), base);
          const band = this.add(v, new THREE.CylinderGeometry(rb * 1.005, rb * 1.005, L * 0.12, 32, 1, true), dark);
          band.position.y = L * 0.5;
        }
        break;
      }
      case 'nose': {
        const pts: [number, number][] = [[0, 0], [rb, 0]];
        for (let i = 1; i <= 14; i++) {
          const t = i / 14;
          pts.push([Math.max(rt, rb * Math.sqrt(Math.max(0, 1 - Math.pow(t, 1.7)))), L * t]);
        }
        pts.push([0, L]);
        this.add(v, lathe(pts), base);
        break;
      }
      case 'tank':
      case 'adapter': {
        const c = Math.min(L * 0.06, 0.08);
        this.add(v, lathe([[0, 0], [rb * 0.95, 0], [rb, c], [rt, L - c], [rt * 0.95, L], [0, L]]), base);
        if (def.mono > 0) break;
        const stripe = mat({ color: '#30343c', metalness: 0.5, roughness: 0.5 });
        for (const f of L > 4 ? [0.18, 0.5, 0.82] : [0.15, 0.85]) {
          const r = rb + (rt - rb) * f;
          const s = this.add(v, new THREE.CylinderGeometry(r * 1.004, r * 1.004, Math.min(0.12, L * 0.03), 32, 1, true), stripe);
          s.position.y = L * f;
        }
        break;
      }
      case 'engine': {
        const throatY = L * 0.62;
        const exit = rb;
        const throat = Math.max(exit * 0.3, rt * 0.22);
        this.add(v, lathe([[0, throatY], [rt * 0.55, throatY], [rt * 0.75, L * 0.8], [rt, L * 0.95], [rt, L], [0, L]]), dark);
        const bellPivot = new THREE.Group();
        bellPivot.position.y = throatY;
        v.root.add(bellPivot);
        v.bell = bellPivot;
        const pts: [number, number][] = [];
        for (let i = 0; i <= 12; i++) {
          const t = i / 12;
          pts.push([throat + (exit - throat) * Math.pow(1 - t, 1.8), -throatY + throatY * t]);
        }
        const bellMat = mat({ color: def.color, metalness: 0.75, roughness: 0.35, side: THREE.DoubleSide });
        this.add(v, lathe(pts, 28), bellMat, bellPivot);
        // Plume: bright core and wider outer flame, fading along their length.
        const plume = new THREE.Group();
        plume.position.y = -throatY;
        bellPivot.add(plume);
        v.plume = plume;
        v.plumeMats = [];
        for (const [rTop, rBot, col] of [[exit * 0.95, exit * 1.4, 0xff8a2a], [exit * 0.55, exit * 0.35, 0xfff1c0]] as [number, number, number][]) {
          const g = new THREE.CylinderGeometry(rTop, rBot, 1, 24, 6, true);
          g.translate(0, -0.5, 0);
          const colors = new Float32Array(g.attributes.position.count * 3);
          const c = new THREE.Color(col);
          for (let i = 0; i < g.attributes.position.count; i++) {
            const y = -g.attributes.position.getY(i);
            const f = Math.pow(Math.max(0, 1 - y), 1.6);
            colors.set([c.r * f, c.g * f, c.b * f], i * 3);
          }
          g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
          const m = curved(new THREE.MeshBasicMaterial({
            vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
          }));
          const mesh = new THREE.Mesh(g, m);
          mesh.userData.noShadow = true;
          plume.add(mesh);
          v.plumeMats.push(m);
        }
        plume.visible = false;
        break;
      }
      case 'heatshield': {
        this.add(v, lathe([[0, 0], [rb * 0.5, L * 0.12], [rb * 0.85, L * 0.3], [rb, L * 0.5], [rt, L], [0, L]]), mat({ color: def.color, metalness: 0.05, roughness: 0.9 }));
        break;
      }
      case 'decoupler': {
        this.add(v, lathe([[0, 0], [rb, 0], [rb, L], [0, L]]), mat({ color: def.color, metalness: 0.7, roughness: 0.35 }));
        break;
      }
      case 'parachute': {
        this.add(v, lathe([[0, 0], [rb, 0], [rb * 0.96, L * 0.55], [rt, L * 0.92], [rt * 0.6, L], [0, L]]), base);
        v.canopy = this.buildCanopy(def);
        break;
      }
      default:
        this.add(v, lathe([[0, 0], [rb, 0], [rt, L], [0, L]]), base);
    }
  }

  private buildRadial(v: PartVisual): void {
    const { lp, def } = v;
    const base = mat({ color: def.color });
    const span = def.span;
    const len = def.length;
    switch (def.category) {
      case 'fin': {
        const c = len;
        const shape = new THREE.Shape();
        shape.moveTo(0, -c / 2);
        shape.lineTo(span, -c / 2);
        shape.lineTo(span, -c / 2 + 0.45 * c);
        shape.lineTo(0, c / 2);
        shape.closePath();
        const g = new THREE.ExtrudeGeometry(shape, { depth: 0.06, bevelEnabled: false });
        g.translate(0, 0, -0.03);
        this.add(v, g, base);
        break;
      }
      case 'gridfin': {
        const hinge = new THREE.Group();
        const deflect = new THREE.Group();
        hinge.add(deflect);
        v.root.add(hinge);
        v.hinge = hinge;
        v.deflect = deflect;
        GRID_TEX ??= gridTexture();
        const m = curved(new THREE.MeshStandardMaterial({
          color: new THREE.Color(def.color), metalness: 0.7, roughness: 0.4, map: GRID_TEX, alphaTest: 0.5, side: THREE.DoubleSide,
        }));
        const w = Math.max(0.6, span * 0.65);
        const g = new THREE.BoxGeometry(span, len, w);
        g.translate(span / 2, 0, 0);
        this.add(v, g, m, deflect);
        const arm = this.add(v, new THREE.CylinderGeometry(0.05, 0.05, 0.3, 8), mat({ color: '#444', metalness: 0.7 }), hinge);
        arm.rotation.z = Math.PI / 2;
        arm.position.x = 0.1;
        break;
      }
      case 'airbrake': {
        const hinge = new THREE.Group();
        hinge.position.y = len / 2;
        v.root.add(hinge);
        v.hinge = hinge;
        const g = new THREE.BoxGeometry(Math.max(span * 0.3, 0.04), len, 0.6);
        g.translate(0.03, -len / 2, 0);
        this.add(v, g, base, hinge);
        break;
      }
      case 'leg': {
        const L = def.leg!.length;
        const hinge = new THREE.Group();
        v.root.add(hinge);
        v.hinge = hinge;
        const r = Math.max(0.05, L * 0.018);
        const strut = new THREE.CylinderGeometry(r * 0.7, r, L, 10);
        strut.translate(0, L / 2, 0);
        this.add(v, strut, base, hinge);
        const foot = new THREE.Group();
        foot.position.y = L;
        hinge.add(foot);
        v.foot = foot;
        const pad = this.add(v, new THREE.CylinderGeometry(r * 3.2, r * 3.6, r * 1.2, 16), mat({ color: '#9a9a9a', metalness: 0.6 }), foot);
        pad.position.y = -r * 0.3;
        break;
      }
      case 'rcs': {
        const box = this.add(v, new THREE.BoxGeometry(span * 0.8, len, len * 0.8), base);
        box.position.x = span * 0.4;
        const nm = mat({ color: '#333', metalness: 0.8, roughness: 0.3 });
        v.nozzles = [];
        const dirs = [new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, 1, 0)];
        for (const d of dirs) {
          // Nozzle k pushes the ship along -exhaust; exhaust leaves along d.
          const cone = new THREE.ConeGeometry(0.05, 0.1, 8, 1, true);
          const m = this.add(v, cone, nm);
          m.position.set(span * 0.4, 0, 0).addScaledVector(d, len * 0.45);
          m.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), d);
          v.nozzles.push({ pos: m.position.clone(), dir: d.clone() });
        }
        break;
      }
      case 'parachute': {
        const g = new THREE.CylinderGeometry(span * 0.5, span * 0.5, len, 14);
        const m = this.add(v, g, base);
        m.position.x = span * 0.5;
        v.canopy = this.buildCanopy(def);
        break;
      }
      default: {
        const m = this.add(v, new THREE.BoxGeometry(Math.max(span, 0.1), len, 0.2), base);
        m.position.x = span / 2;
      }
    }
    void lp;
  }

  private buildCanopy(def: PartDef): THREE.Group {
    const d = def.chute!.canopy_diameter;
    const group = new THREE.Group();
    const distance = 1.3 * d;
    const dome = new THREE.SphereGeometry(d / 2, 24, 10, 0, Math.PI * 2, 0, 1.15);
    const colors = new Float32Array(dome.attributes.position.count * 3);
    const c1 = new THREE.Color(def.color);
    const c2 = new THREE.Color('#f4f4f4');
    for (let i = 0; i < dome.attributes.position.count; i++) {
      const x = dome.attributes.position.getX(i);
      const z = dome.attributes.position.getZ(i);
      const a = Math.atan2(z, x);
      const c = Math.floor(((a + Math.PI) / (Math.PI * 2)) * 12) % 2 === 0 ? c1 : c2;
      colors.set([c.r, c.g, c.b], i * 3);
    }
    dome.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const m = curved(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, side: THREE.DoubleSide }));
    const mesh = new THREE.Mesh(dome, m);
    mesh.position.y = distance - d * 0.2;
    mesh.castShadow = true;
    group.add(mesh);
    const lines: number[] = [];
    const rimY = distance - d * 0.2 + (d / 2) * Math.cos(1.15);
    const rimR = (d / 2) * Math.sin(1.15);
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      lines.push(0, 0, 0, Math.cos(a) * rimR, rimY, Math.sin(a) * rimR);
    }
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.Float32BufferAttribute(lines, 3));
    group.add(new THREE.LineSegments(lg, curved(new THREE.LineBasicMaterial({ color: 0xdddddd, transparent: true, opacity: 0.7 }))));
    group.visible = false;
    group.userData.diameter = d;
    this.root.add(group);
    return group;
  }

  // ------------------------------------------------------------------ state updates
  assignDebris(debrisId: number, uids: number[]): void {
    let g = this.debrisGroups.get(debrisId);
    if (!g) {
      g = new THREE.Group();
      g.userData.debrisId = debrisId;
      this.debrisGroups.set(debrisId, g);
      this.debrisRoot.add(g);
    }
    for (const uid of uids) {
      const v = this.parts.get(uid);
      if (!v || v.debris !== null) continue;
      v.debris = debrisId;
      g.add(v.root);
      v.root.visible = true;
      if (v.plume) v.plume.visible = false;
      if (v.canopy) v.canopy.visible = false;
    }
  }

  /** Undo every assignDebris() (used when a replay seeks backwards). */
  resetDebris(): void {
    for (const v of this.parts.values()) {
      if (v.debris === null) continue;
      v.debris = null;
      this.root.add(v.root);
    }
    for (const g of this.debrisGroups.values()) g.removeFromParent();
    this.debrisGroups.clear();
  }

  /** Apply actuator states, part temperatures and debris poses (origin = render offset). */
  apply(vs: VisualState, origin: THREE.Vector3, temps: number[] | null, ambientPressureRatio: number): void {
    const idx = this.indices;
    this.root.position.set(vs.o[0] - origin.x, vs.o[1] - origin.y, vs.o[2] - origin.z);
    this.root.quaternion.set(vs.q[0], vs.q[1], vs.q[2], vs.q[3]);
    const gone = new Set(vs.gone ?? []);
    for (const v of this.parts.values()) {
      if (v.debris === null) v.root.visible = !gone.has(v.uid);
    }
    let lightThrottle = 0;
    let lightY = 0;
    if (idx) {
      idx.engines.forEach((uid, k) => {
        const v = this.parts.get(uid);
        if (!v || !v.bell) return;
        const thr = vs.thr[k] ?? 0;
        v.bell.rotation.set(vs.gim[2 * k] ?? 0, 0, vs.gim[2 * k + 1] ?? 0);
        const plume = v.plume!;
        const on = thr > 0.01 && v.debris === null && !gone.has(uid);
        plume.visible = on;
        if (on) {
          const exit = v.lp.r_bot;
          const vac = 1 - Math.min(1, ambientPressureRatio);
          const len = exit * (3 + 9 * thr) * (1 + 1.6 * vac) * (0.92 + 0.16 * Math.random());
          const widen = 1 + 2.2 * vac;
          plume.scale.set(widen, len, widen);
          v.plumeMats![0].opacity = 0.45 + 0.4 * thr;
          v.plumeMats![1].opacity = 0.6 + 0.4 * thr;
          if (thr > lightThrottle) {
            lightThrottle = thr;
            lightY = v.lp.y_bot - exit * 2;
          }
        }
      });
      idx.fins.forEach((uid, k) => {
        const v = this.parts.get(uid);
        if (!v || !v.hinge) return;
        const dep = vs.fdep[k] ?? 1;
        v.hinge.rotation.z = (1 - dep) * (Math.PI / 2);
        if (v.deflect) v.deflect.rotation.x = vs.fin[k] ?? 0;
      });
      idx.airbrakes.forEach((uid, k) => {
        const v = this.parts.get(uid);
        if (v?.hinge) v.hinge.rotation.z = (vs.ab[k] ?? 0) * THREE.MathUtils.degToRad(70);
      });
      idx.legs.forEach((uid, k) => {
        const v = this.parts.get(uid);
        if (!v || !v.hinge) return;
        const phi = (vs.leg[k] ?? 0) * (Math.PI - THREE.MathUtils.degToRad(v.def.leg!.spread));
        v.hinge.rotation.z = -phi;
        if (v.foot) v.foot.rotation.z = phi;
      });
      idx.chutes.forEach((uid, k) => {
        const v = this.parts.get(uid);
        const ch = vs.ch[k];
        if (!v || !v.canopy || !ch) return;
        const [stateCode, open, dx, dy, dz] = ch;
        const show = (stateCode === 2 || stateCode === 3) && v.debris === null && !gone.has(uid);
        v.canopy.visible = show;
        if (show) {
          const lp = v.lp;
          const anchor = lp.radial ? new THREE.Vector3(...lp.attach) : new THREE.Vector3(0, lp.y_top, 0);
          v.canopy.position.copy(anchor);
          const dir = new THREE.Vector3(dx, dy, dz);
          if (dir.lengthSq() > 1e-6) v.canopy.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
          const s = Math.max(0.06, open);
          v.canopy.scale.set(s, 0.35 + 0.65 * s, s);
        }
      });
    }
    this.engineLight.intensity = lightThrottle * 40;
    this.engineLight.position.set(0, lightY, 0);

    if (temps) {
      for (const v of this.parts.values()) {
        const t = temps[v.uid] ?? 0;
        heatColor(t, this.tmpColor);
        for (const m of v.mats) m.emissive.copy(this.tmpColor);
      }
    }

    // Debris poses.
    const seen = new Set<number>();
    for (const d of vs.deb) {
      const g = this.debrisGroups.get(d.id);
      if (!g) continue;
      seen.add(d.id);
      g.visible = !d.x;
      g.position.set(d.o[0] - origin.x, d.o[1] - origin.y, d.o[2] - origin.z);
      g.quaternion.set(d.q[0], d.q[1], d.q[2], d.q[3]);
    }
    for (const [id, g] of this.debrisGroups) if (!seen.has(id)) g.visible = false;
  }

  /** World-space RCS jets that are firing (for particle effects). */
  rcsJets(vs: VisualState, cb: (posDesign: THREE.Vector3, dirDesign: THREE.Vector3, power: number) => void): void {
    if (!this.indices) return;
    this.indices.rcs.forEach((uid, k) => {
      const v = this.parts.get(uid);
      if (!v || !v.nozzles || v.debris !== null || !v.root.visible) return;
      for (let n = 0; n < 4; n++) {
        const a = vs.rcs[k * 4 + n] ?? 0;
        if (a < 0.05) continue;
        // Physics nozzle n pushes along (t, -t, up, -up)[n]; visual nozzle n points its exhaust the opposite way.
        const nz = v.nozzles[n];
        const p = nz.pos.clone().applyEuler(new THREE.Euler(0, -v.lp.angle, 0)).add(new THREE.Vector3(...v.lp.attach));
        const d = nz.dir.clone().applyEuler(new THREE.Euler(0, -v.lp.angle, 0));
        cb(p, d, a);
      }
    });
  }

  /** Engines currently firing: nozzle exit (design coords), exhaust direction, throttle. */
  firingEngines(vs: VisualState, cb: (exitDesign: THREE.Vector3, dirDesign: THREE.Vector3, throttle: number, exitRadius: number) => void): void {
    if (!this.indices) return;
    const gone = new Set(vs.gone ?? []);
    this.indices.engines.forEach((uid, k) => {
      const v = this.parts.get(uid);
      const thr = vs.thr[k] ?? 0;
      if (!v || thr < 0.01 || v.debris !== null || gone.has(uid)) return;
      const gx = vs.gim[2 * k] ?? 0;
      const gz = vs.gim[2 * k + 1] ?? 0;
      const dir = new THREE.Vector3(Math.tan(gz), -1, -Math.tan(gx)).normalize();
      cb(new THREE.Vector3(0, v.lp.y_bot, 0), dir, thr, v.lp.r_bot);
    });
  }

  setHighlight(uids: Set<number>, color = 0x2a6cff): void {
    for (const v of this.parts.values()) {
      const on = uids.has(v.uid);
      for (const m of v.mats) m.emissive.set(on ? color : 0x000000);
    }
  }

  dispose(): void {
    const seen = new Set<THREE.Material | THREE.BufferGeometry>();
    const free = (o: THREE.Object3D) => {
      const mesh = o as THREE.Mesh;
      if (mesh.geometry && !seen.has(mesh.geometry)) { seen.add(mesh.geometry); mesh.geometry.dispose(); }
      const m = mesh.material as THREE.Material | THREE.Material[] | undefined;
      for (const mm of Array.isArray(m) ? m : m ? [m] : []) if (!seen.has(mm)) { seen.add(mm); mm.dispose(); }
    };
    this.root.traverse(free);
    this.debrisRoot.traverse(free);
    this.root.removeFromParent();
    this.debrisRoot.removeFromParent();
  }
}
