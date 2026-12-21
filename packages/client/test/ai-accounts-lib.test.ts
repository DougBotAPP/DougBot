import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { AiAccounts, AiComputer, Credential, MachineAccount, PlanUsage } from "../src/api/types";
import {
  accountAbout,
  accountChain,
  accountChoices,
  accountLogin,
  accountTitle,
  accountWho,
  agentsToGive,
  breakableEmail,
  chainHasRoom,
  endsOnClaude,
  existingAi,
  groupPlans,
  identityUnknown,
  lendable,
  listsExisting,
  offersSignInAgain,
  orderPlaces,
  orderStep,
  ownSignInListed,
  ownSignInLower,
  ownSignInName,
  ownSignInReady,
  ownSignIns,
  planLeavesWithOwner,
  planWordOf,
  removableLogins,
  reusableAccount,
  signInOf,
  signInPlan,
  stuckAtLimit,
  unusedCopies,
} from "../src/lib/ai-accounts";
import { aiLimitTitleAccount, aiLimitWords } from "../src/lib/ai-limits";
import { accountName, usageSourcePart } from "../src/lib/plan-usage";

const usage = (at: string, usedPercent: number): PlanUsage => ({
  windows: [{ kind: "five_hour", usedPercent }],
  source: "turn",
  at,
});

/** One of Ana's GLM Coding logins on the Mac, unless said otherwise. */
const login = (
  id: string,
  over: Partial<MachineAccount & { machineId: string }> = {},
): MachineAccount & { machineId: string } => ({
  id,
  kind: "claude_code",
  label: "GLM Coding",
  email: null,
  plan: null,
  status: "active",
  ownerId: "u_ana",
  ownerName: "Ana",
  mine: true,
  usedBy: [],
  usage: null,
  provider: "zai",
  keyHint: "MnOp",
  machineId: "m1",
  ...over,
});

const rows = (accounts: (MachineAccount & { machineId: string })[]) =>
  groupPlans(accounts).map((g) => [g.key, g.logins.map((l) => l.id)]);

describe("groupPlans: one row per account, its logins together", () => {
  test("three logins of one key are one plan: every agent on it, the newest usage, who is signed out", () => {
    const [plan, ...rest] = groupPlans([
      login("a", { usedBy: ["Ada"], usage: usage("2026-10-27T10:00:00.000Z", 40) }),
      login("t", { usedBy: ["Theo"], usage: usage("2026-10-27T11:00:00.000Z", 62), status: "signed_out" }),
      login("l", { usedBy: ["Lia"], usage: null }),
    ]);
    expect(rest).toEqual([]);
    expect(plan?.key).toBe("a");
    expect(plan?.usedBy).toEqual(["Ada", "Theo", "Lia"]);
    expect(plan?.usage?.windows[0]?.usedPercent).toBe(62);
    expect(plan?.signedOut.map((l) => l.id)).toEqual(["t"]);
  });

  test("by the account, never by its name: two keys named alike stay two rows", () => {
    expect(rows([login("a", { label: "Equipe" }), login("b", { label: "Equipe", keyHint: "WxYz" })])).toEqual([
      ["a", ["a"]],
      ["b", ["b"]],
    ]);
  });

  test("a sign-in by its email in any case; another computer, owner or plan is another account", () => {
    const claude = (id: string, email: string, over = {}) =>
      login(id, { provider: null, keyHint: null, email, label: "Claude Max", ...over });
    expect(
      rows([
        claude("a", "ana@example.com"),
        claude("b", "Ana@Example.com"),
        claude("c", "ana@example.com", { machineId: "m2" }),
        claude("d", "ana@example.com", { kind: "codex" }),
        login("e"),
        login("f", { provider: "kimi" }),
      ]),
    ).toEqual([
      ["a", ["a", "b"]],
      ["c", ["c"]],
      ["d", ["d"]],
      ["e", ["e"]],
      ["f", ["f"]],
    ]);
  });

  test("one email in two of Claude's organizations is two accounts", () => {
    const claude = (id: string, providerOrgId: string | null) =>
      login(id, { provider: null, keyHint: null, email: "ana@example.com", providerOrgId });
    expect(rows([claude("a", "org-personal"), claude("b", "org-team"), claude("c", "org-team")])).toEqual([
      ["a", ["a"]],
      ["b", ["b", "c"]],
    ]);
    // A login that doesn't say its organization is a login of either, as the server reads it.
    expect(rows([claude("a", null), claude("b", "org-team"), claude("c", null)])).toEqual([["a", ["a", "b", "c"]]]);
    expect(rows([claude("a", "org-personal"), claude("b", null), claude("c", "org-team")])).toEqual([
      ["a", ["a", "b"]],
      ["c", ["c"]],
    ]);
  });

  test("a login the computer couldn't check is neither signed in nor signed out", () => {
    const [plan] = groupPlans([
      login("a"),
      login("b", { status: "signed_out" }),
      login("c", { status: "signed_out", statusKnown: false }),
      login("d", { statusKnown: false }),
    ]);
    expect(plan?.signedOut.map((l) => l.id)).toEqual(["b"]);
    expect(plan?.unknown.map((l) => l.id)).toEqual(["c"]);
    expect(plan?.logins.map(signInOf)).toEqual(["active", "signed_out", "unknown", "active"]);
    // Still refused by the server, so signing in again stays offered; only the words change.
    expect(plan?.logins.map(offersSignInAgain)).toEqual([false, true, true, false]);
  });

  test("a signed-in login stuck at its limit offers signing in again and checking again; one with room doesn't", () => {
    const now = Date.parse("2030-01-01T12:00:00.000Z");
    const at = "2030-01-01T11:00:00.000Z";
    const full: PlanUsage = {
      windows: [{ kind: "five_hour", usedPercent: 100, resetsAt: "2030-01-01T15:00:00.000Z" }],
      source: "probe",
      at,
    };
    const refused: PlanUsage = { windows: [{ kind: "five_hour", usedPercent: 30 }], limited: true, source: "turn", at };
    const reset: PlanUsage = { ...full, windows: [{ kind: "five_hour", usedPercent: 100, resetsAt: at }] };
    const stuck = (u: PlanUsage | null, over = {}) => stuckAtLimit({ status: "active", usage: u, ...over }, now);
    expect([stuck(full), stuck(refused), stuck(reset), stuck(usage(at, 40)), stuck(null)]).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    // Signed out, it is the sign-in that is offered, never a check.
    expect(stuck(full, { status: "signed_out" })).toBe(false);
    // A Gemini read at 100% with no reset, whose computer can't read it again: never without a way out.
    const gemini = login("g", {
      kind: "antigravity",
      usage: { ...full, windows: [{ kind: "five_hour", usedPercent: 100 }] },
    });
    expect(offersSignInAgain(gemini)).toBe(true);
    expect(offersSignInAgain(login("h", { usage: usage(at, 40) }))).toBe(false);
  });

  test("logins whose email or key the viewer can't see stay apart", () => {
    const theirs = { mine: false, ownerId: "u_bia", keyHint: null };
    expect(rows([login("a", theirs), login("b", theirs)])).toEqual([
      ["a", ["a"]],
      ["b", ["b"]],
    ]);
  });
});

