import { describe, expect, test } from "bun:test";
import type { ScreenObservation } from "../src/screen/observation";
import { createReadDeliveries, pageDelta, readAsDelta, sameDocument } from "../src/screen/read-delivery";

const look = (lines: string[], url = "https://a.example/x", at = 0): ScreenObservation => ({
  url,
  lines,
  elements: [],
  at,
});
const body = Array.from({ length: 30 }, (_, i) => `- paragraph: line ${i + 1} of the page`);

describe("a page read again", () => {
  test("the same document: fragment, trailing slash and host case don't count; the query does", () => {
    expect(sameDocument("https://A.example/x/#top", "https://a.example/x")).toBe(true);
    expect(sameDocument("https://a.example/x?p=1", "https://a.example/x?p=2")).toBe(false);
    expect(sameDocument(null, null)).toBe(false);
  });

  test("a number that moved on the same element is a changed line, given whole; the rest added or gone", () => {
    const d = pageDelta(
      look([...body, '- button "Pay" [ref=e4]', '- link "Help" [ref=e5]']),
      look([...body, '- alert: "Card declined"', '- button "Pay" [ref=e6]']),
    );
    expect(d).toEqual({
      added: ['- alert: "Card declined"'],
      changed: ['- button "Pay" [ref=e6]'],
      removed: ['- link "Help" [ref=e5]'],
      unchanged: 30,
    });
  });

  test("sent as a change only when it is shorter, on the same page, whole and not asked `full`", () => {
    const before = look([...body, '- button "Pay" [ref=e4]']);
    const after = look([...body, '- button "Pay" [ref=e4]', '- status: "Saved"']);
    const fullText = after.lines.join("\n");
    const base = { page: after, fullText, before, full: false, narrowed: false };
    const delta = readAsDelta(base);
    expect(delta?.body).toBe('Added:\n+ - status: "Saved"');
    expect(delta?.lead).toContain("31 lines");
    expect(readAsDelta({ ...base, full: true })).toBeNull();
    expect(readAsDelta({ ...base, narrowed: true })).toBeNull();
    expect(readAsDelta({ ...base, before: null })).toBeNull();
    expect(readAsDelta({ ...base, page: look(after.lines, "https://a.example/y") })).toBeNull();
    // A page that changed nearly all over is a new page; a tiny page whose change isn't shorter goes whole.
    expect(readAsDelta({ ...base, page: look(body.map((l) => `${l}!`)) })).toBeNull();
    const tiny = look(['- button "Go" [ref=e1]']);
    expect(
      readAsDelta({ page: tiny, fullText: tiny.lines[0] as string, before: look([]), full: false, narrowed: false }),
    ).toBeNull();
  });

  test("kept per run and key, for half an hour, forgotten by key or by run", () => {
    let t = 0;
    const d = createReadDeliveries(() => t);
    d.remember("r1", "k", look(body, undefined, 0));
    d.remember("r1", "k2", look(body, undefined, 0));
    expect(d.last("r1", "k")).not.toBeNull();
    expect(d.last("r2", "k")).toBeNull();
    d.forget("r1", "k");
    expect(d.last("r1", "k")).toBeNull();
    expect(d.last("r1", "k2")).not.toBeNull();
    t = 31 * 60_000;
    expect(d.last("r1", "k2")).toBeNull();
    d.remember("r1", "k3", look(body, undefined, t));
    d.forget("r1");
    expect(d.last("r1", "k3")).toBeNull();
  });
});
