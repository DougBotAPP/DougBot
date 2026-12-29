import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Executor } from "@dougbot/db";
import * as appsBarrel from "../src/apps";
import * as auditEvidenceBarrel from "../src/audit-evidence";
import { batchById } from "../src/batch-by-id";
import { mayKeepReferences } from "../src/cli-session/references";
import * as dashboardsBarrel from "../src/dashboards";
import { findInFile } from "../src/file-excerpts";
import * as homeWidgetsBarrel from "../src/home-widgets";
import * as integrationsBarrel from "../src/integrations";
import * as localAppsBarrel from "../src/local-apps";
import * as marketplaceBarrel from "../src/marketplace";
import {
  buttonResult,
  navigatorReceipt,
  newForm,
  selectionPending,
  selectionStillOpen,
} from "../src/navigator-receipt";
import { issuePhoneRelayTicket, openPhoneRelay } from "../src/phone-call-relay";
import * as screenBarrel from "../src/screen";
import { madeWhole } from "../src/tools/own-input";
import * as vaultBarrel from "../src/vault";
import * as vaultServiceBarrel from "../src/vault/service";
import * as walletBarrel from "../src/wallet";

const SRC_ROOT = resolve(import.meta.dir, "../src");

const EXPECTED_BARREL_EXPORTS: ReadonlyArray<{
  relPath: string;
  mod: Record<string, unknown>;
  expected: readonly string[];
}> = [
  {
    relPath: "apps/index.ts",
    mod: appsBarrel,
    expected: [
      "ACCESS_TOKEN_PREFIX",
      "APP_LIMITS",
      "APP_MANAGE_TOOL_NAMES",
      "APP_SCOPES",
      "APP_TOOL_NAMES",
      "APP_WRITE_TOOL_NAMES",
      "CURSOR_CALLBACK",
      "DCR_CLIENT_PREFIX",
      "MCP_SESSION_TTL_MS",
      "MCP_STREAM_HEARTBEAT_MS",
      "MCP_STREAM_NOTICE",
      "PERSONAL_TOKEN_PREFIX",
      "REFRESH_TOKEN_PREFIX",
      "SUBSCRIBABLE_URIS",
      "TOKEN_EXPIRY_DAYS",
      "UNTRUSTED_NOTICE",
      "WAIT_MAX_S",
      "appAccessOf",
      "appIdentity",
      "appPrincipal",
      "appScopesFor",
      "appsInstructions",
      "appsUrls",
      "authenticateAppBearer",
      "buildAppsMcpServer",
      "checkSubscribable",
      "cimdClientIdUrl",
      "cleanAppName",
      "cleanUntrusted",
      "closeMcpSession",
      "consentView",
      "createAppsMcpHandler",
      "createMcpEventStream",
      "createPersonalToken",
      "decideConsent",
      "errorResult",
      "exchangeCode",
      "fetchAppDocument",
      "holdWait",
      "isLoopbackUrl",
      "listApps",
      "listed",
      "mayOpenStream",
      "mcpPostShape",
      "mcpRequestHeaders",
      "mcpSessionFor",
      "normalizeResource",
      "openMcpSession",
      "openMcpStreams",
      "openWaits",
      "parseScopes",
      "purgeApps",
      "purgeMcpSessions",
      "queueReceipt",
      "randomBase62",
      "reachableFromInternet",
      "redirectUriAllowed",
      "redirectUriMatches",
      "refreshTokens",
      "registerApp",
      "registerManageTools",
      "resetAppDocumentFailures",
      "resolveApp",
      "revokeAppGrants",
      "revokeGrant",
      "revokeGrantTokens",
      "revokeMemberApps",
      "revokeToken",
      "revokeUserApps",
      "setMcpSubscription",
      "startAuthorization",
      "toolError",
      "toolResult",
      "touchApp",
      "touchGrant",
    ],
  },
  {
    relPath: "audit-evidence/index.ts",
    mod: auditEvidenceBarrel,
    expected: [
      "APPROVAL_RULE_ACTIONS",
      "CONTROLS",
      "DATA_FLOWS_NOTE",
      "EVIDENCE_FILES",
      "EVIDENCE_LIST_MAX",
      "EVIDENCE_MAX_DAYS",
      "EVIDENCE_TRAIL_MAX",
      "GUARDRAIL_HISTORY_ACTIONS",
      "MANIFEST_FILE",
      "NOT_AVAILABLE",
      "SIGNATURE_FILE",
      "UNSIGNED",
      "availableSources",
      "buildEvidencePack",
      "controlLocale",
      "controlsCsv",
      "createEvidenceSources",
      "evidenceRangeProblem",
      "governanceEvidenceSources",
      "monthsOf",
      "signerOf",
      "statementOfApplicability",
    ],
  },
  {
    relPath: "dashboards/index.ts",
    mod: dashboardsBarrel,
    expected: [
      "DASHBOARD_ABOUT_MAX",
      "DASHBOARD_AUDIENCES",
      "DASHBOARD_CHANGED",
      "DASHBOARD_EDIT_POLICIES",
      "DASHBOARD_ERRORS",
      "DASHBOARD_PROPOSAL_WHY_MAX",
      "DASHBOARD_ROLES_MAX",
      "DASHBOARD_TITLE_MAX",
      "DASHBOARD_WIDGET",
      "DEFAULT_HOME_TILES",
      "TYPICAL_REFRESH",
      "UPDATE_WIDGET_TOOL",
      "WIDGET_AGENT_TITLE_MAX",
      "WIDGET_ALERT_CONDITION_MAX",
      "WIDGET_CHANGE_EVENT",
      "WIDGET_CHANGE_MAX",
      "WIDGET_DRAFTS_MAX",
      "WIDGET_DRAFT_TTL_MS",
      "WIDGET_FAILURES",
      "WIDGET_PROMPT_MAX",
      "WIDGET_TITLE_MAX",
      "agentSourceNames",
      "applyWidgetUpdate",
      "askWidgetChange",
      "assertScheduledRoom",
      "audienceMembers",
      "averageRoutineRunCost",
      "confirmWidget",
      "countViewers",
      "createDashboard",
      "createDashboardToolSource",
      "createWidget",
      "dashboardEditRoleIds",
      "dashboardRights",
      "dashboardRoleIds",
      "dashboardSeerSql",
      "dashboardView",
      "dashboardViewerCount",
      "decideDashboardProposal",
      "deleteDashboard",
      "dropMemberDashboards",
      "dropWidgetRoutine",
      "ensureHomeBoard",
      "estimateWidgetCost",
      "getDashboard",
      "getOrCreateHome",
      "getWidget",
      "insertDashboard",
      "insertWidget",
      "listDashboards",
      "listPinnableBlocks",
      "parseWidgetSuggestions",
      "pinMessageAsWidget",
      "pinnedWidgetPrompt",
      "proposeDashboardAudience",
      "publishDashboardChanged",
      "publishWidgetChanged",
      "refreshWidgetNow",
      "removeWidget",
      "requireDashboard",
      "requireReachableAgent",
      "requireWidget",
      "rightHandWidgetsReady",
      "saveDashboardLayout",
      "setDashboardAudience",
      "setDashboardEditors",
      "setHomeDashboard",
      "shareDashboard",
      "sweepWidgetDrafts",
      "syncWidgetRoutine",
      "testWidget",
      "typicalRefreshCost",
      "updateDashboard",
      "updateWidget",
      "viewerOf",
      "widensDashboardAudience",
      "widgetEvent",
      "widgetHistory",
      "widgetRoutineEnded",
      "widgetSuggestions",
      "widgetView",
      "widgetViews",
    ],
  },
  {
    relPath: "home-widgets/index.ts",
    mod: homeWidgetsBarrel,
    expected: [
      "HOME_WIDGET_ERRORS",
      "HOME_WIDGET_LOG",
      "HOME_WIDGET_SCHEDULE_MS",
      "answerHomeWidgetQuestion",
      "askHomeWidget",
      "askHomeWidgetForToken",
      "askHomeWidgetForUser",
      "createHomeWidget",
      "createHomeWidgetInstallation",
      "createHomeWidgetToolSource",
      "deleteHomeWidget",
      "getHomeWidget",
      "getHomeWidgetSnapshotForUser",
      "getPublicWidgetState",
      "homeWidgetScheduleMs",
      "listHomeWidgets",
      "refreshHomeWidgetData",
      "removeHomeWidgetInstallation",
      "rotateHomeWidgetInstallationToken",
      "runHomeWidgetAction",
      "runHomeWidgetActionForToken",
      "runHomeWidgetActionForUser",
      "runHomeWidgetRoutines",
      "setHomeWidgetInstallationPaused",
      "setHomeWidgetPermission",
      "setHomeWidgetRoutinePaused",
      "snapshotForToken",
      "syncHomeWidgetState",
      "syncHomeWidgetStateForUser",
      "syncStateForToken",
      "updateHomeWidgetSpec",
    ],
  },
  {
    relPath: "integrations/index.ts",
    mod: integrationsBarrel,
    expected: [
      "INTEGRATION_DELIVERY_ATTEMPTS",
      "INTEGRATION_DELIVERY_JOB",
      "INTEGRATION_LIMITS",
      "INTEGRATION_RATE",
      "INTEGRATION_TOKEN_PREFIX",
      "INTEGRATION_TOOL_NAMES",
      "appAuthorOf",
      "appChannels",
      "appMessageById",
      "assertAppMayWork",
      "authenticateIntegrationApp",
      "authorIdOf",
      "buildIntegrationMcpServer",
      "cleanName",
      "consumeIntegration",
      "consumeIntegrationCall",
      "createIntegrationApp",
      "deleteIntegrationApp",
      "deliverToApp",
      "isIntegrationBearer",
      "isIntegrationPrincipal",
      "listIntegrationApps",
      "postAsApp",
      "readAsApp",
      "revokeIntegrationToken",
      "rotateIntegrationToken",
      "rotateWebhookSecret",
      "signWebhook",
      "updateIntegrationApp",
      "webhookSecretOf",
    ],
  },
  {
    relPath: "local-apps/index.ts",
    mod: localAppsBarrel,
    expected: [
      "APP_CODES_PER_ORG_DAY",
      "APP_SCANNER_VERSION",
      "APP_SSO_CODE_MS",
      "DOUGBOT_APPS_SDK_MANUAL",
      "LOCAL_APPS_MAX",
      "LOCAL_APP_HTML_MAX_BYTES",
      "LOCAL_APP_ID",
      "LOCAL_APP_NAME_MAX",
      "LOCAL_APP_STATE_BYTES",
      "LOCAL_APP_STATE_KEYS_MAX",
      "LOCAL_APP_USES_MAX",
      "LOCAL_APP_VERSIONS",
      "RESERVED_SLUGS",
      "RPC_ARGS_MAX_BYTES",
      "RPC_PER_APP_PER_MIN",
      "RPC_PER_CONNECTOR_PER_MIN",
      "RPC_RESULT_MAX_BYTES",
      "RPC_TIMEOUT_MS",
      "STARTER_APPS",
      "acceptAppInviteToken",
      "aggregateAppRecords",
      "appEmail",
      "appHtmlHash",
      "appRecordsTopic",
      "appReleaseView",
      "appValueHoldsSecret",
      "canPublishLocalApp",
      "checkSlugAvailability",
      "classifyToolForRpc",
      "createAppBinding",
      "createAppInvite",
      "createAppRecord",
      "createLocalAppsToolSource",
      "deleteAppRecord",
      "emitAppEvent",
      "endAppSession",
      "ensureStarterApps",
      "extractArtifactPage",
      "fitResult",
      "getAppRecord",
      "getAppSite",
      "getLocalApp",
      "getLocalAppDocument",
      "hostedAppHtml",
      "isStarterAppId",
      "isValidSlug",
      "listAppBindings",
      "listAppCollections",
      "listAppErrors",
      "listAppRecords",
      "listAppReleases",
      "listAppUsers",
      "listApps",
      "listLocalApps",
      "loadHostedApp",
      "mintAppSsoCode",
      "newLocalAppId",
      "normalizeAppSlug",
      "normalizeLocalAppName",
      "opensToGuests",
      "parseDeclaredConnectorUses",
      "parseUsesFromHtml",
      "processAppEventJob",
      "pruneRevisions",
      "publishAppRelease",
      "recordAppError",
      "redeemAppSsoCode",
      "removeLocalApp",
      "requestAppEmailOtp",
      "requireAppPublisher",
      "requireVisibleApp",
      "reserveSlug",
      "resolveAppSession",
      "restoreStarterLocalApp",
      "revokeAppSession",
      "rollbackAppRelease",
      "runLocalAppRpc",
      "saveLocalApp",
      "scanApp",
      "scanAppDlpText",
      "setAppSitePaused",
      "setAppSuspended",
      "syncAppCollections",
      "syncLocalAppFromArtifact",
      "syncLocalAppInTransaction",
      "takesExternals",
      "triggerAppAgent",
      "unpublishApp",
      "updateAppAccess",
      "updateAppRecord",
      "updateLocalApp",
      "validateAppManifest",
      "validateUses",
      "verifyAppEmailOtp",
      "versionManifest",
      "withoutPlainBasic",
      "writeAppRecordsFromAgent",
    ],
  },
  {
    relPath: "marketplace/index.ts",
    mod: marketplaceBarrel,
    expected: [
      "ALLOWED_KNOWLEDGE_KINDS",
      "CURATED_ITEM_VERSION",
      "DOUGBOT_FEED_PUBLIC_KEY",
      "FEED_LIMITS",
      "FEED_PENDING_MAX",
      "FEED_READ_EVERY_MS",
      "FEED_RETRY_MS",
      "FeedError",
      "KNOWLEDGE_MODIFIED_SENTINEL",
      "MARKETPLACE_CATEGORIES",
      "MARKETPLACE_FEED_FORMAT",
      "MARKETPLACE_FEED_PATH",
      "MARKETPLACE_FEED_SUBMIT_JOB",
      "MARKETPLACE_SKILL_PARTS",
      "MARKETPLACE_SYNC_LISTING_JOB",
      "OPERATION_PROJECT_MAX",
      "PREVIEW_CHARS",
      "PROJECT_SLUG_MAX",
      "PUBLIC_ITEM_ID",
      "PUBLISH_BOT_TO_MARKETPLACE_TOOL",
      "PUBLISH_SKILL_TO_MARKETPLACE_TOOL",
      "SHARE_ID_PATTERN",
      "UUID_RE",
      "approveFeedSubmission",
      "botReleaseHash",
      "botReleaseValues",
      "buildFeedBody",
      "builtinBotId",
      "builtinOperationId",
      "builtinSkillId",
      "catalogForLocale",
      "checkFeedContent",
      "collectPublishableBotSnapshot",
      "createMarketplaceToolSource",
      "currentTrackedKnowledgeValue",
      "defaultAuthorName",
      "deleteMarketplaceListing",
      "evaluateBotOrigin",
      "evaluateSkillOrigin",
      "feedIdFromKey",
      "feedItemKey",
      "feedKeyHash",
      "feedKeyId",
      "feedLinkBody",
      "feedReadSoon",
      "feedRevision",
      "feedSubmissionStatus",
      "fetchSharedFeedItem",
      "followedListing",
      "importMarketplaceBot",
      "importMarketplaceSkill",
      "importSharedMarketplaceItem",
      "installMarketplaceOperation",
      "isBotPayload",
      "isSkillPayload",
      "itemPartsOf",
      "keepSharedFeedItem",
      "latestBotFromFeed",
      "latestBotFromListing",
      "latestSkillFromFeed",
      "latestSkillFromListing",
      "listFeedItems",
      "listFeedSubmissions",
      "listMarketplaceCatalog",
      "listingItemId",
      "listingSummary",
      "locallyEdited",
      "marketplaceOriginForAgent",
      "marketplaceOriginForAgents",
      "marketplaceOriginForSkill",
      "marketplaceOriginForSkills",
      "newShareId",
      "normalizeBundledSkills",
      "normalizeCatalogLocale",
      "normalizeCategory",
      "normalizeKnowledge",
      "normalizeTags",
      "normalizeWrittenKnowledge",
      "openFeed",
      "openFeedLink",
      "openSigned",
      "operationPlaybook",
      "pair",
      "partHash",
      "previewBotPublish",
      "previewOf",
      "previewText",
      "projectSlug",
      "publicMarketplaceCatalog",
      "publicMarketplaceItem",
      "publishBotToMarketplace",
      "publishMarketplaceListingVersion",
      "publishSkillToMarketplace",
      "publisherChanged",
      "reachableListing",
      "receiveFeedSubmission",
      "refreshMarketplaceFeed",
      "refreshSharedFeedItems",
      "rejectFeedSubmission",
      "releaseHashOf",
      "reportFeedItem",
      "reportSharedFeedItem",
      "reportSharedItem",
      "resolveLatestBotForStamp",
      "resolveLatestSkillForStamp",
      "runMarketplaceFeedItemSync",
      "runMarketplaceListingSync",
      "setFeedItemState",
      "setMarketplaceAgentAutoUpdate",
      "setMarketplaceSkillAutoUpdate",
      "shareAddress",
      "shareMarketplaceListing",
      "shareMarketplaceSource",
      "shareUrl",
      "sharedMarketplaceItem",
      "signBody",
      "signFeed",
      "signFeedLink",
      "skillReleaseHash",
      "skillReleaseValues",
      "submitListingToFeed",
      "syncMarketplaceAgent",
      "syncMarketplaceSkill",
      "syncOrgMarketplaceInstalls",
      "takesRelease",
      "unshareMarketplaceListing",
      "validatePublishAuthor",
      "withdrawOwnFeedItem",
      "withdrawSharedFeedItem",
    ],
  },
  {
    relPath: "screen/index.ts",
    mod: screenBarrel,
    expected: [
      "CONTACT_LOOKUP_MS",
      "COSTLY_PICK_AT",
      "EXPECT_GRACE_MS",
      "FRESH_LOOK_MS",
      "KNOWN_LOOK_MS",
      "LANDED_ELSEWHERE",
      "MAX_CODE_BOXES",
      "MAX_WAIT_MS",
      "PICK_AT",
      "SCREEN_NOUN",
      "TRUE_AT",
      "actsBeforeOpening",
      "checkCondition",
      "clipLines",
      "contactReportText",
      "createLookMemory",
      "createTargetCache",
      "describeElement",
      "describeScreen",
      "diffObservations",
      "findDismiss",
      "findInPage",
      "formatPlanReport",
      "landedElsewhere",
      "locateOnImage",
      "normalizeWords",
      "observeSnapshot",
      "pageKey",
      "resolveTarget",
      "runPlan",
      "screenDigest",
      "screenOverview",
      "screenRef",
      "screenStepOf",
      "screenText",
      "stepLabel",
      "targetKey",
    ],
  },
  {
    relPath: "vault/index.ts",
    mod: vaultBarrel,
    expected: [
      "CONTACT_FIELDS",
      "FORM_FIELDS",
      "FORM_FIELD_WORDS",
      "MAX_FIELDS_PER_DETAIL",
      "VAULT_CONTACT_HINT",
      "VAULT_ITEM_KINDS",
      "VAULT_LIMITS",
      "VAULT_MAX_ITEMS",
      "VAULT_MAX_KEYS",
      "VAULT_SYNC_EVERY_MS",
      "VAULT_SYNC_JOB",
      "VAULT_USE_ACTIONS",
      "VaultRefusal",
      "asksForContactDetails",
      "checkVaultLogin",
      "connectVaultSource",
      "contactForPlan",
      "contactOutcome",
      "contactRewrites",
      "contactValue",
      "createVaultItem",
      "deleteVaultConnection",
      "deleteVaultItem",
      "deleteVaultItemByAgent",
      "enqueueVaultSyncs",
      "fillOrder",
      "formFieldOf",
      "formInputs",
      "getVaultItem",
      "holdForVaultContact",
      "holdForVaultSecret",
      "importVaultCsv",
      "importVaultKeys",
      "listUnreachedConnections",
      "listUsableVault",
      "listVault",
      "listVaultPlaces",
      "maySeeVault",
      "moveVaultItem",
      "nationalPhone",
      "optionFor",
      "planContactForm",
      "recordVaultUse",
      "releaseVaultKeys",
      "releaseVaultLogin",
      "restoreMadePassword",
      "runHasVaultContact",
      "runVaultSync",
      "saveMadePassword",
      "saveSecretRequestToVault",
      "saveVaultItemByAgent",
      "savedVaultItemForRequest",
      "sensitiveLabel",
      "startsLookup",
      "stillHolds",
      "syncVaultConnection",
      "undoneText",
      "updateVaultConnection",
      "updateVaultItem",
      "usableVaultSecretsOf",
      "validateSecretRequestVaultSave",
      "vaultContactForRun",
      "vaultItemName",
      "vaultNow",
      "vaultPersonOfRun",
      "vaultPlaceName",
      "vaultRefusalOutput",
      "withTraits",
    ],
  },
  {
    relPath: "vault/service.ts",
    mod: vaultServiceBarrel,
    expected: [
      "CONTACT_FIELDS",
      "VAULT_ITEM_KINDS",
      "VAULT_LIMITS",
      "VAULT_MAX_ITEMS",
      "VAULT_USE_ACTIONS",
      "vaultNow",
    ],
  },
  {
    relPath: "wallet/index.ts",
    mod: walletBarrel,
    expected: [
      "BALANCE_STALE_MS",
      "WALLET_CREDITS_GROUP",
      "WALLET_DEFAULT_PRICING",
      "WALLET_LOW_CREDITS",
      "WALLET_RELAY_LIMITS",
      "WALLET_RELAY_UNUSED_MS",
      "WALLET_RELAY_UNUSED_QUIET_MS",
      "WALLET_SERVICES",
      "authenticateWalletRelay",
      "createDougWallet",
      "createWalletAlerts",
      "createWalletCharges",
      "creditsAt",
      "forgetUnusedWalletRelayRegistrations",
      "isUuid",
      "isWalletService",
      "noteCraftUnlock",
      "noteWalletLevel",
      "noteWalletRecovery",
      "noteWalletRelayWorkspace",
      "reattachWalletRelay",
      "reclaimByHand",
      "reclaimWalletRelayCredits",
      "refusedForGood",
      "registerWalletRelay",
      "relayPassthrough",
      "relayWalletKey",
      "resweepReclaimedCredits",
      "setWalletRelayBlocked",
      "setWalletService",
      "usedEarlierAt",
      "walletHistory",
      "walletKeyId",
      "walletLevel",
      "walletRecoveryKey",
      "walletRelayCredentials",
      "walletRelayInstallationFacts",
      "walletRelayRequestAllowed",
      "walletView",
    ],
  },
];