describe("accountChoices: an agent's account choice, one entry per account", () => {
  const claude = (id: string, over: Partial<MachineAccount & { machineId: string }> = {}) =>
    login(id, { provider: null, keyHint: null, label: "Claude Max", email: "ana@example.com", ...over });
  const choice = (accounts: (MachineAccount & { machineId: string })[], ids: (string | null)[]) =>
    accountChoices(accounts, ids).map((c) => [c.login.id, c.usedBy, c.also]);

  test("its own login, else a free one, else one more for it where the account may have a login per agent", () => {
    const theo = claude("t", { usedBy: ["Theo"] });
    // Every login another agent's: Claude signs in once more for this one, its agents named.
    expect(choice([theo, claude("l", { usedBy: ["Lia"] })], [null])).toEqual([["t", ["Theo", "Lia"], true]]);
    expect(choice([theo, claude("a", { usedBy: ["Ada"] })], ["a"])).toEqual([["a", ["Theo", "Ada"], false]]);
    // A login that thinks for nobody comes before a new one, a signed-in one before one signed out.
    expect(choice([theo, claude("f")], [null])).toEqual([["f", ["Theo"], false]]);
    expect(choice([claude("o", { status: "signed_out" }), claude("n")], [null])).toEqual([["n", [], false]]);
    // ChatGPT's like Claude's: one more login for this agent; someone else's is never one to sign in to.
    expect(choice([claude("c", { kind: "codex", usedBy: ["Theo"] })], [null])).toEqual([["c", ["Theo"], true]]);
    expect(choice([claude("x", { mine: false, ownerId: "u_bia", email: null, usedBy: ["Theo"] })], [null])).toEqual([
      ["x", ["Theo"], false],
    ]);
  });

  test("one made for all of its owner's agents there is offered as it is, other agents on it or not", () => {
    expect(choice([claude("s", { usedBy: ["Theo"], shared: true })], [null])).toEqual([["s", ["Theo"], false]]);
    // A login of the account for this agent alone still comes first.
    expect(choice([claude("s", { usedBy: ["Theo"], shared: true }), claude("a")], ["a"])).toEqual([
      ["a", ["Theo"], false],
    ]);
  });

  test("the login chosen comes before the one the agent thinks with", () => {
    const logins = [claude("a", { usedBy: ["Ada"] }), claude("b")];
    expect(choice(logins, ["b", "a"])).toEqual([["b", ["Ada"], false]]);
    expect(choice(logins, [null, "a"])).toEqual([["a", ["Ada"], false]]);
  });
});

