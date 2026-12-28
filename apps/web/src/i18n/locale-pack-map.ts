/**
 * Coarse route-domain packs for deferred primary-locale (`en`, `pt-BR`) namespaces.
 *
 * Keeping this table dependency-free lets both the browser runtime (`locale-packs.ts`) and the Vite build plugin
 * (`vite-json-locales.ts`, typechecked under `tsconfig.node.json`) share the exact same partition without drift.
 * Any namespace not listed explicitly falls into `DEFAULT_LOCALE_PACK` (`"public"`), so newly added namespaces in
 * `packages/i18n` are never dropped or left unreachable.
 */
export const LOCALE_PACKS = ["chat", "agents", "workspace", "admin", "public"] as const;

export type LocalePack = (typeof LOCALE_PACKS)[number];

export type SplitLocaleCode = "en" | "pt-BR";

export const SPLIT_LOCALE_CODES: readonly SplitLocaleCode[] = ["en", "pt-BR"];

export const DEFAULT_LOCALE_PACK: LocalePack = "public";

const PACK_NAMESPACES: Readonly<Record<LocalePack, readonly string[]>> = {
  chat: [
    "actionCard",
    "adminAsk",
    "agent",
    "agentFront",
    "agentGroups",
    "agentPicker",
    "agentSide",
    "agentWork",
    "agora",
    "aiLimit",
    "approval",
    "approvalCover",
    "approvals",
    "approvalsLevel",
    "arrival",
    "artifacts",
    "ask",
    "attachRecall",
    "blocks",
    "budget",
    "captureGuide",
    "carry",
    "channelCategories",
    "channelLead",
    "channelMembers",
    "channelRefs",
    "chat",
    "choices",
    "code",
    "composer",
    "contextMenu",
    "copyCraft",
    "correctionAsk",
    "costlyCard",
    "deleting",
    "deliveryKit",
    "deliveryProof",
    "desktopNotice",
    "dm",
    "dmGuide",
    "edit",
    "emailUndo",
    "emoji",
    "errors",
    "feedback",
    "files",
    "filters",
    "folded",
    "followUps",
    "inlineProposal",
    "instinct",
    "linkErrors",
    "linkPills",
    "liveVoice",
    "macAppOutdated",
    "memory",
    "memoryCard",
    "memoryReview",
    "mentions",
    "messageRefs",
    "newChannel",
    "noAi",
    "noticePrefs",
    "notifications",
    "openOnPhone",
    "origin",
    "outage",
    "palette",
    "personalMode",
    "photo",
    "presence",
    "printPrivacy",
    "promiseCheck",
    "proof",
    "question",
    "queue",
    "reactions",
    "receipts",
    "rewrite",
    "rightHand",
    "rightHandApprovals",
    "ronda",
    "run",
    "runUsage",
    "searchPage",
    "secret",
    "serverOutdated",
    "serverUpdate",
    "share",
    "simpleMode",
    "slashCard",
    "standing",
    "strategyCard",
    "stretchCard",
    "teamMemory",
    "threads",
    "toolReview",
    "usageCard",
    "usageSummary",
    "voice",
    "voiceReview",
    "webPushAsk",
    "work",
  ],
  agents: [
    "agentActions",
    "agentComputer",
    "agentFallback",
    "agentPage",
    "agentProfile",
    "agentSecrets",
    "agentSetup",
    "agentTwins",
    "audience",
    "brain",
    "brakes",
    "browser",
    "builtinTools",
    "calibration",
    "centralTools",
    "cliMcps",
    "commonInstructions",
    "connect",
    "connectFlow",
    "connectors",
    "database",
    "dougCentral",
    "dougTeam",
    "editors",
    "githubApp",
    "hiddenInstructions",
    "houseAi",
    "integrations",
    "mail",
    "models",
    "newAgent",
    "newAgentCard",
    "proactivity",
    "reach",
    "recurrence",
    "routines",
    "routing",
    "scopes",
    "separateOperation",
    "skills",
    "team",
    "teamChecks",
    "teamNow",
    "teamOffice",
    "teamPlan",
    "teamTemplates",
    "teamWeek",
    "toolNames",
    "whoSees",
  ],
  workspace: [
    "agenda",
    "apps",
    "calendar",
    "creativeReview",
    "crm",
    "dashboards",
    "decisionsPage",
    "drive",
    "gallery",
    "impactReview",
    "island",
    "issues",
    "kanban",
    "live",
    "localApps",
    "media",
    "mediaGen",
    "meetings",
    "missions",
    "portal",
    "portalClients",
    "portalHome",
    "projectManagement",
    "proposals",
    "reviewHome",
    "scrollTest",
    "support",
    "taskManager",
    "widgets",
    "wiki",
  ],
  admin: [
    "access",
    "accountDeleting",
    "aiAccounts",
    "aiCockpit",
    "aiGov",
    "aiPanel",
    "appIcon",
    "appearanceAccent",
    "appearancePalette",
    "audit",
    "billing",
    "bugReport",
    "computer",
    "computerSetup",
    "computers",
    "connectAi",
    "crossMachine",
    "deleteAccount",
    "deleteOrg",
    "devArea",
    "devices",
    "fixedIp",
    "governance",
    "invite",
    "invites",
    "jev",
    "keyGuard",
    "limits",
    "look",
    "machines",
    "members",
    "oauthReturn",
    "orgLogo",
    "peopleUsage",
    "permissions",
    "portrait",
    "repos",
    "resetOrg",
    "roles",
    "rolesPage",
    "safety",
    "settings",
    "settingsFinder",
    "storage",
    "timezone",
    "usage",
    "usageCaps",
    "usageQueue",
    "usageViews",
    "vault",
    "wallet",
  ],
  public: [
    "appsDownload",
    "companies",
    "desktop",
    "endpoint",
    "evidence",
    "hosting",
    "install",
    "onboarding",
    "sectorPills",
  ],
};

