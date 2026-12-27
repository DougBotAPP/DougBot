import type { AuthConfig, OrgSummary } from "@dougbot/client";
import { selfHosted } from "@dougbot/client/lib/about";
import { simpleModeOf } from "@dougbot/client/lib/chat-look";
import { can, makesAgents } from "@dougbot/client/lib/permissions";
import { isSolo, settingsSectionNameKey } from "@dougbot/client/lib/personal-view";
import { settingsNav } from "@dougbot/client/lib/settings-nav";
import { showsAdvanced } from "@dougbot/client/lib/simple-mode";
import { isPersonal, modeKey } from "@dougbot/client/lib/workspace-mode";
import type { IconName } from "@dougbot/ui";
import { fold } from "@dougbot/ui/search";
import type { TFunction } from "i18next";
import type { GovernanceTab } from "@/components/governance/GovernanceSection";
import { picksAppIcon } from "@/lib/app-icon";
import { inDesktopApp } from "@/lib/desktop-env";
import {
  SETTINGS_SECTIONS,
  type SettingsSection,
  settingsEntryName,
  settingsNavEntry,
  settingsParts,
  settingsShort,
} from "./settings-sections";

/*
 * What the settings hold, for their search and ⌘K: every section with who opens it (`SETTINGS_SECTIONS`) and the
 * settings inside. Apart from the page, as the sections are, so the shell reads it without loading the settings.
 *
 * A setting is on the real screen: `anchor` is a `data-setting` or an `id` there, and `settings-finder.test.tsx`
 * renders every section and fails when one is missing or named otherwise. A new row or card in the settings gets a line
 * here, and its everyday words in `settingsFinder.terms` (packages/i18n/src/settings-finder.ts).
 */

/** What only the server's answers say about a card being there. Left out (⌘K, still loading), it isn't offered. */
export interface SettingsFacts {
  /** The installation's owner, who has the usage report's switch. */
  telemetry?: boolean;
  /** The provider keys' card shows (with plans alone it doesn't). */
  keys?: boolean;
  /** The workspace pays per use: its spend and default budget show. */
  usesApi?: boolean;
  /** The server lets who configures the workspace turn Gestão off. */
  projectManagement?: boolean;
  houseAi?: boolean;
  fixedIp?: boolean;
  /** The installation's owner, who has Jev's key. */
  jev?: boolean;
}

interface Where {
  org: OrgSummary;
  server: AuthConfig | undefined;
  /** How many other people are members; undefined while that loads. */
  others: number | undefined;
  hasPassword?: boolean;
  facts: SettingsFacts;
}

interface Setting {
  section: SettingsSection | ((where: Where) => SettingsSection);
  /** Its `data-setting`, or its `id`, on screen. */
  anchor: string;
  /** Governança: the tab that has it. */
  tab?: GovernanceTab;
  /** The words the screen names it by. */
  title: (t: TFunction, where: Where) => string;
  /** Who gets it, past who opens the section: the very condition the screen draws it under. */
  when?: (where: Where) => boolean;
}

const team = ({ org }: Where) => !isPersonal(org);
const configures = ({ org }: Where) => can(org, "configure");
/** A server from before these choices sends none, and shows no row for them. */
const hasPrefs = ({ org }: Where) => org.chatPrefs !== undefined;
const chatRows = (w: Where) => hasPrefs(w) && !showsAdvanced(w.org);
const billsPerUse = ({ org, facts }: Where) => facts.usesApi === true && can(org, "view_usage");

