import { useApprovalCovers, useAuthConfig, useNoticePrefs, useSettings, useWhatsApp } from "@dougbot/client";
import { approvalsLevelOf, followsWorkspace } from "@dougbot/client/lib/approvals-level";
import { managesAgent } from "@dougbot/client/lib/audience";
import { can } from "@dougbot/client/lib/permissions";
import { settingsSectionNameKey } from "@dougbot/client/lib/personal-view";
import { rightHandOf } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import { whatsappShown } from "@dougbot/client/lib/whatsapp-shown";
import { Button, Dialog, DialogBody, type IconName, SearchField, Spinner } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { WorkspaceApprovalEditor } from "@/components/ApprovalsLevelDialog";
import { useConnectAi, useMayConnectAi } from "@/components/ConnectAi";
import { useOrg } from "@/components/org-context";
import { useHiddenTools } from "@/components/sidebar-setup-hooks";
import { WhatsAppMark } from "@/components/whatsapp/WhatsAppMark";
import { showPhone } from "@/components/whatsapp/words";
import { useDirectory } from "@/hooks/useDirectory";
import { usePersonalView } from "@/hooks/usePersonalView";
import { lastNonSettings } from "@/lib/settings-return";
import { AgentApprovalEditor } from "@/pages/agent/ApprovalsLevelCard";
import { SETTINGS_SECTIONS, type SettingsSection } from "@/pages/settings-sections";
import { BrandDialog, DevModeCard, InstinctRow, MenuCard, type Row, useThemeRow } from "./SettingsLists";
import "./settings-finder.css";

const NumberAi = lazy(() => import("../whatsapp/WhatsAppDialogs").then((m) => ({ default: m.NumberAi })));

const groups = {
  mine: "person",
  workspace: "home",
  ai: "bolt",
  apps: "plug",
  people: "members",
} as const satisfies Record<string, IconName>;
type Group = keyof typeof groups;

// Exhaustive so a new section can't quietly disappear from search. The old start page is itself a list.
const groupOf = {
  account: "mine",
  notifications: "mine",
  approvals: "mine",
  download: "mine",
  support: "mine",
  about: "mine",
  general: "workspace",
  governance: "workspace",
  audit: "workspace",
  companies: "workspace",
  developer: "workspace",
  storage: "workspace",
  usage: "ai",
  devices: "ai",
  billing: "ai",
  voice: "ai",
  skills: "apps",
  apps: "apps",
  connectors: "apps",
  integrations: "apps",
  vault: "apps",
  mcps: "apps",
  media: "apps",
  portal: "apps",
  members: "people",
  invites: "people",
  roles: "people",
  access: "people",
  import: "people",
} satisfies Record<Exclude<SettingsSection, "start">, Group>;

type Entry = Row & { group: Group; terms?: string };
const words = (value: string) =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .match(/[\p{L}\p{N}]+/gu) ?? [];

// Match whole word starts, so "IA" doesn't also find "férias". Keep phone digits searchable.
function matches(entry: Entry, terms: string[]) {
  const tokens = words([entry.title, entry.sub, entry.terms].join(" "));
  return terms.every((q) => tokens.some((token) => token.startsWith(q) || (/^\d+$/.test(q) && token.endsWith(q))));
}

