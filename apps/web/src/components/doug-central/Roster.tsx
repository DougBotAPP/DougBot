import { useSetDougCentralColor } from "@dougbot/client";
import { type DougPulse, dougIsDimmed, dougIsLive, dougPulse } from "@dougbot/client/lib/doug-central-view";
import { DougTileLogo, Icon, Menu, MenuHeading, MenuItem, MenuSeparator } from "@dougbot/ui";
import { DOUG_COLOR_HEX, DOUG_COLORS, type DougColor } from "@dougbot/ui/brand/doug-colors";
import type { TFunction } from "i18next";
import { type CSSProperties, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";
import { type CentralWorkspace, dougName, type RemoteDoug } from "./model";

/** What a card says under its name (`dougPulse`). */
export function pulseText(t: TFunction, pulse: DougPulse): string {
  switch (pulse.kind) {
    case "followUps":
      return `${t("proactivity.follow")} · ${pulse.count}`;
    case "decisions":
      return t("dougCentral.roster.pulse.decisions", { count: pulse.count });
    case "working":
      return t("dougCentral.roster.pulse.working", { count: pulse.count });
    case "unread":
      return t("dougCentral.roster.pulse.unread", { count: pulse.count });
    default:
      return t(`dougCentral.roster.pulse.${pulse.kind}`);
  }
}

/** A Doug's mark, name and its workspace's name, very small under it: the one look of every Doug in Doug Central. */
export function DougId({
  color,
  name,
  workspace,
  size = 22,
  live = false,
}: {
  color: DougColor;
  name: string;
  workspace: string;
  size?: number;
  live?: boolean;
}) {
  return (
    <span className="dgc-id">
      <span className="dgc-id__mark">
        <DougTileLogo color={color} size={size} />
        {live && <span className="dgc-id__dot" aria-hidden="true" />}
      </span>
      <span className="dgc-id__text">
        <b>{name}</b>
        <small className="dgc-ws">{workspace}</small>
      </span>
    </span>
  );
}

/**
 * The live pulse (docs/adr/doug-0212-doug-central.md, addendum 2026-12-18): one card per workspace's Doug, each in its
 * color, what it does now, a way into its workspace and its color. A closed or unreadable workspace reads so, dimmed,
 * and never holds the others back. Other accounts' and servers' workspaces come last, as their menus show them.
 */
export function Roster({
  workspaces,
  remote,
  activeOrgId,
  onTalk,
  onEnter,
  onRemote,
}: {
  workspaces: CentralWorkspace[];
  remote: RemoteDoug[];
  activeOrgId?: string | null;
  onTalk: (orgId: string) => void;
  onEnter: (orgId: string) => void;
  onRemote: (doug: RemoteDoug) => void;
}) {
  const { t } = useTranslation();
  const count = workspaces.length + remote.length;
  return (
    <section className="dgc-roster" aria-label={t("dougCentral.roster.label")} data-count={Math.min(count, 5)}>
      <ul className="dgc-roster__list">
        {workspaces.map((w) => (
          <li key={`${w.source}:${w.orgId}`}>
            <DougTile w={w} active={activeOrgId === w.orgId} onTalk={onTalk} onEnter={onEnter} />
          </li>
        ))}
        {remote.map((r) => (
          <li key={r.key}>
            <RemoteTile doug={r} onOpen={onRemote} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function DougTile({
  w,
  active,
  onTalk,
  onEnter,
}: {
  w: CentralWorkspace;
  active: boolean;
  onTalk: (orgId: string) => void;
  onEnter: (orgId: string) => void;
}) {
  const { t } = useTranslation();
  const [colorsOpen, setColorsOpen] = useState(false);
  const pulse = dougPulse(w);
  const live = dougIsLive(w);
  const name = dougName(w, t("dougCentral.dougFallback"));
  const style = { "--dgc-doug": DOUG_COLOR_HEX[w.color] } as CSSProperties;
  return (
    <div
      className="dgc-tile vd-card"
      style={style}
      data-dim={dougIsDimmed(w) || undefined}
      data-pulse={pulse.kind}
      aria-current={active || undefined}
    >
      <button
        type="button"
        className="dgc-tile__main"
        onContextMenu={(e) => {
          e.preventDefault();
          setColorsOpen(true);
        }}
        aria-label={t("dougCentral.roster.talk", { workspace: w.name })}
        disabled={!w.doug || w.state === "unavailable" || w.standing === "suspended"}
        onClick={() => onTalk(w.orgId)}
      >
        <DougId color={w.color} name={name} workspace={w.name} size={24} live={live} />
        <span className="dgc-tile__pulse">
          <PulseMark pulse={pulse} />
          <span>{pulseText(t, pulse)}</span>
        </span>
      </button>
      <span className="dgc-tile__tools">
        <ColorMenu w={w} open={colorsOpen} onOpenChange={setColorsOpen} />
        <button
          type="button"
          className="dgc-iconbtn"
          aria-label={t("dougCentral.roster.enter", { workspace: w.name })}
          title={t("dougCentral.roster.enter", { workspace: w.name })}
          disabled={w.standing === "suspended"}
          onClick={() => onEnter(w.orgId)}
        >
          <Icon name="arrowUpRight" size={16} />
        </button>
      </span>
    </div>
  );
}

/** The pulse's small sign before its words: a signal while it works, a check when quiet, a dot otherwise. */
function PulseMark({ pulse }: { pulse: DougPulse }) {
  if (pulse.kind === "working" || pulse.kind === "dougWorking")
    return (
      <span className="dgc-signal" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </span>
    );
  if (pulse.kind === "idle") return <Icon name="check" size={14} className="dgc-tile__check" />;
  if (pulse.kind === "decisions") return <span className="dgc-tile__badge" aria-hidden="true" />;
  return null;
}

/** "Change color": the eight colors and the default; the card changes at once (`withDougColor`), back if refused. */
function ColorMenu({
  w,
  open,
  onOpenChange,
}: {
  w: CentralWorkspace;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const setColor = useSetDougCentralColor();
  const toast = useToast();
  const pick = (color: DougColor | null) =>
    setColor.mutate(
      { orgId: w.orgId, color },
      { onError: () => toast.show(t("dougCentral.roster.colorFailed"), "error") },
    );
  return (
    <Menu
      open={open}
      onOpenChange={onOpenChange}
      align="end"
      label={t("dougCentral.roster.colorTitle")}
      trigger={
        <button
          type="button"
          className="dgc-iconbtn dgc-colorbtn"
          aria-label={t("dougCentral.roster.color")}
          title={t("dougCentral.roster.color")}
        >
          <span className="dgc-swatch" style={{ background: DOUG_COLOR_HEX[w.color] }} />
        </button>
      }
    >
      <MenuHeading>{t("dougCentral.roster.colorTitle")}</MenuHeading>
      {DOUG_COLORS.map((c) => (
        <MenuItem
          key={c}
          leading={<span className="dgc-swatch" style={{ background: DOUG_COLOR_HEX[c] }} />}
          current={w.colorChosen && w.color === c}
          onSelect={() => pick(c)}
        >
          {t(`dougCentral.roster.colors.${c}`)}
        </MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem icon="undo" current={!w.colorChosen} onSelect={() => pick(null)}>
        {t("dougCentral.roster.colorDefault")}
      </MenuItem>
    </Menu>
  );
}

/** Another account's or server's workspace: its Doug in a color of its own, its unread count, opened over there. */
function RemoteTile({ doug, onOpen }: { doug: RemoteDoug; onOpen: (doug: RemoteDoug) => void }) {
  const { t } = useTranslation();
  const style = { "--dgc-doug": DOUG_COLOR_HEX[doug.color] } as CSSProperties;
  const line =
    doug.state === "signedOut"
      ? t("dougCentral.switcher.signedOut")
      : doug.state === "offline"
        ? t("dougCentral.switcher.offline")
        : doug.unread > 0
          ? t("dougCentral.roster.pulse.unread", { count: doug.unread })
          : doug.where;
  return (
    <div className="dgc-tile dgc-tile--remote vd-card" style={style} data-dim={doug.state !== "ok" || undefined}>
      <button
        type="button"
        className="dgc-tile__main"
        aria-label={t("dougCentral.roster.enter", { workspace: doug.name })}
        onClick={() => onOpen(doug)}
      >
        <DougId color={doug.color} name={t("dougCentral.dougFallback")} workspace={doug.name} size={24} />
        <span className="dgc-tile__pulse">
          <span>{line}</span>
        </span>
      </button>
      <span className="dgc-tile__tools">
        <span className="dgc-tag">{t("dougCentral.switcher.elsewhere")}</span>
      </span>
    </div>
  );
}
