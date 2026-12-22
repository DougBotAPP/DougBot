import { randomUUID } from "node:crypto";
import {
  CAPTCHA_MAX_COST_NANO_USD,
  CAPTCHA_TOKEN,
  type CaptchaAnswer,
  type CaptchaSolver,
  type CaptchaTask,
} from "@dougbot/adapters";
import { z } from "zod";
import type { WalletCharges } from "../wallet/charges";
import type { DougWallet } from "../wallet/doug-wallet";
import type { CaptchaWay } from "./captcha-solve";

/**
 * Site checks paid by Doug Wallet (docs/adr/doug-0221-captcha-on-chosen-sites.md §7): with the house key on a server
 * that reaches the wallet itself, through DougBot's relay on any other.
 */

/** How long a try's hold lasts when nothing lets it go (the process died): past a solver's own deadline. */
const HOLD_MS = 3 * 60_000;
/** A relayed try's deadline: the solver's (`captcha.ts`) and its last read. */
const RELAY_TIMEOUT_MS = 100_000;

const ANSWER: z.ZodType<CaptchaAnswer> = z.discriminatedUnion("status", [
  z.object({ status: z.literal("solved"), token: z.string().regex(CAPTCHA_TOKEN), costNanoUsd: z.int().nonnegative() }),
  z.object({
    status: z.literal("failed"),
    reason: z.enum(["key", "balance", "site", "busy", "unsolved", "other"]),
    costNanoUsd: z.int().nonnegative(),
  }),
  z.object({ status: z.literal("unknown"), reason: z.enum(["timeout", "stopped", "unanswered"]) }),
  z.object({ status: z.literal("canceled") }),
]);

/**
 * One try against a wallet: its highest price held before the provider is asked, and its cost charged only when it was
 * solved. `short`: the wallet can't cover it; `unread`: its balance isn't known. Nothing was sent in either.
 */
export async function solveOnWallet(
  charges: WalletCharges,
  wallet: string,
  solver: CaptchaSolver,
  task: CaptchaTask,
  signal?: AbortSignal,
): Promise<CaptchaAnswer | "short" | "unread"> {
  const id = randomUUID();
  const credits = Math.max(1, Math.ceil(await charges.creditsFor(solver.maxCostNanoUsd(task.kind))));
  const held = await charges.hold({ id, wallet, credits, ttlMs: HOLD_MS });
  if (held !== "held") return held === "short" ? "short" : "unread";
  const answer = await solver.solve(task, { signal });
  if (answer.status === "solved" && answer.costNanoUsd > 0)
    await charges.charge({ wallet, service: "captcha", costNanoUsd: answer.costNanoUsd, key: `captcha:${id}` });
  // Only once the charge is written: until then the hold keeps those credits.
  await charges.release(id).catch(() => undefined);
  return answer;
}

/** The wallet's way: null when it doesn't pay for this workspace now (off, no credits, not served). */
export function walletCaptchaWay(deps: { wallet: DougWallet | null; house: CaptchaSolver | null }): CaptchaWay {
  const { wallet, house } = deps;
  return async (orgId) => {
    if (!wallet || (await wallet.ready(orgId, "captcha")) !== "ready") return null;
    const { charges, relay } = wallet;
    if (relay) return relaySolver(orgId, relay, () => wallet.forget(orgId));
    if (!charges || !house) return null;
    return {
      name: house.name,
      maxCostNanoUsd: house.maxCostNanoUsd,
      async solve(task, { signal } = {}) {
        const answer = await solveOnWallet(charges, orgId, house, task, signal);
        return typeof answer === "string"
          ? { status: "failed", reason: answer === "short" ? "balance" : "other", costNanoUsd: 0 }
          : answer;
      },
    };
  };
}

function relaySolver(orgId: string, relay: NonNullable<DougWallet["relay"]>, spent: () => void): CaptchaSolver {
  async function ask(task: CaptchaTask): Promise<CaptchaAnswer> {
    let res: Response;
    try {
      const page = new URL(task.url);
      res = await relay.request("captcha/solve", {
        method: "POST",
        org: orgId,
        contentType: "application/json",
        // Nothing of the address but what the provider needs, here already.
        body: JSON.stringify({ ...task, url: `${page.origin}${page.pathname}` }),
        timeoutMs: RELAY_TIMEOUT_MS,
      });
    } catch {
      return { status: "unknown", reason: "unanswered" };
    }
    const body: unknown = await res.json().catch(() => null);
    if (res.ok) return ANSWER.safeParse(body).data ?? { status: "unknown", reason: "unanswered" };
    if (res.status === 402) spent();
    // Its own refusals come before anything is sent; any other 5xx may have come after.
    const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
    if (res.status >= 500 && code !== "captcha_unavailable") return { status: "unknown", reason: "unanswered" };
    return {
      status: "failed",
      reason: res.status === 402 ? "balance" : res.status === 429 ? "busy" : "other",
      costNanoUsd: 0,
    };
  }
  return {
    name: "wallet",
    maxCostNanoUsd: (kind) => CAPTCHA_MAX_COST_NANO_USD[kind],
    async solve(task, { signal } = {}) {
      if (signal?.aborted) return { status: "canceled" };
      const answer = ask(task);
      if (!signal) return answer;
      let stop = () => {};
      const stopped = new Promise<CaptchaAnswer>((resolve) => {
        stop = () => resolve({ status: "unknown", reason: "stopped" });
        signal.addEventListener("abort", stop, { once: true });
      });
      return Promise.race([answer, stopped]).finally(() => signal.removeEventListener("abort", stop));
    },
  };
}
