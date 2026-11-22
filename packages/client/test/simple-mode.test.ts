import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { Agent, Model } from "../src/api/types";
import { SETTINGS_PARTS, settingsEntry, settingsNav, settingsTabs, teamSettings } from "../src/lib/settings-nav";
import {
  AGENT_SIMPLE_BLOCKS,
  exactAi,
  exactAiLine,
  SIMPLE_SETTINGS,
  SIMPLE_SETTINGS_PARTS,
  showsAdvanced,
} from "../src/lib/simple-mode";

/* Simple mode (docs/adr/doug-0045-simple-mode.md): four settings entries and four blocks on an agent's page. */

// Words as keys with their values, so a line reads what it is made of.
const t = ((key: string, o?: Record<string, unknown>) =>
  o ? `${key}(${Object.values(o).join(",")})` : key) as unknown as TFunction;

const ALL = [
  "account",
  "notifications",
  "download",
  "approvals",
  "apps",
  "support",
  "general",
  "media",
  "voice",
  "members",
  "invites",
  "roles",
  "usage",
  "billing",
  "connectors",
  "skills",
  "vault",
  "access",
  "portal",
  "devices",
  "storage",
  "import",
  "audit",
  "about",
];
const sections = (ids: readonly string[]) => ids.map((id) => ({ id }));
const ids = (list: { id: string }[]) => list.map((s) => s.id);

describe("the person's choice", () => {
  test("off unless they chose it, on a server that keeps it", () => {
    expect(showsAdvanced({ chatPrefs: {} })).toBe(false);
    expect(showsAdvanced({ chatPrefs: { advanced: false } })).toBe(false);
    expect(showsAdvanced({ chatPrefs: { advanced: true } })).toBe(true);
  });

  test("a server from before the choice keeps the screens as they were", () => {
    expect(showsAdvanced({})).toBe(true);
    expect(showsAdvanced(null)).toBe(true);
  });
});

describe("the settings in simple mode", () => {
  test("Account, Team, Connected apps and Usage and plan; everything else under Advanced", () => {
    const { main, advanced } = settingsNav(sections(ALL), SIMPLE_SETTINGS, SIMPLE_SETTINGS_PARTS);
    expect(ids(main)).toEqual(["account", "members", "connectors", "usage"]);
    expect(ids(advanced)).toEqual([
      "general",
      "skills",
      "vault",
      "access",
      "portal",
      "devices",
      "storage",
      "import",
      "audit",
      "about",
    ]);
  });

  test("Team holds members, invitations and roles; Account the person's own; billing stays a part of usage", () => {
    const tabs = (entry: string) => settingsTabs(entry, ALL, SIMPLE_SETTINGS, SIMPLE_SETTINGS_PARTS);
    expect(tabs("members")).toEqual(["members", "invites", "roles"]);
    expect(tabs("account")).toEqual(["account", "notifications", "download", "approvals", "apps", "support"]);
    expect(tabs("connectors")).toEqual([]);
    expect(tabs("usage")).toEqual([]);
    expect(tabs("general")).toEqual(["general", "media", "voice"]);
    expect(settingsEntry("roles", new Set(ALL), SIMPLE_SETTINGS, SIMPLE_SETTINGS_PARTS)).toBe("members");
    expect(settingsEntry("billing", new Set(ALL), SIMPLE_SETTINGS, SIMPLE_SETTINGS_PARTS)).toBe("usage");
  });

  test("only what the person may open: a member sees no roles tab and no Workspace", () => {
    const open = ["account", "notifications", "members", "usage", "connectors", "skills", "vault", "devices"];
    const { main, advanced } = settingsNav(sections(open), SIMPLE_SETTINGS, SIMPLE_SETTINGS_PARTS);
    expect(ids(main)).toEqual(["account", "members", "connectors", "usage"]);
    expect(ids(advanced)).toEqual(["skills", "vault", "devices"]);
    expect(settingsTabs("members", open, SIMPLE_SETTINGS, SIMPLE_SETTINGS_PARTS)).toEqual([]);
  });

  test("with the choice on, the team's usual list", () => {
    const { main } = settingsNav(sections(ALL), teamSettings(false), SETTINGS_PARTS);
    expect(ids(main)).toEqual(["account", "general", "members", "roles", "usage", "connectors"]);
  });
});

describe("an agent's page in simple mode", () => {
  test("four blocks, in order", () => {
    expect(AGENT_SIMPLE_BLOCKS).toEqual(["does", "uses", "ai", "spend"]);
  });

  const models = [
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", provider: "anthropic", available: true },
  ] as Model[];
  const agent = (over: Partial<Agent>) => ({ id: "a1", model: "auto", brain: null, ...over }) as Agent;

  test("on a plan: the plan's AI, the chosen model and its effort", () => {
    const ai = exactAi(agent({ brain: { kind: "claude_code", model: "Opus 5.5" } }), { t, effort: "high" });
    expect(ai).toMatchObject({ model: "Opus 5.5", effort: "high" });
    expect(exactAiLine(t, ai)).toBe(
      `simpleMode.ai.ai(${ai.ai}) · simpleMode.ai.model(Opus 5.5) · simpleMode.ai.effort(agentPage.work.brain.effortsLower.high)`,
    );
  });

  test("on a plan with no model chosen: the one that answered, and no effort (Automático picks it)", () => {
    const ai = exactAi(agent({ brain: { kind: "claude_code", model: "auto", answered: "Sonnet 5.5" } }), {
      t,
      effort: "high",
    });
    expect(ai).toMatchObject({ model: "Sonnet 5.5", effort: null });
  });

  test("on a key: the maker and the model's label without it; a stored xhigh reads as high", () => {
    const ai = exactAi(agent({ model: "claude-opus-5-5", brain: { kind: "model", model: null } }), {
      t,
      models,
      effort: "xhigh",
    });
    expect(ai).toEqual({ ai: "Claude", model: "Opus 5.5", effort: "high" });
  });

  test("on Automático with nothing known: the AI and model say Automático, and no effort", () => {
    const ai = exactAi(agent({}), { t });
    expect(ai).toEqual({ ai: "brain.auto.label", model: null, effort: null });
    expect(exactAiLine(t, ai)).toBe("simpleMode.ai.ai(brain.auto.label) · simpleMode.ai.model(brain.auto.label)");
  });

  test("a member reads no effort: none is sent", () => {
    const ai = exactAi(agent({ model: "claude-opus-5-5" }), { t, models });
    expect(ai.effort).toBeNull();
  });
});