describe("existingAi: what a person already has for an agent with no AI", () => {
  const claude = (id: string, email: string, over: Partial<MachineAccount & { machineId: string }> = {}) =>
    login(id, { provider: null, keyHint: null, label: id, email, ...over });
  const key = (id: string, revokedAt: string | null = null): Credential => ({
    id,
    provider: "anthropic",
    label: id,
    keyHint: "7f2a",
    createdAt: "2026-10-01T00:00:00.000Z",
    revokedAt,
  });
  const acts = (
    accounts: (MachineAccount & { machineId: string })[],
    account: string | null,
    keys: Credential[] = [],
  ) =>
    existingAi({ accounts, account }, keys).map((r) =>
      r.kind === "key" ? ["key", r.key.id] : [r.act, r.choice.login.id],
    );

  test("free accounts first, then those to sign in to or move, the keys, someone else's; never its own login", () => {
    expect(
      acts(
        [
          claude("theo", "walt@acme.com", { usedBy: ["Theo"] }),
          claude("plus", "walt@gmail.com", { kind: "codex", usedBy: ["Theo"] }),
          claude("out", "it@example.org", { status: "signed_out" }),
          claude("free", "team@example.com"),
          claude("own", "ada@acme.com", { usedBy: ["Ada"], status: "signed_out" }),
          claude("bia", "bia@acme.com", { mine: false, ownerId: "u_bia", email: null }),
        ],
        "own",
        [key("k1"), key("gone", "2026-10-20T00:00:00.000Z")],
      ),
    ).toEqual([
      ["use", "free"],
      ["also", "theo"],
      ["also", "plus"],
      ["again", "out"],
      ["key", "k1"],
      ["locked", "bia"],
    ]);
  });

  test("a signed-out login another agent thinks with signs in again for this one; a free login of an account comes first", () => {
    expect(
      acts([claude("c", "walt@gmail.com", { kind: "codex", usedBy: ["Theo"], status: "signed_out" })], null),
    ).toEqual([["also", "c"]]);
    expect(acts([claude("t", "walt@acme.com", { usedBy: ["Theo"] }), claude("f", "walt@acme.com")], null)).toEqual([
      ["use", "f"],
    ]);
  });

  test("one made for all of its owner's agents is used as it is, never moved, while other agents think with it", () => {
    const forAll = (over: Partial<MachineAccount> = {}) =>
      claude("s", "walt@acme.com", { usedBy: ["Theo"], usedByIds: ["theo"], shared: true, ...over });
    expect(acts([forAll()], null)).toEqual([["use", "s"]]);
    expect(acts([forAll({ status: "signed_out" })], null)).toEqual([["again", "s"]]);
  });

  test("who may use other people's plans uses a teammate's in one click, never one another agent has (ADR 0059 §3)", () => {
    const theirs = (id: string, over: Partial<MachineAccount> = {}) =>
      claude(id, "", { mine: false, ownerId: "u_bia", email: null, ...over });
    const accounts = [
      theirs("free"),
      theirs("busy", { usedBy: ["Theo"] }),
      theirs("all", { usedBy: ["Theo"], shared: true }),
      theirs("out", { status: "signed_out" }),
    ];
    const rows = (canUseOthersPlans: boolean) =>
      existingAi({ accounts, account: null, canUseOthersPlans }, []).map((r) =>
        r.kind === "key" ? ["key", r.key.id] : [r.act, r.choice.login.id],
      );
    expect(rows(true)).toEqual([
      ["use", "free"],
      ["use", "all"],
      ["locked", "busy"],
      ["locked", "out"],
    ]);
    expect(rows(false).every(([act]) => act === "locked")).toBe(true);
    expect(lendable({ status: "active", shared: false, usedBy: ["Ada"] }, "Ada")).toBe(true);
    expect(lendable({ status: "active", shared: false, usedBy: ["Theo"] }, "Ada")).toBe(false);
  });
});

