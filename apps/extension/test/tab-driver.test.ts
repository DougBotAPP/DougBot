import { expect, test } from "bun:test";
import { callOf } from "../src/agents";
import { siteMessage, TAG } from "../src/protocol";
import { keyOf } from "../src/tab-driver";

/** The person's browser for agents (docs/adr/doug-0079-person-browser.md): what the panel takes and how keys go. */

test("keys as people write them become the debugger's key events", () => {
  expect(keyOf("Enter")).toMatchObject({ key: "Enter", keyCode: 13, text: "\r", modifiers: 0 });
  expect(keyOf("Control+a")).toMatchObject({ key: "a", code: "KeyA", modifiers: 2 });
  expect(keyOf("Control+a")?.text).toBeUndefined();
  expect(keyOf("shift+Tab")).toMatchObject({ key: "Tab", modifiers: 8 });
  expect(keyOf("F5")).toMatchObject({ key: "F5", keyCode: 116 });
  expect(keyOf("Hyper+x")).toBeNull();
  expect(keyOf("Gibberish")).toBeNull();
});

test("an agent's call from the site is taken only with a call id", () => {
  const id = "4b0d4c7e-4c3e-4f7a-9a3f-1b2c3d4e5f60";
  expect(siteMessage({ [TAG]: 1, type: "tab-call", id, call: { op: "look" } })).toEqual({
    type: "tab-call",
    id,
    call: { op: "look" },
  });
  expect(siteMessage({ [TAG]: 1, type: "tab-call", id: "nope", call: {} })).toBeNull();
  expect(siteMessage({ [TAG]: 1, type: "tab-link?" })).toEqual({ type: "tab-link?" });
  expect(siteMessage({ type: "tab-call", id, call: {} })).toBeNull();
});

test("a call to hear the page names one control by its number", () => {
  const agent = { id: "a1", name: "Doug" };
  expect(callOf({ agent, op: "listen", ref: "e36" })).toEqual({ agent, op: "listen", ref: "e36" });
  expect(callOf({ agent, op: "listen", ref: "document.cookie" })).toBeNull();
  expect(callOf({ agent, op: "listen" })).toBeNull();
});
