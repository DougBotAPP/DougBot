import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { sheetTag } from "@dougbot/ui/blocks/card-sheet";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, fakePortalOf, ORG_ID, seedState } from "./fake-api";
import { type FakePortal, portalCard } from "./fakes/portal";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

/*
 * A card in Gestão, and its task, show the work as the conversation did
 * (docs/adr/doug-0200-the-card-looks-like-the-chat.md): each scene with its time, shot and words on screen, the
 * support translation under the copy, the caption ready to paste.
 */

const ID = "01a2b3c4-0000-7000-8000-000000000001";
const WORK = `Tags: Reel · Café

### Gancho (EN)
**18 mornings, one roast.**
PT: 18 manhãs, uma torra.

### Roteiro
Estilo: Letra grande no terço inferior

**[00-03] 1. Abertura**
We roast daily.
PT: A gente torra todo dia.
Nota: Close no grão, luz da manhã
Tela: CAFÉ AURORA

**[03-08] 2. Torra**
Small batches.
PT: Lotes pequenos.
Nota: Corte seco para o torrador

### Legenda
Roasted on Monday.

#Aurora

${sheetTag(ID)}

Pasta do bruto: gravações de março`;

async function openCard(description: string) {
  const state = seedState({ authConfig: { approvalPortal: true } });
  const api = createFakeApi(state);
  const portal = fakePortalOf.get(api) as FakePortal;
  portal.cards = [portalCard({ id: "c-000001", client: "acme", title: "Reel Aurora", members: [ADA_ID], description })];
  await renderApp(`/org/${ORG_ID}/portal?client=acme&tab=plan&card=c-000001`, { api });
  await settle(8);
  const dialog = screen().getByRole("dialog", { name: "Reel Aurora" });
  return { state, part: within(dialog).getByRole("region", { name: "Descrição" }) };
}

/** What a script's scenes show, a list to a scene: its time, what it is, the copy, the translation. */
const scenes = (part: HTMLElement) =>
  [...part.querySelectorAll(".spec-block__timeline li")].map((beat) =>
    [".spec-block__time", ".spec-block__stage", ".spec-block__said", ".spec-block__support"].map(
      (of) => beat.querySelector(of)?.textContent ?? null,
    ),
  );

describe("the card in Gestão", () => {
  test("draws the conversation's work: scenes, translation under the copy, caption; the server's line never shows", async () => {
    const { part } = await openCard(WORK);
    const sheet = part.querySelector(".card-sheet") as HTMLElement;
    expect(scenes(sheet)).toEqual([
      ["00-03", "1. Abertura", "We roast daily.", "PT: A gente torra todo dia."],
      ["03-08", "2. Torra", "Small batches.", "PT: Lotes pequenos."],
    ]);
    expect(sheet.textContent).toContain("Close no grão, luz da manhã");
    expect(sheet.textContent).toContain("CAFÉ AURORA");
    expect(sheet.textContent).toContain("Pasta do bruto");
    expect(part.textContent).not.toMatch(/###|\*\*|Bloco:/);
  });

  test("a press on it reads; Editar opens the whole text, as written", async () => {
    const { part } = await openCard(WORK);
    await act(async () => fireEvent.click(part.querySelector(".spec-block__said") as HTMLElement));
    expect(part.querySelector("textarea")).toBeNull();
    await act(async () => fireEvent.click(within(part).getByRole("button", { name: "Editar descrição" })));
    expect(part.querySelector("textarea")?.value).toBe(WORK);
  });

  test("a card in a person's own words stays an article", async () => {
    const { part } = await openCard("Gravar na academia.\n\nPrazo: sexta");
    expect(part.querySelector(".card-sheet")).toBeNull();
    expect(part.textContent).toContain("Gravar na academia.");
  });
});

test("the card's task shows the same work", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  const issue = await api.issues.create(ORG_ID, { title: "Reel Aurora", description: WORK });
  await renderApp(`/org/${ORG_ID}/issues/${issue.number}`, { api });
  await settle(8);
  const sheet = document.querySelector(".issue-description .card-sheet") as HTMLElement;
  expect(scenes(sheet)).toHaveLength(2);
  expect(sheet.textContent).not.toMatch(/###|\*\*|Bloco:/);
  await act(async () => fireEvent.click(sheet.querySelector(".spec-block__said") as HTMLElement));
  expect(document.querySelector(".issue-new__text")).toBeNull();
});
