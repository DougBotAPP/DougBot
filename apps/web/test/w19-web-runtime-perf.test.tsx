import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
// @ts-expect-error: @babel/core ships no types in this workspace
import * as babel from "@babel/core";
import {
  keys,
  type OrgRole,
  type OrgRoles,
  type S3Input,
  type ServerUpdateNotice,
  type WorkspaceGuardrailsConfig,
} from "@dougbot/client";
import { COMPOSE_HOW_TO } from "@dougbot/client/lib/server-outdated";
import { emptyStorageForm, type StorageForm } from "@dougbot/client/lib/storage";
import { sheetLocale } from "@dougbot/live/spreadsheet";
import { domWindow, setupDom } from "@dougbot/ui/testing/dom";
import reactCompiler from "babel-plugin-react-compiler";

setupDom();

import { sight, watchSight } from "@dougbot/ui";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { type ReactNode, useRef } from "react";
import { AppProviders } from "@/app/providers";
import { EventWebhookSetup } from "@/components/EventWebhookSetup";
import { draftOf, isPoliciesDraftDirty, patchOf } from "@/components/governance/PoliciesTab";
import { useRoving as useSlidesRoving } from "@/components/live/slides/roving";
import { SheetToolbar, useRoving as useSheetRoving } from "@/components/live/spreadsheet/Toolbar";
import { OrgProvider } from "@/components/org-context";
import { ChannelIconDialog, ImageCropDialog, OrgLogoDialog, ProfilePhotoDialog } from "@/components/ProfilePhoto";
import { type PurposeLife, usePurposeLife } from "@/components/purpose-life";
import { DeleteRoleDialog, LookDialog, NewRoleDialog } from "@/components/roles/RoleDialogs";
import { Outdated, resetOutdatedHidden, ServerOutdatedBanner } from "@/components/ServerOutdated";
import { resetServerUpdateFlow } from "@/components/ServerUpdate";
import { sameS3Input, sameStorageForm } from "@/components/StorageSettings";
import { RealtimeProvider } from "@/realtime/context";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { fakeSockets } from "./fake-socket";
import { makeServices, settle } from "./render";

// Restore runtime stack hooks after Babel loads so later test files keep Bun's native Error.prepareStackTrace.
const runtimeStack = { prepare: Error.prepareStackTrace, limit: Error.stackTraceLimit };
afterAll(() => {
  Error.prepareStackTrace = runtimeStack.prepare;
  Error.stackTraceLimit = runtimeStack.limit;
});

const WEB_ROOT = resolve(import.meta.dir, "..");

let stopSight: (() => void) | null = null;
const savedReducedMotion = domWindow().happyDOM.settings.device.prefersReducedMotion;

afterEach(() => {
  cleanup();
  stopSight?.();
  stopSight = null;
  delete document.documentElement.dataset.windowHidden;
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  document.hasFocus = () => true;
  domWindow().happyDOM.settings.device.prefersReducedMotion = savedReducedMotion;
  resetOutdatedHidden();
  resetServerUpdateFlow();
});

async function renderDetached(
  node: ReactNode,
  options: { state?: ReturnType<typeof seedState>; withRealtime?: boolean } = {},
) {
  const state = options.state ?? seedState();
  const api = createFakeApi(state);
  const sockets = fakeSockets();
  const services = makeServices(api, undefined, sockets.factory);
  const me = await api.account.me();
  const org = me?.organizations[0];
  if (!me || !org) throw new Error("seeded me missing organization");
  const container = document.createElement("div");
  const inner = options.withRealtime ? (
    <OrgProvider org={org} me={me}>
      <RealtimeProvider orgId={org.id} createSocket={sockets.factory}>
        {node}
      </RealtimeProvider>
    </OrgProvider>
  ) : (
    <OrgProvider org={org} me={me}>
      {node}
    </OrgProvider>
  );
  const view = render(<AppProviders services={services}>{inner}</AppProviders>, { container });
  await settle(2);
  return { ...view, container, state, api, services, org, me };
}

