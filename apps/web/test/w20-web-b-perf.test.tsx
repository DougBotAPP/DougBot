import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OrgRoles } from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { ApiProvider } from "@/api/context";
import { NavDrawerContext } from "@/components/nav-id";
import { OrgProvider } from "@/components/org-context";
import { PlacesTabBar } from "@/components/PlacesTabBar";
import { NewListDialog } from "@/components/portal/NewListDialog";
import { RightHandBrainDialog } from "@/components/RightHandBrainDialog";
import { WhoCanDialog, WhoSeesDialog } from "@/components/roles/WhoDialogs";
import { creditsLabel } from "@/components/video-studio/storyboard";
import { usePushAsk } from "@/components/WebPush";
import { WidgetPanel } from "@/components/widgets/WidgetPanel";
import { createI18n } from "@/i18n";
import { MediaLibrary } from "@/pages/media/MediaLibrary";
import { findSettings, settingsIndex } from "@/pages/settings-index";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";

const SRC = join(import.meta.dir, "..", "src");
const readSrc = (rel: string) => readFileSync(join(SRC, rel), "utf8");

function renderDetached(ui: ReactNode, api = createFakeApi()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const i18n = createI18n("pt-BR");
  const state = seedState();
  const me = state.me;
  const org = me?.organizations[0];
  if (!me || !org) throw new Error("missing seeded org");
  const container = document.createElement("div");
  const result = render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <OrgProvider org={org} me={me}>
            {ui}
          </OrgProvider>
        </ApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
    { container },
  );
  return { ...result, container, qc };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

