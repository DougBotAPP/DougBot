import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunConsultation } from "@dougbot/client";
import { asExchanges, firstOfRun, groupsByRun } from "@dougbot/client/lib/consult-group";
import { consultIndexOf, firstOfRunAcross } from "../../src/features/chat/consult-index";
import { agentByAnyHandleOf, mentionTintById } from "../../src/features/chat/logic";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../../src", rel), "utf8");

function makeConsult(overrides: Partial<RunConsultation>): RunConsultation {
  return {
    id: "c1",
    orgId: "o1",
    channelId: "ch1",
    threadId: null,
    runId: "r1",
    agentId: "a1",
    consultedAgentId: "a2",
    consultedRunId: "r2",
    kind: "ask",
    status: "answered",
    question: "Q",
    answer: "A",
    waiting: null,
    parentConsultationId: null,
    createdAt: "2026-12-01T10:00:00.000Z",
    answeredAt: "2026-12-01T10:00:05.000Z",
    ...overrides,
  } as RunConsultation;
}

describe("long-conversation consultation and handle indexes", () => {
  test("consultIndexOf caches by array reference and preserves first-match consultedRunId lookup", () => {
    const list = [
      makeConsult({ id: "c1", runId: "r1", consultedRunId: "cr1" }),
      makeConsult({ id: "c2", runId: "r1", consultedRunId: "cr1" }),
      makeConsult({ id: "c3", runId: "r3", consultedRunId: "cr3" }),
    ];
    const first = consultIndexOf(list);
    expect(consultIndexOf(list)).toBe(first);
    expect(first.ids).toEqual(new Set(["c1", "c2", "c3"]));
    expect(first.byConsultedRunId.get("cr1")?.id).toBe("c1");
    expect(first.byConsultedRunId.get("cr3")?.id).toBe("c3");
    expect(first.groups).toEqual(groupsByRun(asExchanges([...list])));

    const next = [...list];
    expect(consultIndexOf(next)).not.toBe(first);
  });

  test("firstOfRunAcross matches firstOfRun without concatenating arrays", () => {
    const main = [
      { id: "m2", agentRunId: "r1", createdAt: "2026-12-01T10:00:05.000Z" },
      { id: "m3", agentRunId: "r2", createdAt: "2026-12-01T10:00:01.000Z" },
    ];
    const thread = [
      { id: "t1", agentRunId: "r1", createdAt: "2026-12-01T10:00:02.000Z" },
      { id: "t2", agentRunId: "r1", createdAt: "2026-12-01T10:00:09.000Z" },
    ];
    expect(firstOfRunAcross(main, thread, "r1")).toBe(firstOfRun([...main, ...thread], "r1"));
    expect(firstOfRunAcross(main, thread, "r2")).toBe(firstOfRun([...main, ...thread], "r2"));
    expect(firstOfRunAcross(main, undefined, "missing")).toBeNull();
    expect(firstOfRunAcross(undefined, undefined, "r1")).toBeNull();
  });

  test("agentByAnyHandleOf caches handle lookup per agentById map reference", () => {
    const map = new Map([
      ["a1", { id: "a1", handle: "atlas", previousHandles: ["old-atlas"], appearance: { color: "blue" } }],
      ["a2", { id: "a2", handle: "iris", appearance: { color: "green" } }],
    ]);
    const idx1 = agentByAnyHandleOf(map);
    const idx2 = agentByAnyHandleOf(map);
    expect(idx2).toBe(idx1);
    expect(idx1.get("atlas")?.id).toBe("a1");
    expect(idx1.get("old-atlas")?.id).toBe("a1");
    expect(idx1.get("iris")?.id).toBe("a2");
    expect(mentionTintById("Atlas", map, "light")).toBeDefined();
    expect(mentionTintById("unknown", map, "light")).toBeUndefined();

    const mapCopy = new Map(map);
    expect(agentByAnyHandleOf(mapCopy)).not.toBe(idx1);
  });

  test("EdgePicker pan finalizes interrupted PUSH gestures and guards multi-touch on screen swipe", () => {
    const edge = src("features/chat/EdgePicker.tsx");
    expect(edge).toContain("} else if (was === PUSH) {");
    expect(edge).toContain("e.allTouches.length > 1");
  });

  test("EndPull guards touch-down and touch-move with pure worklet helpers and resets start state", () => {
    const endPull = src("features/chat/EndPull.tsx");
    expect(endPull).toContain("shouldStartEndPull(");
    expect(endPull).toContain("endPullMoveDecision(");
    expect(endPull).toContain("touchStart.value = { x: 0, y: 0, at: 0, moving: false };");
  });

  test("FoldedBody and useKeptWidth skip redundant LRU writes when measured size is unchanged", () => {
    expect(src("features/chat/FoldedBody.tsx")).toContain(
      "if (!Number.isFinite(measured) || measured === height) return;",
    );
    expect(src("features/chat/look.ts")).toContain(
      "if (!Number.isFinite(measured) || measured === keptSize(key)) return;",
    );
  });
});
