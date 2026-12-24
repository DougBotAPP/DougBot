import { expect, test } from "bun:test";
import type { GoogleDocAction } from "@dougbot/client";
import { changeParagraph } from "../src/components/google-doc/change-location";

const action = {
  state: "done",
  change: {
    before: { lead: "Valor: ", text: "10", tail: "." },
    after: { lead: "Valor: ", text: "20", tail: "." },
  },
} as GoogleDocAction;
const paragraph = (text: string) => ({ heading: null, bullet: false, segments: [{ text }] });

test("locates the saved change in the current paragraph even after text is added above", () => {
  expect(changeParagraph([paragraph("Novo título"), paragraph("Valor: 20.")], action)).toBe(1);
  expect(changeParagraph([paragraph("Valor: 10.")], { ...action, state: "withdrawn" })).toBe(0);
});

test("keeps the saved diff when the live context is stale or ambiguous", () => {
  expect(changeParagraph([paragraph("Valor: 10.")], action)).toBe(-1);
  expect(changeParagraph([paragraph("Valor: 20. Valor: 20.")], action)).toBe(-1);
  expect(changeParagraph([paragraph("Valor: 20."), paragraph("Valor: 20.")], action)).toBe(-1);
});
