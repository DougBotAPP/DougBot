import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { TFunction } from "i18next";
import type { RichDoc, RichMarkName, RichParagraph, RichSchemaSpec } from "../../live/src/rich";
import type { Agent, AiAccounts, Credential, OrgPlanUsage, PlanAccountUsage, PlanUsage } from "../src/api/types";
import type { CalibrationApi, CalibrationAreaId, MachineCalibrationView } from "../src/calibration";
import type { CliMcpEngineId, CliMcpsApi, MachineMcpsView } from "../src/cli-mcps";
import type { CrmApi, CrmCompanyDetail, CrmContact, CrmTimelineItem } from "../src/crm";
import type { KanbanApi, KanbanBoard, KanbanCard, KanbanColor, KanbanTemplate } from "../src/kanban";
import { groupPlans } from "../src/lib/ai-accounts";
import { accountName, accountOwner, connectedPlanLines, groupUsageAccounts } from "../src/lib/plan-usage";
import { providerLabel } from "../src/lib/providers";
import { buildRailUsageRows, type RailAiRow } from "../src/lib/rail-usage";
import type { AppHostController, AppManifestV1, LocalApp, LocalAppsApi, SlugCheckResult } from "../src/local-apps";
import type {
  MarketplaceApi,
  MarketplaceBotView,
  MarketplaceCatalogView,
  MarketplaceCategory,
  PublicMarketplaceItem,
} from "../src/marketplace";
import type { DwellClock, ScrollTest, ScrollTestStep, ScrollTestsApi } from "../src/scroll-tests";

// Compile-time witness that every barrel's type re-exports (including transitive UI/token types) resolve cleanly.
type _BarrelTypeWitness = [
  RichDoc,
  RichMarkName,
  RichParagraph,
  RichSchemaSpec,
  KanbanApi,
  KanbanBoard,
  KanbanCard,
  KanbanColor,
  KanbanTemplate,
  ScrollTestsApi,
  ScrollTest,
  ScrollTestStep,
  DwellClock,
  CrmApi,
  CrmCompanyDetail,
  CrmContact,
  CrmTimelineItem,
  LocalAppsApi,
  LocalApp,
  AppManifestV1,
  AppHostController,
  SlugCheckResult,
  MarketplaceApi,
  MarketplaceCatalogView,
  MarketplaceBotView,
  MarketplaceCategory,
  PublicMarketplaceItem,
  CalibrationApi,
  CalibrationAreaId,
  MachineCalibrationView,
  CliMcpsApi,
  CliMcpEngineId,
  MachineMcpsView,
];
const _typeWitness: _BarrelTypeWitness | null = null;
void _typeWitness;

const t = ((key: string, o?: Record<string, string>) => {
  if (o?.computer) return `${key}:${o.computer}`;
  if (o?.name) return `${key}:${o.name}`;
  if (o?.hint) return `${key}:${o.hint}`;
  return key;
}) as unknown as TFunction;

const makeUsage = (usedPercent = 25): PlanUsage => ({
  source: "turn",
  at: "2026-12-01T11:55:00.000Z",
  windows: [{ kind: "five_hour", usedPercent, resetsAt: "2026-12-01T14:30:00.000Z" }],
});

const makePartsUsage = (usedPercent = 25): NonNullable<PlanAccountUsage["usage"]> => ({
  source: "turn",
  at: "2026-12-01T11:55:00.000Z",
  windows: [{ kind: "five_hour", usedPercent, resetsAt: "2026-12-01T14:30:00.000Z", agents: [] }],
});

const makePlanAccount = (over: Partial<PlanAccountUsage> = {}): PlanAccountUsage => ({
  key: "acct-1",
  accountId: "acct-1",
  machineId: "m1",
  machineName: "MacBook",
  kind: "claude_code",
  provider: "claude_code",
  plan: "team",
  label: "Claude Team",
  email: "ana@acme.com",
  ownerName: "Ana Silva",
  mine: true,
  serves: "everyone",
  signedOut: false,
  usage: makePartsUsage(30),
  monthTokens: 120_000,
  equivalentUsd: 14.5,
  agents: [],
  ...over,
});

