import { describe, expect, test } from "bun:test";
import {
  buildOrthogonalPath,
  computeMapHighlight,
  groupColumnsIntoRows,
  type MapLayoutSnapshot,
  type MapPoint,
  type MapRect,
  routeMapEdges,
  simplifyPolyline,
} from "../src/components/team/team-map-routing";

const rect = (left: number, top: number, width: number, height: number): MapRect => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
  width,
  height,
});

/**
 * Checks whether an axis-aligned segment `(a -> b)` enters the strict interior of `box`
 * (shrunk by `eps` so touching a box's border at an anchor port is allowed).
 */
function segmentCrossesInterior(a: MapPoint, b: MapPoint, box: MapRect, eps = 1.5): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  if (Math.abs(a.x - b.x) < 0.5) {
    // Vertical segment
    const x = (a.x + b.x) / 2;
    return x > box.left + eps && x < box.right - eps && maxY > box.top + eps && minY < box.bottom - eps;
  }
  if (Math.abs(a.y - b.y) < 0.5) {
    // Horizontal segment
    const y = (a.y + b.y) / 2;
    return y > box.top + eps && y < box.bottom - eps && maxX > box.left + eps && minX < box.right - eps;
  }
  return false;
}

/** Realistic 2-row, 3-column canvas with 2 owners, 2 supervisors, and 6 channel columns. */
function denseLayout(): MapLayoutSnapshot {
  const people = new Map<string, MapRect>([
    ["u-1", rect(260, 24, 180, 56)],
    ["u-2", rect(460, 24, 180, 56)],
  ]);
  const supervisors = new Map<string, MapRect>([
    ["sup-1", rect(250, 136, 190, 56)],
    ["sup-2", rect(460, 136, 190, 56)],
  ]);
  // Row 0 at y=248 (height 200), Row 1 at y=480 (32px vertical gap), 24px horizontal gutters.
  const columns = [
    { id: "c-0", rect: rect(24, 248, 260, 200) },
    { id: "c-1", rect: rect(308, 248, 260, 200) },
    { id: "c-2", rect: rect(592, 248, 260, 200) },
    { id: "c-3", rect: rect(24, 480, 260, 180) },
    { id: "c-4", rect: rect(308, 480, 260, 180) },
    { id: "none", rect: rect(592, 480, 260, 180) },
  ];
  const agents = new Map([
    ["a-0", { id: "a-0", colId: "c-0", centerY: 320, collapsed: false }],
    ["a-0b", { id: "a-0b", colId: "c-0", centerY: 400, collapsed: false }],
    ["a-1", { id: "a-1", colId: "c-1", centerY: 340, collapsed: false }],
    ["a-2", { id: "a-2", colId: "c-2", centerY: 330, collapsed: false }],
    ["a-3", { id: "a-3", colId: "c-3", centerY: 560, collapsed: false }],
    ["a-4", { id: "a-4", colId: "c-4", centerY: 570, collapsed: false }],
    ["a-5", { id: "a-5", colId: "none", centerY: 550, collapsed: false }],
  ]);
  return { canvasWidth: 876, canvasHeight: 720, people, supervisors, columns, agents };
}

