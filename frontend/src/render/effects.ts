import * as THREE from 'three';
import { CURVE_GLSL, curveUniforms } from './curvature';

const vertex = /* glsl */ `
attribute float size;
attribute vec4 rgba;
varying vec4 vColor;
uniform float uPixelScale;
uniform vec3 uCurveCenter;
uniform float uPlanetR;
#include <common>
#include <logdepthbuf_pars_vertex>
${CURVE_GLSL}
void main() {
  vColor = rgba;
  vec4 cw = curveWorld(modelMatrix * vec4(position, 1.0));
  vec4 mv = viewMatrix * cw;
  gl_Position = projectionMatrix * mv;
  gl_PointSize = clamp(size * uPixelScale / max(-mv.z, 0.1), 0.0, 600.0);
  if (rgba.a <= 0.001) gl_PointSize = 0.0;
  #include <logdepthbuf_vertex>
}`;

const fragment = /* glsl */ `
varying vec4 vColor;
#include <common>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  vec2 c = gl_PointCoord - 0.5;
  float r = dot(c, c) * 4.0;
  if (r > 1.0) discard;
  float a = vColor.a * (1.0 - r) * (1.0 - r);
  gl_FragColor = vec4(vColor.rgb, a);
}`;

/** CPU-simulated particles kept in world coordinates (float64) and drawn as soft points. */
export class ParticleSystem {
  readonly points: THREE.Points;
  private readonly max: number;
  private next = 0;
  private wpos: Float64Array;
  private vel: Float32Array;
  private life: Float32Array;
  private maxLife: Float32Array;
  private s0: Float32Array;
  private s1: Float32Array;
  private col: Float32Array;
  private drag: Float32Array;
  private buoy: Float32Array;
  private posAttr: THREE.BufferAttribute;
  private rgbaAttr: THREE.BufferAttribute;
  private sizeAttr: THREE.BufferAttribute;
  readonly material: THREE.ShaderMaterial;

