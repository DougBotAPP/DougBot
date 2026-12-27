import { describe, expect, test } from "bun:test";
import type { StudioBoard, StudioOutput, StudioProject, StudioStart } from "@dougbot/ui/app-api";
import {
  draftConflict,
  editShot,
  fitsStudio,
  latestMaster,
  milliseconds,
  moveFootage,
  moveShot,
  positionShot,
  productionAction,
  productionMetrics,
  sceneLocked,
  startInput,
  uploadFootage,
  validScene,
  validVoice,
  working,
} from "../../src/features/review/studio-logic";
import { studioWords } from "../../src/features/review/studio-words";
import { pickedFile } from "../../src/features/review/team-logic";

const input: StudioStart = {
  brief: "  Uma visita ao café  ",
  client: "Marca",
  language: "pt",
  aspect: "9:16",
  preference: "balanced",
  count: 4,
  bible: "",
  sources: [],
  mode: "plan",
  remember: false,
};
const shot = { label: "Entrada", prompt: "Entra pela porta", seconds: 5, camera: "", narration: "" };
const board: StudioBoard = {
  title: "Um café",
  summary: "",
  bible: "",
  scenes: [
    { ...shot, sourceIndex: 0, startMs: 0, endMs: 5000 },
    { ...shot, label: "Mesa", sourceIndex: 1, startMs: 0, endMs: 5000 },
  ],
};
const output: StudioOutput = {
  kind: "master",
  version: 1,
  aspect: "9:16",
  durationMs: 10_000,
  reviewId: "review",
  artifactId: "file",
  createdAt: "2026-12-27",
};
const project: StudioProject = {
  id: "id",
  revision: 5,
  title: board.title,
  client: input.client,
  stage: "ready",
  updatedAt: "2026-12-27",
  createdAt: "2026-12-27",
  cadence: "off",
  input: { ...input, sources: ["a", "b"] },
  clips: ["a", "b"],
  memory: "",
  spent: 0,
  board,
  sources: [
    { name: "a.mov", durationMs: 6000 },
    { name: "b.mov", durationMs: 12000 },
  ],
  outputs: [output],
  review: {
    status: "changes",
    notes: [],
    scenes: [
      { label: "Entrada", startMs: 0, endMs: 5000, approved: true },
      { label: "Mesa", startMs: 5000, endMs: 10000, approved: false },
    ],
  },
};

