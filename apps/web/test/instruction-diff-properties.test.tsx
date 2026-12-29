import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { FIELD_LIMITS } from "@dougbot/client/lib/field-limits";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { carryKeys } from "../src/components/google-doc/paragraph-keys";
import { ADA_ID, createFakeApi, ORG_ID, seedLegacyState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(cleanup);

async function instructions(state = seedLegacyState()) {
  await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}?tab=instructions`, { api: createFakeApi(state) });
  await settle(8);
  return screen().getByRole("region", { name: "Como a Ada trabalha" });
}

test("8de97a7305: read-only instructions render Markdown for different scripts and line endings", async () => {
  for (const word of ["sempre", "役割", "cafe\u0301 🙂"]) {
    for (const nl of ["\n", "\r\n"]) {
      const state = seedLegacyState();
      const org = state.me?.organizations[0];
      const agent = state.agents.find((a) => a.id === ADA_ID);
      if (!org || !agent) throw new Error("Missing member fixture");
      org.role = "member";
      agent.instructions = ["## Papel", `**${word}**`, "next", "", `- ${word}`].join(nl);
      const region = await instructions(state);
      expect(within(region).queryByRole("textbox")).toBeNull();
      expect([...region.querySelectorAll("strong")].map((node) => node.textContent)).toContain(word);
      expect(region.querySelector("li")?.textContent).toBe(word);
      expect(region.textContent).not.toMatch(/##|\*\*/);
      cleanup();
    }
  }
});

test("f95be1eca5: pasting instructions keeps every character and counts trimmed UTF-16 units through the limit", async () => {
  const region = await instructions();
  const field = within(region).getByRole("textbox") as HTMLTextAreaElement;
  const max = FIELD_LIMITS.instructions;
  expect(field.hasAttribute("maxlength")).toBe(false);
  for (const n of [max * 0.9 - 1, max * 0.9, max, max + 1, max + 100, max - 1, 5]) {
    const value = `  🙂${"a".repeat(n - 2)}\n `;
    await act(async () => fireEvent.change(field, { target: { value } }));
    expect(field.value).toBe(value);
    expect(field.getAttribute("aria-invalid") === "true").toBe(n > max);
    const line = region.querySelector(".ac-limit");
    expect(Boolean(line)).toBe(n >= max * 0.9);
    if (line) {
      expect(field.getAttribute("aria-describedby")).toContain(line.id);
      expect(line.textContent).toContain(n.toLocaleString("pt-BR"));
      expect(line.classList.contains("ac-field__error")).toBe(n > max);
    }
  }
});

const paragraphs = (words: string[]) =>
  words.map((text) => ({
    heading: "NORMAL_TEXT",
    bullet: false,
    segments: [{ text: "gone", mark: "removed" as const }, { text }],
  }));

test("ff3274dbd8: empty paragraphs affect ties and moved documents preserve unique keys up to 400 per middle", () => {
  for (const word of ["a", " ", "🙂", "\u0000", "__proto__"]) {
    const prev = carryKeys(null, paragraphs([word, word]));
    expect(carryKeys(prev, paragraphs(["", word, ""])).keys).toEqual(["p0", "p1", "p2"]);
  }
  for (const n of [1, 31, 32, 33, 127, 128, 129, 399, 400, 401, 2000]) {
    const old = Array.from({ length: n }, (_, i) => String(i));
    const prev = carryKeys(null, paragraphs(["", ...old, "tail"]));
    const words = ["", "new", ...old.slice(0, -1), "tail"];
    const next = carryKeys(prev, paragraphs(words));
    expect(next.words).toEqual(words);
    expect(new Set(next.keys).size).toBe(words.length);
    expect(next.keys).toEqual(
      n > 1 && n <= 400 ? ["p0", `p${prev.next}`, ...prev.keys.slice(1, n), `p${n + 1}`] : prev.keys,
    );
    expect(carryKeys(next, paragraphs(words))).toEqual(next);
  }
});
