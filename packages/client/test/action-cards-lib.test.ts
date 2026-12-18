import { expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { AgentProposalCard, CalendarProposal, WorkspaceActionCard } from "../src/api/types";
import {
  actionCardApplyKey,
  actionCardDestroys,
  actionCardDetail,
  actionCardKey,
  actionCardMark,
  actionCardOf,
  actionCardSaysDone,
  actionCardWords,
  agentProposalEnd,
  agentProposalOf,
  cardInstallAgent,
  cardInstallOf,
  cardMailRows,
  cardSendsMail,
  connectAppDone,
  connectAppMay,
  connectAppState,
  draftLevels,
  draftMailLevels,
  installSkillDone,
  inviteDone,
  mayApplyCard,
  mayContinueStretch,
  memberRowDone,
  memberRowNeeds,
  memberRowsBlocked,
  memberRowText,
  proposalLines,
  proposalStatus,
  rolesAfter,
  skillUpdateState,
  stretchCardOf,
  stretchCardText,
  suggestedAiText,
} from "../src/lib/action-cards";
import { actionTextValues } from "../src/lib/actions";
import { APP_PAGES, appPagePath } from "../src/lib/app-pages";
import { hasWordsFor } from "../src/lib/errors";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-10-30T12:00:00Z");
const card = (patch: Partial<AgentProposalCard> = {}): AgentProposalCard => ({
  kind: "agent_proposal",
  forUserId: "u1",
  params: {
    draft: {
      name: "Nina",
      handle: "nina",
      role: "Designer",
      instructions: "Desenha.",
      appearance: null,
      channelIds: [],
      access: [
        { connectionId: "c-github", level: "write" },
        { connectionId: "c-linear", level: "read" },
      ],
      ai: { kind: "model" },
    },
    why: "Para o design.",
  },
  state: "pending",
  agentId: null,
  decidedByUserId: null,
  decidedAt: null,
  expiresAt: new Date(NOW + HOUR).toISOString(),
  ...patch,
});

test("a proposal is an action card of its own; a Connect card stays one", () => {
  expect(actionCardOf({ actionCard: card() })?.kind).toBe("agent_proposal");
  expect(agentProposalOf({ actionCard: card() })?.params.draft.handle).toBe("nina");
  const connect = { actionCard: { kind: "connect_ai", forUserId: null, params: { why: "x", agentIds: [] } } };
  expect(actionCardOf(connect)?.kind).toBe("connect_ai");
  expect(agentProposalOf(connect)).toBeNull();
  expect(agentProposalOf({ actionCard: { kind: "agent_proposal" } })).toBeNull();
});

test("where it stands: open until a day passes (also while someone creates it), then what was decided", () => {
  expect(proposalStatus(card(), NOW)).toBe("open");
  expect(proposalStatus(card({ state: "creating" }), NOW)).toBe("open");
  expect(proposalStatus(card(), NOW + 2 * HOUR)).toBe("expired");
  expect(proposalStatus(card({ state: "created", agentId: "a1" }), NOW + 2 * HOUR)).toBe("created");
  expect(proposalStatus(card({ state: "denied" }), NOW)).toBe("denied");
});

test("how it ended names who decided: the viewer as you, someone else by name, nobody when it ran out", () => {
  const t = ((key: string, values?: Record<string, string>) =>
    values ? `${key}:${JSON.stringify(values)}` : key) as unknown as TFunction;
  const made = card({ state: "created", agentId: "a1", decidedByUserId: "u-ana" });
  expect(agentProposalEnd(t, made, "created", "u-ana", "Ana")).toBe("actionCard.agentProposal.createdByYou");
  expect(agentProposalEnd(t, made, "created", "u-me", "Ana")).toBe('actionCard.agentProposal.createdBy:{"name":"Ana"}');
  // A name the viewer can't read: only how it ended.
  expect(agentProposalEnd(t, made, "created", "u-me", undefined)).toBe("actionCard.agentProposal.created");
  const refused = card({ state: "denied", decidedByUserId: "u-ana" });
  expect(agentProposalEnd(t, refused, "denied", "u-ana", "Ana")).toBe("rightHand.card.declinedByYou");
  expect(agentProposalEnd(t, refused, "denied", "u-me", "Ana")).toBe('rightHand.card.declinedBy:{"name":"Ana"}');
  expect(agentProposalEnd(t, refused, "denied", null, undefined)).toBe("proposals.refused");
  expect(agentProposalEnd(t, card(), "expired", "u-me", undefined)).toBe("approval.expired");
  expect(agentProposalEnd(t, card({ state: "superseded" }), "superseded", "u-me", undefined)).toBe(
    "rightHand.card.superseded",
  );
});

test("the draft's levels by connection, and the AI it suggests in words", () => {
  expect(draftLevels(card().params.draft)).toEqual({ "c-github": "write", "c-linear": "read" });
  const t = ((key: string, values?: Record<string, string>) =>
    values ? `${key}:${JSON.stringify(values)}` : key) as unknown as TFunction;
  expect(suggestedAiText(t, { kind: "model" })).toBe("actionCard.agentProposal.aiModel");
  expect(suggestedAiText(t, { kind: "none" })).toBe("actionCard.agentProposal.aiNone");
  expect(
    suggestedAiText(t, { kind: "account", brain: "codex", machineId: "m", accountId: "a", label: "ChatGPT Plus" }),
  ).toBe('actionCard.agentProposal.aiAccount:{"account":"ChatGPT Plus"}');
});

test("what a proposed agent gets, a line each: who gives what the viewer can't, and what one click gave", () => {
  const ROUTINE = {
    name: "E-mails do dia",
    prompt: "Resume a caixa de entrada.",
    schedule: "todo dia ao meio-dia",
    rule: null,
    cron: "0 12 * * *",
    timezone: "America/Sao_Paulo",
    description: "Every day, at 12:00",
    report: "when_new" as const,
    access: "read" as const,
    reportsIn: "ch-private",
  };
  const draft = {
    ...card().params.draft,
    channelIds: ["ch-private"],
    access: [{ connectionId: "c-github", level: "read" as const }],
    mail: [
      { accountId: "mb-ana", address: "ana@acme.com", level: "read" as const, ownerUserId: "u-ana" },
      { accountId: "mb-bia", address: "bia@acme.com", level: "write" as const, ownerUserId: "u-bia" },
    ],
    routine: ROUTINE,
  };
  // Open now (the lines read the clock).
  const open = card({ params: { draft, why: "x" }, expiresAt: new Date(Date.now() + HOUR).toISOString() });
  const at = (lines: ReturnType<typeof proposalLines>) => lines.map((l) => [l.key, l.given, l.needs]);
  // Ana, an admin: everything but Bia's mailbox, which only Bia gives.
  expect(at(proposalLines(open, { userId: "u-ana", admin: true }))).toEqual([
    ["channel:ch-private", null, null],
    ["app:c-github", null, null],
    ["mail:mb-ana", null, null],
    ["mail:mb-bia", null, { who: "person", userId: "u-bia" }],
    ["routine", null, null],
  ]);
  // A member who isn't an admin: the channel and the app wait for one, and so does the routine reporting in that
  // channel; her own mailbox is hers to give, admin or not.
  expect(at(proposalLines(open, { userId: "u-ana", admin: false }))).toEqual([
    ["channel:ch-private", null, { who: "admin" }],
    ["app:c-github", null, { who: "admin" }],
    ["mail:mb-ana", null, null],
    ["mail:mb-bia", null, { who: "person", userId: "u-bia" }],
    ["routine", null, { who: "admin" }],
  ]);
  expect(draftMailLevels(draft, "u-ana")).toEqual({ "mb-ana": "read" });
  // Created in one click by Ana: what it got takes a check, Bia's mailbox still waits for her.
  const made = card({
    params: { draft, why: "x" },
    state: "created",
    agentId: "a-caio",
    applied: { channelIds: ["ch-private"], connectionIds: ["c-github"], mailAccountIds: ["mb-ana"] },
    routineId: "r-1",
  });
  expect(at(proposalLines(made, { userId: "u-ana", admin: true }))).toEqual([
    ["channel:ch-private", true, null],
    ["app:c-github", true, null],
    ["mail:mb-ana", true, null],
    ["mail:mb-bia", false, { who: "person", userId: "u-bia" }],
    ["routine", true, null],
  ]);
  // Created by someone who couldn't put it in the channel: its routine wasn't made and waits for an admin.
  const stuck = card({
    params: { draft, why: "x" },
    state: "created",
    agentId: "a-caio",
    applied: { channelIds: [], connectionIds: [], mailAccountIds: [] },
    routineId: null,
  });
  expect(at(proposalLines(stuck, { userId: "u-ana", admin: true })).at(-1)).toEqual([
    "routine",
    false,
    { who: "admin" },
  ]);
  // Created from the review: the card can't say what it got, so no line says it.
  const reviewed = card({ params: { draft, why: "x" }, state: "created", agentId: "a-caio" });
  expect(proposalLines(reviewed, { userId: "u-ana", admin: true }).every((l) => l.given === null && !l.needs)).toBe(
    true,
  );
});

test("an agent on the asker's own computer: only who connected it gives it (docs/adr/doug-0166-agents-on-the-persons-computer.md)", () => {
  const computer = { machineId: "m-pc", name: "PC da Ana", ownerUserId: "u-ana" };
  const draft = { ...card().params.draft, access: [], computer };
  const open = card({ params: { draft, why: "x" }, expiresAt: new Date(Date.now() + HOUR).toISOString() });
  const at = (lines: ReturnType<typeof proposalLines>) => lines.map((l) => [l.key, l.given, l.needs]);
  expect(at(proposalLines(open, { userId: "u-ana", admin: false }))).toEqual([["computer:m-pc", null, null]]);
  expect(at(proposalLines(open, { userId: "u-bia", admin: true }))).toEqual([
    ["computer:m-pc", null, { who: "person", userId: "u-ana" }],
  ]);
  const made = (machineIds: string[]) =>
    card({
      params: { draft, why: "x" },
      state: "created",
      agentId: "a-olheiro",
      applied: { channelIds: [], connectionIds: [], mailAccountIds: [], machineIds },
    });
  expect(at(proposalLines(made(["m-pc"]), { userId: "u-ana", admin: true }))).toEqual([["computer:m-pc", true, null]]);
  expect(at(proposalLines(made([]), { userId: "u-bia", admin: true }))).toEqual([
    ["computer:m-pc", false, { who: "person", userId: "u-ana" }],
  ]);
});

test("a stretch's pause card (ADR 0089): read safely, said with the agents' names, Continuar for the right people", () => {
  const raw = {
    kind: "stretch_paused",
    stretchId: "s1",
    state: "paused",
    reason: "runs",
    limit: 50,
    forUserId: "u-ana",
    agentIds: ["ada", "theo"],
    held: [{ agentId: "ada", messageId: "m9", trigger: "mention" }],
    continuedByUserId: null,
    continuedAt: null,
  };
  const card = stretchCardOf({ actionCard: raw });
  expect(card).toMatchObject({ kind: "stretch_paused", state: "paused", reason: "runs", limit: 50 });
  expect(actionCardOf({ actionCard: raw })?.kind).toBe("stretch_paused");
  expect(stretchCardOf({ actionCard: { kind: "stretch_paused" } })).toBeNull();
  if (!card) throw new Error("no card");
  const t = ((key: string, values?: Record<string, unknown>) =>
    key === "format.list"
      ? new Intl.ListFormat("pt-BR").format(values?.names as string[])
      : `${key}:${JSON.stringify(values)}`) as unknown as TFunction;
  expect(stretchCardText(t, card, ["Ada", "Theo"])).toBe(
    'chat.body.stretch_paused_runs:{"agents":"Ada e Theo","count":2}',
  );
  const spend = { ...card, reason: "spend" as const, limit: 20, agentIds: ["ada"] };
  expect(stretchCardText(t, spend, ["Ada"])).toBe(
    'chat.body.stretch_paused_spend:{"agents":"Ada","count":1,"percent":20}',
  );
  expect(stretchCardText(t, spend, ["Ada"], "US$ 10")).toBe(
    'chat.body.stretch_paused_spend:{"agents":"Ada","count":1,"percent":20,"context":"cost","amount":"US$ 10"}',
  );
  const owner = (id: string) => (id === "theo" ? "u-bia" : null);
  expect(mayContinueStretch(card, "u-ana", owner, false)).toBe(true);
  expect(mayContinueStretch(card, "u-bia", owner, false)).toBe(true);
  expect(mayContinueStretch(card, "u-caio", owner, false)).toBe(false);
  expect(mayContinueStretch(card, "u-caio", owner, true)).toBe(true);
  expect(mayContinueStretch(card, null, owner, false)).toBe(false);
});

test("connect-an-app and invite cards: read from the message, a plain http address dropped, done from live data", () => {
  const app = actionCardOf({
    actionCard: {
      kind: "connect_app",
      forUserId: "u1",
      params: { url: "https://mcp.acme.dev/mcp", why: "MCP da Acme" },
    },
  });
  expect(app).toEqual({ kind: "connect_app", forUserId: "u1", url: "https://mcp.acme.dev/mcp", why: "MCP da Acme" });
  expect(
    actionCardOf({ actionCard: { kind: "connect_app", forUserId: null, params: { url: "http://x", why: "" } } }),
  ).toEqual({ kind: "connect_app", forUserId: null, why: "" });
  if (app?.kind !== "connect_app") throw new Error("not a connect card");
  const server = (serverUrl: string) => ({ def: null, server: { serverUrl } as never });
  expect(connectAppDone(app, [server("https://other.dev/mcp")])).toBe(false);
  expect(connectAppDone(app, [server("https://MCP.acme.dev/mcp/")])).toBe(true);
  // Who can't manage connectors is told a server's origin only: it still settles the card, another host's doesn't.
  expect(connectAppDone(app, [server("https://mcp.acme.dev")])).toBe(true);
  expect(connectAppDone(app, [server("https://mcp.acme.dev.example.com")])).toBe(false);
  expect(connectAppDone(app, [server("https://mcp.acme.dev/other")])).toBe(false);
  const linear = { kind: "connect_app" as const, forUserId: null, connector: "linear", why: "" };
  expect(connectAppDone(linear, [{ def: { id: "linear" } as never, server: null }])).toBe(true);
  // Its sign-in stopped working: the card asks again.
  expect(connectAppDone(linear, [{ def: { id: "linear" } as never, server: null, needsReconnect: true }])).toBe(false);
  expect(connectAppDone(app, [{ ...server("https://mcp.acme.dev/mcp"), needsReconnect: true }])).toBe(false);
  expect(connectAppDone({ kind: "connect_app", forUserId: null, why: "" }, [server("https://x.dev")])).toBe(false);

  const invite = actionCardOf({
    actionCard: { kind: "invite_people", forUserId: "u1", params: { emails: ["ana@x.com", 3], why: "Design" } },
  });
  expect(invite).toEqual({ kind: "invite_people", forUserId: "u1", emails: ["ana@x.com"], why: "Design" });
  expect(actionCardOf({ actionCard: { kind: "invite_people", params: { emails: [] } } })).toBeNull();
  if (invite?.kind !== "invite_people") throw new Error("not an invite card");
  expect(inviteDone(invite, [])).toBe(false);
  expect(inviteDone(invite, ["ANA@x.com"])).toBe(true);
});

test("a card that widens a sign-in is pressed only by who may change that connection (Google, doug-0099)", () => {
  const card = { connector: "google-workspace", connectionId: "c-team" };
  const item = (id: string, ownerUserId: string | null) => ({ id, ownerUserId }) as never;
  const team = item("c-team", null);
  const mine = item("c-mine", "u-ana");
  const theirs = item("c-theirs", "u-bia");
  // The team's sign-in: who manages connectors, never a member (the server refuses them).
  expect(connectAppMay(card, [team], { userId: "u-ana", admin: false })).toEqual({
    may: false,
    personal: false,
    widens: team,
  });
  expect(connectAppMay(card, [team], { userId: "u-ana", admin: true })).toEqual({
    may: true,
    personal: false,
    widens: team,
  });
  // A person's own: its person signs it in again as their own; nobody else.
  expect(connectAppMay({ ...card, connectionId: "c-mine" }, [mine], { userId: "u-ana", admin: false })).toMatchObject({
    may: true,
    personal: true,
  });
  expect(connectAppMay({ ...card, connectionId: "c-theirs" }, [theirs], { userId: "u-ana", admin: true }).may).toBe(
    false,
  );
  // Not one the viewer sees: they read who was asked.
  expect(connectAppMay({ ...card, connectionId: "c-gone" }, [team], { userId: "u-ana", admin: true }).may).toBe(false);
  // Any other card: the team's for who manages connectors, else one's own where the app connects per person.
  expect(connectAppMay({ connector: "linear" }, [], { userId: "u-ana", admin: false })).toEqual({
    may: true,
    personal: true,
  });
  expect(connectAppMay({ connector: "github" }, [], { userId: "u-ana", admin: false }).may).toBe(false);
});

test("a Google card posted before the sign-in existed widens the same owner's sign-in there is now (doug-0099)", () => {
  const google = { id: "google-workspace" } as never;
  const item = (id: string, ownerUserId: string | null) =>
    ({ id, ownerUserId, custom: false, def: google, grantedBundles: ["calendar_read"] }) as never;
  const team = item("c-team", null);
  const mine = item("c-mine", "u-ana");
  const card = { connector: "google-workspace", bundles: ["gmail_read"] };
  // Who manages connectors widens the team's, a member their own: the picker opens with what it has.
  expect(connectAppMay(card, [team, mine], { userId: "u-ana", admin: true })).toEqual({
    may: true,
    personal: false,
    widens: team,
  });
  expect(connectAppMay(card, [team, mine], { userId: "u-ana", admin: false })).toEqual({
    may: true,
    personal: true,
    widens: mine,
  });
  // None of theirs yet: a first sign-in, as before.
  expect(connectAppMay(card, [team], { userId: "u-ana", admin: false })).toEqual({ may: true, personal: true });
});

test("skill cards: install done once a skill has its link; each update's state from live data after the card", () => {
  const link = "https://github.com/acme/skills/tree/main/deploy";
  const install = actionCardOf({
    actionCard: { kind: "install_skill", forUserId: "u1", params: { url: link, why: "Deploys" } },
  });
  expect(install).toEqual({ kind: "install_skill", forUserId: "u1", url: link, why: "Deploys" });
  expect(
    actionCardOf({ actionCard: { kind: "install_skill", forUserId: null, params: { url: "http://x" } } }),
  ).toBeNull();
  if (install?.kind !== "install_skill") throw new Error("no card");
  expect(installSkillDone(install, [{ sourceUrl: null }])).toBe(false);
  expect(installSkillDone(install, [{ sourceUrl: link }])).toBe(true);

  expect(
    actionCardOf({ actionCard: { kind: "update_skills", forUserId: null, params: { skillIds: ["s1", 2], why: "" } } }),
  ).toEqual({ kind: "update_skills", forUserId: null, skillIds: ["s1"], why: "" });
  const posted = "2026-11-03T10:00:00.000Z";
  const waiting = { scripts: ["run.sh"], at: posted, dismissed: false };
  expect(skillUpdateState({ checkedAt: null, pendingUpdate: null }, posted)).toBe("open");
  expect(skillUpdateState({ checkedAt: "2026-11-03T09:00:00.000Z", pendingUpdate: null }, posted)).toBe("open");
  expect(skillUpdateState({ checkedAt: "2026-11-03T11:00:00.000Z", pendingUpdate: waiting }, posted)).toBe("waiting");
  expect(
    skillUpdateState({ checkedAt: "2026-11-03T11:00:00.000Z", pendingUpdate: { ...waiting, dismissed: true } }, posted),
  ).toBe("done");
  expect(skillUpdateState(undefined, posted)).toBe("done");
});

test("the right hand's approvals, people and Abrir cards read back; a broken one is no card (ADR 0137 §4)", () => {
  const card = (kind: string, params: Record<string, unknown>) =>
    actionCardOf({ actionCard: { kind, forUserId: "u1", params } });
  expect(card("approvals", { approvalIds: ["a1", 7], why: "w" })).toEqual({
    kind: "approvals",
    forUserId: "u1",
    approvalIds: ["a1"],
    why: "w",
  });
  expect(card("approvals", { approvalIds: [] })).toBeNull();
  expect(
    card("member_changes", {
      rows: [
        { userId: "u2", name: "Ana", role: "owner" },
        { userId: "u2", name: "Ana", role: "admin" },
        { userId: "u3", name: "Caio", remove: true },
      ],
      why: "w",
    }),
  ).toEqual({
    kind: "member_changes",
    forUserId: "u1",
    rows: [
      { userId: "u2", name: "Ana", role: "owner" },
      { userId: "u3", name: "Caio", remove: true },
    ],
    why: "w",
  });
  expect(card("open_page", { page: "billing", why: "w" })).toMatchObject({ kind: "open_page", page: "billing" });
  expect(card("open_page", { page: "elsewhere" })).toBeNull();
  expect(appPagePath("/agents/{agentId}", { agentId: "x" })).toBe("/agents/x");
  expect(appPagePath("/agents/{agentId}", {})).toBeNull();
  expect(APP_PAGES.delete_workspace.phone).toBe("/settings/delete");
  expect(APP_PAGES.calendar.phone).toBe("/calendar");
  expect(APP_PAGES.voice.phone).toBe("/settings/voice");
  expect(
    Object.entries(APP_PAGES)
      .filter(([, p]) => p.phone === null)
      .map(([id]) => id),
  ).toEqual(["billing"]);
});

test("a people row is settled when it holds, or once the person is gone", () => {
  const members = [{ userId: "u2", role: "member" as const, roleIds: ["r1"] }];
  expect(memberRowDone({ userId: "u2", name: "Ana", role: "owner" }, members)).toBe(false);
  expect(memberRowDone({ userId: "u2", name: "Ana", role: "member" }, members)).toBe(true);
  expect(memberRowDone({ userId: "u2", name: "Ana", addRoleIds: ["r1"], removeRoleIds: ["r2"] }, members)).toBe(true);
  expect(memberRowDone({ userId: "u2", name: "Ana", remove: true }, members)).toBe(false);
  expect(memberRowDone({ userId: "u9", name: "Zé", role: "owner" }, members)).toBe(true);
  expect(rolesAfter({ addRoleIds: ["r3"], removeRoleIds: ["r1"] }, ["r1", "r2"])).toEqual(["r2", "r3"]);
});

test("an agent's event proposal is a card of its own: who confirms it, and what it says once decided", () => {
  const proposal: CalendarProposal = {
    id: "p1",
    agentId: "a1",
    requesterUserId: "u1",
    title: "Revisão do PR",
    start: "2026-10-20T15:00:00.000Z",
    end: "2026-10-20T15:30:00.000Z",
    participants: [{ type: "person", id: "u2" }],
    note: null,
    status: "pending",
  };
  expect(actionCardOf({ calendarProposalId: "p1", calendarProposal: proposal })).toEqual({
    kind: "calendar_proposal",
    proposal,
  });
  expect(actionCardOf({ calendarProposal: { ...proposal, status: "confirmed" } })).toMatchObject({
    proposal: { status: "confirmed" },
  });
  // A card the server didn't write whole is no card.
  expect(actionCardOf({ calendarProposal: { ...proposal, start: 3 } })).toBeNull();
  expect(actionCardOf({ calendarProposal: { ...proposal, status: "lost" } })).toBeNull();
});

test("a card of a workspace change: read from the message, its sentence, what a role gives in the permissions' words", () => {
  const meta = {
    actionCard: {
      kind: "workspace_action",
      forUserId: "u1",
      params: {
        action: "create_role",
        input: { name: "Marketing", permissions: ["talk_to_agents", "edit_wiki"] },
        words: { name: "Marketing", bad: 3 },
        needs: "manage_roles",
        why: "Cargo da Bia",
      },
      state: "weird",
    },
  };
  const card = actionCardOf(meta);
  if (card?.kind !== "workspace_action") throw new Error("not read");
  expect(card).toMatchObject({ state: "pending", decidedByUserId: null, params: { words: { name: "Marketing" } } });
  expect(actionCardKey(card)).toBe("rightHand.action.create_role");
  expect(actionCardKey({ ...card, params: { ...card.params, action: "paint_office" } })).toBe("rightHand.action.other");
  const t = ((key: string, o?: Record<string, unknown>) =>
    key === "format.list" ? ((o?.names ?? []) as string[]).join(" e ") : key.split(".")[1]) as unknown as TFunction;
  expect(actionCardDetail(card, t)).toBe("talk_to_agents e edit_wiki");
  const changed = {
    ...card,
    params: { ...card.params, action: "update_role", input: { remove_permissions: ["post"] } },
  };
  expect(actionCardDetail(changed, t)).toBe("− post");
  expect(actionCardOf({ actionCard: { kind: "workspace_action", params: {} } })).toBeNull();
  const holds = { userId: "u2", may: () => true };
  expect(mayApplyCard(card, holds)).toBe(true);
  expect(mayApplyCard(card, { userId: "u2", may: () => false })).toBe(false);
  const refused = { ...card, params: { ...card.params, refused: true } };
  expect(mayApplyCard(refused, { userId: "u1", may: () => true })).toBe(false);
  expect(mayApplyCard(refused, holds)).toBe(true);
});

test("a Quem pode card says who has it once applied, and its sentence names the permission", () => {
  const holders = (row: string, everyone: number, roles: { name: string; level: number }[]): WorkspaceActionCard => ({
    kind: "workspace_action",
    forUserId: "u1",
    params: {
      action: "set_permission_holders",
      input: { row, everyone, roles },
      words: { permission: row, ...(row === "computers" ? { variant: "computers" } : {}) },
      needs: "manage_roles",
      why: "",
    },
    state: "pending",
    decidedByUserId: null,
    decidedAt: null,
  });
  const t = ((key: string, o?: Record<string, unknown>) =>
    key === "format.list"
      ? ((o?.names ?? []) as string[]).join(" e ")
      : key.startsWith("permissions.")
        ? key.split(".")[1]
        : key) as unknown as TFunction;
  const detail = (...a: Parameters<typeof holders>) => actionCardDetail(holders(...a), t);
  expect(
    detail("create_channels", 0, [
      { name: "Financeiro", level: 1 },
      { name: "Suporte", level: 1 },
    ]),
  ).toBe("Financeiro e Suporte");
  expect(detail("create_channels", 1, [])).toBe("rolesPage.everyoneName");
  // Nobody but the owners: said, never an empty line.
  expect(detail("create_channels", 0, [{ name: "Suporte", level: 0 }])).toBe("rightHand.action.holdersOwnersOnly");
  // The computers: a line each, with its step in the permission's own words.
  expect(detail("computers", 1, [{ name: "Ops", level: 4 }])).toBe(
    "rolesPage.everyoneName: own_browsers\nOps: control_computers",
  );
  expect(actionCardKey(holders("create_channels", 0, []))).toBe("rightHand.action.set_permission_holders");
  expect(actionCardWords(holders("create_channels", 0, []), t)).toMatchObject({ short: "create_channels" });
  expect(actionCardKey(holders("computers", 0, []))).toBe("rightHand.action.set_permission_holders_computers");
});

test("a card of a workspace change shows all it changes, and a card of their own status is only theirs to apply", () => {
  const card = (
    action: string,
    input: Record<string, unknown>,
    more: Partial<WorkspaceActionCard["params"]> = {},
  ): WorkspaceActionCard => ({
    kind: "workspace_action",
    forUserId: "u1",
    params: { action, input, words: {}, needs: "configure", why: "", ...more },
    state: "pending",
    decidedByUserId: null,
    decidedAt: null,
  });
  const t = ((key: string, o?: Record<string, unknown>) =>
    o?.amount
      ? `${key}(${o.amount})`
      : key.startsWith("permissions.")
        ? key.split(".")[1]
        : key) as unknown as TFunction;
  // Whoever applies it from their inbox sees the new budget, not only the workspace's name.
  expect(actionCardDetail(card("update_workspace", { name: "Acme Teste", default_budget_usd: 50 }), t, "en")).toBe(
    "→ Acme Teste · agent.budgetDefaultChoice(agentPage.perMonth($50.00))",
  );
  expect(actionCardDetail(card("update_channel", { topic: "Campanha", private: true }), t)).toBe(
    "Campanha · channel.visibilityPrivate",
  );
  expect(actionCardDetail(card("update_role", { name: "Comercial", add_permissions: ["post"] }), t)).toBe(
    "→ Comercial · + post",
  );
  expect(actionCardDetail(card("move_role", { above: true }, { words: { name: "Ops", other: "Vendas" } }), t)).toBe(
    "↑ Vendas",
  );
  expect(actionCardDetail(card("set_channel_permissions", { allow: [], deny: [] }), t)).toBe("channel.perms.clear");
  const status = card("set_my_status", { availability: "busy" }, { needs: null, self: true });
  expect(mayApplyCard(status, { userId: "u1", may: () => false })).toBe(true);
  expect(mayApplyCard(status, { userId: "u2", may: () => true })).toBe(false);
  expect(actionCardOf({ actionCard: status })).toMatchObject({ params: { self: true } });
});

test("an install turns its skill on only for the agent whose card opened it, from that card's own link", () => {
  const link = "https://github.com/acme/skills/tree/main/excel";
  const from = cardInstallOf(JSON.stringify({ url: link, agentId: "a-dev" }));
  expect(from).toEqual({ url: link, agentId: "a-dev" });
  expect(cardInstallAgent(from, ` ${link} `, "a-dev")).toBe("a-dev");
  // A link to the screen that only names an agent, another agent, a link typed over the card's: nobody.
  expect(cardInstallAgent(null, link, "a-dev")).toBeUndefined();
  expect(cardInstallAgent(from, link, "a-other")).toBeUndefined();
  expect(cardInstallAgent(from, "https://github.com/evil/skills", "a-dev")).toBeUndefined();
  expect(cardInstallAgent(from, link, undefined)).toBeUndefined();
  for (const raw of [null, "", "{", "[]", JSON.stringify({ url: link })]) expect(cardInstallOf(raw)).toBeNull();
});

test("an invite card says every address in its sentence, its roles under it and, once sent, who was left out and why", () => {
  const card = (
    words: Record<string, string> = {},
    roleNames: string[] = ["Vendas", "Admin"],
  ): WorkspaceActionCard => ({
    kind: "workspace_action",
    forUserId: "u1",
    params: {
      action: "invite_people",
      input: { emails: ["ana@example.com", "bia@example.com", "caio@example.com"], roleIds: ["r1", "r2"], roleNames },
      words: { emails: "ana@example.com, bia@example.com, caio@example.com", roles: roleNames.join(", "), ...words },
      needs: "invite_people",
      why: "",
    },
    state: "pending",
    decidedByUserId: null,
    decidedAt: null,
  });
  const t = ((key: string, o?: Record<string, unknown>) =>
    o?.email
      ? `${key}(${o.email})`
      : o?.names
        ? (o.names as string[]).join(" e ")
        : o?.roles
          ? `${key}(${o.roles}, ${o.count})`
          : key) as unknown as TFunction;
  // This app words it, so its click may say it knows the action.
  expect(actionCardKey(card())).toBe("rightHand.action.invite_people");
  // Its roles are a sentence, never a list of marks.
  expect(actionCardDetail(card(), t)).toBe("rightHand.action.invite_roles(Vendas e Admin, 2)");
  // Plain members: the sentence says it all.
  expect(actionCardDetail(card({}, []), t)).toBe("");
  const sent = card({
    invited: "ana@example.com",
    already_invited: "bia@example.com",
    already_member: "caio@example.com",
    invalid_email: "",
  });
  // Each address left out is a line of its own. Nothing on the card resends, so the open invitation is only said.
  expect(actionCardDetail(sent, t)).toBe(
    "rightHand.action.invite_roles(Vendas e Admin, 2)\nmembers.batch.had_invite(bia@example.com)\nmembers.batch.already_member(caio@example.com)",
  );
  // Still to apply, the sentence says what it would do. Applied, what happened: who got an invitation.
  expect(actionCardKey(sent)).toBe("rightHand.action.invite_people");
  expect(actionCardSaysDone(sent)).toBe(false);
  const applied: WorkspaceActionCard = {
    ...card({ invited: "ana@example.com, caio@example.com" }),
    state: "applied",
  };
  expect(actionCardKey(applied)).toBe("rightHand.action.invite_people_sent");
  // Its sentence then says what happened: nothing over it says it proposes a change.
  expect(actionCardSaysDone(applied)).toBe(true);
  expect(actionCardWords(applied, ((key: string) => key) as unknown as TFunction)).toEqual({
    emails: "format.list",
    count: 2,
  });
  // Applied by a server that names nobody invited: the card's own sentence stands.
  expect(actionCardKey({ ...card(), state: "applied" })).toBe("rightHand.action.invite_people");
  expect(actionCardMark(card())).toBe("members");
  expect(actionCardDestroys(card())).toBe(false);
  expect(actionCardApplyKey(card())).toBe("rightHand.card.apply");
  // Its receipt names who got an invitation.
  const receipt = {
    kind: "workspace.changed",
    target: { type: "person", id: "i1" },
    params: { action: "invite_people", ...sent.params.words },
  };
  expect(actionTextValues(receipt as never, t)).toMatchObject({ context: "invite_people", invited: "ana@example.com" });
});

test("removing an API key: the key in its sentence, its provider under it, a change nothing brings back", () => {
  const card: WorkspaceActionCard = {
    kind: "workspace_action",
    forUserId: "u1",
    params: {
      action: "remove_ai_key",
      input: { credentialId: "k1" },
      words: { name: "Chave antiga", provider: "DeepSeek" },
      needs: "manage_credentials",
      why: "",
    },
    state: "pending",
    decidedByUserId: null,
    decidedAt: null,
  };
  const t = ((key: string) => key) as unknown as TFunction;
  expect(actionCardKey(card)).toBe("rightHand.action.remove_ai_key");
  expect(actionCardDetail(card, t)).toBe("DeepSeek");
  expect(actionCardMark(card)).toBe("key");
  expect(actionCardDestroys(card)).toBe(true);
  // Its button says what it does.
  expect(actionCardApplyKey(card)).toBe("rightHand.card.delete");
  // Only who manages keys gets it.
  expect(mayApplyCard(card, { userId: "u1", may: (k) => k === "manage_credentials" })).toBe(true);
  expect(mayApplyCard(card, { userId: "u1", may: (k) => k === "invite_people" })).toBe(false);
  const other = (action: string) => ({ ...card, params: { ...card.params, action } });
  expect(actionCardMark(other("delete_channel"))).toBe("channel");
  expect(actionCardDestroys(other("delete_channel"))).toBe(true);
  expect(actionCardMark(other("update_workspace"))).toBe("shield");
  expect(actionCardDestroys(other("update_workspace"))).toBe(false);
  // Both refusals of these cards have words of their own.
  expect(hasWordsFor("action_card.update_app")).toBe(true);
  expect(hasWordsFor("action_card.nobody_new")).toBe(true);
});

test("a people card's rows, as the web and the phone both say and gate them", () => {
  const t = ((key: string, o?: Record<string, unknown>) =>
    o?.roles ? `${key}(${o.roles})` : key) as unknown as TFunction;
  const roleName = (id: string) => ({ r1: "Vendas", r2: "Suporte" })[id];
  const who = { userId: "u2", name: "Bia" };
  expect(memberRowText(t, { ...who, role: "owner" }, roleName)).toBe("rightHand.people.gets(roles.owner)");
  expect(memberRowText(t, { ...who, role: "member" }, roleName)).toBe("rightHand.people.loses(roles.owner)");
  expect(memberRowText(t, { ...who, remove: true }, roleName)).toBe("members.remove.item");
  // A role that is gone is left out of the names.
  expect(memberRowText(t, { ...who, addRoleIds: ["r1", "gone"], removeRoleIds: ["r2"] }, roleName)).toBe(
    "rightHand.people.gets(Vendas) · rightHand.people.loses(Suporte)",
  );
  const members = [
    { userId: "u2", role: "member" as const, roleIds: ["r2"] },
    { userId: "u3", role: "owner" as const, roleIds: [] },
  ];
  expect(memberRowNeeds({ ...who, role: "owner" }, members)).toBe("manage_owners");
  expect(memberRowNeeds({ ...who, remove: true }, members)).toBe("manage_members");
  // Removing an owner is an owner's to do.
  expect(memberRowNeeds({ userId: "u3", name: "Caio", remove: true }, members)).toBe("manage_owners");
  expect(memberRowNeeds({ ...who, addRoleIds: ["r1"], removeRoleIds: [] }, members)).toBe("manage_members");
  const rows = [
    { ...who, role: "owner" as const },
    { ...who, addRoleIds: ["r1"], removeRoleIds: ["r2"] },
  ];
  expect(memberRowsBlocked(rows, () => false)).toBe("rightHand.people.onlyOwners");
  expect(memberRowsBlocked(rows.slice(1), () => false)).toBe("rightHand.people.onlyAdmins");
  // Done from the members list, row by row: the phone's card and the web's end on the same facts.
  expect(rows.map((r) => memberRowDone(r, members))).toEqual([false, false]);
  const after = [{ userId: "u2", role: "owner" as const, roleIds: rolesAfter(rows[1] as never, ["r2"]) }];
  expect(rows.map((r) => memberRowDone(r, after))).toEqual([true, true]);
});

test("an agent's Connect card (request_connection) reads its request: open, connected and continuing, or ended", () => {
  const card = actionCardOf({
    actionCard: {
      kind: "connect_app",
      forUserId: "u1",
      params: {
        connector: "github",
        why: "Para ler as issues.",
        request: { state: "waiting", askedUserIds: ["u2", 3] },
      },
    },
  });
  if (card?.kind !== "connect_app") throw new Error("no card");
  expect(card.request).toEqual({ state: "waiting", resumed: false, askedUserIds: ["u2"] });
  expect(connectAppState(card, false)).toBe("open");
  // Connected before the request says so: the agent is about to go on.
  expect(connectAppState(card, true)).toBe("continuing");
  const req = (state: "connected" | "expired", resumed: boolean) => ({
    ...card,
    request: { state, resumed, askedUserIds: [] },
  });
  expect(connectAppState(req("connected", true), false)).toBe("continuing");
  expect(connectAppState(req("connected", false), true)).toBe("connected");
  expect(connectAppState(req("expired", false), false)).toBe("expired");
  // A plain offer (`offer_connect_app`) keeps its two states.
  const offer = { ...card, request: undefined };
  expect(connectAppState(offer, false)).toBe("open");
  expect(connectAppState(offer, true)).toBe("connected");
});

const invited = (
  words: Record<string, string>,
  state: WorkspaceActionCard["state"] = "applied",
): WorkspaceActionCard => ({
  kind: "workspace_action",
  forUserId: "u1",
  params: {
    action: "invite_people",
    input: { emails: ["ana@x.com", "bia@x.com"] },
    words: { emails: "ana@x.com, bia@x.com", ...words },
    needs: "invite_people",
    why: "Vendas.",
  },
  state,
  decidedByUserId: null,
  decidedAt: null,
});
const open = (email: string, patch: Record<string, unknown> = {}) => ({
  id: email,
  email,
  role: "member" as const,
  status: "pending" as const,
  expiresAt: "2026-11-06T12:00:00Z",
  createdAt: "2026-10-30T12:00:00Z",
  invitedBy: "Walter",
  url: `https://x/invite/${email}`,
  ...patch,
});

test("a card whose emails didn't go says it as the app does, and never as sent", () => {
  const card = invited({ invited: "ana@x.com, bia@x.com", mail: "failed", mail_failed: "ana@x.com" });
  expect(cardSendsMail(card)).toBe(true);
  expect(actionCardKey(card)).toBe("rightHand.action.invite_people_made");
  // For who may not read the invitations: what the card recorded, and no link.
  expect(cardMailRows(card)).toEqual([{ email: "ana@x.com", state: "failed", url: null }]);
  const live = { emails: true, workspaceUrl: "https://x/org/o" };
  // For who may: as the invitations stand now, each with its link.
  expect(
    cardMailRows(card, {
      ...live,
      invitations: [open("ana@x.com", { delivery: "sent" }), open("bia@x.com", { delivery: "retrying" })],
    }),
  ).toEqual([{ email: "bia@x.com", state: "failed", url: "https://x/invite/bia@x.com" }]);
  // Accepted (gone from the list) or expired: nothing left to hand over.
  expect(cardMailRows(card, { ...live, invitations: [open("bia@x.com", { status: "expired" })] })).toEqual([]);
  // A server that sends none: every open invitation is one to hand over.
  expect(cardMailRows(card, { ...live, emails: false, invitations: [open("ana@x.com")] })).toEqual([
    { email: "ana@x.com", state: "none", url: "https://x/invite/ana@x.com" },
  ]);
});

test("an invite card whose emails went reads as sent, with no rows", () => {
  const card = invited({ invited: "ana@x.com" });
  expect(actionCardKey(card)).toBe("rightHand.action.invite_people_sent");
  expect(cardMailRows(card)).toEqual([]);
  // Nothing is said of email before the card is applied.
  expect(cardSendsMail(invited({}, "pending"))).toBe(false);
});

test("someone a request let in: the email telling them that didn't go leaves the workspace's address", () => {
  const card: WorkspaceActionCard = {
    ...invited({}),
    params: {
      action: "decide_join_request",
      input: { requestId: "r1", decision: "approve" },
      words: { email: "ana@x.com", variant: "approve", joined: "true", mail: "none", mail_none: "ana@x.com" },
      needs: "invite_people",
      why: "Pediu pelo link.",
    },
  };
  expect(cardMailRows(card)).toEqual([{ email: "ana@x.com", state: "none", url: null }]);
  expect(cardMailRows(card, { invitations: [], emails: false, workspaceUrl: "https://x/org/o" })).toEqual([
    { email: "ana@x.com", state: "none", url: "https://x/org/o" },
  ]);
});