export const SETTINGS = {
  // Geral.
  simpleMode: {
    section: ({ org }) => (!isPersonal(org) ? "start" : can(org, "configure") ? "general" : "account"),
    anchor: "simple-mode",
    title: (t) => t("places.settings.simpleMode"),
    when: hasPrefs,
  },
  palette: {
    section: "start",
    anchor: "start-palette",
    title: (t) => t("appearancePalette.title"),
    when: ({ org }) => simpleModeOf(org.chatPrefs),
  },
  accent: {
    section: "start",
    anchor: "start-accent",
    title: (t) => t("appearanceAccent.title"),
    when: hasPrefs,
  },
  brand: { section: "start", anchor: "start-brand", title: (t) => t("places.settings.brand"), when: configures },
  devMode: { section: "start", anchor: "start-dev", title: (t) => t("places.settings.devMode"), when: hasPrefs },
  // Empresa.
  logo: { section: "general", anchor: "org-logo", title: (t) => t("orgLogo.label"), when: team },
  orgName: { section: "general", anchor: "set-name", title: (t, { org }) => t(modeKey(org, "settings.name")) },
  orgTimezone: { section: "general", anchor: "org-timezone", title: (t) => t("settings.timezone") },
  actionCheck: {
    section: "general",
    anchor: "set-action-check",
    title: (t, { org }) => t(modeKey(org, "settings.actionCheck")),
  },
  approvalsLevel: {
    section: "general",
    anchor: "approvals-level",
    title: (t) => t("approvalsLevel.title"),
    when: ({ org }) => can(org, "administrator"),
  },
  orgMode: { section: "general", anchor: "org-mode", title: (t) => t("settings.mode.label") },
  context: {
    section: "general",
    anchor: "sec-context",
    title: (t, { org }) => t(modeKey(org, "settings.contextTitle"), { name: org.name }),
  },
  commonInstructions: {
    section: "general",
    anchor: "sec-common-instructions",
    title: (t) => t("commonInstructions.title"),
  },
  instinct: { section: "general", anchor: "sec-instinct", title: (t) => t("instinct.title") },
  memoryReview: { section: "general", anchor: "sec-memory-review", title: (t) => t("memoryReview.title") },
  channelLead: {
    section: "general",
    anchor: "sec-channel-lead",
    title: (t) => t("channelLead.title"),
    when: team,
  },
  tools: { section: "general", anchor: "sec-workspace-tools", title: (t) => t("settingsFinder.tools") },
  projectManagement: {
    section: "general",
    anchor: "sec-project-management",
    title: (t) => t("projectManagement.title"),
    when: (w) => configures(w) && w.facts.projectManagement === true,
  },
  teamMemory: { section: "general", anchor: "sec-team-memory", title: (t) => t("teamMemory.title") },
  separateOperation: {
    section: "general",
    anchor: "sec-separate",
    title: (t) => t("separateOperation.title"),
    when: team,
  },
  telemetry: {
    section: "general",
    anchor: "sec-telemetry",
    title: (t) => t("settings.telemetry.title"),
    when: ({ facts }) => facts.telemetry === true,
  },
  deleteOrg: {
    section: "general",
    anchor: "sec-delete",
    title: (t) => t("deleteOrg.card.title"),
    when: ({ org }) => org.role === "owner" && !org.deletion,
  },
  // Sua conta.
  profile: { section: "account", anchor: "account-profile", title: (t) => t("shell.profile") },
  email: { section: "account", anchor: "account-email", title: (t) => t("shell.email.label") },
  timezone: { section: "account", anchor: "account-zone", title: (t) => t("shell.timezone") },
  activity: { section: "account", anchor: "account-activity", title: (t) => t("settings.account.activity") },
  agentStyle: {
    section: "account",
    anchor: "account-agent-style",
    title: (t) => t("settings.account.agentStyle"),
    when: ({ org }) => org.agentStyle !== undefined,
  },
  startPage: { section: "account", anchor: "account-start", title: (t) => t("home.start.label") },
  phone: { section: "account", anchor: "account-phone", title: (t) => t("shell.openOnPhone") },
  password: {
    section: "account",
    anchor: "account-password",
    title: (t, { hasPassword }) => t(hasPassword === false ? "shell.addPassword" : "shell.newPassword"),
  },
  theme: { section: "account", anchor: "account-theme", title: (t) => t("shell.theme") },
  appIcon: {
    section: "account",
    anchor: "account-app-icon",
    title: (t) => t("appIcon.title"),
    when: () => picksAppIcon(),
  },
  language: { section: "account", anchor: "account-language", title: (t) => t("shell.language") },
  sounds: { section: "account", anchor: "account-sounds", title: (t) => t("shell.sounds") },
  menuLook: {
    section: "account",
    anchor: "account-look",
    title: (t) => t("contextMenu.look"),
    when: () => inDesktopApp(),
  },
  fullMessages: {
    section: "account",
    anchor: "chat-full-messages",
    title: (t) => t("settings.account.chat.fullMessages"),
    when: chatRows,
  },
  textSize: {
    section: "account",
    anchor: "chat-text-size",
    title: (t) => t("settings.account.chat.textSize"),
    when: chatRows,
  },
  openAt: {
    section: "account",
    anchor: "chat-open-at",
    title: (t) => t("settings.account.chat.openAt"),
    when: chatRows,
  },
  legal: {
    section: "account",
    anchor: "account-legal",
    title: (t) => t("settings.account.legal"),
    when: ({ server }) => Boolean(server?.termsUrl && server.privacyUrl),
  },
  deleteAccount: {
    section: "account",
    anchor: "account-delete",
    title: (t, { org }) => t(org.role === "owner" ? "resetOrg.cardTitle" : "deleteAccount.menu"),
  },
  noticeWhere: { section: "notifications", anchor: "notice-where", title: (t) => t("noticePrefs.whereTitle") },
  noticeWhat: { section: "notifications", anchor: "notice-what", title: (t) => t("noticePrefs.whatTitle") },
  proactivityOn: { section: "proactivity", anchor: "proactivity-enabled", title: (t) => t("proactivity.enabled") },
  proactivityTopics: { section: "proactivity", anchor: "proactivity-topics", title: (t) => t("proactivity.subjects") },
  proactivityAlerts: { section: "proactivity", anchor: "proactivity-alerts", title: (t) => t("proactivity.alerts") },
  proactivitySources: { section: "proactivity", anchor: "proactivity-sources", title: (t) => t("proactivity.sources") },
  cover: {
    section: "approvals",
    anchor: "cover-title",
    title: (t) => t("approvalCover.title"),
    when: ({ org, others }) => !isSolo(org, others),
  },
  tokens: { section: "apps", anchor: "apps-tokens", title: (t) => t("apps.tokens.title") },
  // GIFs e figurinhas, Voz.
  gifs: { section: "media", anchor: "media-gifs", title: (t) => t("settings.media.gifs") },
  gifRating: { section: "media", anchor: "media-rating", title: (t) => t("settings.media.rating") },
  stickers: { section: "media", anchor: "media-stickers", title: (t) => t("settings.media.stickers") },
  agentMedia: { section: "media", anchor: "media-level", title: (t) => t("settings.media.level") },
  liveVoice: { section: "voice", anchor: "live-voice", title: (t) => t("liveVoice.settings.title") },
  phoneLine: { section: "voice", anchor: "phone-line", title: (t) => t("liveVoice.phoneLine.title") },
  voiceMessages: {
    section: "voice",
    anchor: "media-voice-on",
    title: (t) => t("voice.settings.on"),
    when: ({ server }) => selfHosted(server),
  },
  // Governança.
  pause: {
    section: "governance",
    tab: "overview",
    anchor: "gov-kill",
    title: (t) => t("governance.killSwitch.title"),
  },
  aiSources: {
    section: "governance",
    tab: "policies",
    anchor: "gov-ai-sources",
    title: (t) => t("aiCockpit.aiSources.title"),
  },
  dlp: { section: "governance", tab: "policies", anchor: "gov-dlp", title: (t) => t("governance.dlp.title") },
  mandatory: {
    section: "governance",
    tab: "policies",
    anchor: "gov-mandatory",
    title: (t) => t("governance.mandatory.title"),
  },
  domains: {
    section: "governance",
    tab: "policies",
    anchor: "gov-domains",
    title: (t) => t("governance.domains.title"),
  },
  outbound: {
    section: "governance",
    tab: "policies",
    anchor: "gov-outbound",
    title: (t) => t("governance.outbound.title"),
  },
  agentApprovals: {
    section: "governance",
    tab: "approvals",
    anchor: "gov-agents",
    title: (t) => t("governance.approvals.agents"),
  },
  alwaysRules: {
    section: "governance",
    tab: "approvals",
    anchor: "gov-rules",
    title: (t) => t("governance.approvals.rules.title"),
    when: ({ org }) => can(org, "approve_actions") || can(org, "manage_agents"),
  },
  isolation: {
    section: "governance",
    tab: "access",
    anchor: "gov-isolation",
    title: (t) => t("governance.access.isolation"),
  },
  dataCatalog: {
    section: "governance",
    tab: "data",
    anchor: "gov-catalog",
    title: (t) => t("governance.data.catalog.title"),
  },
  evidence: {
    section: "governance",
    tab: "evidence",
    anchor: "gov-evidence",
    title: (t) => t("evidence.title"),
    when: ({ org }) => can(org, "view_audit"),
  },
  // IA e uso.
  plans: { section: "usage", anchor: "sec-usage-plans", title: (t) => t("usageViews.accounts.title") },
  slots: { section: "usage", anchor: "account-slots", title: (t) => t("aiCockpit.slotsTitle") },
  usageCaps: {
    section: "usage",
    anchor: "usage-caps",
    title: (t) => t("usageCaps.title"),
    when: ({ org }) => can(org, "configure") && can(org, "view_usage"),
  },
  keys: {
    section: "usage",
    anchor: "sec-keys",
    title: (t) => t("settings.keysTitle"),
    when: ({ facts }) => facts.keys === true,
  },
  houseAi: {
    section: "usage",
    anchor: "house-ai",
    title: (t) => t("houseAi.title"),
    when: ({ facts }) => facts.houseAi === true,
  },
  fixedIp: {
    section: "usage",
    anchor: "fixed-ip",
    title: (t) => t("fixedIp.title"),
    when: ({ facts }) => facts.fixedIp === true,
  },
  spend: { section: "usage", anchor: "sec-usage", title: (t) => t("settings.usageTitle"), when: billsPerUse },
  defaultBudget: {
    section: "usage",
    anchor: "sec-default-budget",
    title: (t) => t("settings.defaultBudgetTitle"),
    when: billsPerUse,
  },
  routing: {
    section: "usage",
    anchor: "sec-routing",
    title: (t) => t("routing.title"),
    when: ({ facts }) => facts.jev === true,
  },
  // Apps conectados, Importar e exportar.
  mcpServers: { section: "connectors", anchor: "sec-mcp", title: (t) => t("connectors.mcp.title") },
  importIn: {
    section: "import",
    anchor: "imp-import-title",
    title: (t) => t("settings.import.title"),
    when: ({ org }) => makesAgents(org),
  },
  exportOut: { section: "import", anchor: "imp-export-title", title: (t) => t("settings.import.exportTitle") },
} as const satisfies Record<string, Setting>;