const NAMESPACE_TO_PACK: Readonly<Record<string, LocalePack>> = (() => {
  const map: Record<string, LocalePack> = {};
  for (const pack of LOCALE_PACKS) {
    for (const ns of PACK_NAMESPACES[pack]) {
      map[ns] = pack;
    }
  }
  return map;
})();

/** Pack owning a top-level rest namespace (unknown namespaces default to `DEFAULT_LOCALE_PACK`). */
export function packForNamespace(namespace: string): LocalePack {
  return NAMESPACE_TO_PACK[namespace] ?? DEFAULT_LOCALE_PACK;
}

/** Pack owning an i18next translation key such as `"chat.send"` or `"translation:settings.title"`. */
export function packForKey(key: string): LocalePack {
  const withoutNs = key.includes(":") ? key.slice(key.indexOf(":") + 1) : key;
  const dot = withoutNs.indexOf(".");
  const top = dot === -1 ? withoutNs : withoutNs.slice(0, dot);
  return packForNamespace(top);
}

/**
 * Coarse locale packs to prefetch for a given browser pathname.
 *
 * Channel/DM/auth routes only need `"chat"`, so switching `#ch1 -> #ch2` never downloads the remaining ~80% of
 * deferred namespaces (onboarding, governance, wiki, live editors, routines, devices, etc.). Unrecognized paths and
 * root `"/"` fall back to all packs so generic callers and unit tests keep full coverage.
 */
export function packsForPathname(pathname: string): readonly LocalePack[] {
  if (/^\/org\/[^/]+\/(?:c|dm|threads|waiting|search|notifications)(?:\/|$)/.test(pathname)) {
    return ["chat"];
  }
  if (
    /^\/(?:login|signup|forgot-password|reset-password|invite|email-undo|authorize|autorizar)(?:\/|$)/.test(pathname)
  ) {
    return ["chat"];
  }
  if (/^\/org\/[^/]+(?:\/home)?\/?$/.test(pathname)) {
    return ["chat", "workspace"];
  }
  if (
    /^\/org\/[^/]+\/(?:agents|routines|tools|team|marketplace|approvals|memory)(?:\/|$)/.test(pathname) ||
    /^\/(?:central|marketplace|conectar|conectando)(?:\/|$)/.test(pathname)
  ) {
    return ["agents", "chat"];
  }
  if (
    /^\/org\/[^/]+\/(?:wiki|portal|kanban|issues|drive|calendar|meetings|widgets|apps|media|review|dashboards|task-manager|video-studio|whatsapp|proposals)(?:\/|$)/.test(
      pathname,
    ) ||
    /^\/(?:p|s|f|local-app)(?:\/|$)/.test(pathname)
  ) {
    return ["workspace", "chat"];
  }
  if (
    /^\/org\/[^/]+\/(?:settings|members|wallet|ai|dev)(?:\/|$)/.test(pathname) ||
    /^\/(?:owner|reportabug|dev)(?:\/|$)/.test(pathname)
  ) {
    return ["admin", "chat"];
  }
  if (
    /^\/(?:onboarding|empresas|download|baixar|desktop|docs|terms|termos|privacy|privacidade|support|suporte|jev-cortesia)(?:\/|$)/.test(
      pathname,
    ) ||
    /^\/org\/[^/]+\/onboarding(?:\/|$)/.test(pathname)
  ) {
    return ["public", "chat"];
  }
  return LOCALE_PACKS;
}

/** Stable virtual module specifier for a split primary-locale pack. */
export function localePackVirtualId(code: SplitLocaleCode, pack: LocalePack): string {
  return `virtual:doug-locale-pack/locale-${code}-${pack}.js`;
}

/** Whether `code` is a split primary locale (`en` or `pt-BR`). */
export function isSplitLocale(code: string): code is SplitLocaleCode {
  return code === "en" || code === "pt-BR";
}
