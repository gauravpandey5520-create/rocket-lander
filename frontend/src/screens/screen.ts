import type { Renderer } from '../render/renderer';

/** A full-screen mode of the app (menu, editor, builder, flight, replay). */
export interface Screen {
  /** Build DOM inside `ui`; may set up a 3D scene rendered in frame(). */
  mount(ui: HTMLElement): void | Promise<void>;
  /** Called every animation frame while the screen is active. */
  frame(dt: number, renderer: Renderer): void;
  unmount(): void;
}

export type Navigate = (screen: Screen) => void;
