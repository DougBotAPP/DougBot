/**
 * The app's sounds: short recordings, one per style and sound, in `files/<style>-<name>.mp3` (ADR 0070, addendum of
 * 2026-12-20). Here are only their names, so this loads anywhere; each app finds the files its own way: the web by
 * address (`urls.ts`), the phone app as bundled assets.
 */

/** The looks a person picks from (Settings): water, strings, wood and metal, glass, soft air. */
export const SOUND_STYLES = ["drop", "harp", "kalimba", "crystal", "breeze"] as const;
export type SoundStyle = (typeof SOUND_STYLES)[number];
export const DEFAULT_SOUND_STYLE: SoundStyle = "drop";

export const SOUNDS = ["send", "reply", "done", "attention", "approved", "error", "stop", "mention"] as const;
export type SoundName = (typeof SOUNDS)[number];

/** Whether a kept choice is a style there still is: one from before (`tactile`, `sky`, `pixel`) isn't. */
export const isSoundStyle = (v: unknown): v is SoundStyle => (SOUND_STYLES as readonly unknown[]).includes(v);
