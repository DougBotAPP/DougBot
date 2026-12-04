import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
