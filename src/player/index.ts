/**
 * FXLAB player — embeddable runtime for `.fx.json` effects, without the editor.
 *
 *   <script src="fxplayer.iife.js"></script>
 *   <fx-player src="campfire.fx.json" controls></fx-player>
 *
 * or as a module: `import { FxPlayer } from './fxplayer.js'`.
 */
import { defineFxPlayer } from './player';

export { FxPlayer, FxPlayerElement, defineFxPlayer, parseEffect, type EffectSource, type PlayerOptions } from './player';

defineFxPlayer();
