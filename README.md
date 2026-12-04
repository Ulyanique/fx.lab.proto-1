# FXLAB — Procedural Effects Lab

A browser node-graph editor for real-time particle effects such as fire, smoke, sparks, explosions and dust, built with **React 19 + three.js + zustand + Vite**.

Connect **Emitter → Modifiers → Render → Output** nodes, wire animated **Value** nodes (time, sine, noise, envelope, math, remap) into any numeric parameter, and see the result update live in a viewport with HDR bloom.

## Quick start

```bash
npm install
npm run dev        # dev server at http://localhost:5173
npm run build      # typecheck + single-file production build -> dist/index.html
npm run preview    # serve the production build
npm test           # unit tests (vitest)
npm run typecheck  # tsc --noEmit
```

The production build uses `vite-plugin-singlefile`, so `dist/index.html` is one self-contained file you can open directly or host anywhere.

## Using the editor

| Action | How |
| --- | --- |
| Add node | Right-click the graph, or `Shift+A` |
| Connect | Drag from one socket to another (colors show the type: particles / layer / float) |
| Reconnect / cut | Drag a wire off an input socket, or double-click the wire |
| Edit number | Drag horizontally (`Shift` for fine control), or click to type a value |
| Ramp | Double-click the bar to add a stop, drag stops, `×` to remove one |
| Select / move | Click a node header; `Shift`-click to add to the selection |
| Box select | `Shift`+drag on empty space (adds to the selection) or `Ctrl/⌘`+drag (replaces it) |
| Select all | `Ctrl/⌘+A` |
| Copy / cut / paste | `Ctrl/⌘+C` · `Ctrl/⌘+X` · `Ctrl/⌘+V` (pastes under the cursor; works across effects and tabs) |
| Pan / zoom | Drag empty space (or middle mouse) · mouse wheel |
| Delete / duplicate | `Delete`/`Backspace` · `Ctrl/⌘+D` |
| Undo / redo | `Ctrl/⌘+Z` · `Ctrl/⌘+Shift+Z` or `Ctrl/⌘+Y` |
| Fit view | `F` or `Home` |
| Play / pause | `Space` |
| Save to library | `SAVE` or `Ctrl/⌘+S` (stored in `localStorage`) |

Effects can be exported and imported as `*.fx.json` files, or edited as raw JSON with the **JSON** button. Imported data is checked and repaired: unknown nodes, invalid links and out-of-range values are dropped or clamped, and the graph always has exactly one Output node.

## Architecture

```
src/
  engine/
    types.ts      graph / node / param types
    defs.ts       node catalogue, default params, normalizeGraph (import sanitizer)
    evaluator.ts  per-frame evaluation of Value nodes and param sockets
    sim.ts        CPU particle solver (emission, forces, integration, collisions)
    stage.ts      three.js scene, instanced particle layers, post-processing
    shaders.ts    particle + film-grain GLSL
    noise.ts      Perlin / curl noise and the shared noise texture
    presets.ts    built-in example effects
  ui/             node editor, viewport, param controls, layout
  store.ts        zustand store: graph, selection, undo/redo, library, persistence
```

## CI

A GitHub Actions workflow that runs typecheck, tests and the production build is in [`ci/github-actions.yml`](ci/github-actions.yml). To enable it, move it to `.github/workflows/ci.yml`:

```bash
mkdir -p .github/workflows && git mv ci/github-actions.yml .github/workflows/ci.yml
```

## License

MIT