const makeMineAccount = (over: Partial<AiAccounts["accounts"][number]> = {}): AiAccounts["accounts"][number] => ({
  id: "acct-1",
  kind: "claude_code",
  label: "Claude Team",
  email: "ana@acme.com",
  plan: "team",
  status: "active",
  ownerId: "u1",
  ownerName: "Ana Silva",
  mine: true,
  usedBy: ["Doug"],
  usage: makeUsage(30),
  provider: null,
  keyHint: null,
  machineId: "m1",
  computer: "MacBook",
  ...over,
});

const makeCred = (over: Partial<Credential> = {}): Credential => ({
  id: "cred-1",
  provider: "openai",
  label: "Main Key",
  keyHint: "1234",
  createdAt: "2026-12-01T00:00:00.000Z",
  revokedAt: null,
  ...over,
});

/** Reference copy of the pre-optimization O(N^2) algorithm for exact parity verification and benchmarking. */
function buildRailUsageRowsLegacy({
  t: tf,
  planUsage,
  mine,
  agents,
  meUserId,
  credentials,
}: {
  t: TFunction;
  planUsage: OrgPlanUsage | undefined;
  mine: AiAccounts | undefined;
  agents: readonly Pick<Agent, "name" | "ownerUserId" | "brain">[];
  meUserId: string;
  credentials: readonly Credential[];
}): RailAiRow[] {
  const grouped = planUsage ? groupUsageAccounts(planUsage.accounts, mine).filter((a) => !a.signedOut) : [];
  const baseNames = grouped.map((a) => accountName(tf, a));
  const seenKeys = new Set<string>();
  const seenAccountIds = new Set<string>();
  const seenOwn = new Set<string>();

  const planRows: RailAiRow[] = grouped.map((a, idx) => {
    seenKeys.add(a.key);
    if (a.accountId) seenAccountIds.add(a.accountId);
    else seenOwn.add(`${a.machineId}:${a.kind}`);
    const base = baseNames[idx] as string;
    const twins = grouped.filter((_, j) => baseNames[j] === base);
    let name = base;
    if (twins.length > 1) {
      const sameComputer = twins.some((o) => o !== a && o.machineId === a.machineId);
      const detail = a.mine && a.email ? a.email : accountOwner(tf, a);
      name =
        sameComputer && detail
          ? `${base} · ${detail}`
          : a.machineName
            ? `${base} ${tf("aiAccounts.page.on", { computer: a.machineName })}`
            : detail
              ? `${base} · ${detail}`
              : base;
    }
    return {
      key: a.key,
      logo: a.provider ?? a.kind,
      provider: a.provider ?? null,
      name,
      plan: a.plan,
      usage: a.usage,
      apiKey: false,
      monthTokens: a.monthTokens,
      ...(a.equivalentUsd !== undefined ? { equivalentUsd: a.equivalentUsd } : {}),
      accountId: a.accountId,
      machineId: a.machineId,
    };
  });

  const personal = connectedPlanLines(tf, mine, agents, meUserId);
  const mineAccounts = mine?.accounts ?? [];
  const planGroups = groupPlans(mineAccounts);
  const extraPlans: RailAiRow[] = [];
  for (const p of personal) {
    const ownMatched = seenOwn.has(p.key);
    const matchedGroup = planGroups.find((g) => g.key === p.key);
    const matchedAccount = matchedGroup?.logins[0] ?? mineAccounts.find((a) => a.id === p.key);
    const accountMatched =
      seenKeys.has(p.key) ||
      seenAccountIds.has(p.key) ||
      Boolean(matchedGroup?.logins.some((l) => seenAccountIds.has(l.id))) ||
      (matchedAccount !== undefined &&
        grouped.some((g) => g.machineId === matchedAccount.machineId && g.accountId === matchedAccount.id));
    if (ownMatched || accountMatched) continue;
    extraPlans.push({
      key: p.key,
      logo: p.logo,
      provider: matchedAccount?.provider ?? null,
      name: p.name,
      plan: matchedAccount?.plan ?? null,
      usage: p.usage,
      apiKey: false,
      ...(matchedAccount ? { accountId: matchedAccount.id, machineId: matchedAccount.machineId } : {}),
    });
  }

  const live = credentials.filter((k) => !k.revokedAt && !k.copyOf);
  const keys: RailAiRow[] = live.map((k) => {
    const maker = providerLabel(k.provider);
    const twins = live.filter((o) => o.provider === k.provider).length > 1;
    const name = k.provider === "custom" ? k.label : twins && k.label !== maker ? `${maker} · ${k.label}` : maker;
    return {
      key: `key:${k.id}`,
      logo: k.provider,
      provider: k.provider,
      name,
      plan: null,
      usage: null,
      apiKey: true,
    };
  });

  return [...planRows, ...extraPlans, ...keys];
}

