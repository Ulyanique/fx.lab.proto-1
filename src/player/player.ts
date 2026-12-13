import { assertGraphLike, normalizeGraph } from '../engine/defs';
import { Stage } from '../engine/stage';
import type { Graph } from '../engine/types';

export interface PlayerOptions {
  /** start playing immediately (default true) */
  autoplay?: boolean;
  /** orbit / zoom with the mouse (default true) */
  interactive?: boolean;
  /** slowly orbit the camera (default false) */
  autoRotate?: boolean;
  /** show the play/pause/restart overlay (default false) */
  controls?: boolean;
  /** stop rendering while scrolled out of view (default true) */
  pauseOffscreen?: boolean;
  /** devicePixelRatio cap (default 2) */
  maxPixelRatio?: number;
}

export type EffectSource = string | Graph | Record<string, unknown>;

/** Parse + sanitize an effect (same rules as the editor's import). */
export function parseEffect(data: unknown): Graph {
  const raw = typeof data === 'string' ? JSON.parse(data) : data;
  assertGraphLike(raw);
  return normalizeGraph(raw);
}

/** Resolve a source: URL (fetched), JSON text, or an already-parsed object. */
async function resolve(src: EffectSource, signal?: AbortSignal): Promise<Graph> {
  if (typeof src !== 'string') return parseEffect(src);
  const t = src.trim();
  if (t.startsWith('{')) return parseEffect(t);
  const res = await fetch(src, { signal });
  if (!res.ok) throw new Error(`Failed to load ${src}: HTTP ${res.status}`);
  return parseEffect(await res.text());
}

const CSS = `
.fxp { position: relative; width: 100%; height: 100%; overflow: hidden; background: #05070b; }
.fxp canvas { display: block; }
.fxp-ui { position: absolute; left: 8px; bottom: 8px; display: flex; gap: 4px; opacity: 0; transition: opacity .15s; }
.fxp:hover .fxp-ui, .fxp-ui:focus-within { opacity: 1; }
.fxp-ui button { font: 600 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .12em; color: #d4d4d4;
  background: rgba(10,10,12,.72); border: 1px solid rgba(255,255,255,.12); border-radius: 3px; padding: 6px 8px; cursor: pointer; }
.fxp-ui button:hover { color: #fff; border-color: rgba(255,255,255,.3); }
.fxp-msg { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 16px; text-align: center;
  font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .08em; color: #8a8a8a; }
`;

/**
 * Lightweight effect player: just the renderer + simulation, no editor.
 *
 *   const p = new FxPlayer(el, { controls: true });
 *   await p.load('campfire.fx.json');
 */
export class FxPlayer {
  readonly root: HTMLDivElement;
  private stage: Stage | null = null;
  private io: IntersectionObserver | null = null;
  private visible = true;
  private playingState: boolean;
  private playBtn: HTMLButtonElement | null = null;
  private msg: HTMLDivElement;
  private loadCtl: AbortController | null = null;
  graph: Graph | null = null;

  constructor(host: HTMLElement | ShadowRoot, opts: PlayerOptions = {}) {
    this.playingState = opts.autoplay ?? true;
    const style = document.createElement('style');
    style.textContent = CSS;
    this.root = document.createElement('div');
    this.root.className = 'fxp';
    this.msg = document.createElement('div');
    this.msg.className = 'fxp-msg';
    this.root.append(style, this.msg);
    host.appendChild(this.root);
    try {
      this.stage = new Stage(this.root, { interactive: opts.interactive ?? true, maxPixelRatio: opts.maxPixelRatio, helpers: false });
      this.stage.playing = this.playingState;
      this.stage.setAutoRotate(!!opts.autoRotate);
      this.stage.setActive(false); // nothing to show until an effect is loaded
    } catch (e) {
      this.showMessage('WebGL is not available');
      console.warn('[fxplayer]', e);
    }
    if (opts.controls) this.buildControls();
    if ((opts.pauseOffscreen ?? true) && typeof IntersectionObserver !== 'undefined') {
      this.io = new IntersectionObserver((es) => {
        this.visible = es[es.length - 1].isIntersecting;
        this.syncActive();
      });
      this.io.observe(this.root);
    }
  }

  private syncActive() {
    this.stage?.setActive(this.visible && !!this.graph);
  }

  private showMessage(text: string) {
    this.msg.textContent = text;
    this.msg.style.display = text ? '' : 'none';
  }

  private buildControls() {
    const ui = document.createElement('div');
    ui.className = 'fxp-ui';
    const btn = (label: string, title: string, fn: () => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', fn);
      ui.appendChild(b);
      return b;
    };
    this.playBtn = btn(this.playingState ? 'PAUSE' : 'PLAY', 'Play / pause', () => (this.playing ? this.pause() : this.play()));
    btn('RESTART', 'Restart the effect', () => this.restart());
    btn('FRAME', 'Reset the camera', () => this.stage?.frameCamera());
    this.root.appendChild(ui);
  }

