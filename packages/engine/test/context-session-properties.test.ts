import { afterEach, expect, test } from "bun:test";
import { SHARED_COMPUTER_PROTOCOL } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { buildRunContext, insertMessage } from "../src";
import { mentionRun, setupEach } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

const setup = setupEach(afterEach);
async function request() {
  const f = await setup();
  const { db, org, owner, general } = f;
  const message = await insertMessage(db, {
    orgId: org.id,
    channelId: general.id,
    author: { type: "person", userId: owner.id },
    body: "@dev oi",
  });
  const run = await mentionRun(f, message.id);
  return { ...f, run };
}

test("78936025ec f88bab580e: instruction edits change the session prompt while turn-specific choices leave it intact", async () => {
  const { db, run, org, agent } = await request();
  const seen = new Set<string>();
  for (const context of ["A", "B", "Sobre o projeto\n# Metas"]) {
    await db.update(schema.organizations).set({ context }).where(eq(schema.organizations.id, org.id));
    for (const instructions of ["", "Revisar", "Revisar\n# Plano"]) {
      const build = (choices: boolean) =>
        buildRunContext(db, run, { ...agent, instructions }, { maxMessages: 1, toolsAvailable: true, choices });
      const base = await build(false);
      const changed = await build(true);
      expect(changed.standingPrompt).toEqual(base.standingPrompt);
      expect(changed.sessionPrompt).toEqual(base.sessionPrompt);
      expect(base.sessionPrompt.slice(0, 3)).toEqual(base.standingPrompt);
      seen.add(JSON.stringify(base.sessionPrompt));
    }
  }
  expect(seen.size).toBe(9);
});

test("2803b88faf 852c57e842 3aa9099f46 6726c5c80f: shared folder and CPU advice follow the brain, runner and command grants", async () => {
  const { db, owner, org, run, agent } = await request();
  const { machineId } = await pairMachine({ db }, owner.id, org.id, { name: "Compute", exec: true });
  const dir = "/srv/team/shared";
  for (const system of [true, false]) {
    for (const commands of [true, false]) {
      for (const protocol of [SHARED_COMPUTER_PROTOCOL - 1, SHARED_COMPUTER_PROTOCOL, SHARED_COMPUTER_PROTOCOL + 1]) {
        await db
          .update(schema.machines)
          .set({
            protocol,
            executors: system ? { mode: "system" } : {},
            access: { folders: [{ path: dir, agents: ["*"] }], tools: { claude: true, codex: true, commands } },
          })
          .where(eq(schema.machines.id, machineId));
        for (const brain of ["claude_code", "cursor", "opencode", "grok", "antigravity", "codex", "devin"] as const) {
          const value = await buildRunContext(db, run, { ...agent, machineId, brain }, { maxMessages: 1 });
          const block = (name: string) => value.system.find((b) => b.text.startsWith(`# ${name}`))?.text ?? "";
          const folder = block("Shared folder");
          const visible = ["claude_code", "codex", "devin"].includes(brain);
          expect(folder.includes(dir)).toBe(visible);
          expect(folder.includes("cp -r --no-preserve=mode")).toBe(visible && system);
          expect(folder.includes("git repack")).toBe(visible && system);
          expect(Boolean(block("Sharing"))).toBe(system && commands && protocol >= SHARED_COMPUTER_PROTOCOL);
        }
      }
    }
  }
});
