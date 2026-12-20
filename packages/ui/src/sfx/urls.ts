import type { SoundName, SoundStyle } from "./sounds";

/** Where the web app reads a sound's file (Vite ships each one hashed, never inlined: `assetsInlineLimit`). */
export const soundUrl = (style: SoundStyle, name: SoundName) =>
  new URL(`./files/${style}-${name}.mp3`, import.meta.url).href;
