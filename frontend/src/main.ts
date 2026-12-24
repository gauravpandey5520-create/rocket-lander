import 'uplot/dist/uPlot.min.css';
import './style.css';
import { api } from './api/rest';
import { App } from './app';
import { createNav } from './screens/nav';
import { state } from './state';
import { h } from './ui/dom';

async function boot(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const ui = document.getElementById('ui') as HTMLElement;
  ui.append(h('div', { class: 'loading' }, 'Connecting to the simulation server...'));
  try {
    const catalog = await api.catalog();
    state.init(catalog);
  } catch (err) {
    ui.innerHTML = '';
    ui.append(h('div', { class: 'loading error-box' },
      `Cannot reach the Rocket Lander server (${(err as Error).message}). Start it with run.ps1 or "python -m rocket_lander".`));
    return;
  }
  const app = new App(canvas, ui);
  (window as unknown as { app: App }).app = app;
  createNav(app).menu();
}

void boot();
