import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, fakeMailOf, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

const click = (el: Element) => act(async () => fireEvent.click(el));
const type = (el: Element, value: string) => act(async () => fireEvent.change(el, { target: { value } }));

function inboxApi(domain: string | null) {
  const state = seedState({ connections: [] });
  const api = createFakeApi(state);
  const mail = fakeMailOf.get(api);
  if (!mail) throw new Error("no mail fake");
  mail.inboxDomain = domain;
  return { state, api, mail };
}

const PAGE = `/org/${ORG_ID}/agents/${ADA_ID}?tab=overview`;
/** The fact sheet's "E-mail" row, under the computer's. */
const row = () => screen().queryByRole("button", { name: "Caixa de e-mail" });
/** The mailbox's dialog, opened from that row. */
const card = () =>
  screen()
    .getAllByRole("dialog")
    .find((d) => d.textContent?.includes("Um endereço só do agente")) as HTMLElement;
async function openBox() {
  const r = row();
  if (!r) throw new Error("no E-mail row");
  await click(r);
  await settle(4);
}

test("a server without agent mailboxes shows no E-mail row", async () => {
  const { api } = inboxApi(null);
  await renderApp(PAGE, { api });
  await settle(10);
  expect(row()).toBeNull();
});

test("the agent gets its address, with the routine in the person's words; a taken one says so", async () => {
  const { api, state, mail } = inboxApi("agents.example.com");
  mail.inboxes.set("someone-else", {
    available: true,
    domain: "agents.example.com",
    sends: true,
    suggested: null,
    mailbox: { accountId: "m0", address: "vendas@agents.example.com", unread: 0, routine: null },
  });
  await renderApp(PAGE, { api });
  await settle(10);
  // With no address yet, the row says so under the computer's.
  expect(row()?.textContent).toContain("Sem endereço ainda");
  await openBox();
  const field = within(card()).getByLabelText("Endereço");
  await type(field, "vendas");
  expect(card().textContent).toContain("vendas@agents.example.com");
  await click(within(card()).getByRole("button", { name: "Criar endereço" }));
  await settle(4);
  expect(card().textContent).toContain("Esse endereço já é de outro agente.");

  await type(within(card()).getByLabelText("Endereço"), "ada");
  await click(within(card()).getByRole("button", { name: "Criar endereço" }));
  await settle(6);
  const call = state.calls.filter((c) => c.method === "mail.createInbox").at(-1);
  expect(call?.args[2]).toMatchObject({ local: "ada", routine: { name: "Novo e-mail" } });
  expect(card().textContent).toContain("ada@agents.example.com");
  expect(card().textContent).toContain("Avisa o agente a cada e-mail");
  expect(card().textContent).toContain("Nenhum e-mail ainda.");
});

test("what arrived lists newest first and opens in a dialog; removing asks first", async () => {
  const { api, state, mail } = inboxApi("agents.example.com");
  mail.inboxes.set(ADA_ID, {
    available: true,
    domain: "agents.example.com",
    sends: false,
    suggested: null,
    mailbox: { accountId: "m1", address: "ada@agents.example.com", unread: 1, routine: null },
  });
  mail.inboxMessages.set(ADA_ID, [
    {
      id: "e1",
      folder: "inbox",
      from: { name: "Ana", address: "ana@acme.com" },
      to: [{ address: "ada@agents.example.com" }],
      subject: "Orçamento",
      date: new Date().toISOString(),
      snippet: "Pode mandar?",
      unread: true,
      attachments: [{ index: 0, filename: "pedido.pdf", contentType: "application/pdf", size: 10 }],
      text: "Pode mandar o orçamento?",
      cc: [],
      replyTo: [],
    },
  ]);
  await renderApp(PAGE, { api });
  await settle(10);
  expect(row()?.textContent).toContain("ada@agents.example.com");
  expect(row()?.textContent).toContain("1 não lido");
  await openBox();
  expect(card().textContent).toContain("Os e-mails ainda não saem daqui");
  expect(card().textContent).toContain("Sem rotina: o agente não é avisado");
  await click(within(card()).getByRole("button", { name: /Orçamento/ }));
  await settle(4);
  const dialog = screen().getAllByRole("dialog").at(-1) as HTMLElement;
  expect(dialog.textContent).toContain("Pode mandar o orçamento?");
  expect(
    within(dialog)
      .getByRole("link", { name: /pedido\.pdf/ })
      .getAttribute("href"),
  ).toContain("/mailbox/messages/e1/attachments/0");
  await click(within(dialog).getByRole("button", { name: "Fechar" }));
  await settle(2);

  await click(within(card()).getByRole("button", { name: "Avisar a cada e-mail" }));
  await settle(4);
  expect(state.calls.some((c) => c.method === "mail.restoreInboxRoutine")).toBe(true);
  expect(card().textContent).toContain("Avisa o agente a cada e-mail");

  await click(within(card()).getByRole("button", { name: "Remover endereço" }));
  await settle(2);
  const confirm = screen().getAllByRole("dialog").at(-1) as HTMLElement;
  expect(confirm.textContent).toContain("Remover ada@agents.example.com?");
  await click(within(confirm).getByRole("button", { name: "Remover endereço" }));
  await settle(6);
  expect(state.calls.some((c) => c.method === "mail.removeInbox")).toBe(true);
  expect(within(card()).getByRole("button", { name: "Criar endereço" })).toBeTruthy();
});
