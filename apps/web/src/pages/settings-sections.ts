import type { AuthConfig, OrgSummary } from "@dougbot/client";
import { showsAbout } from "@dougbot/client/lib/about";
import { can } from "@dougbot/client/lib/permissions";
import { personalSettingsShort } from "@dougbot/client/lib/personal-view";
import { SETTINGS_PARTS, type SettingsParts, settingsEntry, teamSettings } from "@dougbot/client/lib/settings-nav";
import { supportContactOf } from "@dougbot/client/lib/support";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import type { IconName } from "@dougbot/ui";

// Apart from the settings page so the shell (⌘K, the sidebar) and the settings routes' guards can read
// the sections without loading the page itself.

export type SettingsSection =
  | "account"
  | "notifications"
  | "download"
  | "approvals"
  | "apps"
  | "general"
  | "members"
  | "invites"
  | "roles"
  | "vault"
  | "audit"
  | "access"
  | "connectors"
  | "skills"
  | "storage"
  | "devices"
  | "usage"
  | "billing"
  | "import"
  | "media"
  | "voice"
  | "portal"
  | "companies"
  | "support"
  | "about";

/**
 * Every settings section with who can open it on this server, in the order the list and each entry's tabs show them:
 * an entry, then the sections its page holds (`SETTINGS_PARTS`), then what goes under Advanced.
 */
export const SETTINGS_SECTIONS: {
  id: SettingsSection;
  icon: IconName;
  allowed: (org: OrgSummary, server: AuthConfig | undefined) => boolean;
}[] = [
  // Mine, not the workspace's: my profile here and what this device keeps (the nav shows my face for it).
  { id: "account", icon: "person", allowed: () => true },
  // What reaches my devices as a notification here (ADR 0071 §8).
  { id: "notifications", icon: "bell", allowed: () => true },
  // The desktop app for this computer and the phone apps, for everyone: a tab of Your account.
  { id: "download", icon: "download", allowed: () => true },
  // Who approves for me, and whom I approve for (ADR 0139).
  { id: "approvals", icon: "approve", allowed: () => true },
  // AI apps (ADR 0119): each person connects their own, in this workspace.
  { id: "apps", icon: "link", allowed: () => true },
  // Who runs this installation and how to reach them (`SUPPORT_EMAIL`, `SUPPORT_WHATSAPP`): for everyone, only where
  // the operator set an address. A personal workspace keeps it as a tab of Your account.
  {
    id: "support",
    icon: "question",
    allowed: (_o, server) => supportContactOf(server) !== null,
  },
  // The workspace's sections are for who runs it: a member keeps only their own (above) and what they use themselves
  // (the people, where a member who may not invite suggests someone (ADR 0090), connectors, computers, AI accounts).
  { id: "general", icon: "settings", allowed: (o) => can(o, "configure") },
  // GIFs and stickers in chat (ADR 0091): who configures the workspace.
  { id: "media", icon: "sticker", allowed: (o) => can(o, "configure") },
  // Voice messages (ADR 0100): who configures the workspace, on a self-hosted server only. agentes.chat Cloud runs its
  // own speech engine, so the section has nothing to offer there (product decision).
  // Live voice with GPT-Live (ADR doug-0006) is the workspace's own key, on any server, so the section shows everywhere.
  { id: "voice", icon: "mic", allowed: (o) => can(o, "configure") },
  { id: "members", icon: "members", allowed: () => true },
  // Convites (ADR 0184): People's second tab, for who may invite: the requests waiting, the links and the e-mails.
  { id: "invites", icon: "mail", allowed: (o) => can(o, "invite_people") },
  // Cargos (ADR 0085): an entry of its own, for who manages them.
  { id: "roles", icon: "shield", allowed: (o) => can(o, "manage_roles") },
  // "IA e uso", for everyone (ADR 0063): the workspace's AI accounts with their meters, what each person does with
  // their own, and the agents whose details they see, in tokens and percentages. The workspace's API keys only for who
  // manages them, money and the workspace's report only for who has `view_usage`.
  { id: "usage", icon: "wallet", allowed: () => true },
  // Only where a billing service runs (ADR 0079), for who may open it.
  { id: "billing", icon: "coin", allowed: (o, server) => !!server?.billingUrl && can(o, "manage_billing") },
  { id: "connectors", icon: "plug", allowed: () => true },
  // Every member keeps skills of their own there; the team's library is changed by who manages agents.
  { id: "skills", icon: "bulb", allowed: () => true },
  // Every member keeps their own logins, keys and contacts there; team items show to who they're shared with (ADR 0144).
  { id: "vault", icon: "lock", allowed: () => true },
  { id: "access", icon: "agent", allowed: (o) => can(o, "manage_agents") },
  // The clients of the installation's own approval portal, and their links (docs/adr/doug-0031): only where this
  // server keeps its own portal, for who may give agents work.
  {
    id: "portal",
    icon: "send",
    allowed: (o, server) => server?.approvalPortalEmbedded === true && can(o, "assign_work"),
  },
  // Every member sees the devices and can connect one (ADR 0025): computers and the phones they reach.
  { id: "devices", icon: "computer", allowed: (o) => can(o, "read") },
  { id: "storage", icon: "drive", allowed: (o) => can(o, "configure") },
  { id: "import", icon: "archiveBox", allowed: (o) => can(o, "create_agents") },
  // What agents did and people changed: only for who may see it (it shows everyone's work).
  { id: "audit", icon: "shield", allowed: (o) => can(o, "view_audit") },
  // The companies that asked for DougBot on the page: the installation's owner alone, on a self-hosted server.
  {
    id: "companies",
    icon: "mail",
    allowed: (_o, server) => !!server && !server.cloud && server.companyRequests === true,
  },
  // AGPL-3.0's legal notices and the license's required attribution: for everyone on a self-hosted server, never
  // hidden there; none on agentes.chat Cloud (`showsAbout`).
  { id: "about", icon: "info", allowed: (_o, server) => showsAbout(server) },
];

