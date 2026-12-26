import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  addShape,
  arrange,
  deleteShapes,
  fillPending,
  initCanvas,
  readShapeById,
  readShapes,
  replaceCanvas,
  updateShape,
} from "../src/canvas";
import { shapesMapOf } from "../src/canvas/store";
import { isOrderKey, keyBetween } from "../src/fractional";
import { LOCAL, SYSTEM } from "../src/origins";

function canvas(): Y.Doc {
  const doc = new Y.Doc();
  initCanvas(doc, SYSTEM);
  return doc;
}

/** Reference `topKey` computed from scratch via `readShapes`, for parity assertions. */
function refTopKey(doc: Y.Doc, frame: boolean): string {
  let top: string | null = null;
  for (const shape of readShapes(doc, { text: false })) {
    if ((shape.type === "frame") !== frame || !isOrderKey(shape.z)) continue;
    if (top === null || shape.z > top) top = shape.z;
  }
  return keyBetween(top, null);
}

describe("canvas topKey cache parity and invalidation", () => {
  test("standalone and batched addShape match reference topKey across frames and non-frames", () => {
    const doc = canvas();
    for (let i = 0; i < 40; i++) {
      const isFrame = i % 4 === 0;
      const expected = refTopKey(doc, isFrame);
      const id = addShape(
        doc,
        isFrame ? { type: "frame", name: `F${i}`, x: i * 100, y: 0 } : { type: "note", x: i * 100, y: 500 },
        LOCAL,
      );
      expect(readShapeById(doc, id)?.z).toBe(expected);
    }

    // Batched inside one outer doc.transact
    const ids: string[] = [];
    const expectedKeys: string[] = [];
    doc.transact(() => {
      for (let i = 0; i < 40; i++) {
        const isFrame = i % 5 === 0;
        expectedKeys.push(refTopKey(doc, isFrame));
        ids.push(
          addShape(
            doc,
            isFrame ? { type: "frame", name: `B${i}`, x: i * 100, y: 1000 } : { type: "shape", x: i * 100, y: 1500 },
            LOCAL,
          ),
        );
      }
    }, LOCAL);
    ids.forEach((id, i) => {
      expect(readShapeById(doc, id)?.z).toBe(expectedKeys[i]);
    });
  });

  test("deleteShapes, updateShape, arrange, fillPending, and replaceCanvas invalidate the cache", () => {
    const doc = canvas();
    const a = addShape(doc, { type: "note", x: 0, y: 0 }, LOCAL);
    const b = addShape(doc, { type: "note", x: 300, y: 0 }, LOCAL);
    const f1 = addShape(doc, { type: "frame", name: "F1", x: 0, y: 500 }, LOCAL);
    const f2 = addShape(doc, { type: "frame", name: "F2", x: 900, y: 500 }, LOCAL);

    // Delete the top non-frame shape (`b`): next note must use `a`'s z, not stale `b`'s z
    deleteShapes(doc, [b], LOCAL);
    const expAfterDelete = refTopKey(doc, false);
    const c = addShape(doc, { type: "note", x: 600, y: 0 }, LOCAL);
    expect(readShapeById(doc, c)?.z).toBe(expAfterDelete);

    // Explicitly bump `a`'s z higher via updateShape
    const highZ = keyBetween(keyBetween(readShapeById(doc, c)?.z ?? null, null), null);
    updateShape(doc, a, { z: highZ }, LOCAL);
    const expAfterUpdate = refTopKey(doc, false);
    const d = addShape(doc, { type: "note", x: 900, y: 0 }, LOCAL);
    expect(readShapeById(doc, d)?.z).toBe(expAfterUpdate);
    expect((readShapeById(doc, d)?.z ?? "") > highZ).toBe(true);

    // Arrange frames (`f1` to front)
    arrange(doc, [f1], "front", LOCAL);
    const expAfterArrange = refTopKey(doc, true);
    const f3 = addShape(doc, { type: "frame", name: "F3", x: 1800, y: 500 }, LOCAL);
    expect(readShapeById(doc, f3)?.z).toBe(expAfterArrange);
    expect((readShapeById(doc, f3)?.z ?? "") > (readShapeById(doc, f1)?.z ?? "")).toBe(true);

    // fillPending keeps stacking intact and does not leave cache stale
    const pend = addShape(doc, { type: "pending", prompt: "x", request: "r1", index: 0, x: 0, y: 2000 }, LOCAL);
    fillPending(doc, pend, { asset: "a1", nw: 200, nh: 200 }, SYSTEM);
    const expAfterFill = refTopKey(doc, false);
    const e = addShape(doc, { type: "note", x: 300, y: 2000 }, LOCAL);
    expect(readShapeById(doc, e)?.z).toBe(expAfterFill);

    // replaceCanvas back to an earlier empty-ish snapshot resets topKey
    const old = canvas();
    const only = addShape(old, { type: "note", x: 0, y: 0 }, LOCAL);
    replaceCanvas(doc, old, SYSTEM);
    expect(readShapeById(doc, f2)).toBeNull();
    const expAfterReplace = refTopKey(doc, false);
    const afterRestore = addShape(doc, { type: "note", x: 300, y: 0 }, LOCAL);
    expect(readShapeById(doc, afterRestore)?.z).toBe(expAfterReplace);
    expect((readShapeById(doc, afterRestore)?.z ?? "") > (readShapeById(doc, only)?.z ?? "")).toBe(true);
  });

  test("raw shapesMapOf mutations inside an outer transact between addShape calls invalidate cleanly", () => {
    const doc = canvas();
    const first = addShape(doc, { type: "note", x: 0, y: 0 }, LOCAL);
    let exp2 = "";
    let second = "";
    let exp3 = "";
    let third = "";
    doc.transact(() => {
      // Raw z mutation BEFORE addShape in an outer tx
      const huge = keyBetween(keyBetween(readShapeById(doc, first)?.z ?? null, null), null);
      shapesMapOf(doc).get(first)?.set("z", huge);
      exp2 = refTopKey(doc, false);
      second = addShape(doc, { type: "note", x: 300, y: 0 }, LOCAL);

      // Raw deletion of the top shape BETWEEN two addShape calls in the SAME outer tx
      shapesMapOf(doc).delete(second);
      exp3 = refTopKey(doc, false);
      third = addShape(doc, { type: "note", x: 600, y: 0 }, LOCAL);
    }, LOCAL);
    expect(readShapeById(doc, second)).toBeNull();
    expect(exp2).not.toBe("");
    expect(readShapeById(doc, third)?.z).toBe(exp3);
  });

  test("remote applyUpdate bringing a higher z invalidates local cache", () => {
    const localDoc = canvas();
    const a = addShape(localDoc, { type: "note", x: 0, y: 0 }, LOCAL);

    const remoteDoc = new Y.Doc();
    Y.applyUpdate(remoteDoc, Y.encodeStateAsUpdate(localDoc));
    const r1 = addShape(remoteDoc, { type: "note", x: 300, y: 0 }, LOCAL);
    const r2 = addShape(remoteDoc, { type: "note", x: 600, y: 0 }, LOCAL);

    Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(remoteDoc));
    const exp = refTopKey(localDoc, false);
    const b = addShape(localDoc, { type: "note", x: 900, y: 0 }, LOCAL);
    expect(readShapeById(localDoc, b)?.z).toBe(exp);
    expect((readShapeById(localDoc, b)?.z ?? "") > (readShapeById(localDoc, r2)?.z ?? "")).toBe(true);
    expect((readShapeById(localDoc, r1)?.z ?? "") > (readShapeById(localDoc, a)?.z ?? "")).toBe(true);
  });

  test("broken shapes (invalid type or invalid z) are ignored identically to readShapes", () => {
    const doc = canvas();
    const ok = addShape(doc, { type: "note", x: 0, y: 0 }, LOCAL);
    doc.transact(() => {
      // Unknown shape type with huge valid z
      const badType = new Y.Map<unknown>();
      badType.set("type", "bogus");
      badType.set("z", "z999");
      shapesMapOf(doc).set("bad1", badType);

      // Valid shape type with invalid order key z
      const badZ = new Y.Map<unknown>();
      badZ.set("type", "note");
      badZ.set("z", "!!!not-a-key!!!");
      shapesMapOf(doc).set("bad2", badZ);

      // Non-Y.Map entry in shapes
      shapesMapOf(doc).set("bad3", "not-a-map" as unknown as Y.Map<unknown>);
    });
    const exp = refTopKey(doc, false);
    const next = addShape(doc, { type: "note", x: 300, y: 0 }, LOCAL);
    expect(readShapeById(doc, next)?.z).toBe(exp);
    expect((readShapeById(doc, next)?.z ?? "") > (readShapeById(doc, ok)?.z ?? "")).toBe(true);
  });

  test("frame auto-grow inside addShape preserves valid topKey caching", () => {
    const doc = canvas();
    const frame = addShape(doc, { type: "frame", name: "Tiny", x: 0, y: 0, w: 220, h: 220 }, LOCAL);
    for (let i = 0; i < 6; i++) {
      const exp = refTopKey(doc, false);
      const note = addShape(doc, { type: "note", parent: frame }, LOCAL);
      expect(readShapeById(doc, note)?.z).toBe(exp);
    }
    const expFrame = refTopKey(doc, true);
    const frame2 = addShape(doc, { type: "frame", name: "F2", x: 2000, y: 0 }, LOCAL);
    expect(readShapeById(doc, frame2)?.z).toBe(expFrame);
  });
});