describe("the computers' own sign-ins", () => {
  const computer = (over: Partial<AiComputer>): AiComputer => ({
    machineId: "mac",
    name: "MacBook Air",
    online: true,
    mine: true,
    canAdd: true,
    keys: true,
    brains: { claude_code: true, codex: true },
    ...over,
  });

  test("each CLI's own sign-in a computer reported, Claude Code first, with its plan and usage", () => {
    const u = usage("2026-10-27T10:00:00.000Z", 40);
    const rows = ownSignIns({
      computers: [
        computer({ own: { codex: { usage: u }, claude_code: { plan: "max" } } }),
        computer({ machineId: "pc", name: "PC", own: {} }),
        // A server too old to say.
        computer({ machineId: "old", name: "Old" }),
      ],
    });
    expect(rows.map((r) => [r.key, r.computer, r.kind, r.plan, r.usage])).toEqual([
      ["mac:claude_code", "MacBook Air", "claude_code", "max", null],
      ["mac:codex", "MacBook Air", "codex", null, u],
    ]);
    expect(ownSignIns(undefined)).toEqual([]);
  });

  test("a computer's own sign-in that is one of the viewer's accounts there is listed as that account, not twice", () => {
    const own = { claude_code: { plan: "pro", account: "acc-1" } };
    const listed = (accounts: { id: string; machineId: string }[]) =>
      ownSignIns({
        computers: [computer({ own })],
        accounts: accounts as unknown as AiAccounts["accounts"],
      }).map((r) => r.key);
    expect(listed([{ id: "acc-1", machineId: "mac" }])).toEqual([]);
    // The account isn't there (removed meanwhile), or is on another computer: the sign-in stands by itself.
    expect(listed([])).toEqual(["mac:claude_code"]);
    expect(listed([{ id: "acc-1", machineId: "pc" }])).toEqual(["mac:claude_code"]);
  });

  test("OpenCode's free tier is a choice where its CLI runs, never a sign-in anyone has", () => {
    const t = ((key: string) => key) as unknown as TFunction;
    const running = { brains: { opencode: true } as AiComputer["brains"], own: {} };
    // Nobody signed in: no row in "Seus planos", whatever an older server still sends.
    expect(ownSignIns({ computers: [computer({ ...running, own: { opencode: {} } })] })).toEqual([]);
    const agent = { ownSignIn: false, brain: "opencode", account: null, canUsePlans: true } as const;
    // On a computer nobody connected, for anyone's agent.
    expect(ownSignInReady(agent, computer({ ...running, mine: false }), "opencode")).toBe(true);
    // On someone else's computer, no.
    expect(ownSignInReady(agent, computer({ ...running, mine: false, canAdd: false }), "opencode")).toBe(false);
    // On a computer the agent's owner connected, for that owner's agents.
    expect(ownSignInReady({ ownSignIn: true }, computer(running), "opencode")).toBe(true);
    expect(ownSignInReady(agent, computer(running), "opencode")).toBe(false);
    // Not where the CLI can't run.
    expect(ownSignInReady({ ownSignIn: true }, computer({ own: {} }), "opencode")).toBe(false);
    expect(ownSignInName(t, true, "Mac", "opencode")).toBe("connectAi.own.free");
    expect(ownSignInName(t, true, "Mac", "claude_code")).toBe("connectAi.own.shared");
    expect(ownSignInLower(t, "opencode")).toBe("connectAi.own.freeLower");
  });

  test("an agent's account choice offers the computer's own sign-in only where it can think for the agent", () => {
    type View = Parameters<typeof ownSignInListed>[0];
    const theirs: View = { ownSignIn: true, brain: "model", account: null, canUsePlans: true };
    const reported = computer({ own: { claude_code: { plan: "max" }, codex: { usage: usage("2026-10-30", 5) } } });
    // On a computer the agent's owner connected, once that CLI's own sign-in is reported there.
    expect(ownSignInReady(theirs, reported, "codex")).toBe(true);
    expect(ownSignInReady(theirs, computer({ own: {} }), "codex")).toBe(false);
    expect(ownSignInReady(theirs, undefined, "claude_code")).toBe(false);
    expect(ownSignInListed(theirs, computer({ own: {} }), "codex")).toBe(false);
    // On one nobody connected (the workspace's), never, whatever it reports.
    const nobodys: View = { ...theirs, ownSignIn: false };
    expect(ownSignInReady(nobodys, reported, "codex")).toBe(false);
    expect(ownSignInListed({ ...nobodys, brain: "codex" }, reported, "codex")).toBe(false);
    // While the agent thinks with it: on its owner's computer, before the computer says; to someone who can't change
    // the account, wherever it is (what it thinks with).
    expect(ownSignInListed({ ...theirs, brain: "codex" }, undefined, "codex")).toBe(true);
    expect(ownSignInListed({ ...theirs, brain: "codex", account: "acct_1" }, undefined, "codex")).toBe(false);
    expect(ownSignInListed({ ...nobodys, brain: "codex", canUsePlans: false }, undefined, "codex")).toBe(true);
    // To an admin on the computer its owner connected, always: only that person sees what its CLIs report.
    expect(ownSignInListed({ ...theirs, canUsePlans: false }, undefined, "codex")).toBe(true);
    expect(ownSignInListed({ ...nobodys, canUsePlans: false }, undefined, "codex")).toBe(false);
  });

  test("the plan's word", () => {
    expect(planWordOf("max")).toBe("Max");
    expect(planWordOf("PRO")).toBe("Pro");
    expect(planWordOf(null)).toBeNull();
  });

  test("an account's title says its plan once, after its name", () => {
    expect(accountTitle({ label: "Claude", plan: "max" })).toBe("Claude · Max");
    expect(accountTitle({ label: "Claude 2", plan: "ultra" })).toBe("Claude 2 · Ultra");
    expect(accountTitle({ label: "GLM Coding", plan: null })).toBe("GLM Coding");
    // A server that still names accounts after their plan ("Claude Max 2"): the plan isn't said twice.
    expect(accountTitle({ label: "Claude Max 2", plan: "max" })).toBe("Claude Max 2");
    expect(accountTitle({ label: "claude team", plan: "team" })).toBe("claude team");
    expect(accountTitle({ label: "Claude Max", plan: "ultra" })).toBe("Claude Max · Ultra");
    expect(accountTitle({ label: "Maxwell", plan: "max" })).toBe("Maxwell · Max");
  });

  test("the plan an agent's sign-in is on: its account's, or with none its computer's own sign-in's", () => {
    const row = computer({ own: { claude_code: { plan: "team" } } });
    const seat = login("acct_team", { plan: "max", provider: null });
    expect(signInPlan({ account: null, accounts: [seat] }, row, "claude_code")).toBe("team");
    expect(signInPlan({ account: "acct_team", accounts: [seat] }, row, "claude_code")).toBe("max");
    // Codex's own sign-in said no plan; a computer whose row isn't there yet says none either.
    expect(signInPlan({ account: null, accounts: [] }, row, "codex")).toBeNull();
    expect(signInPlan({ account: null, accounts: [] }, undefined, "claude_code")).toBeNull();
  });
});

