/** The docked conversation's narrowest width, and its widest (and never more than half the window). */
export const TALK_MIN = 340;
export const TALK_MAX = 720;

export const talkMax = () => Math.max(TALK_MIN, Math.min(TALK_MAX, Math.round(window.innerWidth / 2)));

/** A width within the bounds the window allows now. */
export const clampTalk = (width: number) => Math.round(Math.min(talkMax(), Math.max(TALK_MIN, width)));
