/*
 * The person's pointer on the agent's screen (ADR 0098): the arrow `PixelCursor` draws, a clean path (no pixel art),
 * in a box of these units. Its tip, the box's top-left corner, is where a click lands.
 */
export const CURSOR_CELLS = { width: 13, height: 18 } as const;