describe("the computer's own sign-in by name", () => {
  const WORDS: Record<string, string> = {
    "connectAi.own.shared": "The account your agents share",
    "agentPage.work.brain.thisComputer": "{{computer}}'s account",
    "usageViews.agent.sharedPart": "{{percent}} on the account your agents share",
    "usageViews.agent.computerPart": "{{percent}} on {{computer}}'s own account",
  };
  const t = ((key: string, o: Record<string, string> = {}) =>
    (WORDS[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) => o[k] ?? "")) as unknown as TFunction;

  test("the viewer's own computer: the account their agents share; someone else's: that computer's", () => {
    expect(ownSignInName(t, true, "MacBook")).toBe("The account your agents share");
    expect(ownSignInName(t, false, "MacBook")).toBe("MacBook's account");
    const own = { label: null, machineName: "MacBook", mine: true, kind: "claude_code" as const };
    expect(accountName(t, own)).toBe("The account your agents share");
    expect(accountName(t, { ...own, mine: false })).toBe("MacBook's account");
    expect(accountName(t, { ...own, label: "Trabalho" })).toBe("Trabalho");
    const source = (mine: boolean) =>
      ({
        key: "m1:claude_code:computer",
        type: "plan",
        kind: "claude_code",
        account: { accountId: null, label: null, machineName: "MacBook", mine },
        removed: false,
        tokens: 1000,
        share: 97,
        lastDay: null,
        now: true,
      }) as unknown as Parameters<typeof usageSourcePart>[2];
    expect(usageSourcePart(t, "en", source(true))).toBe("97% on the account your agents share");
    expect(usageSourcePart(t, "en", source(false))).toBe("97% on MacBook's own account");
  });
});

describe("who answers for an agent, and what it thinks with", () => {
  const on = (over: Partial<MachineAccount>, own = false) => ({
    brain: "claude_code" as const,
    account: over.id ?? null,
    accounts: [login("a", { ownerId: "ana", ...over })],
    ownSignIn: own,
  });

  test("an AI that serves everyone stays, whoever answers for it next or nobody", () => {
    for (const next of ["bia", null])
      expect(planLeavesWithOwner(on({ id: "a", serves: "everyone" }), "ana", next)).toBe(false);
    expect(planLeavesWithOwner({ ...on({ id: "a" }), brain: "model" }, "ana", null)).toBe(false);
  });

  test("one kept to its person, or the computer's own sign-in, leaves with them", () => {
    const kept = on({ id: "a", serves: "owner" });
    expect(planLeavesWithOwner(kept, "ana", "bia")).toBe(true);
    expect(planLeavesWithOwner(kept, "ana", null)).toBe(true);
    expect(planLeavesWithOwner(kept, "ana", "ana")).toBe(false);
    // Coming to whoever connected it, it starts to serve.
    expect(planLeavesWithOwner(kept, null, "ana")).toBe(false);
    expect(planLeavesWithOwner({ ...kept, account: null, ownSignIn: true }, "ana", null)).toBe(true);
  });
});

describe("an account for all of its owner's agents", () => {
  const ana = "u_ana";
  const agents = [
    { id: "ada", ownerUserId: ana },
    { id: "theo", ownerUserId: ana },
    { id: "lia", ownerUserId: ana },
    { id: "bo", ownerUserId: "u_bia" },
    { id: "cy", ownerUserId: ana },
  ];
  const machine = { agents: ["ada", "theo", "lia", "bo"].map((id) => ({ id, name: id, handle: id })) };
  const give = (over: Partial<MachineAccount> = {}, onKey: (id: string) => boolean = (id) => id === "lia") =>
    agentsToGive({
      account: login("s", { shared: true, usedBy: ["Ada"], usedByIds: ["ada"], ...over }),
      agents,
      machine,
      viewerId: ana,
      onKey,
    }).map((a) => a.id);

  test("Use for…: the owner's agents on its computer not on it yet, never one on the API key", () => {
    // Theo; not Ada (on it), Lia (on the key), Bo (Bia's) nor Cy (another computer).
    expect(give()).toEqual(["theo"]);
    expect(give({}, () => false)).toEqual(["theo", "lia"]);
    // One made for one agent, or someone else's: nothing to give.
    expect(give({ shared: false })).toEqual([]);
    expect(give({ mine: false })).toEqual([]);
  });

  test("Use for…: an agent nobody answers for too, by who manages it, unless the account is kept to its person", () => {
    const max = { id: "theo", ownerUserId: null, canManage: true };
    const of = (serves: "everyone" | "owner" | undefined, agent: typeof max) =>
      agentsToGive({
        account: login("s", { shared: true, usedByIds: [], ...(serves ? { serves } : {}) }),
        agents: [agent],
        machine,
        viewerId: ana,
        onKey: () => false,
      }).map((a) => a.id);
    expect(of("everyone", max)).toEqual(["theo"]);
    expect(of(undefined, max)).toEqual(["theo"]);
    expect(of("owner", max)).toEqual([]);
    expect(of("everyone", { ...max, canManage: false })).toEqual([]);
  });

  test("disconnecting ends it on Claude only through Claude's settings: a token, where each agent is its own user", () => {
    const token = login("t", { shared: true, provider: null, keyHint: null });
    expect(endsOnClaude(token, { mode: "system" })).toBe(true);
    expect(endsOnClaude(token, { mode: "single" })).toBe(false);
    expect(endsOnClaude({ ...token, provider: "zai" }, { mode: "system" })).toBe(false);
    expect(endsOnClaude({ ...token, shared: false }, { mode: "system" })).toBe(false);
    expect(endsOnClaude({ ...token, kind: "codex" }, { mode: "system" })).toBe(false);
  });

  test("such a token names no account: its owner reads that it isn't known, never where an email says it", () => {
    const token = login("t", { shared: true, provider: null, keyHint: null });
    expect(identityUnknown(token, { mode: "system" })).toBe(true);
    expect(identityUnknown({ ...token, email: "ana@example.com" }, { mode: "system" })).toBe(false);
    expect(identityUnknown({ ...token, mine: false }, { mode: "system" })).toBe(false);
    expect(identityUnknown(token, { mode: "single" })).toBe(false);
  });
});