export type SettingId = keyof typeof SETTINGS;

/** Where a setting stands on its section's screen; undefined for an id no setting has. */
export const settingAnchor = (id: string): string | undefined =>
  Object.hasOwn(SETTINGS, id) ? SETTINGS[id as SettingId].anchor : undefined;

/** A place the search leads to: a section or, with `setting`, one of its settings. */
export interface SettingsPlace {
  key: string;
  section: SettingsSection;
  setting?: SettingId;
  tab?: GovernanceTab;
  icon: IconName;
  title: string;
  /** Where it is, as the settings' own list and tabs name it: "Geral › Empresa". */
  path: string;
  /** Other words it is found by, never shown. */
  terms: string;
}

/** Everything this person can open in this workspace's settings, each section followed by its settings. */
export function settingsIndex({
  t,
  facts = {},
  ...given
}: { t: TFunction; facts?: SettingsFacts } & Omit<Where, "facts">): SettingsPlace[] {
  const where: Where = { ...given, facts };
  const { org, server, others } = where;
  const personal = isPersonal(org);
  const open = SETTINGS_SECTIONS.filter((s) => s.allowed(org, server));
  const ids = open.map((s) => s.id);
  const advanced = showsAdvanced(org);
  const short = settingsShort(org, server, others, advanced);
  const parts = settingsParts(org, advanced);
  const nav = settingsNav(open, short, parts);
  // Read loosely: a key missing in a language falls back to English, as everywhere.
  const terms = t("settingsFinder.terms", { returnObjects: true }) as unknown as Record<string, string>;
  const pathOf = (...names: string[]) => names.filter((name, i) => name && name !== names[i - 1]).join(" › ");

  // The entry marked while a section is open, as the page marks it: a team's technical sections without Modo Dev are
  // under Geral.
  const markedFor = (id: SettingsSection) => {
    const entry = settingsNavEntry(id, ids, short, parts);
    return personal || nav.main.some((s) => s.id === entry) ? entry : "start";
  };
  // In the list's own order, each entry with what it holds.
  const entries = [...nav.main, ...nav.advanced].map((s) => s.id);
  const entryRank = new Map(entries.map((id, i) => [id, i]));
  const listed = open
    .map((s) => ({ ...s, marked: markedFor(s.id) }))
    .sort((a, b) => (entryRank.get(a.marked) ?? -1) - (entryRank.get(b.marked) ?? -1));
  const advancedSet = new Set(nav.advanced.map((s) => s.id));

  // Bucket settings by resolved section once (O(Settings)) instead of rescanning all settings per section.
  const bySection = new Map<SettingsSection, SettingId[]>();
  for (const key of Object.keys(SETTINGS) as SettingId[]) {
    const s: Setting = SETTINGS[key];
    if (s.when && !s.when(where)) continue;
    const sec = typeof s.section === "function" ? s.section(where) : s.section;
    const bucket = bySection.get(sec);
    if (bucket) bucket.push(key);
    else bySection.set(sec, [key]);
  }

  return listed.flatMap(({ id, icon, marked }): SettingsPlace[] => {
    const entryName = settingsEntryName(t, org, marked);
    // A team's `general` is Empresa in Geral's list, and an entry's own section goes by its tab.
    const name = id === "general" && !personal ? t("places.settings.company") : t(settingsSectionNameKey(org, id));
    const tabName = id === "account" ? t("settings.tab.account") : name;
    const above = personal && advancedSet.has(marked) ? t("settings.advanced") : "";
    const isEntry = marked === id;
    const inside = pathOf(above, entryName, tabName);
    const section: SettingsPlace = {
      key: id,
      section: id,
      icon,
      title: isEntry ? entryName : name,
      path: isEntry ? above || t(personal ? "settings.title" : "places.settingsTitle") : pathOf(above, entryName),
      terms: `${terms[id] ?? ""} ${name}`,
    };
    const settings = (bySection.get(id) ?? []).map((key): SettingsPlace => {
      const s: Setting = SETTINGS[key];
      return {
        key: `${id}:${key}`,
        section: id,
        setting: key,
        tab: s.tab,
        icon,
        title: s.title(t, where),
        path: s.tab ? pathOf(inside, t(`governance.tabs.${s.tab}`)) : inside,
        terms: terms[key] ?? "",
      };
    });
    return [section, ...settings];
  });
}

