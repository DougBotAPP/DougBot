import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type ApiClient, ApiProvider, type AppNotification } from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useDecisionSearch } from "../../src/features/activity/useDecisionSearch";

const PROPOSALS = [
  { id: "waits", title: "Relatório semanal", status: "pending" },
  { id: "decided", title: "Relatório mensal", status: "accepted" },
];
const notice = (proposalId: string) => ({ latest: {}, source: { proposalId } }) as AppNotification;
const NOTICES = [notice("waits"), notice("decided"), notice("another")];

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});

/** The page's search, mounted as the page mounts it: what it asks the server for, and which notices it finds. */
function searching() {
  const asked: string[] = [];
  const api = {
    proposals: {
      list: async (_org: string, filter?: { status?: string }) => {
        asked.push(filter?.status ?? "all");
        return PROPOSALS.filter((p) => !filter?.status || p.status === filter.status);
      },
    },
  } as unknown as ApiClient;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 0 } } });
  let said: ReturnType<typeof useDecisionSearch> = () => false;
  const Page = ({ query, inHistory }: { query: string; inHistory: boolean }) => {
    said = useDecisionSearch("o1", query, inHistory);
    return null;
  };
  root = createRoot(document.createElement("div"));
  const show = async (query: string, inHistory: boolean) => {
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          // biome-ignore lint/correctness/noChildrenProp: the provider's type asks for them among its props
          createElement(ApiProvider, { client: api, children: createElement(Page, { query, inHistory }) }),
        ),
      );
    });
    // The answers land after the render that asked for them.
    await act(async () => void (await Bun.sleep(10)));
    return NOTICES.filter((n) => said(n)).map((n) => n.source.proposalId);
  };
  return { asked, show };
}

test("the history finds a finished notice by its decided proposal's title, the whole list read only then", async () => {
  const { asked, show } = searching();
  expect(await show("", false)).toHaveLength(3);
  // What waits is found in the open ones; opening the history reads nothing more.
  expect(await show("relatorio", false)).toEqual(["waits"]);
  expect(await show("", true)).toHaveLength(3);
  expect(asked).toEqual(["pending"]);
  expect(await show("relatorio", true)).toEqual(["waits", "decided"]);
  expect(await show("mensal", true)).toEqual(["decided"]);
  expect(asked).toEqual(["pending", "all"]);
});
