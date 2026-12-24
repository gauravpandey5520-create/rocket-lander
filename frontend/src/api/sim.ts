import type { ControlInput, EndMessage, InitMessage, PlanetConfig, Scenario, ShipDesign, StateMessage } from './types';

type Handlers = {
  init?: (m: InitMessage) => void;
  state?: (m: StateMessage) => void;
  end?: (m: EndMessage) => void;
  error?: (message: string) => void;
  close?: () => void;
};

/** WebSocket connection to a live simulation session on the server. */
export class SimConnection {
  private ws: WebSocket | null = null;
  private queue: string[] = [];
  private handlers: Handlers;
  private lastControls = '';

  constructor(handlers: Handlers) {
    this.handlers = handlers;
  }

  connect(): Promise<void> {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws/sim`);
    this.ws = ws;
    return new Promise((resolve, reject) => {
      ws.onopen = () => {
        for (const m of this.queue) ws.send(m);
        this.queue = [];
        resolve();
      };
      ws.onerror = () => reject(new Error('Could not connect to the simulation server'));
      ws.onclose = () => this.handlers.close?.();
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data as string);
        switch (msg.type) {
          case 'init': this.handlers.init?.(msg as InitMessage); break;
          case 'state': this.handlers.state?.(msg as StateMessage); break;
          case 'end': this.handlers.end?.(msg as EndMessage); break;
          case 'error': this.handlers.error?.(msg.message as string); break;
        }
      };
    });
  }

  private send(obj: unknown): void {
    const text = JSON.stringify(obj);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(text);
    else this.queue.push(text);
  }

  start(planet: PlanetConfig, ship: ShipDesign, scenario: Scenario, autopilot: boolean): void {
    this.lastControls = '';
    this.send({ type: 'start', planet, ship, scenario, autopilot });
  }

  controls(c: ControlInput): void {
    const text = JSON.stringify(c);
    if (text === this.lastControls) return;
    this.lastControls = text;
    this.send({ type: 'controls', controls: c });
  }

  command(action: string, value?: unknown): void {
    this.send({ type: 'command', action, value });
  }

  time(opts: { paused?: boolean; warp?: number }): void {
    this.send({ type: 'time', ...opts });
  }

  restart(): void {
    this.lastControls = '';
    this.send({ type: 'restart' });
  }

  close(): void {
    this.handlers = {};
    this.ws?.close();
    this.ws = null;
  }
}