/** Words split as people read them; a language written without spaces matches anywhere in the text. */
const SPACELESS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const WORD_SEP = /[^\p{L}\p{N}]+/u;

interface PreparedPlace {
  title: string;
  titleWords: string[];
  terms: string;
  termsWords: string[];
  path: string;
  pathWords: string[];
}

const PREPARED_PLACES = new WeakMap<SettingsPlace, PreparedPlace>();

function preparePlace(place: SettingsPlace): PreparedPlace {
  let prepared = PREPARED_PLACES.get(place);
  if (!prepared) {
    const title = fold(place.title);
    const terms = fold(place.terms);
    const path = fold(place.path);
    prepared = {
      title,
      titleWords: title.split(WORD_SEP),
      terms,
      termsWords: terms.split(WORD_SEP),
      path,
      pathWords: path.split(WORD_SEP),
    };
    PREPARED_PLACES.set(place, prepared);
  }
  return prepared;
}

const startsPrepared = (text: string, tokens: readonly string[], word: string, spaceless: boolean) =>
  spaceless ? text.includes(word) : tokens.some((w) => w.startsWith(word));

/**
 * The places every word of `query` leads to, accents and case ignored: what they are called first, then the other words
 * they go by. The path helps narrow ("conta fuso") and alone finds nothing, or a section's name would list all of it.
 */
export function findSettings(index: readonly SettingsPlace[], query: string): SettingsPlace[] {
  const asked = fold(query).trim();
  const words = asked.split(WORD_SEP).filter(Boolean);
  if (words.length === 0) return [];
  const queryWords = words.map((w) => ({ w, spaceless: SPACELESS.test(w) }));
  const rank = (place: SettingsPlace) => {
    const p = preparePlace(place);
    if (p.title.startsWith(asked)) return 0;
    let named = 0;
    let own = 0;
    for (const { w, spaceless } of queryWords) {
      const inTitle = startsPrepared(p.title, p.titleWords, w, spaceless);
      if (inTitle) {
        named += 1;
        own += 1;
        continue;
      }
      if (startsPrepared(p.terms, p.termsWords, w, spaceless)) {
        own += 1;
        continue;
      }
      if (!startsPrepared(p.path, p.pathWords, w, spaceless)) return null;
    }
    if (named === queryWords.length) return 1;
    if (own === 0) return null;
    return named > 0 ? 2 : own === queryWords.length ? 3 : 4;
  };
  return index
    .map((place, order) => ({ place, order, rank: rank(place) }))
    .filter((r) => r.rank !== null)
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || a.order - b.order)
    .map((r) => r.place);
}