describe("an account's line in an agent's account choice", () => {
  const t = ((key: string) => key) as unknown as TFunction;
  const about = (over: Partial<MachineAccount>) =>
    accountAbout(t, { login: login("k", over), usedBy: [], also: false }, "Ada");

  test("a coding plan's key that its endpoint refused asks for a new key; a sign-in that ended, to sign in again", () => {
    // Each after the account's own sign-in, which tells two of one maker apart.
    expect(about({ status: "signed_out" })).toBe("aiAccounts.page.keyEnds · aiAccounts.page.keyRefused");
    expect(about({ status: "signed_out", provider: null, keyHint: null, email: "ana@acme.com" })).toBe(
      "ana\u200B@acme.com · agentPage.work.brain.accountSignedOut",
    );
    expect(about({})).toBe("aiAccounts.page.keyEnds");
    // Someone else's: whose it is, no sign-in.
    expect(about({ mine: false, ownerName: "Bruno Lima", keyHint: null })).toBe("agentPage.work.brain.accountOf");
  });

  test("one the computer couldn't check says so, never signed out", () => {
    expect(about({ status: "signed_out", statusKnown: false, provider: null, keyHint: null })).toBe(
      "agentPage.work.brain.accountUnknown",
    );
  });
});

describe("a sign-in made again reuses the account (`reusableAccount`), and the copies it left go (`unusedCopies`)", () => {
  const chatgpt = (id: string, over: Partial<MachineAccount & { machineId: string }> = {}) =>
    login(id, { kind: "codex", label: "ChatGPT", provider: null, keyHint: null, email: "ana@acme.com", ...over });
  const where = { machineId: "m1", kind: "codex" } as const;

  test("their account of that plan on that computer, a signed-out one first", () => {
    const active = chatgpt("on");
    const out = chatgpt("out", { status: "signed_out" });
    expect(reusableAccount([active, out], where)?.id).toBe("out");
    expect(reusableAccount([active], where)?.id).toBe("on");
    expect(reusableAccount([chatgpt("all", { usedBy: ["Ada"], shared: true })], where)?.id).toBe("all");
  });

  test("never someone else's, another computer's, another program's or another plan's", () => {
    expect(
      reusableAccount(
        [
          chatgpt("theirs", { mine: false }),
          // Another agent's own login: signing in to it again would sign that agent out.
          chatgpt("ada", { usedBy: ["Ada"], shared: false }),
          chatgpt("mac2", { machineId: "m2" }),
          login("claude", { kind: "claude_code", provider: null }),
          login("glm"),
        ],
        where,
      ),
    ).toBeUndefined();
    // A coding plan's key account is reused for that plan only.
    expect(reusableAccount([login("glm")], { machineId: "m1", kind: "claude_code", provider: "zai" })?.id).toBe("glm");
    expect(reusableAccount([login("glm")], { machineId: "m1", kind: "claude_code" })).toBeUndefined();
    expect(reusableAccount(undefined, where)).toBeUndefined();
  });

  test("an account's logins with no agent are copies, one kept when none has an agent", () => {
    const [nine] = groupPlans([
      chatgpt("a", { usedBy: ["Ada"] }),
      ...["b", "c", "d"].map((id) => chatgpt(id, { status: "signed_out" })),
      chatgpt("e"),
    ]);
    expect(nine && unusedCopies(nine).map((l) => l.id)).toEqual(["b", "c", "d", "e"]);
    const [idle] = groupPlans([chatgpt("x", { status: "signed_out" }), chatgpt("y"), chatgpt("z")]);
    // The signed-in one stays.
    expect(idle && unusedCopies(idle).map((l) => l.id)).toEqual(["x", "z"]);
    const [one] = groupPlans([chatgpt("only")]);
    expect(one && unusedCopies(one)).toEqual([]);
  });
});

