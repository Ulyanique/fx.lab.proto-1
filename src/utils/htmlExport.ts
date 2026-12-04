import type { Graph } from '../engine/types';

/** Make text safe inside an HTML <script> element (no early `</script>`, no `<!--` escape state). */
export function scriptSafe(text: string): string {
  return text.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export interface HtmlOptions { controls?: boolean; autoRotate?: boolean }

/** A standalone page: the player runtime + the effect inlined. Opens from disk, no server needed. */
export function buildPlayerHtml(graph: Graph, playerJs: string, o: HtmlOptions = {}): string {
  const title = (graph.name || 'Effect') + ' — FXLAB';
  // JSON: "<\/" is a valid escape, so the effect still parses as-is
  const json = JSON.stringify(graph).replace(/<\//g, '<\\/').replace(/<!--/g, '<\\u0021--');
  const attrs = [o.controls !== false ? 'controls' : '', o.autoRotate ? 'autorotate' : ''].filter(Boolean).join(' ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="FXLAB">
<title>${esc(title)}</title>
<style>html,body{margin:0;height:100%;background:#05070b;overflow:hidden}fx-player{display:block;width:100vw;height:100vh}</style>
</head>
<body>
<fx-player ${attrs}><script type="application/json">${json}</script></fx-player>
<script>${scriptSafe(playerJs)}</script>
</body>
</html>
`;
}

async function inflate(b64: string): Promise<string> {
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

let player: Promise<string> | null = null;
/** The player runtime (inflated once per session). */
export function playerRuntime(): Promise<string> {
  player ??= import('virtual:fxplayer-bundle').then((m) => inflate(m.default));
  player.catch(() => { player = null; });
  return player;
}

export async function exportPlayerHtml(graph: Graph, o?: HtmlOptions): Promise<Blob> {
  const js = await playerRuntime();
  return new Blob([buildPlayerHtml(graph, js, o)], { type: 'text/html' });
}
