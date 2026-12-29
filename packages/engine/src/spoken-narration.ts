/**
 * What an agent writes right before a call, said to the person at two moments (docs/adr/doug-0256-agent-rhythm.md):
 * the opening of its work, and the answer to a message it read while working. The same model wrote it for the same
 * turn, so nothing extra is asked of any model. All other narration stays on the run's steps (ADR 0121).
 */

/** An answer that is ready sooner than this needs no opening: the reply itself is the first word. */
export const OPENING_HOLD_MS = 3_000;

/** Nothing written for the person this long after the claim: it thinks or works in silence, and they hear it is on it. */
export const SILENCE_MS = 5_000;
/** The same, for a request that may only want words back ("só as 3 legendas"): a filler would spoil a quick answer. */
export const SILENCE_WORDS_MS = 15_000;

export interface SpokenNarrationDeps {
  /** When the run was claimed (ms): the opening waits until `OPENING_HOLD_MS` after it. */
  since: number;
  /** What it wrote since its last call ended, and where in the turn's text that is. */
  words(): { text: string; from: number; to: number };
  /** Nobody hears an opening here: background work, or one was already said. Answers still go out. */
  skip: boolean;
  /** Posts it. False: refused for its words, so another narration may take the moment. */
  say(text: string, only: "opening" | "answer"): Promise<boolean>;
  /** What to say when it still thinks after `SILENCE_MS`; null: nothing. Absent: a silence stays one. */
  silent?(): Promise<string | null>;
  /** The request is one for tools, by its words: else the reply itself is likely soon, and a silence lasts longer. */
  toolWork?: boolean;
  holdMs?: number;
  silenceMs?: number;
}

export function createSpokenNarration(deps: SpokenNarrationDeps) {
  let opened = deps.skip;
  /** A person's message was read and nothing was said since; where the turn's text was then. */
  let asked: number | null = null;
  /** The turn's text up to here was already looked at: parallel calls share the words before them. */
  let heard = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waiting: string | null = null;
  let going: Promise<unknown> = Promise.resolve();

  const post = (text: string, only: "opening" | "answer") => {
    going = going
      .then(() => deps.say(text, only))
      .then((taken) => {
        if (taken) return;
        if (only === "opening") opened = deps.skip;
        else asked ??= 0;
      })
      // Saying it is a courtesy: a failure never touches the work, and the reply still brings everything.
      .catch(() => {});
    return going;
  };
  const dropOpening = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    waiting = null;
  };
  let silence: ReturnType<typeof setTimeout> | null =
    deps.silent && !opened
      ? setTimeout(
          () => {
            silence = null;
            if (opened || asked !== null || deps.words().text.trim()) return;
            opened = true;
            going = going
              .then(() => deps.silent?.())
              .then((line) => (line ? deps.say(line, "opening") : undefined))
              .catch(() => {});
          },
          Math.max(0, deps.since + (deps.silenceMs ?? (deps.toolWork ? SILENCE_MS : SILENCE_WORDS_MS)) - Date.now()),
        )
      : null;
  silence?.unref?.();
  const dropSilence = () => {
    if (silence) clearTimeout(silence);
    silence = null;
  };
  const speak = (text: string) => {
    if (!text.trim()) return;
    if (asked !== null) {
      asked = null;
      dropOpening();
      opened = true;
      dropSilence();
      void post(text, "answer");
      return;
    }
    if (opened) return;
    opened = true;
    dropSilence();
    waiting = text;
    const wait = Math.max(0, deps.since + (deps.holdMs ?? OPENING_HOLD_MS) - Date.now());
    timer = setTimeout(() => {
      const line = waiting;
      dropOpening();
      if (line) void post(line, "opening");
    }, wait);
    timer.unref?.();
  };

  return {
    /** A call is about to start: what it wrote before it, once. */
    callStarts() {
      const { text, from, to } = deps.words();
      if (to <= heard) return;
      const start = Math.max(from, heard, asked ?? 0);
      heard = to;
      speak(text.slice(start - from));
    },
    /** The loop's own model: its text and its calls come together, before any of them runs. */
    async narrated(text: string) {
      speak(text);
      await going;
    },
    messageRead() {
      asked = deps.words().to;
      dropSilence();
    },
    /** The turn ended: an opening still held isn't needed, and a line going out is waited for. */
    async end() {
      dropSilence();
      dropOpening();
      await going;
    },
  };
}
