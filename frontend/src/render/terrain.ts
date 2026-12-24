import * as THREE from 'three';
import { terrainGrid } from '../api/rest';
import type { PlanetConfig, TerrainConfig } from '../api/types';
import { curved } from './curvature';

const N = 128;
export const LEVEL_STEPS = [2, 8, 32, 128, 512, 2048, 8192, 32768];
const VERTS = (N + 1) * (N + 1);
const BORDER = 4 * N;

function borderIndices(): number[] {
  const out: number[] = [];
  for (let i = 0; i < N; i++) out.push(i); // j = 0
  for (let j = 0; j < N; j++) out.push(j * (N + 1) + N); // i = N
  for (let i = N; i > 0; i--) out.push(N * (N + 1) + i); // j = N
  for (let j = N; j > 0; j--) out.push(j * (N + 1)); // i = 0
  return out;
}
const BORDER_IDX = borderIndices();

function hash2(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

function smoothNoise(x: number, z: number): number {
  const xi = Math.floor(x);
  const zi = Math.floor(z);
  const fx = x - xi;
  const fz = z - zi;
  const u = fx * fx * (3 - 2 * fx);
  const v = fz * fz * (3 - 2 * fz);
  const a = hash2(xi, zi);
  const b = hash2(xi + 1, zi);
  const c = hash2(xi, zi + 1);
  const d = hash2(xi + 1, zi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

class Level {
  readonly step: number;
  readonly size: number;
  readonly mesh: THREE.Mesh;
  readonly geom: THREE.BufferGeometry;
  x0 = NaN; // world corner of the displayed grid
  z0 = NaN;
  heights: Float32Array | null = null;
  private wantKey = '';
  private holeKey = '';
  visible = false;

  constructor(step: number, material: THREE.Material) {
    this.step = step;
    this.size = step * N;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array((VERTS + BORDER) * 3), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array((VERTS + BORDER) * 3), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array((VERTS + BORDER) * 3), 3));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(N * N * 6 + BORDER * 6), 1));
    g.setDrawRange(0, 0);
    this.geom = g;
    this.mesh = new THREE.Mesh(g, material);
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = step <= 8;
    this.mesh.visible = false;
  }

  desiredCorner(fx: number, fz: number): [number, number] {
    const snap = this.step * 8;
    return [Math.floor((fx - this.size / 2) / snap) * snap, Math.floor((fz - this.size / 2) / snap) * snap];
  }

  request(terrain: TerrainConfig, fx: number, fz: number, colors: [THREE.Color, THREE.Color], onReady: () => void): void {
    const [x0, z0] = this.desiredCorner(fx, fz);
    const key = `${x0},${z0}`;
    if (key === this.wantKey) return;
    this.wantKey = key;
    terrainGrid(terrain, x0, z0, this.step, N)
      .then((heights) => {
        if (key !== this.wantKey) return;
        this.apply(x0, z0, heights, colors);
        onReady();
      })
      .catch(() => {
        if (key === this.wantKey) this.wantKey = '';
      });
  }

  private apply(x0: number, z0: number, hgt: Float32Array, colors: [THREE.Color, THREE.Color]): void {
    this.x0 = x0;
    this.z0 = z0;
    this.heights = hgt;
    this.holeKey = '';
    const pos = this.geom.attributes.position.array as Float32Array;
    const nor = this.geom.attributes.normal.array as Float32Array;
    const col = this.geom.attributes.color.array as Float32Array;
    const s = this.step;
    const [c1, c2] = colors;
    const at = (i: number, j: number) => hgt[Math.min(Math.max(j, 0), N) * (N + 1) + Math.min(Math.max(i, 0), N)];
    for (let j = 0; j <= N; j++) {
      for (let i = 0; i <= N; i++) {
        const k = j * (N + 1) + i;
        const y = hgt[k];
        pos[k * 3] = i * s;
        pos[k * 3 + 1] = y;
        pos[k * 3 + 2] = j * s;
        let nx = (at(i - 1, j) - at(i + 1, j)) / (2 * s);
        let nz = (at(i, j - 1) - at(i, j + 1)) / (2 * s);
        let ny = 1;
        const len = Math.hypot(nx, ny, nz);
        nx /= len; ny /= len; nz /= len;
        nor[k * 3] = nx; nor[k * 3 + 1] = ny; nor[k * 3 + 2] = nz;
        const wx = x0 + i * s;
        const wz = z0 + j * s;
        const slope = 1 - ny;
        const n1 = smoothNoise(wx / 900, wz / 900) * 0.6 + smoothNoise(wx / 120, wz / 120) * 0.3 + smoothNoise(wx / 17, wz / 17) * 0.1;
        let t = Math.min(Math.max(slope * 3.2 + (n1 - 0.5) * 0.9, 0), 1);
        const shade = 0.82 + 0.36 * smoothNoise(wx / 45 + 7.1, wz / 45 - 3.3);
        col[k * 3] = (c1.r + (c2.r - c1.r) * t) * shade;
        col[k * 3 + 1] = (c1.g + (c2.g - c1.g) * t) * shade;
        col[k * 3 + 2] = (c1.b + (c2.b - c1.b) * t) * shade;
      }
    }
    // Skirt: border vertices pulled down to hide cracks between levels.
    const drop = s * 2.5;
    for (let b = 0; b < BORDER; b++) {
      const src = BORDER_IDX[b];
      const dst = VERTS + b;
      pos[dst * 3] = pos[src * 3];
      pos[dst * 3 + 1] = pos[src * 3 + 1] - drop;
      pos[dst * 3 + 2] = pos[src * 3 + 2];
      for (let c = 0; c < 3; c++) {
        nor[dst * 3 + c] = nor[src * 3 + c];
        col[dst * 3 + c] = col[src * 3 + c] * 0.8;
      }
    }
    this.geom.attributes.position.needsUpdate = true;
    this.geom.attributes.normal.needsUpdate = true;
    this.geom.attributes.color.needsUpdate = true;
    this.geom.computeBoundingSphere();
  }

  get ready(): boolean {
    return Number.isFinite(this.x0);
  }

  reset(): void {
    this.x0 = NaN;
    this.z0 = NaN;
    this.heights = null;
    this.wantKey = '';
    this.holeKey = '';
    this.mesh.visible = false;
  }

  /** Rebuild the index buffer, leaving a hole where the finer level is drawn. */
  setHole(hole: [number, number, number, number] | null): void {
    const key = hole ? hole.join(',') : 'none';
    if (key === this.holeKey) return;
    this.holeKey = key;
    const idx = this.geom.index!.array as Uint32Array;
    let n = 0;
    let hi0 = N, hi1 = -1, hj0 = N, hj1 = -1;
    if (hole) {
      hi0 = Math.ceil((hole[0] - this.x0) / this.step) + 1;
      hi1 = Math.floor((hole[2] - this.x0) / this.step) - 1;
      hj0 = Math.ceil((hole[1] - this.z0) / this.step) + 1;
      hj1 = Math.floor((hole[3] - this.z0) / this.step) - 1;
    }
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        if (i >= hi0 && i < hi1 && j >= hj0 && j < hj1) continue;
        const a = j * (N + 1) + i;
        const b = a + 1;
        const c = a + (N + 1);
        const d = c + 1;
        // Same diagonal as the physics sampler: triangles (00,11,10) and (00,01,11), wound upward.
        idx[n++] = a; idx[n++] = d; idx[n++] = b;
        idx[n++] = a; idx[n++] = c; idx[n++] = d;
      }
    }
    for (let k = 0; k < BORDER; k++) {
      const a = BORDER_IDX[k];
      const b = BORDER_IDX[(k + 1) % BORDER];
      const a2 = VERTS + k;
      const b2 = VERTS + ((k + 1) % BORDER);
      idx[n++] = a; idx[n++] = b; idx[n++] = b2;
      idx[n++] = a; idx[n++] = b2; idx[n++] = a2;
    }
    this.geom.index!.needsUpdate = true;
    this.geom.setDrawRange(0, n);
  }

  bounds(): [number, number, number, number] {
    return [this.x0, this.z0, this.x0 + this.size, this.z0 + this.size];
  }
}

