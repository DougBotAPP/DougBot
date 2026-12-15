import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Message } from "@dougbot/client";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { CaptionCombine, RevisionDetails, StandingOffer } from "@/chat/CopyCraft";
import { ADA_ID, createFakeApi, GENERAL_ID, seedState } from "./fake-api";
import { renderPage, screen, settle } from "./render";

afterEach(() => cleanup());

const reply = (body: string): Message => ({
  id: "m-reply",
  body,
  channelId: GENERAL_ID,
  threadId: null,
  createdAt: "2026-12-15T10:00:00.000Z",
  author: { type: "agent", id: ADA_ID },
  agentRunId: "run-1",
  mentionedAgentIds: [],
});

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(3);
};

test("combine the start of one caption option with the end of another by tapping", async () => {
  const body = [
    "Fiz duas opções:",
    "**Opção 1:** O café da manhã mudou. Agora tem blend novo toda semana.",
    "**Opção 2:** Acordou? O café já está pronto. Vem provar antes das 10h.",
  ].join("\n\n");
  await renderPage(<CaptionCombine message={reply(body)} />, { api: createFakeApi(seedState()), org: true });
  await click(screen().getByRole("button", { name: "Combinar opções" }));
  const preview = document.querySelector(".copy-craft__preview");
  expect(preview?.textContent).toBe("O café da manhã mudou. Vem provar antes das 10h.");
  const ends = screen().getAllByRole("radio", { name: "Opção 1" });
  await click(ends[1] as HTMLElement);
  expect(screen().getByText("Mesma opção: escolha o final de outra.")).toBeTruthy();
});

test("ask one detail back: the request names only that detail and goes to the agent", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  const now = reply("Hoje o cappuccino sai por R$ 12 ☕");
  await renderPage(<RevisionDetails message={now} before="Hoje o café sai por R$ 10 ☕" />, { api, org: true });
  const asks = screen().getAllByRole("button", { name: "Pedir só isso" });
  expect(asks).toHaveLength(2);
  await click(asks[1] as HTMLElement);
  const sent = state.calls.find((c) => c.method === "chat.post");
  expect((sent?.args.at(-1) as { body: string } | undefined)?.body).toBe(
    "@ada Troque “12” de volta para “10” e mantenha todo o resto como está.",
  );
});

test("Faça assim daqui pra frente keeps the correction for the chosen kind of work", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  await renderPage(<StandingOffer message={reply("Hoje tem café!")} ask="@ada tira o emoji da legenda" />, {
    api,
    org: true,
  });
  await click(screen().getByRole("button", { name: "Faça assim daqui pra frente" }));
  await click(screen().getByRole("radio", { name: /Em todo trabalho deste tipo/ }));
  expect(screen().getByRole("radio", { name: "Legendas" }).getAttribute("aria-checked")).toBe("true");
  await click(screen().getByRole("button", { name: "Lembrar" }));
  const kept = state.calls.find((c) => c.method === "chat.keepCorrection");
  expect(kept?.args.at(-1)).toEqual({ body: "tira o emoji da legenda", scope: "work", work: "caption" });
  expect(screen().queryByRole("button", { name: "Faça assim daqui pra frente" })).toBeNull();
});
