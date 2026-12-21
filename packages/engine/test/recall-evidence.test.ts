import { expect, test } from "bun:test";
import { recallEvidence } from "../src/connectors/recall-evidence";

const now = Date.parse("2026-01-15");
test("keeps contradictory sources and gives recent events weight for current queries only", () => {
  const content = JSON.stringify({
    results: [
      { text: "lower demand", occurred_start: "2022-03-04" },
      { text: "higher demand", occurred_start: "2026-01-01" },
    ],
  });
  expect(recallEvidence(content, "demand", now).split(" #")[1]).toStartWith("1");
  const out = recallEvidence(content, "demanda atual demand", now);
  expect(out.split(" #")[1]).toStartWith("2");
  expect(out.endsWith(content)).toBe(true);
});
test("context and traceability break a tie without copying metadata into the index", () => {
  const content = JSON.stringify([
    { text: "sales" },
    { text: "sales", context: "retail", metadata: { source: "hidden label" }, occurred_start: "2032-01-01" },
  ]);
  const index = recallEvidence(content, "sales", now).split("\n")[0];
  expect(index).toContain("#2 (matches 1, source listed, event unknown)");
  expect(index).not.toContain("hidden label");
});
test("no change on weak matches or unsupported formats", () => {
  for (const s of ["html", "[]", "null", '[{"text":"one"},{"text":"two"}]', "[{},{}]", "x".repeat(128001)])
    expect(recallEvidence(s, "sales")).toBe(s);
});