describe("11 engine sub-barrels: zero export * and 100% runtime export parity", () => {
  for (const { relPath, mod, expected } of EXPECTED_BARREL_EXPORTS) {
    test(`${relPath} has no export * and preserves every runtime export`, () => {
      const source = readFileSync(resolve(SRC_ROOT, relPath), "utf8");
      expect(source).not.toMatch(/^\s*export\s+\*/m);
      expect(Object.keys(mod).sort()).toEqual([...expected].sort());
    });
  }
});

describe("file-excerpts: lazy quote check, bounded row slicing, and exactRows parity", () => {
  test("preserves plain vs quoted CSV semantics even when a quote appears far after a match or before start", () => {
    const plain = "Lote,Cidade\nLT-100,Recife\nLT-1000,Salvador";
    const plainHit = findInFile(plain, "LT-100", 0, { csv: true });
    expect(plainHit.shown).toStartWith("[Whole code matches in CSV]");
    expect(plainHit.shown).toContain("Lote=LT-100 | Cidade=Recife");
    expect(plainHit.shown).not.toContain("LT-1000");

    // Quote at the very end disables plain-CSV whole-code mode and row clamping, matching literal substrings.
    const quotedAtEnd = `${plain}\nLT-200,"Nota com aspas"`;
    const quotedHit = findInFile(quotedAtEnd, "LT-100", 0, { csv: true });
    expect(quotedHit.shown).toStartWith("[Excerpts from available text]");
    expect(quotedHit.shown).toContain("LT-1000");
    expect(quotedHit.shown).not.toContain("[Exact rows");

    // Header-prefixed csvCode also respects quotes anywhere in the file.
    const prefixedPlain = findInFile(plain, "Lote LT-100", 0, { csv: true });
    expect(prefixedPlain.shown).toContain("Lote=LT-100 | Cidade=Recife");
    const prefixedQuoted = findInFile(quotedAtEnd, "Lote LT-100", 0, { csv: true });
    expect(prefixedQuoted.shown).toContain("No match");
  });

  test("handles match at offset 0 and single-line CSV with no newlines without corrupting offsets", () => {
    const atZero = findInFile("AB-123,Recife\nAB-456,Manaus", "AB-123", 0, { csv: true });
    expect(atZero.shown).toContain("[offset 0]\nAB-123,Recife");

    const singleLine = `ID,Val,${"x,".repeat(400)}TARGET_TOKEN,${"y,".repeat(400)}`;
    const singleHit = findInFile(singleLine, "TARGET_TOKEN", 0, { csv: true });
    expect(singleHit.shown).toContain("TARGET_TOKEN");
    expect(singleHit.shown).not.toContain("[Exact rows");

    const miss = findInFile("ID,Cidade\nAB-123,Recife", "nao-existe", 0, { csv: true });
    expect(miss.shown).toContain("No match");
  });

  test("exactRows rejects embedded carriage returns and matches case-insensitively across multiple rows", () => {
    const crlf = "ID,Cidade\r\nAA-100,Recife\r\nAA-100,Belém";
    const ok = findInFile(crlf, "aa-100", 0, { csv: true });
    expect(ok.shown).toContain("[Exact rows by first column]\nID=AA-100 | Cidade=Recife\nID=AA-100 | Cidade=Belém");

    const embeddedCr = "ID,Cidade\nAA-100,Re\rcife";
    const rejected = findInFile(embeddedCr, "AA-100", 0, { csv: true });
    expect(rejected.shown).not.toContain("[Exact rows");
  });
});

