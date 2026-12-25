import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import {
  type Agent,
  type AgentDetail,
  type ApiClient,
  ApiProvider,
  cacheMessage,
  keys,
  type Message,
  messagesPageHasMore,
  messagesPageLimit,
  messagesQuery,
  messagesServed,
  PREFETCH_MESSAGES_PAGE,
  useBoot,
  useBootSettled,
  usePrefetchRecent,
  type WorkspaceBoot,
} from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { ADA_ID, createFakeApi, GENERAL_ID, ORG_ID, seedLegacyState, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

describe("truncated list instructions on AgentPage", () => {
  test("disables editing until AgentDetail loads full instructions, then edits and saves the full text", async () => {
    const state = seedLegacyState();
    const fullInstructions = `# Complete Agent Instructions\n\n${"Important rule line.\n".repeat(40)}`;
    const truncatedPreview = fullInstructions.slice(0, 220);
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (!ada) throw new Error("missing Ada");
    ada.instructions = fullInstructions;

    const api = createFakeApi(state);
    const origList = api.agents.list;
    api.agents.list = async (orgId) =>
      (await origList(orgId)).map((a) =>
        a.id === ADA_ID ? { ...a, instructions: truncatedPreview, instructionsTruncated: true } : a,
      );
    const origDetail = api.agents.detail;
    const holdDetail = Promise.withResolvers<Awaited<ReturnType<typeof origDetail>>>();
    api.agents.detail = async (orgId, agentId) => {
      if (agentId === ADA_ID) return holdDetail.promise;
      return origDetail(orgId, agentId);
    };

    const { services } = await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}?tab=instructions`, { api });
    await settle(6);

    // While detail is still loading, textarea is disabled so the truncated preview can never overwrite full text.
    const box = screen().getByRole("textbox", { name: "Como ele trabalha" }) as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);

    // Resolve detail with full instructions -> textarea unlocks with the complete text.
    holdDetail.resolve(await origDetail(ORG_ID, ADA_ID));
    await settle(6);
    expect(box.disabled).toBe(false);
    expect(box.value).toBe(fullInstructions);

    // Editing and saving sends the full updated instructions and immediately syncs agentDetail without flashing stale text.
    const updated = `${fullInstructions}\nFinal rule.`;
    await act(async () => fireEvent.change(box, { target: { value: updated } }));
    await settle(2);
    const saveBtn = screen().getByRole("button", { name: /^Salvar/ });
    await act(async () => fireEvent.click(saveBtn));
    await settle(6);
    const patch = state.calls.find((c) => c.method === "agents.update")?.args[2];
    expect(patch).toEqual({ instructions: updated });
    expect(box.value).toBe(updated);
    expect(services.queryClient.getQueryData<AgentDetail>(keys.agentDetail(ORG_ID, ADA_ID))?.instructions).toBe(
      updated,
    );
    expect(
      services.queryClient.getQueryData<Agent[]>(keys.agents(ORG_ID))?.find((a) => a.id === ADA_ID)
        ?.instructionsTruncated,
    ).toBeUndefined();
  });
});

describe("web ChannelPage pagination from 30-message prefetched channels and disk snapshots", () => {
  const history = (count: number): Message[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `h-${i}`,
      channelId: GENERAL_ID,
      threadId: null,
      author: { type: "person" as const, id: "u-walter" },
      body: `Mensagem antiga ${i}`,
      mentionedAgentIds: [],
      agentRunId: null,
      createdAt: new Date(Date.UTC(2026, 9, 1, 8, 0) + i * 60_000).toISOString(),
    }));

  test("scrolling up from a 30-message prefetched channel (even after new messages and a deletion) fetches older pages seamlessly", async () => {
    const state = seedState();
    const all = history(90);
    state.messages = all;
    const api = createFakeApi(state);
    const requests: { before?: string; limit?: number }[] = [];
    const realMessages = api.chat.messages;
    api.chat.messages = (orgId, channelId, options) => {
      if (channelId === GENERAL_ID && !options?.threadId) {
        requests.push({ before: options?.before, limit: options?.limit });
      }
      return realMessages(orgId, channelId, options);
    };

    // Start on another page so we can prefetch #general with PREFETCH_MESSAGES_PAGE (30) first.
    const { services, router } = await renderApp(`/org/${ORG_ID}/issues`, { api });
    await settle(6);

    await services.queryClient.prefetchQuery(
      messagesQuery(api, ORG_ID, GENERAL_ID, { limit: PREFETCH_MESSAGES_PAGE, background: true }),
    );
    expect(messagesServed(services.queryClient, ORG_ID, GENERAL_ID)).toBe(true);
    expect(messagesPageLimit(services.queryClient, ORG_ID, GENERAL_ID)).toBe(PREFETCH_MESSAGES_PAGE);
    expect(messagesPageHasMore(services.queryClient, ORG_ID, GENERAL_ID)).toBe(true);

    // Receive a new realtime message and delete 2 messages (dropping cached count to 29 < 30).
    await act(async () => {
      cacheMessage(services.queryClient, ORG_ID, {
        id: "m-live",
        channelId: GENERAL_ID,
        threadId: null,
        author: { type: "person", id: "u-walter" },
        body: "Mensagem ao vivo",
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: new Date(Date.UTC(2026, 9, 1, 10, 0)).toISOString(),
      });
      services.queryClient.setQueryData<Message[]>(keys.messages(ORG_ID, GENERAL_ID), (list) => list?.slice(2));
    });

    // Open #general: renders immediately from the prefetched cache without an extra latest-page request.
    const countBeforeOpen = requests.length;
    await act(async () => {
      await router.navigate({ to: "/org/$orgId/c/$channelId", params: { orgId: ORG_ID, channelId: GENERAL_ID } });
    });
    await settle(8);
    expect(requests.length).toBe(countBeforeOpen);
    expect(document.body.textContent).toContain("Mensagem ao vivo");
    expect(document.body.textContent).not.toContain("Mensagem antiga 55");

    // Scroll to the top: must still load older messages (before the oldest cached message) despite count === 29 < 30!
    const list = screen().getByRole("region", { name: "Mensagens" });
    await act(async () => {
      fireEvent.wheel(list, { deltaY: -100 });
      fireEvent.scroll(list, { target: { scrollTop: 0 } });
    });
    await settle(8);
    expect(requests.at(-1)?.before).toBe(all[62]?.createdAt);
    expect(requests.at(-1)?.limit).toBe(50);
    expect(document.body.textContent).toContain("Mensagem antiga 55");
  }, 15_000);

  test("scrolling up on a 30-message disk snapshot waits for server refetch instead of locking olderState to done", async () => {
    const state = seedState();
    const all = history(120);
    state.messages = all;
    const api = createFakeApi(state);
    const holdServer = Promise.withResolvers<Message[]>();
    const requests: { before?: string; limit?: number }[] = [];
    const realMessages = api.chat.messages;
    let firstTopRead = true;
    api.chat.messages = (orgId, channelId, options) => {
      if (channelId === GENERAL_ID && !options?.threadId) {
        requests.push({ before: options?.before, limit: options?.limit });
        if (!options?.before && firstTopRead) {
          firstTopRead = false;
          return holdServer.promise;
        }
      }
      return realMessages(orgId, channelId, options);
    };

    const { services, router } = await renderApp(`/org/${ORG_ID}/issues`, { api });
    await settle(6);

    // Hydrate a 30-message disk snapshot (messagesServed is false; query is stale so opening refetches).
    await act(async () => {
      services.queryClient.setQueryData(keys.messages(ORG_ID, GENERAL_ID), all.slice(-PREFETCH_MESSAGES_PAGE), {
        updatedAt: Date.now() - 60_000,
      });
      await router.navigate({ to: "/org/$orgId/c/$channelId", params: { orgId: ORG_ID, channelId: GENERAL_ID } });
    });
    await settle(6);
    expect(messagesServed(services.queryClient, ORG_ID, GENERAL_ID)).toBe(false);
    expect(document.body.textContent).toContain("Mensagem antiga 119");
    expect(document.body.textContent).not.toContain("Mensagem antiga 5");

    // User scrolls to top BEFORE the server refetch finishes: must wait, NOT lock olderState to "done"!
    const list = screen().getByRole("region", { name: "Mensagens" });
    await act(async () => {
      fireEvent.wheel(list, { deltaY: -100 });
      fireEvent.scroll(list, { target: { scrollTop: 0 } });
    });
    await settle(4);
    expect(requests.filter((r) => r.before)).toHaveLength(0);

    // Now server returns the 100-message latest page -> scrolling up loads the older 20 messages cleanly!
    await act(async () => {
      holdServer.resolve(await realMessages(ORG_ID, GENERAL_ID, { limit: 100 }));
    });
    await settle(6);
    expect(messagesServed(services.queryClient, ORG_ID, GENERAL_ID)).toBe(true);

    await act(async () => {
      fireEvent.wheel(list, { deltaY: -100 });
      fireEvent.scroll(list, { target: { scrollTop: 0 } });
    });
    await settle(6);
    expect(requests.at(-1)?.before).toBe(all[20]?.createdAt);
    expect(document.body.textContent).toContain("Mensagem antiga 5");
  }, 15_000);
});

describe("useBootSettled and usePrefetchRecent gating", () => {
  test("defers prefetch while /boot is in flight and prefetches with PREFETCH_MESSAGES_PAGE once boot settles", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Pre-populate channels & dms (simulating a disk snapshot on mobile cold start).
    qc.setQueryData(keys.channels("o1"), [
      {
        id: "c1",
        name: "general",
        topic: "",
        visibility: "public",
        isMember: true,
        unreadCount: 1,
        lastMessage: { id: "m1", body: "hi", createdAt: "2026-12-01T10:00:00.000Z" },
      },
      {
        id: "c2",
        name: "ops",
        topic: "",
        visibility: "public",
        isMember: true,
        unreadCount: 0,
        lastMessage: { id: "m2", body: "ok", createdAt: "2026-12-01T09:00:00.000Z" },
      },
    ]);
    qc.setQueryData(keys.dms("o1"), []);

    const bootGate = Promise.withResolvers<WorkspaceBoot>();
    const prefetched: { channelId: string; limit?: number; background?: boolean }[] = [];
    const api = {
      orgs: { boot: () => bootGate.promise },
      chat: {
        channels: async () => qc.getQueryData(keys.channels("o1")) ?? [],
        messages: async (_o: string, channelId: string, opts: { limit?: number; background?: boolean } = {}) => {
          prefetched.push({ channelId, limit: opts.limit, background: opts.background });
          return [];
        },
      },
      dms: { list: async () => [] },
    } as unknown as ApiClient;

    function Harness() {
      useBoot("o1");
      const booted = useBootSettled("o1");
      usePrefetchRecent("o1", 5, { enabled: booted });
      return <div data-booted={String(booted)} />;
    }

    const { container } = render(
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <Harness />
        </ApiProvider>
      </QueryClientProvider>,
    );

    // Wait past the 300ms fallback timer: while /boot is in flight, ZERO prefetches should fire!
    await Bun.sleep(360);
    expect(container.querySelector("[data-booted]")?.getAttribute("data-booted")).toBe("false");
    expect(prefetched).toHaveLength(0);

    // Settle /boot -> prefetch runs with limit=30 and background=true!
    await act(async () => {
      bootGate.resolve({
        parts: {
          channels: { status: 200, body: { channels: qc.getQueryData(keys.channels("o1")) } },
          dms: { status: 200, body: { dms: [] } },
        },
      });
    });
    await Bun.sleep(400);
    expect(container.querySelector("[data-booted]")?.getAttribute("data-booted")).toBe("true");
    expect(prefetched).toEqual([
      { channelId: "c1", limit: PREFETCH_MESSAGES_PAGE, background: true },
      { channelId: "c2", limit: PREFETCH_MESSAGES_PAGE, background: true },
    ]);
    qc.clear();
  });
});
