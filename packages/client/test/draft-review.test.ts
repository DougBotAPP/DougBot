import { expect, test } from "bun:test";
import { changedWords, draftReview } from "../src/lib/draft-review";

test("keeps numbers and prices whole in a letter", () => {
  const parts = changedWords("4 fotos por R$ 900.", "6 fotos por R$ 1.200,50.");
  expect(parts.filter((p) => p.kind !== "same").map((p) => p.text)).toEqual(["4", "6", "900", "1.200,50"]);
});

test("reconstructs both texts including spaces, emoji and long replacements", () => {
  for (const [before, after] of [
    ["", "Oi!"],
    ["Olá, 👩🏽‍💻!\n", ""],
    ["x", "x"],
    ["Olá!  💚\nAbc", "Olá, 💙\n Abc"],
    [`Oi\n${"um ".repeat(12000)}fim`, `Oi\n${"dois  ".repeat(12000)}fim`],
  ] as const) {
    const parts = changedWords(before, after);
    expect(
      parts
        .filter((p) => p.kind !== "add")
        .map((p) => p.text)
        .join(""),
    ).toBe(before);
    expect(
      parts
        .filter((p) => p.kind !== "del")
        .map((p) => p.text)
        .join(""),
    ).toBe(after);
  }
});

test("compares the addresses that go with approval, including a cleared Bcc", () => {
  const entry = {
    editable: {
      from: null,
      subject: null,
      body: { value: "A", maxLength: 12, required: true },
      bcc: { value: ["a@example.com"], max: 3 },
    },
    values: { from: "", subject: "", body: "A", bcc: "" },
  };
  expect(draftReview(entry, true).bcc).toEqual([{ kind: "del", text: "a@example.com" }]);
  expect(draftReview(entry, false).bcc).toBeNull();
  entry.values.bcc = "B@example.com; b@example.com";
  expect(draftReview(entry, false).bcc).toEqual([{ kind: "same", text: "b@example.com" }]);
});
