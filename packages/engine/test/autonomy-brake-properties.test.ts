import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  brakeWakes,
  insertMessage,
  LATER_LOOKS,
  LATER_MAX_LOOKS,
  type RunAuthority,
  selfStarted,
  signatureOf,
  UNREQUESTED_OPEN_PER_SLOT,
  unrequested,
} from "../src";
import { type Fixture, setupEach } from "./fixtures";

const setup = setupEach(afterEach);

test("957859359e a routine brief carries its creator's go, a report starts independent work", () => {
  const requested: (RunAuthority | null)[] = [
    null,
    { kind: "person", personId: "p" },
    { kind: "routine", personId: null, brief: null },
  ];
  for (const a of requested) expect([unrequested(a), selfStarted(a)]).toEqual([false, false]);
  for (const reason of ["routine", "routine_report", "agent", "app", "meeting"] as const) {
    const a = { kind: "unattended", personId: null, reason } as const;
    expect([unrequested(a), selfStarted(a)]).toEqual([true, reason === "agent"]);
  }
});

const board = "https://dash42.example.org/overview?org=7#8";
const item = (id: number) => `https://alerts.example.org/issues/${id}`;
test("d032f9cdc6 the first item link determines the alert even after dashboards and fenced examples", () => {
  for (const head of ["Review requested", "TypeError in checkout", "Relatório diário"]) {
    for (const prefix of [
      "",
      board,
      "HTTPS://error.example.org/stats?ref=8",
      "\x60\x60\x60" + item(3) + "\x60\x60\x60 " + board,
    ]) {
      const lead = `${head} @ada ${prefix}`;
      expect(signatureOf(lead)?.alert).toBe(head.startsWith("TypeError"));
      for (const id of [1, 2, 10, 101])
        for (const suffix of ["", "/?ref=10", "#events"]) {
          const sig = signatureOf(`${lead}\n${item(id)}${suffix} ${item(900)}`);
          expect(sig?.alert).toBe(true);
          expect(sig?.key).toBe(signatureOf(item(id))?.key);
          expect(sig?.key).not.toBe(signatureOf(item(900))?.key);
        }
    }
  }
});

function report(f: Fixture, body: string) {
  return insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
    body,
  });
}

test("e70c954ddc d032f9cdc6 concurrent reports claim one wake per item, generic reports never coalesce", async () => {
  const f = await setup();
  const ids = [1, 2, 1, 3, 2, 1, null, null];
  const messages = await Promise.all(ids.map((id, i) => report(f, `Daily report ${i} ${board} ${id ? item(id) : ""}`)));
  const results = await Promise.all(messages.map((m) => brakeWakes(f, m, [f.agent.id], { triage: false })));
  for (const id of new Set(ids)) {
    const group = results.filter((_, i) => ids[i] === id);
    const starts = id === null ? group.length : 1;
    expect(group.filter((r) => r.wake.includes(f.agent.id))).toHaveLength(starts);
    expect(group.filter((r) => r.held.get(f.agent.id) === "linked")).toHaveLength(group.length - starts);
  }
});

test("1117468f81 2ff4b9fd74 7b6ad978b9 active and parked caps defer hand-offs only until the final retry", async () => {
  const f = await setup();
  const { db, org, agent, general } = f;
  const { agents, agentRuns, autonomySignals } = schema;
  const agentId = agent.id,
    orgId = org.id,
    channelId = general.id;
  const message = await report(f, "Hand-off for review");
  for (const slots of [1, 2]) {
    await db
      .update(agents)
      .set({ autonomyBrakes: { maxUnrequested: slots } })
      .where(eq(agents.id, agentId));
    for (const status of ["queued", "running", "waiting_approval", "waiting_input"] as const) {
      const limit = slots * (status.startsWith("waiting") ? UNREQUESTED_OPEN_PER_SLOT : 1);
      const triggers = await Promise.all(Array.from({ length: limit }, (_, i) => report(f, `Report ${i}`)));
      await db
        .insert(autonomySignals)
        .values(triggers.map((m) => ({ orgId, agentId, kind: "wake", messageId: m.id, channelId })));
      for (const [i, m] of triggers.entries()) {
        await db.insert(agentRuns).values({
          orgId,
          agentId,
          channelId,
          threadRootId: m.id,
          triggerMessageId: m.id,
          trigger: "mention",
          hop: 2,
          status,
        });
        if (i < limit - 2) continue;
        for (const look of [0, LATER_LOOKS - 1, LATER_LOOKS, LATER_MAX_LOOKS - 1, LATER_MAX_LOOKS]) {
          const out = await brakeWakes(f, message, [agentId], { triage: false, look });
          const held = i + 1 === limit && look < LATER_MAX_LOOKS;
          expect(out.held.get(agentId)).toBe(held ? "later" : undefined);
          expect(out.wake).toEqual(held ? [] : [agentId]);
        }
      }
      await db.update(agentRuns).set({ status: "done" }).where(eq(agentRuns.agentId, agentId));
    }
  }
  expect(await db.select().from(autonomySignals).where(eq(autonomySignals.kind, "digest"))).toHaveLength(0);
});
