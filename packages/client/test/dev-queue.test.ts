import { expect, test } from "bun:test";
import type { Mission } from "../src/api/types";
import { applyDevProjectQueue, type DevProject, moveQueueMission, toggleQueueMission } from "../src/dev/logic";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const mission = (id: string, title: string) => ({ id, title }) as unknown as Mission;

test("applyDevProjectQueue orders queued missions first with 1-based positions and ignores stale IDs", () => {
  const a = uuid(1);
  const b = uuid(2);
  const c = uuid(3);
  const stale = uuid(99);
  const projects: DevProject[] = [
    { id: "loja", name: "loja", missions: [mission(a, "A"), mission(b, "B"), mission(c, "C")] },
  ];

  const out = applyDevProjectQueue(projects, { loja: [stale, c, a, c] });
  expect(out[0]?.missions.map((m) => m.title)).toEqual(["C", "A", "B"]);
  expect(out[0]?.queuedIds).toEqual([c, a]);
  expect(out[0]?.positions).toEqual({ [c]: 1, [a]: 2 });
});

test("toggleQueueMission adds, removes, and preserves other projects immutably", () => {
  const a = uuid(1);
  const b = uuid(2);
  const q0 = { site: [b] };
  const q1 = toggleQueueMission(q0, "Loja", a);
  expect(q0).toEqual({ site: [b] });
  expect(q1).toEqual({ site: [b], loja: [a] });

  const q2 = toggleQueueMission(q1, "loja", a);
  expect(q2).toEqual({ site: [b] });
});

test("moveQueueMission reorders visible queued items without stale IDs eating steps", () => {
  const a = uuid(1);
  const b = uuid(2);
  const stale = uuid(99);
  const q0 = { loja: [stale, a, b] };

  const moved = moveQueueMission(q0, "loja", b, -1, [a, b]);
  expect(moved.loja).toEqual([b, a, stale]);
  expect(moveQueueMission(moved, "loja", b, -1, [b, a])).toEqual(moved);
});

test("applyDevProjectQueue ignores Object.prototype keys like toString, constructor, and valueOf", () => {
  const a = uuid(1);
  const protoProjects: DevProject[] = [
    { id: "toString", name: "toString", missions: [mission(a, "A")] },
    { id: "constructor", name: "constructor", missions: [mission(a, "A")] },
    { id: "valueOf", name: "valueOf", missions: [mission(a, "A")] },
  ];
  const out = applyDevProjectQueue(protoProjects, {});
  for (const p of out) {
    expect(p.queuedIds).toEqual([]);
    expect(p.positions).toEqual({});
    expect(p.missions.map((m) => m.title)).toEqual(["A"]);
  }
});
