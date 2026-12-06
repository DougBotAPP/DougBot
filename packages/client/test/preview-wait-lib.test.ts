import { describe, expect, test } from "bun:test";
import { GROUP_FACES, GROUP_MARK, groupFaces } from "../src/lib/group-faces";
import { PREVIEW_WAIT_MS, previewGivesWay, VIEW_WAIT_MS } from "../src/lib/preview-wait";

describe("a file's preview gives way to its row", () => {
  test("a card waits a few seconds, a file's own screen longer", () => {
    expect(PREVIEW_WAIT_MS).toBeGreaterThanOrEqual(6000);
    expect(PREVIEW_WAIT_MS).toBeLessThanOrEqual(8000);
    expect(VIEW_WAIT_MS).toBeGreaterThan(PREVIEW_WAIT_MS);
  });

  test("past its time while still waiting: the row", () => {
    expect(previewGivesWay({ failed: false, waiting: true, waitedMs: PREVIEW_WAIT_MS - 1 })).toBe(false);
    expect(previewGivesWay({ failed: false, waiting: true, waitedMs: PREVIEW_WAIT_MS })).toBe(true);
    expect(previewGivesWay({ failed: false, waiting: true, waitedMs: PREVIEW_WAIT_MS }, VIEW_WAIT_MS)).toBe(false);
  });

  test("a failure gives way at once; a preview that came never does", () => {
    expect(previewGivesWay({ failed: true, waiting: true, waitedMs: 0 })).toBe(true);
    expect(previewGivesWay({ failed: false, waiting: false, waitedMs: 60_000 })).toBe(false);
  });
});

describe("a group's face", () => {
  const bia = { type: "person", id: "bia" };
  const rosa = { type: "agent", id: "rosa" };
  const sony = { type: "agent", id: "sony" };
  const doug = { type: "agent", id: "doug" };
  const isDoug = (m: { id: string }) => m.id === "doug";

  test("one person in it (Bia on #general): no face, the '#'", () => {
    expect(groupFaces([bia], { photo: false })).toEqual([]);
    expect(GROUP_MARK).toBe("#");
  });

  test("one agent alone is no face either: it reads as a conversation with that agent", () => {
    expect(groupFaces([bia, rosa], { photo: false })).toEqual([]);
  });

  test("two agents, the team's before the Doug, people never", () => {
    expect(groupFaces([bia, doug, rosa, sony], { photo: false, isDoug })).toEqual([rosa, sony]);
    expect(groupFaces([doug, bia, rosa], { photo: false, isDoug })).toEqual([rosa, doug]);
    expect(groupFaces([doug, bia, rosa], { photo: false, isDoug })).toHaveLength(GROUP_FACES);
  });

  test("a list of agents (no type) counts as agents; a photo wins over faces", () => {
    const agents = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(groupFaces(agents, { photo: false })).toEqual([{ id: "a" }, { id: "b" }]);
    expect(groupFaces(agents, { photo: true })).toEqual([]);
  });
});
