import { describe, expect, test } from "bun:test";
import { folderRows, foldersIn } from "../src/lib/drive-folders";

describe("Drive move destinations", () => {
  test("walks reachable folders depth first, preserving sibling order for names that collate equally", () => {
    const folders = [
      { id: "ten", parentId: "a", name: "Projeto 10" },
      { id: "b", parentId: null, name: "Beta" },
      { id: "accent", parentId: "a", name: "Árvore" },
      { id: "orphan", parentId: "missing", name: "Lost" },
      { id: "cycle", parentId: "cycle", name: "Loop" },
      { id: "two", parentId: "a", name: "Projeto 2" },
      { id: "leaf", parentId: "two", name: "Fotos" },
      { id: "plain", parentId: "a", name: "arvore" },
      { id: "a", parentId: null, name: "Alfa" },
    ];
    const original = [...folders];
    const rows = folderRows(folders, "pt-BR");
    expect(rows.map(({ folder, depth }) => [folder.id, depth])).toEqual([
      ["a", 0],
      ["accent", 1],
      ["plain", 1],
      ["two", 1],
      ["leaf", 2],
      ["ten", 1],
      ["b", 0],
    ]);
    expect(rows[1]?.folder).toBe(original[2]);
    expect(folders).toEqual(original);
  });

  test("uses the requested locale for both a folder and the full tree", () => {
    const folders = [
      { id: "a", parentId: null, name: "Åland" },
      { id: "z", parentId: null, name: "Zebra" },
    ];
    for (const locale of ["en", "sv"]) {
      const expected = locale === "sv" ? ["z", "a"] : ["a", "z"];
      expect(foldersIn(folders, null, locale).map((f) => f.id)).toEqual(expected);
      expect(folderRows(folders, locale).map((r) => r.folder.id)).toEqual(expected);
    }
  });

  test("does not rescan the whole workspace for each folder", () => {
    let reads = 0;
    const folders = Array.from({ length: 256 }, (_, i) => ({
      id: String(i),
      name: `Folder ${i}`,
      get parentId() {
        reads++;
        return i < 16 ? null : String(i % 16);
      },
    }));
    expect(folderRows(folders).length).toBe(folders.length);
    expect(reads).toBeLessThanOrEqual(2 * folders.length);
  });
});

test("a chain without siblings needs no locale comparison, including the empty list", () => {
  for (const n of [0, 1, 10000]) {
    const folders = Array.from({ length: n }, (_, i) => ({
      id: String(i),
      parentId: i ? String(i - 1) : null,
      name: "Doc",
    }));
    const rows = folderRows(folders, "invalid_locale");
    expect(rows.length).toBe(n);
    expect(rows.every((r, i) => r.depth === i && r.folder === folders[i])).toBe(true);
  }
});
