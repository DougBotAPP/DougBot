import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";
import reactCompiler from "babel-plugin-react-compiler";

const require = createRequire(import.meta.url);
const { transformSync } = require("@babel/core") as {
  transformSync: (code: string, options: Record<string, unknown>) => unknown;
};

setupDom();

import { type AppNotification, type KanbanBoard, type Mission, reviewWords, type VideoReview } from "@dougbot/client";
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { AppProviders } from "@/app/providers";
import type { RouterContext } from "@/app/router-context";
import { ChannelPinsButton } from "@/components/ChannelPins";
import { DeviceFace } from "@/components/devices/device-face";
import { AUDIENCE_ICON, osMark, ownerOf } from "@/components/devices/device-meta";
import { JoinRequestDialog, RemoveDeviceDialog, RenameDeviceDialog } from "@/components/devices/dialogs";
import { KanbanCardDialog } from "@/components/kanban/KanbanCardDialog";
import { CanvasMini } from "@/components/live/canvas/CanvasMini";
import { tagsOf } from "@/components/marketplace/PublishMarketplaceDialog";
import { MissionSettingsDialog } from "@/components/missions/MissionSettings";
import { OrgProvider } from "@/components/org-context";
import { ReviewComparison } from "@/components/video-review/ReviewComparison";
import { TemplateGalleryDialog } from "@/components/video-review/TemplateGalleryDialog";
import { InviteModeQuestion, WorkspaceModeDialog } from "@/components/WorkspaceModeDialog";
import { RealtimeProvider } from "@/realtime/context";
import { createFakeApi, ENG_ID, seedState } from "./fake-api";
import { fakeSockets } from "./fake-socket";
import { makeServices, settle } from "./render";

const SRC = join(import.meta.dir, "../src");
const readSrc = (rel: string) => readFileSync(join(SRC, rel), "utf8");

