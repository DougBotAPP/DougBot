import { expect, test } from "bun:test";
import { controls, eventTime, latency, verifyMarker } from "./run";

test("native action timing rejects stale, missing and out-of-round events", () => {
  const origin = 1797335000000;
  expect(eventTime("1797335000010250000", origin, 9, 12)).toBeCloseTo(10.25, 2);
  for (const invalid of ["", "NaN", "1797335000010", "1797335000000000000", "1797335000020000000"])
    expect(() => eventTime(invalid, origin, 9, 12)).toThrow();
});

test("native marker follows the physical cursor including on a second monitor", () => {
  const target = { x: -220, y: 120 };
  verifyMarker(target, "-219.5 120");
  expect(() => verifyMarker(undefined, "-220 120")).toThrow();
  for (const wrong of ["-220 122", "220 120", "-220", "NaN 120", "-220 120 20"])
    expect(() => verifyMarker(target, wrong)).toThrow();
});

const draft = { name: "Draft", ref_id: "@s1:e1" };
const apply = { name: "Apply", role: "button", ref_id: "@s1:e2" };
const form = {
  app: "Fixture",
  complete: true,
  snapshot_id: "s1",
  window: { title: "NativeQa" },
  tree: { children: [{ children: [draft, apply, { name: "Applied 1: Café 1" }] }] },
};
const expected = "Applied 1: Café 1";

test("only refs from the test window and its current snapshot can drive the form", () => {
  expect(controls(form, "Fixture", "NativeQa", expected)).toEqual({ draft: draft.ref_id, apply: apply.ref_id });
  expect(() => controls(form, "Other", "NativeQa", expected)).toThrow("Unexpected app");
  expect(() => controls(form, "Fixture", "Other", expected)).toThrow("Unexpected window");
  expect(() => controls({ ...form, snapshot_id: "s2" }, "Fixture", "NativeQa", expected)).toThrow("stale");
  const ambiguous = { ...form, tree: { children: [form.tree, apply] } };
  expect(() => controls(ambiguous, "Fixture", "NativeQa", expected)).toThrow("one Apply");
});

test("the native smoke test checks the voice resolver against the operating system's tree", () => {
  expect(() => controls({ ...form, complete: false }, "Fixture", "NativeQa", expected)).toThrow("Voice");
  for (const invalid of [{ role: "statictext" }, { enabled: false }, { states: ["disabled"] }]) {
    const tree = { children: [draft, { ...apply, ...invalid }, { name: expected }] };
    expect(() => controls({ ...form, tree }, "Fixture", "NativeQa", expected)).toThrow("Voice");
  }
});

test("a stale, duplicated or wrong submission is not proof of success", () => {
  for (const receipt of ["Ready", "Applied 2: Café 1", "Applied 1: Café 2"]) {
    expect(() => controls(form, "Fixture", "NativeQa", receipt)).toThrow("Missing receipt");
  }
});

test("latency uses nearest ranks and does not invent times when no round completed", () => {
  expect(latency([])).toBeNull();
  expect(latency([8.5])).toEqual({ p50: 8.5, p95: 8.5, max: 8.5 });
  expect(latency(Array.from({ length: 20 }, (_, index) => 20 - index))).toEqual({ p50: 10, p95: 19, max: 20 });
});
