import { useAuthConfig, useComputerSetup, useJoinRequests } from "@dougbot/client";
import { selfHosted, showsAbout } from "@dougbot/client/lib/about";
import { computerEdition } from "@dougbot/client/lib/computer";
import { settingsFrozen } from "@dougbot/client/lib/deletion";
import { settingsSectionNameKey, settingsSectionTextKey } from "@dougbot/client/lib/personal-view";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import type { RoleTab } from "@dougbot/client/lib/roles";
import { settingsNav, settingsTabs } from "@dougbot/client/lib/settings-nav";
import { LIST_ENTRIES, showsAdvanced } from "@dougbot/client/lib/simple-mode";
import { setSupportCameFrom } from "@dougbot/client/lib/support";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { Alert, Button, Icon, PageHeader, TabPanel, Tabs, useScrollSides } from "@dougbot/ui";
import { Link, Navigate, useNavigate, useRouterState } from "@tanstack/react-router";
import { type ComponentProps, lazy, type ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ConnectStart } from "@/components/devices/ConnectDialog";
import { LoadingLine, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { OrgMark } from "@/components/ProfilePhotoView";
import { SettingsFinder } from "@/components/settings/SettingsFinder";
import { useSettingLanding } from "@/components/settings/setting-landing";
import { useCentreCurrent } from "@/hooks/useCentreCurrent";
import { useDirectory } from "@/hooks/useDirectory";
import { usePersonalView } from "@/hooks/usePersonalView";
import { lastNonSettings } from "@/lib/settings-return";
import { settingAnchor } from "./settings-index";
import {
  isSettingsSection,
  SETTINGS_SECTIONS,
  type SettingsSection,
  settingsEntryName,
  settingsNavEntry,
  settingsParts,
  settingsShort,
} from "./settings-sections";

const AboutSection = lazy(() => import("@/components/AboutSettings").then((m) => ({ default: m.AboutSection })));
const AccessMatrixSection = lazy(() =>
  import("@/components/AccessLevels").then((m) => ({ default: m.AccessMatrixSection })),
);
const AccountSection = lazy(() => import("@/components/AccountSettings").then((m) => ({ default: m.AccountSection })));
const AiAppsSection = lazy(() => import("@/components/AiApps").then((m) => ({ default: m.AiAppsSection })));
const ApprovalsSection = lazy(() =>
  import("@/components/ApprovalCover").then((m) => ({ default: m.ApprovalsSection })),
);
const AppsDownloadSection = lazy(() =>
  import("@/components/AppsDownload").then((m) => ({ default: m.AppsDownloadSection })),
);
const AuditSection = lazy(() => import("@/components/Audit").then((m) => ({ default: m.AuditSection })));
const BillingSection = lazy(() => import("./settings/BillingSection").then((m) => ({ default: m.BillingSection })));
const CliMcpsSection = lazy(() =>
  import("@/components/cli-mcps/CliMcpsSection").then((m) => ({ default: m.CliMcpsSection })),
);
const CompanyRequestsSection = lazy(() =>
  import("@/components/CompanyRequests").then((m) => ({ default: m.CompanyRequestsSection })),
);
const ConnectorsSection = lazy(() => import("@/components/Connectors").then((m) => ({ default: m.ConnectorsSection })));
const DeveloperSection = lazy(() =>
  import("@/components/settings/SettingsLists").then((m) => ({ default: m.DeveloperSection })),
);
const DevicePage = lazy(() => import("@/components/devices/DevicePage").then((m) => ({ default: m.DevicePage })));
const DevicesSection = lazy(() =>
  import("@/components/devices/DevicesSection").then((m) => ({ default: m.DevicesSection })),
);
const GeneralSection = lazy(() => import("./settings/GeneralSection").then((m) => ({ default: m.GeneralSection })));
const GovernanceSection = lazy(() =>
  import("@/components/governance/GovernanceSection").then((m) => ({ default: m.GovernanceSection })),
);
const ImportExportSection = lazy(() =>
  import("@/components/ImportFlow").then((m) => ({ default: m.ImportExportSection })),
);
const IntegrationAppsSection = lazy(() =>
  import("@/components/IntegrationApps").then((m) => ({ default: m.IntegrationAppsSection })),
);
const InvitesPage = lazy(() => import("./InvitesPage").then((m) => ({ default: m.InvitesPage })));
const LiveVoiceCard = lazy(() => import("@/live-voice/LiveVoiceSettings").then((m) => ({ default: m.LiveVoiceCard })));
const MediaSettingsSection = lazy(() =>
  import("@/components/MediaSettings").then((m) => ({ default: m.MediaSettingsSection })),
);
const MembersPage = lazy(() => import("./MembersPage").then((m) => ({ default: m.MembersPage })));
const NoticePrefsSection = lazy(() =>
  import("@/components/NoticePrefs").then((m) => ({ default: m.NoticePrefsSection })),
);
const PortalClientsSection = lazy(() =>
  import("@/components/portal/PortalClientsSection").then((m) => ({ default: m.PortalClientsSection })),
);
const ProactivitySection = lazy(() =>
  import("@/components/ProactivitySection").then((m) => ({ default: m.ProactivitySection })),
);
const RolesSection = lazy(() => import("@/components/roles/RolesSection").then((m) => ({ default: m.RolesSection })));
const SimpleModeCard = lazy(() =>
  import("@/components/settings/SimpleModeCard").then((m) => ({ default: m.SimpleModeCard })),
);
const SkillsSection = lazy(() => import("@/components/Skills").then((m) => ({ default: m.SkillsSection })));
const StartSection = lazy(() =>
  import("@/components/settings/SettingsLists").then((m) => ({ default: m.StartSection })),
);
const StorageSection = lazy(() => import("@/components/StorageSettings").then((m) => ({ default: m.StorageSection })));
const SupportSection = lazy(() => import("@/components/SupportSettings").then((m) => ({ default: m.SupportSection })));
const UsageSection = lazy(() => import("./settings/UsageSection").then((m) => ({ default: m.UsageSection })));
const UsageTabs = lazy(() => import("@/components/PeopleUsage").then((m) => ({ default: m.UsageTabs })));
const VaultSection = lazy(() => import("@/components/vault/VaultSection").then((m) => ({ default: m.VaultSection })));
const VoiceSettingsSection = lazy(() =>
  import("@/components/VoiceSettings").then((m) => ({ default: m.VoiceSettingsSection })),
);

/**
 * Settings: a left sub-nav and one section per URL (`/settings/connectors`, …).
 * Members only see what they can open.
 */
export function SettingsPage(props: ComponentProps<typeof Settings>) {
  // What this server offers decides the sections (`allowed`): the page waits for it, so none moves in afterwards.
  return useAuthConfig().isFetched ? <Settings {...props} /> : null;
}

function Settings({
  section,
  connected,
  outcome,
  review,
  mail,
  account,
  device,
  connect,
  install,
  skill,
  agent,
  person,
  role,
  tab,
  create,
  machine,
}: {
  /** The section a link names; none (`/settings`): Geral for who opens it, else their first one. */
  section?: SettingsSection;
  connected?: string;
  /** Back from OAuth: what came in (`connected`, `reconnected`, `same_account`). */
  outcome?: string;
  review?: boolean;
  /** Back from Gmail/Outlook: `connected` or `failed`, and the mailbox (`account`). */
  mail?: string;
  account?: string;
  /** Skills, back from connecting GitHub in Instalar skill: the link to read again. */
  install?: string;
  /** Skills: the skill to open (a notice of its update). */
  skill?: string;
  /** Devices → one device: a computer's id, or `phones/<id>` (`/settings/devices/{path}`). */
  device?: string;
  /** Devices, with the connect dialog open on this flow (the phone guide's link opens the Android one). */
  connect?: ConnectStart;
  /** Auditoria: the agent it opens filtered to. Skills, with `install`: the agent whose card opened that install. */
  agent?: string;
  /** Orçamento e uso › Pessoas: the person whose month opens (a limit's notice). */
  person?: string;
  /** Cargos › one cargo (its id, `everyone` or `owner`) and its tab (`/settings/roles/{role}?tab=`). */
  role?: string;
  tab?: RoleTab;
  /** Cargos, with Criar cargo open (⌘K's "Criar cargo"). */
  create?: boolean;
  /** MCPs das CLIs: the computer it opens on. */
  machine?: string;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const server = useAuthConfig().data;
  const visible = SETTINGS_SECTIONS.filter((s) => s.allowed(org, server));
  // One short list of entries, each a page whose tabs are the sections it holds, every other section under Advanced
  // (a personal workspace's own short list, ADR 0159 §3; a team's four in simple mode, docs/adr/doug-0045-simple-mode.md).
  // A section's own address marks its entry.
  const personal = isPersonal(org);
  const advancedOn = showsAdvanced(org);
  // People joins a personal workspace's short list once someone else is a member (a family).
  const { others } = usePersonalView();
  const short = settingsShort(org, server, others, advancedOn);
  const parts = settingsParts(org, advancedOn);
  const nav = settingsNav(visible, short, parts);
  // A section a link names that this person can't open: their first one, their account, saying why. Opening the
  // settings with no section named has nothing to explain. Billing where no billing service runs, or Sobre and Voz on
  // agentes.chat Cloud, isn't about their role. With no section named: Geral for who opens it, in simple mode the first
  // entry, so the settings don't open inside Advanced.
  const wanted = section ?? (personal ? "general" : "start");
  // Desenvolvedor with Modo Dev off isn't about the role either: it opens Geral, where the switch is.
  const serverLacks =
    (section === "billing" && !server?.billingUrl) ||
    (section === "about" && !showsAbout(server)) ||
    // Suporte and Pedidos de empresas are the server's to offer: no role opens them.
    ((section === "support" || section === "companies") && !visible.some((s) => s.id === section)) ||
    (section === "developer" && !advancedOn);
  // What this server lacks (Sobre on the Cloud, a part of Sua conta in docs/adr/doug-0055-redesign-vidro.md) lands on
  // their account; what their role doesn't open, on their first section, which says why.
  const lacksHere = section !== "developer" && serverLacks;
  const current = visible.some((s) => s.id === wanted)
    ? wanted
    : lacksHere && visible.some((s) => s.id === "account")
      ? "account"
      : (visible[0]?.id ?? "account");
  const refused = section && current !== section && !serverLacks ? section : null;
  const setup = useComputerSetup(org.id);
  const edition = computerEdition(setup.data);
  const opens = (id: SettingsSection) => visible.some((s) => s.id === id);
  const open = visible.map((s) => s.id);
  // A team's list is the five sections and Desenvolvedor (docs/adr/doug-0055-redesign-vidro.md): a section none of them
  // lists (a technical one without Modo Dev) still opens by its address, under Geral.
  const entry = settingsNavEntry(current, open, short, parts);
  const marked = personal || nav.main.some((s) => s.id === entry) ? entry : "start";
  const listEntry = !personal && LIST_ENTRIES.includes(marked);
  const tabs = listEntry ? [] : settingsTabs(marked, open, short, parts).filter(isSettingsSection);
  const waiting = useJoinRequests(org.id, tabs.includes("invites")).data?.length ?? 0;
  const inAdvanced = personal && nav.advanced.some((s) => s.id === marked);
  const [opened, setOpened] = useState(inAdvanced);
  // A section of Advanced opened by its address (⌘K, a card, a notice) shows in the list in that same render (the
  // strip centres its key then), and the list stays open after leaving it.
  const advanced = opened || inAdvanced;
  useEffect(() => {
    if (inAdvanced) setOpened(true);
  }, [inAdvanced]);
  const strip = useRef<HTMLDivElement>(null);
  useCentreCurrent(strip, marked);
  const page = useRef<HTMLDivElement>(null);
  useSettingLanding(page, settingAnchor);
  const stripSides = useScrollSides(strip);
  // Read once as the settings open: pages inside them never change it.
  const [back] = useState(() => lastNonSettings(org.id));
  const sectionName = (id: SettingsSection) => t(settingsSectionNameKey(org, id));
  const entryName = (id: SettingsSection) => settingsEntryName(t, org, id);
  const navigate = useNavigate();
  const link = (s: (typeof visible)[number]) => (
    <li key={s.id}>
      <Link
        to="/org/$orgId/settings/$section"
        params={{ orgId: org.id, section: s.id }}
        className="settings__link"
        aria-current={s.id === marked ? "page" : undefined}
        // Support's draft names the page the person came from: the one they left for it, its own excluded.
        onClick={s.id === "support" && current !== "support" ? () => setSupportCameFrom(pathname) : undefined}
      >
        {/* Every entry draws its own icon, Sua conta too (no face beside the others' icons). */}
        <Icon name={s.icon} size={18} />
        {/* Before the name in the DOM (the name stays the link's last words), drawn at the row's end. */}
        {s.id === "developer" && (
          <span className="vd-devtag" aria-hidden="true">
            {t("places.settings.devTag")}
          </span>
        )}
        {entryName(s.id)}
      </Link>
    </li>
  );

  const fallback = <LoadingList count={3} avatar={false} />;
  const sections = (
    <Suspense fallback={fallback}>
      {personal && current === (opens("general") ? "general" : "account") && <SimpleModeCard />}
      {current !== "members" &&
        current !== "start" &&
        current !== "developer" &&
        current !== "invites" &&
        current !== "general" &&
        current !== "roles" &&
        current !== "vault" && (
          <PageHeader
            level={2}
            title={<span className="settings__tabtitle">{sectionName(current)}</span>}
            meta={
              current !== "devices" ? (
                t(settingsSectionTextKey(org, current))
              ) : edition ? (
                t(edition === "cloud" ? "devices.leadCloud" : "devices.lead")
              ) : setup.isError ? null : (
                // Never one edition's words before the server says which this is (the section says if it couldn't).
                <LoadingLine width={320} />
              )
            }
          />
        )}
      {listEntry && current !== marked && (
        <Link to="/org/$orgId/settings/$section" params={{ orgId: org.id, section: marked }} className="vd-back">
          <Icon name="chevronLeft" size={16} />
          {entryName(marked)}
        </Link>
      )}
      {current === "start" && <StartSection />}
      {current === "developer" && <DeveloperSection />}
      {current === "account" && <AccountSection />}
      {current === "notifications" && <NoticePrefsSection />}
      {current === "proactivity" && <ProactivitySection />}
      {current === "download" && <AppsDownloadSection />}
      {current === "approvals" && <ApprovalsSection />}
      {current === "apps" && <AiAppsSection />}
      {current === "support" && <SupportSection />}
      {current === "general" && <GeneralSection />}
      {current === "members" && <MembersPage embedded />}
      {current === "invites" && <InvitesPage />}
      {current === "roles" && <RolesSection roleId={role} tab={tab} create={create} />}
      {current === "governance" && <GovernanceSection />}
      {current === "vault" && <VaultSection />}
      {current === "audit" && <AuditSection agent={agent} />}
      {current === "media" && <MediaSettingsSection />}
      {current === "portal" && <PortalClientsSection />}
      {current === "voice" && (
        <div className="ac-groups">
          <LiveVoiceCard />
          {selfHosted(server) && <VoiceSettingsSection />}
        </div>
      )}
      {current === "access" && <AccessMatrixSection />}
      {current === "integrations" && <IntegrationAppsSection />}
      {current === "connectors" && (
        <ConnectorsSection connected={connected} outcome={outcome} review={review} mail={mail} account={account} />
      )}
      {current === "skills" && <SkillsSection install={install} connected={connected} skill={skill} agent={agent} />}
      {current === "storage" && <StorageSection />}
      {current === "mcps" && <CliMcpsSection machineId={machine} />}
      {current === "devices" && (device ? <DevicePage path={device} /> : <DevicesSection start={connect} />)}
      {current === "usage" && (
        <>
          <UsageTabs person={person} summary={<UsageSection />} />
          {opens("billing") && (
            <SettingsPart id="billing">
              <BillingSection />
            </SettingsPart>
          )}
        </>
      )}
      {current === "import" && <ImportExportSection />}
      {current === "billing" && <BillingSection />}
      {current === "companies" && <CompanyRequestsSection />}
      {current === "about" && <AboutSection />}
    </Suspense>
  );
  // Being deleted, what would change the workspace is greyed out in one place, as on the phone (`settingsFrozen`).
  const body = settingsFrozen(org, current) ? (
    <fieldset className="settings__frozen" disabled>
      {sections}
    </fieldset>
  ) : (
    sections
  );

  return (
    <div className="settings page-split">
      <nav className="settings__nav" data-scroll-restoration-id="settings-nav" aria-label={t("settings.nav")}>
        <div className="settings__head">
          {/* Back to where the person was before the settings, or the workspace home when opened directly. */}
          <Button
            variant="ghost"
            size="sm"
            icon="chevronLeft"
            className="settings__back"
            onClick={() =>
              void (back ? navigate({ href: back }) : navigate({ to: "/org/$orgId/home", params: { orgId: org.id } }))
            }
          >
            {t("common.back")}
          </Button>
          <h1 className="settings__title">{t(personal ? "settings.title" : "places.settingsTitle")}</h1>
          {/* Whose settings: the workspace's, by its mark and name; a personal workspace's are the person's own and
              name no workspace (ADR 0159). */}
          {!personal && (
            <span className="settings__org ac-iconline">
              <OrgMark logo={org.logo} size={18} />
              <span>{org.name}</span>
            </span>
          )}
        </div>
        <SettingsFinder>
          <div className="settings__groups" ref={strip} data-sides={stripSides}>
            <div className="settings__group">
              <ul>{nav.main.map(link)}</ul>
            </div>
            {personal && nav.advanced.length > 0 && (
              <div className="settings__group">
                <ul>
                  <li>
                    <button
                      type="button"
                      className="settings__link"
                      aria-expanded={advanced}
                      onClick={() => setOpened(!advanced)}
                    >
                      <Icon name={advanced ? "chevronDown" : "chevronRight"} size={18} />
                      {t("settings.advanced")}
                    </button>
                  </li>
                  {advanced && nav.advanced.map(link)}
                </ul>
              </div>
            )}
          </div>
        </SettingsFinder>
      </nav>
      <div className="settings__body" ref={page} data-scroll-restoration-id="settings-section">
        {refused && <Alert tone="neutral">{t("settings.notOpen", { section: sectionName(refused) })}</Alert>}
        {tabs.length > 0 ? (
          <Tabs
            value={current}
            onValueChange={(section) =>
              void navigate({ to: "/org/$orgId/settings/$section", params: { orgId: org.id, section } })
            }
            label={entryName(marked)}
            items={tabs.map((id) => ({
              value: id,
              label: id === "account" ? t("settings.tab.account") : sectionName(id),
              // Convites says how many wait on the person (ADR 0184).
              count: id === "invites" && waiting > 0 ? waiting : undefined,
            }))}
          >
            <TabPanel value={current}>{body}</TabPanel>
          </Tabs>
        ) : (
          body
        )}
      </div>
    </div>
  );
}

/** A section that stands on another one's page under its own heading: Plan and billing on AI and usage. */
function SettingsPart({ id, children }: { id: "billing"; children: ReactNode }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  return (
    <section className="settings__section" aria-labelledby={`settings-part-${id}`}>
      <PageHeader
        level={2}
        titleId={`settings-part-${id}`}
        title={t(settingsSectionNameKey(org, id))}
        meta={t(settingsSectionTextKey(org, id))}
      />
      {children}
    </section>
  );
}

/** The right hand's settings live on its agent page; kept inside SettingsPage so the route stays light. */
export function RightHandSettingsRedirect() {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const agent = dir.agents.find(isRightHand);
  if (dir.loading) return null;
  return agent ? (
    <Navigate to="/org/$orgId/agents/$agentId" params={{ orgId: org.id, agentId: agent.id }} replace />
  ) : (
    <Navigate to="/org/$orgId/settings" params={{ orgId: org.id }} replace />
  );
}
