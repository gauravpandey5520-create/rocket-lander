import * as THREE from 'three';

/** One WebGL renderer shared by every screen (logarithmic depth for km-scale scenes). */
export class Renderer {
  readonly gl: THREE.WebGLRenderer;

  constructor(canvas: HTMLCanvasElement) {
    this.gl = new THREE.WebGLRenderer({ canvas, antialias: true, logarithmicDepthBuffer: true, powerPreference: 'high-performance' });
    this.gl.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.gl.shadowMap.enabled = true;
    this.gl.shadowMap.type = THREE.PCFSoftShadowMap;
    this.gl.toneMapping = THREE.ACESFilmicToneMapping;
    this.gl.toneMappingExposure = 1.0;
    this.gl.outputColorSpace = THREE.SRGBColorSpace;
    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  get aspect(): number {
    return window.innerWidth / Math.max(window.innerHeight, 1);
  }

  resize(): void {
    this.gl.setSize(window.innerWidth, window.innerHeight, false);
  }

  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera): void {
    if (Math.abs(camera.aspect - this.aspect) > 1e-6) {
      camera.aspect = this.aspect;
      camera.updateProjectionMatrix();
    }
    this.gl.render(scene, camera);
  }
}