describe("batch-by-id: key isolation and coalescing parity", () => {
  test("coalesces same (orgId, id) within a microtask and isolates distinct pairs, executors, and transactions", async () => {
    const dispatched: Array<{ orgId: string; id: string; items: number[] }> = [];
    const batch = batchById<number, number>(async (_db, orgId, id, items) => {
      dispatched.push({ orgId, id, items: [...items] });
      return items.reduce((a, b) => a + b, 0);
    });

    const dbA = {} as Executor;
    const dbB = {} as Executor;
    const txDb = { rollback: () => {} } as unknown as Executor;

    const [r1, r2, r3, r4, r5, rTx1, rTx2] = await Promise.all([
      batch(dbA, "org-1", "run-1", 1, 2),
      batch(dbA, "org-1", "run-1", 3),
      batch(dbA, "org-1", "run-2", 10),
      batch(dbA, "org-2", "run-1", 20),
      batch(dbB, "org-1", "run-1", 30),
      batch(txDb, "org-1", "run-1", 100),
      batch(txDb, "org-1", "run-1", 200),
    ]);

    expect([r1, r2, r3, r4, r5, rTx1, rTx2]).toEqual([6, 6, 10, 20, 30, 100, 200]);
    expect(dispatched).toEqual([
      { orgId: "org-1", id: "run-1", items: [100] },
      { orgId: "org-1", id: "run-1", items: [200] },
      { orgId: "org-1", id: "run-1", items: [1, 2, 3] },
      { orgId: "org-1", id: "run-2", items: [10] },
      { orgId: "org-2", id: "run-1", items: [20] },
      { orgId: "org-1", id: "run-1", items: [30] },
    ]);

    // Subsequent call after microtask flush starts a fresh batch.
    const next = await batch(dbA, "org-1", "run-1", 42);
    expect(next).toBe(42);
  });
});

