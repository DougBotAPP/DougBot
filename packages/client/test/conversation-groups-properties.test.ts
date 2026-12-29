import { expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { WorkingRun } from "../src/api/types";
import {
  byFolder,
  type ConversationKey,
  chatList,
  chatParts,
  conversationParts,
  conversationTabs,
  folderMembership,
  folderPart,
  LIST_GROUPINGS,
  moveToFolder,
  partOpen,
  pinsApart,
  sectorPart,
  setAllParts,
  setFolderItems,
  togglePart,
} from "../src/lib/lab-list";
import { workStatusText } from "../src/lib/long-work";
import { formatDuration } from "../src/lib/work";
import { workingNow } from "../src/lib/working";

const keys: ConversationKey[] = ["a:1", "p:2", "c:3"];
const folders = [
  { id: "1", name: "Team", items: ["a:1", "p:2"] },
  { id: "2", name: "Groups", items: ["c:3"] },
];

test("a move into a category deleted since the menu opened leaves every assignment alone", () => {
  for (const key of keys) expect(moveToFolder(folders, key, "gone")).toEqual(folders);
});
test("saving a category deleted on another device cannot unfile conversations elsewhere", () => {
  for (let i = 0; i < 8; i++)
    expect(
      setFolderItems(
        folders,
        "gone",
        keys.filter((_, k) => i & (1 << k)),
      ),
    ).toEqual(folders);
});

const prefix = "2026-01-02T03:04:05";
const run = (runId: string, at: string, status: WorkingRun["status"] = "running"): WorkingRun => ({
  runId,
  agentId: "a",
  channelId: "c",
  threadId: null,
  channelName: null,
  channelKind: "dm",
  label: null,
  createdAt: `${prefix}Z`,
  startedAt: at,
  status,
});
test("workingNow chooses the newest run even across mixed UTC precision, preserving ties", () => {
  for (const fraction of ["", ".0", ".123", ".99999"]) {
    const first = run("first", `${prefix + fraction}Z`);
    for (const extra of ["0", "1"]) {
      const later = run("second", `${prefix}.${fraction.slice(1).padEnd(5, "0")}${extra}Z`);
      for (const rows of [
        [first, later],
        [later, first],
      ])
        expect(workingNow(rows, []).map((r) => r.key)).toEqual([`r:${extra === "0" ? rows[0]?.runId : "second"}`]);
    }
  }
});

test("8586d3f4e8 stopped work stays active but only the latest visible run decides whether to wait", () => {
  for (const state of ["queued", "running", "waiting_input", "waiting_approval"] as const)
    for (const background of [true, false])
      for (const started of [true, false]) {
        const older = run("old", "2025-01-01T00:00:00Z");
        const newer = { ...run("new", `${prefix}Z`, state), background, startedAt: started ? `${prefix}Z` : null };
        for (const rows of [
          [older, newer],
          [newer, older],
        ]) {
          const items = workingNow(rows, []);
          expect(items.map((x) => [x.key, x.waiting])).toEqual([
            [background ? "r:old" : "r:new", !background && state.startsWith("waiting_")],
          ]);
        }
      }
});

test("139f7cdef5 a long task uses hours with any remaining minutes, and its status keeps the duration before the title", () => {
  const t = ((k: string, o: Record<string, string>) => JSON.stringify([k, o])) as unknown as TFunction;
  for (const h of [1, 2, 21, 24, 240])
    for (const m of [0, 1, 29, 55, 59]) {
      const ms = (60 * h + m) * 60000;
      const duration = formatDuration(t, ms);
      expect(JSON.parse(duration)).toEqual(
        m ? ["work.duration.hoursMinutes", { h, m }] : ["work.duration.hours", { count: h }],
      );
      for (const subject of [null, "Short", "x".repeat(512)]) {
        const line = workStatusText(
          t,
          { by: "auto", kind: null, subject, text: null, emoji: null, until: null, since: new Date(0).toISOString() },
          new Date(ms),
        );
        expect(JSON.parse(line)).toEqual(
          subject ? ["work.status.oneFor", { duration, subject }] : ["work.status.oneUntitledFor", { duration }],
        );
      }
    }
});

test("every overlapping assignment uses the first eligible category and leaves empty drop targets during drag", () => {
  const rows = keys.map((key) => ({ key, name: key, at: null }));
  const subset = (n: number) => keys.filter((_, i) => n & (1 << i));
  for (let a = 0; a < 8; a++)
    for (let b = 0; b < 8; b++) {
      const choices = folders.map((f, i) => ({ ...f, items: subset(i ? a : b) }));
      for (const except of [undefined, "1", "2"]) {
        const index = folderMembership(choices, except);
        for (const key of keys)
          expect(index.get(key)).toBe(choices.find((f) => f.id !== except && f.items.includes(key)));
      }
      const owner = (r: (typeof rows)[number]) => choices.find((f) => f.items.includes(r.key));
      for (const drag of [true, false]) {
        const parts = choices.map((folder) => ({ folder, rows: rows.filter((r) => owner(r) === folder) }));
        expect(byFolder(rows, choices, drag)).toEqual({
          folders: parts.filter((f) => drag || f.rows.length),
          rest: rows.filter((r) => !owner(r)),
        });
      }
      const pins = new Set([...subset(a).reverse(), "a:absent"]);
      const list = chatList(rows, pins, choices, "2");
      const visible = rows.filter((r) => subset(a).includes(r.key));
      const other = chatList(rows, pins, choices, "1");
      expect(list).toEqual([...visible].sort((a, b) => a.name.localeCompare(b.name)));
      const ordered = rows.filter((r) => subset(b).includes(r.key)).sort((a, b) => a.name.localeCompare(b.name));
      const top = ordered.filter((r) => pins.has(r.key)),
        rest = ordered.filter((r) => !pins.has(r.key));
      expect(other).toEqual([...top, ...rest]);
      expect(pinsApart(other, pins)).toEqual({ pinned: rows.filter((r) => top.includes(r)).reverse(), rest });
    }
});

test("closed wins conflicts, one tap reverses the visible state, bulk updates preserve unrelated overrides", () => {
  const marks = ["a", "+a", "b", "+b", "c", "+c"];
  for (let mask = 0; mask < 64; mask++) {
    const stored = marks.filter((_, i) => mask & (1 << i));
    for (const fallback of [false, true]) {
      const open = !(mask & 1) && (fallback || Boolean(mask & 2));
      expect(partOpen(stored, "a", fallback)).toBe(open);
      expect(partOpen(new Set(stored), "a", fallback)).toBe(open);
      const toggled = togglePart(stored, "a", fallback);
      expect(partOpen(toggled, "a", fallback)).toBe(!open);
      expect(toggled.filter((k) => !k.endsWith("a"))).toEqual(stored.filter((k) => !k.endsWith("a")));
      for (const value of [false, true]) {
        const next = setAllParts(stored, ["a", "b"], value);
        for (const id of ["a", "b"]) expect(partOpen(next, id, fallback)).toBe(value);
        expect(next.filter((k) => k.endsWith("c"))).toEqual(stored.filter((k) => k.endsWith("c")));
        expect(setAllParts(next, ["a", "b"], value)).toEqual(next);
      }
    }
  }
});

test("each row belongs to one visible part or the flat fallback, even when folders overlap or every row is pinned", () => {
  const input = keys.map((key, i) => ({ key, name: "same", at: i === 2 ? null : `${prefix}Z` }));
  const sectors = [{ id: "s", name: "Team", agentIds: ["1"] }];
  for (let mask = 0; mask < 8; mask++) {
    const pins = new Set(keys.filter((_, i) => mask & (1 << i)).reverse());
    const { pinned, rest } = chatParts(input, pins);
    expect(pinned.map((r) => r.key)).toEqual([...pins]);
    const recent = chatParts(input, pins, [], null, "recent");
    expect(recent.pinned.map((r) => r.key)).toEqual(keys.filter((k) => pins.has(k)));
    expect(rest.map((r) => r.key)).toEqual(keys.filter((k) => !pins.has(k)));
    for (const group of LIST_GROUPINGS)
      for (const items of [[], ["a:1", "p:2"]]) {
        const categories = [
          { id: "first", name: "First", items },
          { id: "second", name: "Second", items },
        ];
        for (const drag of [undefined, { manageSectors: false }, { manageSectors: true }]) {
          const parts = conversationParts(
            pinned,
            rest,
            group,
            categories,
            sectors,
            ["sector:s", "folder:second"],
            drag,
          );
          const rows = parts?.flatMap((p) => p.rows) ?? pinned.concat(rest);
          expect(rows).toHaveLength(input.length);
          for (const row of input) expect(rows.includes(row)).toBe(true);
          if (group === "none") expect(parts).toBeNull();
          if (!drag) expect(parts?.some((p) => !p.rows.length) ?? false).toBe(false);
          if (group !== "category") continue;
          expect(parts?.some((p) => p.kind === "folder" && p.folder.id === "second") ?? false).toBe(!!drag);
          const assigned = items.includes("a:1");
          expect(parts?.some((p) => p.kind === "sector") ?? false).toBe(
            !!drag?.manageSectors || (!assigned && !pins.has("a:1")),
          );
          expect(parts?.find((p) => p.rows.some((r) => r.key === "a:1"))?.kind).toBe(
            pins.has("a:1") ? "pinned" : assigned ? "folder" : "sector",
          );
        }
      }
  }
});

test("a folder and a sector with the same id follow the saved order without sharing a tab", () => {
  const sector = { id: "1", name: "Team", agentIds: [] };
  for (const order of [[], [folderPart("1"), sectorPart("1")], [sectorPart("1"), folderPart("1")]]) {
    const tabs = conversationTabs([sector], folders, order);
    expect(tabs.map((t) => t.key)).toEqual(
      order[0] === folderPart("1") ? ["1", "sector:1", "2"] : ["sector:1", "1", "2"],
    );
    expect(tabs.find((t) => t.key === "1")?.folder).toBe(folders[0]);
    expect(tabs.find((t) => t.key === "sector:1")?.sector).toBe(sector);
  }
});
