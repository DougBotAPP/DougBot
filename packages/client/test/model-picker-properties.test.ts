import { expect, test } from "bun:test";
import { array, bool, exhaust, forAll, int, pick, product, tuple } from "@dougbot/ui/testing/property";
import type { TFunction } from "i18next";
import { advancedDefaults, effortLevelsOf, effortOf, isAdvancedDefault } from "../src/lib/brain-advanced";
import { brainModelLine, matchesModelQuery, modelPickerSave, modelPickerUndo } from "../src/lib/brain-picker";
import { planPickText, planSearchNames } from "../src/lib/no-ai";
import { brainModelChoice, brainModelChoices, planOf } from "../src/lib/plans";

const t = ((key: string) => key) as TFunction;
test("2e05a3c386 API effort is optional and limited to the supported levels", () => {
  exhaust(
    product([null, "auto", "low", "medium", "high", "xhigh", "max"] as const, [true, false]),
    ([effort, pinned]) => {
      const level = effortOf("model", effort);
      expect(effortLevelsOf("model")).toEqual(["low", "medium", "high"]);
      expect(level).toBe(
        !effort || effort === "auto" ? null : effort === "xhigh" || effort === "max" ? "high" : effort,
      );
      const now = { accountPinned: pinned, contextTokens: null, speed: "fast", effort: level } as const;
      expect(advancedDefaults("model", now)).toEqual({ ...now, effort: null });
      expect(isAdvancedDefault("model", now)).toBe(level === null);
    },
  );
});

test("restoring advanced defaults is idempotent in every field order", () => {
  forAll(tuple(bool, pick(["codex", "claude_code", "cursor"] as const)), ([pin, brain]) => {
    const save = advancedDefaults(brain, {
      contextTokens: null,
      speed: "fast",
      effort: "high",
      ...(pin ? { accountPinned: true } : {}),
    });
    expect(advancedDefaults(brain, save)).toEqual(save);
    const flipped = {
      accountPinned: save.accountPinned,
      contextTokens: save.contextTokens,
      effort: save.effort,
      speed: save.speed,
    };
    expect(isAdvancedDefault(brain, flipped)).toBe(true);
  });
});

test("ee595d29f7 OpenCode labels and multi-term searches agree across order, accents and case", () => {
  forAll(tuple(pick(["opencode-go", "opencode"]), bool, bool, int(1, 6)), ([prefix, free, reverse, n]) => {
    const row = { label: "Café", value: `${prefix}/model-${n}`, ...(free ? { free: true as const } : {}) };
    const sub = brainModelLine(t, "opencode", undefined, row);
    expect(sub).toBe(free ? "brain.free" : prefix === "opencode-go" ? "OpenCode Go" : "OpenCode Zen");
    const terms = ["CAFE", `model-${n}`, sub ?? ""];
    const query = (reverse ? terms.reverse() : terms).join("  ");
    expect(matchesModelQuery({ ...row, sub }, query)).toBe(true);
    expect(matchesModelQuery({ ...row, sub }, `${query} missing`)).toBe(false);
  });
});

test("b7e76c6831 9c9d06bb28 both plan searches recognize each CLI name", () => {
  const names = {
    claude: "Claude Code",
    chatgpt: "Codex",
    gemini: "Antigravity",
    grok: "Grok Build",
    zen: "OpenCode Zen",
  } as const;
  forAll(tuple(pick(["claude", "chatgpt", "gemini", "grok", "zen"] as const), bool), ([plan, upper]) => {
    const q = upper ? names[plan].toUpperCase() : names[plan].toLowerCase();
    for (const label of [planSearchNames(plan), planPickText(t, plan)])
      expect(matchesModelQuery({ value: "", label }, q)).toBe(true);
  });
});

test("370a8addf2 the OpenCode key adds missing Go entries once and leaves existing rows alone", () => {
  const go = planOf("opencode")?.claudeCode.models.map((m) => `opencode-go/${m.id}`) ?? [];
  expect(go.length).toBeGreaterThan(0);
  forAll(array(bool), (flags) => {
    const existing = go.filter((_, i) => flags[i]).map((value) => ({ value, label: "custom" }));
    const rows = brainModelChoices(undefined, [...existing, { value: "other/none", label: "Other" }], "zen");
    expect(rows.slice(0, existing.length)).toEqual(existing);
    expect(rows.map((r) => r.value).sort()).toEqual([...go].sort());
  });
});

test("ec62b94e95 f21125e952 a0876dabcf direct Claude retains Fable independently of other aliases", () => {
  forAll(array(pick(["sonnet", "haiku", "opus", "fable"])), (values) => {
    for (const value of [...values, "fable"]) {
      expect(brainModelChoice("claude_code", undefined, value)).toBe(value);
      expect(brainModelChoice("claude_code", undefined, `other/${value}`)).toBe("sonnet");
      expect(brainModelLine(t, "claude_code", undefined, { value, label: value })).toBe(
        `agentPage.work.brain.modelLine.${value}`,
      );
    }
  });
});

test("83f5df2492 undo restores precisely the inputs changed by a model pick", () => {
  exhaust(
    product(["model", "claude_code"] as const, ["model", "codex"] as const, ["auto", "old"], ["auto", "old", "new"]),
    ([brain, kind, apiModel, value]) => {
      const before = {
        brain,
        account: brain === "model" ? null : "a",
        model: "opus",
        effort: "high",
        apiModel,
      } as const;
      const saved = modelPickerSave(
        { ...before, options: [] },
        { key: "tile", kind, name: "name", mark: "mark", accounts: [], current: false },
        undefined,
        value,
      );
      const undo = modelPickerUndo(before, saved);
      expect(undo.model).toBe(kind === "model" && value !== apiModel ? apiModel : undefined);
      expect(undo.brain).toEqual(
        !saved.brain ? null : brain === "model" ? { brain } : { brain, account: "a", model: "opus", effort: "high" },
      );
    },
  );
});