export const isSettingsSection = (v: unknown): v is SettingsSection => SETTINGS_SECTIONS.some((s) => s.id === v);

/**
 * Sections that became another one's: Computers is Devices, AI accounts is part of AI and usage. Their addresses
 * still open, on the section that holds them now.
 */
export const MOVED_SETTINGS_SECTIONS: Readonly<Record<string, SettingsSection>> = {
  computers: "devices",
  keys: "usage",
};

/** Where the workspace's right hand is set now: its own page. Its old settings address opens that. */
export const RIGHT_HAND_SECTION = "right_hand";

/**
 * The short list of this workspace's settings: a personal one's own (ADR 0159 §3, People on it once `others` are
 * members), a team's entries; in simple mode (docs/adr/doug-0045-simple-mode.md, `advanced` off) a team's four.
 */
/**
 * A team's settings in simple mode on the site, in this order: Account, Team (people, invitations and roles),
 * Connected apps, Usage and plan; every other section the person may open is under Advanced. The site went back to
 * its layout from before the glass redesign (commit 4a918f927f), whose five entries (`SIMPLE_SETTINGS` in
 * `@dougbot/client/lib/simple-mode`, Geral first) stay the phone's: these are the site's own, as they were then.
 */
export const WEB_SIMPLE_SETTINGS = ["account", "members", "connectors", "usage"] as const;

/**
 * The sections each simple entry shows as tabs on the site: Team holds invitations and roles, Account what is the
 * person's own, Usage and plan the billing. Connected apps holds only the connectors (skills, the vault and the access
 * table go under Advanced), and Workspace keeps its two tabs there.
 */
export const WEB_SIMPLE_SETTINGS_PARTS: SettingsParts = {
  invites: "members",
  roles: "members",
  notifications: "account",
  download: "account",
  approvals: "account",
  apps: "account",
  support: "account",
  billing: "usage",
  media: "general",
  voice: "general",
};

export const settingsShort = (
  org: Pick<OrgSummary, "mode">,
  server: AuthConfig | undefined,
  others?: number,
  advanced = true,
): readonly string[] =>
  isPersonal(org)
    ? personalSettingsShort(others)
    : advanced
      ? teamSettings(server?.cloud === true)
      : WEB_SIMPLE_SETTINGS;

/** Which sections each entry holds as tabs: simple mode's in a team's workspace with `advanced` off. */
export const settingsParts = (org: Pick<OrgSummary, "mode">, advanced = true): SettingsParts =>
  isPersonal(org) || advanced ? SETTINGS_PARTS : WEB_SIMPLE_SETTINGS_PARTS;

/** The nav entry that stands for the open section: the one whose page holds it, else the section itself. */
export function settingsNavEntry(
  current: SettingsSection,
  open: readonly SettingsSection[],
  short: readonly string[],
  parts: SettingsParts = SETTINGS_PARTS,
): SettingsSection {
  const entry = settingsEntry(current, new Set(open), short, parts);
  return isSettingsSection(entry) ? entry : current;
}

/**
 * `?connected=github` (back from OAuth), `?review=1` (a custom MCP server to
 * classify), `?mail=connected|failed&account={id}` (back from Gmail/Outlook),
 * `?request={id}&do=approve|deny` (a request to join, from the admins' email),
 * `?delete=1` (the dialog that deletes the workspace, from Geral or Sua conta), `?create=1` (Cargos' Criar cargo, from ⌘K), `?install={link}` (Skills, back from connecting GitHub
 * in Instalar skill: the link to read again, with `agent` when an agent's card opened it) and `?agent={id}`
 * (Auditoria filtered to that agent).
 */
export const settingsSearch = (
  search: Record<string, unknown>,
): {
  connected?: string;
  outcome?: string;
  review?: string;
  mail?: string;
  account?: string;
  request?: string;
  do?: "approve" | "deny";
  delete?: 1;
  install?: string;
  skill?: string;
  agent?: string;
  /** Uso › Pessoas: the person whose month opens (ADR 0141). */
  person?: string;
  /** Cargos, with Criar cargo open (⌘K). */
  create?: 1;
} => ({
  connected: typeof search.connected === "string" ? search.connected : undefined,
  outcome: typeof search.outcome === "string" ? search.outcome : undefined,
  review: search.review === undefined ? undefined : String(search.review),
  mail: typeof search.mail === "string" ? search.mail : undefined,
  account: typeof search.account === "string" ? search.account : undefined,
  request: typeof search.request === "string" ? search.request : undefined,
  do: search.do === "approve" || search.do === "deny" ? search.do : undefined,
  delete: search.delete === undefined ? undefined : 1,
  install: typeof search.install === "string" ? search.install : undefined,
  skill: typeof search.skill === "string" ? search.skill : undefined,
  agent: typeof search.agent === "string" ? search.agent : undefined,
  person: typeof search.person === "string" ? search.person : undefined,
  create: search.create === undefined ? undefined : 1,
});
