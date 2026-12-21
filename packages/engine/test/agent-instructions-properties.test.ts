import { expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import {
  APPROVALS_LEVELS,
  buildRunContext,
  CLI_ACCESS_LEVELS,
  effectiveApprovalsLevel,
  FOLLOW_THROUGH,
  postPersonMessage,
} from "../src";
import { attachedLine, nowLine, ownFilesNote } from "../src/context";
import { setup } from "./fixtures";
import { agentRunRow, channelRoutine, fire } from "./routine-fixtures";

for (const mode of ["full", "compact", "routine"]) {
  test(`5370c7ff13 bb024413fb: ${mode} instructions agree with the tool gateway for every CLI setting`, async () => {
    const f = await setup();
    try {
      const { db, org, agent, owner, general } = f;
      const start = async () => {
        if (mode === "routine")
          return agentRunRow(f, (await fire(f, (await channelRoutine(f)).id, new Date())).agentRunId);
        const trigger = await postPersonMessage({ db, pubsub: f.pubsub }, owner.id, org.id, general.id, {
          body: "@dev confira a tarefa",
        });
        const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
        if (!run) throw Error("missing run");
        return run;
      };
      const run = await start();
      for (const cliSession of [true, false]) {
        for (const approvalsLevel of APPROVALS_LEVELS) {
          for (const cliAccess of CLI_ACCESS_LEVELS) {
            const [current] = await db
              .update(schema.agents)
              .set({ approvalsLevel, cliSession, cliAccess })
              .where(eq(schema.agents.id, agent.id))
              .returning();
            if (!current) throw Error("missing agent");
            const level = await effectiveApprovalsLevel(db, run, null);
            const ctx = await buildRunContext(db, run, current, {
              maxMessages: 30,
              toolsAvailable: true,
              answerCompact: mode === "compact",
              routine: mode === "routine",
            });
            const rules = ctx.system[0]?.text ?? "";
            const label = JSON.stringify({ cliSession, approvalsLevel, cliAccess, level });
            expect(rules.includes("You are set to always ask"), label).toBe(level === "always");
            expect(rules.includes("You are set to never ask"), label).toBe(level === "never");
            if (mode !== "compact") expect(rules.includes(FOLLOW_THROUGH), label).toBe(level !== "always");
            if (mode === "routine") {
              const brief = systemText(ctx.system).split("# This is a routine run")[1];
              expect(brief).toBeDefined();
              expect(brief?.includes("You are set to always ask"), label).toBe(level === "always");
              expect(brief?.includes("You are set to never ask"), label).toBe(level === "never");
            }
          }
        }
      }
    } finally {
      await f.close();
    }
  });
}

test("7aa6a4ddc9: only an incoming attachment carries the instruction to open it", () => {
  for (const size of [0, 1, 2, 6]) {
    const files = Array.from({ length: size }, (_, i) => ({ id: crypto.randomUUID(), title: `anexo 📎 ${i}` }));
    for (const noise of [[], [null, {}, { id: 42 }]]) {
      const meta = { artifacts: [...noise, ...files] };
      const incoming = attachedLine({ meta });
      const ours = ownFilesNote(meta);
      expect(incoming.match(/open each with read_artifact/g) ?? []).toHaveLength(size ? 1 : 0);
      expect(ours).not.toContain("open each");
      for (const file of files) for (const text of [ours, incoming]) expect(text).toContain(file.id);
    }
  }
});

test("c059b8a3ce: the date and 24-hour time have a stable separator across time zones and clock changes", () => {
  for (const timeZone of ["UTC", "America/New_York", "Asia/Kathmandu", "Pacific/Kiritimati", "Europe/London"]) {
    const read = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "short",
      day: "numeric",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    for (const at of [
      "2024-02-29T00:00Z",
      "2024-03-10T07:01Z",
      "2024-11-03T05:30Z",
      "2024-11-03T06:30Z",
      "2024-12-31T23:59Z",
    ]) {
      const now = new Date(at);
      const p = Object.fromEntries(read.formatToParts(now).map(({ type, value }) => [type, value]));
      expect(nowLine(timeZone, null, null, now)).toBe(
        `# Now\n${p.weekday}, ${p.month} ${p.day}, ${p.year}, ${p.hour}:${p.minute} (${timeZone}).`,
      );
    }
  }
});
