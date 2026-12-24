import * as THREE from 'three';
import { curved } from './curvature';

function padTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const g = c.getContext('2d')!;
  g.fillStyle = '#6d6f73';
  g.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 2500; i++) {
    const v = 90 + Math.random() * 40;
    g.fillStyle = `rgba(${v},${v},${v + 4},0.25)`;
    g.fillRect(Math.random() * 512, Math.random() * 512, 2 + Math.random() * 3, 2 + Math.random() * 3);
  }
  g.strokeStyle = '#f2c230';
  g.lineWidth = 18;
  g.beginPath();
  g.arc(256, 256, 236, 0, Math.PI * 2);
  g.stroke();
  g.lineWidth = 8;
  g.beginPath();
  g.arc(256, 256, 150, 0, Math.PI * 2);
  g.stroke();
  g.fillStyle = '#f4f4f4';
  g.fillRect(170, 150, 40, 212);
  g.fillRect(302, 150, 40, 212);
  g.fillRect(170, 236, 172, 40);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/** The landing pad at the world origin, plus beacon lights around its rim. */
export class Pad {
  readonly group = new THREE.Group();
  private beacons: THREE.Mesh[] = [];
  private t = 0;

  constructor(radius: number) {
    const disc = new THREE.Mesh(
      new THREE.CircleGeometry(radius, 64),
      curved(new THREE.MeshStandardMaterial({ map: padTexture(), roughness: 0.9, metalness: 0.05 })),
    );
    disc.rotation.x = -Math.PI / 2;
    disc.position.y = 0.04;
    disc.receiveShadow = true;
    this.group.add(disc);
    const beaconMat = curved(new THREE.MeshBasicMaterial({ color: 0xff3020 }));
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const b = new THREE.Mesh(new THREE.SphereGeometry(Math.max(0.25, radius * 0.012), 10, 8), beaconMat);
      b.position.set(Math.cos(a) * (radius + 1), 0.3, Math.sin(a) * (radius + 1));
      this.beacons.push(b);
      this.group.add(b);
    }
  }

  update(dt: number, origin: THREE.Vector3): void {
    this.t += dt;
    this.group.position.set(-origin.x, -origin.y, -origin.z);
    const on = Math.sin(this.t * 4) > 0;
    for (const b of this.beacons) b.visible = on;
  }
}
