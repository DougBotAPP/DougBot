import { describe, expect, test } from "bun:test";
import { dockedAsk, dockKeyAction } from "../src/lib/composer-dock";

describe("dockedAsk", () => {
  test("the latest request of a kind the dock answers", () => {
    const asks = [
      { id: "a", kind: "approval" },
      { id: "b", kind: "question" },
      { id: "c", kind: "secret" },
    ];
    expect(dockedAsk(asks)?.id).toBe("b");
    expect(dockedAsk([{ id: "d", kind: "browser" }])?.id).toBe("d");
    expect(dockedAsk([{ id: "e", kind: "desktop" }])?.id).toBe("e");
  });

  test("none when nothing waits, or only what opens its own card", () => {
    expect(dockedAsk([])).toBeNull();
    expect(dockedAsk([{ kind: "secret" }, { kind: "proposal" }, { kind: "agent" }])).toBeNull();
  });
});

describe("dockKeyAction", () => {
  const base = { composerEmpty: true, inDock: false, count: 3, selected: -1 };

  test("↑ from an empty composer goes to the dock, never with words in it", () => {
    expect(dockKeyAction({ ...base, key: "ArrowUp" })).toEqual({ type: "focus" });
    expect(dockKeyAction({ ...base, key: "ArrowUp", composerEmpty: false })).toBeNull();
    expect(dockKeyAction({ ...base, key: "ArrowUp", mods: { shift: true } })).toBeNull();
    expect(dockKeyAction({ ...base, key: "ArrowUp", count: 0 })).toBeNull();
  });

  test("digits outside the dock are the composer's", () => {
    expect(dockKeyAction({ ...base, key: "1" })).toBeNull();
    expect(dockKeyAction({ ...base, key: "Enter" })).toBeNull();
    expect(dockKeyAction({ ...base, key: "Escape" })).toBeNull();
  });

  test("inside the dock 1–9 choose an option that exists", () => {
    const dock = { ...base, inDock: true };
    expect(dockKeyAction({ ...dock, key: "1" })).toEqual({ type: "select", index: 0 });
    expect(dockKeyAction({ ...dock, key: "3" })).toEqual({ type: "select", index: 2 });
    expect(dockKeyAction({ ...dock, key: "4" })).toBeNull();
    expect(dockKeyAction({ ...dock, key: "0" })).toBeNull();
    expect(dockKeyAction({ ...dock, count: 12, key: "9" })).toEqual({ type: "select", index: 8 });
  });

  test("Enter answers with the chosen option, nothing chosen does nothing", () => {
    const dock = { ...base, inDock: true };
    expect(dockKeyAction({ ...dock, key: "Enter", selected: 1 })).toEqual({ type: "confirm", index: 1 });
    expect(dockKeyAction({ ...dock, key: "Enter" })).toBeNull();
    expect(dockKeyAction({ ...dock, key: "Enter", selected: 1, mods: { shift: true } })).toBeNull();
  });

  test("Esc goes back to the composer; arrows move and ↓ past the last leaves", () => {
    const dock = { ...base, inDock: true };
    expect(dockKeyAction({ ...dock, key: "Escape", selected: 2 })).toEqual({ type: "composer" });
    expect(dockKeyAction({ ...dock, key: "ArrowUp" })).toEqual({ type: "select", index: 2 });
    expect(dockKeyAction({ ...dock, key: "ArrowUp", selected: 0 })).toEqual({ type: "select", index: 0 });
    expect(dockKeyAction({ ...dock, key: "ArrowDown", selected: 0 })).toEqual({ type: "select", index: 1 });
    expect(dockKeyAction({ ...dock, key: "ArrowDown", selected: 2 })).toEqual({ type: "composer" });
  });

  test("modifiers belong to the browser and the app", () => {
    const dock = { ...base, inDock: true };
    expect(dockKeyAction({ ...dock, key: "1", mods: { meta: true } })).toBeNull();
    expect(dockKeyAction({ ...base, key: "ArrowUp", mods: { ctrl: true } })).toBeNull();
  });
});
