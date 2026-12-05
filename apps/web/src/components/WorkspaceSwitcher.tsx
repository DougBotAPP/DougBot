import type { ApiClient } from "@dougbot/client";
import { badgeCount } from "@dougbot/client/lib/unread";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { Avatar, DougLogoImage, DougNap, Icon, Popover } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { usePersonPresence } from "@/hooks/usePresence";
import { useWorkspaceGroups } from "@/hooks/useWorkspaceGroups";
import { switchAccount } from "@/lib/accounts";
import { inDesktopApp, thisMac } from "@/lib/desktop";
import { startWorkspaceSwitch } from "@/lib/workspace-switch";
import type { WorkspaceGroup } from "@/lib/workspaces";
import { OrgMark } from "./ProfilePhoto";

/**
 * A workspace in your lists of them (ADR 0159): a personal one of yours is you, by your photo and your name, as its
 * sidebar shows you; with more than one, your photo and each one's own name (the same name on each would tell them
 * apart by nothing). Any other (a team's, or a personal one shared with you, whose face would be someone else's) by its
 * mark and its name.
 */
export function useWorkspaceLook() {
  const { me } = useOrg();
  const mine = (id: string) => {
    const o = me.organizations.find((m) => m.id === id);
    return o !== undefined && isPersonal(o) && o.role === "owner";
  };
  const several = me.organizations.filter((o) => mine(o.id)).length > 1;
  return (o: { id: string; name: string; logo?: string | null }, face: "sm" | "md", mark: number) =>
    mine(o.id)
      ? {
          leading: <Avatar kind="person" name={me.user.name} imageUrl={me.user.image} size={face} />,
          name: several ? o.name : me.user.name,
          sub: null,
          personal: true,
        }
      : { leading: <OrgMark logo={o.logo} name={o.name} size={mark} />, name: o.name, sub: null, personal: false };
}

/**
 * Opens a workspace that isn't the open account's: another account of this browser on this server (the browser moves
 * to it, ADR 0183), or another server of the desktop app (the window goes there, as the account it belongs to).
 */
export function openElsewhere(api: ApiClient, g: WorkspaceGroup, orgId: string, name: string, t: TFunction) {
  if (g.sameServer && g.account) {
    void announceSwitch(name, orgId, t);
    void switchAccount(api, g.account.userId, `/org/${orgId}`).catch(() => {});
    return;
  }
  // Another server of the desktop app: its cover says it over the load (the note first, then the move).
  void announceSwitch(name, orgId, t, false).finally(() =>
    thisMac.openWorkspace(g.server, orgId, g.account?.userId).catch(() => {}),
  );
}

/**
 * A switch that loads the page again says so through the load (docs/adr/doug-0060-animations.md, addendum
 * 2026-11-29): the curtain now, a note the next page of this server picks up (`sameServer`), and in the desktop app the
 * words its cover shows over the load (an older app refuses them: its cover opens as usual).
 */
export function announceSwitch(name: string, orgId: string | null, t: TFunction, sameServer = true): Promise<unknown> {
  const title = t("sky.switching");
  startWorkspaceSwitch(name, orgId, { reload: sameServer, title });
  return inDesktopApp() ? thisMac.coverNote(title, t("sky.opening", { name })).catch(() => {}) : Promise.resolve();
}

/** How long the sidebar's Doug stays awake on screen after the person is back, smiling, before the still logo. */
const SIDEBAR_WAKE_MS = 2000;

/**
 * The brand's Doug (docs/adr/doug-0060-animations.md, addendum 2026-11-30): asleep in his tile with "z"s while the
 * person is away, waking surprised when they're back, then the still logo again (no clock runs while nothing happens).
 */
export function SidebarMark({ size, className }: { size?: number; className?: string }) {
  const { me } = useOrg();
  const away = usePersonPresence(me.user.id)?.presence === "away";
  const [waking, setWaking] = useState(false);
  const wasAway = useRef(away);
  useEffect(() => {
    if (wasAway.current && !away) {
      setWaking(true);
      const timer = setTimeout(() => setWaking(false), SIDEBAR_WAKE_MS);
      wasAway.current = away;
      return () => clearTimeout(timer);
    }
    wasAway.current = away;
  }, [away]);
  if (!away && !waking) {
    return size ? <DougLogoImage size={size} className={className} label="" /> : <DougLogoImage fill />;
  }
  return (
    <span className={className} style={size ? { width: size, height: size, display: "inline-block" } : undefined}>
      <DougNap size={size ?? 26} awake={!away} />
    </span>
  );
}

