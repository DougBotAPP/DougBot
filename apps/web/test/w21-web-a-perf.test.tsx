import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { DatabaseConnection, DatabasePolicy, KanbanBoard, OrgSummary } from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { ApiProvider } from "@/api/context";
import { MESSAGE_STICKER } from "@/chat/ChatMedia";
import { AgentPictureStudio } from "@/components/AgentPictureStudio";
import { useNearScreen } from "@/components/blocks/near-screen";
import { SeriesPrompt } from "@/components/calendar/SeriesPrompt";
import { DatabaseRulesPanel } from "@/components/DatabaseRules";
import { DeleteAgentDialog, DeleteAgentsDialog } from "@/components/DeleteAgentDialog";
import { PauseDialog } from "@/components/governance/OverviewTab";
import { GetServerDialog, HostingSheet } from "@/components/HostingChoice";
import { ImportFailureNote } from "@/components/ImportFailure";
import { MessageInitiative } from "@/components/InitiativeActions";
import { KanbanLabelsDialog } from "@/components/kanban/KanbanLabelsDialog";
import { NewBoardDialog } from "@/components/kanban/NewBoardDialog";
import { WhatsAppCrmPanel } from "@/components/kanban/WhatsAppCrmPanel";
import { SaveVersionDialog } from "@/components/live/VersionsPanel";
import { OrgProvider } from "@/components/org-context";
import { useDecisionsCount } from "@/hooks/useDecisionsCount";
import { DOCK_PANELS_QUERY, useDockPanels } from "@/hooks/useDockPanels";
import { useKeeperName, usePersonalView } from "@/hooks/usePersonalView";
import { createI18n } from "@/i18n";
import { ThemeProvider, useTheme } from "@/lib/theme";
import { createToastStore, ToastProvider } from "@/lib/toast";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { notification } from "./fakes/notifications";

const ROOT = path.join(import.meta.dir, "../../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

function renderDetached(ui: ReactNode) {
  const container = document.createElement("div");
  return render(ui, { container });
}

function makeProviders(state = seedState(), orgOverride?: Partial<OrgSummary>) {
  const api = createFakeApi(state);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const i18n = createI18n("pt-BR");
  const toastStore = createToastStore();
  const me = state.me;
  const baseOrg = me?.organizations[0];
  if (!baseOrg || !me) throw new Error("seedState must include org and me");
  const org: OrgSummary = { ...baseOrg, ...orgOverride };
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <ToastProvider store={toastStore} closeLabel="Fechar">
            <OrgProvider org={org} me={me}>
              {children}
            </OrgProvider>
          </ToastProvider>
        </ApiProvider>
      </QueryClientProvider>
    </I18nextProvider>
  );
  return { api, qc, org, Wrapper };
}

