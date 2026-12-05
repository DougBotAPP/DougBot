import { type WalletRelayClient, WalletRelayError, WalletRelayIdentityError } from "@dougbot/adapters";
import { asc, type Database, schema } from "@dougbot/db";
import {
  type DougTeamTexts,
  type DougTeamTrouble,
  loadDougTeamTexts,
  protectHouseMaterial,
  SealedTextsNeedKeyError,
  setDougTeamTexts,
  setDougTeamTrouble,
} from "@dougbot/engine";
import type { Logger } from "./logger";

export const dougTextsCounts = (texts: DougTeamTexts) => ({
  agents: Object.keys(texts.agents).length,
  skills: Object.keys(texts.skills).length,
  skillFiles: Object.values(texts.skillFiles ?? {}).reduce((n, files) => n + Object.keys(files).length, 0),
});

/** How many times, a minute apart, a booted server asks the relay before it slows down. */
export const DOUG_TEXTS_UNLOCK_TRIES = 10;
/** After those, a relay still away is asked every ten minutes, for as long as the server runs. */
export const DOUG_TEXTS_SLOW_RETRY_MS = 10 * 60_000;
/** A person's "try again" asks at once, no oftener than this. */
const ASK_NOW_MS = 15_000;

/** The relay answered the unlock with a status that isn't a key. */
class DougTextsRefused extends Error {
  constructor(readonly status: number) {
    super(`the wallet relay refused the house craft's unlock (${status})`);
  }
}

/** This server's oldest workspace, the one the house craft is unlocked for; null while there is none. */
export async function oldestWorkspace(db: Database): Promise<string | null> {
  const [row] = await db
    .select({ id: schema.organizations.id })
    .from(schema.organizations)
    .orderBy(asc(schema.organizations.createdAt))
    .limit(1);
  return row?.id ?? null;
}

/** No workspace on this server yet: the relay unlocks only for one of them, so it is asked again once one exists. */
class NoWorkspaceYet extends Error {
  constructor() {
    super("no workspace on this server yet: the wallet relay unlocks the house craft for one of them");
  }
}

/** A status that says "later" rather than "no": the relay, or what stands in front of it, is away for now. */
const later = (status: number) => status >= 500 || status === 429 || status === 408;

/**
 * What a failed unlock was: why people are told the team is away, and whether asking again may change it. A relay that
 * refuses (`craft_unavailable`, a blocked installation) or hands no key, and a key that doesn't open the bundle, stay
 * so until a restart; anything else is asked again.
 */
function failureOf(error: unknown): { cause: DougTeamTrouble; final: boolean } {
  if (error instanceof NoWorkspaceYet) return { cause: "opening", final: false };
  if (error instanceof DougTextsRefused)
    return later(error.status) ? { cause: "relay_unreachable", final: false } : { cause: "relay_refused", final: true };
  if (error instanceof SealedTextsNeedKeyError) return { cause: "relay_refused", final: true };
  if ((error as Error).name === "SealedBundleError") return { cause: "unreadable", final: true };
  // The relay turned this installation away (its registration, or the identity stored): someone may put it right.
  if (error instanceof WalletRelayIdentityError || (error instanceof WalletRelayError && !later(error.status)))
    return { cause: "relay_refused", final: false };
  return { cause: "relay_unreachable", final: false };
}

/**
 * Opens the image's sealed Doug team texts with the key DougBot's wallet relay hands this installation
 * (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md), behind the boot: the server serves meanwhile, saying
 * why the team is away (`dougTeamTrouble`), and the rows made before it was kept by reference are turned into
 * references once the texts are in memory. A relay that is away is asked again every minute, then every ten, and at
 * once when a person tries again. The relay hands the key only for one of the server's workspaces (`org`, the oldest:
 * docs/adr/doug-0135-doug-wallet.md addendum 2026-12-05); with none yet, it is asked again the same way. The key is
 * never logged nor written.
 */
export function unlockDougTextsThroughRelay(o: {
  source: string;
  relay: Pick<WalletRelayClient, "request">;
  /** One of this server's workspaces, the one the relay is asked for; null while there is none. Default: the oldest. */
  org?: () => Promise<string | null>;
  token?: string;
  db: Database;
  log: Logger;
  retryMs?: number;
  slowRetryMs?: number;
  askNowMs?: number;
}) {
  let failures = 0;
  let over = false;
  let askedAt = 0;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    over = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const relayUnlock = async () => {
    const org = await (o.org ?? (() => oldestWorkspace(o.db)))();
    if (!org) throw new NoWorkspaceYet();
    const res = await o.relay.request("craft/unlock", { method: "POST", org, timeoutMs: 15_000 });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new DougTextsRefused(res.status);
    }
    const body = (await res.json().catch(() => null)) as { key?: unknown } | null;
    return typeof body?.key === "string" && body.key ? body.key : null;
  };
  /** `scheduled`: this try was the timer's (or the boot's), and counts towards slowing down. */
  const once = async (scheduled: boolean) => {
    askedAt = Date.now();
    try {
      const texts = await loadDougTeamTexts(o.source, { token: o.token, relayUnlock });
      if (over) return;
      stop();
      setDougTeamTexts(texts);
      o.log.info("Doug team texts unlocked through the wallet relay", dougTextsCounts(texts));
      const protectedNow = await protectHouseMaterial(o.db);
      if (protectedNow.agents + protectedNow.skills > 0) o.log.info("house material kept by reference", protectedNow);
    } catch (error) {
      if (over) return;
      const { cause, final } = failureOf(error);
      const detail = {
        cause,
        error: error instanceof DougTextsRefused ? `relay answered ${error.status}` : String(error),
      };
      if (final) {
        stop();
        setDougTeamTrouble(cause);
        o.log.error(
          "the Doug team's texts are sealed and the wallet relay didn't unlock them: the team is not offered",
          detail,
        );
        return;
      }
      setDougTeamTrouble(cause, now);
      if (!scheduled) return;
      failures++;
      if (failures === 1) o.log.warn("the Doug team is unavailable for now: asking the wallet relay again", detail);
      else if (failures === DOUG_TEXTS_UNLOCK_TRIES)
        o.log.error(
          "the Doug team's texts are sealed and the wallet relay didn't unlock them: the team is unavailable, asked again every few minutes",
          detail,
        );
      timer = setTimeout(
        () => void attempt(true),
        failures < DOUG_TEXTS_UNLOCK_TRIES ? (o.retryMs ?? 60_000) : (o.slowRetryMs ?? DOUG_TEXTS_SLOW_RETRY_MS),
      );
      timer.unref?.();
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
  setDougTeamTrouble("opening", now);
  return { first: attempt(true), retryNow: now, stop };
}
