import { expect, test } from "bun:test";
import { MODEL_CATALOG, withoutModelNames } from "../src";

test("a provider's words keep everything but the models they name", () => {
  expect(
    withoutModelNames(
      "This model models/gemini-4-argon is no longer available to new users. Please update your code to use models/gemini-4-carbon for the latest features.",
    ),
  ).toBe("This model … is no longer available to new users. Please update your code to use … for the latest features.");
  expect(withoutModelNames("Claude Sonnet 5.5 is overloaded; try claude-haiku-5-5 or claude-3-opus-20240229.")).toBe(
    "… is overloaded; try … or ….",
  );
  expect(withoutModelNames("The model `gpt-9-mini` does not exist, nor deepseek-reasoner (Kimi K3.1 Pro).")).toBe(
    "The model `…` does not exist, nor … (…).",
  );
  expect(withoutModelNames("Rate limit exceeded for model gemini-4-neon (limit: 0 on Free Tier).")).toBe(
    "Rate limit exceeded for model … (limit: 0 on Free Tier).",
  );
  expect(withoutModelNames("zai-org/GLM-5.3 and MiniMax-M3 failed: claude-opus-5-5[1m]")).toBe("… and … failed: …");
});

test("no catalog model is left by its id or its name", () => {
  for (const [id, model] of Object.entries(MODEL_CATALOG))
    expect(withoutModelNames(`${id} | ${model.label}`)).toBe("… | …");
});

test("an address, a program and a plain sentence are no model", () => {
  for (const said of [
    "See https://ai.google.dev/gemini-api/docs/rate-limits for your quota.",
    "Claude Code ended without an answer (claude-code exit 1)",
    "The deepseek-provider is in a conflicting state, retry later (503).",
    "connection reset by peer",
  ])
    expect(withoutModelNames(said)).toBe(said);
});
