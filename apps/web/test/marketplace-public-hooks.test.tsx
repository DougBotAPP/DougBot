import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import {
  type PublicMarketplaceCard,
  type PublicMarketplaceItem,
  type SharedMarketplaceItem,
  useImportPublicMarketplace,
  useImportSharedMarketplace,
  usePublicMarketplace,
  usePublicMarketplaceItem,
  useReportSharedMarketplace,
  useSharedMarketplaceItem,
} from "@dougbot/client";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createFakeApi, fakeMarketplaceOf, ORG_ID, seedState } from "./fake-api";
import type { FakeMarketplace } from "./fakes/marketplace";
import { renderPage, screen } from "./render";

afterEach(cleanup);

const card: PublicMarketplaceCard = {
  id: "builtin-bot-garimpo",
  kind: "bot",
  name: "Garimpo",
  summary: "Acha dores repetidas.",
  category: "marketing",
  tags: [],
  authorName: "DougBot",
  installCount: 2,
  bot: { handle: "garimpo", role: "Pesquisa", appearance: null },
};

const publicItem: PublicMarketplaceItem = {
  ...card,
  description: "",
  version: 1,
  updatedAt: "2026-12-10T12:00:00.000Z",
  bot: { handle: "garimpo", role: "Pesquisa", instructions: "Leia.", appearance: null, skills: [], knowledgeCount: 0 },
  skill: null,
  preview: false,
  shareId: "share-1",
};

const sharedItem: SharedMarketplaceItem = {
  shareId: "share-1",
  kind: "bot",
  name: "Garimpo",
  summary: "Acha dores repetidas.",
  description: "",
  category: "marketing",
  tags: [],
  authorName: "Rita",
  version: 1,
  installCount: 2,
  updatedAt: "2026-12-10T12:00:00.000Z",
  bot: { handle: "garimpo", role: "Pesquisa", instructions: "Leia.", appearance: null, skills: [], knowledgeCount: 0 },
  skill: null,
  preview: false,
};

test("@dougbot/client public and shared marketplace hooks delegate to api.marketplace", async () => {
  const api = createFakeApi(seedState());
  const fake = fakeMarketplaceOf.get(api) as FakeMarketplace;
  const calls: string[] = [];
  fake.client.publicCatalog = async (locale) => {
    calls.push(`catalog:${locale}`);
    return { items: [card] };
  };
  fake.client.publicItem = async (id, locale) => {
    calls.push(`item:${id}:${locale}`);
    return publicItem;
  };
  fake.client.shared = async (shareId) => {
    calls.push(`shared:${shareId}`);
    return sharedItem;
  };
  fake.client.reportShared = async (shareId) => {
    calls.push(`report:${shareId}`);
  };
  fake.client.importShared = async (orgId, shareId) => {
    calls.push(`importShared:${orgId}:${shareId}`);
    return { kind: "bot", agentId: "a-1", skillId: null, renamedHandle: false };
  };
  fake.client.importBot = async (orgId, itemId) => {
    calls.push(`importBot:${orgId}:${itemId}`);
    return { agent: { id: "a-2" } } as Awaited<ReturnType<FakeMarketplace["client"]["importBot"]>>;
  };

  function Probe() {
    const catalog = usePublicMarketplace("pt-BR");
    const item = usePublicMarketplaceItem(card.id, "pt-BR");
    const shared = useSharedMarketplaceItem("share-1");
    const report = useReportSharedMarketplace();
    const importShared = useImportSharedMarketplace();
    const importPublic = useImportPublicMarketplace();
    return (
      <div>
        <span>{catalog.data?.items.length ?? 0}</span>
        <span>{item.data?.name ?? ""}</span>
        <span>{shared.data?.authorName ?? ""}</span>
        <button type="button" onClick={() => report.mutate("share-1")}>
          report
        </button>
        <button type="button" onClick={() => importShared.mutate({ orgId: ORG_ID, shareId: "share-1" })}>
          import-shared
        </button>
        <button
          type="button"
          onClick={() => importPublic.mutate({ orgId: ORG_ID, itemId: card.id, kind: "bot", locale: "pt-BR" })}
        >
          import-public
        </button>
      </div>
    );
  }

  await renderPage(<Probe />, { api });
  await waitFor(() => expect(screen().getByText("Rita")).toBeTruthy());
  expect(screen().getByText("Garimpo")).toBeTruthy();
  await act(async () => fireEvent.click(screen().getByRole("button", { name: "report" })));
  await act(async () => fireEvent.click(screen().getByRole("button", { name: "import-shared" })));
  await act(async () => fireEvent.click(screen().getByRole("button", { name: "import-public" })));
  await waitFor(() => expect(calls).toContain(`importBot:${ORG_ID}:${card.id}`));
  expect(calls).toEqual([
    "catalog:pt-BR",
    `item:${card.id}:pt-BR`,
    "shared:share-1",
    "report:share-1",
    `importShared:${ORG_ID}:share-1`,
    `importBot:${ORG_ID}:${card.id}`,
  ]);
});
