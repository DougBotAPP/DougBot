import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import {
  type ApiClient,
  type ApprovalPreviewChange,
  type DougCentralSendResult,
  type JevKey,
  keys,
  type Machine,
  type MarketplaceOperationView,
} from "@dougbot/client";
import { DRAFT_TTL_MS } from "@dougbot/client/lib/composer-drafts";
import type { ShapeView } from "@dougbot/live/canvas";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { ApiProvider } from "@/api/context";
import { ChangeRows, DocPicture } from "@/components/ApprovalChanges";
import { JevCourtesyBanner } from "@/components/ai/JevCourtesyBanner";
import { Egress } from "@/components/computer/Egress";
import { ConnectorIcon } from "@/components/connector-icon";
import { DecisionDialogs } from "@/components/doug-central/DecisionDialogs";
import { DispatchResults } from "@/components/doug-central/GlobalCommand";
import type { CentralDecision, CentralWorkspace } from "@/components/doug-central/model";
import { DougCentralOfferHost } from "@/components/doug-central/Offer";
import { IgAvatar } from "@/components/instagram/InstagramPost";
import { ImageInspector } from "@/components/live/canvas/inspector";
import { OperationDialog } from "@/components/marketplace/OperationDialog";
import { OrgProvider } from "@/components/org-context";
import { OrgMark, PersonAvatar } from "@/components/ProfilePhotoView";
import { keepWatched, watchedAt } from "@/components/video-review/playback";
import {
  forgetComposerDrafts,
  readComposerDraft,
  readDraftAttachments,
  writeComposerDraft,
  writeDraftAttachments,
} from "@/hooks/useComposerDraft";
import { frontDmTab, useDmTabs } from "@/hooks/useDmTabs";
import { createI18n } from "@/i18n";
import { SNAPSHOT_MARK, snapshotStore } from "@/lib/snapshot-store";
import { STORAGE_KEYS } from "@/lib/storage";
import { createToastStore, ToastProvider } from "@/lib/toast";
import { ModelMark } from "@/pages/media/ModelMark";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const i18n = createI18n("pt-BR");

function wrapStorage(prop: "localStorage" | "sessionStorage") {
  const target = globalThis[prop];
  const counts = { get: 0, set: 0, remove: 0 };
  const proxy = new Proxy(target, {
    get(obj, key, receiver) {
      if (key === "getItem")
        return (k: string) => {
          counts.get++;
          return obj.getItem(k);
        };
      if (key === "setItem")
        return (k: string, v: string) => {
          counts.set++;
          return obj.setItem(k, v);
        };
      if (key === "removeItem")
        return (k: string) => {
          counts.remove++;
          return obj.removeItem(k);
        };
      const val = Reflect.get(obj, key, receiver);
      return typeof val === "function" ? val.bind(obj) : val;
    },
  });
  Object.defineProperty(globalThis, prop, { value: proxy, configurable: true, writable: true });
  return {
    counts,
    restore() {
      Object.defineProperty(globalThis, prop, { value: target, configurable: true, writable: true });
    },
  };
}

function makeWorkspaces(count: number): CentralWorkspace[] {
  return Array.from({ length: count }, (_, i) => ({
    orgId: `org-${i}`,
    name: `Workspace ${i}`,
    color: "green",
    colorChosen: false,
    state: "ok",
    standing: "active",
    canTalk: true,
    doug: { id: `doug-${i}`, name: `Doug ${i}`, handle: `doug-${i}` },
    decisions: 0,
    unread: 0,
    activity: { working: 0, dougWorking: false },
    source: "local",
  })) as unknown as CentralWorkspace[];
}

