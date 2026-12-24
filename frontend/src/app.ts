import { Renderer } from './render/renderer';
import type { Screen } from './screens/screen';
import { clear, h } from './ui/dom';

/** Owns the renderer and switches between screens. */
export class App {
  readonly renderer: Renderer;
  readonly ui: HTMLElement;
  private screen: Screen | null = null;
  private last = performance.now();
  private switching = false;

  constructor(canvas: HTMLCanvasElement, ui: HTMLElement) {
    this.renderer = new Renderer(canvas);
    this.ui = ui;
    requestAnimationFrame((t) => this.loop(t));
  }

  async go(screen: Screen): Promise<void> {
    if (this.switching) return;
    this.switching = true;
    try {
      this.screen?.unmount();
      this.screen = null;
      clear(this.ui);
      this.renderer.gl.clear();
      await screen.mount(this.ui);
      this.screen = screen;
    } catch (err) {
      console.error(err);
      this.ui.append(h('div', { class: 'loading error-box' }, `Error: ${(err as Error).message}`));
    } finally {
      this.switching = false;
    }
  }

  private loop(t: number): void {
    const dt = Math.min((t - this.last) / 1000, 0.1);
    this.last = t;
    if (this.screen) {
      try {
        this.screen.frame(dt, this.renderer);
      } catch (err) {
        console.error(err);
      }
    }
    requestAnimationFrame((tt) => this.loop(tt));
  }
}
