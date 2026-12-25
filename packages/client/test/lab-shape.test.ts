import { describe, expect, test } from "bun:test";
import type { AppNotification } from "../src/api/types";
import {
  addFolder,
  arrangeConversations,
  chatList,
  deleteFolder,
  folderOf,
  inPartOrder,
  movePart,
  moveToFolder,
  renameFolder,
  setFolderItems,
} from "../src/lib/lab-list";
import { openTarget } from "../src/lib/notifications";
import { labShape } from "../src/lib/simple-mode";

/* The lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26). */

describe("labShape", () => {
  test("every workspace gets it, a team's and a personal one alike, Modo Dev too (one bar for everyone)", () => {
    expect(labShape({ chatPrefs: {} })).toBe(true);
    expect(labShape({ chatPrefs: { advanced: false } })).toBe(true);
    expect(labShape({ chatPrefs: { advanced: true } })).toBe(true);
  });
  test("a server from before the choice keeps everything as it was", () => {
    expect(labShape({})).toBe(false);
    expect(labShape(null)).toBe(false);
  });
});

const notice = (kind: string, source: Record<string, string>, agent = "a1") =>
  ({
    id: "n1",
    kind,
    waiting: true,
    actors: [{ type: "agent", id: agent }],
    count: 1,
    source,
    latest: {},
  }) as unknown as AppNotification;

describe("an approval's notice in the lab's shape opens the conversation with its card", () => {
  test("in the agent's DM, at the card", () => {
    const n = notice("approval", { dmId: "d1", messageId: "m1", approvalId: "ap1" });
    expect(openTarget(n, { inConversation: true })).toEqual({
      to: "/org/$orgId/dm/agent/$agentId",
      params: { agentId: "a1" },
      search: { m: "m1" },
    });
  });
  test("in a group, at the card", () => {
    const n = notice("approval", { channelId: "c1", messageId: "m2", approvalId: "ap1" });
    expect(openTarget(n, { inConversation: true })).toEqual({
      to: "/org/$orgId/c/$channelId",
      params: { channelId: "c1" },
      search: { m: "m2" },
    });
  });
  test("an agent's proposal opens its DM", () => {
    expect(openTarget(notice("proposal_waiting", {}), { inConversation: true })).toEqual({
      to: "/org/$orgId/dm/agent/$agentId",
      params: { agentId: "a1" },
    });
  });
  test("outside it, the approvals page as before", () => {
    const n = notice("approval", { dmId: "d1", messageId: "m1", approvalId: "ap1" });
    expect(openTarget(n)).toEqual({ to: "/org/$orgId/approvals", search: { open: "ap1" } });
  });
});

describe("the lab's list: pinned first, the person's categories, then the rest, newest on top", () => {
  const row = (key: `${"a" | "p" | "c"}:${string}`, at: string | null) => ({ key, name: key, at });
  const rows = [
    row("a:old", "2026-11-20T10:00:00Z"),
    row("c:new", "2026-11-26T10:00:00Z"),
    row("p:mid", "2026-11-24T10:00:00Z"),
    row("a:quiet", null),
  ];
  test("with no category, one list by its last message", () => {
    const list = arrangeConversations(rows, new Set(), []);
    expect(list.pinned).toEqual([]);
    expect(list.folders).toEqual([]);
    expect(list.rest.map((r) => r.key)).toEqual(["c:new", "p:mid", "a:old", "a:quiet"]);
  });
  test("a pin stays on top even inside a category; an empty category is still there", () => {
    const folders = [
      { id: "f1", name: "Clientes", items: ["c:new", "a:old"] },
      { id: "f2", name: "Time", items: [] },
    ];
    const list = arrangeConversations(rows, new Set(["a:old"]), folders);
    expect(list.pinned.map((r) => r.key)).toEqual(["a:old"]);
    expect(list.folders.map((f) => [f.folder.name, f.rows.map((r) => r.key)])).toEqual([
      ["Clientes", ["c:new"]],
      ["Time", []],
    ]);
    expect(list.rest.map((r) => r.key)).toEqual(["p:mid", "a:quiet"]);
  });
  test("chatList: one list as WhatsApp's, the pinned on top, a category only as a tab over it", () => {
    const folders = [{ id: "f1", name: "Clientes", items: ["c:new", "a:old"] }];
    expect(chatList(rows, new Set()).map((r) => r.key)).toEqual(["c:new", "p:mid", "a:old", "a:quiet"]);
    expect(chatList(rows, new Set(["a:old"]), folders).map((r) => r.key)).toEqual([
      "a:old",
      "c:new",
      "p:mid",
      "a:quiet",
    ]);
    expect(chatList(rows, new Set(["a:old"]), folders, "f1").map((r) => r.key)).toEqual(["a:old", "c:new"]);
    expect(chatList(rows, new Set(), folders, "gone")).toEqual([]);
  });
  test("a category's dialog sets exactly what it holds, taking each choice out of any other category", () => {
    const folders = [
      { id: "f1", name: "Clientes", items: ["c:a", "a:rosa"] },
      { id: "f2", name: "MARKETING CAFES DO BRASIL", items: ["c:old"] },
    ];
    const next = setFolderItems(folders, "f2", ["a:rosa", "a:sofia", "a:sofia"]);
    expect(next).toEqual([
      { id: "f1", name: "Clientes", items: ["c:a"] },
      { id: "f2", name: "MARKETING CAFES DO BRASIL", items: ["a:rosa", "a:sofia"] },
    ]);
  });
  test("categories: made with a conversation, moved, renamed, deleted", () => {
    const made = addFolder([], "  Clientes ", "f1", "c:new");
    expect(made).toEqual([{ id: "f1", name: "Clientes", items: ["c:new"] }]);
    expect(addFolder([], "   ", "f2")).toBeNull();
    const two = addFolder(made ?? [], "Time", "f2", "c:new") ?? [];
    expect(folderOf(two, "c:new")?.id).toBe("f2");
    expect(two[0]?.items).toEqual([]);
    expect(moveToFolder(two, "c:new", null).every((f) => f.items.length === 0)).toBe(true);
    expect(renameFolder(two, "f2", "Equipe")[1]?.name).toBe("Equipe");
    expect(renameFolder(two, "f2", " ")[1]?.name).toBe("Time");
    expect(deleteFolder(two, "f1").map((f) => f.id)).toEqual(["f2"]);
  });
});

describe("the categories and the sectors in the person's order", () => {
  const same = (x: string) => x;
  test("what has no place in it comes after, as it came", () => {
    expect(inPartOrder(["f1", "f2", "g1"], same)).toEqual(["f1", "f2", "g1"]);
    expect(inPartOrder(["f1", "f2", "g1", "g2"], same, ["g1", "gone", "f1"])).toEqual(["g1", "f1", "f2", "g2"]);
  });
  test("a move among the ones shown leaves the others their place, and one that moves nothing is none", () => {
    const all = ["f1", "empty", "f2", "g1"];
    const shown = ["f1", "f2", "g1"];
    expect(movePart(all, shown, "g1", 0)).toEqual(["g1", "f1", "empty", "f2"]);
    expect(movePart(all, shown, "f1", 2)).toEqual(["empty", "f2", "g1", "f1"]);
    expect(movePart(all, shown, "f2", 1)).toBeNull();
    expect(movePart(all, shown, "gone", 0)).toBeNull();
  });
});
