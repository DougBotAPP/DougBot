import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => cleanup());

type State = ReturnType<typeof seedState>;
type Approval = State["approvals"][number];

const ran = { status: "approved", decidedAt: new Date().toISOString(), result: { ok: true, text: "" } } as const;

/** The seed's conversation with its approval card as given, and the reader's steps switch. */
function conversation(change: Partial<Approval>, { steps = false, more = [] as Partial<Approval>[] } = {}) {
  const state = seedState();
  const org = state.me?.organizations.find((o) => o.id === ORG_ID);
  if (!org) throw new Error("no org");
  org.showActivity = steps;
  const [first] = state.approvals;
  if (!first) throw new Error("no approval");
  Object.assign(first, change);
  state.approvals.push(...more.map((x, i) => ({ ...first, id: `ap-more-${i}`, ...x })));
  return state;
}

async function open(state: State, at = "") {
  const r = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}${at}`, { api: createFakeApi(state) });
  await settle(6);
  return r;
}

const row = () => document.querySelector('.channel__messages [data-message-id="msg-card"]');

describe("a settled approval leaves the conversation (doug-0046)", () => {
  test("refused here, its card goes, with its row", async () => {
    await open(conversation({}));
    expect(row()).not.toBeNull();
    await act(async () => fireEvent.click(within(row() as HTMLElement).getByRole("button", { name: "Recusar" })));
    await settle(4);
    const send = document.querySelector(".rq [type=submit], .rq .ac-btn--danger") as HTMLElement;
    await act(async () => fireEvent.click(send));
    await settle(6);
    expect(row()).toBeNull();
  });

  test("approved and done it is gone; failed, or with one still waiting on the card, it stays", async () => {
    await open(conversation(ran));
    expect(row()).toBeNull();
    cleanup();
    await open(conversation({ ...ran, result: { ok: false, text: "" } }));
    expect(row()).not.toBeNull();
    cleanup();
    await open(conversation(ran, { more: [{ status: "pending", result: null, decidedAt: null }] }));
    expect(row()).not.toBeNull();
  });

  test("with the agents' steps on, nothing leaves", async () => {
    await open(conversation(ran, { steps: true }));
    expect(row()?.textContent).toContain("Aprovado");
  });

  test("older than the list reaches, it is read by itself and leaves the same", async () => {
    const state = conversation(ran);
    const api = createFakeApi(state);
    const list = api.approvals.list;
    api.approvals.list = async (orgId, filter) => (filter?.messageId ? list(orgId, filter) : []);
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(8);
    expect(document.querySelector(".channel__messages [data-message-id]")).not.toBeNull();
    expect(row()).toBeNull();
  });

  test("a link to a card that left opens the request in Aprovações", async () => {
    const r = await open(conversation(ran), "?m=msg-card");
    await settle(6);
    const at = r.router.state.location;
    expect(at.pathname).toBe(`/org/${ORG_ID}/approvals`);
    expect(at.search).toMatchObject({ open: "ap-merge" });
  });
});
