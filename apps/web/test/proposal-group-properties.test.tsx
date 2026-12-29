import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { ApiError, type Proposal } from "@dougbot/client";
import { useProposalGroup } from "@dougbot/client/lib/proposals";
import { act, cleanup, fireEvent, renderHook, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(cleanup);

const click = (node: Element) => act(async () => fireEvent.click(node));
const text = (id: string, patch: Partial<Proposal> = {}): Proposal => ({
  ...(seedState().proposals[0] as Proposal),
  id,
  target: { type: "agent_instructions", agentId: ADA_ID },
  canDecide: true,
  status: "pending",
  stale: false,
  before: "original",
  after: "revised",
  ...patch,
});

test("73b0a924a8: the edit action stays next to the decision through edits in either text target", async () => {
  for (const target of [{ type: "agent_instructions", agentId: ADA_ID }, { type: "org_context" }] as const) {
    const state = seedState();
    state.proposals = [text("draft", { target })];
    await renderApp(`/org/${ORG_ID}/proposals`, { api: createFakeApi(state) });
    await settle(5);
    const review = screen().getByRole("article");
    for (const name of ["Editar antes de aceitar", "Ver diferenças", "Editar antes de aceitar"]) {
      const button = within(review).getByRole("button", { name });
      expect(button.closest(".ap-bar__acts")).toBeTruthy();
      await click(button);
      expect(Boolean(review.querySelector("textarea"))).toBe(name !== "Ver diferenças");
    }
    cleanup();
  }
});

test("a text conflict and a separate role failure report both explanations in either decision order", async () => {
  for (const first of ["text", "role"]) {
    const state = seedState();
    state.proposals = [text("text"), text("role", { target: { type: "agent_role", agentId: ADA_ID } })];
    for (const row of state.proposals) row.createdAt = row.id === first ? "2026-01-01" : "2026-01-02";
    const api = createFakeApi(state);
    const calls: string[] = [];
    api.proposals.accept = async (_, id) => {
      calls.push(id);
      throw new ApiError(id === "text" ? 409 : 403, "test", "unavailable");
    };
    await renderApp(`/org/${ORG_ID}/proposals`, { api });
    await settle(6);
    const bar = within(screen().getByRole("group", { name: "Decidir todas as propostas" }));
    for (const name of ["Aceitar todas", "Aceitar as 2"]) await click(bar.getByRole("button", { name }));
    await settle(6);
    expect(calls).toEqual([first, first === "text" ? "role" : "text"]);
    const messages = Array.from(document.querySelectorAll(".ac-toast"), (el) => el.textContent).join(" ");
    expect(messages).toContain("o texto mudou desde a proposta");
    expect(messages).toContain("Você não tem permissão para isso");
    cleanup();
  }
});

test("switches reuse the comparison and keep decision order independent of grouping, even after a refresh", async () => {
  const rows = [text("a"), text("b", { after: "different" }), text("c")];
  const { result, rerender } = renderHook((list: Proposal[]) => useProposalGroup(list), { initialProps: rows });
  const groups = result.current.texts;
  expect(result.current.ordered.map((r) => r.id)).toEqual(["a", "c", "b"]);
  for (const id of ["a", "c", "b", "a", "b", "c"]) {
    await act(async () => result.current.toggle(id));
    expect(result.current.texts).toBe(groups);
    expect(result.current.chosen).toEqual(rows.filter((r) => !result.current.off.has(r.id)));
  }
  rerender(rows.map((row) => ({ ...row, after: "new", stale: true })));
  expect(result.current.texts).not.toBe(groups);
  expect(result.current.firstLine?.text).toBe("new");
  expect(result.current.chosen).toEqual([]);
  expect(result.current.waiting).toBe(false);
});
