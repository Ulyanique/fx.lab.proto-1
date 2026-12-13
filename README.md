# FXLAB — Procedural Effects Lab

A browser node-graph editor for real-time particle effects such as fire, smoke, sparks, explosions and dust, built with **React 19 + three.js + zustand + Vite**.

Connect **Emitter → Modifiers → Render → Output** nodes, wire animated **Value** nodes (time, sine, noise, envelope, math, remap) into any numeric parameter, and see the result update live in a viewport with HDR bloom.

<p align="center">
  <img src="docs/molten-knot.gif" width="480" alt="Molten Knot preset: sparks pouring over a turning torus-knot mesh collider" />
  <img src="docs/ember-jar.gif" width="480" alt="Ember Jar preset: embers filling a glass sphere, kept apart by the Separation modifier" />
</p>
<p align="center"><sub><i>Molten Knot</i> (mesh collider) and <i>Ember Jar</i> (Separation): built-in presets, 480×270 at 15 fps. Frames come from the built-in offline renderer (PNG sequence, film grain off) and are encoded with <a href="https://github.com/mattdesl/gifenc">gifenc</a>. The <code>RENDER</code> dialog now exports GIFs like these directly (Animated GIF).</sub></p>

## Quick start

```bash
npm install
npm run dev        # dev server at http://localhost:5173
npm run build      # typecheck + single-file production build -> dist/index.html
npm run build:player  # embeddable player only -> dist-player/fxplayer.iife.js (+ ES module)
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
| Frame / comment | `Ctrl/⌘+G` wraps the selected nodes in a frame (or adds an empty one under the cursor). It's also in the add menu under *Layout*. Drag the header to move the frame and the nodes inside it. Drag the corner to resize. Double-click the title to rename it, or the body to write a comment. Pick a color while it's selected. `Delete` removes the frame and keeps its nodes |
| Minimap | Bottom-right corner: click or drag to navigate · `M` toggles it |
| Delete / duplicate | `Delete`/`Backspace` · `Ctrl/⌘+D` |
| Undo / redo | `Ctrl/⌘+Z` · `Ctrl/⌘+Shift+Z` or `Ctrl/⌘+Y` |
| Fit view | `F` or `Home` |
| Play / pause | `Space` |
| Keyframe a param | Hover it and click **◆** (see *Timeline & keyframes* below) |
| Presets | `PRESETS` opens the built-in examples and your saved effects as cards with thumbnails. Thumbnails are rendered in the background the first time and cached; an edited effect gets a new one |
| Save to library | `SAVE` or `Ctrl/⌘+S` (stored in `localStorage`) |
| Record video | `● REC` in the viewport. If Output › Loop is set, the effect restarts and exactly one loop is recorded, then saved automatically. Otherwise it records until you press `■` (2 min max). Saves WebM (VP9/VP8), or MP4 in Safari |
| Offline render | `RENDER` in the viewport: WebM (VP9/VP8/AV1), MP4 (H.264/HEVC/AV1) a PNG sequence in a `.zip`, or an **Animated GIF**. Video and PNG go from viewport size up to 4K or vertical 1080×1920 at 24–60 fps. GIFs are 320–800 px wide in the viewport's aspect, at 10–30 fps, loop forever, use one 256-colour palette per frame, and have an optional ordered dither (on by default) so soft glows don't band. Film grain is off for GIFs unless you tick it, because it makes them several times larger. Uses a fixed time step per frame, so the output is frame-exact and smooth however fast your machine is |
| Collider | *Modifier › Collider*: a sphere, box or **mesh** that particles bounce off (`Keep: Outside`) or stay inside (`Keep: Inside`, a container), with Bounce, Friction and Kill On Hit. Boxes and meshes can be rotated (Rot X/Y/Z, Euler XYZ). `Particle Radius ×` treats each particle as a sphere of that multiple of its size (0 = points), so big particles rest on the surface instead of sinking halfway in. Fast particles are swept along their path, so they don't tunnel through thin walls. See [Mesh colliders](#mesh-colliders). Position, size and rotation can be wired or keyframed. It's drawn in the scene (`Display`: Solid / Wire / Hidden) and works the same on CPU and GPU. See the *Spark Shower* and *Molten Knot* presets |
| Separation | *Modifier › Separation*: soft particle–particle collisions, so particles push each other apart instead of collapsing into a point. Poured into a container they fill it like a liquid; dense clouds stay evenly spread. Works the same on CPU and GPU. See [Separation](#separation) and the *Ember Jar* preset |
| Snapshot | `PNG` in the viewport |
| Standalone HTML | `HTML` in the top bar: one `.html` file with the player and this effect inside (~670 KB). It opens straight from disk with no server, so you can send it to anyone |
| GPU particles | Emitter › Simulation = `GPU`: the layer is simulated on the graphics card, up to ~1M particles (`GPU Count`). `Density ×` multiplies Rate and Burst, so an effect tuned on the CPU can be scaled up as is. The node shows `· GPU`. Where float render targets aren't available it shows `· GPU→CPU` and runs on the CPU instead |

### Timeline & keyframes

Any number param that has a socket (Rate, Speed, Strength, Size, Intensity…) can be animated over time:

- Hover the param and click its **◆**, or press `K` in the timeline, to set a key at the playhead. A hollow ◆ means "animated, no key here", a filled ◆ means "key at this time". Click a filled ◆ to remove that key.
- Once a param is animated, editing it on the node auto-keys it at the current time. The value shows in orange and follows the curve while playing.
- The **TIMELINE** panel under the viewport lists every animated param, selected nodes first. Drag the ruler to scrub; the simulation is re-run from 0 up to that time, so what you see is exactly what playback, the offline render and the player will produce.
- In the curve: double-click to add a key; click, `Shift`-click or drag a box to select keys (`Ctrl/⌘+A` all, `Esc` none). Dragging moves all selected keys together (`Shift` = value only, `Alt` = no 10 ms snapping); they never cross unselected keys. `Delete` removes the selection, `←`/`→` jump between keys, `Home` goes to the start.
- A single selected key can be typed in exactly (T / V). The interpolation from the selected key(s) to the next one is *smooth* (monotone, no overshoot), *linear*, *ease-in*, *ease-out*, *ease-in-out* (cubic) or *step*.
- Selected keys show **tangent handles** wherever the adjacent segment is *smooth*. Dragging one sets the key's slope (in and out stay aligned). Hold `Alt` while dragging to break them, so the in and out slopes differ. Double-click a handle or press **auto ⟲** to return to the automatic tangent. Manual tangents can overshoot between keys, so the animated value is always clamped to the param's min/max. The panel shows the slope as a number (`∠`, or `∠in` / `∠out` once broken; grey italics = automatic). Type a value to set it exactly.
- `Ctrl/⌘+C` / `X` / `V` copy, cut and paste keys (the whole curve if none are selected). Paste puts the first key at the playhead on the focused curve, so you can copy timing from one param to another, even in another tab. Values are clamped to the target param's range.
- The timeline length is Output › Loop when it's set, otherwise it grows with the last key. Before the first key and after the last one the value holds.
- A wire into the param's socket wins over its curve. Keys are saved with the effect (`anim` in `*.fx.json`) and work in the standalone HTML and the player.

Effects can be exported and imported as `*.fx.json` files, or edited as raw JSON with the **JSON** button. Imported data is checked and repaired: unknown nodes, invalid links and out-of-range values are dropped or clamped, and the graph always has exactly one Output node.

### Mesh colliders

Set a Collider's `Shape` to **Mesh** and pick a built-in shape (Torus Knot, Torus, Rock). You can also press **⤒** to import an `.obj`, `.stl` (binary or ASCII), `.glb` or self-contained `.gltf` file. The parsers are small and built in (`ui/meshImport.ts`): they read positions, indices and node transforms only, so the editor doesn't carry the three.js loaders. Draco/meshopt-compressed glTF and glTF with external `.bin` files are rejected with a message.

- **Import.** All meshes in the file are merged with their transforms. The result is centered and scaled so its largest dimension is 1, which makes `Size` the mesh's size in world units. Vertices are welded, and meshes over 20k triangles are simplified by vertex clustering.
- **Storage.** The mesh is stored inside the effect (`graph.meshes`: quantized 16-bit vertices + indices, base64). It travels with JSON export, HTML export, the library and node copy/paste. Importing the same file twice reuses one entry, and meshes no Collider uses are dropped on load.
- **Collision.** The mesh is baked into a signed distance field (`SDF Res` 32/48/64 per axis; the 7,200-triangle knot at 64³ takes ~85 ms), cached per thread and shared by every Collider using it.
  - The bake computes exact distances near the surface and propagates them to the rest of the grid. Inside vs outside is decided by ray parity along x, y and z with a 2-of-3 vote, so a small hole doesn't flip the sign.
  - In the editor, the bake runs in a background worker (`sdf.worker.ts`), so importing a mesh or changing `SDF Res` doesn't freeze the UI. Until the bake lands, GPU layers treat that Collider as absent; then every GPU layer that uses a mesh Collider re-simulates from 0 to the current time, so the result matches an inline bake. CPU layers bake in the simulation worker, so they never block the UI. Offline renders, PNG stills and preset thumbnails bake synchronously so every frame is exact. If workers are unavailable, the bake falls back to the main thread.
  - A particle that penetrates is moved back onto the surface along the SDF gradient. Its normal velocity is reflected with Bounce, and its tangential velocity is damped by Friction, as with the sphere.
  - `Keep: Inside` turns a closed mesh into a container.
- **CPU and GPU.** The CPU solver samples the field with the same trilinear math as the GPU shader, which reads it from a float 3D texture (one z-slab per mesh) with `texelFetch`. Both paths give the same result.
- **Fast particles (all shapes, Keep: Outside).** If a particle moved further this step than the shape's thinnest half-size (one SDF cell for meshes), its path from the previous position is sphere-traced through the SDF. The entry point is refined by bisection, and the particle is rewound there so it bounces off the side it came from.
  - A particle that starts the step in contact (resting or sliding) instead has the inward part of its motion removed. This keeps a thin slab (e.g. 0.03 thick) from leaking sparks.
  - The trace is capped at 24 steps plus 6 bisection steps, on both CPU and GPU.
- **Particle size.** The radius follows the drawn size: spawn size × the Size Over Life curve (the last Size Over Life in the chain wins, as in the renderer), so particles that shrink settle deeper. *Ground* has the same `Particle Radius ×` parameter.
- **Limitations.** Mesh features thinner than about one SDF cell (`Size × 1.2 / Res`) are not resolved. Open (non-watertight) meshes work best with Keep: Outside.

### Separation

Particles of one emitter interact through a uniform grid inside a box domain (`Center`, `Domain Size`, `Grid Res` 16…64 cells per axis). Outside the domain the node does nothing. The domain is drawn as a blue wire box in the editor (`Show Domain`); the box never appears in offline renders, PNGs, recordings, thumbnails or the player.

- **Each step**, every live particle adds its velocity and a weight to the 8 cells around it, with trilinear weights. The grid then holds density (particles per cell) and momentum.
- **Push.** Each particle samples the grid one cell away on each axis and is pushed down the gradient of the excess density `max(ρ / Target Density − 1, 0)`, scaled by `Strength` (an acceleration, units/s²). Below `Target Density` particles don't push at all. Splatting and sampling use the same kernel, so a lone particle's own contribution is symmetric and never moves it.
- **Viscosity** pulls each particle's velocity toward the local mean (momentum / density). It calms the jitter of a dense pile and makes the crowd move like a fluid. 2–5 works well with a Strength of 20–40.
- **Order.** The grid is built from the positions at the start of the step, and the push acts at the node's place in the chain, like a force. Only the first Separation node of an emitter acts.
- **GPU.** The grid is a float texture (z-slices side by side). The splat draws one instanced point per particle and cell corner with additive blending: 32-bit where `EXT_float_blend` is available, otherwise 16-bit. Particles of a `Density ×` layer weigh 1/×, so a GPU layer scaled up 8× keeps the same density as its CPU version. In headless checks, positions read back from the GPU match the CPU solver to within a few thousandths (mean, spread and height quantiles of ~1,900 particles in the Ember Jar).
- **Limitations.** Particles only interact within the same emitter. The grid has no notion of particle size: the spacing comes from `Target Density` and the cell size (`Domain Size / Grid Res`), so finer grids give tighter packing but cost more. A thin layer resting on the ground has no vertical density gradient, so particles spread sideways rather than heaping up on an open floor; in a container they stack.

### Materials & lighting

<p align="center"><img src="docs/materials.jpg" width="860" alt="Dust Impact without and with volume shadows; Explosion with a colour ramp and with Blackbody 2200 K"></p>
<p align="center"><sub>Left: the new controls off (<code>Shadow Density</code> 0, colour ramp). Right: the preset defaults. Rendered at 640×360 with the built-in still renderer.</sub></p>
<p align="center"><img src="docs/oil-fire.gif" width="480" alt="Oil Fire / Plume: blackbody flames, heat haze, a self-shadowed plume lit from below by the fire, and its shadow on the ground"></p>
<p align="center"><sub><i>Oil Fire / Plume</i>, 3.5 s from t = 3 s: blackbody flames at 1600 K with heat haze, and a plume shadowed by the sun and by the fire's light. Offline-rendered and encoded with the same GIF writer as <code>RENDER → Animated GIF</code> (480×270, 12 fps, dither on).</sub></p>

- **Volume shadows** (`Smoke`, `Debris`). Every frame the shadow-casting layers are splatted from the sun into an *opacity shadow map*: 256² texels × 8 depth slices in two half-float textures (`volshadow.ts`). Each particle adds the optical depth τ = −ln(1 − α) of its own visible opacity, spread over its size in depth, so the shadow matches what you see. Smoke and debris read it on the visible surface of each puff, which gives self-shadowing: a lit side, a dark core, and a dark underside. The ground and solid Colliders read it too, so clouds cast soft shadows. The map is fitted around the casters and the ground their shadow falls on, snapped to 0.5 m so it doesn't swim. GPU layers, whose positions stay on the GPU, use a generous box above their emitter.
  - `Shadow Density` scales how much a layer blocks the sun (0 = casts nothing; 1 = physically consistent with its opacity).
  - `Forward Scatter` is the Henyey–Greenstein anisotropy *g*. Smoke seen against the sun glows at its thin edges; seen from the sun's side it looks flatter.
  - A softened second term (T^0.25) stands in for multiple scattering, so dense cores stay deep but never turn pitch black. Light nodes and Emit Light layers are shadowed too: the two brightest point lights each get a perspective map from the light towards the casters (straight up when the light sits inside them, up to 150° wide). A fire inside its own smoke lights the underside of the plume while the dense middle stays in shade, and the ground and colliders receive both kinds of shadow.
- **Blackbody** (`Ramp By → Blackbody`, any material). Replaces the colour ramp with incandescence: heat 0…1 maps to 700 K…`Peak Kelvin`. The colour comes from Planck's law integrated against the CIE 1931 colour-matching functions (analytic fit by Wyman et al.) and converted to linear sRGB (`blackbody.ts`); the result lands on the Planckian locus within 0.01 in xy at 2000 K and 6500 K. Brightness follows the real luminance ratio, compressed with an exponent of 0.4. Cool soot turns deep red and fades, and the hot core goes yellow-white. Fire presets use it: Campfire 1800 K, Oil Fire 1600 K, Explosion 2200 K.
- **Heat Haze** (`Fire`, `Glow`). Hot particles write a refraction strength (grown ×1.8 and lifted, like the column of hot air above a flame) into a half-res buffer. A post pass bends the frame along one rising, zero-mean noise field, scaled by the saturated strength (at most ~0.6 % of the frame). Overlapping particles never pile up into a smear, and the pass is skipped when no layer uses haze.
- **Emit Light** (`Fire`, `Spark`, `Glow`, `Flash`). The layer becomes a point light at the brightness-weighted centre of its particles. Each particle radiates what it shows: its area × the ramp colour at its heat (Blackbody: Planck luminance) × `Core Boost` × fade. So the light dims, reddens, drifts and flickers with the visible fire, lighting smoke from inside and the ground under it, with no hand-animated Light node. GPU layers estimate it from their emitter and live count. There are 5 point-light slots: Light nodes take the first 3, emitting layers fill the rest, brightest first. Default 0; the presets keep their hand-placed Lights.
- **Soft particles** (`Soft Fade`, formerly Ground Fade). Particles fade over that many metres as they approach the ground plane (analytically, exact at any viewing angle) and any solid Collider (through a half-res depth pass of the colliders alone, rendered only when one is visible). Smoke cut by a box or a mesh shows no hard line.
- **Tone Map** (Output): `ACES` (default), `AgX` or `Neutral` (three.js). AgX keeps highlights more neutral but desaturates deep reds, so blackbody fire stays more fiery under ACES.

## Player (embedding effects)

The player plays `.fx.json` effects on any page without the editor: no React and no UI, just the renderer, the simulation (worker and GPU) and a `<fx-player>` custom element. `npm run build:player` writes:

- `dist-player/fxplayer.iife.js`: a `<script>` drop-in, ~660 KB, ~173 KB gzip, mostly three.js.
- `dist-player/fxplayer.js`: an ES module for bundlers.

```html
<script src="fxplayer.iife.js"></script>

