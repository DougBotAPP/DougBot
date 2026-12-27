/** The moods, in the picker's order (the server's `STICKER_MOODS`). */
export const STICKER_MOODS = ["celebrate", "love", "deal", "thinking", "wow", "dizzy", "wave"] as const;
export type StickerMood = (typeof STICKER_MOODS)[number];

/**
 * One wave of the hand: the sticker waves this long, then rests as long with the hand up. The right hand's hello on a
 * person's first visit to its DM (ADR 0137 §6) plays one wave and stops on its still frame.
 */
export const WAVE_SECONDS = 1.6;