describe("cli-session/references: mayKeepReferences small and large Set parity", () => {
  const fakeDb = {} as Executor;

  test("handles empty lists, undefined current, missing rules, and large reverse-ordered rule/wiki sets", async () => {
    let readerCalls = 0;
    const reader = async () => {
      readerCalls++;
      return null;
    };

    expect(await mayKeepReferences(fakeDb, "org-1", { rules: [], wiki: [] }, undefined, reader)).toBe(true);
    expect(await mayKeepReferences(fakeDb, "org-1", { rules: ["r1"], wiki: [] }, undefined, reader)).toBe(false);
    expect(
      await mayKeepReferences(
        fakeDb,
        "org-1",
        { rules: ["r1", "r2"], wiki: ["w1"] },
        { rules: ["r2", "r1"], wiki: ["w1"] },
        reader,
      ),
    ).toBe(true);
    expect(
      await mayKeepReferences(fakeDb, "org-1", { rules: ["r1", "r2"], wiki: [] }, { rules: ["r1"], wiki: [] }, reader),
    ).toBe(false);
    expect(readerCalls).toBe(0);

    // Above Set threshold (> 16): all rules & wiki kept in reversed order skips DB/reader entirely.
    const manyRules = Array.from({ length: 120 }, (_, i) => `rule-${i}`);
    const manyWiki = Array.from({ length: 120 }, (_, i) => `wiki-${i}`);
    expect(
      await mayKeepReferences(
        fakeDb,
        "org-1",
        { rules: manyRules, wiki: manyWiki },
        { rules: [...manyRules].reverse(), wiki: [...manyWiki].reverse() },
        reader,
      ),
    ).toBe(true);
    expect(readerCalls).toBe(0);

    // Above Set threshold with one missing rule returns false without calling reader.
    expect(
      await mayKeepReferences(
        fakeDb,
        "org-1",
        { rules: manyRules, wiki: manyWiki },
        { rules: manyRules.slice(1), wiki: manyWiki },
        reader,
      ),
    ).toBe(false);
    expect(readerCalls).toBe(0);

    // Missing wiki page invokes reader() and returns false when reader returns null.
    expect(
      await mayKeepReferences(
        fakeDb,
        "org-1",
        { rules: manyRules, wiki: manyWiki },
        { rules: manyRules, wiki: manyWiki.slice(1) },
        reader,
      ),
    ).toBe(false);
    expect(readerCalls).toBe(1);
  });
});

