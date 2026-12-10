import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { SharedMarketplaceItem } from "@dougbot/client";
import { cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, fakeMarketplaceOf, ORG_ID, seedState } from "./fake-api";
import type { FakeMarketplace } from "./fakes/marketplace";
import { renderApp, screen, settle } from "./render";

/** A shared bot's public page (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-10). */

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const SHARE_ID = "AbCdEfGhIjKlMnOpQrStUv";
const LONG = "Leia os comentários mais votados do nicho e anote cada dor repetida. ".repeat(20);

const item: SharedMarketplaceItem = {
  shareId: SHARE_ID,
  kind: "bot",
  name: "Garimpo de Dores com um nome bem comprido para ver a quebra de linha",
  summary: "Acha as dores que se repetem nos comentários.",
  description: "",
  category: "marketing",
  tags: [],
  authorName: "Rita",
  version: 2,
  installCount: 3,
  updatedAt: "2026-12-10T12:00:00.000Z",
  bot: {
    handle: "garimpo",
    role: "Pesquisa",
    instructions: LONG,
    appearance: null,
    skills: [{ slug: "ler-comentarios", name: "ler-comentarios", description: "Lê os 50 comentários do topo." }],
    knowledgeCount: 2,
  },
  skill: null,
};

test("shows the bot, folds long instructions and adds it to the person's workspace", async () => {
  const api = createFakeApi(seedState());
  const fake = fakeMarketplaceOf.get(api) as FakeMarketplace;
  const added: unknown[] = [];
  fake.client.shared = async () => item;
  fake.client.importShared = async (orgId, shareId) => {
    added.push([orgId, shareId]);
    return { kind: "bot", agentId: "a-new", skillId: null, renamedHandle: false };
  };
  await renderApp(`/s/${SHARE_ID}`, { api });
  await settle(8);

  expect(screen().getByRole("heading", { level: 1, name: item.name })).toBeTruthy();
  expect(screen().getByText("por Rita · 1 skill · 2 memórias · adicionado 3 vezes")).toBeTruthy();
  expect(screen().queryByText(LONG.trim())).toBeNull();
  fireEvent.click(screen().getByRole("button", { name: "Ler mais" }));
  await settle(2);
  expect(screen().getByText(LONG.trim(), { normalizer: (s) => s.trim() })).toBeTruthy();

  fireEvent.click(screen().getByRole("button", { name: /^Adicionar a / }));
  await settle(8);
  expect(added).toEqual([[ORG_ID, SHARE_ID]]);
});

test("a link that no longer works says so", async () => {
  const api = createFakeApi(seedState());
  await renderApp(`/s/${SHARE_ID}`, { api });
  await settle(8);
  expect(screen().getByRole("heading", { level: 1, name: "Este link não funciona mais" })).toBeTruthy();
});
