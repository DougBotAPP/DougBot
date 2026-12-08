import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", "..", "src", path), "utf8");

test("Settings → Aprovações: the workspace's level for owners and administrators, with its ⓘ and how many keep their own", () => {
  const row = read("features/agents/ApprovalsLevelRow.tsx");
  expect(row).toContain(
    'hint={{ name: t("common.about", { label: title }), text: t("approvalsLevel.workspaceHelp") }}',
  );
  expect(row).toContain('t("approvalsLevel.ownAgents", { count: own })');
  expect(row).toContain(
    "set.mutate({ level: next, ...(reason ? { neverAskReason: reason } : {}) }, { onError: failed })",
  );
  // "Nunca perguntar" for the workspace always says why first (docs/adr/doug-0152-auditable-ai-governance.md).
  expect(row).toContain("needsNeverAskReason(next, { everyAgent: true }) ? await askNeverAskReason()");
  expect(row).toContain("disabled={set.isPending || !settings.data}");
  const general = read("features/settings/GeneralScreen.tsx");
  // It reaches private agents too, so the "Edit agents" key isn't enough (ADR 0085 addendum of 2026-11-17).
  expect(general).toMatch(/can\(org, "administrator"\) \? \(\s*<>\s*<WorkspaceApprovalsRow \/>/);
});

test("Mudar quando perguntar: in the approval sheet's Da próxima vez, not under Decisões' rows", () => {
  const when = read("features/approvals/when-asks.tsx");
  // Only for who decides it and manages its agent (who may set its level); the switch for every agent only for owners
  // and administrators, as the workspace's level.
  expect(when).toContain("changesWhenAsks(agent, approval)");
  expect(when).toMatch(/can\(org, "administrator"\)\s*\? \{ toggle: \{ label: t\("approvalsLevel\.everyAgent"\)/);
  // A choice approves nothing: it saves the level, then a toast with Desfazer.
  expect(when).not.toContain("useDecideApproval");
  expect(when).toContain(
    "{ agentId: agent.id, level: next, everyAgent, ...(reason ? { neverAskReason: reason } : {}) }",
  );
  expect(when).toContain("needsNeverAskReason(next, everyAgent ? { everyAgent: true } : agent)");
  expect(when).toContain('label: t("approvalsLevel.undo")');
  expect(when).toContain("undo.mutate({ before, everyAgent }");
  const sheet = read("features/approvals/ApprovalSheet.tsx");
  expect(sheet).toContain("(approveAlwaysOffered(a) || when.shown)");
  expect(sheet).toMatch(/label=\{t\("approvalsLevel\.whenAsks"\)\}[\s\S]*?menu[\s\S]*?onPress=\{when\.open\}/);
  // Decisões' rows are the redesign's (the `dec` mockup): one line under the title and one button; "Mudar quando
  // perguntar" lives in the request's sheet and on the agent's profile ("Pede seu ok").
  expect(read("features/activity/ActivityScreen.tsx")).not.toContain("<WhenAsksLink");
  // The conversation's cards, one request or several, have no "Mudar quando perguntar" link (ADR 0273, 2026-12-02 addendum):
  // it lives in the request's sheet and on the agent's profile.
  const cards = read("features/chat/cards.tsx");
  expect(cards).not.toContain("<WhenAsksLink");
  // The right hand's routine group, when one agent asked them all.
  expect(read("features/ai/OfferApprovals.tsx")).toContain("{oneAgent ? <WhenAsksLink approval={oneAgent} /> : null}");
  // The picker's switch starts off on every ask and tells the caller each change.
  const picker = read("features/shared/PickerSheet.tsx");
  expect(picker).toContain("setToggled(false);");
  expect(picker).toContain("ask.toggle?.onChange(on);");
});

test('"Nunca perguntar" asks for its written reason on the phone, at every place that sets it', async () => {
  // docs/adr/doug-0152-auditable-ai-governance.md: the server refuses "never" without a reason when none is stored.
  const { needsNeverAskReason } = await import("../../src/features/approvals/never-ask");
  expect(needsNeverAskReason("never", { everyAgent: true })).toBe(true);
  expect(needsNeverAskReason("never", { neverAskReasonSet: false })).toBe(true);
  expect(needsNeverAskReason("never", { neverAskReasonSet: true })).toBe(false);
  // An older server doesn't say: nothing asked.
  expect(needsNeverAskReason("never", {})).toBe(false);
  expect(needsNeverAskReason("risky", { everyAgent: true })).toBe(false);
  expect(read("features/agents/AgentSettingsScreen.tsx")).toContain(
    "needsNeverAskReason(next, agent) ? await askNeverAskReason() : undefined",
  );
  expect(read("providers/AppProviders.tsx")).toContain("<NeverAskReasonHost />");
});