const flush = async (ticks = 6) => {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
};

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("S8-01..S8-03, S8-09..S8-13: lazy bundle boundaries stay decoupled", () => {
  test("MediaPicker and ChatMedia keep heavy picker/sticker/gif renderers out of static imports", () => {
    const picker = read("apps/web/src/components/MediaPicker.tsx");
    expect(picker).not.toContain("GifPicker");
    expect(picker).not.toContain("StickerPicker");
    expect(picker).not.toContain("useGifSearch");
    expect(picker).toContain('import("./MediaPickerTabs")');

    const media = read("apps/web/src/chat/ChatMedia.tsx");
    expect(media).not.toContain("AgentSticker");
    expect(media).not.toContain("ChatGif");
    expect(media).toContain('import("./ChatMediaContent")');
    expect(MESSAGE_STICKER).toBe(120);
  });

  test("Agora keeps AgoraList, QueueDialog, and TaskBits lazy and guards reflow + waiting query", () => {
    const agora = read("apps/web/src/components/Agora.tsx");
    expect(agora).not.toContain("TaskBits");
    expect(agora).not.toContain("useWaitingOnMe");
    expect(agora).toContain('import("./AgoraPanel")');
    expect(agora).toContain('import("@/components/ComputerQueue")');
    expect(agora).toContain("if (next && !below && button.current)");

    const panel = read("apps/web/src/components/AgoraPanel.tsx");
    expect(panel).toContain("enabled: waitingOnMe > 0");
  });

  test("FileView lazy-loads ImageZoom and FileVideoPlayer without static VideoPlayer import", () => {
    const src = read("apps/web/src/components/artifacts/FileView.tsx");
    expect(src).not.toMatch(/import\s*\{[^}]*\bVideoPlayer\b[^}]*\}\s*from\s*"@dougbot\/ui"/);
    expect(src).not.toMatch(/import\s*\{[^}]*\bImageZoom\b[^}]*\}\s*from\s*"\.\/ImageZoom"/);
    expect(src).toContain('import("./ImageZoom")');
    expect(src).toContain('import("./FileVideoPlayer")');
  });

  test("AppsDownload, AppPreviewCard, CrossMachine, InitiativeActions, and AutoCall keep heavy imports lazy", () => {
    const apps = read("apps/web/src/components/AppsDownload.tsx");
    expect(apps).not.toContain("OpenOnPhone");
    expect(apps).not.toContain("devices/parts");
    expect(apps).not.toContain("apps-download.css");
    expect(apps).toContain('import("./AppsDownloadSection")');

    const section = read("apps/web/src/components/AppsDownloadSection.tsx");
    expect(section).toContain('import("@/components/OpenOnPhone")');

    const preview = read("apps/web/src/components/local-apps/AppPreviewCard.tsx");
    expect(preview).toContain('import("./AppShareDialog")');
    expect(preview).not.toMatch(/import\s*\{[^}]*\bAppShareDialog\b[^}]*\}\s*from/);

    const cross = read("apps/web/src/components/computer/CrossMachine.tsx");
    expect(cross).not.toContain("ComputerPortrait");
    expect(cross).not.toContain("useAccountMachines");
    expect(cross).toContain('import("./AccountComputersCard")');

    const initiative = read("apps/web/src/components/InitiativeActions.tsx");
    expect(initiative).not.toContain("hub-format");
    expect(initiative).not.toContain("proactivity-view");
    expect(initiative).not.toContain("initiative-actions.css");
    expect(initiative).toContain('import("./InitiativeActionsView")');

    const autoCall = read("apps/web/src/live-voice/AutoCall.tsx");
    expect(autoCall).toContain('from "./live-voice-context"');
    expect(autoCall).toContain('import("./LiveVoice")');
    expect(autoCall).not.toMatch(/import\s*\{[^}]*NeedsKeyDialog/);
  });

  test("MessageInitiative returns null immediately for non-proactive messages", () => {
    const { container } = renderDetached(
      <MessageInitiative
        orgId={ORG_ID}
        message={{
          id: "m-1",
          channelId: "c-1",
          threadId: null,
          author: { type: "agent", id: "a-1" },
          body: "hello",
          mentionedAgentIds: [],
          agentRunId: null,
          meta: {},
          createdAt: new Date().toISOString(),
        }}
      />,
    );
    expect(container.innerHTML).toBe("");
  });
});