test("Connect an AI starts with what the person has while the agent has no AI, and always for the right hand", () => {
  expect(listsExisting({ builtin: null }, true)).toBe(true);
  expect(listsExisting({ builtin: null }, false)).toBe(false);
  expect(listsExisting({ builtin: "right_hand" }, false)).toBe(true);
  expect(listsExisting(undefined, false)).toBe(false);
});

describe("accountChain: the accounts a run goes through at its plan's limit", () => {
  /** Claude accounts with the CLI's own sign-in on the Mac, Ana's unless said otherwise. */
  const claude = (id: string, over: Partial<MachineAccount & { machineId: string }> = {}) =>
    login(id, { label: id, provider: null, keyHint: null, shared: true, serves: "everyone", useOrder: null, ...over });
  const walter = { ownerId: "u_walter", ownerName: "Walter", mine: false };
  const agent = { id: "ag_ada", ownerId: "u_ana", account: "own1" as string | null };
  const chainOf = (
    accounts: MachineAccount[],
    over: Partial<typeof agent & { pinned: boolean; scope: "mine" | "workspace" }> = {},
  ) => accountChain(accounts, { ...agent, ...over }).map((a) => a.id);

  test("its own account, then its owner's others, then those that serve everyone, each by its place", () => {
    expect(
      chainOf([
        claude("w1", { ...walter, useOrder: 0 }),
        claude("own1", { useOrder: 3 }),
        claude("old"),
        claude("own2", { useOrder: 1 }),
        claude("w2", { ...walter }),
        claude("w0", { ...walter, useOrder: 2 }),
      ]),
    ).toEqual(["own1", "own2", "old", "w1", "w0", "w2"]);
  });

  test("never a key, another kind, one signed out, someone's owner-only one or a one-agent login, even an unused one", () => {
    expect(
      chainOf([
        claude("own1"),
        claude("key", { provider: "zai" }),
        claude("codex", { kind: "codex" }),
        claude("out", { status: "signed_out" }),
        claude("only", { ...walter, serves: "owner" }),
        claude("solo", { ...walter, shared: false, usedByIds: ["ag_other"] }),
        claude("mine-only", { serves: "owner" }),
        claude("free", { ...walter, shared: false, usedByIds: [] }),
      ]),
    ).toEqual(["own1", "mine-only"]);
  });

  test("the right hand: its person's own AI goes on with that person's accounts only, the workspace's never shows a chain", () => {
    const accounts = [
      claude("own1", { mine: true }),
      claude("w1", { ...walter }),
      claude("mine-only", { mine: true, ownerId: "u_viewer", serves: "owner" }),
    ];
    expect(chainOf(accounts, { scope: "mine" })).toEqual(["own1", "mine-only"]);
    expect(chainOf(accounts, { scope: "workspace" })).toEqual(["own1"]);
    // Its person's AI on a plan someone else gave them waits for that plan.
    expect(chainOf(accounts, { scope: "mine", account: "w1" })).toEqual(["w1"]);
  });

  test("pinned, a key, or a kind that never moves: its own account alone; none without one", () => {
    const accounts = [claude("own1"), claude("own2")];
    expect(chainOf(accounts, { pinned: true })).toEqual(["own1"]);
    expect(chainOf([claude("own1", { provider: "zai" }), claude("own2", { provider: "zai" })])).toEqual(["own1"]);
    expect(chainOf([claude("own1", { kind: "antigravity" }), claude("own2", { kind: "antigravity" })])).toEqual([
      "own1",
    ]);
    expect(chainOf(accounts, { account: null })).toEqual([]);
  });

  test("at its own account's limit it waits only when no other account of its chain has room", () => {
    const limited = new Set(["own1", "own2"]);
    const full = (a: { id: string }) => limited.has(a.id);
    expect(chainHasRoom([claude("own1"), claude("own2"), claude("w1", walter)], full)).toBe(true);
    expect(chainHasRoom([claude("own1"), claude("own2")], full)).toBe(false);
    expect(chainHasRoom([claude("own1")], full)).toBe(false);
    expect(chainHasRoom([], full)).toBe(false);
  });

  test("Subir and Descer: the next place, none at either end", () => {
    const order = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(orderStep(order, "b", -1)).toBe(0);
    expect(orderStep(order, "b", 1)).toBe(2);
    expect(orderStep(order, "a", -1)).toBeNull();
    expect(orderStep(order, "c", 1)).toBeNull();
    expect(orderStep(order, "x", 1)).toBeNull();
  });

  test("a CLI login by API key is never a next account: the server says so with `movable`", () => {
    expect(chainOf([claude("own1"), claude("cli-key", { movable: false }), claude("own2")])).toEqual(["own1", "own2"]);
  });

  test("only accounts a run may move to have a place: the others keep their row with no number, and no Subir or Descer", () => {
    const order = [{ id: "a" }, { id: "solo", movable: false }, { id: "b" }, { id: "out", movable: false }];
    expect(orderPlaces(order)).toEqual([1, null, 2, null]);
    expect(orderStep(order, "a", 1)).toBe(1);
    expect(orderStep(order, "b", -1)).toBe(0);
    expect(orderStep(order, "b", 1)).toBeNull();
    expect(orderStep(order, "solo", -1)).toBeNull();
  });
});

