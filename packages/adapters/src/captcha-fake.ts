import type { CaptchaAnswer, CaptchaSolver, CaptchaTask } from "./captcha";

/** A solver in memory, for tests: each call takes the next of `answers`, then `solved` for US$ 0.001. */
export function createFakeCaptchaSolver(
  answers: (CaptchaAnswer | ((task: CaptchaTask, signal?: AbortSignal) => Promise<CaptchaAnswer>))[] = [],
): CaptchaSolver & { calls: CaptchaTask[] } {
  const calls: CaptchaTask[] = [];
  const left = [...answers];
  return {
    name: "fake",
    calls,
    maxCostNanoUsd: () => 2_000_000,
    async solve(task, { signal } = {}) {
      calls.push(task);
      const next = left.shift() ?? { status: "solved", token: "fake-token", costNanoUsd: 1_000_000 };
      return typeof next === "function" ? next(task, signal) : next;
    },
  };
}
