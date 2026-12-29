import { expect, test } from "bun:test";
import { LOCALES } from "@dougbot/i18n/locale";
import { array, forAll, int, pick, record, string } from "@dougbot/ui/testing/property";
import {
  artifactRefs,
  changedLines,
  coverKeys,
  diffSummary,
  parseDelimited,
  parsePatch,
  previewLines,
  sortRows,
  toCsv,
} from "../src/lib/artifacts";
import {
  folderAndBelow,
  folderChain,
  folderChildren,
  folderIndex,
  folderPathOf,
  folderRows,
  foldersIn,
} from "../src/lib/drive-folders";
import { fileIcon, formatBytes, previewKind, previewKindOfName } from "../src/lib/files";
import { PREVIEW_WAIT_MS, previewGivesWay, VIEW_WAIT_MS } from "../src/lib/preview-wait";

test("2d2ab4977b: direct children, paths and forbidden moves agree even for missing parents and cycles", () => {
  // All parent assignments on four folders, plus a missing parent and the Drive root.
  const ids = ["a", "b", "c", "d"];
  const parents = [null, "missing", ...ids];
  for (let n = 0; n < parents.length ** ids.length; n++) {
    const list = ids.map((id, i) => ({
      id,
      name: `Item ${[10, 2, 1, 3][i]}`,
      parentId: parents[Math.floor(n / parents.length ** i) % parents.length] ?? null,
    }));
    const index = folderIndex(list);
    const children = folderChildren(list);
    const rows = folderRows(list, "en");
    for (const id of parents) {
      const expected = list
        .filter((f) => f.parentId === id)
        .sort((a, b) => Number(a.name.slice(5)) - Number(b.name.slice(5)));
      expect(foldersIn(children, id, "en")).toEqual(expected);
      expect(rows.filter((r) => r.folder.parentId === id).map((r) => r.folder)).toEqual(
        id === null || rows.some((r) => r.folder.id === id) ? expected : [],
      );
    }
    for (const f of list) {
      const chain = [f];
      for (let parent = f.parentId; parent; ) {
        const next = list.find((x) => x.id === parent);
        if (!next || chain.includes(next)) break;
        chain.unshift(next);
        parent = next.parentId;
      }
      expect(folderChain(index, f.id)).toEqual(chain);
      expect(folderPathOf(index, f.id)).toBe(chain.map((x) => x.name).join(" / "));
      expect(rows.find((r) => r.folder === f)?.depth).toBe(chain[0]?.parentId === null ? chain.length - 1 : undefined);
      for (const root of list) expect(folderAndBelow(list, root.id).has(f.id)).toBe(chain.includes(root));
    }
  }
});

test("66c42e4280: repeated file references keep the first position and the newest version", () => {
  forAll(array(record({ id: pick(["a", "b", "c"]), version: int(1, 10) })), (artifacts) => {
    const ids = [...new Set(artifacts.map((r) => r.id))];
    expect(artifactRefs({ artifacts })).toEqual(
      ids.map((id) => ({ id, version: Math.max(...artifacts.filter((r) => r.id === id).map((r) => r.version)) })),
    );
  });
});

test("927ceb4834, 6374d0ffe6: Office names and parameterized MIME types agree before and after loading", () => {
  for (const [ext, mime, icon] of [
    ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "document"],
    ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "table"],
    ["xls", "application/vnd.ms-excel", "table"],
    ["ods", "application/vnd.oasis.opendocument.spreadsheet", "table"],
    ["csv", "text/csv", "table"],
    ["tsv", "text/tab-separated-values", "table"],
    ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "slides"],
  ] as const) {
    for (const name of ["report", "file 2", "Résumé"])
      for (const type of [mime, ` ${mime.toUpperCase()} ; charset=utf-8`]) {
        const title = `${name}.${ext.toUpperCase()}`;
        expect(fileIcon(name, type)).toBe(icon);
        expect(fileIcon(title)).toBe(icon);
        expect(previewKind(type)).toBe(previewKindOfName(title));
      }
  }
});

test("766aa7c4f9: file headers never eat changes inside hunks and bounded previews agree with the viewer", () => {
  const part = array(pick(["-removed", "+added", " context", " ", "--- old", "+++ new", "-", "+"]), { min: 1 });
  forAll(
    record({ parts: array(part, { min: 1, max: 4 }), br: pick(["\n", "\r", "\r\n"]), limit: int(0, 12) }),
    ({ parts, br, limit }) => {
      const files = parts.map((rows) => {
        const old = rows.filter((r) => !r.startsWith("+")).length;
        const next = rows.filter((r) => !r.startsWith("-")).length;
        return { patch: ["--- a/path", "+++ b/path", `@@ -1,${old} +1,${next} @@`, ...rows, ""].join(br) };
      });
      const parsed = files.map((f) => parsePatch(f.patch));
      const changes = parts.flat().filter((r) => r[0] !== " ");
      const body = parsed.flat().filter((l) => l.kind !== "hunk");
      expect(body.map((l) => (l.kind === "same" ? " " : l.kind === "add" ? "+" : "-") + l.text)).toEqual(parts.flat());
      for (const lines of parsed) {
        let old = 1;
        let next = 1;
        for (const line of lines.slice(1)) {
          expect(line.old).toBe(line.kind === "add" ? null : old++);
          expect(line.new).toBe(line.kind === "del" ? null : next++);
        }
      }
      const first = body.findIndex((l) => l.kind !== "same");
      expect(changedLines(files, limit)).toEqual(
        first < 0 ? [] : body.slice(first, first + limit).map(({ kind, text }) => ({ kind, text })),
      );
      const added = changes.filter((r) => r[0] === "+").length;
      expect(diffSummary(files, limit)).toEqual({
        lines: parsed[0]?.slice(0, limit) ?? [],
        counts: { added, removed: changes.length - added },
      });
    },
  );
});

