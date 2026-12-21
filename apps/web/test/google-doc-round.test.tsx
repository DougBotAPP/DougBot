import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Approval, ApprovalPreviewChange } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};

const LINK = "https://docs.google.com/document/d/1DocAbcdefghij/edit?tab=t.0";
const PICTURE = "0190a000-0000-7000-8000-0000000000aa";

const words = (was: string, now: string): ApprovalPreviewChange => ({
  kind: "replace",
  before: { lead: "Valor: ", text: was, tail: " por mês." },
  after: { lead: "Valor: ", text: now, tail: " por mês." },
});
const picture: ApprovalPreviewChange = {
  kind: "insert",
  before: { lead: "Nossa equipe", text: "", tail: "\nPrazo" },
  after: { lead: "Nossa equipe", text: "", tail: "\nPrazo" },
  image: { artifactId: PICTURE, version: 1, name: "equipe.png", width: 300, height: 200 },
};

/** #eng with one card on which two agents each ask for an edit of one document. */
async function openRound(path: string, change?: (copy: Approval, image: Approval) => void) {
  const state = seedState();
  const [first] = state.approvals;
  const other = state.agents.find((a) => a.id !== first?.agentId);
  if (!first || !other) throw new Error("no seed");
  const edit = (id: string, agentId: string, by: ApprovalPreviewChange, why: string, minutes: number): Approval => ({
    ...first,
    id,
    agentId,
    runId: `run-${id}`,
    tool: "google_docs_docs_edit",
    scope: "custom:google_docs:write",
    title: "Editar um documento",
    params: { document: LINK },
    why,
    preview: {
      target: { kind: "google_doc", title: "Proposta Acme", url: LINK, account: "ana@acme.com" },
      changes: [by],
    },
    createdAt: new Date(Date.now() - minutes * 60_000).toISOString(),
  });
  const copy = edit(first.id, first.agentId, words("R$ 10 mil", "R$ 12 mil"), "O preço subiu.", 3);
  const image = edit("ap-image", other.id, picture, "A foto da equipe.", 2);
  change?.(copy, image);
  state.approvals.splice(0, 1, copy, image);
  const api = createFakeApi(state);
  api.approvals.googleDocPictureUrl = (_org, approval, id) => `/pictures/${approval}/${id}`;
  await renderApp(`/org/${ORG_ID}${path}`, { api });
  await settle(4);
  return { state, copy, image, names: [state.agents.find((a) => a.id === first.agentId)?.name ?? "", other.name] };
}

const rowsOf = (card: HTMLElement) => [...card.querySelectorAll<HTMLElement>(".rq__items > .rq__item")];
const roundCard = () => document.querySelector(".rq__items")?.closest(".rq") as HTMLElement;

