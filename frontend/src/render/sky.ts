import * as THREE from 'three';
import type { PlanetConfig } from '../api/types';

const vertex = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const fragment = /* glsl */ `
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uBrightness;
uniform float uDip;
uniform float uHaze;
varying vec3 vDir;
void main() {
  vec3 d = normalize(vDir);
  float elev = asin(clamp(d.y, -1.0, 1.0)) + uDip;
  float t = clamp(elev / mix(0.55, 1.2, uHaze), 0.0, 1.0);
  vec3 col = mix(uHorizon, uZenith, pow(t, 0.55));
  if (elev < 0.0) col = mix(uHorizon, uHorizon * 0.55, clamp(-elev / 0.25, 0.0, 1.0));
  float sd = max(dot(d, uSunDir), 0.0);
  col += uSunColor * pow(sd, 6.0) * 0.35;
  col *= uBrightness;
  // Thin limb glow visible from high altitude.
  float limb = exp(-pow(elev / 0.02, 2.0)) * (1.0 - uBrightness) * step(0.001, uDip);
  col += uHorizon * limb * 0.9;
  col += uSunColor * (smoothstep(0.9996, 0.9999, sd) * 6.0 + pow(sd, 900.0) * 2.0);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/** Sky dome, stars and lighting that depend on the planet and the camera altitude. */
export class Sky {
  readonly group = new THREE.Group();
  readonly sun: THREE.DirectionalLight;
  readonly hemi: THREE.HemisphereLight;
  readonly sunDir = new THREE.Vector3(-0.45, 0.62, -0.64).normalize();
  private dome: THREE.Mesh;
  private stars: THREE.Points;
  private material: THREE.ShaderMaterial;
  private planet: PlanetConfig | null = null;
  private zenith = new THREE.Color();
  private horizon = new THREE.Color();
  private haze = 0;
  fog: THREE.Fog | null = null;

  constructor() {
    this.material = new THREE.ShaderMaterial({
      vertexShader: vertex,
      fragmentShader: fragment,
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      uniforms: {
        uZenith: { value: new THREE.Color() },
        uHorizon: { value: new THREE.Color() },
        uSunDir: { value: this.sunDir },
        uSunColor: { value: new THREE.Color(1, 0.95, 0.85) },
        uBrightness: { value: 1 },
        uDip: { value: 0 },
        uHaze: { value: 0 },
      },
    });
    this.dome = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), this.material);
    this.dome.renderOrder = -1000;
    this.dome.frustumCulled = false;
    this.group.add(this.dome);

    const n = 4000;
    const pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const u = Math.random() * 2 - 1;
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(1 - u * u);
      pos.set([r * Math.cos(a), u, r * Math.sin(a)], i * 3);
      const b = 0.4 + Math.pow(Math.random(), 3) * 0.9;
      const tint = Math.random();
      col.set([b * (0.85 + 0.15 * tint), b * 0.9, b * (1.05 - 0.15 * tint)], i * 3);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.stars = new THREE.Points(g, new THREE.PointsMaterial({
      size: 1.6, sizeAttenuation: false, vertexColors: true, transparent: true, depthWrite: false, depthTest: false,
    }));
    this.stars.renderOrder = -999;
    this.stars.frustumCulled = false;
    this.group.add(this.stars);

    this.sun = new THREE.DirectionalLight(0xffffff, 3.0);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.02;
    this.hemi = new THREE.HemisphereLight(0x88aaff, 0x443322, 0.6);
    this.group.add(this.sun, this.sun.target, this.hemi);
  }

  setPlanet(planet: PlanetConfig): void {
    this.planet = planet;
    this.zenith.set(planet.sky_color);
    this.horizon.set(planet.horizon_color);
    const atm = planet.surface_pressure / 101_325;
    this.haze = Math.min(1, Math.pow(atm, 0.5) / 3);
    const sunTint = new THREE.Color(1, 0.97, 0.92).lerp(this.horizon, Math.min(0.75, this.haze * 0.8));
    (this.material.uniforms.uSunColor.value as THREE.Color).copy(sunTint);
    this.sun.color.copy(sunTint);
    this.material.uniforms.uHaze.value = this.haze;
  }

  /** Visibility (fog distance) in metres at the given relative air density. */
  visibility(densityRatio: number): number {
    if (!this.planet || this.planet.surface_pressure <= 0) return Infinity;
    const atm = this.planet.surface_pressure / 101_325;
    const v0 = 140_000 / (1 + Math.pow(atm, 0.6) * 1.3);
    return v0 / Math.max(densityRatio, 0.002);
  }

  update(camera: THREE.PerspectiveCamera, cameraAlt: number, densityRatio: number, focus: THREE.Vector3, shadowRadius: number): void {
    const planet = this.planet;
    if (!planet) return;
    const hasAir = planet.surface_pressure > 0;
    const brightness = hasAir ? Math.min(1, Math.pow(Math.max(densityRatio, 0), 0.22)) : 0;
    const R = planet.radius;
    const h = Math.max(cameraAlt, 0);
    const dip = Math.acos(Math.min(1, R / (R + h)));
    const u = this.material.uniforms;
    (u.uZenith.value as THREE.Color).copy(this.zenith);
    (u.uHorizon.value as THREE.Color).copy(this.horizon);
    u.uBrightness.value = brightness;
    u.uDip.value = dip;
    this.dome.position.copy(camera.position);
    this.dome.scale.setScalar(camera.far * 0.8);
    this.stars.position.copy(camera.position);
    this.stars.scale.setScalar(camera.far * 0.7);
    (this.stars.material as THREE.PointsMaterial).opacity = Math.max(0, 1 - brightness * 1.6);

    // Sun and sky lighting, dimmed by thick hazy atmospheres near the surface.
    const surfaceDim = hasAir ? 1 - 0.55 * this.haze * Math.min(densityRatio, 1) : 1;
    this.sun.intensity = 3.2 * surfaceDim;
    this.hemi.color.copy(this.zenith).lerp(new THREE.Color(0x223355), 1 - brightness);
    this.hemi.groundColor.set(planet.ground_color).multiplyScalar(0.5);
    this.hemi.intensity = hasAir ? 0.35 + 0.5 * brightness : 0.12;

    // Shadow camera follows the focus (the ship).
    const r = Math.max(shadowRadius, 20);
    this.sun.position.copy(focus).addScaledVector(this.sunDir, r * 4);
    this.sun.target.position.copy(focus);
    const sc = this.sun.shadow.camera;
    sc.left = -r; sc.right = r; sc.top = r; sc.bottom = -r; sc.near = r * 0.5; sc.far = r * 8;
    sc.updateProjectionMatrix();

    if (hasAir) {
      const vis = this.visibility(densityRatio);
      const fogColor = this.horizon.clone().multiplyScalar(Math.max(brightness, 0.05));
      if (!this.fog) this.fog = new THREE.Fog(fogColor, vis * 0.05, vis);
      this.fog.color.copy(fogColor);
      this.fog.near = Math.min(vis * 0.04, 20_000);
      this.fog.far = Math.min(vis, 5_000_000);
    } else {
      this.fog = null;
    }
  }
}