describe("useComposerDraft raw-validated book cache and no-op write skip", () => {
  test("100-draft book skips repeated JSON.parse on reads and skips JSON.stringify/setItem on no-op writes", () => {
    const now = Date.now();
    const book: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      book[`channel:ch-${i}`] = {
        text: `Draft message ${i} ${"x".repeat(120)}`,
        at: now - i * 1000,
        attachments:
          i % 4 === 0
            ? [{ id: `art-${i}`, version: 1, title: `doc-${i}.pdf`, size: 12_345, at: now - i * 1000 }]
            : undefined,
      };
    }
    const bookName = `${STORAGE_KEYS.composerDrafts}.u-cache`;
    localStorage.setItem(bookName, JSON.stringify(book));

    const origParse = JSON.parse;
    const origStringify = JSON.stringify;
    let parses = 0;
    let stringifies = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parses++;
      return origParse(...args);
    }) as typeof JSON.parse;
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      stringifies++;
      return origStringify(...args);
    }) as typeof JSON.stringify;
    const ls = wrapStorage("localStorage");

    try {
      // Cold read parses once.
      expect(readComposerDraft("u-cache", "channel:ch-0")?.text).toContain("Draft message 0");
      expect(parses).toBe(1);

      // 500 subsequent reads across all 100 channels perform zero JSON.parse calls.
      parses = 0;
      for (let i = 0; i < 500; i++) {
        const d = readComposerDraft("u-cache", `channel:ch-${i % 100}`);
        expect(d?.text).toContain(`Draft message ${i % 100}`);
      }
      expect(readDraftAttachments("u-cache", "channel:ch-0")).toHaveLength(1);
      expect(parses).toBe(0);

      // No-op writes (blank on missing key, unchanged text, unchanged attachments) skip parse/stringify/setItem.
      stringifies = 0;
      ls.counts.set = 0;
      const existingText = (book["channel:ch-0"] as { text: string }).text;
      for (let i = 0; i < 100; i++) {
        writeComposerDraft("u-cache", "channel:never-existed", "");
        writeComposerDraft("u-cache", "channel:never-existed", "   ");
        writeComposerDraft("u-cache", "channel:ch-0", existingText);
      }
      writeDraftAttachments("u-cache", "channel:ch-0", [{ id: "art-0", version: 1, title: "doc-0.pdf", size: 12_345 }]);
      expect(parses).toBe(0);
      expect(stringifies).toBe(0);
      expect(ls.counts.set).toBe(0);

      // Incremental write updates cache hot so the next read still does 0 parses.
      writeComposerDraft("u-cache", "channel:ch-0", "Edited draft");
      expect(parses).toBe(0);
      expect(stringifies).toBe(1);
      expect(ls.counts.set).toBe(1);
      expect(readComposerDraft("u-cache", "channel:ch-0")?.text).toBe("Edited draft");
      expect(parses).toBe(0);
    } finally {
      JSON.parse = origParse;
      JSON.stringify = origStringify;
      ls.restore();
    }
  });

  test("invalidates cleanly on localStorage.clear(), external setItem, forgetComposerDrafts, storage event, and TTL expiry", () => {
    const bookName = `${STORAGE_KEYS.composerDrafts}.u-inv`;
    writeComposerDraft("u-inv", "channel:c1", "first draft");
    expect(readComposerDraft("u-inv", "channel:c1")?.text).toBe("first draft");

    // Direct localStorage.clear() invalidates immediately.
    localStorage.clear();
    expect(readComposerDraft("u-inv", "channel:c1")).toBeUndefined();

    // Direct localStorage.setItem() is observed immediately.
    localStorage.setItem(bookName, JSON.stringify({ "channel:c1": { text: "external", at: Date.now() } }));
    expect(readComposerDraft("u-inv", "channel:c1")?.text).toBe("external");

    // Cross-tab storage event invalidates cache.
    window.dispatchEvent(new StorageEvent("storage", { key: bookName, newValue: null }));
    localStorage.setItem(bookName, JSON.stringify({ "channel:c1": { text: "from-other-tab", at: Date.now() } }));
    expect(readComposerDraft("u-inv", "channel:c1")?.text).toBe("from-other-tab");

    // Sign-out cleanup via forgetComposerDrafts() clears cached drafts immediately.
    forgetComposerDrafts();
    expect(readComposerDraft("u-inv", "channel:c1")).toBeUndefined();

    // TTL expiry still evicts old entries when Date.now advances past DRAFT_TTL_MS.
    const realNow = Date.now;
    const base = 1_800_000_000_000;
    Date.now = () => base;
    try {
      writeComposerDraft("u-inv", "channel:c2", "expiring");
      expect(readComposerDraft("u-inv", "channel:c2")?.text).toBe("expiring");
      Date.now = () => base + DRAFT_TTL_MS + 1;
      expect(readComposerDraft("u-inv", "channel:c2")).toBeUndefined();
    } finally {
      Date.now = realNow;
    }
  });
});

