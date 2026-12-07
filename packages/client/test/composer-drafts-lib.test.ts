import { describe, expect, test } from "bun:test";
import {
  ATTACHMENT_TTL_MS,
  DRAFT_TTL_MS,
  draftKeyOf,
  MAX_DRAFTS,
  readDraftBook,
  withDraft,
  withDraftAttachments,
} from "../src/lib/composer-drafts";

const NOW = Date.parse("2026-11-02T12:00:00.000Z");

test("a thread's composer has its own draft; a channel's (or DM's) is the channel's", () => {
  expect(draftKeyOf("c1")).toBe("channel:c1");
  expect(draftKeyOf("c1", null)).toBe("channel:c1");
  expect(draftKeyOf("c1", "t1")).toBe("thread:t1");
});

test("a typed text is kept and read back; a blank one removes the entry", () => {
  let book = withDraft({}, "channel:c1", "half a thought", NOW);
  book = withDraft(book, "thread:t1", "reply", NOW);
  const read = readDraftBook(JSON.stringify(book), NOW + 1000);
  expect(read["channel:c1"]).toEqual({ text: "half a thought", at: NOW });
  expect(read["thread:t1"]?.text).toBe("reply");
  expect(withDraft(read, "channel:c1", "   ", NOW)["channel:c1"]).toBeUndefined();
});

test("nothing, broken JSON or the wrong shape read as an empty book; bad and blank entries are skipped", () => {
  expect(readDraftBook(null, NOW)).toEqual({});
  expect(readDraftBook("{oops", NOW)).toEqual({});
  expect(readDraftBook("[1,2]", NOW)).toEqual({});
  const raw = JSON.stringify({
    a: { text: "ok", at: NOW },
    b: { text: 3, at: NOW },
    c: { text: "  ", at: NOW },
    d: "text",
  });
  expect(Object.keys(readDraftBook(raw, NOW))).toEqual(["a"]);
});

test("old drafts expire", () => {
  const raw = JSON.stringify({
    old: { text: "old", at: NOW - DRAFT_TTL_MS - 1 },
    recent: { text: "new", at: NOW - 1 },
  });
  expect(Object.keys(readDraftBook(raw, NOW))).toEqual(["recent"]);
});

test("the book keeps only the most recent drafts", () => {
  let book = {};
  for (let i = 0; i < MAX_DRAFTS + 5; i++) book = withDraft(book, `channel:${i}`, `text ${i}`, NOW + i);
  const keys = Object.keys(book);
  expect(keys).toHaveLength(MAX_DRAFTS);
  expect(keys).not.toContain("channel:0");
  expect(keys).toContain(`channel:${MAX_DRAFTS + 4}`);
});

describe("unsent files ride along for a day", () => {
  const file = (id: string) => ({ id, version: 1, title: `${id}.pdf`, size: 1200 });

  test("files alone make a draft; typing keeps them; a draft written before files reads as it was", () => {
    let book = withDraftAttachments({}, "channel:c1", [file("a")], NOW);
    expect(book["channel:c1"]).toEqual({ text: "", at: NOW, attachments: [{ ...file("a"), at: NOW }] });
    book = withDraft(book, "channel:c1", "see attached", NOW + 10);
    expect(book["channel:c1"]?.attachments?.map((a) => a.id)).toEqual(["a"]);
    expect(readDraftBook(JSON.stringify({ old: { text: "hi", at: NOW } }), NOW + 1)).toEqual({
      old: { text: "hi", at: NOW },
    });
  });

  test("past 24 hours the files go and the text stays; an entry of files alone goes", () => {
    let book = withDraft({}, "channel:c1", "keep me", NOW);
    book = withDraftAttachments(book, "channel:c1", [file("a")], NOW);
    book = withDraftAttachments(book, "thread:t1", [file("b")], NOW);
    const later = readDraftBook(JSON.stringify(book), NOW + ATTACHMENT_TTL_MS + 1);
    expect(later).toEqual({ "channel:c1": { text: "keep me", at: NOW } });
  });

  test("a file kept keeps when it was attached; none and no text removes the entry; junk files are left out", () => {
    let book = withDraftAttachments({}, "channel:c1", [file("a")], NOW);
    book = withDraftAttachments(book, "channel:c1", [file("a"), file("b")], NOW + 5000);
    expect(book["channel:c1"]?.attachments?.map((a) => [a.id, a.at])).toEqual([
      ["a", NOW],
      ["b", NOW + 5000],
    ]);
    expect(withDraftAttachments(book, "channel:c1", [], NOW)["channel:c1"]).toBeUndefined();
    const raw = JSON.stringify({ x: { text: "", at: NOW, attachments: [{ id: 3 }, null, { ...file("c"), at: NOW }] } });
    expect(readDraftBook(raw, NOW)["x"]?.attachments?.map((a) => a.id)).toEqual(["c"]);
  });
});
