import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig, type LibraryFormats, type InlineConfig, type Plugin } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENCODE = path.resolve(__dirname, 'src/engine/encode.ts');

/** Offline render (mediabunny) is editor-only: swap the encoder module for a stub so it isn't bundled. */
function stubEncoder(): Plugin {
  return {
    name: 'fxplayer-stub-encoder',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || !source.includes('encode')) return null;
      const r = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (r && r.id.split('?')[0] === ENCODE) return path.resolve(__dirname, 'src/player/encode-stub.ts');
      return null;
    },
  };
}

/** Library build of the embeddable player → dist-player/fxplayer.{js,iife.js}. Also used by tools/fxplayer-bundle.ts. */
export function playerConfig(formats: LibraryFormats[] = ['es', 'iife'], write = true): InlineConfig {
  return {
    configFile: false,
    root: __dirname,
    plugins: [stubEncoder()],
    publicDir: false,
    logLevel: write ? 'info' : 'warn',
    build: {
      outDir: 'dist-player',
      emptyOutDir: write,
      write,
      lib: {
        entry: path.resolve(__dirname, 'src/player/index.ts'),
        name: 'FXPlayer',
        formats,
        fileName: (format) => (format === 'es' ? 'fxplayer.js' : 'fxplayer.iife.js'),
      },
      rollupOptions: { output: { inlineDynamicImports: true } },
      target: 'es2020',
      minify: 'esbuild',
    },
  };
}

export default defineConfig(playerConfig());
