import { useDecideDougCentral } from "@dougbot/client";
import { type DougCentralUrgency, dougCentralUrgency } from "@dougbot/client/lib/doug-central";
import {
  approveNeedsConfirm,
  type CentralFollowUpGroup,
  decisionPlace,
  delegateGroups,
} from "@dougbot/client/lib/doug-central-view";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, DougTileLogo, Icon, type IconName, Menu, MenuItem, TabPanel, Tabs } from "@dougbot/ui";
import { DOUG_COLOR_HEX } from "@dougbot/ui/brand/doug-colors";
import type { TFunction } from "i18next";
import { type CSSProperties, lazy, Suspense, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";
import { ActivityList, type ActivityTab } from "./Activity";
import type { DecisionSheet } from "./DecisionDialogs";
import { FollowUps } from "./FollowUps";
import { type CentralDecision, type CentralWorkspace, dougName, useOpenPlace } from "./model";
import { DougId } from "./Roster";

const LazyDecisionDialogs = lazy(() => import("./DecisionDialogs").then((m) => ({ default: m.DecisionDialogs })));

const dueDateFormats = new Map<string, Intl.DateTimeFormat>();
const dueTimeFormats = new Map<string, Intl.DateTimeFormat>();
function formatDueDate(locale: string, date: Date) {
  let fmt = dueDateFormats.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
    dueDateFormats.set(locale, fmt);
  }
  return fmt.format(date);
}
function formatDueTime(locale: string, date: Date) {
  let fmt = dueTimeFormats.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
    dueTimeFormats.set(locale, fmt);
  }
  return fmt.format(date);
}

export type TriageTab = "decisions" | ActivityTab;

const KIND_ICON: Record<CentralDecision["kind"], IconName> = {
  approval: "approve",
  proposal: "decide",
  portal: "portalHouse",
};

/** "Até 10h", "Até 22 dez", "Atrasada": how soon a decision is due, in the person's language. */
export function dueText(t: TFunction, locale: string, dueAt: string | null, now = new Date()) {
  const urgency = dougCentralUrgency(dueAt, now);
  if (urgency === "none" || !dueAt) return null;
  if (urgency === "overdue") return { urgency, text: t("dougCentral.triage.due.overdue") };
  const at = new Date(dueAt);
  if (urgency === "later") {
    const date = formatDueDate(locale, at);
    return { urgency, text: t("dougCentral.triage.due.byDate", { date }) };
  }
  const time = formatDueTime(locale, at);
  return { urgency, text: t("dougCentral.triage.due.byTime", { time }) };
}

function DueBadge({ dueAt }: { dueAt: string | null }) {
  const { t, i18n } = useTranslation();
  const due = dueText(t, i18n.language, dueAt);
  if (!due) return null;
  return (
    <span className="dgc-due" data-urgency={due.urgency satisfies DougCentralUrgency}>
      <Icon name="clock" size={14} />
      {due.text}
    </span>
  );
}

/**
 * The triage (docs/adr/doug-0212-doug-central.md §3, addendum 2026-12-18): what waits on the person across every
 * workspace in one order, the first one large with its actions, the rest in a queue under it. A press on the queue
 * brings one up; ← and → move through them. "Selecionar" hands several to their Dougs at once.
 */
