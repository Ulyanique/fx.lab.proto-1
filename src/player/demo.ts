// Dev-only demo page for the player (player.html). Not part of the player bundle.
import { PRESETS } from '../engine/presets';
import './index';

const grid = document.getElementById('grid')!;
for (const [name, g] of Object.entries(PRESETS)) {
  const fig = document.createElement('figure');
  const el = document.createElement('fx-player');
  el.setAttribute('controls', '');
  // inline JSON child — the same path a hand-written embed uses
  const s = document.createElement('script');
  s.type = 'application/json';
  s.textContent = JSON.stringify(g);
  el.appendChild(s);
  const cap = document.createElement('figcaption');
  cap.textContent = name.toUpperCase();
  fig.append(el, cap);
  grid.appendChild(fig);
}