describe("React Compiler 0-bailout sweep", () => {
  const COMPILER_TARGETS = [
    "src/components/video-review/useStoryboard.ts",
    "src/components/video-review/TaskVideoDelivery.tsx",
    "src/pages/ScrollTestPage.tsx",
    "src/components/local-apps/LocalAppsSection.tsx",
    "src/components/ai/UseKeyForAll.tsx",
    "src/components/google-doc/GoogleDocPassage.tsx",
    "src/components/ThisMac.tsx",
    "src/components/artifacts/PictureCrop.tsx",
    "src/components/wiki/WikiAsk.tsx",
    "src/components/drive/DriveCopyLinks.tsx",
    "src/components/CostlyProposalCard.tsx",
    "src/components/video-studio/Recut.tsx",
    "src/components/SaveToWiki.tsx",
    "src/components/SaveRunSkillDialog.tsx",
    "src/components/browser/AddressBar.tsx",
    "src/components/command-block.tsx",
    "src/components/artifacts/Upload.tsx",
    "src/components/blocks/focus-guard.ts",
    "src/components/purpose-life.ts",
  ];

  test("all 19 formerly bailing web files compile with 0 CompileErrors", () => {
    const failures: string[] = [];
    let compiledFunctions = 0;

    for (const rel of COMPILER_TARGETS) {
      const fullPath = resolve(WEB_ROOT, rel);
      const code = readFileSync(fullPath, "utf8");
      const events: Array<{ kind: string; detail?: unknown }> = [];
      babel.transformSync(code, {
        filename: fullPath,
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins: [
          [
            reactCompiler,
            {
              logger: {
                logEvent(_filename: string, event: { kind: string; detail?: unknown }) {
                  events.push(event);
                },
              },
            },
          ],
        ],
        babelrc: false,
        configFile: false,
      });
      const errs = events.filter((e) => e.kind === "CompileError");
      const oks = events.filter((e) => e.kind === "CompileSuccess");
      compiledFunctions += oks.length;
      if (errs.length > 0 || oks.length === 0) {
        failures.push(`${rel}: ${oks.length} ok, ${errs.length} err`);
      }
    }

    expect(failures).toEqual([]);
    expect(compiledFunctions).toBeGreaterThanOrEqual(COMPILER_TARGETS.length);
  });
});