/** Nested terrain grids centred on a focus point, streamed from the server. */
export class TerrainView {
  readonly group = new THREE.Group();
  private levels: Level[];
  private material: THREE.MeshStandardMaterial;
  private terrain: TerrainConfig | null = null;
  private colors: [THREE.Color, THREE.Color] = [new THREE.Color('#777'), new THREE.Color('#555')];

  constructor() {
    this.material = curved(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, metalness: 0.0 }));
    this.levels = LEVEL_STEPS.map((s) => new Level(s, this.material));
    this.levels.forEach((l, i) => {
      l.mesh.renderOrder = -i;
      this.group.add(l.mesh);
    });
  }

  setPlanet(planet: PlanetConfig): void {
    this.terrain = { ...planet.terrain };
    this.colors = [new THREE.Color(planet.ground_color), new THREE.Color(planet.ground_color2)];
    for (const l of this.levels) l.reset();
  }

  /** Stream levels around the focus (world x, z); hide levels too fine for the camera height. */
  update(fx: number, fz: number, cameraHeight: number, origin: THREE.Vector3): void {
    if (!this.terrain) return;
    const terrain = this.terrain;
    let finer: Level | null = null;
    for (const l of this.levels) {
      const useful = l.size > cameraHeight * 0.35 || l === this.levels[this.levels.length - 1];
      l.visible = useful;
      if (useful) l.request(terrain, fx, fz, this.colors, () => undefined);
      l.mesh.visible = useful && l.ready;
      if (l.mesh.visible) {
        l.mesh.position.set(l.x0 - origin.x, -origin.y, l.z0 - origin.z);
        l.setHole(finer && finer.mesh.visible ? finer.bounds() : null);
        finer = l;
      }
    }
  }

  /** Ground height at a world point from the finest loaded level (0 if nothing is loaded). */
  heightAt(x: number, z: number): number {
    for (const l of this.levels) {
      if (!l.ready || !l.heights) continue;
      const gx = (x - l.x0) / l.step;
      const gz = (z - l.z0) / l.step;
      if (gx < 0 || gz < 0 || gx >= N || gz >= N) continue;
      const i = Math.floor(gx);
      const j = Math.floor(gz);
      const u = gx - i;
      const v = gz - j;
      const h = l.heights;
      const h00 = h[j * (N + 1) + i];
      const h10 = h[j * (N + 1) + i + 1];
      const h01 = h[(j + 1) * (N + 1) + i];
      const h11 = h[(j + 1) * (N + 1) + i + 1];
      return u >= v ? h00 + u * (h10 - h00) + v * (h11 - h10) : h00 + v * (h01 - h00) + u * (h11 - h01);
    }
    return 0;
  }

  dispose(): void {
    for (const l of this.levels) l.geom.dispose();
    this.material.dispose();
  }
}
