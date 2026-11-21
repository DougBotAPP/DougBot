import { useAuthConfig, useSetChatPrefs } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { DEV_ROWS, devModeOn } from "@dougbot/client/lib/simple-mode";
import { Icon, type IconName, Segmented, Switch } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type ThemePreference, useTheme } from "@/lib/theme";
import { useToast } from "@/lib/toast";
import { useOrg } from "../org-context";
import { StartChoice } from "./StartChoice";

/*
 * The settings' two lists (docs/adr/doug-0055-redesign-vidro.md): Geral, the workspace's own pages as rows with Modo
 * Dev at the end, and Desenvolvedor, the technical ones, shown with Modo Dev on. Modo Dev is doug-0045's choice
 * ("Mostrar opções avançadas", `chatPrefs.advanced`), renamed and moved here: each person's own, per workspace.
 */

type Row = {
  id: string;
  title: string;
  sub?: ReactNode;
  value?: ReactNode;
  icon?: IconName;
  section?: string;
  to?: string;
  control?: ReactNode;
};

function MenuCard({ rows }: { rows: Row[] }) {
  const { org } = useOrg();
  if (rows.length === 0) return null;
  return (
    <div className="vd-menu vd-card">
      {rows.map((r) => {
        const inner = (
          <>
            {r.icon && (
              <span className="vd-menu__icon">
                <Icon name={r.icon} size={18} />
              </span>
            )}
            <span className="vd-menu__text">
              <span className="vd-menu__title">{r.title}</span>
              {r.sub && <small className="vd-menu__sub">{r.sub}</small>}
            </span>
            {r.control ??
              (r.value !== undefined ? (
                <span className="vd-menu__value">
                  {r.value}
                  <Icon name="chevronRight" size={16} />
                </span>
              ) : (
                <Icon name="chevronRight" size={16} className="vd-menu__chev" />
              ))}
          </>
        );
        return r.control ? (
          <div key={r.id} className="vd-menu__row" data-row={r.id}>
            {inner}
          </div>
        ) : r.to ? (
          <Link
            key={r.id}
            to={`/org/$orgId${r.to}` as "/org/$orgId/routines"}
            params={{ orgId: org.id }}
            className="vd-menu__row"
            data-row={r.id}
          >
            {inner}
          </Link>
        ) : (
          <Link
            key={r.id}
            to="/org/$orgId/settings/$section"
            params={{ orgId: org.id, section: r.section ?? r.id }}
            className="vd-menu__row"
            data-row={r.id}
          >
            {inner}
          </Link>
        );
      })}
    </div>
  );
}

/** The Modo Dev switch: on, Desenvolvedor shows; theirs, per workspace, every device. */
export function DevModeSwitch() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const prefs = useSetChatPrefs(org.id);
  const toast = useToast();
  if (org.chatPrefs === undefined) return null;
  return (
    <Switch
      checked={devModeOn(org)}
      onCheckedChange={(on) =>
        prefs.mutate({ advanced: on }, { onError: () => toast.show(t("simpleMode.toggle.failed")) })
      }
      aria-label={t("places.settings.devMode")}
    />
  );
}

/** Geral: the company, how approvals and notices reach me, the theme, Modo Dev. */
export function StartSection() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const server = useAuthConfig().data;
  const theme = useTheme();
  const configures = can(org, "configure");
  const dev = devModeOn(org);
  // Modo Dev on (the mock's dev view, docs/adr/doug-0055-redesign-vidro.md): its switch first, the technical list
  // under it, then the basics; off, the basics first and the switch at the end.
  const devRows = DEV_ROWS.map((r) => ({
    id: r.id,
    title: t(`places.dev.${r.id}`),
    sub: t(`places.dev.${r.id}Sub`),
    ...("to" in r ? { to: r.to } : { section: r.section }),
  }));
  const basics = (
    <>
      {configures && (
        <MenuCard
          rows={[
            {
              id: "company",
              section: "general",
              title: t("places.settings.company"),
              sub: t("places.settings.companySub", { name: org.name }),
              value: t("places.settings.valueChange"),
            },
            {
              id: "about",
              section: "general",
              title: t("places.settings.about"),
              sub: t("places.settings.aboutSub"),
              value: t("places.settings.valueEdit"),
            },
            { id: "media", section: "media", title: t("places.settings.media"), sub: t("places.settings.mediaSub") },
            { id: "voice", section: "voice", title: t("places.settings.voice"), sub: t("places.settings.voiceSub") },
            ...(server?.approvalPortalEmbedded === true && can(org, "assign_work")
              ? [
                  {
                    id: "portal",
                    section: "portal",
                    title: t("places.settings.portal"),
                    sub: t("places.settings.portalSub"),
                  },
                ]
              : []),
          ]}
        />
      )}
      <MenuCard
        rows={[
          {
            id: "approvals",
            section: "approvals",
            title: t("places.settings.approvals"),
            sub: t("places.settings.approvalsSub"),
          },
          {
            id: "theme",
            title: t("shell.theme"),
            control: (
              <Segmented
                size="sm"
                label={t("shell.theme")}
                value={theme.preference}
                onValueChange={(v) => theme.setPreference(v as ThemePreference)}
                options={[
                  { value: "system", label: t("shell.themeSystem") },
                  { value: "light", label: t("shell.themeLight") },
                  { value: "dark", label: t("shell.themeDark") },
                ]}
              />
            ),
          },
          {
            id: "notifications",
            section: "notifications",
            title: t("places.settings.notifications"),
            sub: t("places.settings.notificationsSub"),
          },
          { id: "start-page", title: t("home.start.label"), control: <StartChoice /> },
        ]}
      />
    </>
  );
  const devCard = (
    <>
      {org.chatPrefs !== undefined && (
        <MenuCard
          rows={[
            {
              id: "dev",
              title: t("places.settings.devMode"),
              sub: dev ? t("places.settings.devModeOn") : t("places.settings.devModeOff"),
              control: <DevModeSwitch />,
            },
          ]}
        />
      )}
    </>
  );
  return (
    <div className="vd-settings">
      <header className="vd-settings__head">
        <h2>{t("settings.section.start")}</h2>
        <p>{dev ? t("places.settings.devOnLead") : t("settings.sectionText.start")}</p>
      </header>
      {dev ? (
        <>
          {devCard}
          <h3 className="vd-settings__group">{t("settings.section.developer")}</h3>
          <MenuCard rows={devRows.slice(0, 4)} />
          <MenuCard rows={devRows.slice(4)} />
          {basics}
        </>
      ) : (
        <>
          {basics}
          {devCard}
        </>
      )}
    </div>
  );
}

/** Desenvolvedor: the technical settings, each a row to the section that holds it. */
export function DeveloperSection() {
  const { t } = useTranslation();
  return (
    <div className="vd-settings">
      <header className="vd-settings__head">
        <h2>
          {t("settings.section.developer")} <span className="vd-devtag">DEV</span>
        </h2>
        <p>{t("settings.sectionText.developer")}</p>
      </header>
      <MenuCard
        rows={DEV_ROWS.map((r) => ({
          id: r.id,
          title: t(`places.dev.${r.id}`),
          sub: t(`places.dev.${r.id}Sub`),
          ...("to" in r ? { to: r.to } : { section: r.section }),
        }))}
      />
      <MenuCard
        rows={[
          {
            id: "dev",
            title: t("places.settings.devMode"),
            sub: t("places.settings.devModeOn"),
            control: <DevModeSwitch />,
          },
        ]}
      />
    </div>
  );
}
