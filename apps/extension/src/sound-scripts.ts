/*
 * The sound of the person's tab for an agent (docs/adr/doug-0079-person-browser.md, addendum 2026-12-22). `soundOf`
 * runs in the agent's isolated world, where the refs live; the other three run in the page's own world, where its player
 * is: a voice message's player is usually an `Audio` that never enters the document. Each function is self-contained
 * (it is sent as its source), takes plain arguments and returns plain values.
 */

export type Sound = { data: string; type: string };
export type SoundTake = Sound | { url: string } | { error: string } | null;

/** The address an `<audio>` or `<video>` element plays, or null: a control the page must be asked to play from. */
export function soundOf(ref: string): { url: string | null } | { error: string } {
  const KEY = Symbol.for("doug.refs");
  const el = (window as unknown as Record<symbol, { map: Map<string, Element> } | undefined>)[KEY]?.map.get(ref);
  if (!el?.isConnected) return { error: `${ref} is no longer on the page: read it again` };
  if (el.tagName !== "AUDIO" && el.tagName !== "VIDEO") return { url: null };
  const media = el as HTMLMediaElement;
  const url = media.currentSrc || media.src;
  return url ? { url } : { error: `${ref} has no sound loaded` };
}

/**
 * From here until `disarmSound`, what the page asks to play is kept instead of played: nothing sounds in the person's
 * ears and no `playing` event fires, which is what a messenger reads as "listened to". The page's own code is told what
 * a pause right after a play tells it (`AbortError`), so its button stays as it was.
 */
export function armSound(): boolean {
  const KEY = Symbol.for("doug.sound");
  type SoundState = { off(): void; url: string | null; waiters: Array<(url: string | null) => void> };
  const w = window as unknown as Record<symbol, SoundState | undefined>;
  w[KEY]?.off();
  const proto = HTMLMediaElement.prototype;
  const play = proto.play;
  const kept = function (this: HTMLMediaElement): Promise<void> {
    // A muted loop is decoration.
    if (this.muted) return play.call(this);
    // `src` first: a player used again for another message still has the last one in `currentSrc`.
    const url = this.getAttribute("src") ? this.src : this.currentSrc;
    if (url && state.url === null) {
      state.url = url;
      for (const resolve of state.waiters.splice(0)) resolve(url);
    }
    return Promise.reject(new DOMException("The play() request was interrupted", "AbortError"));
  };
  const state: SoundState = {
    url: null,
    waiters: [],
    off() {
      if (proto.play === kept) proto.play = play;
      delete w[KEY];
      for (const resolve of state.waiters.splice(0)) resolve(null);
    },
  };
  proto.play = kept;
  w[KEY] = state;
  return true;
}

export function disarmSound(): boolean {
  const KEY = Symbol.for("doug.sound");
  (window as unknown as Record<symbol, { off(): void } | undefined>)[KEY]?.off();
  return true;
}

/**
 * The bytes at `url`, or of what the page asked to play since `armSound` (null: nothing in `waitMs`). `{ url }`: the
 * page itself may not read that address (another site's), so the extension tries.
 */
export async function takeSound(url: string | null, waitMs: number, maxBytes: number): Promise<SoundTake> {
  const KEY = Symbol.for("doug.sound");
  type SoundState = { url: string | null; waiters?: Array<(url: string | null) => void> };
  const w = window as unknown as Record<symbol, SoundState | undefined>;
  let from = url ?? w[KEY]?.url ?? null;
  if (!from) {
    const state = w[KEY];
    if (!state || waitMs <= 0) return null;
    if (Array.isArray(state.waiters)) {
      const waiters = state.waiters;
      from = await new Promise<string | null>((resolve) => {
        const done = (found: string | null) => {
          clearTimeout(timer);
          const idx = waiters.indexOf(done);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(found);
        };
        const timer = setTimeout(() => done(state.url), waitMs);
        waiters.push(done);
      });
    }
    if (!from) return null;
  }
  let blob: Blob;
  try {
    const res = await fetch(from);
    if (!res.ok) throw new Error(String(res.status));
    blob = await res.blob();
  } catch {
    if (/^https:/i.test(from)) return { url: from };
    return { error: "this page streams its sound in pieces, so it can't be read from here" };
  }
  if (blob.size === 0) return { error: "the sound came empty" };
  if (blob.size > maxBytes) return { error: `it is too long to hear here (${(blob.size / 1e6).toFixed(1)} MB)` };
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return { data, type: blob.type };
}
