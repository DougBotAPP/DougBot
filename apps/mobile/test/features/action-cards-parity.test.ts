import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { actionCardOf } from "@dougbot/client/lib/action-cards";
import { connectAiRequest, sharesAccountWith } from "../../src/features/ai/logic";

const root = join(import.meta.dir, "../../../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const phone = (path: string) => read(`apps/mobile/src/features/${path}`);

/** Where the phone draws each card the web's `ActionCard` draws. A new kind there fails here until it has its place. */
const DRAWN: Record<string, [file: string, by: string]> = {
  agent_proposal: ["agents/ProposalCard.tsx", "agentProposalOf(m.meta)"],
  team_proposal: ["right-hand/TeamCard.tsx", "teamProposalOf(m.meta)"],
  settings_proposal: ["right-hand/SettingsCard.tsx", 'kind === "settings_proposal"'],
  workspace_action: ["right-hand/SettingsCard.tsx", 'kind === "workspace_action"'],
  stretch_paused: ["ai/StretchCard.tsx", "stretchCardOf(m.meta)"],
  usage_paused: ["ai/UsagePauseCard.tsx", "usagePauseCardOf(m.meta)"],
  autonomy_proposal: ["ai/CostlyProposalCard.tsx", "costlyProposalOf(m.meta)"],
  team_week: ["right-hand/TeamWeekCard.tsx", "teamWeekCardOf(m.meta)"],
  phone_call: ["chat/MessageRow.tsx", "<PhoneCallCard call={phoneCall} />"],
  ...Object.fromEntries(
    [
      "connect_ai",
      "connect_app",
      "sign_document",
      "invite_people",
      "install_skill",
      "update_skills",
      "approvals",
      "member_changes",
      "open_page",
      "person_limit",
      "calendar_proposal",
    ].map((kind): [string, [string, string]] => [kind, ["ai/OfferCard.tsx", `card.kind === "${kind}"`]]),
  ),
};

/** Cards the phone doesn't draw yet: their message shows its text alone. */
const MISSING = ["meeting"];

describe("an agent's cards on the phone", () => {
  test("every card the web draws has its place here", () => {
    const web = read("apps/web/src/components/ActionCard.tsx");
    const switchOf = web.slice(web.indexOf("export function ActionCard("), web.indexOf("const done = connectAiDone("));
    const kinds = [...switchOf.matchAll(/card\.kind === "([a-z_]+)"/g)].map((m) => m[1] ?? "");
    expect(kinds.length).toBeGreaterThan(15);
    // Connect an AI is the web's last case, with no check of its own.
    expect([...kinds, "connect_ai"].sort()).toEqual([...Object.keys(DRAWN), ...MISSING].sort());
  });

  test("each one is drawn where it says", () => {
    for (const [kind, [file, by]] of Object.entries(DRAWN))
      expect({ kind, drawn: phone(file).includes(by) }).toEqual({ kind, drawn: true });
  });
});

describe("Connect an AI's card", () => {
  const card = (params: Record<string, unknown>) => {
    const c = actionCardOf({ actionCard: { kind: "connect_ai", forUserId: "u1", params: { why: "x", ...params } } });
    if (c?.kind !== "connect_ai") throw new Error("no card");
    return c;
  };

  test("opens at its step, for every agent it names", () => {
    expect(connectAiRequest(card({ what: "chatgpt", agentIds: ["a", "b"] }))).toEqual({
      intent: "chatgpt",
      provider: undefined,
      agentIds: "a,b",
    });
    expect(connectAiRequest(card({ what: "api_key", provider: "openai", agentIds: ["a"] }))).toEqual({
      intent: "api_key",
      provider: "openai",
      agentId: "a",
    });
    expect(connectAiRequest(card({ agentIds: [] }))).toEqual({
      intent: undefined,
      provider: undefined,
      agentId: undefined,
    });
  });

  test("an account for all of them goes to the others on that computer, any other signs in one by one", () => {
    const at: Record<string, string> = { a: "m1", b: "m1", c: "m2" };
    const where = (id: string) => at[id];
    expect(sharesAccountWith({ shared: true }, "a", ["a", "b", "c", "d"], where)).toEqual(["b"]);
    expect(sharesAccountWith({ shared: false }, "a", ["b"], where)).toEqual([]);
    expect(sharesAccountWith({}, "a", ["b"], where)).toEqual([]);
    expect(sharesAccountWith(null, "a", ["b"], where)).toEqual([]);
    // With no computer known, nothing says the account reaches them.
    expect(sharesAccountWith({ shared: true }, "d", ["b", "e"], where)).toEqual([]);
  });
});