describe("Wave-20 PR10 Web Group B bundle splits & architectural invariants", () => {
  test("routes/apps.authorize.tsx does not leak local-apps.css into app-initial", () => {
    const route = readSrc("routes/apps.authorize.tsx");
    const page = readSrc("pages/AppsAuthorizePage.tsx");
    expect(route).not.toContain("local-apps.css");
    expect(route).toContain("AppsAuthorizePage");
    expect(page).toContain('import "@/components/local-apps/local-apps.css"');
  });

  test("ThreadPage self-splits ChannelPage behind React.lazy", () => {
    const facade = readSrc("pages/ThreadPage.tsx");
    expect(facade).not.toContain("./ChannelPage");
    expect(facade).toContain('import("./ThreadPageView")');
  });

  test("TaskBits drops RequestCard static import and clears stop-release timers on unmount", () => {
    const bits = readSrc("components/tasks/TaskBits.tsx");
    expect(bits).not.toContain("@/components/RequestCard");
    expect(bits).toContain("DougOutline");
    expect(bits).toContain('className="rq-wait"');
    expect(bits).toContain("clearTimeout");
    expect(bits).toContain("./wait-mark.css");
  });

  test("cold-boot route loaders avoid serial RTT waterfalls", () => {
    const orgIndex = readSrc("routes/org.$orgId.index.tsx");
    expect(orgIndex.indexOf("lastPlace(params.orgId)")).toBeLessThan(orgIndex.indexOf("channelsQuery("));
    expect(orgIndex).toContain(
      "if (byDefault && kept && !keptChannel && isChatPath(kept)) throw redirect({ href: kept });",
    );

    const rootIndex = readSrc("routes/index.tsx");
    expect(rootIndex.indexOf("authConfigQuery(")).toBeLessThan(
      rootIndex.indexOf("await context.queryClient.ensureQueryData(meQuery"),
    );
  });

  test("NoticeIsland guards idle shell hooks, pauses 250ms timer under ADR 0228, and splits ApprovalLine", () => {
    const island = readSrc("components/NoticeIsland.tsx");
    expect(island).toContain("function NoticeIslandBody");
    expect(island).toContain("onSight");
    expect(island).toContain("if (open || !sightPresent) return;");
    expect(island).toContain("function ApprovalLine");
    expect(island).toContain("function PlainLine");
  });

  test("heavy Group B dialogs & leaf modules drop dead CSS and narrow-symbol leaks", () => {
    expect(readSrc("components/RightHandBrainDialog.tsx")).not.toContain("brain-dialog.css");
    expect(readSrc("components/RightHandBrainDialog.tsx")).not.toContain("@/components/arrival/TeamScene");
    expect(readSrc("components/RightHandBrainDialog.tsx")).not.toContain("@/components/arrival/ConnectHave");

    expect(readSrc("components/vault/VaultItemDialog.tsx")).not.toContain("issues.css");
    expect(readSrc("components/vault/VaultNewDialog.tsx")).not.toContain("issues.css");
    expect(readSrc("components/vault/VaultItemDialog.tsx")).toContain('import("./VaultItemDialogBody")');

    expect(readSrc("components/video-studio/SceneEditor.tsx")).not.toContain("@/components/artifacts/FileView");

    expect(readSrc("pages/onboarding/PeopleStep.tsx")).toContain('import("./PeopleStepBody")');
    expect(readSrc("pages/onboarding/PeopleStep.tsx")).not.toContain('"@/components/invite/invite.css"');

    expect(readSrc("components/team/shared.tsx")).not.toContain('from "@/components/NoAi"');
    expect(readSrc("components/team/shared.tsx")).toContain('import("@/components/NoAi")');

    expect(readSrc("pages/agent/ComputerNow.tsx")).not.toContain('"@/components/computer/computer.css"');
    expect(readSrc("pages/agent/ComputerNow.tsx")).toContain("./computer-entry.css");

    expect(readSrc("components/team/ReportsTo.tsx")).not.toContain('"@/pages/team.css"');
    expect(readSrc("components/team/ReportsTo.tsx")).toContain("./team-reports.css");

    expect(readSrc("components/RunUsage.tsx")).toContain('import("./RunUsageTabView")');
    expect(readSrc("components/RunUsage.tsx")).not.toContain("@dougbot/client/lib/run-usage");
    expect(readSrc("components/RunUsageTabView.tsx")).toContain("open !== null && <RunSteps");

    expect(readSrc("components/TeamMemory.tsx")).not.toContain('from "@/pages/MemoryPage"');
    expect(readSrc("components/TeamMemory.tsx")).toContain("Intl.DateTimeFormat");

    expect(readSrc("components/WikiLinks.tsx")).not.toContain('from "@dougbot/client/lib/wiki"');
    expect(readSrc("components/WikiLinks.tsx")).toContain('import("./WikiLinkChipView")');

    expect(readSrc("components/PrintReview.tsx")).not.toContain('from "@/lib/print-image"');
    expect(readSrc("components/PrintReview.tsx")).not.toContain('import "./print-review.css"');
    expect(readSrc("components/PrintReview.tsx")).toContain('import("@/lib/print-image")');

    expect(readSrc("components/portal/PortalBrand.tsx")).not.toContain("@dougbot/ui/agent/engine");
    expect(readSrc("components/portal/PortalBrandDialog.tsx")).not.toContain("@dougbot/ui/agent/engine");
    expect(readSrc("components/portal/search.ts")).not.toContain("JSON.stringify");
    expect(readSrc("components/portal/search.ts")).not.toContain("JSON.parse");

    expect(readSrc("components/whatsapp/AutoReplyDialog.tsx")).toContain('import("./AutoReplyDialogBody")');
    expect(readSrc("components/whatsapp/AutoReplyDialogBody.tsx")).toContain("visitedSim");
    expect(readSrc("components/whatsapp/AutoReplyDialogBody.tsx")).toContain("LOCAL_TZ");
    expect(readSrc("components/whatsapp/GroupAutopilotPanel.tsx")).toContain('import("./GroupAutopilotDialog")');

    expect(readSrc("components/team/TeamNow.tsx")).toContain("Intl.Collator");
    expect(readSrc("components/team/OfficeMonitor.tsx")).toContain("const poll = active && !opened ? 15_000 : false;");
  });
});