<fx-player src="campfire.fx.json" controls style="height:360px"></fx-player>

<!-- or with the effect inlined (an export from the editor pasted as is) -->
<fx-player controls autorotate>
  <script type="application/json">{ "version": 1, "nodes": [], "links": [] }</script>
</fx-player>
```

| Attribute | |
|---|---|
| `src` | URL of a `.fx.json` (or the JSON itself). Changing it loads the new effect |
| `controls` | PLAY/PAUSE · RESTART · FRAME overlay on hover |
| `autoplay="false"` | start paused |
| `autorotate` | slowly orbit the camera |
| `interactive="false"` | disable mouse orbit/zoom |

- **Events:** `load` (`detail.graph`) and `error` (`detail.error`). On error the message is also shown inside the player.
- **JS API:** `el.player.play() / pause() / restart() / load(urlOrJson) / snapshot()`.
- **Without the custom element:** `new FXPlayer.FxPlayer(div, opts).load(src)`.
- Imported effects go through the same check-and-repair as the editor's import.
- Players stop rendering while scrolled out of view.
- The offline renderer (mediabunny, gifenc) is left out of this build.
- The editor's **HTML** button uses the same player build. It's embedded gzipped into the editor bundle (`virtual:fxplayer-bundle`, `tools/fxplayer-bundle.ts`, about +230 KB) and inflated with `DecompressionStream` on export.
- Demo with every preset, in dev: <http://localhost:5173/player.html>.

## Architecture

```
src/
  engine/
    types.ts      graph / node / param types
    defs.ts       node catalogue, default params, normalizeGraph (import sanitizer)
    evaluator.ts  per-frame evaluation of Value nodes, param sockets and keyframe curves
    anim.ts       keyframe curves: sampling (monotone Hermite / linear / step), key editing, sanitizing
    sim.ts        CPU particle solver (emission, forces, integration, collisions)
    simcore.ts    DOM-free simulation core: graph → layers → depth-sorted, packed GPU buffers
    sim.worker.ts Web Worker wrapper around SimCore
    simclient.ts  main-thread client: worker messaging, buffer recycling, main-thread fallback
    stage.ts      three.js scene, instanced particle layers (one interleaved buffer each), post-processing
    gpusim.ts     GPU particle solver: ping-pong float textures, spawn + forces + collisions in a fragment shader
    gpuemit.ts    emission bookkeeping for GPU layers (ring-buffer spawn ranges, live count)
    gpusort.ts    GPU bitonic depth sort for non-additive GPU layers
    shaders.ts    particle + film-grain GLSL (attribute-fed and texture-fed vertex variants)
    noise.ts      Perlin / curl noise and the shared noise texture
    presets.ts    built-in example effects
    meshsdf.ts    collider meshes: storage, built-ins, SDF bake + sampling
    sepgrid.ts    Separation: density/momentum grid splat + sampling (CPU; GLSL mirror in gpusim.ts)
  player/         embeddable player: FxPlayer + <fx-player> (lib build: vite.player.config.ts)
  ui/             node editor, viewport, timeline, param controls, presets menu (+ thumbnail renderer), layout
  utils/          zip writer, standalone HTML export
  store.ts        zustand store: graph, selection, undo/redo, library, persistence, clipboard
