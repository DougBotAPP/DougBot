import { expect, test } from "bun:test";
import { chatPrefsOf } from "../src";

/** The home's widgets kept per person (docs/adr/doug-0055-redesign-vidro.md): only ids this build knows, once each. */
test("homeWidgets keeps known widgets once, in order; an empty list stays a choice", () => {
  expect(chatPrefsOf({ homeWidgets: ["review", "x", "decisions", "review"] }).homeWidgets).toEqual([
    "review",
    "decisions",
  ]);
  expect(chatPrefsOf({ homeWidgets: [] }).homeWidgets).toEqual([]);
  expect(chatPrefsOf({ homeWidgets: "decisions" }).homeWidgets).toBeUndefined();
});