  constructor(max: number, additive: boolean) {
    this.max = max;
    this.wpos = new Float64Array(max * 3);
    this.vel = new Float32Array(max * 3);
    this.life = new Float32Array(max);
    this.maxLife = new Float32Array(max).fill(1);
    this.s0 = new Float32Array(max);
    this.s1 = new Float32Array(max);
    this.col = new Float32Array(max * 4);
    this.drag = new Float32Array(max);
    this.buoy = new Float32Array(max);
    const g = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(new Float32Array(max * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.rgbaAttr = new THREE.BufferAttribute(new Float32Array(max * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.sizeAttr = new THREE.BufferAttribute(new Float32Array(max), 1).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.posAttr);
    g.setAttribute('rgba', this.rgbaAttr);
    g.setAttribute('size', this.sizeAttr);
    this.material = new THREE.ShaderMaterial({
      vertexShader: vertex,
      fragmentShader: fragment,
      uniforms: { uPixelScale: { value: 800 }, uCurveCenter: curveUniforms.uCurveCenter, uPlanetR: curveUniforms.uPlanetR },
      transparent: true,
      depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    this.points = new THREE.Points(g, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = additive ? 12 : 10;
  }

  emit(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number,
    size0: number, size1: number, r: number, g: number, b: number, a: number, drag = 0.6, buoy = 0): void {
    const i = this.next;
    this.next = (this.next + 1) % this.max;
    this.wpos[i * 3] = x; this.wpos[i * 3 + 1] = y; this.wpos[i * 3 + 2] = z;
    this.vel[i * 3] = vx; this.vel[i * 3 + 1] = vy; this.vel[i * 3 + 2] = vz;
    this.life[i] = life; this.maxLife[i] = life;
    this.s0[i] = size0; this.s1[i] = size1;
    this.col[i * 4] = r; this.col[i * 4 + 1] = g; this.col[i * 4 + 2] = b; this.col[i * 4 + 3] = a;
    this.drag[i] = drag; this.buoy[i] = buoy;
  }

  update(dt: number, origin: THREE.Vector3, wind: THREE.Vector3, pixelScale: number, groundY: number): void {
    this.material.uniforms.uPixelScale.value = pixelScale;
    const pos = this.posAttr.array as Float32Array;
    const rgba = this.rgbaAttr.array as Float32Array;
    const size = this.sizeAttr.array as Float32Array;
    for (let i = 0; i < this.max; i++) {
      if (this.life[i] <= 0) {
        rgba[i * 4 + 3] = 0;
        continue;
      }
      this.life[i] -= dt;
      const k = Math.min(1, this.drag[i] * dt);
      this.vel[i * 3] += (wind.x - this.vel[i * 3]) * k;
      this.vel[i * 3 + 1] += (wind.y - this.vel[i * 3 + 1]) * k + this.buoy[i] * dt;
      this.vel[i * 3 + 2] += (wind.z - this.vel[i * 3 + 2]) * k;
      this.wpos[i * 3] += this.vel[i * 3] * dt;
      this.wpos[i * 3 + 1] += this.vel[i * 3 + 1] * dt;
      this.wpos[i * 3 + 2] += this.vel[i * 3 + 2] * dt;
      if (this.wpos[i * 3 + 1] < groundY && this.vel[i * 3 + 1] < 0 && Math.abs(this.wpos[i * 3 + 1] - groundY) < 50) {
        this.wpos[i * 3 + 1] = groundY;
        this.vel[i * 3 + 1] *= -0.2;
      }
      const f = Math.max(this.life[i], 0) / this.maxLife[i];
      pos[i * 3] = this.wpos[i * 3] - origin.x;
      pos[i * 3 + 1] = this.wpos[i * 3 + 1] - origin.y;
      pos[i * 3 + 2] = this.wpos[i * 3 + 2] - origin.z;
      rgba[i * 4] = this.col[i * 4];
      rgba[i * 4 + 1] = this.col[i * 4 + 1];
      rgba[i * 4 + 2] = this.col[i * 4 + 2];
      rgba[i * 4 + 3] = this.col[i * 4 + 3] * Math.pow(f, 0.8) * Math.min(1, (1 - f) * 12 + 0.25);
      size[i] = this.s1[i] + (this.s0[i] - this.s1[i]) * f;
    }
    this.posAttr.needsUpdate = true;
    this.rgbaAttr.needsUpdate = true;
    this.sizeAttr.needsUpdate = true;
  }

  clear(): void {
    this.life.fill(0);
  }
}

interface Flash { light: THREE.PointLight; t: number; dur: number; pos: THREE.Vector3; power: number }

/** All transient visual effects: smoke, fire, dust, RCS puffs, explosions, plasma. */
export class Effects {
  readonly group = new THREE.Group();
  readonly smoke = new ParticleSystem(5000, false);
  readonly fire = new ParticleSystem(4000, true);
  readonly plasma: THREE.Mesh;
  private flashes: Flash[] = [];
  shake = 0;

  constructor() {
    this.group.add(this.smoke.points, this.fire.points);
    const g = new THREE.SphereGeometry(1, 24, 16);
    const m = new THREE.MeshBasicMaterial({
      color: 0xff7a40, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    });
    this.plasma = new THREE.Mesh(g, m);
    this.plasma.frustumCulled = false;
    this.plasma.renderOrder = 13;
    this.group.add(this.plasma);
  }

  explode(world: THREE.Vector3, size: number): void {
    const n = Math.min(260, 40 + size * 25);
    for (let i = 0; i < n; i++) {
      const d = new THREE.Vector3(Math.random() - 0.5, Math.random() * 0.8 - 0.2, Math.random() - 0.5).normalize();
      const sp = (4 + Math.random() * 14) * Math.sqrt(size);
      this.fire.emit(world.x, world.y, world.z, d.x * sp, d.y * sp, d.z * sp, 0.6 + Math.random() * 0.8,
        size * (1.5 + Math.random() * 2), size * 4, 1, 0.55 + Math.random() * 0.3, 0.15, 0.9, 1.5, 3);
    }
    for (let i = 0; i < n * 0.7; i++) {
      const d = new THREE.Vector3(Math.random() - 0.5, Math.random() * 0.9, Math.random() - 0.5).normalize();
      const sp = (2 + Math.random() * 8) * Math.sqrt(size);
      const c = 0.12 + Math.random() * 0.15;
      this.smoke.emit(world.x, world.y, world.z, d.x * sp, d.y * sp, d.z * sp, 3 + Math.random() * 4,
        size * 2, size * 9, c, c, c, 0.75, 0.9, 1.5);
    }
    for (let i = 0; i < 40; i++) {
      const d = new THREE.Vector3(Math.random() - 0.5, Math.random() * 0.7, Math.random() - 0.5).normalize();
      const sp = 20 + Math.random() * 40;
      this.fire.emit(world.x, world.y, world.z, d.x * sp, d.y * sp, d.z * sp, 0.8 + Math.random(), 0.4, 0.1, 1, 0.8, 0.4, 1, 0.3, -9);
    }
    const light = new THREE.PointLight(0xffa040, 0, size * 60, 1.5);
    this.group.add(light);
    this.flashes.push({ light, t: 0, dur: 0.9, pos: world.clone(), power: 300 * size });
    this.shake = Math.min(3, this.shake + size * 0.6);
  }

  update(dt: number, origin: THREE.Vector3, wind: THREE.Vector3, pixelScale: number, groundY: number): void {
    this.smoke.update(dt, origin, wind, pixelScale, groundY);
    this.fire.update(dt, origin, wind.clone().multiplyScalar(0.3), pixelScale, groundY);
    for (const f of this.flashes) {
      f.t += dt;
      f.light.position.set(f.pos.x - origin.x, f.pos.y - origin.y, f.pos.z - origin.z);
      f.light.intensity = f.power * Math.max(0, 1 - f.t / f.dur);
    }
    this.flashes = this.flashes.filter((f) => {
      if (f.t < f.dur) return true;
      f.light.removeFromParent();
      f.light.dispose();
      return false;
    });
    this.shake = Math.max(0, this.shake - dt * 1.5);
  }

  clear(): void {
    this.smoke.clear();
    this.fire.clear();
    (this.plasma.material as THREE.MeshBasicMaterial).opacity = 0;
  }
}