export function SettingsFinder() {
  const { org } = useOrg();
  const { personal, solo } = usePersonalView();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [back] = useState(() => lastNonSettings(org.id));
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<Group | null>(null);
  const [dialog, setDialog] = useState<string | null>(null);
  const close = () => setDialog(null);
  const server = useAuthConfig().data;
  const dir = useDirectory(org.id);
  const doug = rightHandOf(dir.agents);
  const settings = useSettings(org.id).data;
  const notices = useNoticePrefs(org.id).data;
  const covers = useApprovalCovers(org.id).data;
  const cover = covers?.cover;
  const theme = useThemeRow();
  const hidden = useHiddenTools();
  const whatsapp = useWhatsApp(org.id, !hidden.includes("whatsapp")).data;
  const showNumbers = !hidden.includes("whatsapp") && whatsappShown(whatsapp);
  const connect = useConnectAi();
  const canConnect = useMayConnectAi();
  const aliases = {
    account: t("settingsFinder.profileTerms"),
    general: t("settingsFinder.companyTerms"),
    approvals: t("settingsFinder.coverTerms"),
    members: t("settingsFinder.membersTerms"),
    invites: t("settingsFinder.inviteTerms"),
    usage: t("settingsFinder.usageTerms"),
    devices: t("settingsFinder.computerTerms"),
    skills: t("settingsFinder.skillTerms"),
    connectors: t("settingsFinder.appsTerms"),
    notifications: t("settingsFinder.alertTerms"),
    roles: t("settingsFinder.roleTerms"),
    vault: t("settingsFinder.vaultTerms"),
  } as Partial<Record<SettingsSection, string>>;
  const groupName = (g: Group) =>
    g === "workspace" && personal ? t("settingsFinder.personal") : t(`settingsFinder.groups.${g}`);
  const entries: Entry[] = [];
  for (const section of SETTINGS_SECTIONS) {
    const { id, icon } = section;
    if (id === "start" || !section.allowed(org, server)) continue;
    const g = groupOf[id];
    const entry: Entry = {
      id,
      icon,
      group: g,
      title: t(settingsSectionNameKey(org, id)),
      sub: groupName(g),
      terms: aliases[id] ?? "",
    };
    if (id === "approvals" && (!solo || cover)) {
      entry.title = t("approvalCover.title");
      entry.value = cover ? dir.memberById.get(cover.userId)?.name : covers ? t("approvalCover.nobody") : undefined;
    }
    if (id === "notifications" && notices)
      entry.value = t(
        notices.categories.some((c) => c.on) ? "places.settings.notificationsOn" : "places.settings.notificationsOff",
      );
    if (id === "general") {
      entry.value = org.name;
      entry.title = personal ? entry.title : t("settingsFinder.company");
    }
    if (id === "devices") entry.title = t("settingsFinder.computers");
    if (id === "usage") entry.title = t("settingsFinder.usage");
    if (id === "invites") entry.title = t("settingsFinder.invite");
    entries.push(entry);
  }
  const approvalTerms = t("settingsFinder.approveTerms");
  if (can(org, "administrator") && settings) {
    entries.push({
      group: "workspace",
      id: "team-rule",
      icon: "approve",
      title: t("settingsFinder.teamRule"),
      sub: t("settingsFinder.teamScope"),
      terms: approvalTerms,
      value: t(`places.settings.approvalsLevel.${settings.approvalsLevel ?? "risky"}`),
      onClick: () => setDialog("team-rule"),
    });
  }
  if (doug && managesAgent(doug)) {
    entries.push({
      group: "people",
      id: "agent-rule",
      icon: "approve",
      title: t("settingsFinder.agentRule", { name: shownName(doug.name) }),
      sub: t("settingsFinder.onlyAgent", { name: shownName(doug.name) }),
      terms: approvalTerms,
      value: followsWorkspace(doug)
        ? t("approvalsLevel.follows")
        : t(`places.settings.approvalsLevel.${approvalsLevelOf(doug)}`),
      onClick: () => setDialog("agent-rule"),
    });
  }
  if (can(org, "configure") && !personal)
    entries.push({
      group: "workspace",
      id: "brand",
      title: t("places.settings.brand"),
      sub: t("places.settings.brandSub"),
      icon: "image",
      onClick: () => setDialog("brand"),
    });
  entries.push({ ...theme, group: "mine", icon: "settings", terms: t("settingsFinder.themeTerms") });
  if (connect && canConnect)
    entries.unshift({
      group: "ai",
      id: "connect",
      icon: "bolt",
      title: t("settingsFinder.connect"),
      sub: t("settingsFinder.connectSub"),
      terms: t("settingsFinder.aiTerms"),
      onClick: () => connect.open({}),
    });
  entries.push({
    group: "ai",
    id: "models",
    icon: "agent",
    title: t("settingsFinder.models"),
    sub: t("settingsFinder.modelsSub"),
    terms: t("settingsFinder.aiTerms"),
    to: "/ai",
  });
  if (!hidden.includes("team"))
    entries.push({
      group: "people",
      id: "team",
      icon: "agent",
      title: t("settingsFinder.agents"),
      sub: groupName("people"),
      terms: t("settingsFinder.agentTerms"),
      to: "/team",
      value: dir.loading ? undefined : dir.agents.length,
    });
  const accounts = showNumbers
    ? (whatsapp?.accounts.filter((a) => a.manage && a.agentId && dir.agentById.has(a.agentId)) ?? [])
    : [];
  const mark = (
    <span className="vd-menu__icon">
      <WhatsAppMark size={18} />
    </span>
  );
  for (const a of accounts) {
    entries.push({
      group: "apps",
      id: a.id,
      mark,
      title: t("settingsFinder.number"),
      terms: `zap ${a.label} ${a.phone ?? ""} ${t("settingsFinder.aiTerms")}`,
      sub: t("settingsFinder.numberScope", { number: showPhone(a.phone) || a.label }),
      value: a.ownAi === undefined ? undefined : t(a.ownAi ? "settingsFinder.own" : "settingsFinder.inherit"),
      onClick: () => setDialog(a.id),
    });
  }
  if (showNumbers)
    entries.push({
      group: "apps",
      id: "whatsapp",
      title: "WhatsApp",
      mark,
      sub: t("settingsFinder.whatsappSub"),
      to: "/whatsapp",
      terms: "zap",
    });
  const account = accounts.find((a) => a.id === dialog);
  const agent = account?.agentId ? dir.agentById.get(account.agentId) : undefined;
  const terms = words(query);
  const searching = query.trim().length > 0;
  const show = (entry: Entry) => (searching ? terms.length > 0 && matches(entry, terms) : group === entry.group);
  const results = entries.filter(show);
  const instinct =
    can(org, "configure") &&
    show({ group: "workspace", id: "instinct", title: t("instinct.title"), terms: t("settingsFinder.instinctTerms") });
  const dev =
    org.chatPrefs !== undefined &&
    show({ group: "mine", id: "dev", title: t("places.settings.devMode"), terms: t("settings.section.developer") });
  const categories: Row[] = (Object.keys(groups) as Group[])
    .filter((g) => entries.some((e) => e.group === g) || (g === "workspace" && can(org, "configure")))
    .map((g) => ({
      id: g,
      title: groupName(g),
      sub: g === "workspace" && personal ? t("settingsFinder.personalSub") : t(`settingsFinder.hints.${g}`),
      icon: groups[g],
      onClick: () => setGroup(g),
    }));
  const home = () => {
    setGroup(null);
    setQuery("");
  };
  const goBack = () =>
    void (back ? navigate({ href: back }) : navigate({ to: "/org/$orgId/home", params: { orgId: org.id } }));
  const quick = [
    t("settingsFinder.approve"),
    t("agentFront.ai"),
    ...(showNumbers ? ["WhatsApp"] : []),
    ...(can(org, "read") ? ["VPS"] : []),
  ];
  return (
    <div className="page settings-finder-page">
      <div className="vd-settings settings-finder">
        <div className="settings-finder__head">
          <Button size="sm" variant="ghost" icon="chevronLeft" onClick={group || searching ? home : goBack}>
            {group || searching ? t("settingsFinder.all") : t("common.back")}
          </Button>
          {!personal && <span className="muted small">{org.name}</span>}
        </div>
        <h1 className="settings__title">{group && !searching ? groupName(group) : t("settings.title")}</h1>
        <SearchField
          value={query}
          aria-label={t("settingsFinder.search")}
          placeholder={t("settingsFinder.placeholder")}
          clearLabel={t("filters.clearSearch")}
          onChange={(e) => setQuery(e.target.value)}
          onClear={() => setQuery("")}
        />
        <nav aria-label={t("settings.nav")} className="settings-finder__list">
          {group || searching ? (
            <>
              <MenuCard rows={results} />
              {instinct && <InstinctRow />}
              {dev && <DevModeCard />}
              {!results.length && !instinct && !dev && (
                <p role="status" className="muted">
                  {t("settingsFinder.empty")}
                </p>
              )}
            </>
          ) : (
            <MenuCard rows={categories} />
          )}
        </nav>
        <div className="ac-acts">
          {quick.map((q) => (
            <Button key={q} size="sm" onClick={() => setQuery(q)}>
              {q}
            </Button>
          ))}
        </div>
        {dialog === "team-rule" && <WorkspaceApprovalEditor onClose={close} />}
        {dialog === "agent-rule" && doug && <AgentApprovalEditor agent={doug} onClose={close} />}
        {dialog === "brand" && can(org, "configure") && <BrandDialog open onOpenChange={(open) => !open && close()} />}
        {account && agent && (
          <Dialog
            open
            onOpenChange={(open) => !open && close()}
            title={t("settingsFinder.numberScope", { number: showPhone(account.phone) || account.label })}
            description={t("settingsFinder.numberHelp")}
            closeLabel={t("common.close")}
            width={460}
          >
            <DialogBody>
              <Suspense fallback={<Spinner />}>
                <NumberAi account={account} agent={agent} />
              </Suspense>
            </DialogBody>
          </Dialog>
        )}
      </div>
    </div>
  );
}
