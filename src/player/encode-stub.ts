// The player build has no offline renderer: this replaces the mediabunny re-exports of src/engine/encode.ts
// (see vite.player.config.ts). Everything throws only when actually used, never at import time.
const off = (): never => {
  throw new Error('Offline rendering is not included in the FXLAB player');
};
export const getFirstEncodableVideoCodec = off;
export const Output = off;
export const Mp4OutputFormat = off;
export const WebMOutputFormat = off;
export const BufferTarget = off;
export const CanvasSource = off;
export const GifWriter = off;
