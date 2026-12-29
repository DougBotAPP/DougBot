import { expect, test } from "bun:test";
import { correctionContent } from "./feedback";
import { itemWords } from "./items";
import { memoryFocus } from "./memory-focus";
import { memoryQueryOf, memoryTerms, recallRank } from "./second-brain";

const document = (path: string) => Bun.file(`${import.meta.dir}/../../../../${path}`).text();

test("local and hybrid recall retain late ADR references from the project guide", async () => {
  const guide = await document(".github/code-map.md");
  const refs = [...guide.toLowerCase().matchAll(/\bdoug-\d{4}\b/g)];
  const last = [...new Set(refs.map((m) => m[0]))].at(-1);
  if (!last) throw new Error("Missing ADR references");
  expect(guide.toLowerCase().indexOf(last)).toBeGreaterThan(20000);
  const { refs: selected, words, complete } = memoryTerms(guide);
  expect(complete).toBeFalse();
  expect(selected).toHaveLength(12);
  expect(words).toHaveLength(24);
  expect(selected).toContain(last);
  const query = memoryQueryOf(guide);
  expect(query.length).toBeLessThanOrEqual(500);
  expect(query).toContain(last);
  const docs = guide.split("\n").flatMap((body, index) => {
    const title = body.match(/docs\/adr\/(doug-\d{4}[^) ]+)/)?.[1];
    return title ? [{ id: String(index), title, body }] : [];
  });
  const ranked = memoryFocus(guide).cover(recallRank(docs, guide), docs);
  expect(docs.some((d) => ranked.slice(0, 12).includes(d.id) && d.title.startsWith(last))).toBeTrue();
});

test("ADR 0167's December correction of the November decision survives storage formatting", async () => {
  const adr = await document("docs/adr/0167-memory-that-proves-itself.md");
  const sections = adr.split(/^## /m);
  const before = sections.find((s) => s.startsWith("Addendum (2026-11-25)"));
  const after = sections.find((s) => s.startsWith("Addendum 2026-12-24"));
  if (!before || !after) throw new Error("Missing decisions");
  expect(after.length).toBeGreaterThan(500);
  expect(itemWords({ content: correctionContent(before, after) })).toEqual({ how: "corrected", text: after });
});