/** Static runtime imports (`import ... from "..."`, ignoring `import type` and dynamic `import()`). */
function staticRuntimeImports(rel: string): string[] {
  const src = readSrc(rel);
  const out: string[] = [];
  for (const m of src.matchAll(/^import\s+(?!type\b)(?:[^;]*?\sfrom\s+)?["']([^"']+)["'];/gms)) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

/**
 * Renders into a detached container (never attached to `document.body`) so isolated component tests stay off the
 * Geometry capture surface while still exercising React hooks, queries and rendering.
 */
async function renderDetached(node: ReactNode, api = createFakeApi(seedState())) {
  const container = document.createElement("div");
  const sockets = fakeSockets();
  const services = makeServices(api, undefined, sockets.factory);
  const me = await api.account.me();
  const org = me?.organizations[0];
  const content =
    org && me ? (
      <OrgProvider org={org} me={me}>
        <RealtimeProvider orgId={org.id} createSocket={sockets.factory}>
          {node}
        </RealtimeProvider>
      </OrgProvider>
    ) : (
      node
    );
  const root = createRootRouteWithContext<RouterContext>()({ component: Outlet });
  const page = createRoute({ getParentRoute: () => root, path: "$", component: () => content });
  const router = createRouter({
    routeTree: root.addChildren([page]),
    history: createMemoryHistory({ initialEntries: ["/page"] }),
    context: { queryClient: services.queryClient, api },
  });
  const result = render(
    <AppProviders services={services}>
      <RouterProvider router={router} />
    </AppProviders>,
    { container },
  );
  await settle();
  return { ...result, container, api, services };
}

afterEach(() => {
  cleanup();
});

describe("first-screen and route bundle splits", () => {
  test("first-screen and narrow-symbol barrel leaks stay removed", () => {
    // Item 1: NotificationParts uses CSS-free device-face leaf instead of DeviceNotice.
    expect(staticRuntimeImports("components/NotificationParts.tsx")).toContain("@/components/devices/device-face");
    expect(staticRuntimeImports("components/NotificationParts.tsx")).not.toContain("@/components/devices/DeviceNotice");
    expect(staticRuntimeImports("components/devices/device-face.tsx")).not.toContain("./devices.css");
    expect(staticRuntimeImports("components/devices/device-face.tsx")).not.toContain("./parts");

    // Item 4: devices/dialogs lazy-loads JoinRequestForm instead of statically pulling WhoCanUse.
    expect(staticRuntimeImports("components/devices/dialogs.tsx")).not.toContain("./WhoCanUse");

    // Item 5: PrefRow and device metadata stay off NoticePrefs and ProfilePhoto.
    expect(staticRuntimeImports("pages/ConnectPage.tsx")).toContain("@/components/devices/PrefRow");
    expect(staticRuntimeImports("pages/ConnectPage.tsx")).not.toContain("@/components/NoticePrefs");
    expect(staticRuntimeImports("components/devices/WhoCanUse.tsx")).toContain("./PrefRow");
    expect(staticRuntimeImports("components/devices/WhoCanUse.tsx")).not.toContain("@/components/NoticePrefs");
    expect(staticRuntimeImports("components/devices/WhoCanUse.tsx")).not.toContain("./parts");
    expect(staticRuntimeImports("components/devices/parts.tsx")).toContain("@/components/ProfilePhotoView");
    expect(staticRuntimeImports("components/devices/parts.tsx")).not.toContain("@/components/ProfilePhoto");

    // Item 6: NavDrawer lazy-loads WorkspaceSwitcher for compact viewports.
    expect(staticRuntimeImports("components/NavDrawer.tsx")).not.toContain("./WorkspaceSwitcher");

    // Item 7 & 17: Video Studio & SendWork split heavy panels and share delivery-parts leaf.
    expect(staticRuntimeImports("components/video-studio/VideoStudio.tsx")).not.toContain("./Production");
    expect(staticRuntimeImports("components/video-studio/VideoStudio.tsx")).not.toContain("./StudioBrief");
    expect(staticRuntimeImports("components/video-studio/Production.tsx")).not.toContain("./BoardEditor");
    expect(staticRuntimeImports("components/video-studio/StudioBrief.tsx")).toContain(
      "@/components/video-review/delivery-parts",
    );
    expect(staticRuntimeImports("components/video-studio/StudioBrief.tsx")).not.toContain(
      "@/components/video-review/TaskVideoDelivery",
    );
    expect(staticRuntimeImports("components/video-review/SendWork.tsx")).toContain("./delivery-parts");
    expect(staticRuntimeImports("components/video-review/SendWork.tsx")).not.toContain("./TaskVideoDelivery");

    // Item 8: PublishMarketplaceDialog facade keeps markdown & marketplace.css off callers.
    expect(staticRuntimeImports("components/marketplace/PublishMarketplaceDialog.tsx")).not.toContain("@/lib/markdown");
    expect(staticRuntimeImports("components/marketplace/PublishMarketplaceDialog.tsx")).not.toContain(
      "@/pages/marketplace.css",
    );

    // Item 9: Slides Toolbar lazy-loads pickers.
    expect(staticRuntimeImports("components/live/slides/Toolbar.tsx")).not.toContain("./pickers");

    // Item 10: MissionSettings lazy-loads MissionAiPicker.
    expect(staticRuntimeImports("components/missions/MissionSettings.tsx")).not.toContain("./MissionAiPicker");

    // Item 11: Canvas shapes & CanvasMini split heavy embeds and canvas.css.
    expect(staticRuntimeImports("components/live/canvas/shapes.tsx")).not.toContain(
      "@/components/artifacts/ArtifactCard",
    );
    expect(staticRuntimeImports("components/live/canvas/shapes.tsx")).not.toContain("@/components/artifacts/HtmlFrame");
    expect(staticRuntimeImports("components/live/canvas/CanvasMini.tsx")).not.toContain("./canvas.css");
    expect(staticRuntimeImports("components/live/canvas/CanvasMini.tsx")).not.toContain("@dougbot/live/canvas");

    // Item 12: Team OfficePanel & AgentGroups drop threads.css and DesktopMenus.
    expect(staticRuntimeImports("components/team/OfficePanel.tsx")).not.toContain("@/components/threads/threads.css");
    expect(staticRuntimeImports("components/team/OfficePanel.tsx")).not.toContain("./OfficePanelBody");
    expect(staticRuntimeImports("components/AgentGroups.tsx")).toContain("./menu-entries");
    expect(staticRuntimeImports("components/AgentGroups.tsx")).not.toContain("./DesktopMenus");

    // Item 13: DougChat facade keeps Markdown off /central initial load.
    expect(staticRuntimeImports("components/doug-central/DougChat.tsx")).not.toContain("@/lib/markdown");

    // Item 14: AppsPicker uses standalone connector-icon leaf instead of ConnectorCatalog.
    expect(staticRuntimeImports("components/new-agent/AppsPicker.tsx")).toContain("@/components/connector-icon");
    expect(staticRuntimeImports("components/new-agent/AppsPicker.tsx")).not.toContain("@/components/ConnectorCatalog");

    // Item 15: UsageTab & StretchCard drop PlanUsage and AgentFields.
    expect(staticRuntimeImports("pages/agent/UsageTab.tsx")).not.toContain("@/components/PlanUsage");
    expect(staticRuntimeImports("components/StretchCard.tsx")).not.toContain("@/components/AgentFields");

    // Item 16: WorkspaceModeDialog facade drops PurposeScene & onboarding.css.
    expect(staticRuntimeImports("components/WorkspaceModeDialog.tsx")).not.toContain("@/pages/onboarding.css");
    expect(staticRuntimeImports("components/WorkspaceModeDialog.tsx")).not.toContain("@/components/PurposeScene");

    // Item 17: KanbanCardDialog, TeachSkillDialog, ReviewComparison, TemplateGalleryDialog facades.
    expect(staticRuntimeImports("components/kanban/KanbanCardDialog.tsx")).not.toContain("./KanbanCardDialogBody");
    expect(staticRuntimeImports("components/teach/TeachSkillDialog.tsx")).not.toContain("./teach-skill.css");
    expect(staticRuntimeImports("components/video-review/ReviewComparison.tsx")).not.toContain(
      "./review-comparison.css",
    );
    expect(staticRuntimeImports("components/video-review/TemplateGalleryDialog.tsx")).not.toContain(
      "./timeline-studio.css",
    );
  });

  test("ChannelPinsButton skips eager /pins fetch and popover body while closed", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    let pinFetches = 0;
    const origList = api.pins?.list.bind(api.pins);
    if (api.pins && origList) {
      api.pins.list = async (...args) => {
        pinFetches += 1;
        return origList(...args);
      };
    }

    const { container } = await renderDetached(
      <ChannelPinsButton channelId={ENG_ID} channelName="eng" control={{ open: false, onOpenChange: () => {} }} />,
      api,
    );

    expect(pinFetches).toBe(0);
    expect(container.querySelector(".thread-pop__head")).toBeNull();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.innerHTML.length).toBeLessThan(200);
  });

  test("closed dialog shells render empty and skip hooks/body work", async () => {
    const emptyBoard = { id: "b1", name: "Board", lists: [], labels: [], fields: [] } as unknown as KanbanBoard;
    const dummyMission = {
      id: "m1",
      agentId: "a1",
      title: "Mission",
      status: "active",
      commandApproval: "low_risk_auto",
      executor: "agent",
      ai: null,
      machine: null,
      role: "owner",
      canAct: true,
      resumeTasks: false,
    } as unknown as Mission;

    const { container } = await renderDetached(
      <>
        <RenameDeviceDialog name="Mac" open={false} onClose={() => {}} onSave={async () => {}} saving={false} />
        <RemoveDeviceDialog
          name="Mac"
          phone={false}
          open={false}
          onClose={() => {}}
          onRemove={() => {}}
          removing={false}
        />
        <JoinRequestDialog request={null} onClose={() => {}} />
        <MissionSettingsDialog mission={dummyMission} open={false} onOpenChange={() => {}} />
        <WorkspaceModeDialog open={false} to="team" onClose={() => {}} />
        <InviteModeQuestion open={false} onClose={() => {}} onGo={() => {}} />
        <KanbanCardDialog board={emptyBoard} cardId={null} onClose={() => {}} />
        <TemplateGalleryDialog open={false} onClose={() => {}} />
      </>,
    );

    expect(container.innerHTML).toBe("");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.innerHTML.length).toBeLessThan(200);
  });

  test("CanvasMini empty preview and ReviewComparison button render synchronously without lazy bodies", async () => {
    const oneVersion = { id: "r1", version: 1, versions: [{ version: 1 }] } as unknown as VideoReview;
    const twoVersions = { id: "r2", version: 2, versions: [{ version: 1 }, { version: 2 }] } as unknown as VideoReview;
    const w = reviewWords("en");

    const { container } = await renderDetached(
      <>
        <CanvasMini preview={{ bg: "dots", bounds: null, shapes: [], count: 0 }} />
        <ReviewComparison review={oneVersion} w={w} />
        <ReviewComparison review={twoVersions} w={w} />
      </>,
    );

    expect(container.querySelector(".cnv-mini.cnv-mini--empty")?.getAttribute("data-bg")).toBe("dots");
    const buttons = container.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.textContent).toContain(w.compare.title);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.innerHTML.length).toBeLessThan(200);
  });

  test("DeviceFace, device-meta helpers and tagsOf preserve exact behavior", async () => {
    expect(osMark("darwin")).toBe("apple");
    expect(osMark("macOS")).toBe("apple");
    expect(osMark("win32")).toBe("windows");
    expect(osMark("Ubuntu 24.04")).toBe("ubuntu");
    expect(osMark("debian")).toBe("linux");
    expect(AUDIENCE_ICON).toEqual({
      everyone: "audienceEveryone",
      people: "audiencePeople",
      owner: "audienceOwner",
    });
    expect(ownerOf({ belongsToWorkspace: true, machineKind: "personal", ownerUserId: "u1" } as never)).toBeNull();
    expect(ownerOf({ belongsToWorkspace: false, machineKind: "personal", ownerUserId: "u1" } as never)).toBe("u1");
    expect(tagsOf(" sales, email,, sales ")).toEqual(["sales", "email"]);

    const joinNotice = {
      id: "n1",
      kind: "device.join_request",
      actors: [],
      count: 1,
      source: { label: "MacBook Pro" },
      latest: { os: "darwin", title: "MacBook Pro" },
      createdAt: new Date().toISOString(),
    } as unknown as AppNotification;

    const { container } = await renderDetached(<DeviceFace n={joinNotice} className="nt-av24" />);
    const sys = container.querySelector(".nt-sys.nt-av24");
    expect(sys).toBeTruthy();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.innerHTML.length).toBeLessThan(200);
  });

  test("RailUsage gates boot queries behind useAfterBoot and avoids idle 30s intervals", () => {
    const src = readSrc("components/lab/RailUsage.tsx");
    expect(src).toContain("useAfterBoot");
    expect(src).toContain("useNow(active ? CLOCK_MS : false)");
  });

  test("fixed files and split bodies compile with React Compiler with 0 CompileErrors", async () => {
    const targets = [
      "components/video-studio/StudioBrief.tsx",
      "components/video-studio/Production.tsx",
      "components/teach/TeachSkillDialogBody.tsx",
      "components/StretchCard.tsx",
      "components/video-review/SendWork.tsx",
      "components/devices/device-face.tsx",
      "components/devices/PrefRow.tsx",
      "components/devices/JoinRequestForm.tsx",
      "components/video-review/delivery-parts.tsx",
      "components/marketplace/PublishMarketplaceDialogBody.tsx",
      "components/live/canvas/CanvasMiniBody.tsx",
      "components/team/OfficePanelBody.tsx",
      "components/doug-central/DougChatBody.tsx",
      "pages/agent/UsageTabBody.tsx",
      "components/WorkspaceModeDialogBody.tsx",
      "components/kanban/KanbanCardDialogBody.tsx",
      "components/video-review/ReviewComparisonBody.tsx",
      "components/video-review/TemplateGalleryDialogBody.tsx",
    ];
    const failures: string[] = [];
    for (const rel of targets) {
      const code = readSrc(rel);
      transformSync(code, {
        filename: rel,
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins: [
          [
            reactCompiler,
            {
              logger: {
                logEvent(
                  _filename: string,
                  event: { kind: string; detail?: { reason?: string; loc?: { start?: { line?: number } } } },
                ) {
                  if (event.kind === "CompileError") {
                    const line = event.detail?.loc?.start?.line ?? "?";
                    failures.push(`${rel}:L${line} ${event.detail?.reason ?? "unknown"}`);
                  }
                },
              },
            },
          ],
        ],
      });
    }
    expect(failures).toEqual([]);
  });
});

// Keep act imported for any future async detached assertions.
void act;
