import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, WhatsAppAccount, WhatsAppAccountPatch } from "@dougbot/client";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/**
 * "Falar com o Doug por este número?" under a connected number (docs/adr/doug-0043-doug-on-whatsapp.md): Sim and Não
 * for whoever manages the number, the same choice left there to turn it off.
 */

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const ACCOUNT_ID = "0193e0a0-0000-7000-8000-00000000a001";

const numberOf = (over: Partial<WhatsAppAccount> = {}): WhatsAppAccount => ({
  id: ACCOUNT_ID,
  label: "Comercial",
  status: "connected",
  phone: "5511911112222",
  pushName: "Ana",
  qr: null,
  people: [],
  agentId: null,
  instructions: "",
  agentOn: false,
  agentStyle: { waitSeconds: 8, pace: "natural", messages: 3, quietMinutes: 60 },
  teamDoug: false,
  mine: true,
  manage: true,
  createdAt: "2026-11-20T10:00:00.000Z",
  ...over,
});

async function go(over: Partial<WhatsAppAccount> = {}) {
  const api = createFakeApi(seedState());
  let account = numberOf(over);
  const patches: WhatsAppAccountPatch[] = [];
  (api as { whatsapp?: unknown }).whatsapp = {
    overview: async () => ({ on: true, manage: account.manage, accounts: [account] }),
    chats: async () => ({ chats: [], next: null }),
    stickers: async () => ({ stickers: [] }),
    update: async (_org: string, _id: string, patch: WhatsAppAccountPatch) => {
      patches.push(patch);
      account = { ...account, ...(patch.teamDoug !== undefined ? { teamDoug: patch.teamDoug } : {}) };
      return account;
    },
  } as unknown as ApiClient["whatsapp"];
  const app = await renderApp(`/org/${ORG_ID}/whatsapp?account=${ACCOUNT_ID}`, { api });
  await settle(8);
  return { ...app, patches };
}

describe("talking with the Doug on a number", () => {
  test("Sim turns it on, Não turns it off, and the choice stays there", async () => {
    const { patches } = await go();
    expect(screen().getByText("Falar com o Doug por este número?")).toBeTruthy();
    const yes = screen().getByRole("radio", { name: "Sim" });
    const no = screen().getByRole("radio", { name: "Não" });
    expect(no.getAttribute("aria-checked")).toBe("true");
    await act(async () => fireEvent.click(yes));
    await settle(6);
    expect(patches).toEqual([{ teamDoug: true }]);
    expect(screen().getByRole("radio", { name: "Sim" }).getAttribute("aria-checked")).toBe("true");
    await act(async () => fireEvent.click(screen().getByRole("radio", { name: "Não" })));
    await settle(6);
    expect(patches).toEqual([{ teamDoug: true }, { teamDoug: false }]);
  });

  test("not asked of someone who can't change the number, of a number not connected, or by an older server", async () => {
    await go({ manage: false });
    expect(screen().queryByText("Falar com o Doug por este número?")).toBeNull();
    cleanup();
    await go({ status: "qr" });
    expect(screen().queryByText("Falar com o Doug por este número?")).toBeNull();
    cleanup();
    await go({ teamDoug: undefined });
    expect(screen().queryByText("Falar com o Doug por este número?")).toBeNull();
  });
});