describe("team-map orthogonal bus routing", () => {
  test("simplifyPolyline collapses collinear waypoints and buildOrthogonalPath rounds every bend", () => {
    const simplified = simplifyPolyline([
      { x: 10, y: 10 },
      { x: 10, y: 30 },
      { x: 10, y: 60 },
      { x: 100, y: 60 },
      { x: 100, y: 120 },
    ]);
    expect(simplified).toEqual([
      { x: 10, y: 10 },
      { x: 10, y: 60 },
      { x: 100, y: 60 },
      { x: 100, y: 120 },
    ]);
    const path = buildOrthogonalPath(simplified, 8);
    expect(path).toContain("Q10,60");
    expect(path).toContain("Q100,60");
    expect(path).not.toContain("NaN");
  });

  test("groupColumnsIntoRows separates wrapped CSS grid columns into ordered rows", () => {
    const layout = denseLayout();
    const rows = groupColumnsIntoRows(layout.columns);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.cols.map((c) => c.id)).toEqual(["c-0", "c-1", "c-2"]);
    expect(rows[1]?.cols.map((c) => c.id)).toEqual(["c-3", "c-4", "none"]);
  });

  test("routes owner, supervisor and consultation edges cleanly around every card and column without crossing interiors", () => {
    const layout = denseLayout();
    const edges = routeMapEdges(layout, {
      owner: [
        { personId: "u-1", colId: "c-0", agentIds: ["a-0"] },
        { personId: "u-1", colId: "c-1", agentIds: ["a-1"] },
        { personId: "u-1", colId: "c-4", agentIds: ["a-4"] },
        { personId: "u-2", colId: "c-2", agentIds: ["a-2"] },
        { personId: "u-2", colId: "none", agentIds: ["a-5"] },
      ],
      line: [
        { supId: "sup-1", agentId: "a-0" },
        { supId: "sup-1", agentId: "a-3" },
        { supId: "sup-2", agentId: "a-1" },
        { supId: "sup-2", agentId: "a-5" },
      ],
      ask: [
        // Same column
        { askerId: "a-0", targetId: "a-0b" },
        // Adjacent columns (c-0 <-> c-1)
        { askerId: "a-0", targetId: "a-1" },
        // Non-adjacent in same row (c-0 <-> c-2, must route around c-1)
        { askerId: "a-0", targetId: "a-2" },
        // Cross-row (c-0 <-> c-4)
        { askerId: "a-0", targetId: "a-4" },
      ],
    });

    expect(edges).toHaveLength(13);

    const obstacles: { label: string; rect: MapRect }[] = [
      ...[...layout.people.entries()].map(([id, r]) => ({ label: `person:${id}`, rect: r })),
      ...[...layout.supervisors.entries()].map(([id, r]) => ({ label: `sup:${id}`, rect: r })),
      ...layout.columns.map((c) => ({ label: `col:${c.id}`, rect: c.rect })),
    ];

    for (const edge of edges) {
      expect(edge.d.startsWith("M")).toBe(true);
      expect(edge.d).not.toContain("NaN");
      for (let i = 0; i < edge.points.length - 1; i++) {
        const a = edge.points[i] as MapPoint;
        const b = edge.points[i + 1] as MapPoint;
        for (const obs of obstacles) {
          expect({
            edge: edge.key,
            obstacle: obs.label,
            a,
            b,
            crossed: segmentCrossesInterior(a, b, obs.rect),
          }).toEqual({
            edge: edge.key,
            obstacle: obs.label,
            a,
            b,
            crossed: false,
          });
        }
      }
    }
  });

  test("respects connection layer toggles and skips degenerate consultations inside a collapsed column", () => {
    const layout = denseLayout();
    layout.agents.set("a-0", { id: "a-0", colId: "c-0", centerY: 270, collapsed: true });
    layout.agents.set("a-0b", { id: "a-0b", colId: "c-0", centerY: 270, collapsed: true });

    const onlyLines = routeMapEdges(
      layout,
      {
        owner: [{ personId: "u-1", colId: "c-0", agentIds: ["a-0"] }],
        line: [{ supId: "sup-1", agentId: "a-0" }],
        ask: [
          { askerId: "a-0", targetId: "a-0b" },
          { askerId: "a-0", targetId: "a-1" },
        ],
      },
      { owner: false, line: true, ask: true },
    );

    expect(onlyLines.map((e) => e.kind)).toEqual(["line", "ask"]);
    expect(onlyLines.find((e) => e.key === "a-a-0|a-0b")).toBeUndefined();
    expect(onlyLines.find((e) => e.key === "l-sup-1-a-0")?.dots[0]?.y).toBe(270);
  });

  test("computeMapHighlight isolates only the focused node and its directly connected edges and neighbors", () => {
    const layout = denseLayout();
    const edges = routeMapEdges(layout, {
      owner: [
        { personId: "u-1", colId: "c-0", agentIds: ["a-0"] },
        { personId: "u-2", colId: "c-2", agentIds: ["a-2"] },
      ],
      line: [{ supId: "sup-1", agentId: "a-0" }],
      ask: [{ askerId: "a-0", targetId: "a-1" }],
    });

    expect(computeMapHighlight(null, edges)).toBeNull();

    const byAgent = computeMapHighlight({ kind: "agent", id: "a-0" }, edges);
    expect([...(byAgent?.activeEdges ?? [])].sort()).toEqual(["a-a-0|a-1", "l-sup-1-a-0", "o-u-1-c-0"]);
    expect(byAgent?.activePeople.has("u-1")).toBe(true);
    expect(byAgent?.activePeople.has("u-2")).toBe(false);
    expect(byAgent?.activeSups.has("sup-1")).toBe(true);
    expect(byAgent?.activeAgents.has("a-1")).toBe(true);
    expect(byAgent?.activeAgents.has("a-2")).toBe(false);

    const byPerson = computeMapHighlight({ kind: "person", id: "u-2" }, edges);
    expect([...(byPerson?.activeEdges ?? [])]).toEqual(["o-u-2-c-2"]);
    expect(byPerson?.activeCols.has("c-2")).toBe(true);
    expect(byPerson?.activeCols.has("c-0")).toBe(false);
  });
});
