import type {
  AlertMessageRef,
  AppNotification,
  NotificationActor,
  RoutineAlertCard as RoutineAlertCardData,
} from "@dougbot/client";
import {
  type OpenTarget,
  routineAlertRefTarget,
  routineAlertRunTarget,
  routineAlertSettingsTarget,
} from "@dougbot/client/lib/notifications";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Button, cx, Icon, Menu, MenuItem } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import type { useDirectory } from "@/hooks/useDirectory";
import "./routine-alert-card.css";

type Dir = ReturnType<typeof useDirectory>;

const nameOf = (t: TFunction, dir: Dir, a: NotificationActor | undefined) =>
  !a
    ? ""
    : a.type === "agent"
      ? shownName(dir.anyAgent(a.id)?.name ?? t("channel.unknownAgent"))
      : (dir.memberById.get(a.id)?.name ?? t("channel.unknownPerson"));

type SnoozeChoice = "tomorrow" | "custom";

function toNavigateArgs(orgId: string, target: OpenTarget) {
  const params = "params" in target ? { orgId, ...target.params } : { orgId };
  const search = "search" in target ? target.search : undefined;
  return { to: target.to, params, ...(search ? { search } : {}) } as never;
}

/** Smooth SVG sparkline for budget routine alert cards. */
function BudgetSparkline({ series }: { series: number[] }) {
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = max - min || 1;
  const w = 220;
  const h = 44;
  const pad = 4;
  const pts = series.map((v, i) => {
    const x = pad + (i / Math.max(1, series.length - 1)) * (w - pad * 2);
    const y = h - pad - ((v - min) / span) * (h - pad * 2);
    return [x, y] as const;
  });
  const d = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1];
  return (
    <svg className="ra-spark" viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <path
        d={d}
        fill="none"
        stroke="var(--vd-green, var(--accent))"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {last && <circle cx={last[0]} cy={last[1]} r="3.5" fill="var(--vd-green, var(--accent))" />}
    </svg>
  );
}

/**
 * Ready-to-decide Vidro card for a `routine_alert` on Decisões (docs/adr/doug-0165-routine-alerts.md, addendum 2026-12-15):
 * shows the agent avatar and name, routine name, destination link (validated ref or Execuções run), real explanation
 * (`latest.text`, never duplicating `title`), structured card stage when present, inline DM reply, and explicit Feito.
 */