/**
 * The workspace switcher on top of a team's sidebar (docs/adr/doug-0055-redesign-vidro.md): the mock's brand block, the
 * logo with the product's name over the workspace's ("DougBot / Estúdio Farol"), "DougBot · N workspaces" in its tip;
 * at a desk's width it has no plate until hovered (vidro.css `.vd-wspill--brand`). A click lists every workspace of
 * every account signed in here (their unread counts, the current one checked) and "Adicionar workspace ou entrar em
 * outra conta". The workspace's own menu (invite, members, settings) stays on the person's menu at the foot. In the
 * desktop app it sits in the title bar instead (`bar`: one line, the logo smaller; DesktopTitleBar.tsx), and at a
 * phone's width in its top bar (`phone`, the approved v6 phone header: the name with its chevron over the brand, no
 * plate; NavDrawer.tsx's `ShellBar`).
 */
export function WorkspaceSwitcher({
  brand,
  bar = false,
  phone = false,
}: {
  brand: string;
  bar?: boolean;
  phone?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const [open, setOpen] = useState(false);
  const line = t("places.workspaces.line", {
    brand,
    count: me.organizations.length,
    n: new Intl.NumberFormat(i18n.language).format(me.organizations.length),
  });
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="start"
      className="vd-wsmenu"
      label={t("places.workspaces.title")}
      trigger={
        <button
          type="button"
          className={
            bar ? "vd-wspill vd-wspill--bar" : phone ? "vd-wspill vd-wspill--phone" : "vd-wspill vd-wspill--brand"
          }
          aria-label={t("shell.workspaceMenuOf", { name: org.name })}
          aria-haspopup="dialog"
          title={bar || phone ? undefined : line}
        >
          <SidebarMark size={bar ? 22 : phone ? 34 : 30} className="sidebar__brand-logo" />
          {bar || phone ? (
            <span className="vd-wspill__text">
              <b>
                {/* Its own box on the phone, so a long name gives way before the chevron does. */}
                {phone ? <span className="vd-wspill__name">{org.name}</span> : org.name}
                {phone && <Icon name="chevronDown" size={14} className="vd-wspill__chev" />}
              </b>
              {phone && <small>{brand}</small>}
            </span>
          ) : (
            <span className="vd-wspill__text">
              <b>{brand}</b>
              <small>{org.name}</small>
            </span>
          )}
          {!phone && <Icon name="chevronDown" size={14} className="vd-wspill__chev" />}
        </button>
      }
    >
      {open && <WorkspaceSwitcherList onDone={() => setOpen(false)} />}
    </Popover>
  );
}

/** The switcher's list (mounted only while open: the other accounts' counts load then). */
function WorkspaceSwitcherList({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const look = useWorkspaceLook();
  const groups = useWorkspaceGroups({ orgs: me.organizations, currentOrgId: org.id });
  const api = useApi();
  const navigate = useNavigate();
  const rows = groups
    ? groups.flatMap((g) =>
        g.rows.map((o) => ({ group: g, id: o.id, name: o.name, logo: o.logo, current: o.current, unread: o.unread })),
      )
    : me.organizations.map((o) => ({
        group: null,
        id: o.id,
        name: o.name,
        logo: o.logo,
        current: o.id === org.id,
        unread: 0,
      }));
  return (
    <div className="vd-wsmenu__in">
      <div className="vd-wsmenu__head">
        <b>{t("places.workspaces.title")}</b>
        <span>{rows.length}</span>
      </div>
      <ul className="vd-wsmenu__list">
        {rows.map((r) => {
          const shown = look({ id: r.id, name: r.name, logo: r.logo }, "md", 32);
          // The open workspace with no logo of its own wears the pill's (the official logo), so the list opens on the
          // same mark that opened it; the others keep their letter, which tells them apart.
          const leading =
            r.current && !r.logo && !shown.personal ? (
              <DougLogoImage size={32} className="vd-wsmenu__logo" label="" />
            ) : (
              shown.leading
            );
          const who = r.group && !r.group.here ? (r.group.account?.email ?? r.group.name) : null;
          return (
            <li key={`${r.group?.server ?? ""}:${r.group?.account?.userId ?? ""}:${r.id}`}>
              <button
                type="button"
                className="vd-wsmenu__row"
                aria-current={r.current || undefined}
                onClick={() => {
                  onDone();
                  if (r.group && !r.group.here) openElsewhere(api, r.group, r.id, shown.name, t);
                  else if (!r.current) void navigate({ to: "/org/$orgId", params: { orgId: r.id } });
                }}
              >
                {leading}
                <span className="vd-wsmenu__text">
                  <b>{shown.name}</b>
                  {who && <small>{who}</small>}
                </span>
                {r.current ? (
                  <Icon name="check" size={16} className="vd-wsmenu__check" />
                ) : (
                  r.unread > 0 && <span className="vd-wsmenu__count">{badgeCount(r.unread)}</span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        className="vd-wsmenu__row vd-wsmenu__add"
        onClick={() => {
          onDone();
          void navigate({ to: "/login", search: { add: true } });
        }}
      >
        <span className="vd-wsmenu__plus">
          <Icon name="plus" size={16} />
        </span>
        <span className="vd-wsmenu__text">
          <b>{t("places.workspaces.add")}</b>
        </span>
      </button>
    </div>
  );
}
