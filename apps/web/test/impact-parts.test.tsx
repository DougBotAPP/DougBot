import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { cleanup, fireEvent, within } from "@testing-library/react";
import { ATLAS_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => {
  cleanup();
});

/** A block in #eng from Atlas, its state kept in memory, what it sends to the agent recorded. */
async function renderBlock(spec: Record<string, unknown>) {
  const state = seedState();
  const api = createFakeApi(state);
  const stored = new Map<string, { state: Record<string, unknown>; rev: number }>();
  const replies: string[] = [];
  api.artifacts.blockState = async (_orgId, id, version) => {
    const entry = stored.get(`${id}@${version}`) ?? { state: {}, rev: 0 };
    return { id, version, state: { ...entry.state }, changes: {}, rev: entry.rev };
  };
  api.artifacts.setBlockState = async (_orgId, id, version, values) => {
    const key = `${id}@${version}`;
    const prev = stored.get(key) ?? { state: {}, rev: 0 };
    const next = { state: { ...prev.state, ...values }, rev: prev.rev + 1 };
    stored.set(key, next);
    return { id, version, state: { ...next.state }, changes: {}, rev: next.rev };
  };
  api.artifacts.reply = async (_orgId, _id, text) => {
    replies.push(text);
    return { id: `msg-${replies.length}` };
  };
  const created = await api.artifacts.create(ORG_ID, {
    title: "Ajustes",
    channelId: ENG_ID,
    content: { kind: "block", spec },
  });
  state.messages.push({
    id: `m-${created.id}`,
    channelId: ENG_ID,
    threadId: null,
    author: { type: "agent", id: ATLAS_ID },
    body: 'Encontrei "14h" em quatro lugares.',
    mentionedAgentIds: [],
    agentRunId: `r-${created.id}`,
    meta: { artifacts: [{ id: created.id, version: 1 }] },
    createdAt: new Date().toISOString(),
  });
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(10);
  const block = document.querySelector<HTMLElement>(".live-block");
  if (!block) throw new Error("the block did not render");
  return { block, replies };
}

const POSTER = "0190a1b2-0000-7000-8000-000000000001";
const MAIL = "0190a1b2-0000-7000-8000-000000000002";
const INVITE = "0190a1b2-0000-7000-8000-000000000003";

const domino = {
  type: "impact_review",
  name: "ajustes",
  subject: "Oficina de coado",
  from: "14h",
  to: "16h",
  items: [
    { id: "cartaz", title: "Cartaz da Rosa", ref: { file: POSTER } },
    { id: "email", title: "E-mail agendado", ref: { schedule: MAIL }, status: "scheduled" },
    { id: "convite", title: "Convite já enviado", ref: { sent: INVITE }, status: "sent" },
  ],
  kept: [{ id: "loja", title: "Abertura da loja", why: "Outro evento às 14h" }],
};

describe("domino effect", () => {
  test("every use picked, the sent one only prepared, the other event kept; it asks once more before speaking", async () => {
    const { block, replies } = await renderBlock({ parts: [domino] });
    const card = within(block);
    expect(card.getAllByRole("checkbox").map((c) => c.getAttribute("aria-checked"))).toEqual(["true", "true", "true"]);
    expect(block.textContent).toMatch(/Abertura da loja/);
    expect(block.textContent).toMatch(/Prepare a correction|Preparar correção/);
    fireEvent.click(card.getByRole("checkbox", { name: /E-mail agendado/ }));
    await settle(5);
    const prepare = card.getByRole("button", { name: /Prepare 2 adjustments|Preparar 2 ajustes/ });
    fireEvent.click(prepare);
    await settle(3);
    // Nothing is said until the person confirms what will happen.
    expect(replies).toEqual([]);
    expect(block.textContent).toMatch(/waits for your approval|espera a sua aprovação/);
    fireEvent.click(card.getByRole("button", { name: /^(Confirm|Confirmar)$/ }));
    await settle(5);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain(POSTER);
    expect(replies[0]).toContain(INVITE);
    expect(replies[0]).not.toContain(`${MAIL})`);
    expect(replies[0]).toMatch(/E-mail agendado/);
  });

  test("Back leaves the choice as it was and says nothing", async () => {
    const { block, replies } = await renderBlock({ parts: [domino] });
    const card = within(block);
    fireEvent.click(card.getByRole("button", { name: /Prepare 3|Preparar 3/ }));
    await settle(3);
    fireEvent.click(card.getByRole("button", { name: /^(Back|Voltar)$/ }));
    await settle(3);
    expect(replies).toEqual([]);
    expect(card.getByRole("button", { name: /Prepare 3|Preparar 3/ })).toBeTruthy();
  });
});

describe("art x-ray and a detail put back", () => {
  test("claims show how sure they are, a source opens under its claim, a fix goes to the draft", async () => {
    const { block, replies } = await renderBlock({
      parts: [
        {
          type: "art_xray",
          name: "raio",
          artifactId: POSTER,
          version: 2,
          facts: [
            { id: "preco", label: "Total", value: "R$ 78", status: "calculated", calc: "R$ 39 × 2" },
            {
              id: "hora",
              label: "Horário",
              value: "14h",
              status: "contradictory",
              evidence: [{ ref: { file: MAIL }, quote: "passou pras 16h" }],
              fix: "16h",
              spot: { x: 80, y: 20 },
            },
          ],
        },
      ],
    });
    const card = within(block);
    expect(block.textContent).toMatch(/1 (Calculated|Calculado)/);
    // The contradictory claim opens first, with its words and its fix picked.
    expect(block.textContent).toContain("passou pras 16h");
    expect(card.getByRole("checkbox", { name: /16h/ }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(card.getByRole("button", { name: /Fix 1|Corrigir 1/ }));
    await settle(3);
    fireEvent.click(card.getByRole("button", { name: /^(Confirm|Confirmar)$/ }));
    await settle(5);
    expect(replies[0]).toMatch(/"14h" → "16h"/);
  });

  test("nothing goes back until a detail is picked", async () => {
    const { block, replies } = await renderBlock({
      parts: [
        {
          type: "version_restore",
          name: "voltar",
          artifactId: POSTER,
          current: 4,
          details: [{ id: "titulo", label: "Título", from: 2, was: "Oficina de coado", now: "Oficina de café" }],
        },
      ],
    });
    const card = within(block);
    const button = card.getByRole("button", { name: /Put back 1|Voltar 1/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(card.getByRole("checkbox", { name: /Título/ }));
    await settle(5);
    fireEvent.click(card.getByRole("button", { name: /Put back 1|Voltar 1/ }));
    await settle(3);
    fireEvent.click(card.getByRole("button", { name: /^(Confirm|Confirmar)$/ }));
    await settle(5);
    expect(replies[0]).toMatch(/v2: "Oficina de coado"/);
  });
});
