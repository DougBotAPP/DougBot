import { describe, expect, test } from "bun:test";
import type { Memory } from "../src/api/types";
import { anyOverlap, findMemories, memorySky, SKY_MEMORIES } from "../src/lib/memory-sky";

const NOW = Date.parse("2026-11-21T12:00:00Z");
const memory = (id: string, agentId: string, uses: number, text = `Lembrança ${id} sobre um assunto longo`): Memory =>
  ({
    id,
    agentId,
    kind: "fact",
    text,
    source: "",
    uses,
    lastUsedAt: uses > 5 ? "2026-11-21T08:00:00Z" : null,
    pinned: false,
    archived: false,
    lowTrust: false,
    verified: false,
    supersedes: null,
    editedByUserId: null,
    updatedAt: "2026-11-20T08:00:00Z",
  }) as Memory;
const agents = [
  { id: "a1", name: "Doug" },
  { id: "a2", name: "Rosa" },
  { id: "a3", name: "Sony" },
  { id: "a4", name: "Kiara" },
];
const many = (count: number) =>
  Array.from({ length: count }, (_, i) => memory(`m${i}`, agents[i % agents.length]?.id ?? "a1", (i * 7) % 23));
const text = (m: Memory) => m.text;

describe("Memória's constellation (docs/adr/doug-0055-redesign-vidro.md)", () => {
  test("no two names overlap and none leaves the sky, at the web's and the phone's widths, full or sparse", () => {
    for (const [width, height] of [
      [1000, 420],
      [358, 300],
      [700, 360],
    ] as const) {
      for (const count of [1, 5, 24, 80]) {
        for (const picked of [null, "m3"]) {
          const sky = memorySky(many(count), agents, { width, height, now: NOW, picked, text });
          expect(anyOverlap(sky.labels)).toBe(false);
          for (const l of sky.labels) {
            expect(l.x).toBeGreaterThanOrEqual(0);
            expect(l.y).toBeGreaterThanOrEqual(0);
            expect(l.x + l.width).toBeLessThanOrEqual(width);
            expect(l.y + l.height).toBeLessThanOrEqual(sky.height);
          }
        }
      }
    }
  });

  test("the most used, at most 60; each agent's name shown; the picked memory named; recent ones lit", () => {
    const sky = memorySky(many(80), agents, { width: 1000, height: 420, now: NOW, picked: "m3", text });
    expect(sky.stars).toHaveLength(SKY_MEMORIES);
    expect(sky.agents.map((a) => a.name).sort()).toEqual(["Doug", "Kiara", "Rosa", "Sony"]);
    expect(sky.labels.filter((l) => l.id.startsWith("agent:"))).toHaveLength(4);
    expect(sky.labels.some((l) => l.id === "m3")).toBe(true);
    expect(sky.stars.find((s) => s.uses > 5)?.recent).toBe(true);
    expect(sky.stars.find((s) => s.uses <= 5)?.recent).toBe(false);
  });

  test("narrow: the clusters in two columns, none reaching into another's, the sky as tall as its rows", () => {
    const sky = memorySky(many(40), agents, { width: 326, height: 300, now: NOW, text });
    expect(sky.height).toBeGreaterThan(300);
    const near = (s: { x: number; y: number; agentId: string }) =>
      [...sky.agents].sort((a, b) => Math.hypot(a.x - s.x, a.y - s.y) - Math.hypot(b.x - s.x, b.y - s.y))[0]?.id;
    for (const s of sky.stars) expect(near(s)).toBe(s.agentId);
    expect(sky.labels.filter((l) => l.id.startsWith("agent:"))).toHaveLength(4);
  });

  test("one agent sits in the middle; archived memories and unknown agents stay out", () => {
    const list = [memory("x", "a1", 3), { ...memory("y", "a1", 9), archived: true }, memory("z", "gone", 4)];
    const sky = memorySky(list, agents, { width: 600, height: 300, now: NOW, text });
    expect(sky.agents).toEqual([{ id: "a1", name: "Doug", x: 300, y: 150, count: 1 }]);
    expect(sky.stars.map((s) => s.id)).toEqual(["x"]);
  });

  test("a search reads the line, the text and the agent's name", () => {
    const list = [memory("a", "a1", 1, "Cliente prefere vídeos curtos"), memory("b", "a2", 1, "Fechamento na sexta")];
    const name = (id: string) => agents.find((a) => a.id === id)?.name ?? "";
    expect(findMemories(list, "vídeos", name).map((m) => m.id)).toEqual(["a"]);
    expect(findMemories(list, "rosa sexta", name).map((m) => m.id)).toEqual(["b"]);
    expect(findMemories(list, "  ", name)).toEqual([]);
  });
});
