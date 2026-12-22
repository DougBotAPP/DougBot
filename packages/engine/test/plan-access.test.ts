import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { accountServes, ownSignInServes, pairingAllowsOwner, servesWorkspace } from "../src/plan-access";

describe("which plan thinks for which agent (ADR 0059 §3)", () => {
  test("0ba0e9cfd7: only omitted pairing data defers the owner check in desktop and AI status", () => {
    for (const owner of ["ana", "bia", null]) {
      expect(pairingAllowsOwner(undefined, owner)).toBe(true);
      for (const paired of ["ana", "bia", null])
        expect(pairingAllowsOwner(paired, owner)).toBe(paired !== null && paired === owner);
    }
  });
  test("an account that serves the workspace: every agent, whoever owns it or nobody", () => {
    for (const serves of ["everyone", null])
      for (const owner of ["ana", "bia", null, undefined])
        expect(accountServes({ createdBy: "ana", serves }, owner)).toBe(true);
    expect(servesWorkspace(undefined)).toBe(true);
  });

  test("an account kept to its person: only the agents they own", () => {
    expect(accountServes({ createdBy: "ana", serves: "owner" }, "ana")).toBe(true);
    for (const owner of ["bia", null, undefined])
      expect(accountServes({ createdBy: "ana", serves: "owner" }, owner)).toBe(false);
  });

  test("an account nobody connected, or a computer nobody did: none, an agent with no owner included", () => {
    for (const serves of ["everyone", "owner"])
      for (const owner of ["ana", null, undefined])
        expect(accountServes({ createdBy: null, serves }, owner)).toBe(false);
    expect(ownSignInServes({ pairedByUserId: null }, null)).toBe(false);
  });

  test("a computer's own sign-in: only the agents of whoever connected it", () => {
    expect(ownSignInServes({ pairedByUserId: "ana" }, "ana")).toBe(true);
    for (const owner of ["bia", null, undefined]) expect(ownSignInServes({ pairedByUserId: "ana" }, owner)).toBe(false);
  });

  /*
   * The rule had a dozen copies, and one of them refused what the screen allowed. Whoever connected a plan is compared
   * with the agent's owner in `plan-access.ts` alone. Judging a person (the right hand's reader) is another question.
   */
  test("no other file of the engine compares a plan's person with the agent's owner", async () => {
    const src = new URL("../src/", import.meta.url).pathname;
    const plan = String.raw`(?:\w+\??\.)?(?:createdBy|pairedByUserId|paired_by_user_id)`;
    const owner = String.raw`(?:\w+\??\.)*(?:ownerUserId|agentOwner|owner_user_id)`;
    const compared = (a: string, b: string) => [
      String.raw`${a}\s*[!=]==?\s*${b}\b`,
      String.raw`eq\(\s*${a},\s*${b}\b`,
      String.raw`${a}\s*=\s*"?(?:agents"?\.)?"?${b}\b(?!\s*[:,}])`,
    ];
    const rule = new RegExp([...compared(plan, owner), ...compared(owner, plan)].join("|"));
    const copies: string[] = [];
    for await (const file of new Glob("**/*.ts").scan(src)) {
      if (file === "plan-access.ts") continue;
      const lines = (await Bun.file(src + file).text()).split("\n");
      lines.forEach((line, i) => {
        if (rule.test(line)) copies.push(`${file}:${i + 1} ${line.trim()}`);
      });
    }
    expect(copies).toEqual([]);
  });
});