describe("S8-04 & S8-05: global hook query gates", () => {
  test("usePersonalView and useKeeperName skip members/roles fetches in team workspaces", async () => {
    const state = seedState();
    const { api, Wrapper } = makeProviders(state, { mode: "team" });
    let memberCalls = 0;
    let roleCalls = 0;
    const realMembers = api.orgs.members.bind(api.orgs);
    const realRoles = api.roles.list.bind(api.roles);
    api.orgs.members = async (orgId) => {
      memberCalls += 1;
      return realMembers(orgId);
    };
    api.roles.list = async (orgId) => {
      roleCalls += 1;
      return realRoles(orgId);
    };
    const captured: {
      value: { personal: boolean; others: number | undefined; solo: boolean; keeper: string | null } | null;
    } = { value: null };
    function Probe() {
      const pv = usePersonalView();
      const keeper = useKeeperName();
      captured.value = { ...pv, keeper };
      return null;
    }
    renderDetached(
      <Wrapper>
        <Probe />
      </Wrapper>,
    );
    await flush();
    expect(captured.value).toEqual({ personal: false, others: undefined, solo: false, keeper: null });
    expect(memberCalls).toBe(0);
    expect(roleCalls).toBe(0);
  });

  test("usePersonalView and useKeeperName fetch members and roles in personal workspaces", async () => {
    const state = seedState();
    const { api, Wrapper } = makeProviders(state, { mode: "personal" });
    let memberCalls = 0;
    let roleCalls = 0;
    const realMembers = api.orgs.members.bind(api.orgs);
    const realRoles = api.roles.list.bind(api.roles);
    api.orgs.members = async (orgId) => {
      memberCalls += 1;
      return realMembers(orgId);
    };
    api.roles.list = async (orgId) => {
      roleCalls += 1;
      return realRoles(orgId);
    };
    let personal = false;
    let others: number | undefined;
    function Probe() {
      const pv = usePersonalView();
      useKeeperName();
      personal = pv.personal;
      others = pv.others;
      return null;
    }
    renderDetached(
      <Wrapper>
        <Probe />
      </Wrapper>,
    );
    await flush();
    expect(personal).toBe(true);
    expect(typeof others).toBe("number");
    expect(memberCalls).toBe(1);
    expect(roleCalls).toBe(1);
  });

  test("useDecisionsCount skips /waiting when notificationCount.waiting is 0 and fetches when > 0", async () => {
    const emptyState = seedState({ notifications: [] });
    const { api: emptyApi, Wrapper: EmptyWrapper } = makeProviders(emptyState);
    let emptyWaitingCalls = 0;
    const realEmptyWaiting = emptyApi.notifications.waiting.bind(emptyApi.notifications);
    emptyApi.notifications.waiting = async (orgId) => {
      emptyWaitingCalls += 1;
      return realEmptyWaiting(orgId);
    };
    let emptyCount: number | null = null;
    function ProbeEmpty() {
      emptyCount = useDecisionsCount();
      return null;
    }
    renderDetached(
      <EmptyWrapper>
        <ProbeEmpty />
      </EmptyWrapper>,
    );
    await flush();
    expect(emptyCount).toBeNumber();
    expect(emptyWaitingCalls).toBe(0);
    cleanup();

    const busyState = seedState({
      notifications: [
        notification({
          id: "n-1",
          kind: "agent_question",
          waiting: true,
          actors: [{ type: "agent", id: "a-1" }],
          latest: { text: "ok?" },
        }),
      ],
    });
    const { api: busyApi, Wrapper: BusyWrapper } = makeProviders(busyState);
    let busyWaitingCalls = 0;
    const realBusyWaiting = busyApi.notifications.waiting.bind(busyApi.notifications);
    busyApi.notifications.waiting = async (orgId) => {
      busyWaitingCalls += 1;
      return realBusyWaiting(orgId);
    };
    function ProbeBusy() {
      useDecisionsCount();
      return null;
    }
    renderDetached(
      <BusyWrapper>
        <ProbeBusy />
      </BusyWrapper>,
    );
    await flush();
    expect(busyWaitingCalls).toBe(1);
  });
});

describe("S8-06: useNearScreen pools IntersectionObserver per margin", () => {
  test("five cards with the same margin share one IntersectionObserver and disconnect on last unmount", async () => {
    const original = globalThis.IntersectionObserver;
    const instances: {
      cb: IntersectionObserverCallback;
      options: IntersectionObserverInit | undefined;
      observed: Set<Element>;
      disconnected: number;
    }[] = [];
    globalThis.IntersectionObserver = class {
      readonly rec: (typeof instances)[number];
      constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.rec = { cb, options, observed: new Set(), disconnected: 0 };
        instances.push(this.rec);
      }
      observe(el: Element) {
        this.rec.observed.add(el);
      }
      unobserve(el: Element) {
        this.rec.observed.delete(el);
      }
      disconnect() {
        this.rec.disconnected += 1;
        this.rec.observed.clear();
      }
    } as unknown as typeof IntersectionObserver;

    try {
      function Card({ id, margin = 600 }: { id: string; margin?: number }) {
        const { ref, near } = useNearScreen<HTMLDivElement>(margin);
        return <div ref={ref} data-card={id} data-near={String(near)} />;
      }
      const { container, unmount } = renderDetached(
        <div>
          <Card id="1" />
          <Card id="2" />
          <Card id="3" />
          <Card id="4" />
          <Card id="5" />
          <Card id="other" margin={200} />
        </div>,
      );
      expect(instances).toHaveLength(2);
      expect(instances[0]?.observed.size).toBe(5);
      expect(instances[1]?.observed.size).toBe(1);

      const card3 = container.querySelector('[data-card="3"]') as HTMLDivElement;
      const card1 = container.querySelector('[data-card="1"]') as HTMLDivElement;
      await act(async () => {
        instances[0]?.cb(
          [{ target: card3, isIntersecting: true } as unknown as IntersectionObserverEntry],
          {} as never,
        );
      });
      expect(card3.dataset.near).toBe("true");
      expect(card1.dataset.near).toBe("false");

      unmount();
      expect(instances[0]?.disconnected).toBe(1);
      expect(instances[1]?.disconnected).toBe(1);
    } finally {
      globalThis.IntersectionObserver = original;
    }
  });
});