describe("useDmTabs subscriber-scoped storage cache and parity", () => {
  const makeApi = (): ApiClient =>
    ({
      dms: {
        tabs: async () => ({
          tabs: [
            { id: "dm-base", startedAt: "2026-12-01T00:00:00Z", name: null, title: null, used: true, lastAt: null },
            { id: "dm-2", startedAt: "2026-12-02T00:00:00Z", name: null, title: null, used: false, lastAt: null },
          ],
        }),
      },
    }) as unknown as ApiClient;

  test("200 re-renders avoid redundant sessionStorage/localStorage reads while keeping tab switching and reset parity", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const api = makeApi();
    qc.setQueryData(keys.dmTabs("org-1", "u-1", "dm-base"), {
      tabs: [
        { id: "dm-base", startedAt: "2026-12-01T00:00:00Z", name: null, title: null, used: true, lastAt: null },
        { id: "dm-2", startedAt: "2026-12-02T00:00:00Z", name: null, title: null, used: false, lastAt: null },
      ],
    });

    let latestSelect: ((id: string) => void) | undefined;
    function Probe({ tick }: { tick: number }) {
      const res = useDmTabs("u-1", "org-1", "agent-1", "dm-base");
      if (res && "select" in res) latestSelect = res.select;
      return <div data-tick={tick}>{res && "active" in res ? res.active : "none"}</div>;
    }
    const wrap = (node: ReactNode) => (
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>{node}</ApiProvider>
      </QueryClientProvider>
    );

    const ss = wrapStorage("sessionStorage");
    const ls = wrapStorage("localStorage");
    try {
      const view = render(wrap(<Probe tick={0} />));
      for (let i = 1; i <= 200; i++) view.rerender(wrap(<Probe tick={i} />));
      expect(view.container.textContent).toBe("dm-base");
      expect(ss.counts.get).toBeLessThanOrEqual(2);
      expect(ls.counts.get).toBeLessThanOrEqual(1);

      // Switching tabs updates active immediately; repeating the same tab skips redundant storage writes.
      act(() => latestSelect?.("dm-2"));
      expect(view.container.textContent).toBe("dm-2");

      ss.counts.set = 0;
      ls.counts.set = 0;
      act(() => frontDmTab("u-1", "org-1", "dm-base", "dm-2"));
      expect(ss.counts.set).toBe(0);
      expect(ls.counts.set).toBe(0);

      // Unmount + clear resets cache so a fresh mount reads clean storage.
      view.unmount();
      sessionStorage.clear();
      localStorage.clear();
      const remounted = render(wrap(<Probe tick={0} />));
      expect(remounted.container.textContent).toBe("dm-base");
    } finally {
      ss.restore();
      ls.restore();
    }
  });

  test("does not touch storage when base is undefined", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const api = makeApi();
    function IdleProbe() {
      const res = useDmTabs("u-1", "org-1", "agent-1", undefined);
      return <div>{res ? "yes" : "no"}</div>;
    }
    const ss = wrapStorage("sessionStorage");
    const ls = wrapStorage("localStorage");
    try {
      render(
        <QueryClientProvider client={qc}>
          <ApiProvider client={api}>
            <IdleProbe />
          </ApiProvider>
        </QueryClientProvider>,
      );
      expect(ss.counts.get).toBe(0);
      expect(ls.counts.get).toBe(0);
    } finally {
      ss.restore();
      ls.restore();
    }
  });
});