describe("a round of edits on one Google Doc, by two agents", () => {
  test("one card headed by the document: each row says whose it is and shows what it changes", async () => {
    const { names, image } = await openRound(`/c/${ENG_ID}`);
    const card = roundCard();
    expect(card.querySelector(".rq__heading b")?.textContent).toBe("Mudanças em “Proposta Acme”");
    const rows = rowsOf(card);
    expect(rows.map((r) => r.querySelector(".rq-by")?.textContent)).toEqual([
      expect.stringContaining(names[0] as string),
      expect.stringContaining(names[1] as string),
    ]);
    expect(rows[0]?.querySelector(".rq-diff__mark[data-mark='old']")?.textContent).toBe("R$ 10 mil");
    expect(rows[0]?.querySelector(".rq-diff__mark[data-mark='new']")?.textContent).toBe("R$ 12 mil");
    // The picture itself, through its own approval, between the lines it goes between.
    const thumb = rows[1]?.querySelector("img.rq-picture__img");
    expect(thumb?.getAttribute("src")).toBe(`/pictures/${image.id}/${PICTURE}`);
    expect(thumb?.getAttribute("alt")).toBe("equipe.png");
    expect(rows[1]?.textContent).toContain("A foto da equipe.");
    for (const row of rows) {
      expect(within(row).getByRole("button", { name: "Recusar" })).toBeTruthy();
      expect(within(row).getByRole("button", { name: "Ver no documento" })).toBeTruthy();
    }
    // A picture that can't be read leaves its name.
    await act(async () => fireEvent.error(thumb as Element));
    expect(rowsOf(roundCard())[1]?.querySelector("img.rq-picture__img")).toBeNull();
    expect(rowsOf(roundCard())[1]?.textContent).toContain("equipe.png");
  });

  test("'Aprovar tudo' sends exactly the changes on the card", async () => {
    const { state, copy, image } = await openRound(`/c/${ENG_ID}`);
    await click(within(roundCard()).getByRole("button", { name: "Aprovar tudo" }));
    expect(state.calls.find((c) => c.method === "approvals.decideMany")?.args).toEqual([
      ORG_ID,
      [copy.id, image.id],
      "approve",
    ]);
  });

  test("refusing one leaves the other waiting, on the same card", async () => {
    const { state, image, names } = await openRound(`/c/${ENG_ID}`);
    const second = rowsOf(roundCard())[1] as HTMLElement;
    await click(within(second).getByRole("button", { name: "Recusar" }));
    await click(within(second.querySelector(".ap-refuse") as HTMLElement).getByRole("button", { name: /^Recusar/ }));
    expect(state.approvals.find((a) => a.id === image.id)?.status).toBe("refused");
    const [copyRow, imageRow] = rowsOf(roundCard());
    expect(copyRow?.dataset.status).toBe("pending");
    expect(within(copyRow as HTMLElement).getByRole("button", { name: "Aprovar" })).toBeTruthy();
    expect(imageRow?.dataset.status).toBe("refused");
    expect(imageRow?.textContent).toContain(names[1] as string);
    expect(imageRow?.textContent).toContain("Colocar a imagem “equipe.png”");
    expect(within(imageRow as HTMLElement).queryByRole("button", { name: "Desfazer" })).toBeNull();
  });

  test("an approved one never reads as waiting for another agent's, and has its own 'Desfazer'", async () => {
    await openRound(`/c/${ENG_ID}`, (_, image) => {
      image.status = "approved";
      image.canDecide = false;
      image.decidedAt = new Date().toISOString();
      image.executedAt = image.decidedAt;
      image.result = { ok: true, text: "Edited" };
    });
    const [copyRow, imageRow] = rowsOf(roundCard());
    expect(imageRow?.textContent).not.toContain("roda depois de");
    expect(imageRow?.textContent).toContain("Colocou a imagem “equipe.png”");
    expect(within(imageRow as HTMLElement).getByRole("button", { name: "Desfazer" })).toBeTruthy();
    expect(within(copyRow as HTMLElement).queryByRole("button", { name: "Desfazer" })).toBeNull();
  });

  test("approved while its turn waits for another request: it still says what it will do, not that it did", async () => {
    await openRound(`/c/${ENG_ID}`, (_, image) => {
      image.status = "approved";
      image.canDecide = false;
      image.decidedAt = new Date().toISOString();
      image.result = null;
    });
    const row = rowsOf(roundCard())[1];
    expect(row?.textContent).toContain("Colocar a imagem “equipe.png”");
    expect(row?.textContent).not.toContain("Colocou");
  });

  test("two edits of one agent never fold into a line that hides what they change", async () => {
    await openRound(`/c/${ENG_ID}`, (copy, image) => {
      image.agentId = copy.agentId;
    });
    expect(roundCard().querySelector(".rq__run")).toBeNull();
    expect(rowsOf(roundCard())).toHaveLength(2);
  });

  test("Aprovações: the document heads them, and each row says its change", async () => {
    await openRound("/approvals");
    const group = document.querySelector(".ap-group") as HTMLElement;
    expect(group.querySelector(".ap-group__who")?.textContent).toBe("Mudanças em “Proposta Acme”");
    expect(group.textContent).toContain("Trocar “R$ 10 mil” por “R$ 12 mil”");
    expect(group.textContent).toContain("Colocar a imagem “equipe.png”");
    await click(group.querySelector("[data-id='ap-image']") as HTMLElement);
    expect(document.querySelector(".ap-review .rq-picture__img")?.getAttribute("alt")).toBe("equipe.png");
    expect(within(group).getByRole("button", { name: "Aprovar tudo" })).toBeTruthy();
    expect(screen().queryByText(/pediu 2 coisas/)).toBeNull();
  });
});