describe("video studio on the phone", () => {
  test("moving a clip keeps upload identities and ignores invalid destinations", () => {
    const files = ["a", "b", "c"].map((name) => pickedFile({ uri: `file:///${name}.mp4` }, name));
    const moved = moveFootage(files, 2, 0);
    expect(moved[0]).toBe(files[2]);
    expect(moved[2]).toBe(files[1]);
    for (const to of [-1, 0, 0.5, 3, NaN]) expect(moveFootage(files, 0, to)).toBe(files);
  });

  test("moving directly to another position cannot shift a locked shot or change a rendered master", () => {
    const three = { ...board, scenes: [...board.scenes, { ...shot, label: "Fim" }] };
    const free = { ...project, outputs: [], review: undefined };
    const moved = positionShot(free, three, 2, 0);
    expect(moved.scenes).toEqual([three.scenes[2], three.scenes[0], three.scenes[1]]);
    expect(positionShot({ ...free, outputs: [output] }, three, 2, 0)).toBe(three);
    const review = {
      status: "in_review" as const,
      notes: [],
      scenes: three.scenes.map(({ label }, i) => ({
        label,
        approved: i === 1,
        startMs: i * 5000,
        endMs: (i + 1) * 5000,
      })),
    };
    expect(positionShot({ ...free, review }, three, 2, 0)).toBe(three);
    expect(positionShot({ ...free, review }, three, 0, 2)).toBe(three);
  });

  test("manual results distinguish zero from missing data and keep the drop within the master", () => {
    const results = (views: string, retention: string, drop = "") =>
      productionMetrics(views, retention, drop, "ok", 10000);
    expect(results("1", "0")).toEqual({ views: 1, retention: 0, notes: "ok" });
    expect(results("20", "44,5", "9,123")).toEqual({ views: 20, retention: 44.5, dropAtMs: 9123, notes: "ok" });
    expect(results("20", "100", "10")?.dropAtMs).toBe(10000);
    for (const views of ["", "0", "-1", "1.5", "1e4", "1000000000001"]) expect(results(views, "20")).toBeNull();
    for (const percent of ["", " ", "-1", "101", "100.01", "%"]) expect(results("20", percent)).toBeNull();
    for (const drop of ["10.001", "-1", "0.0001", "NaN"]) expect(results("20", "90", drop)).toBeNull();
    expect(productionMetrics("1", "0", "", "a".repeat(501), 10000)).toBeNull();
  });

  test("ideas always start as plans, footage keeps the selected workflow and order", () => {
    for (const mode of ["auto", "local", "plan"] as const) {
      expect(startInput({ ...input, mode })).toMatchObject({ brief: "Uma visita ao café", mode: "plan" });
      const sources = ["b", "a"];
      expect(startInput({ ...input, sources, mode })).toMatchObject({ sources, mode });
    }
    for (const count of [0, 41, 3.5, NaN]) expect(startInput({ ...input, count })).toBeNull();
    for (const count of [1, 40]) expect(startInput({ ...input, count })?.count).toBe(count);
    expect(startInput({ ...input, brief: " \n " })).toBeNull();
    const sources = Array.from({ length: 20 }, (_, i) => String(i));
    expect(startInput({ ...input, sources })?.sources).toHaveLength(20);
    expect(startInput({ ...input, sources: [...sources, "other"] })).toBeNull();
  });

  test("cancel even on the last transfer prevents production, retry reuses completed artifacts", async () => {
    const files = ["one", "two"].map((n) => pickedFile({ uri: `file:///${n}.mp4` }, n));
    const saved = new Map();
    const controller = new AbortController();
    const calls: string[] = [];
    const send = async (file: (typeof files)[number], i: number) => {
      calls.push(file.name);
      if (i === 1) controller.abort();
      return file.name;
    };
    expect(await uploadFootage(files, saved, controller.signal, send)).toBeNull();
    const retry = await uploadFootage([...files].reverse(), saved, new AbortController().signal, send);
    expect(retry).toEqual(["two.mp4", "one.mp4"]);
    expect(calls).toEqual(["one.mp4", "two.mp4"]);
    expect(await uploadFootage(Array(21).fill(files[0]), saved, new AbortController().signal, send)).toBeNull();
  });

  test("the total accounts for earlier picks and a reference image stays out of the footage", () => {
    const file = pickedFile({ uri: "file:///raw.mov", fileSize: 2 * 1024 ** 3 }, "video");
    const full = Array(4).fill(file);
    expect(fitsStudio(full)).toBe(true);
    expect(fitsStudio([...full, { ...file, size: 1 }])).toBe(false);
    expect(startInput({ ...input, mode: "auto", referenceId: "image" })).toMatchObject({
      mode: "plan",
      referenceId: "image",
      sources: [],
    });
    expect(validVoice("voice_1")).toBe(true);
    expect(startInput({ ...input, voice: "bad voice" })).toBeNull();
  });

  test("moving a shot carries its trim and source with it, only before the master", () => {
    const before = { ...project, outputs: [], review: undefined };
    const moved = moveShot(before, board, 0, 1);
    expect(moved.scenes).toEqual([board.scenes[1], board.scenes[0]]);
    expect(moveShot(before, moved, 1, -1)).toEqual(board);
    expect(moveShot(before, board, 0, -1)).toBe(board);
    expect(moveShot({ ...project, review: undefined }, board, 0, 1)).toBe(board);
    expect(moveShot({ ...project, outputs: [] }, board, 0, 1)).toBe(board);
    expect(sceneLocked({ ...project, review: { status: "locked", notes: [], scenes: [] } }, 1)).toBe(true);
  });

  test("failure halfway leaves the remaining footage for the next try", async () => {
    const files = ["one", "two", "three"].map((n) => pickedFile({ uri: `file:///${n}.mp4` }, n));
    const saved = new Map();
    const { signal } = new AbortController();
    const calls: number[] = [];
    const send = async (_file: (typeof files)[number], i: number) => {
      calls.push(i);
      if (calls.length === 2) throw new Error("offline");
      return String(i);
    };
    await expect(uploadFootage(files, saved, signal, send)).rejects.toThrow("offline");
    expect(await uploadFootage(files, saved, signal, send)).toEqual(["0", "1", "2"]);
    expect(calls).toEqual([0, 1, 1, 2]);
  });

  test("only a clean quote can be confirmed, with the sum of new shots and zero for reused shots", () => {
    const price = { model: "model", quality: "hd", credits: 17, seconds: 4 };
    const quoted = { ...project, stage: "quoted" as const, prices: [price, null, { ...price, credits: 12 }] };
    expect(productionAction(quoted, false)).toEqual({ kind: "produce", credits: 29 });
    expect(productionAction({ ...quoted, prices: [null, null] }, false)).toEqual({ kind: "produce", credits: 0 });
    expect(productionAction({ stage: "quoted" }, false)).toEqual({ kind: "produce", credits: 0 });
    expect(productionAction({ ...quoted, framesOnly: true }, false)).toEqual({
      kind: "produce",
      credits: 29,
      framesOnly: true,
    });
    expect(productionAction(quoted, true)).toBeNull();
    for (const stage of ["planning", "quoting", "generating", "rendering"] as const) {
      expect(working(stage)).toBe(true);
      expect(productionAction({ ...quoted, stage }, false)).toBeNull();
    }
    for (const stage of ["draft", "ready", "stopped", "failed"] as const) {
      expect(working(stage)).toBe(false);
      expect(productionAction({ ...quoted, stage }, false)).toBeNull();
    }
  });

  test("a newer derivative cannot replace the master and its scene locks", () => {
    const newer = { ...output, version: 2, reviewId: "newer" };
    const other = { ...output, kind: "short" as const, version: 3, reviewId: "teaser" };
    expect(latestMaster([newer, output, other])).toBe(newer);
    expect(latestMaster([other])).toBeUndefined();
    expect(editShot(project, board, 0, { caption: "x" })).toBe(board);
    expect(editShot(project, board, 1, { sourceIndex: 0 })).toBe(board);
    expect(editShot({ ...project, outputs: [] }, board, 1, { sourceIndex: 0 }).scenes[1]?.sourceIndex).toBe(0);
    const changed = editShot(project, board, 1, { startMs: 1000, endMs: 3500 });
    expect(changed.scenes[1]?.seconds).toBe(2.5);
    expect(changed.scenes[0]).toBe(board.scenes[0]);
    expect(board.scenes[1]?.seconds).toBe(5);
    expect(sceneLocked({ ...project, review: { status: "approved", scenes: [], notes: [] } }, 1)).toBe(true);
  });

  test("returning from review checks both the revision and newly approved shots", () => {
    const draft = { revision: project.revision, board: editShot(project, board, 1, { label: "Nova" }) };
    expect(draftConflict(structuredClone(project), draft)).toBe(false);
    expect(draftConflict({ ...project, revision: 6 }, draft)).toBe(true);
    expect(
      draftConflict(
        {
          ...project,
          review: {
            status: "in_review",
            notes: [],
            scenes: project.review?.scenes.map((s) => ({ ...s, approved: true })) ?? [],
          },
        },
        draft,
      ),
    ).toBe(true);
    expect(draftConflict(project, { revision: 5, board: { ...board, bible: "New" } })).toBe(true);
  });

  test("trims use millisecond precision in both languages and fit the chosen file", () => {
    expect(milliseconds("1,023")).toBe(1023);
    expect(milliseconds("1.023")).toBe(1023);
    for (const value of ["", "-2", "Infinity", "1,5.1", "1.2345"]) expect(milliseconds(value)).toBeNaN();
    const source = { ...shot, sourceIndex: 0, startMs: 100, endMs: 6000 };
    expect(validScene(source, project.sources)).toBe(true);
    for (const endMs of [99, 100, 6001, NaN]) expect(validScene({ ...source, endMs }, project.sources)).toBe(false);
    expect(validScene({ ...source, sourceIndex: 9 }, project.sources)).toBe(false);
    expect(validScene({ ...shot, seconds: 3 }, [])).toBe(true);
    expect(validScene({ ...shot, seconds: 10 }, [])).toBe(true);
    for (const seconds of [2, 3.5, 11]) expect(validScene({ ...shot, seconds }, [])).toBe(false);
  });

  test("both production confirmations name the number of credits", () => {
    expect(studioWords("pt-BR").confirm(1)).toBe("Produzir por 1 crédito?");
    expect(studioWords("en-US").confirm(24)).toBe("Produce for 24 credits?");
  });
});