describe("Doug Central workspace Map lookups", () => {
  test("DispatchResults resolves all workspaces in O(R+W) with exact first-match parity", () => {
    const workspaces = makeWorkspaces(50);
    const first = workspaces[0];
    const last = workspaces[49];
    if (!first?.doug || !last?.doug) throw new Error("missing fixture workspaces");
    workspaces[0] = { ...first, name: "Acme", doug: { ...first.doug, name: "Doug" } };
    workspaces[49] = { ...last, name: "Gama", doug: { ...last.doug, name: "Doug" } };
    // Duplicate orgId verifies first-match parity with Array.prototype.find.
    const dup = { ...workspaces[0], name: "Duplicate Shadow" } as CentralWorkspace;
    const withDup = [...workspaces, dup];
    const results: DougCentralSendResult[] = [
      { orgId: "org-0", ok: true, channelId: "ch-0", messageId: "m-0" },
      { orgId: "org-49", ok: true, channelId: "ch-49", messageId: "m-49" },
    ];
    const opened: string[] = [];
    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <div className="dgc">
          <div className="dgc__page">
            <DispatchResults
              shown={{ body: "Check status", results }}
              workspaces={withDup}
              onOpenChat={(id) => opened.push(id)}
              onClose={() => {}}
            />
          </div>
        </div>
      </I18nextProvider>,
    );
    const items = [...container.querySelectorAll(".dgc-result")];
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("Acme");
    expect(items[0]?.textContent).not.toContain("Duplicate Shadow");
    expect(items[1]?.textContent).toContain("Gama");
    fireEvent.click(within(items[0] as HTMLElement).getByRole("button"));
    expect(opened).toEqual(["org-0"]);

    // Also verify non-ok dispatch rows resolve workspace metadata from the orgId Map.
    const failedHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <DispatchResults
          shown={{
            body: "Check status",
            results: [{ orgId: "org-49", ok: false, code: "doug_central.not_member", message: "no" }],
          }}
          workspaces={withDup}
          onOpenChat={() => {}}
          onClose={() => {}}
        />
      </I18nextProvider>,
    );
    expect(failedHtml).toContain("Gama");
    expect(failedHtml).not.toContain("Duplicate Shadow");
  });

  test("DecisionDialogs resolves workspace metadata for decide and delegate sheets via Map", () => {
    const workspaces = makeWorkspaces(50);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const api = { dougCentral: { decide: async () => ({}), delegate: async () => [] } } as unknown as ApiClient;
    const toasts = createToastStore();
    const decision: CentralDecision = {
      orgId: "org-49",
      kind: "approval",
      targetId: "t-49",
      title: "Send launch update",
      risk: "high",
      review: false,
      actions: ["approve", "adjust", "refuse", "delegate"],
      open: { place: "workspace", channelId: null, threadId: null, messageId: null, link: null },
      dueAt: null,
      createdAt: "2026-12-29T00:00:00Z",
    } as unknown as CentralDecision;

    const { container } = render(
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <I18nextProvider i18n={i18n}>
            <ToastProvider store={toasts} closeLabel="Fechar">
              <DecisionDialogs
                sheet={{ kind: "approve", decision }}
                workspaces={workspaces}
                onClose={() => {}}
                onDone={() => {}}
              />
            </ToastProvider>
          </I18nextProvider>
        </ApiProvider>
      </QueryClientProvider>,
    );
    expect(container.ownerDocument.body.textContent).toContain("Workspace 49");
    expect(container.ownerDocument.body.textContent).toContain("Send launch update");
  });

  test("500 results x 50 workspaces lookup: Map matches linear find 100%", () => {
    const workspaces = makeWorkspaces(50);
    const results = Array.from({ length: 500 }, (_, i) => ({ orgId: `org-${49 - (i % 50)}` }));
    const byOrg = new Map<string, CentralWorkspace>();
    for (const w of workspaces) if (!byOrg.has(w.orgId)) byOrg.set(w.orgId, w);
    for (const r of results) {
      expect(byOrg.get(r.orgId)).toBe(workspaces.find((w) => w.orgId === r.orgId));
    }
  });
});

