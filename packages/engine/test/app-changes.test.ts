import { expect, test } from "bun:test";
import { AppChanges } from "../src/desktop/app-changes";

const window = { id: "a", title: "Orders" };
const data = { complete: true, window };
const make = (id: string, value = "10") =>
  [
    'window "Orders"',
    ...Array.from({ length: 30 }, (_, n) => ` row "Line ${n}" = "${n === 3 ? value : 10}" [@${id}:e${n}]`),
    'button "Approve"',
    'statictext "Read this"',
  ].join("\n");
test("opt-in changes retain new values, fresh refs and approvals", () => {
  const c = new AppChanges();
  expect(c.render("k", data, make("a"), true)).toBe(make("a"));
  const delta = c.render("k", data, make("b", "12"), true);
  expect(delta).toContain("Omitted 29");
  expect(delta).toContain('= "12" [@b:e3]');
  expect(delta).toContain("Approve");
  expect(delta).toContain("Read this");
  expect(delta).not.toContain("@a:");
  expect(c.render("k", data, make("c"), false)).toBe(make("c"));
});
test("scope, identity, incomplete reads, alerts and structural changes restore full text", () => {
  for (const [key, meta, s] of [
    ["k2", data, make("b")],
    ["k", { ...data, window: { ...window, id: "other" } }, make("b")],
    ["k", { ...data, complete: false }, make("b")],
    ["k", {}, make("b")],
    ["k", data, make("b") + "\nrow"],
    ["k", data, make("b").replace("statictext", "alert")],
  ] as const) {
    const c = new AppChanges();
    c.render("k", data, make("a"), true);
    expect(c.render(key, meta, s, true)).toBe(s);
  }
});
