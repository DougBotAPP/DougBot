import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { labHome, labKeyOf, pinnedKeys } from "../../src/features/chats/lab-list";
import type { ConversationRow } from "../../src/features/chats/logic";

const dm = (type: "agent" | "person", id: string, at: string | null, channelId = `ch-${id}`): ConversationRow => ({
  kind: "dm",
  key: `d:${channelId}`,
  channelId,
  with: { type, id, name: id, handle: null },
  last: null,
  at,
  unread: 0,
  working: false,
});
const group = (id: string, at: string | null): ConversationRow => ({
  kind: "channel",
  key: `c:${id}`,
  channelId: id,
  name: id,
  displayName: null,
  icon: null,
  topic: "",
  categoryId: null,
  last: null,
  at,
  unread: 0,
  mentions: 0,
});
const nameOf = (r: ConversationRow) => (r.kind === "dm" ? r.with.name : r.kind === "channel" ? r.name : "");
const NO_PINS = { agents: [], channels: [], people: [] };

describe("Conversas as one list (the web's lab shape)", () => {
  test("a row's key is the web's: a: an agent, p: a person, c: a group", () => {
    expect(labKeyOf(dm("agent", "ada", null))).toBe("a:ada");
    expect(labKeyOf(dm("person", "rosa", null))).toBe("p:rosa");
    expect(labKeyOf(group("g1", null))).toBe("c:g1");
    expect([...pinnedKeys({ agents: ["x"], people: ["y"], channels: ["z"] })]).toEqual(["a:x", "p:y", "c:z"]);
  });

  test("the Doug first, then the pins, then everything by its last message, newest on top", () => {
    const rows = [
      dm("agent", "doug", "2026-11-20T10:00:00Z"),
      dm("agent", "ada", "2026-11-25T10:00:00Z"),
      dm("person", "rosa", "2026-11-26T10:00:00Z"),
      group("g1", "2026-11-24T10:00:00Z"),
      group("g2", "2026-11-26T12:00:00Z"),
      dm("agent", "never", null),
    ];
    const home = labHome(rows, { ...NO_PINS, channels: ["g1"] }, [], "doug", nameOf);
    expect(home.pinned.map((r) => r.key)).toEqual(["a:doug", "c:g1"]);
    expect(home.rest.map((r) => r.key)).toEqual(["c:g2", "p:rosa", "a:ada", "a:never"]);
  });

  test("a DM row wins over the same agent's starter; a category is a chip over one list, pins stay on top", () => {
    const rows = [
      dm("agent", "ada", "2026-11-25T10:00:00Z"),
      dm("agent", "ada", null, ""),
      group("g1", "2026-11-24T10:00:00Z"),
      group("g2", "2026-11-23T10:00:00Z"),
    ];
    const folders = [
      { id: "f1", name: "Clientes", items: ["c:g1", "c:g2"] },
      { id: "f2", name: "Vazia", items: [] },
    ];
    const all = labHome(rows, { ...NO_PINS, channels: ["g2"] }, folders, undefined, nameOf);
    expect(all.pinned.map((r) => r.key)).toEqual(["c:g2"]);
    expect(all.rest.map((r) => [r.key, r.at])).toEqual([
      ["a:ada", "2026-11-25T10:00:00Z"],
      ["c:g1", "2026-11-24T10:00:00Z"],
    ]);
    const clients = labHome(rows, { ...NO_PINS, channels: ["g2"] }, folders, undefined, nameOf, "f1");
    expect(clients.pinned.map((r) => r.key)).toEqual(["c:g2"]);
    expect(clients.rest.map((r) => r.key)).toEqual(["c:g1"]);
    const empty = labHome(rows, NO_PINS, folders, undefined, nameOf, "f2");
    expect([...empty.pinned, ...empty.rest]).toEqual([]);
  });

  test("Conversas follows the web's rule for who gets it, and drops the widgets and its own Fixado there", () => {
    const screen = readFileSync(join(import.meta.dir, "../../src/features/chats/ChatsScreen.tsx"), "utf8");
    expect(screen).toContain("const lab = labShape(org);");
    expect(screen).toMatch(
      /\{lab \? null :\s*\(\s*<SectionErrorBoundary component="HomeWidgets" screen="\/">\s*<HomeWidgets \/>\s*<\/SectionErrorBoundary>\s*\)\}/,
    );
    expect(screen).toContain("{pinnedRow && !lab ? (");
    const menus = readFileSync(join(import.meta.dir, "../../src/features/chats/lab-menus.tsx"), "utf8");
    // The person's own categories, saved with their sidebar view, the same on every device.
    expect(menus).toContain("setView((now) => ({ ...now, folders: change(now.folders ?? []) }));");
  });
});