describe("phone-call-relay: linear PCM buffer drain and mid-drain shutdown/error safety", () => {
  const noopClient = { text() {}, binary() {}, close() {} };

  test("drains up to 64 queued frames in exact FIFO order and drops excess before open", () => {
    const { ticket } = issuePhoneRelayTicket({
      callId: "c-fifo",
      orgId: "o-1",
      userId: "u-1",
      upstreamUrl: "wss://voice.example.com/call/1",
      upstreamToken: "secret",
      sampleRate: 16000,
    });
    const sent: Array<string | Uint8Array> = [];
    let openCb: (() => void) | undefined;
    const relay = openPhoneRelay(ticket, noopClient, {
      openSocket: (_url, _token, cbs) => {
        openCb = cbs.open;
        return { send: (data) => sent.push(data), close: () => {} };
      },
    });
    expect(relay).not.toBeNull();
    for (let i = 0; i < 70; i++) relay?.message(new Uint8Array([i]));
    expect(sent).toHaveLength(0);
    openCb?.();
    expect(sent).toHaveLength(64);
    expect(sent.map((frame) => (frame as Uint8Array)[0])).toEqual(Array.from({ length: 64 }, (_, i) => i));
    relay?.message("post-open");
    expect(sent.at(-1)).toBe("post-open");
    relay?.close();
  });

  test("stops draining immediately if upstream closes synchronously mid-drain", () => {
    const { ticket } = issuePhoneRelayTicket({
      callId: "c-mid-close",
      orgId: "o-1",
      userId: "u-1",
      upstreamUrl: "wss://voice.example.com/call/2",
      upstreamToken: "secret",
      sampleRate: 16000,
    });
    const sent: string[] = [];
    let closedClient = false;
    let openCb: (() => void) | undefined;
    const relay = openPhoneRelay(
      ticket,
      {
        text() {},
        binary() {},
        close() {
          closedClient = true;
        },
      },
      {
        openSocket: (_url, _token, cbs) => {
          openCb = cbs.open;
          return {
            send: (data) => {
              sent.push(String(data));
              if (sent.length === 2) cbs.close(1000, "done");
            },
            close: () => {},
          };
        },
      },
    );
    relay?.message("f1");
    relay?.message("f2");
    relay?.message("f3");
    relay?.message("f4");
    openCb?.();
    expect(sent).toEqual(["f1", "f2"]);
    expect(closedClient).toBe(true);
  });

  test("clears queued buffer even if upstream.send throws mid-drain", () => {
    const { ticket } = issuePhoneRelayTicket({
      callId: "c-throw",
      orgId: "o-1",
      userId: "u-1",
      upstreamUrl: "wss://voice.example.com/call/3",
      upstreamToken: "secret",
      sampleRate: 16000,
    });
    let attempts = 0;
    let openCb: (() => void) | undefined;
    const relay = openPhoneRelay(ticket, noopClient, {
      openSocket: (_url, _token, cbs) => {
        openCb = cbs.open;
        return {
          send: () => {
            attempts++;
            if (attempts === 1) throw new Error("socket boom");
          },
          close: () => {},
        };
      },
    });
    relay?.message("a");
    relay?.message("b");
    expect(() => openCb?.()).toThrow("socket boom");
    // Re-invoking open after throw does not replay stale queued frames.
    expect(() => openCb?.()).not.toThrow();
    expect(attempts).toBe(1);
    relay?.close();
  });
});