  /** Load an effect from a URL, JSON text or a graph object. Rejects on network / format errors. */
  async load(src: EffectSource): Promise<Graph> {
    this.loadCtl?.abort();
    const ctl = (this.loadCtl = new AbortController());
    this.showMessage('LOADING…');
    try {
      const g = await resolve(src, ctl.signal);
      if (ctl.signal.aborted) throw new DOMException('Superseded', 'AbortError');
      this.setGraph(g);
      return g;
    } catch (e) {
      if ((e as Error).name !== 'AbortError') this.showMessage(String((e as Error).message || e));
      throw e;
    }
  }

  /** Show an already-sanitized graph. */
  setGraph(g: Graph) {
    this.graph = g;
    this.showMessage(this.stage ? '' : 'WebGL is not available');
    if (!this.stage) return;
    this.stage.setGraph(g);
    this.stage.restart();
    this.syncActive();
  }

  get playing() { return this.playingState; }

  play() {
    this.playingState = true;
    if (this.stage) this.stage.playing = true;
    if (this.playBtn) this.playBtn.textContent = 'PAUSE';
  }

  pause() {
    this.playingState = false;
    if (this.stage) this.stage.playing = false;
    if (this.playBtn) this.playBtn.textContent = 'PLAY';
  }

  restart() {
    this.stage?.restart();
  }

  setAutoRotate(v: boolean) {
    this.stage?.setAutoRotate(v);
  }

  /** PNG data URL of the current frame. */
  snapshot(): string | null {
    return this.stage?.capture() ?? null;
  }

  dispose() {
    this.loadCtl?.abort();
    this.io?.disconnect();
    this.stage?.dispose();
    this.stage = null;
    this.root.remove();
  }
}

const bool = (el: HTMLElement, name: string, def: boolean) => {
  const v = el.getAttribute(name);
  if (v === null) return def;
  return v !== 'false' && v !== '0';
};

/**
 * `<fx-player src="effect.fx.json" controls autorotate></fx-player>`
 *
 * Attributes: `src` (URL or inline JSON), `autoplay` (default on, `autoplay="false"` to start paused),
 * `interactive` (default on), `autorotate`, `controls`. The effect can also be inlined as a child
 * `<script type="application/json">…</script>`. Events: `load`, `error`. JS: `el.player` → FxPlayer.
 */
export class FxPlayerElement extends HTMLElement {
  static observedAttributes = ['src', 'autorotate', 'autoplay'];
  player: FxPlayer | null = null;

  connectedCallback() {
    if (this.player) return;
    if (!this.style.display) this.style.display = 'block';
    if (!this.style.height && !this.getAttribute('height') && this.clientHeight === 0) this.style.height = '360px';
    const shadow = this.shadowRoot ?? this.attachShadow({ mode: 'open' });
    this.player = new FxPlayer(shadow, {
      autoplay: bool(this, 'autoplay', true),
      interactive: bool(this, 'interactive', true),
      autoRotate: bool(this, 'autorotate', false),
      controls: bool(this, 'controls', false),
    });
    this.reload();
  }

  disconnectedCallback() {
    // allow moving the element in the DOM: dispose only if it is really gone
    queueMicrotask(() => {
      if (!this.isConnected && this.player) { this.player.dispose(); this.player = null; }
    });
  }

  attributeChangedCallback(name: string, old: string | null, val: string | null) {
    if (!this.player || old === val) return;
    if (name === 'src') this.reload();
    else if (name === 'autorotate') this.player.setAutoRotate(bool(this, 'autorotate', false));
    else if (name === 'autoplay') (bool(this, 'autoplay', true) ? this.player.play() : this.player.pause());
  }

  private reload() {
    const p = this.player!;
    const inline = this.querySelector('script[type="application/json"]')?.textContent;
    const src = this.getAttribute('src') || inline;
    if (!src) {
      // upgraded while the parser hasn't reached the inline <script> child yet
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => this.player && this.reload(), { once: true });
      return;
    }
    p.load(src).then(
      (graph) => this.dispatchEvent(new CustomEvent('load', { detail: { graph } })),
      (error) => { if (error?.name !== 'AbortError') this.dispatchEvent(new CustomEvent('error', { detail: { error } })); },
    );
  }
}

/** Register `<fx-player>` (idempotent). */
export function defineFxPlayer(tag = 'fx-player') {
  if (typeof customElements !== 'undefined' && !customElements.get(tag)) customElements.define(tag, class extends FxPlayerElement {});
}
