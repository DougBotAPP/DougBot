import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { liveMapSize } from "../src/map-size";

describe("liveMapSize", () => {
  test("matches Y.Map.size for initial populated maps, add, overwrite, delete, clear, and unintegrated maps", () => {
    const prelim = new Y.Map<number>();
    prelim.set("a", 1);
    expect(liveMapSize(prelim)).toBe(0);

    const doc = new Y.Doc();
    const map = doc.getMap<number>("items");
    // Populate BEFORE liveMapSize is ever called.
    for (let i = 0; i < 20; i++) map.set(`k${i}`, i);
    expect(liveMapSize(map)).toBe(20);
    expect(liveMapSize(map)).toBe(map.size);

    // Add new key.
    map.set("new", 99);
    expect(liveMapSize(map)).toBe(21);
    expect(liveMapSize(map)).toBe(map.size);

    // Overwrite existing key must NOT double-increment.
    map.set("k0", 1000);
    map.set("k0", 2000);
    expect(liveMapSize(map)).toBe(21);
    expect(liveMapSize(map)).toBe(map.size);

    // Delete existing and nonexistent keys.
    map.delete("k1");
    map.delete("missing");
    expect(liveMapSize(map)).toBe(20);
    expect(liveMapSize(map)).toBe(map.size);

    // Re-add a previously deleted key.
    map.set("k1", 42);
    expect(liveMapSize(map)).toBe(21);
    expect(liveMapSize(map)).toBe(map.size);

    // Clear removes all entries.
    map.clear();
    expect(liveMapSize(map)).toBe(0);
    expect(liveMapSize(map)).toBe(map.size);
  });

  test("is exact during mid-transaction reads (first read inside tx, repeated reads, and early observers)", () => {
    const doc = new Y.Doc();
    const first = doc.getMap<number>("first");
    const other = doc.getMap<number>("other");
    other.set("x", 1);
    expect(liveMapSize(other)).toBe(1);

    // First ever call to liveMapSize(first) happens INSIDE an open transaction after mutations:
    // must be exact during the tx AND must NOT double-count when the transaction observer fires!
    doc.transact(() => {
      first.set("a", 1);
      first.set("b", 2);
      expect(liveMapSize(first)).toBe(2);
      expect(liveMapSize(other)).toBe(1);
      first.set("a", 10);
      expect(liveMapSize(first)).toBe(2);
      first.delete("b");
      expect(liveMapSize(first)).toBe(1);
    });
    expect(liveMapSize(first)).toBe(1);
    expect(liveMapSize(first)).toBe(first.size);

    // Now that first is cached, verify mid-transaction reads AND reads from an earlier-registered observer.
    const seenInObserver: number[] = [];
    const doc2 = new Y.Doc();
    const observed = doc2.getMap<number>("observed");
    observed.observe(() => {
      seenInObserver.push(liveMapSize(observed));
    });
    observed.set("seed", 0);
    expect(liveMapSize(observed)).toBe(1);

    doc2.transact(() => {
      observed.set("k1", 1);
      expect(liveMapSize(observed)).toBe(2);
      observed.set("k2", 2);
      expect(liveMapSize(observed)).toBe(3);
      observed.set("k1", 11);
      expect(liveMapSize(observed)).toBe(3);
      observed.delete("seed");
      expect(liveMapSize(observed)).toBe(2);
    });
    expect(seenInObserver).toEqual([1, 2]);
    expect(liveMapSize(observed)).toBe(2);
    expect(liveMapSize(observed)).toBe(observed.size);
  });

  test("handles deleted nested Y.Map cleanly", () => {
    const doc = new Y.Doc();
    const root = doc.getMap<Y.Map<number>>("root");
    const child = new Y.Map<number>();
    root.set("c", child);
    child.set("a", 1);
    child.set("b", 2);
    expect(liveMapSize(child)).toBe(2);

    doc.transact(() => {
      child.set("c", 3);
      root.delete("c");
    });
    expect(liveMapSize(child)).toBe(child.size);
  });

  test("stays exact across remote Y.applyUpdate (including concurrent overwrites) and Y.UndoManager", () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    a.clientID = 10;
    b.clientID = 20;
    const mapA = a.getMap<number>("m");
    const mapB = b.getMap<number>("m");
    expect(liveMapSize(mapA)).toBe(0);
    expect(liveMapSize(mapB)).toBe(0);

    const undoA = new Y.UndoManager(mapA);

    // Concurrent adds and overwrites on same & distinct keys.
    mapA.set("shared", 1);
    mapA.set("onlyA", 2);
    mapB.set("shared", 100);
    mapB.set("onlyB", 3);
    expect(liveMapSize(mapA)).toBe(2);
    expect(liveMapSize(mapB)).toBe(2);

    const upA = Y.encodeStateAsUpdate(a);
    const upB = Y.encodeStateAsUpdate(b);
    Y.applyUpdate(a, upB);
    Y.applyUpdate(b, upA);
    expect(liveMapSize(mapA)).toBe(3);
    expect(liveMapSize(mapA)).toBe(mapA.size);
    expect(liveMapSize(mapB)).toBe(3);
    expect(liveMapSize(mapB)).toBe(mapB.size);

    // Undo / redo add, overwrite, delete.
    undoA.stopCapturing();
    mapA.set("u1", 1);
    undoA.stopCapturing();
    mapA.set("u1", 2);
    undoA.stopCapturing();
    mapA.delete("u1");
    expect(liveMapSize(mapA)).toBe(3);
    expect(liveMapSize(mapA)).toBe(mapA.size);

    undoA.undo(); // restores u1 -> 2
    expect(liveMapSize(mapA)).toBe(4);
    expect(liveMapSize(mapA)).toBe(mapA.size);

    undoA.undo(); // reverts overwrite u1 -> 1
    expect(liveMapSize(mapA)).toBe(4);
    expect(liveMapSize(mapA)).toBe(mapA.size);

    undoA.undo(); // reverts add u1
    expect(liveMapSize(mapA)).toBe(3);
    expect(liveMapSize(mapA)).toBe(mapA.size);

    undoA.redo(); // re-adds u1
    expect(liveMapSize(mapA)).toBe(4);
    expect(liveMapSize(mapA)).toBe(mapA.size);

    undoA.redo(); // re-overwrites u1
    expect(liveMapSize(mapA)).toBe(4);
    expect(liveMapSize(mapA)).toBe(mapA.size);

    undoA.redo(); // re-deletes u1
    expect(liveMapSize(mapA)).toBe(3);
    expect(liveMapSize(mapA)).toBe(mapA.size);
  });

  test("fuzz parity: 1,000 random mutations across two syncing peers + undo/redo always equal Y.Map.size", () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    a.clientID = 101;
    b.clientID = 202;
    const mapA = a.getMap<number>("m");
    const mapB = b.getMap<number>("m");
    const undoA = new Y.UndoManager(mapA);
    expect(liveMapSize(mapA)).toBe(0);
    expect(liveMapSize(mapB)).toBe(0);

    let seed = 1337;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const keys = Array.from({ length: 25 }, (_, i) => `k${i}`);
    const pickKey = () => keys[Math.floor(rand() * keys.length)] as string;

    for (let step = 0; step < 1000; step++) {
      const r = rand();
      const targetDoc = r < 0.5 ? a : b;
      const targetMap = r < 0.5 ? mapA : mapB;
      const op = rand();
      if (op < 0.45) {
        targetDoc.transact(() => {
          const count = 1 + Math.floor(rand() * 3);
          for (let j = 0; j < count; j++) {
            const k = pickKey();
            if (rand() < 0.7) targetMap.set(k, step * 10 + j);
            else targetMap.delete(k);
            // Mid-transaction parity check
            expect(liveMapSize(targetMap)).toBe(targetMap.size);
          }
        });
      } else if (op < 0.65) {
        targetMap.delete(pickKey());
      } else if (op < 0.8) {
        Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
        Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
      } else if (op < 0.9) {
        undoA.undo();
      } else {
        undoA.redo();
      }
      expect(liveMapSize(mapA)).toBe(mapA.size);
      expect(liveMapSize(mapB)).toBe(mapB.size);
    }
  });
});