describe("a batch removal takes only what the viewer may remove (`removableLogins`)", () => {
  const grok = (id: string, over: Partial<MachineAccount & { machineId: string }> = {}) =>
    login(id, { kind: "grok", label: "Grok", provider: null, keyHint: null, email: "ana@acme.com", ...over });

  test("every login of that kind the viewer owns, on every computer", () => {
    const accounts = [grok("g1"), grok("g2", { machineId: "m2" }), grok("g3", { usedBy: ["Ada"] })];
    expect(removableLogins(accounts, "grok").map((a) => a.id)).toEqual(["g1", "g2", "g3"]);
  });

  test("never another person's, never another program's, and nothing of another kind", () => {
    const accounts = [
      grok("mine"),
      grok("adas", { ownerId: "u_ada", ownerName: "Ada", mine: false }),
      login("chatgpt", { kind: "codex", label: "ChatGPT", provider: null, keyHint: null }),
      login("glm"),
    ];
    expect(removableLogins(accounts, "grok").map((a) => a.id)).toEqual(["mine"]);
    expect(removableLogins(accounts, "codex").map((a) => a.id)).toEqual(["chatgpt"]);
    expect(removableLogins([], "grok")).toEqual([]);
  });
});

describe("who an account is", () => {
  const tt = ((key: string, o?: Record<string, unknown>) => (o ? `${key}${JSON.stringify(o)}` : key)) as TFunction;
  test("the viewer's own by its email, else its key's end; anyone else's by whose it is", () => {
    const mine = { mine: true, email: "ana@estudio.com", keyHint: null, ownerName: "Ana Ribeiro" };
    expect(accountLogin(tt, mine)).toBe("ana\u200B@estudio.com");
    expect(accountWho(tt, mine)).toBe("ana\u200B@estudio.com");
    const key = { ...mine, email: null, keyHint: "a1b2" };
    expect(accountWho(tt, key)).toBe('aiAccounts.page.keyEnds{"hint":"a1b2"}');
    const theirs = { mine: false, email: null, keyHint: null, ownerName: "Bruno Lima" };
    expect(accountLogin(tt, theirs)).toBeNull();
    expect(accountWho(tt, theirs)).toBe('usageViews.whose{"name":"Bruno"}');
    // The viewer's own that can't say which it is (a token for all agents): nothing to show, never "de Ana".
    expect(accountWho(tt, { ...mine, email: null })).toBeNull();
  });
});

describe("an email on a narrow line", () => {
  const B = "​";
  test("it may break before the @ and after a dot of its name, never inside the domain or a word", () => {
    expect(breakableEmail("ana.ribeiro.estudiofarol.trabalho@gmail.com")).toBe(
      `ana.${B}ribeiro.${B}estudiofarol.${B}trabalho${B}@gmail.com`,
    );
    expect(breakableEmail("financeiro.estudiofarol@outlook.com")).toBe(`financeiro.${B}estudiofarol${B}@outlook.com`);
    expect(breakableEmail("a_b-c+d@sub.example.com")).toBe(`a_${B}b-${B}c+${B}d${B}@sub.example.com`);
    // The domain stays whole, whatever its dots.
    expect(breakableEmail("x@a.very.long.subdomain.example.com").split(B).at(-1)).toBe(
      "@a.very.long.subdomain.example.com",
    );
  });
  test("a piece too long for any line keeps its ends around …; what isn't an email stays", () => {
    expect(breakableEmail("conta1comumenderecobemcompridodemais@x.com")).toBe(`conta1comumender…demais${B}@x.com`);
    expect(breakableEmail("chave …a1b2")).toBe("chave …a1b2");
    expect(breakableEmail("@x.com")).toBe("@x.com");
  });
});

describe("the alert at the top names the account", () => {
  const tt = ((key: string, o?: Record<string, unknown>) => (o ? `${key}${JSON.stringify(o)}` : key)) as TFunction;
  const alert = {
    id: "e1",
    accountId: "a1",
    machineId: "m1",
    kind: "claude_code" as const,
    provider: null,
    label: "Claude",
    plan: "max",
    until: null,
    since: "2026-11-28T00:00:00.000Z",
    mine: true,
    agents: [{ id: "x", name: "Sony" }],
    backup: null,
  };
  test("its owner reads which account by its email; anyone else, by its name and plan", () => {
    expect(aiLimitTitleAccount({ ...alert, email: "ana.ribeiro@gmail.com" })).toBe(
      "Claude · Max · ana.​ribeiro​@gmail.com",
    );
    expect(aiLimitWords(tt, "pt-BR", { ...alert, email: "ana@x.com" }).title).toBe(
      'aiLimit.title{"account":"Claude · Max · ana​@x.com","when":""}',
    );
    expect(aiLimitTitleAccount({ ...alert, email: null })).toBe("Claude · Max");
  });
});