describe("tools/own-input: single-pass withoutExtras and snake option/filter partitioning", () => {
  const listingTool = {
    name: "portal_board",
    inputSchema: {
      type: "object",
      properties: {
        client: { type: "string" },
        cards: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
  };

  test("partitions mixed options and filters in exact order while preserving reading fields", () => {
    const input: Record<string, unknown> = {
      client: "aurora",
      includeDrafts: true,
      query: "reels",
      sortBy: "date",
      status: "open",
      includeArchived: false,
    };
    const res = madeWhole(listingTool, true, input);
    expect(res).toEqual({
      input: { client: "aurora" },
      said: [
        "portal_board has no `includeDrafts`, `sortBy`, `includeArchived`: left out.",
        "portal_board has no `query`, `status`, so what follows is NOT filtered by it. It takes `client`, `cards`.",
      ],
    });
  });

  test("accepts non-empty array as reading selector, rejects empty array or unknown extra key", () => {
    expect(madeWhole(listingTool, true, { cards: ["c-1"], tag: "vip" })?.input).toEqual({ cards: ["c-1"] });
    expect(madeWhole(listingTool, true, { cards: [], tag: "vip" })).toBeNull();
    expect(madeWhole(listingTool, true, { client: "aurora", includeDrafts: true, unknownField: 1 })).toBeNull();
  });

  test("handles large mixed option/filter inputs preserving exact order", () => {
    const input: Record<string, unknown> = { client: "aurora", query: "q1", status: "open" };
    for (let i = 0; i < 120; i++) input[`includeCol${i}`] = true;
    const res = madeWhole(listingTool, true, input);
    expect(res?.input).toEqual({ client: "aurora" });
    expect(res?.said).toHaveLength(2);
    expect(res?.said[0]).toContain("`includeCol0`");
    expect(res?.said[0]).toContain("`includeCol119`");
    expect(res?.said[1]).toContain("`query`, `status`");
  });
});

describe("navigator-receipt: streaming message checks, single-pass newForm, and selectionPending", () => {
  const makeObs = (
    lines: string[],
    elements: Array<{ ref: string; role: string; name: string; line: string }> = [],
  ): screenBarrel.ScreenObservation => ({
    url: "https://app.example.com/settings",
    title: "Settings",
    lines,
    elements: elements.map((el, index) => ({ ...el, context: [], index })),
    at: 0,
  });

  test("buttonResult matches only new button-prefixed status/statictext lines", () => {
    const button = { ref: "e1", role: "button", name: "Save", line: '- button "Save" [ref=e1]' };
    const before = makeObs(['- statictext: "Save: Old value"'], [button]);
    const same = makeObs(['- statictext: "Save: Old value"'], [button]);
    const updated = makeObs(['- status [ref=e9]: "Save: Stored ok"', '- statictext: "Save: Old value"'], [button]);
    const emptyVal = makeObs(['- status: "Save:   "'], [button]);

    expect(buttonResult(before, same, button)).toBe(false);
    expect(buttonResult(before, updated, button)).toBe(true);
    expect(buttonResult(before, emptyVal, button)).toBe(false);
    expect(buttonResult(null, updated, button)).toBe(false);
  });

  test("newForm detects field + button in either order and rejects incomplete forms", () => {
    expect(newForm(['- textbox "Email" [ref=e1]', '- button "Send" [ref=e2]'])).toBe(true);
    expect(newForm(['- button "Send" [ref=e2]', '  - radio "Weekly" [ref=e1]'])).toBe(true);
    expect(newForm(['- textbox "Email" [ref=e1]', '- statictext: "Info"'])).toBe(false);
    expect(newForm(['- button "Send" [ref=e2]', '- statictext: "Info"'])).toBe(false);
    expect(newForm([])).toBe(false);
  });

  test("selectionStillOpen rejects as soon as a new message appears on page", () => {
    const radio = { ref: "e1", role: "radio", name: "Monthly", line: '- radio "Monthly" [ref=e1]' };
    const button = { ref: "e2", role: "button", name: "Confirm", line: '- button "Confirm" [ref=e2]' };
    const before = makeObs(['- statictext: "Current plan"'], [radio, button]);
    const unchanged = makeObs(['- statictext: "Current plan"'], [radio, button]);
    const withNewMsg = makeObs(['- statictext: "Current plan"', '- status: "Plan updated"'], [radio, button]);

    expect(selectionStillOpen([radio.line, button.line], before, unchanged, "e1")).toBe(true);
    expect(selectionStillOpen([radio.line, button.line], before, withNewMsg, "e1")).toBe(false);
  });

  test("selectionPending hoists task lowercasing, enforces 40-option cap, and forwards exact options to judge", async () => {
    let seenState: unknown;
    const jevJudge = {
      name: "jev",
      ask: async (req: { state: unknown }) => {
        seenState = req.state;
        return { pending: { noul: 0.95 } };
      },
    } as unknown as Parameters<typeof selectionPending>[0]["judge"];

    const ok = await selectionPending({
      task: "Switch billing plan to ANNUAL PRO",
      judge: jevJudge,
      orgId: "o1",
      agentId: "a1",
      runId: "r1",
      added: ['- option "Monthly" [selected]', '- option "Annual Pro"'],
    });
    expect(ok).toBe(true);
    expect(seenState).toEqual({
      task: "Switch billing plan to ANNUAL PRO",
      options: [
        { name: "Monthly", selected: true },
        { name: "Annual Pro", selected: false },
      ],
    });

    // 41 options exceeds the 40 cap and short-circuits before calling judge.
    seenState = undefined;
    const tooMany = Array.from({ length: 41 }, (_, i) =>
      i === 0 ? '- option "Monthly" [selected]' : `- option "Plan ${i}"`,
    );
    expect(
      await selectionPending({
        task: "Switch to Plan 1",
        judge: jevJudge,
        orgId: "o1",
        agentId: "a1",
        runId: "r1",
        added: tooMany,
      }),
    ).toBe(false);
    expect(seenState).toBeUndefined();
  });

  test("navigatorReceipt deduplicates repeated unseen messages and rejects >= 2 distinct unseen messages", async () => {
    const jevJudge = {
      name: "jev",
      ask: async () => ({
        complete: { noul: 0.95 },
        pending: { noul: 0.05 },
        needsAnswer: { noul: 0.02 },
      }),
    } as unknown as Parameters<typeof navigatorReceipt>[0]["judge"];

    const prior = makeObs(['- statictext: "Order 42 draft"']);
    const before = makeObs(['- statictext: "Order 42 draft"', '- statictext: "Ready"']);
    const afterDup = makeObs([
      '- statictext: "Order 42 draft"',
      '- status: "Order 42 saved"',
      '- statictext: "Order 42 saved"',
    ]);
    const afterTwo = makeObs([
      '- statictext: "Order 42 draft"',
      '- status: "Order 42 saved"',
      '- status: "Email sent"',
    ]);

    expect(
      await navigatorReceipt({
        task: "Save order 42",
        judge: jevJudge,
        orgId: "o1",
        agentId: "a1",
        runId: "r1",
        prior,
        before,
        after: afterDup,
      }),
    ).toBe("Order 42 saved");

    expect(
      await navigatorReceipt({
        task: "Save order 42",
        judge: jevJudge,
        orgId: "o1",
        agentId: "a1",
        runId: "r1",
        prior,
        before,
        after: afterTwo,
      }),
    ).toBeNull();
  });
});
