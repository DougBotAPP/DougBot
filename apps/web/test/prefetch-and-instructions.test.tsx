import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import {
  type ApiClient,
  ApiProvider,
  keys,
  PREFETCH_MESSAGES_PAGE,
  useBoot,
  useBootSettled,
  usePrefetchRecent,
  type WorkspaceBoot,
} from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { ADA_ID, createFakeApi, ORG_ID, seedLegacyState } from "./fake-api";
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

    await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}?tab=instructions`, { api });
    await settle(6);

    // While detail is still loading, textarea is disabled so the truncated preview can never overwrite full text.
    const box = screen().getByRole("textbox", { name: "Como ele trabalha" }) as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);

    // Resolve detail with full instructions -> textarea unlocks with the complete text.
    holdDetail.resolve(await origDetail(ORG_ID, ADA_ID));
    await settle(6);
    expect(box.disabled).toBe(false);
    expect(box.value).toBe(fullInstructions);

    // Editing and saving sends the full updated instructions.
    const updated = `${fullInstructions}\nFinal rule.`;
    await act(async () => fireEvent.change(box, { target: { value: updated } }));
    await settle(2);
    const saveBtn = screen().getByRole("button", { name: /^Salvar/ });
    await act(async () => fireEvent.click(saveBtn));
    await settle(6);
    const patch = state.calls.find((c) => c.method === "agents.update")?.args[2];
    expect(patch).toEqual({ instructions: updated });
  });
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
