import { expect, test } from "bun:test";
import type { ApprovalDraft } from "../src/api/types";
import { draftComparison, draftEdits, draftValues } from "../src/lib/approval-draft";

const draft = (body: string): ApprovalDraft => ({
  subject: null,
  from: null,
  bcc: { value: ["ana@example.com"], max: 10 },
  body: { value: body, maxLength: 100_000, required: false },
});

test("the comparison ignores changes the approval would not send", () => {
  const editable = draft("One\r\nTwo");
  const values = {
    from: "other@example.com",
    subject: "Not editable",
    body: "One\nTwo",
    bcc: " ANA@example.com; ana@example.com",
  };
  expect(draftComparison({ editable, values })).toEqual({ fields: [], count: 0 });
});

test("long unchanged text folds only in the comparison, never in the payload", () => {
  const long = "palavra ".repeat(6000);
  const editable = draft(`${long}sexta`);
  const values = { ...draftValues(editable), body: `${long}quinta` };
  const { count, fields } = draftComparison({ editable, values });
  expect(count).toBe(1);
  for (const { side, parts } of fields[0]?.sides ?? []) {
    expect(parts[0]?.text).toStartWith("…");
    expect(parts[0]?.text.length).toBeLessThan(60);
    expect(parts.at(-1)).toEqual({ text: side === "before" ? "sexta" : "quinta", marked: true });
  }
  expect(draftEdits(editable, values)).toEqual({ body: values.body });
});

test("insertions, removals and changed whitespace remain visible", () => {
  const compare = (start: string, end: string) => {
    const editable = draft(start);
    const values = { ...draftValues(editable), body: end };
    return draftComparison({ editable, values }).fields[0]?.sides.map(({ parts }) =>
      parts.filter((p) => p.marked).map((p) => p.text),
    );
  };
  expect(compare("", "Olá")).toEqual([[], ["Olá"]]);
  expect(compare("Olá", "")).toEqual([["Olá"], []]);
  expect(compare("uma linha", "uma\nlinha")).toEqual([["␣"], ["↵"]]);
});