tools/            build plugins (player bundle embedded in the editor)
```

### Undo history

Store updates are immutable, so the undo/redo stacks hold **references** to previous graph objects instead of serialized copies. Consecutive entries share every node and param that didn't change, so a step costs a few pointers, not a full JSON copy. History keeps 200 steps. Snapshots that didn't lead to a change (for example clicking a node without dragging it) are collapsed automatically. A test deep-freezes the graph and runs every store action to make sure nothing mutates it in place.

### Threading

The particle simulation runs in a **Web Worker**. Each frame, the renderer sends the time step and camera to the worker. The worker advances every layer, depth-sorts layers that aren't fully additive, packs each layer into one interleaved `Float32Array` (pos, vel, size/rot/age/seed, temp), and sends it back as a zero-copy transfer. When the renderer is done with a buffer, it returns it to the worker for reuse, so no allocations happen in steady state. Large frame deltas are split into sub-steps of at most 1/30 s. The viewport overlay shows the simulation time and mode (`SIM … · WORKER`). If a Worker can't be created or crashes, the same `SimCore` runs on the main thread (`· MAIN`).

The worker is inlined into the bundle (`?worker&inline`), so the single-file build still works.

### GPU simulation

Emitters set to `GPU` skip the worker entirely. Their state lives in three `RGBA32F` textures: position + age, velocity + life, and size/rotation/temperature/seed. Each sub-step, a fragment shader reads last frame's textures and writes the next frame's, with multiple render targets so it takes one draw call. Particles sit in a ring buffer. The CPU only decides how many to spawn this step (same rules as the CPU solver: rate, burst, delay, duration), and the shader respawns that wrapping slot range with a per-slot hash RNG. All modifiers are supported: Force, Drag, Turbulence (curl of the same Perlin noise as the CPU solver), Buoyancy, Vortex, Point Force, Wind, Ground, Collider, Separation (an extra splat pass into a density grid) and Size Over Life. The particle vertex shader reads the textures via `gl_InstanceID`, so particle data never round-trips to the CPU.

The live count (`GPU N` in the overlay, the badge on the node) is exact: a shader sums the alive flags in 16×16 blocks down to one texel, which is read back asynchronously (PBO + fence), so the pipeline never waits. It lags by a frame or two; until the first readback arrives (e.g. right after a seek) an estimate from the emission history is shown as `GPU ~N`.

Parity with the CPU path: every particle draws from its own random stream keyed by the emitter seed and its emission number (`ParticleRng` in `noise.ts`, mirrored in GLSL), so particle #k is born identical on the CPU and the GPU however the time is split into steps. With `Density × = 1` and the same steps (scrubbing, offline render) both paths give practically the same picture; only float32 rounding differs. Live playback steps by frame time, which differs per path.

Turbulence is the same improved-Perlin curl field as on the CPU: the shader uses the CPU's permutation table, and values match to float precision.

Layers that aren't fully additive (`Additive < 0.99`, the same rule as the CPU path) are depth-sorted every frame on the GPU. A key pass writes (−view depth, index) into an `RG32F` texture, with dead slots last. A bitonic sorting network then runs in log²N passes, and the vertex shader draws particles in the sorted order. That's about 170 passes for 200k particles. The sort is deterministic, ties included.

The simulation is deterministic, so offline renders are exactly repeatable.

## CI

A GitHub Actions workflow that runs typecheck, tests and the production build is in [`ci/github-actions.yml`](ci/github-actions.yml). To enable it, move it to `.github/workflows/ci.yml`:

```bash
mkdir -p .github/workflows && git mv ci/github-actions.yml .github/workflows/ci.yml
```

## License

MIT