describe("rail-usage linearization", () => {
  test("empty inputs produce an empty list", () => {
    const input = { t, planUsage: undefined, mine: undefined, agents: [], meUserId: "u1", credentials: [] };
    expect(buildRailUsageRows(input)).toEqual([]);
    expect(buildRailUsageRows(input)).toEqual(buildRailUsageRowsLegacy(input));
  });

  test("API key rows disambiguate duplicate live providers only and preserve ordering", () => {
    const credentials: Credential[] = [
      makeCred({ id: "c1", provider: "openai", label: "Work" }),
      makeCred({ id: "c2", provider: "openai", label: "OpenAI" }),
      makeCred({ id: "c3", provider: "anthropic", label: "Team" }),
      makeCred({ id: "c4", provider: "anthropic", label: "Revoked", revokedAt: "2026-12-01T01:00:00.000Z" }),
      makeCred({ id: "c5", provider: "anthropic", label: "Copy", copyOf: "c3" }),
      makeCred({ id: "c6", provider: "custom", label: "Local vLLM" }),
      makeCred({ id: "c7", provider: "custom", label: "Lab Proxy" }),
    ];
    const input = { t, planUsage: undefined, mine: undefined, agents: [], meUserId: "u1", credentials };
    const actual = buildRailUsageRows(input);
    expect(actual).toEqual(buildRailUsageRowsLegacy(input));
    expect(actual.map((r) => [r.key, r.name])).toEqual([
      ["key:c1", "OpenAI · Work"],
      ["key:c2", "OpenAI"],
      ["key:c3", "Claude"],
      ["key:c6", "Local vLLM"],
      ["key:c7", "Lab Proxy"],
    ]);
  });

  test("grouped plan rows handle duplicate base names across same and multiple machines, signed-out filtering, and fallbacks", () => {
    const planUsage: OrgPlanUsage = {
      month: "2026-12",
      money: false,
      accounts: [
        // Two same-base accounts on m1 -> disambiguated by detail (email for mine, owner for others)
        makePlanAccount({
          key: "a1",
          accountId: "a1",
          machineId: "m1",
          machineName: "MacBook",
          label: "Claude Team",
          mine: true,
          email: "ana@acme.com",
          equivalentUsd: 0,
        }),
        makePlanAccount({
          key: "a2",
          accountId: "a2",
          machineId: "m1",
          machineName: "MacBook",
          label: "Claude Team",
          mine: false,
          email: null,
          ownerName: "Bruno Costa",
          equivalentUsd: undefined,
        }),
        // Third same-base account on a different machine m2 -> disambiguated by machineName
        makePlanAccount({
          key: "a3",
          accountId: "a3",
          machineId: "m2",
          machineName: "Studio",
          label: "Claude Team",
          mine: true,
          email: "ana@acme.com",
          equivalentUsd: null,
        }),
        // Same base on same machine but no detail, falls back to machineName
        makePlanAccount({
          key: "a4",
          accountId: "a4",
          machineId: "m3",
          machineName: "Mini",
          label: "Codex Shared",
          mine: false,
          email: null,
          ownerName: null,
        }),
        makePlanAccount({
          key: "a5",
          accountId: "a5",
          machineId: "m3",
          machineName: "",
          label: "Codex Shared",
          mine: false,
          email: null,
          ownerName: null,
        }),
        // Unique active account whose only twin is signedOut -> must NOT be disambiguated
        makePlanAccount({
          key: "a6",
          accountId: "a6",
          machineId: "m4",
          machineName: "Air",
          label: "Solo Plan",
          signedOut: false,
        }),
        makePlanAccount({
          key: "a7",
          accountId: "a7",
          machineId: "m5",
          machineName: "Old",
          label: "Solo Plan",
          signedOut: true,
        }),
      ],
      api: [],
    };
    const input = { t, planUsage, mine: undefined, agents: [], meUserId: "u1", credentials: [] };
    const actual = buildRailUsageRows(input);
    expect(actual).toEqual(buildRailUsageRowsLegacy(input));
    expect(actual.map((r) => [r.key, r.name])).toEqual([
      ["a1", "Claude Team · ana@acme.com"],
      ["a2", "Claude Team · usageViews.whose:Bruno"],
      ["a3", "Claude Team aiAccounts.page.on:Studio"],
      ["a4", "Codex Shared aiAccounts.page.on:Mini"],
      ["a5", "Codex Shared"],
      ["a6", "Solo Plan"],
    ]);
    expect(actual[0]?.equivalentUsd).toBe(0);
    expect("equivalentUsd" in (actual[1] ?? {})).toBe(false);
    expect(actual[2]?.equivalentUsd).toBeNull();
  });

  test("personal plan deduplication matches seenOwn, seenKeys, seenAccountIds, grouped logins, and (machineId, accountId) without colon collisions", () => {
    const planUsage: OrgPlanUsage = {
      month: "2026-12",
      money: false,
      accounts: [
        // Own sign-in on m1:codex
        makePlanAccount({
          key: "m1:codex:computer",
          accountId: null,
          machineId: "m1",
          kind: "codex",
          provider: null,
          label: null,
          plan: "plus",
        }),
        // Secondary login of a grouped personal account (p-login-1 + p-login-2 share email on m1)
        makePlanAccount({
          key: "row-secondary",
          accountId: "p-login-2",
          machineId: "m1",
          kind: "claude_code",
          provider: null,
          label: "Claude Work",
        }),
        // Colon-containing machineId/accountId pair ("a:b", "c") must NOT collide with ("a", "b:c")
        makePlanAccount({
          key: "colon-row",
          accountId: "c",
          machineId: "a:b",
          kind: "claude_code",
          provider: null,
          label: "Colon Row",
        }),
      ],
      api: [],
    };
    const mine: AiAccounts = {
      computers: [
        {
          machineId: "m1",
          name: "MacBook",
          online: true,
          mine: true,
          canAdd: true,
          keys: true,
          brains: { claude_code: true, codex: true },
          own: {
            codex: { plan: "plus", usage: makeUsage(15) },
            claude_code: { plan: "max", usage: makeUsage(40) },
          },
        },
      ],
      accounts: [
        // Grouped pair: key is p-login-1, secondary login p-login-2 is in seenAccountIds -> deduplicated
        makeMineAccount({ id: "p-login-1", email: "team@acme.com", machineId: "m1", label: "Claude Work" }),
        makeMineAccount({ id: "p-login-2", email: "team@acme.com", machineId: "m1", label: "Claude Work" }),
        // Unmatched personal account with colon in accountId ("a", "b:c") -> must NOT collide with ("a:b", "c")
        makeMineAccount({
          id: "b:c",
          email: "other@acme.com",
          machineId: "a",
          computer: "Linux",
          label: "Other Account",
          provider: "zai",
          keyHint: "9876",
          plan: "pro",
        }),
      ],
    };
    const input = { t, planUsage, mine, agents: [], meUserId: "u1", credentials: [] };
    const actual = buildRailUsageRows(input);
    expect(actual).toEqual(buildRailUsageRowsLegacy(input));
    // m1:claude_code (own sign-in not in planUsage) and b:c (unmatched personal account) must appear as extraPlans
    expect(actual.map((r) => r.key)).toEqual([
      "m1:codex:computer",
      "row-secondary",
      "colon-row",
      "m1:claude_code",
      "b:c",
    ]);
    const ownExtra = actual.find((r) => r.key === "m1:claude_code");
    expect(ownExtra?.provider).toBeNull();
    expect("accountId" in (ownExtra ?? {})).toBe(false);
    const colonExtra = actual.find((r) => r.key === "b:c");
    expect(colonExtra).toMatchObject({ provider: "zai", plan: "pro", accountId: "b:c", machineId: "a" });
  });

  test("large realistic and adverse workloads match legacy output 100% and run strictly faster", () => {
    const buildWorkload = (nAccounts: number, nPersonal: number, nKeys: number, sameBase: boolean) => {
      const accounts: PlanAccountUsage[] = [];
      for (let i = 0; i < nAccounts; i++) {
        accounts.push(
          makePlanAccount({
            key: `acct-${i}`,
            accountId: `acct-${i}`,
            machineId: sameBase ? `m-${i}` : `m-${i % 10}`,
            machineName: `Mac-${i}`,
            label: sameBase ? "Claude Max" : `Claude ${i % 15}`,
            email: `user${i}@acme.com`,
            ownerName: `User ${i}`,
          }),
        );
      }
      const mineAccounts: AiAccounts["accounts"] = [];
      for (let i = 0; i < nPersonal; i++) {
        const matched = i < Math.floor(nPersonal / 2);
        mineAccounts.push(
          makeMineAccount({
            id: matched ? `acct-${i}` : `personal-${i}`,
            label: `Personal ${i}`,
            email: `p${i}@acme.com`,
            machineId: matched ? (sameBase ? `m-${i}` : `m-${i % 10}`) : `pm-${i}`,
            computer: `Laptop-${i}`,
            usedBy: [],
          }),
        );
      }
      const providers = ["openai", "anthropic", "deepseek", "google", "custom"];
      const credentials: Credential[] = [];
      for (let i = 0; i < nKeys; i++) {
        credentials.push(
          makeCred({
            id: `cred-${i}`,
            provider: sameBase ? "openai" : (providers[i % providers.length] ?? "openai"),
            label: `Key ${i}`,
          }),
        );
      }
      return {
        t,
        planUsage: { month: "2026-12", money: false, accounts, api: [] } satisfies OrgPlanUsage,
        mine: { computers: [], accounts: mineAccounts } satisfies AiAccounts,
        agents: [] as readonly Pick<Agent, "name" | "ownerUserId" | "brain">[],
        meUserId: "u1",
        credentials,
      };
    };

    const realistic = buildWorkload(200, 100, 200, false);
    const adverse = buildWorkload(200, 100, 200, true);
    expect(buildRailUsageRows(realistic)).toEqual(buildRailUsageRowsLegacy(realistic));
    expect(buildRailUsageRows(adverse)).toEqual(buildRailUsageRowsLegacy(adverse));

    // Measure median over 15 iterations on the adverse workload (200 grouped accounts with identical base name + 100 personal + 200 keys)
    const measureMedian = (fn: () => RailAiRow[]) => {
      for (let i = 0; i < 3; i++) fn();
      const samples: number[] = [];
      for (let i = 0; i < 15; i++) {
        const start = performance.now();
        fn();
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      return samples[Math.floor(samples.length / 2)] ?? 0;
    };

    const beforeMs = measureMedian(() => buildRailUsageRowsLegacy(adverse));
    const afterMs = measureMedian(() => buildRailUsageRows(adverse));
    expect(afterMs).toBeLessThan(beforeMs);
  });
});

describe("explicit named sub-barrels", () => {
  const repoRoot = resolve(import.meta.dir, "../../..");

  const barrels: {
    relPath: string;
    load: () => Promise<Record<string, unknown>>;
    expectedRuntimeExports: readonly string[];
  }[] = [
    {
      relPath: "packages/live/src/rich/index.ts",
      load: () => import("../../live/src/rich/index"),
      expectedRuntimeExports: [
        "RICH_MARKS",
        "RICH_MAX_LEVEL",
        "RICH_SCHEMA_SPEC",
        "clipRich",
        "editParagraphTexts",
        "fragmentText",
        "isRichColor",
        "isRichHref",
        "normalizeRich",
        "paragraphAttrs",
        "plainRich",
        "readRich",
        "richFragment",
        "richFromText",
        "richLength",
        "richText",
        "richToMarkdown",
        "runMarks",
        "sameRich",
        "setRichText",
        "writeRich",
      ],
    },
    {
      relPath: "packages/client/src/kanban/index.ts",
      load: () => import("../src/kanban/index"),
      expectedRuntimeExports: [
        "KANBAN_COLORS",
        "KANBAN_TEMPLATES",
        "applyKanbanEvent",
        "buildBoardFromTemplate",
        "cardOf",
        "checklistCount",
        "createKanbanApi",
        "dueState",
        "formatFieldValue",
        "isCardStale",
        "kanbanKeys",
        "moveCardIn",
        "moveListIn",
        "patchCardIn",
        "useCreateKanbanBoard",
        "useCreateKanbanCard",
        "useCreateKanbanList",
        "useDeleteKanbanBoard",
        "useDeleteKanbanCard",
        "useDeleteKanbanList",
        "useImportKanbanCsv",
        "useKanbanBoard",
        "useKanbanBoards",
        "useKanbanCardActivity",
        "useKanbanComment",
        "useRemoveKanbanComment",
        "useUpdateKanbanBoard",
        "useUpdateKanbanCard",
        "useUpdateKanbanList",
      ],
    },
    {
      relPath: "packages/client/src/scroll-tests/index.ts",
      load: () => import("../src/scroll-tests/index"),
      expectedRuntimeExports: [
        "SCROLL_FEED_PIECE_AT",
        "SCROLL_FEED_POSTS",
        "SCROLL_TEST_FEW_ANSWERS",
        "SCROLL_TEST_POLL_MS",
        "SCROLL_TEST_STEPS",
        "createDwellClock",
        "createScrollTestsApi",
        "dwellSeconds",
        "newRespondentId",
        "nextScrollStep",
        "scrollFeedOrder",
        "scrollTestErrorKey",
        "scrollTestHeadline",
        "scrollTestKeys",
        "scrollTestMediaOf",
        "scrollTestStoreKey",
        "shareOf",
        "useCreateScrollTest",
        "useRevokeScrollTest",
        "useScrollTestResults",
        "useScrollTests",
      ],
    },
    {
      relPath: "packages/client/src/crm/index.ts",
      load: () => import("../src/crm/index"),
      expectedRuntimeExports: [
        "applyCrmEvent",
        "createCrmApi",
        "crmKeys",
        "useCreateCrmCompany",
        "useCreateCrmContact",
        "useCrmCompanies",
        "useCrmCompany",
        "useCrmContact",
        "useCrmContacts",
        "useDeleteCrmCompany",
        "useDeleteCrmContact",
        "useImportCrmContactsCsv",
        "useLinkWhatsAppContact",
        "useMergeCrmContacts",
        "useUpdateCrmCompany",
        "useUpdateCrmContact",
        "useWhatsAppCrm",
      ],
    },
    {
      relPath: "packages/client/src/local-apps/index.ts",
      load: () => import("../src/local-apps/index"),
      expectedRuntimeExports: [
        "RESERVED_SLUGS",
        "applyLocalAppsEvent",
        "createLocalAppsApi",
        "isValidSlug",
        "localAppKeys",
        "normalizeAppSlug",
        "useCreateLocalAppInvite",
        "useLocalApp",
        "useLocalAppAccess",
        "useLocalAppBindings",
        "useLocalAppCollections",
        "useLocalAppDocument",
        "useLocalAppErrors",
        "useLocalAppPreviewDb",
        "useLocalAppPreviewRecords",
        "useLocalAppReleases",
        "useLocalAppSlugCheck",
        "useLocalAppUsers",
        "useLocalApps",
        "usePauseLocalApp",
        "usePublishLocalApp",
        "usePutLocalAppBinding",
        "useRemoveLocalApp",
        "useRestoreStarterLocalApp",
        "useRevokeLocalAppSession",
        "useRollbackLocalApp",
        "useSaveLocalApp",
        "useScanLocalApp",
        "useUnpublishLocalApp",
        "useUpdateLocalApp",
        "useUpdateLocalAppAccess",
      ],
    },
    {
      relPath: "packages/client/src/marketplace/index.ts",
      load: () => import("../src/marketplace/index"),
      expectedRuntimeExports: [
        "MARKETPLACE_CATEGORIES",
        "createMarketplaceApi",
        "useDeleteMarketplaceListing",
        "useImportMarketplaceBot",
        "useImportMarketplaceSkill",
        "useImportPublicMarketplace",
        "useImportSharedMarketplace",
        "useInstallMarketplaceOperation",
        "useMarketplaceBotPublishPreview",
        "useMarketplaceCatalog",
        "usePublicMarketplace",
        "usePublicMarketplaceItem",
        "usePublishMarketplaceBot",
        "usePublishMarketplaceSkill",
        "usePublishMarketplaceVersion",
        "useReportSharedMarketplace",
        "useSendMarketplaceToFeed",
        "useSetMarketplaceAgentAutoUpdate",
        "useSetMarketplaceSkillAutoUpdate",
        "useShareMarketplace",
        "useSharedMarketplaceItem",
        "useSyncMarketplaceAgent",
        "useSyncMarketplaceOrg",
        "useSyncMarketplaceSkill",
        "useUnshareMarketplace",
      ],
    },
    {
      relPath: "packages/client/src/calibration/index.ts",
      load: () => import("../src/calibration/index"),
      expectedRuntimeExports: [
        "CALIBRATION_AREA_IDS",
        "CALIBRATION_LEVEL_IDS",
        "CALIBRATION_MODE_IDS",
        "CALIBRATION_POLL_MS",
        "calibrationKeys",
        "createCalibrationApi",
        "useMachineCalibration",
      ],
    },
    {
      relPath: "packages/client/src/cli-mcps/index.ts",
      load: () => import("../src/cli-mcps/index"),
      expectedRuntimeExports: [
        "createCliMcpsApi",
        "useAddMachineMcp",
        "useCheckMachineMcps",
        "useMachineMcps",
        "useRemoveMachineMcp",
        "useSyncMachineMcp",
        "useToggleMachineMcp",
        "withToggle",
      ],
    },
  ];

  test("none of the 8 sub-barrels contain wildcard export * statements", () => {
    for (const barrel of barrels) {
      const source = readFileSync(resolve(repoRoot, barrel.relPath), "utf8");
      expect(source).not.toMatch(/\bexport\s+(?:type\s+)?\*\s+from\b/);
    }
  });

  test("all 8 sub-barrels preserve 100% of their runtime exports", async () => {
    for (const barrel of barrels) {
      const mod = await barrel.load();
      const actualKeys = Object.keys(mod).sort();
      const expectedKeys = [...barrel.expectedRuntimeExports].sort();
      expect(actualKeys).toEqual(expectedKeys);
      for (const key of expectedKeys) {
        expect(mod[key]).toBeDefined();
      }
    }
  });
});