test("CSV previews preserve separators, quotes, empty cells and all three line endings", () => {
  const cell = string({ alphabet: 'xy,;"\r\n ' });
  forAll(array(array(cell, { min: 1, max: 4 }), { min: 1 }), ([head, ...rows]) => {
    if (head) expect(parseDelimited(toCsv(head, rows), ",", rows.length + 1)).toEqual([head, ...rows]);
  });
});

test("mixed table columns have a consistent order, including 2, 10 and 1a", () => {
  const values = ["-1", "2", "10", "1a", "b"];
  forAll(array(pick(values)), (cells) => {
    const rows = cells.map((v) => [v]);
    const sorted = [...cells].sort((a, b) => values.indexOf(a) - values.indexOf(b));
    expect(sortRows(rows, 0, "asc", "en").flat()).toEqual(sorted);
    expect(sortRows(rows, 0, "desc", "en").flat()).toEqual(sorted.reverse());
    expect(rows.flat()).toEqual(cells);
  });
});

test("11a4f49cf6: duplicate rows, repeated headings and separators inside cells cannot collide", () => {
  const values = array(pick(["", "x", "y", "x\u001fy", "x:", ":y"]));
  forAll(array(values), (rows) => {
    const keys = coverKeys(rows);
    expect(new Set(keys).size).toBe(rows.length);
    expect(coverKeys([...rows].reverse()).sort()).toEqual([...keys].sort());
    for (const row of rows) expect(new Set(coverKeys(row)).size).toBe(row.length);
  });
});

test("a Drive preview keeps indentation and stops after the requested nonempty lines", () => {
  forAll(record({ text: string({ alphabet: " \t\n\rx" }), limit: int(0, 8) }), ({ text, limit }) => {
    expect(previewLines(text, limit)).toEqual(
      text
        .split("\n")
        .filter((l) => l.trim())
        .slice(0, limit),
    );
  });
});

test("a full phone preview never reads another patch", () => {
  const unread = {
    get patch(): string {
      throw new Error("read past the preview");
    },
  };
  for (let limit = 0; limit <= 12; limit++) {
    expect(changedLines([{ patch: "+visible\n".repeat(limit) }, unread], limit)).toHaveLength(limit);
  }
});

test("unknown media types never supply a preview, even for inherited property names", () => {
  for (const name of Object.getOwnPropertyNames(Object.prototype)) {
    expect(previewKind(name)).toBeNull();
    expect(previewKind(name, "report.docx")).toBe("office-doc");
  }
});

test("58e3542809: a failed file falls back immediately and a pending one exactly at the deadline", () => {
  for (const limit of [PREVIEW_WAIT_MS, VIEW_WAIT_MS]) {
    for (const waiting of [false, true]) {
      for (const failed of [false, true]) {
        for (const waitedMs of [0, 1, limit - 1, limit, limit + 1, 2 * limit]) {
          const preview = !failed && (!waiting || waitedMs < limit);
          expect(previewGivesWay({ failed, waiting, waitedMs }, limit)).toBe(!preview);
        }
      }
    }
  }
});

test("a263c7a340: file sizes keep the current language, binary unit and precision as rows change", () => {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"];
  for (const { intl } of [...LOCALES, LOCALES[0]]) {
    for (const [i, unit] of units.entries()) {
      for (const value of [1, 1.234, 9.99, 10, 38.882, 1000, 1.5]) {
        const digits = i && value < 10 ? 1 : 0;
        const expected = new Intl.NumberFormat(intl, {
          style: "unit",
          unit,
          unitDisplay: i ? "short" : "long",
          maximumFractionDigits: digits,
        }).format(value);
        expect(formatBytes(intl, value * 1024 ** i)).toBe(expected);
      }
    }
  }
});

test("folder rows visit each id once, including deep chains and a duplicate pointing back to the root", () => {
  for (const n of [1, 2, 100, 20000]) {
    const folders = Array.from({ length: n }, (_, i) => ({
      id: String(i),
      parentId: i ? String(i - 1) : null,
      name: "A",
    }));
    const rows = folderRows([...folders, { id: "0", parentId: String(n - 1), name: "B" }]);
    expect(rows.length).toBe(n);
    expect(rows.every(({ folder, depth }, i) => folder === folders[i] && depth === i)).toBe(true);
  }
});
