import { readCapped } from "./read-capped";

/**
 * A paid service that answers a site's check (docs/adr/doug-0221-captcha-on-chosen-sites.md). Whether a page may be
 * sent at all is the engine's (`browser/captcha-solve.ts`): a solver only asks and says what it cost. It never throws
 * and never logs, and no answer of its carries the key, the page or the service's own words.
 */
export type CaptchaKind = "turnstile" | "recaptcha_v2";

export interface CaptchaTask {
  kind: CaptchaKind;
  /** The page's address. Only its site and path are sent: a query may hold somebody's data. */
  url: string;
  siteKey: string;
  /** Turnstile's `action` and `cData`, when the page declares them. */
  action?: string;
  data?: string;
  /** reCAPTCHA v2 with no box to tick. */
  invisible?: boolean;
}

/**
 * `key`: the service refuses the key. `balance`: no money there. `site`: it doesn't answer for this site, or the site
 * key is wrong. `busy`: too many at once. `unsolved`: it tried and couldn't. `other`: anything else it said.
 */
export type CaptchaFailure = "key" | "balance" | "site" | "busy" | "unsolved" | "other";

export type CaptchaAnswer =
  | { status: "solved"; token: string; costNanoUsd: number }
  | { status: "failed"; reason: CaptchaFailure; costNanoUsd: number }
  /** Sent, or maybe sent, with no end known: it may have been charged. */
  | { status: "unknown"; reason: "timeout" | "stopped" | "unanswered" }
  /** Stopped before anything was sent. */
  | { status: "canceled" };

export interface CaptchaSolver {
  readonly name: string;
  /** The most one try of this kind may cost, held before it is asked. */
  maxCostNanoUsd(kind: CaptchaKind): number;
  solve(task: CaptchaTask, options?: { signal?: AbortSignal }): Promise<CaptchaAnswer>;
}

const CAPMONSTER_URL = "https://api.capmonster.cloud";
/** Twice the list price of 2026-12-22 (US$ 1.30 and US$ 0.60 a thousand), so a price change isn't under-held. */
export const CAPTCHA_MAX_COST_NANO_USD: Record<CaptchaKind, number> = { turnstile: 2_600_000, recaptcha_v2: 1_200_000 };
/** The service takes at most 40 reads a task, no more than one in 2 seconds. */
const READ_EVERY_MS = 2_500;
const READS = 32;
/** A try ends by then, however slow the reads are. */
const DEADLINE_MS = 80_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;
/** What both kinds' tokens are made of: it goes into a page's field, so nothing else passes. */
export const CAPTCHA_TOKEN = /^[\w.-]{1,8192}$/;

const FAILURES: Record<string, CaptchaFailure> = {
  KEY_DOES_NOT_EXIST: "key",
  IP_NOT_ALLOWED: "key",
  IP_BANNED: "key",
  ZERO_BALANCE: "balance",
  DOMAIN_NOT_ALLOWED: "site",
  RECAPTCHA_INVALID_SITEKEY: "site",
  NO_SLOT_AVAILABLE: "busy",
  TOO_MUCH_REQUESTS: "busy",
  CAPTCHA_UNSOLVABLE: "unsolved",
  TOKEN_EXPIRED: "unsolved",
};

interface Answer {
  errorId?: unknown;
  errorCode?: unknown;
  taskId?: unknown;
  status?: unknown;
  solution?: { token?: unknown; gRecaptchaResponse?: unknown } | null;
  /** US dollars, on a `ready` answer. */
  cost?: unknown;
}

const failureOf = (answer: Answer): CaptchaFailure =>
  FAILURES[String(answer.errorCode ?? "").replace(/^ERROR_/, "")] ?? "other";

/** Resolves false when stopped first. */
const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<boolean>((resolve) => {
    if (signal?.aborted) return resolve(false);
    const stop = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });

/** CapMonster Cloud, for Turnstile and reCAPTCHA v2, with the key of whoever pays for it. */
export function createCapMonsterSolver(options: {
  apiKey: string;
  fetch?: typeof fetch;
  /** Between reads; tests shorten it. */
  readEveryMs?: number;
}): CaptchaSolver {
  const http = options.fetch ?? fetch;
  const readEveryMs = options.readEveryMs ?? READ_EVERY_MS;

  /** The service's JSON, or null when it didn't answer with any. */
  async function ask(path: string, body: object, signal?: AbortSignal): Promise<Answer | null> {
    try {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const res = await http(`${CAPMONSTER_URL}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientKey: options.apiKey, ...body }),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const bytes = await readCapped(res, MAX_ANSWER_BYTES);
      const answer: unknown = bytes && JSON.parse(new TextDecoder().decode(bytes));
      return answer && typeof answer === "object" && "errorId" in answer ? (answer as Answer) : null;
    } catch {
      return null;
    }
  }

  return {
    name: "capmonster",
    maxCostNanoUsd: (kind) => CAPTCHA_MAX_COST_NANO_USD[kind],
    async solve(task, { signal } = {}) {
      const page = URL.parse(task.url);
      if (!page) return { status: "failed", reason: "site", costNanoUsd: 0 };
      if (signal?.aborted) return { status: "canceled" };
      const deadline = Date.now() + DEADLINE_MS;
      const common = { websiteURL: `${page.origin}${page.pathname}`, websiteKey: task.siteKey };
      const made = await ask(
        "createTask",
        {
          task:
            task.kind === "turnstile"
              ? { type: "TurnstileTask", ...common, pageAction: task.action, data: task.data }
              : { type: "NoCaptchaTask", ...common, isInvisible: task.invisible },
        },
        signal,
      );
      if (!made) return { status: "unknown", reason: signal?.aborted ? "stopped" : "unanswered" };
      // Refused at the door: no task, nothing to charge.
      if (made.errorId !== 0) return { status: "failed", reason: failureOf(made), costNanoUsd: 0 };
      const { taskId } = made;
      if (typeof taskId !== "number" && typeof taskId !== "string") return { status: "unknown", reason: "unanswered" };

      const max = CAPTCHA_MAX_COST_NANO_USD[task.kind];
      for (let read = 0; read < READS && Date.now() < deadline; read++) {
        if (!(await pause(readEveryMs, signal))) return { status: "unknown", reason: "stopped" };
        const answer = await ask("getTaskResult", { taskId }, signal);
        // No answer to one read loses nothing: the task goes on there.
        if (!answer) continue;
        // The service doesn't say what a task it took and gave up on costs, so it counts in full.
        if (answer.errorId !== 0) return { status: "failed", reason: failureOf(answer), costNanoUsd: max };
        if (answer.status !== "ready") continue;
        const costNanoUsd =
          typeof answer.cost === "number" && Number.isFinite(answer.cost) && answer.cost >= 0
            ? Math.round(answer.cost * 1e9)
            : max;
        const token = task.kind === "turnstile" ? answer.solution?.token : answer.solution?.gRecaptchaResponse;
        return typeof token === "string" && CAPTCHA_TOKEN.test(token)
          ? { status: "solved", token, costNanoUsd }
          : { status: "failed", reason: "other", costNanoUsd };
      }
      return { status: "unknown", reason: signal?.aborted ? "stopped" : "timeout" };
    },
  };
}