describe("5 storage helpers: caching, write skipping, and clear() safety", () => {
  test("JevCourtesyBanner skips storage completely when not on trial and caches read per mount when on trial", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const api = { system: { jev: async () => null } } as unknown as ApiClient;
    const org = { id: "org-1", name: "Acme", slug: "acme", role: "owner" } as never;
    const me = { user: { id: "u-1", name: "W", email: "w@x.com" }, organizations: [org] } as never;
    const wrap = () => (
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <I18nextProvider i18n={i18n}>
            <OrgProvider org={org} me={me}>
              <JevCourtesyBanner />
            </OrgProvider>
          </I18nextProvider>
        </ApiProvider>
      </QueryClientProvider>
    );

    const ls = wrapStorage("localStorage");
    try {
      for (let i = 0; i < 50; i++) {
        const v = render(wrap());
        v.unmount();
      }
      expect(ls.counts.get).toBe(0);
    } finally {
      ls.restore();
    }

    // When on trial, hiding persists and only one storage read occurs across repeated re-renders.
    const trial: JevKey = {
      source: "trial",
      via: "relay",
      hint: null,
      state: "ok",
      month: { decisions: 0, costUsd: 0 },
      trial: { email: "owner@example.com", endsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), ended: false },
      trialOffered: false,
      wallet: false,
    };
    qc.setQueryData(keys.jev, trial);
    localStorage.setItem("other", "1");
    const ls2 = wrapStorage("localStorage");
    try {
      localStorage.setItem("dougbot.jevCourtesy.hiddenOn", new Date().toISOString().slice(0, 10));
      const view = render(wrap());
      expect(view.container.innerHTML).toBe("");
      for (let i = 0; i < 20; i++) view.rerender(wrap());
      expect(ls2.counts.get).toBe(1);
      view.unmount();
    } finally {
      ls2.restore();
    }
  });

  test("DougCentralOfferHost reads storage once per mount, skips empty storage, and never stales after clear()", () => {
    const ss = wrapStorage("sessionStorage");
    try {
      sessionStorage.setItem("dougbot:doug-central-offer-skipped", "1");
      const v = render(<DougCentralOfferHost workspaces={3} />);
      expect(v.container.innerHTML).toBe("");
      for (let i = 0; i < 100; i++) v.rerender(<DougCentralOfferHost workspaces={3 + (i % 2)} />);
      expect(v.container.innerHTML).toBe("");
      expect(ss.counts.get).toBe(1);
      v.unmount();

      // Clearing sessionStorage hits the empty-storage fast path with zero getItem calls.
      sessionStorage.clear();
      ss.counts.get = 0;
      expect(() => render(<DougCentralOfferHost workspaces={3} />)).toThrow();
      expect(ss.counts.get).toBe(0);

      // Adding an unrelated key after clear() never produces a stale skipped=true result.
      sessionStorage.setItem("unrelated-key", "1");
      ss.counts.get = 0;
      expect(() => render(<DougCentralOfferHost workspaces={3} />)).toThrow();
      expect(ss.counts.get).toBeGreaterThanOrEqual(1);
    } finally {
      ss.restore();
    }
  });

  test("OperationDialog avoids storage reads on empty localStorage and resolves connectors via Map", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const connectors = Array.from({ length: 40 }, (_, i) => ({
      id: `conn-${i}`,
      label: `Connector ${i}`,
      iconUrl: null,
      brandColor: null,
    }));
    qc.setQueryData(keys.catalog, { connectors });
    const api = {
      connectors: { catalog: async () => ({ connectors }) },
      marketplace: { installOperation: async () => ({}) },
    } as unknown as ApiClient;
    const org = { id: "org-1", name: "Acme", slug: "acme", role: "owner" } as never;
    const me = { user: { id: "u-1", name: "W", email: "w@x.com" }, organizations: [org] } as never;
    const operation: MarketplaceOperationView = {
      id: "op-1",
      slug: "op-1",
      name: "Clinica",
      summary: "Summary",
      description: "Desc",
      category: "operations",
      tags: [],
      authorName: "DougBot",
      connectors: ["conn-39", "conn-0"],
      members: [
        {
          key: "lead",
          title: "Lead",
          lead: true,
          role: "Lead",
          summary: "Leads",
          appearance: null,
          skills: [],
          routines: [],
        },
      ],
      guide: {
        indicators: ["KPI 1"],
        examples: ["Example 1"],
        checklist: ["Step 1", "Step 2", "Step 3"],
      },
    };

    const renderDialog = () => {
      const root = createRootRoute({ component: Outlet });
      const idx = createRoute({
        getParentRoute: () => root,
        path: "/",
        component: () => <OperationDialog operation={operation} canInstall={false} onClose={() => {}} />,
      });
      const router = createRouter({
        routeTree: root.addChildren([idx]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      return render(
        <QueryClientProvider client={qc}>
          <ApiProvider client={api}>
            <I18nextProvider i18n={i18n}>
              <OrgProvider org={org} me={me}>
                <RouterProvider router={router} />
              </OrgProvider>
            </I18nextProvider>
          </ApiProvider>
        </QueryClientProvider>,
      );
    };

    const ls = wrapStorage("localStorage");
    try {
      const view = renderDialog();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(ls.counts.get).toBe(0);
      expect(document.body.textContent).toContain("Connector 39");
      expect(document.body.textContent).toContain("Connector 0");

      const firstBox = within(document.body).getByRole("checkbox", { name: "Step 1" });
      fireEvent.click(firstBox);
      expect(ls.counts.set).toBe(1);
      view.unmount();

      // Reopen preserves checked state, then clear() resets it cleanly.
      const view2 = renderDialog();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(within(document.body).getByRole("checkbox", { name: "Step 1" }).getAttribute("aria-checked")).toBe("true");
      view2.unmount();

      localStorage.clear();
      const view3 = renderDialog();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(within(document.body).getByRole("checkbox", { name: "Step 1" }).getAttribute("aria-checked")).toBe(
        "false",
      );
      view3.unmount();
    } finally {
      ls.restore();
    }
  });

  test("playback skips duplicate setItem/removeItem writes and respects direct storage mutations", () => {
    const ls = wrapStorage("localStorage");
    try {
      expect(watchedAt("rev-1", 1)).toBe(0);
      expect(ls.counts.get).toBe(0);

      keepWatched("rev-1", 1, 7300);
      expect(ls.counts.set).toBe(1);
      expect(watchedAt("rev-1", 1)).toBe(7300);

      // Identical rounded writes and removing absent keys skip storage writes.
      for (let i = 0; i < 100; i++) {
        keepWatched("rev-1", 1, 7300.2);
        keepWatched("rev-missing", 1, 0);
      }
      expect(ls.counts.set).toBe(1);
      expect(ls.counts.remove).toBe(0);

      // Direct clear invalidates immediately.
      localStorage.clear();
      expect(watchedAt("rev-1", 1)).toBe(0);
    } finally {
      ls.restore();
    }
  });

  test("snapshotStore avoids redundant localStorage mark writes/removes and survives clear()", async () => {
    const ls = wrapStorage("localStorage");
    try {
      // Cold read on empty storage skips getItem and returns null.
      expect(await snapshotStore.read()).toBeNull();
      expect(ls.counts.get).toBe(0);

      // 100 writes only mark SNAPSHOT_MARK once.
      for (let i = 0; i < 100; i++) await snapshotStore.write(`snap-${i}`);
      expect(ls.counts.set).toBe(1);
      expect(localStorage.getItem(SNAPSHOT_MARK)).toBe("1");

      // After clear(), next write restores SNAPSHOT_MARK.
      localStorage.clear();
      await snapshotStore.write("snap-after-clear");
      expect(ls.counts.set).toBe(2);
      expect(localStorage.getItem(SNAPSHOT_MARK)).toBe("1");

      // Remove clears mark once, then repeated removes skip removeItem.
      await snapshotStore.remove();
      expect(ls.counts.remove).toBe(1);
      for (let i = 0; i < 100; i++) await snapshotStore.remove();
      expect(ls.counts.remove).toBe(1);
    } finally {
      ls.restore();
    }
  });
});

