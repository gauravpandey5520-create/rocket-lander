/** Keyboard state with edge-triggered key presses. Ignores keys typed into form fields. */
export class Keyboard {
  readonly down = new Set<string>();
  onPress: ((code: string, e: KeyboardEvent) => void) | null = null;
  private keydown = (e: KeyboardEvent) => this.handle(e, true);
  private keyup = (e: KeyboardEvent) => this.handle(e, false);
  private blur = () => this.down.clear();

  attach(): void {
    window.addEventListener('keydown', this.keydown);
    window.addEventListener('keyup', this.keyup);
    window.addEventListener('blur', this.blur);
  }

  detach(): void {
    window.removeEventListener('keydown', this.keydown);
    window.removeEventListener('keyup', this.keyup);
    window.removeEventListener('blur', this.blur);
    this.down.clear();
  }

  private handle(e: KeyboardEvent, isDown: boolean): void {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
    const code = e.code;
    // Ctrl is a throttle key, so Ctrl+letter must not trigger browser shortcuts (save, bookmark, print...).
    if (['Space', 'Tab', 'F1', 'Slash', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backspace'].includes(code)
      || (e.ctrlKey && /^Key[A-Z]$/.test(code))) e.preventDefault();
    if (isDown) {
      if (!this.down.has(code) && !e.repeat) this.onPress?.(code, e);
      this.down.add(code);
    } else {
      this.down.delete(code);
    }
  }

  axis(neg: string, pos: string): number {
    return (this.down.has(pos) ? 1 : 0) - (this.down.has(neg) ? 1 : 0);
  }

  any(...codes: string[]): boolean {
    return codes.some((c) => this.down.has(c));
  }
}