export function Triage({
  followUps,
  decisions,
  workspaces,
  unavailable,
  tab,
  onTab,
  activityCounts,
  onTalk,
}: {
  followUps: CentralFollowUpGroup[];
  decisions: CentralDecision[];
  workspaces: CentralWorkspace[];
  unavailable: number;
  tab: TriageTab;
  onTab: (tab: TriageTab) => void;
  activityCounts: { inProgress: number; done: number } | null;
  onTalk: (orgId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const decide = useDecideDougCentral();
  const toast = useToast();
  const [heroKey, setHeroKey] = useState<string | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [sheet, setSheet] = useState<DecisionSheet | null>(null);
  const openPlace = useOpenPlace();
  const heroIndex = Math.max(
    0,
    decisions.findIndex((d) => d.key === heroKey),
  );
  const hero = decisions[heroIndex] ?? null;
  const queue = decisions.filter((d) => d !== hero);
  const byOrg = useMemo(() => new Map(workspaces.map((w) => [w.orgId, w])), [workspaces]);

  // A decided or delegated decision leaves the list: the selection keeps only what is still there.
  useEffect(() => {
    const valid = new Set(decisions.map((d) => d.key));
    setSelected((s) => {
      if (s.size === 0) return s;
      const still = new Set([...s].filter((k) => valid.has(k)));
      return still.size === s.size ? s : still;
    });
  }, [decisions]);

  // ← and → through the decisions, Esc back to the first (or out of selecting): never while typing or in a sheet.
  useEffect(() => {
    if (tab !== "decisions") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      // A field, a sheet, a menu or the tabs (whose own arrows move between tabs) keep their keys.
      const target = e.target instanceof Element ? e.target : null;
      if (
        target?.closest(
          "input, textarea, select, [contenteditable='true'], [role='dialog'], [role='menu'], [role='tablist']",
        )
      )
        return;
      if (document.querySelector("[role='dialog']")) return;
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        if (decisions.length < 2 || selecting) return;
        e.preventDefault();
        const step = e.key === "ArrowRight" ? 1 : -1;
        const next = decisions[(heroIndex + step + decisions.length) % decisions.length];
        if (next) setHeroKey(next.key);
      } else if (e.key === "Escape") {
        if (selecting) {
          setSelecting(false);
          setSelected(new Set());
        } else setHeroKey(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab, decisions, heroIndex, selecting]);

  // The press on Aprovar is the yes for a plain decision; a sensitive one, or one with a draft, asks once more.
  const act = (kind: "approve" | "adjust" | "refuse" | "delegate", d: CentralDecision) => {
    if (kind === "delegate") setSheet({ kind, decisions: [d] });
    else if (kind === "approve" && !approveNeedsConfirm(d))
      decide.mutate(
        { orgId: d.orgId, kind: d.kind, targetId: d.targetId, decision: "approve" },
        {
          onSuccess: () => toast.show(t("dougCentral.triage.done.approve"), "success"),
          onError: (error) => toast.show(errorText(t, error, i18n.language), "error"),
        },
      );
    else setSheet({ kind, decision: d });
  };
  const toggle = (key: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const chosen = decisions.filter((d) => selected.has(d.key));
  const delegable = chosen.filter((d) => d.actions.includes("delegate"));

  return (
    <section className="dgc-triage" aria-label={t("dougCentral.triage.label")}>
      <Tabs
        value={tab}
        onValueChange={onTab}
        label={t("dougCentral.triage.label")}
        lens
        lensKey="doug-central"
        bar="dgc-triage__tabs"
        items={[
          { value: "decisions", label: t("dougCentral.triage.tabs.decisions"), count: decisions.length },
          {
            value: "inProgress",
            label: t("dougCentral.triage.tabs.inProgress"),
            ...(activityCounts ? { count: activityCounts.inProgress } : {}),
          },
          {
            value: "done",
            label: t("dougCentral.triage.tabs.done"),
            ...(activityCounts ? { count: activityCounts.done } : {}),
          },
        ]}
      >
        {tab === "decisions" && decisions.length > 1 && (
          <div className="dgc-triage__select">
            <Button
              size="sm"
              variant={selecting ? "default" : "ghost"}
              onClick={() => {
                setSelecting((v) => !v);
                setSelected(new Set());
              }}
            >
              {selecting ? t("dougCentral.triage.cancelSelect") : t("dougCentral.triage.select")}
            </Button>
          </div>
        )}
        <TabPanel value={tab}>
          {unavailable > 0 && (
            <p className="dgc-notice dgc-notice--quiet" role="status">
              <Icon name="alert" size={16} />
              <span>{t("dougCentral.triage.unavailable", { count: unavailable })}</span>
            </p>
          )}

          {tab !== "decisions" ? (
            <ActivityList tab={tab} workspaces={workspaces} />
          ) : decisions.length === 0 ? (
            followUps.length ? null : (
              <CaughtUp working={activityCounts?.inProgress ?? 0} onTab={onTab} />
            )
          ) : selecting ? (
            <>
              <ul className="dgc-queue" aria-label={t("dougCentral.triage.queue")}>
                {decisions.map((d) => (
                  <li key={d.key}>
                    <QueueRow
                      d={d}
                      w={byOrg.get(d.orgId)}
                      checked={selected.has(d.key)}
                      disabled={!d.actions.includes("delegate")}
                      onPress={() => d.actions.includes("delegate") && toggle(d.key)}
                    />
                  </li>
                ))}
              </ul>
              <div className="dgc-batch vd-card" role="toolbar" aria-label={t("dougCentral.triage.delegateSelected")}>
                <span className="dgc-batch__count" aria-live="polite">
                  {t("dougCentral.triage.selected", { count: chosen.length })}
                </span>
                <span className="dgc-batch__orgs">
                  {delegateGroups(chosen, workspaces).map((g) =>
                    g.color ? <DougTileLogo key={g.orgId} color={g.color} size={20} label={g.name} /> : null,
                  )}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setSelected(new Set(decisions.filter((d) => d.actions.includes("delegate")).map((d) => d.key)))
                  }
                >
                  {t("dougCentral.triage.selectAll")}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  icon="doug"
                  disabled={delegable.length === 0}
                  onClick={() => setSheet({ kind: "delegate", decisions: delegable })}
                >
                  {t("dougCentral.triage.delegateSelected")}
                </Button>
              </div>
            </>
          ) : (
            hero && (
              <>
                <HeroDecision
                  d={hero}
                  w={byOrg.get(hero.orgId)}
                  index={heroIndex}
                  total={decisions.length}
                  onAct={act}
                  onOpen={() => openPlace(decisionPlace(hero))}
                  onTalk={onTalk}
                  onStep={(step) => {
                    const next = decisions[(heroIndex + step + decisions.length) % decisions.length];
                    if (next) setHeroKey(next.key);
                  }}
                />
                {queue.length > 0 && (
                  <div className="dgc-queue-wrap">
                    <h3 className="dgc-label">{t("dougCentral.triage.queue")}</h3>
                    <ul className="dgc-queue">
                      {queue.map((d) => (
                        <li key={d.key}>
                          <QueueRow d={d} w={byOrg.get(d.orgId)} onPress={() => setHeroKey(d.key)} />
                        </li>
                      ))}
                    </ul>
                    <p className="dgc-hint dgc-keys">{t("dougCentral.triage.keys")}</p>
                  </div>
                )}
              </>
            )
          )}
          {tab === "decisions" && (!selecting || !decisions.length) && followUps.length > 0 && (
            <FollowUps groups={followUps} />
          )}
        </TabPanel>
      </Tabs>
      {sheet && (
        <Suspense fallback={null}>
          <LazyDecisionDialogs
            sheet={sheet}
            workspaces={workspaces}
            onClose={() => setSheet(null)}
            onDone={() => {
              setSelecting(false);
              setSelected(new Set());
            }}
          />
        </Suspense>
      )}
    </section>
  );
}

/**
 * The decision in front: its Doug and workspace, how soon it's due, what it is and, for a draft or a client's words,
 * the text itself to read; then its actions, approving first. A sensitive one, or one with a draft, asks once more.
 */
function HeroDecision({
  d,
  w,
  index,
  total,
  onAct,
  onOpen,
  onTalk,
  onStep,
}: {
  d: CentralDecision;
  w: CentralWorkspace | undefined;
  index: number;
  total: number;
  onAct: (kind: "approve" | "adjust" | "refuse" | "delegate", d: CentralDecision) => void;
  onOpen: () => void;
  onTalk: (orgId: string) => void;
  onStep: (step: 1 | -1) => void;
}) {
  const { t } = useTranslation();
  const color = w?.color ?? "green";
  const style = { "--dgc-doug": DOUG_COLOR_HEX[color] } as CSSProperties;
  const can = (a: CentralDecision["actions"][number]) => d.actions.includes(a);
  const sensitive = approveNeedsConfirm(d);
  const titleId = `dgc-hero-${d.key.replace(/[^\w-]/g, "")}`;
  return (
    <article className="dgc-hero vd-card" style={style} aria-labelledby={titleId} data-risk={d.risk}>
      <div className="dgc-hero__art" aria-hidden="true">
        <span className="dgc-hero__kind">
          <Icon name={KIND_ICON[d.kind]} size={20} />
        </span>
        <DougTileLogo color={color} size={56} />
        {d.client && <span className="dgc-hero__client">{d.client}</span>}
      </div>
      <div className="dgc-hero__body">
        <div className="dgc-hero__top">
          <button type="button" className="dgc-hero__by" onClick={() => onTalk(d.orgId)}>
            <DougId
              color={color}
              name={dougName(w, t("dougCentral.dougFallback"))}
              workspace={w?.name ?? ""}
              size={20}
            />
            <Icon name="chevronRight" size={14} />
          </button>
          <DueBadge dueAt={d.dueAt} />
        </div>
        <span className="dgc-hero__kindname">
          {t(`dougCentral.triage.kinds.${d.kind}`)}
          {d.agent ? ` · ${t("dougCentral.triage.from", { agent: d.agent.name })}` : ""}
        </span>
        <h2 id={titleId} className="dgc-hero__title">
          {d.title}
        </h2>
        {d.detail && (
          <blockquote className="dgc-hero__detail" data-outside={d.outside || undefined}>
            {d.outside && <span className="dgc-hero__outside">{t("dougCentral.triage.outside")}</span>}
            <p>{d.detail}</p>
          </blockquote>
        )}
        <div className="dgc-hero__flags">
          {d.risk === "high" && (
            <span className="dgc-flag dgc-flag--risk">
              <Icon name="shield" size={14} />
              {t("dougCentral.triage.sensitive")}
            </span>
          )}
          {d.review && (
            <span className="dgc-flag">
              <Icon name="eye" size={14} />
              {t("dougCentral.triage.review")}
            </span>
          )}
          <button type="button" className="dgc-textlink" onClick={onOpen}>
            {t(`dougCentral.triage.openPlace.${d.open.place}`)}
            <Icon name="arrowUpRight" size={14} />
          </button>
        </div>
        <div className="dgc-hero__actions">
          {can("approve") && (
            <Button
              variant="primary"
              icon="check"
              onClick={() => onAct("approve", d)}
              aria-haspopup={sensitive ? "dialog" : undefined}
            >
              {t("dougCentral.triage.approve")}
            </Button>
          )}
          {can("adjust") && (
            <Button icon="edit" onClick={() => onAct("adjust", d)} aria-haspopup="dialog">
              {t("dougCentral.triage.adjust")}
            </Button>
          )}
          {can("delegate") && (
            <Button icon="doug" onClick={() => onAct("delegate", d)} aria-haspopup="dialog">
              {t("dougCentral.triage.delegate")}
            </Button>
          )}
          {can("refuse") && (
            <Menu
              align="end"
              label={t("dougCentral.triage.more")}
              trigger={<Button variant="ghost" iconOnly icon="more" aria-label={t("dougCentral.triage.more")} />}
            >
              <MenuItem icon="close" danger onSelect={() => onAct("refuse", d)}>
                {t("dougCentral.triage.refuse")}
              </MenuItem>
            </Menu>
          )}
          {total > 1 && (
            <span className="dgc-hero__steps">
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                icon="chevronLeft"
                aria-label={t("dougCentral.triage.previous")}
                onClick={() => onStep(-1)}
              />
              <span className="dgc-hero__pos">
                {index + 1}/{total}
              </span>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                icon="chevronRight"
                aria-label={t("dougCentral.triage.next")}
                onClick={() => onStep(1)}
              />
            </span>
          )}
        </div>
      </div>
    </article>
  );
}

function QueueRow({
  d,
  w,
  checked,
  disabled,
  onPress,
}: {
  d: CentralDecision;
  w: CentralWorkspace | undefined;
  checked?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  const color = w?.color ?? "green";
  const style = { "--dgc-doug": DOUG_COLOR_HEX[color] } as CSSProperties;
  const selecting = checked !== undefined;
  return (
    <button
      type="button"
      className="dgc-item vd-card"
      style={style}
      onClick={onPress}
      disabled={disabled}
      aria-pressed={selecting ? checked : undefined}
      data-risk={d.risk}
    >
      <span className="dgc-item__swatch" aria-hidden="true">
        {selecting ? (
          <span className="dgc-check" data-on={checked || undefined}>
            {checked && <Icon name="check" size={14} />}
          </span>
        ) : (
          <DougTileLogo color={color} size={24} />
        )}
      </span>
      <span className="dgc-item__text">
        <b className="ac-captop">{d.title}</b>
        <small>
          <span className="dgc-ws">{w?.name ?? ""}</span>
          {" · "}
          {t(`dougCentral.triage.kinds.${d.kind}`)}
        </small>
      </span>
      <span className="dgc-item__end">
        <DueBadge dueAt={d.dueAt} />
        {!selecting && <Icon name="chevronRight" size={16} />}
      </span>
    </button>
  );
}

/** "Você está em dia.": the calm end of the triage, with the way to what the Dougs are doing. */
function CaughtUp({ working, onTab }: { working: number; onTab: (tab: TriageTab) => void }) {
  const { t } = useTranslation();
  return (
    <div className="dgc-empty">
      <span className="dgc-empty__mark vd-card" aria-hidden="true">
        <DougTileLogo color="green" size={40} />
      </span>
      <h2>{t("dougCentral.triage.empty.title")}</h2>
      <p>{t("dougCentral.triage.empty.body")}</p>
      <div className="dgc-empty__acts">
        {working > 0 && (
          <Button onClick={() => onTab("inProgress")}>
            {t("dougCentral.triage.empty.follow", { count: working })}
          </Button>
        )}
        <Button variant="ghost" onClick={() => onTab("done")}>
          {t("dougCentral.triage.empty.history")}
        </Button>
      </div>
    </div>
  );
}
