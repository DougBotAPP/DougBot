import { describe, expect, test } from "bun:test";
import { arrivedAt, orgOfPath, readReloadedSwitch, SWITCH_NOTE_MS } from "../src/lib/workspace-switch";

describe("the workspace switch's note (docs/adr/doug-0060-animations.md, addendum 2026-11-29)", () => {
  const now = 1_000_000;
  const raw = (v: object) => JSON.stringify(v);

  test("a page that loaded for a switch goes on with it, only while it's fresh", () => {
    expect(readReloadedSwitch(raw({ title: "Trocando", name: "Zim", orgId: "o-1", at: now - 500 }), now)).toEqual({
      name: "Zim",
      orgId: "o-1",
      at: now - 500,
      reloaded: true,
    });
    expect(readReloadedSwitch(raw({ name: "Zim", orgId: null, at: now - SWITCH_NOTE_MS - 1 }), now)).toBeNull();
    // From the future (a clock moved), broken, or nothing: no curtain.
    expect(readReloadedSwitch(raw({ name: "Zim", at: now + 5000 }), now)).toBeNull();
    expect(readReloadedSwitch("{", now)).toBeNull();
    expect(readReloadedSwitch(null, now)).toBeNull();
    expect(readReloadedSwitch(raw({ name: 3, at: now }), now)).toBeNull();
  });

  test("it arrives at its workspace, or at any when it didn't know which", () => {
    expect(orgOfPath("/org/o-1/c/abc")).toBe("o-1");
    expect(orgOfPath("/login")).toBeNull();
    const note = { name: "Zim", orgId: "o-1", at: now, reloaded: false };
    expect(arrivedAt(note, "/org/o-1")).toBe(true);
    expect(arrivedAt(note, "/org/o-2/c/x")).toBe(false);
    expect(arrivedAt({ ...note, orgId: null }, "/org/o-2")).toBe(true);
    expect(arrivedAt(note, "/settings")).toBe(false);
  });
});
