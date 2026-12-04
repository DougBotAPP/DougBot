import { TALK_WAIT_MS, type TalkAsk } from "./logic";

/**
 * The press being answered (docs/adr/doug-0126-talk-from-the-button.md). It lives in memory only: a press waits for a
 * sign-in or for another workspace to open, never for the next launch. `trusted`: the system's own intent, a button of
 * this phone with its proof, or a tap inside the app. Only a trusted press may turn the microphone on by itself.
 */
export interface TalkPress {
  id: number;
  ask: TalkAsk;
  trusted: boolean;
  at: number;
}

let press: TalkPress | null = null;
let next = 1;
const listeners = new Set<() => void>();

export function pressTalk(ask: TalkAsk, trusted: boolean, at = Date.now()): TalkPress {
  press = { id: next++, ask, trusted, at };
  for (const fn of listeners) fn();
  return press;
}

/** The press still waiting, if it isn't too old. */
export function waitingTalk(now = Date.now()): TalkPress | null {
  if (press && now - press.at > TALK_WAIT_MS) press = null;
  return press;
}

/** The person tapped to go on: the press is theirs now. */
export function trustTalk(id: number): void {
  if (press?.id === id) press = { ...press, trusted: true };
}

export function dropTalk(id?: number): void {
  if (id === undefined || press?.id === id) press = null;
}

export function onTalkPress(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The screen that answers a press. */
export const talkHref = (p: Pick<TalkPress, "id">) => `/talk?n=${p.id}`;
