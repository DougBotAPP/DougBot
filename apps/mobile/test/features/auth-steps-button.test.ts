import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isResetTokenExpired } from "../../src/features/auth/human-check";

const flow = readFileSync(join(import.meta.dir, "../../src/features/auth/AuthFlow.tsx"), "utf8");

/** Between `from` and `to`, both in the source. */
const part = (from: string, to: string) => {
  const start = flow.indexOf(from);
  expect(start).toBeGreaterThan(0);
  return flow.slice(start, flow.indexOf(to, start));
};

/** The e-mail step had only the keyboard's key: with the keyboard down there was no "Continuar" to press. */
describe("every sign-in step that takes an answer has its button", () => {
  test("each step that can be sent from the keyboard is labelled for the button too", () => {
    const ready = part("const ready =", "const submit =");
    const steps = [...new Set([...ready.matchAll(/step === "(\w+)"/g)].map((m) => m[1] as string))];
    expect(steps).toContain("email");
    const labels = part("const submitLabel:", "};");
    for (const step of steps) expect(labels).toMatch(new RegExp(`\\n    ${step}: t\\(`));
    expect(labels).toContain('email: t("auth.flow.continue"),');
  });
});

describe("password reset distinguishes token expiry from transient errors", () => {
  test("only invalid/expired tokens or 404/410 mark the reset link expired", () => {
    expect(isResetTokenExpired({ status: 400, code: "INVALID_TOKEN" })).toBe(true);
    expect(isResetTokenExpired({ status: 400, code: "TOKEN_EXPIRED" })).toBe(true);
    expect(isResetTokenExpired({ status: 404 })).toBe(true);
    expect(isResetTokenExpired({ status: 410 })).toBe(true);
    expect(isResetTokenExpired({ status: 429, code: "TOO_MANY_REQUESTS" })).toBe(false);
    expect(isResetTokenExpired({ status: 500, code: "INTERNAL_SERVER_ERROR" })).toBe(false);
    expect(isResetTokenExpired({ status: 400, code: "PASSWORD_TOO_SHORT" })).toBe(false);
    expect(isResetTokenExpired({ status: 0 })).toBe(false);
  });
});
