import { type WalletRelayClient, WalletRelayError, WalletRelayIdentityError } from "@dougbot/adapters";
import type { Database } from "@dougbot/db";
import {
  type DougTeamTexts,
  type DougTeamTrouble,
  loadDougTeamTexts,
  protectHouseMaterial,
  setDougTeamTexts,
  setDougTeamTrouble,
} from "@dougbot/engine";
import type { Logger } from "./logger";

export const dougTextsCounts = (texts: DougTeamTexts) => ({
  agents: Object.keys(texts.agents).length,
  skills: Object.keys(texts.skills).length,
  skillFiles: Object.values(texts.skillFiles ?? {}).reduce((n, files) => n + Object.keys(files).length, 0),
});

/** The first wait after a try the relay didn't answer; each one after is twice the one before. */
export const DOUG_TEXTS_RETRY_MS = 15_000;
/** The longest wait: a relay still away is asked this often, for as long as the server runs. */
export const DOUG_TEXTS_MAX_RETRY_MS = 5 * 60_000;
/** A person's "try again" asks at once, no oftener than this. */
const ASK_NOW_MS = 15_000;

/** How long to wait after the `failures`th try in a row that brought no key. */
export const dougTextsRetryDelay = (failures: number, first = DOUG_TEXTS_RETRY_MS, max = DOUG_TEXTS_MAX_RETRY_MS) =>
  Math.min(first * 2 ** Math.min(Math.max(failures, 1) - 1, 30), max);

/** The relay's route answered something that isn't a key; `code` is the relay's own, null from anything else. */
class DougTextsNoKey extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
  ) {
    super(`the wallet relay answered the house craft's unlock with ${status}${code ? ` ${code}` : ""}`);
  }
}

/**
 * The one answer no later try changes: the relay itself, in its own words, doesn't know this installation or has cut it
 * off. The same status from something in front of it (a firewall's page, a proxy) says nothing of the installation.
 */
const turnedAway = (status: number, code: string | null) => (status === 401 || status === 403) && code !== null;

/** A status that says "later" rather than "no": the relay, or what stands in front of it, is away for now. */
const later = (status: number) => status >= 500 || status === 429 || status === 408;

/**
 * What a failed unlock was: why people are told the team is away, and whether asking again may change it. Only two
 * things end the asking: the relay turning this installation away, and a key that doesn't open the bundle. Everything
 * else (no answer, a 5xx or 429, a page that isn't the relay's, a relay that releases no key today) is asked again.
 */
function failureOf(error: unknown): { cause: DougTeamTrouble; final: boolean } {
  if (error instanceof DougTextsNoKey) {
    if (turnedAway(error.status, error.code)) return { cause: "relay_refused", final: true };
    const relaySaysNo = error.code !== null && !later(error.status) && error.status >= 400;
    return { cause: relaySaysNo ? "relay_refused" : "relay_unreachable", final: false };
  }
  if ((error as Error).name === "SealedBundleError") return { cause: "unreadable", final: true };
  // The installation couldn't register, or can't use the identity it stored: someone may put either right.
  if (error instanceof WalletRelayIdentityError || (error instanceof WalletRelayError && !later(error.status)))
    return { cause: "relay_refused", final: false };
  return { cause: "relay_unreachable", final: false };
}

/**
 * Opens the image's sealed Doug team texts with the key DougBot's wallet relay hands this installation
 * (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md), behind the boot: the server serves meanwhile, saying
 * why the team is away (`dougTeamTrouble`), and the rows made before it was kept by reference are turned into
 * references once the texts are in memory. A try that brings no key is made again, waiting twice as long each time up
 * to five minutes, for as long as the server runs, and at once when a person tries again; each is said in the log. The
 * key is never logged nor written.
 */
export function unlockDougTextsThroughRelay(o: {
  source: string;
  relay: Pick<WalletRelayClient, "request">;
  token?: string;
  db: Database;
  log: Logger;
  retryMs?: number;
  maxRetryMs?: number;
  askNowMs?: number;
}) {
  const maxRetryMs = o.maxRetryMs ?? DOUG_TEXTS_MAX_RETRY_MS;
  let failures = 0;
  let saidLasting = false;
  let over = false;
  let askedAt = 0;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nextTryAt: Date | null = null;
  const stop = () => {
    over = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const relayUnlock = async () => {
    // Asked even while the wallet remembers the relay as away: these tries are paced here, and a person's must dial.
    const res = await o.relay.request("craft/unlock", { method: "POST", timeoutMs: 15_000, evenIfAway: true });
    const body = (await res.json().catch(() => null)) as { key?: unknown; error?: { code?: unknown } } | null;
    const key = res.ok && typeof body?.key === "string" ? body.key.trim() : "";
    if (key) return key;
    throw new DougTextsNoKey(res.status, typeof body?.error?.code === "string" ? body.error.code : null);
  };
  /** `scheduled`: this try was the timer's (or the boot's), and counts towards waiting longer. */
  const once = async (scheduled: boolean) => {
    askedAt = Date.now();
    try {
      const texts = await loadDougTeamTexts(o.source, { token: o.token, relayUnlock });
      if (over) return;
      stop();
      setDougTeamTexts(texts);
      o.log.info("Doug team texts unlocked through the wallet relay", dougTextsCounts(texts));
    } catch (error) {
      if (over) return;
      const { cause, final } = failureOf(error);
      const detail = { cause, error: error instanceof DougTextsNoKey ? error.message : String(error) };
      if (final) {
        stop();
        setDougTeamTrouble(cause);
        o.log.error(
          "the Doug team's texts are sealed and the wallet relay didn't unlock them: the team is not offered",
          detail,
        );
        return;
      }
      if (!scheduled) {
        setDougTeamTrouble(cause, { retry: now, nextTryAt });
        return;
      }
      failures++;
      const wait = dougTextsRetryDelay(failures, o.retryMs, maxRetryMs);
      nextTryAt = new Date(Date.now() + wait);
      setDougTeamTrouble(cause, { retry: now, nextTryAt });
      o.log.warn("the Doug team is unavailable for now: asking the wallet relay again", {
        ...detail,
        tries: failures,
        nextTryInMs: wait,
      });
      // An outage that lasted this long is worth a report, once.
      if (wait >= maxRetryMs && !saidLasting) {
        saidLasting = true;
        o.log.error("the Doug team is still unavailable: the wallet relay is asked every few minutes", detail);
      }
      timer = setTimeout(() => void attempt(true), wait);
      timer.unref?.();
      return;
    }
    try {
      const protectedNow = await protectHouseMaterial(o.db);
      if (protectedNow.agents + protectedNow.skills > 0) o.log.info("house material kept by reference", protectedNow);
    } catch (error) {
      o.log.error("the Doug team opened, but rows made before weren't turned into references", { error });
    }
  };
  /** One try at a time: whoever asks meanwhile waits for the one in flight. */
  const attempt = (scheduled: boolean): Promise<void> => {
    running ??= once(scheduled).finally(() => {
      running = null;
    });
    return running;
  };
  /** A person tries again: asked now, unless it was asked a moment ago. */
  const now = async () => {
    if (running) return running;
    if (!over && Date.now() - askedAt >= (o.askNowMs ?? ASK_NOW_MS)) await attempt(false);
  };
  setDougTeamTrouble("opening", { retry: now });
  return { first: attempt(true), retryNow: now, stop };
}
