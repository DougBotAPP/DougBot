import { expect, test } from "bun:test";
import type { ArtifactDetail, Message } from "../src/api/types";
import { claimsOf, documentExcerpt, factParts } from "../src/lib/origins";

test("the price, date and time are separate targets and the message still copies verbatim", () => {
  const text = "Só em 15 de dezembro de 2026, até 11h30, por R$ 19,90. Desconto de 10%.";
  const parts = factParts(text, [{ text: "R$ 19,90", origin: { kind: "integration", label: "Loja" } }]);
  expect(parts.map((p) => p.text).join("")).toBe(text);
  expect(parts.filter((p) => p.fact).map((p) => p.text)).toEqual([
    "15 de dezembro de 2026",
    "11h30",
    "R$ 19,90",
    "10%",
  ]);
  expect(parts.filter((p) => p.fact?.origin)).toHaveLength(1);
  expect(factParts("119,90", [{ text: "19,90", origin: { kind: "inference" } }])[0]?.fact?.origin).toBeUndefined();
});
test("unsafe and stale references are never actionable", () => {
  const m = {
    author: { type: "agent" },
    body: "15%",
    meta: {
      origins: [
        null,
        { text: "15%", origin: { kind: "web", url: "javascript:alert(1)" } },
        { text: "15%", origin: { kind: "document", id: "bad" } },
        { text: "12%", origin: { kind: "inference" } },
      ],
    },
  } as unknown as Message;
  expect(claimsOf(m)).toEqual([]);
});
test("a missing or inaccessible file cannot supply an excerpt, and an exact page never quotes a neighboring page", () => {
  const doc = { content: { kind: "file", text: "private 10%\fdesconto de 10%" } } as ArtifactDetail;
  expect(documentExcerpt(undefined, "10%")).toBe("");
  expect(documentExcerpt(doc, "10%", 2)).toBe("desconto de 10%");
  expect(documentExcerpt(doc, "10%", 3)).toBe("");
});
test("a non-numeric statement and an explicitly estimated number are tappable", () => {
  const text = "O atendimento é remoto";
  expect(factParts(text, [{ text, origin: { kind: "memory" } }])[0]?.fact?.origin?.kind).toBe("memory");
  const estimate = "Minha estimativa é 12%";
  expect(factParts(estimate, [{ text: estimate, origin: { kind: "inference" } }]).at(-1)?.fact?.origin?.kind).toBe(
    "inference",
  );
});
