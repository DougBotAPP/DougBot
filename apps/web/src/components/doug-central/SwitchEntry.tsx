import { type Me, useDougCentral } from "@dougbot/client";
import { centralWorkspaces, showsDougCentralEntry } from "@dougbot/client/lib/doug-central-view";
import { badgeCount } from "@dougbot/client/lib/unread";
import { MenuItem } from "@dougbot/ui";
import { DOUG_LOGO_URL } from "@dougbot/ui/boot";
import { useNavigate } from "@tanstack/react-router";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import "./entry.css";

/** Green official Doug tile using the boot logo URL so switcher menus never pull the multi-color logo table. */
function GreenDougTile({ size }: { size: number }) {
  return (
    <span
      className="db-doug-tile"
      style={{ "--doug-tile-size": `${size}px` } as CSSProperties}
      data-color="green"
      role="img"
      aria-hidden="true"
    >
      <img
        className="db-doug-tile__logo"
        src={DOUG_LOGO_URL}
        width={size}
        height={size}
        alt=""
        draggable={false}
        decoding="async"
      />
    </span>
  );
}

/**
 * The workspace switcher's first entry (docs/adr/doug-0212-doug-central.md, addendum 2026-12-18): "Doug Central", the
 * person's Dougs over every workspace, with how many decisions wait on them. Mounted only while a menu is open, so the
 * count is read then.
 */
function useEntry(me: Pick<Me, "organizations" | "dougCentral">) {
  const shown = showsDougCentralEntry(me);
  const overview = useDougCentral({ enabled: shown, refetchInterval: false });
  return {
    shown,
    pending: overview.data?.decisions.length ?? 0,
    workspaces: centralWorkspaces(me).length,
  };
}

/** In the account and rail menus (`MenuWorkspaces`). */
export function DougCentralMenuItem({ me }: { me: Pick<Me, "organizations" | "dougCentral"> }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const entry = useEntry(me);
  if (!entry.shown) return null;
  return (
    <MenuItem
      leading={<GreenDougTile size={20} />}
      description={t("dougCentral.yourDougs", { count: entry.workspaces })}
      hint={entry.pending > 0 ? <span className="dgc-count">{badgeCount(entry.pending)}</span> : undefined}
      onSelect={() => void navigate({ to: "/central" })}
    >
      {t("dougCentral.title")}
    </MenuItem>
  );
}

/** In the workspace pill's list (`WorkspaceSwitcherList`: the desktop title bar, the phone drawer). */
export function DougCentralSwitchRow({
  me,
  onDone,
}: {
  me: Pick<Me, "organizations" | "dougCentral">;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const entry = useEntry(me);
  if (!entry.shown) return null;
  return (
    <button
      type="button"
      className="vd-wsmenu__row dgc-switchrow"
      onClick={() => {
        onDone();
        void navigate({ to: "/central" });
      }}
    >
      <GreenDougTile size={32} />
      <span className="vd-wsmenu__text">
        <b>{t("dougCentral.title")}</b>
        <small>{t("dougCentral.yourDougs", { count: entry.workspaces })}</small>
      </span>
      {entry.pending > 0 && <span className="vd-wsmenu__count">{badgeCount(entry.pending)}</span>}
    </button>
  );
}