describe("Closed dialogs, closed popovers, and coalesced toolbar MutationObserver", () => {
  test("RoleDialogs (DeleteRoleDialog, LookDialog, NewRoleDialog) run zero hooks/queries while closed", async () => {
    const role: OrgRole = {
      id: "role-support",
      name: "Suporte",
      kind: "custom",
      color: "blue",
      icon: "shield",
      mentionable: false,
      hoist: false,
      position: 1,
      permissions: [],
      people: 1,
      editable: true,
      givable: true,
    };
    const rolesData: OrgRoles = {
      roles: [role],
      areas: [],
      colors: ["blue"],
      icons: ["shield"],
    };

    const { container, state, services } = await renderDetached(
      <>
        <DeleteRoleDialog open={false} onOpenChange={() => {}} role={role} people={[]} />
        <LookDialog open={false} onOpenChange={() => {}} role={role} data={rolesData} people={[]} />
        <NewRoleDialog open={false} onOpenChange={() => {}} roles={[role]} onCreated={() => {}} />
      </>,
    );

    expect(container.innerHTML).toBe("");
    // DeleteRoleDialog must not subscribe to channels or channel-member queries while closed.
    expect(state.calls.filter((c) => c.method === "channels.list")).toHaveLength(0);
    expect(state.calls.filter((c) => c.method === "channels.members")).toHaveLength(0);
    expect(services.queryClient.getQueryCache().find({ queryKey: keys.channels(ORG_ID) })).toBeUndefined();
  });

  test("ProfilePhoto dialogs mount nothing while closed", async () => {
    const { container, services } = await renderDetached(
      <>
        <ImageCropDialog
          open={false}
          onClose={() => {}}
          title="Foto"
          help="Ajuda"
          placeholder={null}
          hasImage={false}
          removeLabel="Remover"
          save={async () => {}}
          remove={async () => {}}
          onSaved={() => {}}
          onRemoved={() => {}}
        />
        <ProfilePhotoDialog open={false} onClose={() => {}} />
        <OrgLogoDialog open={false} onClose={() => {}} />
        <ChannelIconDialog open={false} onClose={() => {}} channel={{ id: "c1", name: "eng" }} />
      </>,
    );

    expect(container.innerHTML).toBe("");
    expect(services.queryClient.getMutationCache().getAll()).toHaveLength(0);
  });

  test("SheetToolbar gates ColorButton swatch DOM behind open state", async () => {
    const { container } = await renderDetached(
      <SheetToolbar
        locale={sheetLocale("pt-BR")}
        style={undefined}
        value={null}
        merged={false}
        frozen={{ rows: 0, cols: 0 }}
        active={{ r: 0, c: 0 }}
        canUndo={false}
        canRedo={false}
        functionName={(n) => n}
        onUndo={() => {}}
        onRedo={() => {}}
        onFormat={() => {}}
        onNumberFormat={() => {}}
        onDecimals={() => {}}
        onBorders={() => {}}
        onMerge={() => {}}
        onFreeze={() => {}}
        onSort={() => {}}
        onFunction={() => {}}
        onDone={() => {}}
      />,
    );

    expect(container.querySelectorAll(".sheet-colors__swatch")).toHaveLength(0);
    expect(document.body.querySelectorAll(".sheet-colors__swatch")).toHaveLength(0);
  });

  for (const [label, hook] of [
    ["slides/roving", useSlidesRoving],
    ["spreadsheet/Toolbar", useSheetRoving],
  ] as const) {
    test(`${label} coalesces 20 rapid mutations into 1 scan and skips redundant tabIndex writes`, async () => {
      function Bar() {
        const ref = useRef<HTMLDivElement>(null);
        hook(ref);
        return (
          <div ref={ref} role="toolbar" aria-label="tools">
            {["b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7"].map((id) => (
              <button key={id} type="button">
                {id}
              </button>
            ))}
          </div>
        );
      }

      const container = document.createElement("div");
      const view = render(<Bar />, { container });
      const bar = container.querySelector('[role="toolbar"]') as HTMLElement;
      const buttons = [...bar.querySelectorAll("button")];
      expect(buttons.map((b) => b.tabIndex)).toEqual([0, -1, -1, -1, -1, -1, -1, -1]);

      // Spy on querySelectorAll and tabIndex property writes after initial settle.
      let qsaCalls = 0;
      const origQsa = bar.querySelectorAll.bind(bar);
      bar.querySelectorAll = ((selectors: string) => {
        qsaCalls += 1;
        return origQsa(selectors);
      }) as typeof bar.querySelectorAll;

      let tabWrites = 0;
      const findTabIndexDesc = (obj: object): PropertyDescriptor | undefined => {
        let cur: object | null = Object.getPrototypeOf(obj);
        while (cur) {
          const desc = Object.getOwnPropertyDescriptor(cur, "tabIndex");
          if (desc) return desc;
          cur = Object.getPrototypeOf(cur);
        }
        return undefined;
      };
      const protoDesc = findTabIndexDesc(buttons[0] as HTMLButtonElement);
      expect(protoDesc?.get).toBeDefined();
      expect(protoDesc?.set).toBeDefined();
      for (const btn of buttons) {
        Object.defineProperty(btn, "tabIndex", {
          configurable: true,
          get() {
            return protoDesc?.get?.call(this);
          },
          set(val: number) {
            tabWrites += 1;
            protoDesc?.set?.call(this, val);
          },
        });
      }

      // Burst 20 disabled attribute mutations across non-active buttons: active stop (index 0) stays 0.
      for (let i = 0; i < 20; i += 1) {
        const target = buttons[1 + (i % 7)] as HTMLButtonElement;
        target.disabled = i % 2 === 0;
      }
      await Promise.resolve();
      await Promise.resolve();

      // Coalesced into 1 scan, and 0 redundant tabIndex writes since button[0] stays 0 and others stay -1.
      expect(qsaCalls).toBe(1);
      expect(tabWrites).toBe(0);

      // Disabling the active tab stop (button[0]) moves tabIndex=0 to the first enabled button with minimal writes.
      (buttons[0] as HTMLButtonElement).disabled = true;
      await Promise.resolve();
      await Promise.resolve();
      expect(qsaCalls).toBe(2);
      const enabled = buttons.filter((b) => !b.disabled);
      expect(enabled[0]?.tabIndex).toBe(0);
      expect(enabled.slice(1).every((b) => b.tabIndex === -1)).toBe(true);
      expect(tabWrites).toBe(1);

      view.unmount();
    });
  }
});

