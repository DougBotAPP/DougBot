import { expect, test } from "bun:test";
import { BROWSER_LIMITS, type BrowserInputEvent } from "@dougbot/adapters/machine-protocol";
import { keyboardEvents, pasteEvents, SPECIAL_KEYS } from "../../../../packages/client/src/browser/input";
import { coalesceInput } from "../../../../packages/engine/src/browser/live";
import { dragDelay, type InputState, pageCalls, relayCommands } from "../../runner/browser";
import { MAX_BROWSER_CLIENT_FRAME, parseBrowserClientFrame } from "../../src/realtime/browser";

function calls(events: unknown[], state: InputState = { held: new Set() }) {
  const data = Buffer.from(
    JSON.stringify({ type: "browser.input", agentId: "cbc57d8b-024e-4410-9791-8174d650bf44", events }),
  );
  expect(data.byteLength).toBeLessThanOrEqual(MAX_BROWSER_CLIENT_FRAME);
  const frame = parseBrowserClientFrame(data);
  if (frame?.type !== "browser.input") throw Error("not a browser input batch");
  return coalesceInput(frame.events)
    .flatMap((e) => relayCommands(e, state))
    .flatMap((c) => pageCalls(c) ?? []);
}

test("8bb0ee03a7 6391f365e7: every typed character reaches its own field, including supplementary characters", () => {
  for (const key of ["012345", "ç!+𝄞", "📁𠮷東 ", "abc🫐", "👍🏽", "①⭐ß"]) {
    for (const shiftKey of [true, false]) {
      const keys = [...key];
      const events = keys.flatMap((k) => keyboardEvents({ key: k, shiftKey }, false) ?? []);
      expect(calls(events)).toEqual(keys.map((text) => ({ method: "Input.insertText", params: { text } })));
    }
  }
  for (const key of [
    "",
    "Shift",
    "Meta",
    "CapsLock",
    "Alt",
    "Control",
    "Dead",
    "Process",
    "F24",
    "Unidentified",
    "\ud800",
    "\udfff",
  ])
    expect(keyboardEvents({ key }, true)).toBeNull();
});

test("6391f365e7: chords keep the exact key and modifier bits in both halves of a press", () => {
  for (const remoteIsMac of [true, false])
    for (let mask = 0; mask < 16; mask++) {
      const altKey = !!(mask & 1),
        ctrlKey = !!(mask & 2),
        metaKey = !!(mask & 4),
        shiftKey = !!(mask & 8);
      const modifiers = remoteIsMac || !metaKey ? mask : (mask & ~4) | 2;
      for (const key of [...Object.keys(SPECIAL_KEYS), ...(mask & 7 ? ["+", " ", "A", "é", "🪄"] : [])]) {
        const events = keyboardEvents({ key, altKey, ctrlKey, metaKey, shiftKey }, remoteIsMac);
        expect(events).not.toBeNull();
        const out = calls(events ?? []);
        expect(out.map(({ method, params: p }) => [method, p.type, p.key, p.modifiers ?? 0])).toEqual(
          ["keyDown", "keyUp"].map((type) => ["Input.dispatchKeyEvent", type, key, modifiers]),
        );
        if (modifiers & 6) expect(out.some((c) => c.params.text !== undefined)).toBe(false);
      }
    }
});

test("f33478a04f: pastes near every UTF-16 cut survive the wire and reach the page in order", () => {
  const max = BROWSER_LIMITS.inputText;
  for (const text of ["a", "\u0001", "é", "中", "𝄞", "\r\n", "💻⛺"])
    for (const change of [-2, -1, 0, 1, 2]) {
      const value = `${"x".repeat(max + change)}🌍\r\n${text.repeat(max + 1)}`;
      const parts = pasteEvents(value);
      const sent = parts.flatMap((e) => calls([e]));
      expect(sent.length).toBe(parts.length);
      for (const c of sent) {
        expect(c.method).toBe("Input.insertText");
        const piece = String(c.params.text);
        expect(piece.length).toBeLessThanOrEqual(max);
        expect(new TextDecoder().decode(new TextEncoder().encode(piece))).toBe(piece);
      }
      expect(sent.map((c) => c.params.text).join("")).toBe(value.replaceAll("\r\n", "\n"));
    }
});

test("0c69eae6b3 848912ffb8: a lost release ends each held button once, at the last pointer position", () => {
  const buttons = ["left", "right", "middle"] as const;
  for (let mask = 1; mask < 8; mask++)
    for (const target of [...buttons, "none"] as const) {
      const state: InputState = { held: new Set() };
      const down = buttons.filter((_, i) => mask & (1 << i));
      calls(
        down.map((button) => ({ kind: "mouse", type: "mousePressed", x: 1, y: 2, button })),
        state,
      );
      expect(state.buttons).toBe(mask);
      calls([{ kind: "mouse", type: "mouseMoved", x: 3, y: 4 }], state);
      const move = target === "none";
      const batch = calls(
        [{ kind: "mouse", type: move ? "mouseMoved" : "mousePressed", button: target, x: 10, y: 11 }],
        state,
      );
      const lost = down.filter((b) => move || b === target);
      expect(batch.slice(0, -1).map((c) => [c.params.type, c.params.x, c.params.y, c.params.button])).toEqual(
        lost.map((b) => ["mouseReleased", 3, 4, b]),
      );
      const held = target === "none" ? 0 : mask | (1 << buttons.indexOf(target));
      expect(batch.at(-1)?.params.buttons).toBe(held);
      expect(state.buttons).toBe(held);
    }
});

test("50655db90a 848912ffb8: replay respects the whole batch deadline and a lost release never delays hovering", () => {
  for (const gap of [0, 1, 99, 100, 101, 4000])
    for (const budget of [0, 1, 100, 780, 1000]) {
      const state: InputState = { held: new Set() };
      const until = 100 + budget;
      let now = 100;
      const run = (type: "mouseMoved" | "mousePressed" | "mouseReleased", button: "left" | "none", at: number) => {
        const event: BrowserInputEvent = { kind: "mouse", type, x: 5, y: 1, button, at };
        const wait = dragDelay(event, state, now, until);
        now += wait;
        relayCommands(event, state);
        return wait;
      };
      expect(run("mousePressed", "left", 0)).toBe(0);
      for (let i = 1; i <= 12; i++) {
        const expected = Math.min(100, gap, until - now);
        expect(run("mouseMoved", "left", gap * i)).toBe(expected);
      }
      expect(run("mouseMoved", "none", gap * 12 + 101)).toBe(0);
      expect(state.drag).toBeUndefined();
      expect(state.buttons).toBe(0);
      expect(run("mouseMoved", "none", gap * 12 + 200)).toBe(0);
    }
});
