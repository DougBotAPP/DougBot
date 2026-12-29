import { expect, test } from "bun:test";
import type { AiAccounts, AiComputer, MachineAccount } from "../src/api/types";
import {
  existingAi,
  groupPlans,
  offersSignInAgain,
  ownSignInReady,
  ownSignIns,
  reusableAccount,
  signInOf,
  stuckAtLimit,
  unusedCopies,
} from "../src/lib/ai-accounts";

function account(id: string, over: Partial<MachineAccount> = {}): AiAccounts["accounts"][number] {
  return {
    id,
    machineId: "m",
    computer: "PC",
    kind: "claude_code",
    ownerId: "u",
    ownerName: "A",
    mine: true,
    label: "Plan",
    email: "a@example.org",
    provider: null,
    keyHint: null,
    plan: null,
    status: "active",
    usedBy: [],
    usage: null,
    ...over,
  };
}
const bits = [true, false];

// f98c9fc3ef. Missing organization information may join the first compatible row but cannot bridge two known organizations.
test("every organization sequence keeps account order, ownership, usage and case-insensitive email identity", () => {
  const orgs = [null, "one", "two", "constructor"];
  for (let n = 0; n < orgs.length ** 5; n++) {
    const accounts = Array.from({ length: 5 }, (_, i) =>
      account(String(i), {
        email: i % 2 ? "A@Example.org" : "a@example.org",
        providerOrgId: orgs[Math.floor(n / orgs.length ** i) % orgs.length] ?? null,
        usage: { at: new Date(1000 * ((i + 2) % 5)).toISOString(), windows: [], source: "turn" },
        usedBy: [String(i)],
      }),
    );
    const rows: (typeof accounts)[] = [];
    for (const a of accounts) {
      const compatible = rows.find((list) =>
        list.every((b) => !a.providerOrgId || !b.providerOrgId || a.providerOrgId === b.providerOrgId),
      );
      if (compatible) compatible.push(a);
      else rows.push([a]);
    }
    const plans = groupPlans(accounts);
    expect(plans.map((g) => g.logins)).toEqual(rows);
    for (const plan of plans) {
      expect(plan.logins[0]?.id).toBe(plan.key);
      expect(plan.usedBy).toEqual(plan.logins.map((a) => a.id));
      expect(plan.usage?.at).toBe(
        plan.logins
          .map((a) => a.usage?.at)
          .sort()
          .at(-1),
      );
    }
  }
});

test("hidden identities never merge into a visible plan, even when the login ID looks like its serialized identity", () => {
  for (const provider of [null, "zai"]) {
    const visible = account("visible", { provider, keyHint: "abcd" });
    const key = JSON.stringify(["m", "u", "claude_code", provider, provider ? "abcd" : visible.email]);
    const hidden = account(key, { provider, email: null });
    for (const rows of [
      [visible, hidden],
      [hidden, visible],
    ])
      expect(groupPlans(rows).map((p) => p.logins)).toEqual(rows.map((a) => [a]));
    const other = account("other", { provider, keyHint: "abcd", ownerId: "v" });
    expect(groupPlans([visible, other, { ...visible, id: "elsewhere", machineId: "other" }])).toHaveLength(3);
  }
});

// 421723181a, e7eb338223, a0d9f14235. Checking an unclear login again must never take another agent's private login.
test("reuse, removal and sign-in offers respect use, ownership and the last confirmed state independently", () => {
  for (const mine of bits)
    for (const shared of bits)
      for (const used of bits)
        for (const statusKnown of [undefined, ...bits])
          for (const status of ["active", "signed_out"] as const) {
            const a = account("one", { mine, shared, statusKnown, status, usedBy: used ? ["Ada"] : [] });
            const free = account("free");
            const chosen = reusableAccount([free, a], { machineId: "m", kind: "claude_code" });
            expect(chosen).toBe(mine && (shared || !used) && status === "signed_out" ? a : free);
            expect(reusableAccount([a], { machineId: "other", kind: "claude_code" })).toBeUndefined();
            expect(reusableAccount([a], { machineId: "m", kind: "codex" })).toBeUndefined();
            expect(unusedCopies({ logins: [free, a] }).includes(a)).toBe(mine && !used);
            expect(offersSignInAgain(a)).toBe(status === "signed_out");
            expect(signInOf(a)).toBe(status === "active" ? "active" : statusKnown === false ? "unknown" : "signed_out");
          }
});

// e886fa3ace, 4497e68b1f, c3cd78742c, ae8ac112d9, da2f21fc12. OpenCode can be available without any computer login.
test("a free CLI is never a listed sign-in and only the same computer's listed account suppresses an own sign-in", () => {
  for (const mine of bits)
    for (const canAdd of bits)
      for (const opencode of bits)
        for (const ownSignIn of bits) {
          const computer: AiComputer = {
            machineId: "m",
            name: "PC",
            online: true,
            keys: true,
            mine,
            canAdd,
            brains: { opencode, claude_code: true, codex: true },
            own: { opencode: {}, codex: {}, claude_code: { account: "one" } },
          };
          expect(ownSignInReady({ ownSignIn }, computer, "opencode")).toBe(canAdd && opencode && (ownSignIn || !mine));
          expect(ownSignInReady({ ownSignIn }, computer, "codex")).toBe(ownSignIn);
          expect(ownSignInReady({ ownSignIn }, { own: {} }, "codex")).toBe(false);
          for (const machineId of ["m", "other"]) {
            const accounts = [{ ...account("one"), machineId }];
            const rows = ownSignIns({ computers: [computer], accounts });
            expect(
              ownSignIns({ computers: [computer, { ...computer, machineId: "idle", own: {} }], accounts }),
            ).toEqual(rows);
            expect(rows.map((r) => r.kind)).toEqual(machineId === "m" ? ["codex"] : ["claude_code", "codex"]);
          }
        }
});

// c9c925ded5. A plan with no next reset stays recoverable. The exact reset instant stops a stale reading.
test("limited windows on a signed-in plan expire on their own clock", () => {
  const now = Date.UTC(2030, 0, 1);
  for (const delta of [-1000, -1, 0, 1, 1000, undefined])
    for (const status of ["active", "signed_out"] as const) {
      const a = account("one", {
        status,
        usage: {
          at: new Date(now - 2000).toISOString(),
          source: "probe",
          windows: [
            {
              kind: "five_hour",
              usedPercent: 100,
              resetsAt: delta === undefined ? undefined : new Date(now + delta).toISOString(),
            },
          ],
        },
      });
      expect(stuckAtLimit(a, now)).toBe(status === "active" && (delta === undefined || delta > 0));
    }
});

test("a022f383b2, a83e6f3f33: Connect can offer an ended sign-in again, but never the current active login", () => {
  for (const status of ["active", "signed_out"] as const)
    for (const withOwn of bits)
      for (const shared of bits)
        for (const first of bits) {
          const current = account("used", { status, shared });
          const other = account("other", { email: "other@example.org" });
          const accounts = first ? [current, other] : [other, current];
          const rows = existingAi({ accounts, account: current.id }, [], withOwn);
          expect(rows.flatMap((r) => (r.kind === "account" ? [[r.choice.login.id, r.act]] : []))).toEqual([
            ["other", "use"],
            ...(withOwn && status === "signed_out" ? [["used", "again"]] : []),
          ]);
        }
});