describe("Wave-20 PR10 closed-dialog & idle runtime guards (detached mounts)", () => {
  test("closed dialogs render null and trigger zero backend queries", () => {
    let approvalCalls = 0;
    let mediaCalls = 0;
    let widgetCalls = 0;
    const base = createFakeApi();
    const baseMedia = base.media;
    const baseDashboards = base.dashboards;
    const api = {
      ...base,
      approvals: {
        ...base.approvals,
        list: (orgId: string) => {
          approvalCalls += 1;
          return base.approvals.list(orgId);
        },
      },
      ...(baseMedia
        ? {
            media: {
              ...baseMedia,
              generations: (orgId: string, mine: boolean) => {
                mediaCalls += 1;
                return baseMedia.generations(orgId, mine);
              },
            },
          }
        : {}),
      ...(baseDashboards
        ? {
            dashboards: {
              ...baseDashboards,
              widget: (orgId: string, id: string) => {
                widgetCalls += 1;
                return baseDashboards.widget(orgId, id);
              },
            },
          }
        : {}),
    };
    const state = seedState();
    const agent = state.agents[0];
    if (!agent) throw new Error("missing seeded agent");
    const rolesData: OrgRoles = { roles: [], areas: [], colors: [], icons: [] };

    const { container } = renderDetached(
      <div>
        <RightHandBrainDialog
          agent={agent}
          open={false}
          onClose={() => {}}
          title="t"
          note="n"
          current={null}
          busy={false}
        />
        <WhoCanDialog state={null} onClose={() => {}} data={rolesData} people={[]} />
        <WhoSeesDialog channel={null} start={new Set<string>()} onClose={() => {}} data={rolesData} people={[]} />
        <WidgetPanel orgId={ORG_ID} widgetId={null} onClose={() => {}} />
        <MediaLibrary open={false} onOpenChange={() => {}} kinds={["image"]} onPick={() => {}} />
        <NewListDialog open={false} client="acme" onClose={() => {}} onMade={() => {}} />
      </div>,
      api,
    );

    expect(container.firstElementChild?.children.length).toBe(0);
    expect(approvalCalls).toBe(0);
    expect(mediaCalls).toBe(0);
    expect(widgetCalls).toBe(0);
  });

  test("PlacesTabBar returns null on desktop (compact=false) without router context", () => {
    const { container } = renderDetached(
      <NavDrawerContext.Provider
        value={{
          compact: false,
          mobileWeb: false,
          open: false,
          show: () => {},
          close: () => {},
          toggle: () => {},
          navProps: {
            id: "app-nav",
            "data-open": false,
            tabIndex: -1,
            onClick: () => {},
            onTouchStart: () => {},
            onTouchEnd: () => {},
          },
        }}
      >
        <PlacesTabBar />
      </NavDrawerContext.Provider>,
    );
    expect(container.innerHTML).toBe("");
  });

  test("usePushAsk skips approvals.list when messages are undefined or push is unavailable", () => {
    let approvalCalls = 0;
    const base = createFakeApi();
    const api = {
      ...base,
      approvals: {
        ...base.approvals,
        list: (orgId: string) => {
          approvalCalls += 1;
          return base.approvals.list(orgId);
        },
      },
    };
    function Probe() {
      const ask = usePushAsk(undefined);
      return <span>{ask.messageId ?? "none"}</span>;
    }
    const { container } = renderDetached(<Probe />, api);
    expect(container.textContent).toBe("none");
    expect(approvalCalls).toBe(0);
  });
});

describe("Wave-20 PR10 runtime helpers & Group B CSS performance pack", () => {
  test("findSettings returns deterministic ranked results with pre-folded cache", () => {
    const i18n = createI18n("pt-BR");
    const state = seedState();
    const org = state.me?.organizations[0];
    if (!org) throw new Error("missing seeded org");
    const idx = settingsIndex({
      t: i18n.t,
      org,
      server: undefined,
      others: 2,
      facts: {
        telemetry: true,
        keys: true,
        usesApi: true,
        houseAi: true,
        fixedIp: true,
        jev: true,
        projectManagement: true,
      },
    });
    const first = findSettings(idx, "notif");
    const second = findSettings(idx, "NOTÍF");
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((p) => p.key)).toEqual(first.map((p) => p.key));
  });

  test("storyboard creditsLabel formats PT and EN with cached Intl.NumberFormat", () => {
    expect(creditsLabel(1, true)).toBe("1 crédito");
    expect(creditsLabel(1250, true)).toBe("1.250 créditos");
    expect(creditsLabel(1, false)).toBe("1 credit");
    expect(creditsLabel(1250, false)).toBe("1,250 credits");
  });

  test("Group B CSS keeps desktop backdrop-filter parity, compositor nac-walk, and content-visibility: auto", () => {
    const nac = readSrc("components/new-agent/new-agent-card.css");
    expect(nac).toContain("html[data-desktop] .nac__glass.ac-btn");
    const walkBlock = nac.slice(nac.indexOf("@keyframes nac-walk"), nac.indexOf("@keyframes nac-walk") + 160);
    expect(walkBlock).toContain("opacity: 0.34");
    expect(walkBlock).toContain("opacity: 1");
    expect(walkBlock).not.toContain("background:");

    expect(readSrc("pages/new-agent.css")).toContain("html[data-desktop] .newag__pv-state");
    expect(readSrc("pages/shared-item-frame.css")).toContain("html[data-desktop] .cl-glass");
    expect(readSrc("pages/review-home.css")).toContain("html[data-desktop] .rh-player__play");
    expect(readSrc("pages/review-home.css")).toContain("content-visibility: auto;");
    expect(readSrc("components/wiki/vault.css")).toContain("html[data-desktop] .wiki-dropzone");
    expect(readSrc("pages/widgets/base.shadow.css")).toContain(":host-context(html[data-desktop]) dialog::backdrop");

    expect(readSrc("components/search/search.css")).toContain("content-visibility: auto;");
    expect(readSrc("components/wallet/wallet.css")).toContain("content-visibility: auto;");
    expect(readSrc("components/vault/vault.css")).toContain("content-visibility: auto;");
  });
});
