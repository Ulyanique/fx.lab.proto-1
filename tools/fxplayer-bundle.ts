import { gzipSync } from 'zlib';
import { build, type Plugin, type Rollup } from 'vite';
import { playerConfig } from '../vite.player.config';

const ID = 'virtual:fxplayer-bundle';
const RID = '\0' + ID;

/**
 * `import b64 from 'virtual:fxplayer-bundle'` → the player IIFE (vite.player.config.ts), gzipped + base64.
 * Lets the editor write standalone HTML pages (player + effect) without shipping a second copy of the
 * engine as plain JS: ~230 kB inside the editor bundle, inflated with DecompressionStream on export.
 */
export function fxplayerBundle(): Plugin {
  let cached: Promise<string> | null = null;
  const make = async () => {
    const out = (await build(playerConfig(['iife'], false))) as Rollup.RollupOutput | Rollup.RollupOutput[];
    const outputs = Array.isArray(out) ? out : [out];
    const chunk = outputs.flatMap((o) => o.output).find((c): c is Rollup.OutputChunk => c.type === 'chunk' && c.isEntry && c.fileName === 'fxplayer.iife.js');
    if (!chunk) throw new Error('fxplayer bundle: no entry chunk');
    return gzipSync(Buffer.from(chunk.code, 'utf8'), { level: 9 }).toString('base64');
  };
  return {
    name: 'fxplayer-bundle',
    resolveId(id) {
      return id === ID ? RID : null;
    },
    async load(id) {
      if (id !== RID) return null;
      cached ??= make();
      return `export default ${JSON.stringify(await cached)};`;
    },
    // dev: rebuild when engine/player sources change
    handleHotUpdate(ctx) {
      if (/[\\/]src[\\/](engine|player)[\\/]/.test(ctx.file)) cached = null;
    },
  };
}
