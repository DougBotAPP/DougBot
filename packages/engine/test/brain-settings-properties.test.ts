import { afterEach, expect, test } from "bun:test";
import { GEMINI_ANY_OS_PROTOCOL, MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  brainOptions,
  canTalkTo,
  deleteMachine,
  getAgent,
  getAgentBrain,
  setAgentBrain,
  setAgentComputerTarget,
  setAgentsComputerTarget,
  takeBackPlan,
} from "../src";
import { workingsOpenTo } from "../src/audience";
import { computerBrainUnavailable } from "../src/brains/select";
import { addMember, adminRoleId, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { storeAudience } from "./store-audience";

const cli = { version: "1", loggedIn: true };
const detectedAt = "2026-12-01T00:00:00Z";
const installed = { claude: cli, codex: cli, detectedAt };

test("2bcbab0d76 caba43aad5: the picker and a turn agree for every combination of CLI installs, switches and commands", () => {
  const switches = [
    null,
    { claude: false, codex: false },
    { claude: true, codex: false },
    { claude: false, codex: true },
    { claude: true, codex: true },
  ];
  const reports = [installed, { claude: cli, detectedAt }, { codex: cli, detectedAt }, { detectedAt }];
  const desk = {
    id: "brain-options",
    name: "Desk",
    orgId: "org",
    pairedByUserId: "owner",
    os: "linux",
    protocol: MACHINE_PROTOCOL_VERSION,
    online: true,
    lastSeenAt: null,
    deletedAt: null,
  };
  for (const tools of switches) {
    for (const commands of [false, true]) {
      const access = tools && { tools: { ...tools, commands }, folders: [] };
      for (const executors of reports) {
        const machine = { ...desk, execAllowed: commands, access, executors };
        const options = brainOptions(machine);
        for (const [kind, tool] of [
          ["claude_code", "claude"],
          ["codex", "codex"],
        ] as const) {
          const option = options.find((o) => o.kind === kind);
          const available = tool in executors && (tools?.[tool] ?? commands);
          const label = JSON.stringify({ kind, commands, tools, executors });
          expect(option?.available, label).toBe(available);
          expect(computerBrainUnavailable(kind, machine.id, machine) === null, label).toBe(available);
          if (available) expect(option?.reason, label).toBeUndefined();
          else if (!tools && !commands) expect(option?.reason, label).toBe("exec_off");
          else expect(option?.reason, label).toBe(tool in executors ? "tool_off" : "not_installed");
        }
      }
    }
  }
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

async function computer(f: Fixture, name: string) {
  const { machineId } = await pairMachine(f, f.owner.id, f.org.id, {
    name,
    protocol: MACHINE_PROTOCOL_VERSION,
    exec: true,
  });
  await f.db.update(schema.machines).set({ executors: installed }).where(eq(schema.machines.id, machineId));
  return machineId;
}

async function workspace() {
  const f = await setup();
  fixture = f;
  const { db, owner, org, agent } = f;
  const machineId = await computer(f, "Desk");
  await setAgentComputerTarget(f, owner.id, org.id, agent.id, machineId);
  const account = async (createdBy: string, kind: "claude_code" | "codex") => {
    const id = crypto.randomUUID();
    await db.insert(schema.machineAccounts).values({
      orgId: org.id,
      machineId,
      id,
      createdBy,
      kind,
      label: kind,
      shared: true,
      serves: "everyone",
    });
    return { brain: kind, account: id };
  };
  const row = async () => {
    const saved = await getAgent(db, org.id, agent.id);
    if (!saved) throw new Error("Missing agent");
    return saved;
  };
  return { f, machineId, account, row };
}

test("f61b613257: every system refusal in the picker also blocks saving the CLI without disturbing the current plan", async () => {
  const { f, machineId, row } = await workspace();
  const { db, owner, org, agent } = f;
  const executors = { ...installed, grok: cli, cursor: cli, antigravity: cli };
  for (const os of ["linux", "windows", "darwin", "other"]) {
    for (const protocol of [GEMINI_ANY_OS_PROTOCOL - 1, GEMINI_ANY_OS_PROTOCOL]) {
      await db.update(schema.machines).set({ os, protocol, executors }).where(eq(schema.machines.id, machineId));
      const { options } = await setAgentBrain(f, owner.id, org.id, agent.id, { brain: "claude_code" });
      const windowsRestriction = os === "windows" ? "system" : undefined;
      // Since ADR 0143's amendment, Gemini runs on macOS and Windows from this protocol onward.
      const gemini =
        os !== "linux" && protocol < GEMINI_ANY_OS_PROTOCOL ? "runner_old" : os === "other" ? "system" : undefined;
      for (const [brain, reason] of [
        ["cursor", windowsRestriction],
        ["grok", windowsRestriction],
        ["antigravity", gemini],
      ] as const) {
        const label = JSON.stringify({ os, protocol, brain });
        const option = options.find((o) => o.kind === brain);
        expect(option?.reason, label).toBe(reason);
        expect(option?.available, label).toBe(!reason);
        const pick = () => setAgentBrain(f, owner.id, org.id, agent.id, { brain });
        if (reason) {
          const before = await row();
          await expect(pick(), label).rejects.toMatchObject({ code: "brain.unavailable", params: { brain, reason } });
          expect(await row(), label).toEqual(before);
        } else {
          expect((await pick()).brain, label).toBe(brain);
        }
      }
    }
  }
});

test("3371278515: changing plans preserves both conversation access and private workings for each stored audience", async () => {
  const { f, account, row } = await workspace();
  const { db, owner, org, agent } = f;
  const invited = await addMember(db, org.id, "member", "invited");
  const outside = await addMember(db, org.id, "member", "outside");
  const role = await adminRoleId(db, org.id);
  const claude = await account(owner.id, "claude_code");
  const codex = await account(owner.id, "codex");
  const borrowed = await account(outside.id, "codex");
  for (const mode of ["everyone", "people", "owner"] as const) {
    const before = await storeAudience(db, agent.id, { mode, userIds: [invited.id], roleIds: [role] });
    for (const onlyOwner of [undefined, true, false]) {
      for (const plan of [claude, codex, borrowed, claude, { brain: "model", account: null }]) {
        const view = await setAgentBrain(f, owner.id, org.id, agent.id, { ...plan, onlyOwner });
        expect(view.onlyOwner).toBe(false);
        const now = await row();
        expect(now).toMatchObject({
          brain: plan.brain,
          brainAccountId: plan.account,
          audienceMode: mode,
          audienceUserIds: before.audienceUserIds,
          audienceRoleIds: before.audienceRoleIds,
        });
        // Even lending a plan confers no right to see what the agent used to keep private (doug-0201).
        for (const person of [invited, outside]) {
          expect(canTalkTo(now, person.id, { talks: true, roleIds: [] })).toBe(true);
          expect(await workingsOpenTo(db, org.id, now, person.id)).toBe(
            mode === "everyone" || (mode === "people" && person === invited),
          );
        }
      }
    }
  }
});

test("a466cd7d01 57e4f62b31: neither an admin nor the owner can override paid extra usage with a stale switch", async () => {
  const { f, account, row } = await workspace();
  const { db, owner, org, agent } = f;
  const lender = await addMember(db, org.id, "member");
  const admin = await addMember(db, org.id, "admin");
  const own = await account(owner.id, "claude_code");
  const borrowed = await account(lender.id, "claude_code");
  await setAgentBrain(f, owner.id, org.id, agent.id, own);
  for (const actor of [admin, owner]) {
    for (const extraUsage of [true, false]) {
      for (const plan of [borrowed, own]) {
        // A previous release could have left this on. Moving in either direction must clear it for rollbacks.
        await db.update(schema.agents).set({ brainExtraUsage: true }).where(eq(schema.agents.id, agent.id));
        const view = await setAgentBrain(f, actor.id, org.id, agent.id, { ...plan, extraUsage });
        expect(view.extraUsage).toBe(plan === own);
        const saved = await row();
        expect(saved).toMatchObject({
          brainAccountId: plan.account,
          brainAccountLentBy: plan === own ? null : actor.id,
          brainExtraUsage: false,
        });
        // ADR 0118 made the field read-only. Replaying a different value cannot change the bill or the lender.
        const again = await setAgentBrain(f, admin.id, org.id, agent.id, { extraUsage: !extraUsage });
        expect(again.extraUsage).toBe(plan === own);
        expect(await row()).toEqual(saved);
      }
    }
  }
  await setAgentBrain(f, admin.id, org.id, agent.id, borrowed);
  await db.update(schema.agents).set({ brainExtraUsage: true }).where(eq(schema.agents.id, agent.id));
  await takeBackPlan(f, lender.id, org.id, borrowed.account, agent.id);
  expect(await row()).toMatchObject({ brainAccountId: null, brainAccountLentBy: null, brainExtraUsage: false });
  expect((await getAgentBrain(f, owner.id, org.id, agent.id)).extraUsage).toBe(true);
});

test.each(["single", "bulk", "remove"])(
  "57e4f62b31: leaving a computer clears the borrowed plan (%s)",
  async (mode) => {
    const { f, machineId, account, row } = await workspace();
    const { db, owner, org, agent } = f;
    const lender = await addMember(db, org.id, "member");
    const plan = await account(lender.id, "claude_code");
    await setAgentBrain(f, owner.id, org.id, agent.id, plan);
    await db.update(schema.agents).set({ brainExtraUsage: true }).where(eq(schema.agents.id, agent.id));
    if (mode === "remove") {
      await deleteMachine(f, owner.id, org.id, machineId);
      const detached = await row();
      expect(detached.machineId).toBeNull();
      expect(detached.brainAccountId).toBeNull();
      expect(detached.brainAccountLentBy).toBeNull();
      expect(detached.brainExtraUsage).toBe(false);
      return;
    }
    const other = await computer(f, "Laptop");
    const move = (id: string) =>
      mode === "single"
        ? setAgentComputerTarget(f, owner.id, org.id, agent.id, id)
        : setAgentsComputerTarget(f, owner.id, org.id, { machineId: id, agentIds: [agent.id] });
    await move(machineId);
    expect(await row()).toMatchObject({ brainAccountId: plan.account, brainAccountLentBy: owner.id });
    await move(other);
    const moved = await row();
    const view = await getAgentBrain(f, owner.id, org.id, agent.id);
    expect(moved.machineId).toBe(other);
    expect(moved.brainAccountId).toBeNull();
    expect(moved.brainExtraUsage).toBe(false);
    expect(view).toMatchObject({ brain: "claude_code", ownSignIn: true, account: null });
    expect({ lentBy: moved.brainAccountLentBy, extraUsage: view.extraUsage }).toEqual({
      lentBy: null,
      extraUsage: true,
    });
  },
);
