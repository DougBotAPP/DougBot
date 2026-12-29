import { expect, test } from "bun:test";
import { stopsMovedOn, toolItemsLive, toolItemsSaved, type Work } from "../src/lib/work";
import type { LiveWork } from "../src/realtime/streams";

type Call = Extract<LiveWork, { kind: "call" }>;
const call = (tool: string, flags: Partial<Call> = {}): Call => ({
  kind: "call",
  id: tool,
  tool,
  connector: null,
  detail: null,
  code: { language: "sh", source: "pwd" },
  output: [],
  running: false,
  ...flags,
});

// 261d4a2bf6, d588104b9b, a27b24a513, 5d24a44049, befa8d3af1, 8e1e00c201, 3553f5e882.
test("only a later usable call of the same tool fixes a slip, or the agent is still retrying it", () => {
  const flags = [
    { slip: true, failed: true },
    { failed: true },
    { held: true },
    { running: true },
    { autoApproved: { by: "u", reads: true } },
  ];
  const options = ["list_issues", "create_issue"].flatMap((tool) => flags.map((f) => call(tool, f)));
  const hidden: LiveWork[] = [call("react"), call("find_tools"), call("say_now"), { kind: "steer", messageId: "m" }];
  for (const first of options)
    for (const second of options)
      for (const third of options) {
        const calls = [first, second, third];
        const mixed = calls.flatMap((c) => [c, ...hidden]);
        for (const stopped of [false, true]) {
          const expected = calls.map((c, i) => {
            const later = calls.slice(i + 1);
            const retry = !stopped && later.every((d) => d.tool === c.tool && d.slip);
            const worked = later.some((d) => d.tool === c.tool && !d.failed && !d.held && !(stopped && d.running));
            const quiet = !!c.slip && (retry || worked);
            const live = !stopped && (c.running || (c.slip && !later.length));
            return [
              c.tool,
              live ? "run" : quiet || c.running || c.held ? "stop" : c.failed ? "fail" : "done",
              quiet,
              c.autoApproved,
            ];
          });
          const lines = toolItemsLive(mixed, stopped).map((item) =>
            item.kind === "call" ? [item.line.tool, item.line.state, !!item.line.slip, item.line.autoApproved] : item,
          );
          expect(lines).toEqual(expected);
        }
        const work: Work = {
          steps: calls.map((c, i) => ({
            kind: "readingIssues",
            key: String(i),
            tool: c.tool,
            failed: !!c.failed,
            held: c.held || c.running,
            slip: c.slip,
            ms: 1,
            count: 1,
          })),
          narration: [2, 0, 1, 1, 3].map((at, i) => ({ at, key: `s${i}`, text: "text", turn: i })),
          durationMs: 3,
          connectors: [],
        };
        const saved = toolItemsSaved(work);
        expect(saved.map((item) => item.key)).toEqual(["s1", "0", "s2", "s3", "1", "s0", "2"]);
        const done = toolItemsLive(mixed, true);
        expect(saved.flatMap((i) => (i.kind === "call" ? [i.line.state] : []))).toEqual(
          done.flatMap((i) => (i.kind === "call" ? [i.line.state] : [])),
        );
      }
});

// b06527c584. Compare every stop against the other runs, even with repeated ids and tied timestamps.
test("a stopped reply moves on exactly when its agent is busy or another run wrote later in that thread", () => {
  type Row = Parameters<typeof stopsMovedOn>[0][number];
  const rows: Row[] = [];
  for (const id of ["a", "a:b", null])
    for (const threadId of [null, "c", "b:c"]) {
      for (let i = 0; i < 16; i++)
        rows.push({
          author: { type: i === 15 ? "person" : "agent", id },
          threadId,
          agentRunId: i === 14 ? null : `${JSON.stringify([id, threadId])}-${i % 5}`,
          createdAt: new Date(Math.floor(i / 2)).toISOString(),
          meta: { notice: i === 13, canceled: i % 3 === 0 },
        });
    }
  for (const sample of [
    rows,
    rows.toReversed(),
    rows.filter((_, i) => i % 7 === 0),
    rows.slice(-10),
    ...rows.map((_, i) => rows.slice(i, i + 3)),
  ]) {
    for (const busy of [[], ["a"], ["a:b"]]) {
      const expected = new Set<string>();
      for (const m of sample) {
        if (m.author.type !== "agent" || !m.agentRunId || !m.meta?.canceled) continue;
        if (
          busy.includes(m.author.id ?? "") ||
          sample.some(
            (r) =>
              r.author.type === "agent" &&
              r.author.id === m.author.id &&
              r.threadId === m.threadId &&
              r.agentRunId &&
              r.agentRunId !== m.agentRunId &&
              !r.meta?.notice &&
              r.createdAt > m.createdAt,
          )
        )
          expected.add(m.agentRunId);
      }
      expect([...stopsMovedOn(sample, busy)]).toEqual([...expected]);
    }
  }
});
