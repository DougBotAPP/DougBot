import { dougPulse } from "@dougbot/client/lib/doug-central-view";
import { DougTileLogo, Icon, Popover } from "@dougbot/ui";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { ListenButton } from "./Briefing";
import type { CentralWorkspace, RemoteDoug } from "./model";
import { pulseText } from "./Roster";

/**
 * Doug Central's head: its mark and name, which open the switcher (Doug Central, then every workspace), and "Ouvir
 * ronda". The band is the desktop window's drag area; its controls are not.
 */
export function CentralHeader({
  workspaces,
  remote,
  onEnter,
  onRemote,
  onListen,
  children,
}: {
  workspaces: CentralWorkspace[];
  remote: RemoteDoug[];
  onEnter: (orgId: string) => void;
  onRemote: (doug: RemoteDoug) => void;
  onListen: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const total = workspaces.length + remote.length;
  return (
    <header className="dgc-head" data-tauri-drag-region>
      <Popover
        open={open}
        onOpenChange={setOpen}
        side="bottom"
        align="start"
        className="vd-wsmenu dgc-switcher"
        label={t("dougCentral.switcher.label")}
        trigger={
          <button type="button" className="dgc-title" aria-label={t("dougCentral.switcher.label")}>
            <DougTileLogo color="green" size={28} />
            <h1>{t("dougCentral.title")}</h1>
            <Icon name="chevronDown" size={16} />
          </button>
        }
      >
        {open && (
          <div className="vd-wsmenu__in">
            <button type="button" className="vd-wsmenu__row dgc-switchrow" aria-current onClick={() => setOpen(false)}>
              <DougTileLogo color="green" size={32} />
              <span className="vd-wsmenu__text">
                <b>{t("dougCentral.title")}</b>
                <small>{t("dougCentral.yourDougs", { count: total })}</small>
              </span>
              <Icon name="check" size={16} className="vd-wsmenu__check" />
            </button>
            <div className="vd-wsmenu__head">
              <b>{t("dougCentral.switcher.enter")}</b>
              <span>{total}</span>
            </div>
            <ul className="vd-wsmenu__list">
              {workspaces.map((w) => (
                <li key={w.orgId}>
                  <button
                    type="button"
                    className="vd-wsmenu__row"
                    disabled={w.standing === "suspended"}
                    onClick={() => {
                      setOpen(false);
                      onEnter(w.orgId);
                    }}
                  >
                    <DougTileLogo color={w.color} size={32} />
                    <span className="vd-wsmenu__text">
                      <b>{w.name}</b>
                      <small>{pulseText(t, dougPulse(w))}</small>
                    </span>
                    {w.decisions > 0 && <span className="vd-wsmenu__count">{w.decisions}</span>}
                  </button>
                </li>
              ))}
              {remote.map((r) => (
                <li key={r.key}>
                  <button
                    type="button"
                    className="vd-wsmenu__row"
                    onClick={() => {
                      setOpen(false);
                      onRemote(r);
                    }}
                  >
                    <DougTileLogo color={r.color} size={32} />
                    <span className="vd-wsmenu__text">
                      <b>{r.name}</b>
                      <small>{r.where}</small>
                    </span>
                    {r.unread > 0 && <span className="vd-wsmenu__count">{r.unread}</span>}
                  </button>
                </li>
              ))}
            </ul>
            <p className="dgc-switcher__note">{t("dougCentral.switcher.note")}</p>
          </div>
        )}
      </Popover>
      {children}
      <ListenButton onOpen={onListen} />
    </header>
  );
}
