import { expect, test } from "bun:test";
import type { AgentBrain } from "../src/api/types";
import { draftedBrain, pickedInto } from "../src/lib/brain-draft";

const base = {
  brain: "claude_code",
  model: "claude-opus-5-5",
  effectiveModel: "claude-opus-5-5",
  account: "a1",
  effort: "high",
  options: [
    { kind: "model", available: true, models: [], defaultModel: null },
    { kind: "claude_code", available: true, models: [], defaultModel: "sonnet" },
    { kind: "codex", available: true, models: [], defaultModel: "gpt-6-sol" },
  ],
} as unknown as AgentBrain;

test("nothing picked: the view as it is", () => {
  expect(draftedBrain(base, "auto", null)).toEqual({ view: base, apiModel: "auto" });
});

test("another AI starts on its own account, model and effort, never on the last one's", () => {
  const draft = pickedInto(base, null, { brain: "codex" }, undefined);
  expect(draft).toEqual({ brain: { brain: "codex", model: null, account: null, effort: null } });
  const { view } = draftedBrain(base, "auto", draft);
  expect(view).toMatchObject({ brain: "codex", model: null, effectiveModel: "gpt-6-sol", account: null, effort: null });
});

test("the effort alone keeps the model and the account picked before it", () => {
  const first = pickedInto(base, null, { brain: "codex", model: "gpt-6-luna", account: "a2" }, undefined);
  const { view } = draftedBrain(base, "auto", first);
  expect(pickedInto(view, first, { brain: "codex", effort: "low" }, undefined)).toEqual({
    brain: { brain: "codex", model: "gpt-6-luna", account: "a2", effort: "low" },
  });
});

test("an API model is picked by name, with no plan's model or account left behind", () => {
  const draft = pickedInto(base, null, null, "deepseek-v4");
  expect(draft).toEqual({
    brain: { brain: "model", model: null, account: null, effort: null },
    model: "deepseek-v4",
  });
  expect(draftedBrain(base, "auto", draft)).toMatchObject({
    apiModel: "deepseek-v4",
    view: { brain: "model", model: null, effectiveModel: null, account: null },
  });
  // Back to a plan, the API model goes.
  expect(
    pickedInto(draftedBrain(base, "auto", draft).view, draft, { brain: "codex" }, undefined).model,
  ).toBeUndefined();
});