describe("ADR 0228 sight/visibility gating", () => {
  test("usePurposeLife pauses interval while sight !== present and resumes cleanly", async () => {
    domWindow().happyDOM.settings.device.prefersReducedMotion = "no-preference";
    let focused = true;
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.hasFocus = () => focused;
    stopSight = watchSight(60_000);

    const activeIntervals = new Map<number, () => void>();
    let nextId = 1;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    globalThis.setInterval = ((fn: () => void) => {
      const id = nextId++;
      activeIntervals.set(id, fn);
      return id as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      activeIntervals.delete(id as unknown as number);
    }) as typeof clearInterval;

    try {
      let latest: PurposeLife | null = null;
      function Harness() {
        latest = usePurposeLife("personal", true);
        return <span>{latest.working ?? "none"}</span>;
      }

      const container = document.createElement("div");
      const view = render(<Harness />, { container });
      expect(sight()).toBe("present");
      expect(activeIntervals.size).toBe(1);

      // Tick once while present.
      act(() => {
        for (const cb of activeIntervals.values()) cb();
      });
      const firstWorking = (latest as PurposeLife | null)?.working;
      expect(firstWorking).not.toBeNull();

      // Switch to away: interval must be cleared -> 0 active timers.
      act(() => {
        focused = false;
        window.dispatchEvent(new Event("blur"));
      });
      expect(sight()).toBe("away");
      expect(activeIntervals.size).toBe(0);

      // Switch to hidden: still 0 active timers.
      act(() => {
        Object.defineProperty(document, "hidden", { value: true, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(sight()).toBe("hidden");
      expect(activeIntervals.size).toBe(0);

      // Return to present: interval resumes and advances.
      act(() => {
        Object.defineProperty(document, "hidden", { value: false, configurable: true });
        focused = true;
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(sight()).toBe("present");
      expect(activeIntervals.size).toBe(1);
      act(() => {
        for (const cb of activeIntervals.values()) cb();
      });
      expect((latest as PurposeLife | null)?.working).not.toBe(firstWorking);

      view.unmount();
      expect(activeIntervals.size).toBe(0);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  test("EventWebhookSetup pauses its 1 Hz interval while sight !== present and resumes on present", async () => {
    let focused = true;
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.hasFocus = () => focused;
    stopSight = watchSight(60_000);

    const tracked1s = new Map<number, () => void>();
    let nextId = 1000;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      if (ms === 1000) {
        const id = nextId++;
        tracked1s.set(id, fn);
        return id as unknown as ReturnType<typeof setInterval>;
      }
      return origSetInterval(fn, ms);
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      if (tracked1s.delete(id as unknown as number)) return;
      origClearInterval(id);
    }) as typeof clearInterval;

    try {
      const { container, unmount } = await renderDetached(<EventWebhookSetup provider="sentry" />);
      await settle(4);
      const testBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Testar"));
      expect(testBtn).toBeTruthy();

      await act(async () => {
        fireEvent.click(testBtn as HTMLButtonElement);
      });
      await settle(2);
      expect(tracked1s.size).toBe(1);

      act(() => {
        focused = false;
        window.dispatchEvent(new Event("blur"));
      });
      expect(sight()).toBe("away");
      expect(tracked1s.size).toBe(0);

      act(() => {
        focused = true;
        window.dispatchEvent(new Event("focus"));
      });
      expect(sight()).toBe("present");
      expect(tracked1s.size).toBe(1);

      unmount();
      expect(tracked1s.size).toBe(0);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  test("widgets app.shadow.css pauses .spin when host-context html[data-sight] is away or hidden", () => {
    const css = readFileSync(resolve(WEB_ROOT, "src/pages/widgets/app.shadow.css"), "utf8");
    expect(css).toContain(':host-context(html[data-sight="away"]) .spin');
    expect(css).toContain(':host-context(html[data-sight="hidden"]) .spin');
    expect(css).toMatch(
      /:host-context\(html\[data-sight="away"\]\)\s*\.spin,\s*:host-context\(html\[data-sight="hidden"\]\)\s*\.spin\s*\{\s*animation-play-state:\s*paused;\s*\}/,
    );
  });
});

describe("Structural dirty checks and duplicate update-flow hook elimination", () => {
  const sampleConfig: WorkspaceGuardrailsConfig = {
    pause: { autonomy: false, allAgents: false, agentIds: [], reason: null, updatedAt: null, updatedByUserId: null },
    dlp: {
      mode: "redact",
      scope: "outbound",
      detectors: { cpf: true, cnpj: true, creditCard: false, email: true, phoneBr: false, pixKey: true },
      customTerms: ["ACME-SECRET", "PROJETO-X"],
    },
    requireApproval: {
      categories: ["deploy", "delete"],
      codeExecScope: "all",
      tools: ["shell_run", "git_push"],
      overrideNeverAsk: false,
    },
    domains: { mode: "allowlist", list: ["example.com", "api.example.com"] },
    outbound: {
      emailDomainsMode: "denylist",
      emailDomains: ["competitor.com"],
      whatsappMode: "allowlist",
      whatsappNumbers: ["+5511999990000"],
    },
    aiSources: { allowSubscriptions: true, allowFreeModels: true, blockPaidApis: false },
  };

  test("isPoliciesDraftDirty matches JSON.stringify(patchOf(...)) across edits and list normalization", () => {
    const saved = draftOf(sampleConfig);
    const savedPatch = patchOf(saved);
    const savedJson = JSON.stringify(savedPatch);
    const check = (draft: ReturnType<typeof draftOf>) => {
      const expected = JSON.stringify(patchOf(draft)) !== savedJson;
      expect(isPoliciesDraftDirty(draft, saved, savedPatch)).toBe(expected);
      return expected;
    };

    expect(check(saved)).toBe(false);
    // Whitespace / blank lines / case-insensitive duplicates normalize identically.
    expect(check({ ...saved, domains: "  example.com \n\n api.example.com, EXAMPLE.COM " })).toBe(false);
    // Reordered categories normalize identically via MANDATORY_APPROVAL_CATEGORIES order.
    expect(check({ ...saved, categories: ["delete", "deploy"] })).toBe(false);
    // Real edits mark dirty.
    expect(check({ ...saved, domains: "example.com\nnew.example.com" })).toBe(true);
    expect(check({ ...saved, dlpMode: "block" })).toBe(true);
    expect(check({ ...saved, detectors: { ...saved.detectors, creditCard: true } })).toBe(true);
    expect(check({ ...saved, aiSources: { ...saved.aiSources, blockPaidApis: true } })).toBe(true);
    expect(check({ ...saved, categories: ["deploy"] })).toBe(true);
    expect(check({ ...saved, customTerms: "ACME-SECRET" })).toBe(true);
    expect(check({ ...saved, tools: "shell_run" })).toBe(true);
    expect(check({ ...saved, emails: "" })).toBe(true);
    expect(check({ ...saved, whatsapp: "+5511888880000" })).toBe(true);
  });

  test("sameStorageForm and sameS3Input match JSON.stringify on every field", () => {
    const baseForm: StorageForm = {
      ...emptyStorageForm,
      endpoint: "https://r2.example.com",
      region: "auto",
      bucket: "acme",
      prefix: "files",
      pathStyle: true,
      accessKeyId: "AKIA",
      secretAccessKey: "SECRET",
    };
    expect(sameStorageForm(baseForm, { ...baseForm })).toBe(true);
    for (const [k, v] of [
      ["endpoint", "https://other.example.com"],
      ["region", "us-east-1"],
      ["bucket", "other"],
      ["prefix", ""],
      ["pathStyle", false],
      ["accessKeyId", "AKIA2"],
      ["secretAccessKey", "SECRET2"],
    ] as const) {
      expect(sameStorageForm(baseForm, { ...baseForm, [k]: v })).toBe(false);
    }

    const baseInput: S3Input = {
      provider: "r2",
      endpoint: "https://r2.example.com",
      region: "auto",
      bucket: "acme",
      prefix: null,
      pathStyle: true,
      accessKeyId: "AKIA",
      secretAccessKey: "SECRET",
    };
    expect(sameS3Input(baseInput, { ...baseInput })).toBe(true);
    expect(sameS3Input(baseInput, { ...baseInput, bucket: "acme-2" })).toBe(false);
    expect(sameS3Input(baseInput, { ...baseInput, accessKeyId: undefined })).toBe(false);
  });

  test("ServerOutdatedBanner invokes useServerUpdateFlow once instead of twice; standalone Outdated still works", async () => {
    const notice: ServerUpdateNotice = {
      current: { version: null, commit: "1".repeat(40) },
      latest: { version: "2026.12.27.1", commit: "2".repeat(40), date: "2026-12-27T00:00:00.000Z" },
      notes: ["Fast web runtime"],
      howTo: { guideUrl: "https://dougbot.app/docs", command: COMPOSE_HOW_TO.command },
    };

    const state1 = seedState();
    if (state1.me) state1.me = { ...state1.me, updateAvailable: notice };
    const bannerView = await renderDetached(<ServerOutdatedBanner />, { state: state1, withRealtime: true });
    expect(bannerView.container.querySelector(".server-outdated")).toBeTruthy();
    const bannerObservers =
      bannerView.services.queryClient.getQueryCache().find({ queryKey: keys.serverUpdate })?.getObserversCount() ?? 0;
    expect(bannerObservers).toBe(1);
    bannerView.unmount();

    // Standalone caller without `flow` prop continues to function cleanly.
    const standaloneView = await renderDetached(<Outdated notice={notice} />, { withRealtime: true });
    expect(standaloneView.container.querySelector(".server-outdated")).toBeTruthy();
    const standaloneObservers =
      standaloneView.services.queryClient.getQueryCache().find({ queryKey: keys.serverUpdate })?.getObserversCount() ??
      0;
    expect(standaloneObservers).toBe(1);
    standaloneView.unmount();
  });
});