describe("S8-07, S8-08, S8-14: panel query gates", () => {
  test("ImportFailureNote skips catalog query for non-hidden-repo errors", async () => {
    const state = seedState();
    const { api, Wrapper } = makeProviders(state);
    let catalogCalls = 0;
    const realCatalog = api.connectors.catalog.bind(api.connectors);
    api.connectors.catalog = async () => {
      catalogCalls += 1;
      return realCatalog();
    };
    renderDetached(
      <Wrapper>
        <ImportFailureNote failure={{ step: "read", from: "link", cause: new Error("boom") }} retry={() => {}} />
      </Wrapper>,
    );
    await flush();
    expect(catalogCalls).toBe(0);
  });

  test("WhatsAppCrmPanel skips kanban boards when unlinked and skips crm contacts when linked", async () => {
    const unlinkedState = seedState();
    const { api: api1, Wrapper: W1 } = makeProviders(unlinkedState);
    let contactsCalls1 = 0;
    let boardsCalls1 = 0;
    api1.crm.listContacts = async () => {
      contactsCalls1 += 1;
      return { contacts: [], total: 0, hasMore: false };
    };
    api1.kanban.list = async () => {
      boardsCalls1 += 1;
      return { boards: [] };
    };
    api1.crm.whatsappContext = async () => ({
      chat: { id: "chat-1", accountId: "wa-1", jid: "5511999999999@s.whatsapp.net", name: "Ana", crmContactId: null },
      contact: null,
      company: null,
      cards: [],
      suggestedContacts: [],
    });
    renderDetached(
      <W1>
        <WhatsAppCrmPanel chatId="chat-1" fallbackName="Ana" fallbackPhone="+5511999999999" onClose={() => {}} />
      </W1>,
    );
    await flush();
    expect(contactsCalls1).toBe(1);
    expect(boardsCalls1).toBe(0);
    cleanup();

    const linkedState = seedState();
    const { api: api2, Wrapper: W2 } = makeProviders(linkedState);
    let contactsCalls2 = 0;
    let boardsCalls2 = 0;
    api2.crm.listContacts = async () => {
      contactsCalls2 += 1;
      return { contacts: [], total: 0, hasMore: false };
    };
    api2.kanban.list = async () => {
      boardsCalls2 += 1;
      return { boards: [] };
    };
    api2.crm.whatsappContext = async () => ({
      chat: { id: "chat-2", accountId: "wa-1", jid: "5511888888888@s.whatsapp.net", name: "Bia", crmContactId: "ct-1" },
      contact: {
        id: "ct-1",
        orgId: ORG_ID,
        name: "Bia",
        companyId: null,
        companyName: null,
        email: null,
        phone: "+5511888888888",
        whatsappJid: "5511888888888@s.whatsapp.net",
        source: "WhatsApp",
        notes: "",
        tags: [],
        role: null,
        values: {},
        ownerUserId: null,
        archivedAt: null,
        cardCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      company: null,
      cards: [],
      suggestedContacts: [],
    });
    renderDetached(
      <W2>
        <WhatsAppCrmPanel chatId="chat-2" fallbackName="Bia" fallbackPhone="+5511888888888" onClose={() => {}} />
      </W2>,
    );
    await flush();
    expect(contactsCalls2).toBe(0);
    expect(boardsCalls2).toBe(1);
  });

  test("DatabaseRulesPanel skips serverDatabases query when wholeServer is true but all databases selected", async () => {
    const state = seedState();
    const { api, Wrapper } = makeProviders(state);
    let dbListCalls = 0;
    api.databases.serverDatabases = async () => {
      dbListCalls += 1;
      return ["analytics"];
    };
    api.databases.tables = async () => [];
    const connection = {
      id: "db-1",
      name: "Prod",
      kind: "postgres",
      database: "main",
      wholeServer: true,
    } as unknown as DatabaseConnection;
    const policy: DatabasePolicy = {
      tables: [],
      hiddenColumns: [],
      dailyQueryCap: null,
      timeoutSeconds: 15,
    };
    renderDetached(
      <Wrapper>
        <DatabaseRulesPanel connection={connection} policy={policy} onChange={() => {}} />
      </Wrapper>,
    );
    await flush();
    expect(dbListCalls).toBe(0);
  });
});

describe("S8-15: useDockPanels singleton MediaQueryList & ThemeProvider stability", () => {
  test("useDockPanels shares one MediaQueryList across multiple consumers and re-renders", async () => {
    let matchMediaCalls = 0;
    const listeners = new Set<() => void>();
    let matches = true;
    const spy = spyOn(window, "matchMedia").mockImplementation((query: string) => {
      matchMediaCalls += 1;
      return {
        get matches() {
          return matches;
        },
        media: query,
        addEventListener: (_ev: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_ev: string, fn: () => void) => listeners.delete(fn),
      } as unknown as MediaQueryList;
    });

    try {
      function Consumer({ label }: { label: string }) {
        const docked = useDockPanels();
        return <span data-consumer={label}>{String(docked)}</span>;
      }
      const { container, rerender, unmount } = renderDetached(
        <div>
          <Consumer label="a" />
          <Consumer label="b" />
          <Consumer label="c" />
        </div>,
      );
      expect(matchMediaCalls).toBe(1);
      expect(listeners.size).toBe(1);
      expect(container.querySelector('[data-consumer="a"]')?.textContent).toBe("true");

      rerender(
        <div>
          <Consumer label="a" />
          <Consumer label="b" />
          <Consumer label="c" />
        </div>,
      );
      expect(matchMediaCalls).toBe(1);

      matches = false;
      await act(async () => {
        for (const fn of listeners) fn();
      });
      expect(container.querySelector('[data-consumer="a"]')?.textContent).toBe("false");
      expect(container.querySelector('[data-consumer="c"]')?.textContent).toBe("false");
      expect(matchMediaCalls).toBe(1);

      unmount();
      expect(listeners.size).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(DOCK_PANELS_QUERY).toBe("(min-width: 1280px)");
  });

  test("ThemeProvider only listens to prefers-color-scheme when preference is system and keeps setPreference stable", async () => {
    const listeners = new Set<() => void>();
    let systemDark = false;
    const spy = spyOn(window, "matchMedia").mockImplementation((query: string) => {
      return {
        get matches() {
          return query === "(prefers-color-scheme: dark)" ? systemDark : false;
        },
        media: query,
        addEventListener: (_ev: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_ev: string, fn: () => void) => listeners.delete(fn),
      } as unknown as MediaQueryList;
    });

    try {
      const seenSetters: unknown[] = [];
      let renders = 0;
      const apiBox: { current: ReturnType<typeof useTheme> | null } = { current: null };
      function Probe() {
        renders += 1;
        const theme = useTheme();
        seenSetters.push(theme.setPreference);
        apiBox.current = theme;
        return <span data-theme-probe={theme.resolved} />;
      }
      renderDetached(
        <ThemeProvider>
          <Probe />
        </ThemeProvider>,
      );
      // Default preference is pinned "dark" -> no prefers-color-scheme listener attached.
      expect(listeners.size).toBe(0);
      const beforeRenders = renders;

      await act(async () => {
        apiBox.current?.setPreference("system");
      });
      expect(listeners.size).toBe(1);
      expect(apiBox.current?.resolved).toBe("light");

      systemDark = true;
      await act(async () => {
        for (const fn of listeners) fn();
      });
      expect(apiBox.current?.resolved).toBe("dark");

      await act(async () => {
        apiBox.current?.setPreference("light");
      });
      expect(listeners.size).toBe(0);
      expect(apiBox.current?.resolved).toBe("light");
      expect(renders).toBeGreaterThan(beforeRenders);
      // setPreference reference stayed identical across every single render.
      expect(new Set(seenSetters).size).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("S8-16: CSS desktop backdrop parity and compositor-only keyframes", () => {
  test("opening-studio.css disables backdrop-filter under html[data-desktop]", () => {
    const css = read("apps/web/src/components/blocks/opening-studio.css");
    expect(css).toMatch(/html\[data-desktop\]\s+\.sb-opening__play\s+\.ac-icon\s*\{[^}]*backdrop-filter:\s*none/s);
  });

  test("agent-setup.css animates setup-row-pop and setup-row-flash on compositor properties only", () => {
    const css = read("apps/web/src/components/agent-setup.css");
    const popMatch = css.match(/@keyframes\s+setup-row-pop\s*\{[\s\S]*?\n\}/);
    const flashMatch = css.match(/@keyframes\s+setup-row-flash\s*\{[\s\S]*?\n\}/);
    expect(popMatch?.[0]).toBeTruthy();
    expect(flashMatch?.[0]).toBeTruthy();
    expect(popMatch?.[0]).not.toContain("background");
    expect(flashMatch?.[0]).not.toContain("background");
    expect(flashMatch?.[0]).toContain("opacity");
  });
});

describe("S8-17 & S8-18: closed dialog mount guards and hot-path invariants", () => {
  test("closed guarded dialogs mount nothing before first open", () => {
    const { Wrapper } = makeProviders();
    const board = { id: "b-1", name: "Board", labels: [], lists: [] } as unknown as KanbanBoard;
    const { container } = renderDetached(
      <Wrapper>
        <AgentPictureStudio agent={{ id: "a-1", name: "Ada" }} open={false} onClose={() => {}} />
        <KanbanLabelsDialog open={false} board={board} onClose={() => {}} />
        <DeleteAgentDialog agent={null} onClose={() => {}} />
        <DeleteAgentsDialog names={null} pending={false} onConfirm={() => {}} onClose={() => {}} />
        <PauseDialog open={false} title="t" description="d" saving={false} onClose={() => {}} onConfirm={() => {}} />
        <SaveVersionDialog open={false} busy={false} onSave={() => {}} onClose={() => {}} />
        <NewBoardDialog open={false} onClose={() => {}} />
        <HostingSheet open={false} onOpenChange={() => {}} here="https://dougbot.app" cloud />
        <GetServerDialog open={false} onOpenChange={() => {}} locale="pt-BR" />
        <SeriesPrompt open={false} action="edit" onPick={() => {}} onCancel={() => {}} />
      </Wrapper>,
    );
    expect(container.innerHTML).toBe("");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  test("hot-path O(N^2), Intl, multi-pass, and context allocations stay eliminated", () => {
    expect(read("apps/web/src/components/live/canvas/overlay.tsx")).toContain("new Set(selected)");
    expect(read("apps/web/src/components/dashboards/ShareDialog.tsx")).toContain("new Intl.Collator");
    expect(read("apps/web/src/components/calendar/Owners.tsx")).toContain("new Intl.Collator");
    expect(read("apps/web/src/components/CompanyRequests.tsx")).toContain("LOCAL_TIMEZONE");
    expect(read("apps/web/src/components/missions/MissionSessions.tsx")).not.toContain('count("done")');
    expect(read("apps/web/src/components/ChatLookSettings.tsx")).toContain("useMemo(");
    expect(read("apps/web/src/components/AgentSwitches.tsx")).toContain("new Set(value)");
    expect(read("apps/web/src/components/MailRules.tsx")).toContain("new Set(policy.folders)");
  });
});
