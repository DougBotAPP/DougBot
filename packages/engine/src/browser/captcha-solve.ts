import type { CaptchaFailure, CaptchaSolver, CaptchaTask } from "@dougbot/adapters";
import type { Database } from "@dougbot/db";
import { type CaptchaRefusal, type CaptchaRequest, endCaptchaTry, holdCaptchaTry } from "./captcha-rules";

/**
 * One way of paying for a site's check: the solver this workspace may use through it, or null when it has none. The
 * workspace's own key comes first, then Doug Wallet (docs/adr/doug-0221-captcha-on-chosen-sites.md §7).
 */
export type CaptchaWay = (orgId: string) => Promise<CaptchaSolver | null>;

export type CaptchaSolved =
  | { token: string }
  /** Why the page goes to a person. `none`: no way to pay for it here. */
  | { person: CaptchaRefusal | "none" | "stopped" | "timeout" | "unanswered" | CaptchaFailure };

/**
 * Asks for the answer to a site's check, or says it is a person's. The only door to a solver: the rules are read and
 * the price held before anything is sent, and the try is settled whatever happens. One solver is asked, once: a
 * refusal never goes on to the next way, which would spend somebody else's money on it.
 */
export async function solveCaptcha(
  deps: { db: Database; ways: CaptchaWay[] },
  input: CaptchaRequest &
    Pick<CaptchaTask, "siteKey" | "action" | "data" | "invisible"> & { orgId: string; agentId: string; runId: string },
  signal?: AbortSignal,
): Promise<CaptchaSolved> {
  const { orgId, siteKey, action, data, invisible, ...rest } = input;
  let solver: CaptchaSolver | null = null;
  for (const way of deps.ways) {
    solver = await way(orgId);
    if (solver) break;
  }
  if (!solver) return { person: "none" };
  if (signal?.aborted) return { person: "stopped" };
  const kind = input.kind as CaptchaTask["kind"];
  const held = await holdCaptchaTry(deps.db, {
    ...rest,
    orgId,
    // A kind the solver has no price for is refused by the rules before its price matters.
    maxCostNanoUsd: solver.maxCostNanoUsd(kind) || 1,
  });
  if ("refused" in held) return { person: held.refused };
  const answer = await solver
    .solve({ kind, url: input.url, siteKey, action, data, invisible }, { signal })
    .catch(() => ({ status: "unknown", reason: "unanswered" }) as const);
  await endCaptchaTry(
    deps.db,
    orgId,
    held.id,
    answer.status === "unknown"
      ? { status: "unknown" }
      : { status: answer.status, costNanoUsd: answer.status === "canceled" ? 0 : answer.costNanoUsd },
  );
  // Paid for and settled, but nobody wants it any more.
  if (answer.status === "canceled" || signal?.aborted) return { person: "stopped" };
  return answer.status === "solved" ? { token: answer.token } : { person: answer.reason };
}