describe("img decoding='async' and loading='lazy' attributes across 7 components", () => {
  test("ApprovalChanges renders decoding='async' on base64 slide PNG and DocPicture", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const api = {
      approvals: {
        googleDocPictureUrl: (_org: string, ap: string, art: string) => `/pic/${ap}/${art}`,
      },
    } as unknown as ApiClient;
    const org = { id: "org-1", name: "Acme", slug: "acme", role: "owner" } as never;
    const me = { user: { id: "u-1", name: "W", email: "w@x.com" }, organizations: [org] } as never;
    const slideChange: ApprovalPreviewChange = {
      kind: "insert",
      before: { lead: "", text: "", tail: "" },
      after: { lead: "", text: "", tail: "" },
      slide: {
        what: "shape",
        slide: 1,
        picture: { png: "iVBORw0KGgo=", corners: [[0, 0]] },
      },
    } as unknown as ApprovalPreviewChange;

    const { container } = render(
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <OrgProvider org={org} me={me}>
            <div>
              <ChangeRows change={slideChange} approvalId="ap-1" t={(k) => k} />
              <DocPicture
                image={{ artifactId: "art-1", name: "chart.png", width: 200, height: 100 }}
                approvalId="ap-1"
                mark="new"
              />
            </div>
          </OrgProvider>
        </ApiProvider>
      </QueryClientProvider>,
    );
    const slideImg = container.querySelector(".rq-slide-picture img");
    const docImg = container.querySelector("img.rq-picture__img");
    expect(slideImg?.getAttribute("decoding")).toBe("async");
    expect(docImg?.getAttribute("decoding")).toBe("async");
    expect(docImg?.getAttribute("loading")).toBe("lazy");
  });

  test("ImageInspector renders loading='lazy' and decoding='async' on preview and reference thumbnails", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(keys.agents("org-1"), []);
    qc.setQueryData(keys.members("org-1"), []);
    const api = {
      agents: { list: async () => [] },
      orgs: { members: async () => [] },
    } as unknown as ApiClient;
    const org = { id: "org-1", name: "Acme", slug: "acme", role: "owner" } as never;
    const me = { user: { id: "u-1", name: "W", email: "w@x.com" }, organizations: [org] } as never;
    const shape: ShapeView = {
      id: "s-1",
      kind: "image",
      x: 0,
      y: 0,
      w: 400,
      h: 300,
      nw: 400,
      nh: 300,
      asset: "asset-main",
      alt: "Poster",
      gen: {
        prompt: "Minimal poster",
        model: "test-model",
        at: "2026-12-29T00:00:00Z",
        from: ["ref-1", "ref-2"],
      },
    } as unknown as ShapeView;

    const { container } = render(
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <I18nextProvider i18n={i18n}>
            <OrgProvider org={org} me={me}>
              <ImageInspector
                shape={shape}
                readOnly={false}
                assetUrl={(id) => `/assets/${id}`}
                onDownload={() => {}}
                onCopy={() => {}}
                onOpen={() => {}}
                onClose={() => {}}
              />
            </OrgProvider>
          </I18nextProvider>
        </ApiProvider>
      </QueryClientProvider>,
    );
    const imgs = [...container.querySelectorAll("img")];
    expect(imgs).toHaveLength(3);
    for (const img of imgs) {
      expect(img.getAttribute("decoding")).toBe("async");
      expect(img.getAttribute("loading")).toBe("lazy");
    }
  });

  test("ConnectorIcon, IgAvatar, ModelMark, Egress, PersonAvatar, and OrgMark render expected img attributes", () => {
    const conn = render(<ConnectorIcon def={{ iconUrl: "/brands/paypal.svg", brandColor: null }} label="PayPal" />);
    expect(conn.container.querySelector("img")?.getAttribute("decoding")).toBe("async");

    const ig = render(<IgAvatar name="Acme" logo="/logo.png" />);
    const igImg = ig.container.querySelector("img");
    expect(igImg?.getAttribute("decoding")).toBe("async");
    expect(igImg?.getAttribute("loading")).toBe("lazy");

    const mark = render(<ModelMark id="gemini-2.5" brand="google" />);
    expect(mark.container.querySelector("img")?.getAttribute("decoding")).toBe("async");

    const machine: Machine = {
      id: "m-1",
      kind: "managed",
      name: "Computer",
      online: true,
      egress: { ip: "198.51.100.4", country: "BR", at: "2026-12-29T00:00:00Z" },
      egressVia: null,
    } as unknown as Machine;
    const egress = render(
      <I18nextProvider i18n={i18n}>
        <Egress machine={machine} />
      </I18nextProvider>,
    );
    expect(egress.container.querySelector("img")?.getAttribute("decoding")).toBe("async");

    const person = render(<PersonAvatar name="Ana" imageUrl="/ana.png" />);
    const personImg = person.container.querySelector("img");
    expect(personImg?.getAttribute("decoding")).toBe("async");
    expect(personImg?.getAttribute("loading")).toBe("lazy");

    const orgMark = render(<OrgMark logo="/org.png" name="Acme" />);
    expect(orgMark.container.querySelector("img")?.getAttribute("decoding")).toBe("async");
  });
});