export function RoutineAlertCard({
  n,
  dir,
  when,
  busy,
  sending,
  cur,
  fresh,
  leaving,
  onReplySend,
  onDone,
  onSnooze,
  onOpen,
}: {
  n: AppNotification;
  dir: Dir;
  when: string;
  busy: boolean;
  sending: boolean;
  cur?: boolean;
  fresh?: boolean;
  leaving?: boolean;
  onReplySend: (text: string) => void;
  onDone: () => void;
  onSnooze: (choice: SnoozeChoice) => void;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();

  const first = n.actors[0];
  const agentId = n.source.agentId ?? (first?.type === "agent" ? first.id : null);
  const agentName = first
    ? shownName(nameOf(t, dir, first))
    : agentId
      ? shownName(dir.anyAgent(agentId)?.name ?? t("channel.unknownAgent"))
      : "";
  const execAgent = n.latest.executorAgentId ? dir.anyAgent(n.latest.executorAgentId) : undefined;
  const replyAgentId = execAgent?.id ?? agentId;
  const replyAgentName = execAgent ? shownName(execAgent.name) : agentName;

  const routineName = n.source.label?.trim() || t("notifications.source.routine");
  const title = (n.latest.title ?? n.latest.text ?? routineName).trim();
  const detail = n.latest.text && n.latest.text.trim() !== title ? n.latest.text.trim() : null;
  const card = n.latest.card as RoutineAlertCardData | undefined;
  const reply = n.latest.reply;

  const refTarget = routineAlertRefTarget(n);
  const runTarget = routineAlertRunTarget(n);
  const settingsTarget = routineAlertSettingsTarget(n);
  const externalUrl = n.source.url && /^https:\/\//i.test(n.source.url) ? n.source.url : null;
  const whereLabel =
    card?.whereLabel ??
    n.source.refLabel ??
    (refTarget
      ? t("decisionsPage.routineAlert.openTarget")
      : externalUrl
        ? t("decisionsPage.routineAlert.openLink")
        : null);

  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState("");
  const [pickedChoice, setPickedChoice] = useState(0);
  const [checked, setChecked] = useState<Set<number>>(() => {
    const len = card?.kind === "checklist" || card?.kind === "media" ? card.items.length : 0;
    return new Set(Array.from({ length: len }, (_, i) => i));
  });

  const openDestination = () => {
    if (refTarget) {
      void navigate(toNavigateArgs(org.id, refTarget));
      return;
    }
    if (externalUrl) {
      window.open(externalUrl, "_blank", "noopener,noreferrer");
      return;
    }
    onOpen();
  };

  const openDmReply = () => {
    if (!reply) return;
    if (replyAgentId) {
      void navigate({
        to: "/org/$orgId/dm/agent/$agentId",
        params: { orgId: org.id, agentId: replyAgentId },
        search: { m: reply.messageId },
      } as never);
      return;
    }
    void navigate({
      to: "/org/$orgId/c/$channelId",
      params: { orgId: org.id, channelId: reply.channelId },
      search: { m: reply.messageId },
    } as never);
  };

  const toggleIndex = (idx: number) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const submitQuickDecision = () => {
    if (!card) {
      setComposing(true);
      return;
    }
    if (card.kind === "choices") {
      const opt = card.options[pickedChoice];
      if (opt) {
        onReplySend(opt.label);
        return;
      }
    }
    if (card.kind === "checklist" || card.kind === "media") {
      const chosen = card.items.filter((_, i) => checked.has(i)).map((it) => ("label" in it ? it.label : it.title));
      if (chosen.length === 0) return;
      const prefix = card.primaryAction ?? t("decisionsPage.routineAlert.confirm");
      onReplySend(`${prefix}: ${chosen.join(", ")}`);
      return;
    }
    if (card.kind === "conversation") {
      onReplySend(`${card.primaryAction ?? t("decisionsPage.routineAlert.sendDraft")}: "${card.draft}"`);
      return;
    }
    if (card.kind === "diff") {
      onReplySend(`${card.primaryAction ?? t("decisionsPage.routineAlert.applyChange")}: ${card.after.title}`);
      return;
    }
    if (card.kind === "budget") {
      onReplySend(`${card.primaryAction ?? t("decisionsPage.routineAlert.confirm")}: ${card.proposed}`);
      return;
    }
    if (card.primaryAction) {
      onReplySend(card.primaryAction);
      return;
    }
    setComposing(true);
  };

  const submitCustomReply = () => {
    const clean = draft.trim();
    if (!clean || sending) return;
    onReplySend(clean);
    setDraft("");
    setComposing(false);
  };

  const selectedCount = card?.kind === "checklist" || card?.kind === "media" ? checked.size : 1;
  const primaryLabel = card?.primaryAction
    ? card.kind === "checklist" || card.kind === "media"
      ? `${card.primaryAction} (${selectedCount})`
      : card.primaryAction
    : replyAgentName
      ? t("decisionsPage.routineAlert.replyTo", { name: replyAgentName })
      : t("notifications.reply");

  const label = [agentName, title].filter(Boolean).join(": ");

  return (
    <li
      className={cx(
        "ra-item",
        n.readAt === null && "is-unread",
        cur && "is-cur",
        fresh && "is-new",
        leaving && "is-leaving",
      )}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard-navigable decision item (J/K, E, R, Enter)
      tabIndex={0}
      data-n={n.id}
      aria-label={n.readAt === null ? t("notifications.unreadItem", { name: label }) : label}
    >
      <article className="ra-card vd-card">
        <header className="ra-head">
          <span className="ra-by">
            {agentId ? (
              <AgentAvatar agentId={agentId} name={agentName} size="sm" />
            ) : (
              <Icon name="routines" size={16} />
            )}
            {agentName && <b>{agentName}</b>}
            <span>{t("decisionsPage.routineAlert.inRoutine", { routine: routineName })}</span>
            <span className="ra-dot" aria-hidden="true">
              ·
            </span>
            <span>{when}</span>
          </span>
          <span className="ra-where">
            {whereLabel && (
              <button type="button" className="ra-dest" onClick={openDestination}>
                <span>{whereLabel}</span>
                <Icon name="arrowUpRight" size={14} />
              </button>
            )}
            <Menu
              label={t("decisionsPage.routineAlert.more")}
              align="end"
              trigger={
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  icon="more"
                  aria-label={t("decisionsPage.routineAlert.more")}
                  disabled={busy}
                />
              }
            >
              <MenuItem icon="routines" onSelect={() => void navigate(toNavigateArgs(org.id, runTarget))}>
                {t("decisionsPage.routineAlert.openRun")}
              </MenuItem>
              {settingsTarget && (
                <MenuItem icon="edit" onSelect={() => void navigate(toNavigateArgs(org.id, settingsTarget))}>
                  {t("decisionsPage.routineAlert.viewRoutine")}
                </MenuItem>
              )}
              <MenuItem icon="clock" onSelect={() => onSnooze("tomorrow")}>
                {t("notifications.snoozeMenu.tomorrow")}
              </MenuItem>
              <MenuItem icon="calendar" onSelect={() => onSnooze("custom")}>
                {t("proactivity.custom")}
              </MenuItem>
              <MenuItem icon="check" onSelect={onDone}>
                {t("notifications.done")}
              </MenuItem>
            </Menu>
          </span>
        </header>

        <div className="ra-lead">
          <h3 className="ra-title">{title}</h3>
          {detail && <p className="ra-text">{detail}</p>}
        </div>

        {card && (
          <div className="ra-stage">
            {card.kind === "diff" && (
              <div className="ra-diff">
                <div className="ra-diff__side">
                  <b>{card.before.title}</b>
                  {card.before.detail && <span>{card.before.detail}</span>}
                </div>
                <Icon name="arrowRight" size={16} className="ra-diff__arrow" />
                <div className="ra-diff__side ra-diff__side--after">
                  <b>{card.after.title}</b>
                  {card.after.detail && <span>{card.after.detail}</span>}
                </div>
              </div>
            )}

            {card.kind === "conversation" && (
              <div className="ra-conv">
                <div className="ra-conv__head">
                  <b>
                    {card.from}
                    {card.channel ? ` · ${card.channel}` : ""}
                  </b>
                  {card.time && <span>{card.time}</span>}
                </div>
                {card.incoming && <p className="ra-conv__in">{card.incoming}</p>}
                <div className="ra-conv__draft">
                  <p>{card.draft}</p>
                  <span className="ra-conv__draft-tag">
                    <Icon name="edit" size={14} />
                    {t("decisionsPage.routineAlert.draft")}
                  </span>
                </div>
              </div>
            )}

            {card.kind === "budget" && (
              <div className="ra-budget">
                <div className="ra-budget__nums">
                  <div className="ra-budget__col">
                    <small>{t("decisionsPage.routineAlert.current")}</small>
                    <b>{card.current}</b>
                  </div>
                  <Icon name="arrowRight" size={16} className="ra-diff__arrow" />
                  <div className="ra-budget__col ra-budget__col--next">
                    <small>{t("decisionsPage.routineAlert.proposed")}</small>
                    <b>{card.proposed}</b>
                  </div>
                </div>
                {card.series && card.series.length >= 2 && (
                  <div className="ra-budget__chart">
                    <BudgetSparkline series={card.series} />
                    {card.seriesLabel && <small>{card.seriesLabel}</small>}
                  </div>
                )}
              </div>
            )}

            {card.kind === "choices" && (
              <div className="ra-choices">
                {card.options.map((opt, idx) => (
                  <button
                    key={opt.label}
                    type="button"
                    className="ra-choice"
                    aria-pressed={pickedChoice === idx}
                    onClick={() => setPickedChoice(idx)}
                  >
                    {opt.recommended && (
                      <span className="ra-choice__rec">{t("decisionsPage.routineAlert.recommended")}</span>
                    )}
                    <b>{opt.label}</b>
                    {opt.detail && <span>{opt.detail}</span>}
                  </button>
                ))}
              </div>
            )}

            {card.kind === "checklist" && (
              <div className="ra-list">
                {card.items.map((item, idx) => (
                  <button
                    key={item.label}
                    type="button"
                    className="ra-check-row"
                    aria-pressed={checked.has(idx)}
                    onClick={() => toggleIndex(idx)}
                  >
                    <span className="ra-check-row__left">
                      <span className="ra-box" aria-hidden="true">
                        <Icon name="check" size={14} />
                      </span>
                      <span className="ra-check-row__text">
                        <b>{item.label}</b>
                        {item.detail && <span>{item.detail}</span>}
                      </span>
                    </span>
                    {item.tag && <span className="ra-check-row__tag">{item.tag}</span>}
                  </button>
                ))}
              </div>
            )}

            {card.kind === "media" && (
              <div className="ra-media">
                {card.items.map((item, idx) => (
                  <button
                    key={item.title}
                    type="button"
                    className="ra-media-card"
                    aria-pressed={checked.has(idx)}
                    onClick={() => toggleIndex(idx)}
                  >
                    <span className="ra-media-card__title">{item.title}</span>
                    {item.preview && <p className="ra-media-card__preview">{item.preview}</p>}
                    <span className="ra-media-card__foot">
                      <span className="ra-box" aria-hidden="true">
                        <Icon name="check" size={14} />
                      </span>
                      <span>
                        {item.channel && <b>{item.channel}</b>}
                        {item.channel && item.when ? " · " : ""}
                        {item.when}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            )}

            {card.kind === "release" && (
              <div className="ra-release">
                <div className="ra-release__head">
                  <span className="ra-release__branch">{card.branch}</span>
                  {card.summary && <span className="ra-release__summary">{card.summary}</span>}
                </div>
                {card.checks && card.checks.length > 0 && (
                  <div className="ra-pills">
                    {card.checks.map((c) => (
                      <span key={c.label} className={cx("ra-pill", c.tone && `ra-pill--${c.tone}`)}>
                        {c.label}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {card.kind === "access" && (
              <div className="ra-release">
                <span className="ra-release__branch">{card.target}</span>
                {card.scopes && card.scopes.length > 0 && (
                  <div className="ra-pills">
                    {card.scopes.map((s) => (
                      <span key={s} className="ra-pill">
                        {s}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {reply && (
          <div className="ra-replied">
            <span className="ra-replied__text">
              <b>{t("decisionsPage.routineAlert.youReplied")}</b> {reply.text}
            </span>
            <Button size="sm" variant="ghost" onClick={openDmReply}>
              {t("decisionsPage.act.openConversation")}
            </Button>
          </div>
        )}

        {composing && (
          <div className="ra-composer">
            <span className="ra-composer__hint">
              {t("decisionsPage.routineAlert.replyHint", { name: replyAgentName || t("channel.unknownAgent") })}
            </span>
            <textarea
              className="ra-composer__input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={t("decisionsPage.routineAlert.replyPlaceholder", {
                name: replyAgentName || t("channel.unknownAgent"),
              })}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  submitCustomReply();
                } else if (e.key === "Escape") {
                  setComposing(false);
                }
              }}
            />
            <div className="ra-composer__foot">
              <Button size="sm" variant="ghost" onClick={() => setComposing(false)} disabled={sending}>
                {t("common.cancel")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                loading={sending}
                disabled={!draft.trim()}
                onClick={submitCustomReply}
              >
                {t("notifications.composer.send")}
              </Button>
            </div>
          </div>
        )}

        {!composing && (
          <footer className="ra-actions">
            {reply ? (
              <>
                <Button size="sm" variant="primary" icon="check" disabled={busy} onClick={onDone}>
                  {t("notifications.done")}
                </Button>
                {replyAgentId && (
                  <Button size="sm" icon="reply" disabled={sending} onClick={() => setComposing(true)}>
                    {t("decisionsPage.routineAlert.replyAgain")}
                  </Button>
                )}
              </>
            ) : (
              <>
                {replyAgentId && (
                  <Button
                    size="sm"
                    variant="primary"
                    icon={card ? "check" : "reply"}
                    loading={sending}
                    disabled={selectedCount === 0}
                    onClick={submitQuickDecision}
                  >
                    {primaryLabel}
                  </Button>
                )}
                {card ? (
                  replyAgentId && (
                    <Button size="sm" icon="edit" disabled={sending} onClick={() => setComposing(true)}>
                      {card.secondaryAction ?? t("decisionsPage.routineAlert.adjust")}
                    </Button>
                  )
                ) : refTarget || externalUrl ? (
                  <Button size="sm" onClick={openDestination}>
                    {t("decisionsPage.routineAlert.openTarget")}
                  </Button>
                ) : null}
                <Button size="sm" variant="ghost" icon="check" disabled={busy} onClick={onDone}>
                  {t("notifications.done")}
                </Button>
              </>
            )}
            {card?.kind === "budget" && card.note && <span className="ra-actions__note">{card.note}</span>}
          </footer>
        )}
      </article>
    </li>
  );
}

/** Clean glass context line rendered above a user's DM message sent in reply to a `routine_alert`. */
export function AlertRefLine({ alertRef }: { alertRef: AlertMessageRef }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  const from = alertRef.routineName ?? t("notifications.source.routine");
  const open = () => {
    if (!alertRef.routineId) return;
    void navigate({
      to: "/org/$orgId/routines",
      params: { orgId: org.id },
      search: { open: alertRef.routineId, tab: "runs" },
    } as never);
  };
  return (
    <button
      type="button"
      className="msg-quote"
      aria-label={t("decisionsPage.routineAlert.alertRefLabel", { routine: from, title: alertRef.title })}
      onClick={open}
      disabled={!alertRef.routineId}
    >
      <Icon name="routines" size={14} />
      <span className="msg-quote__who" aria-hidden="true">
        {from}
      </span>
      <span className="msg-quote__excerpt" aria-hidden="true">
        {alertRef.title}
      </span>
    </button>
  );
}
