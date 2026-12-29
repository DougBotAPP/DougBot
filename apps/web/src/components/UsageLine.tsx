import type { ConversationContextStatus, UsageSummary } from "@dougbot/client";
import { useContextStatus, useConversationUsage } from "@dougbot/client";
import { formatInt, formatTokensShort } from "@dougbot/client/lib/format";
import { formatUsageUsd, usageDetail, usageHasData, usageLine, usageMoney } from "@dougbot/client/lib/usage";
import { Button, cx, Icon, Popover, Tip } from "@dougbot/ui";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import "@/components/usage-line.css";

/** The whole detail behind a use line: input, output, the cache, every model and the price applied. */
function UsageTipBody({ usage, line, period }: { usage: UsageSummary; line: string; period?: "today" }) {
  const { t, i18n } = useTranslation();
  const parts = usageDetail(t, i18n.language, usage);
  return (
    <span className="usage-tip__body">
      {period && <span className="usage-tip__period">{t("usageSummary.today")}</span>}
      <span className="usage-tip__total">{line}</span>
      <span className="usage-tip__parts">
        {parts.map((part) => (
          <span key={`${part.label}:${part.value}`} className="usage-tip__part">
            <span className="usage-tip__label">{part.label}</span>
            <span className="usage-tip__value">{part.value}</span>
          </span>
        ))}
      </span>
      {usage.estimated && <span className="usage-tip__note">{t("usageViews.agent.estimateShort")}</span>}
    </span>
  );
}

function UsageRow({
  label,
  value,
  title,
  kind,
  cost,
}: {
  label: string;
  value: string;
  title?: string;
  kind?: string;
  cost?: string | null;
}) {
  return (
    <div className="usage-card__row" data-kind={kind}>
      <dt>{label}</dt>
      <dd title={title}>
        {value}
        {cost && <span className="usage-card__row-cost">{cost}</span>}
      </dd>
    </div>
  );
}

function SessionUsage({ usage }: { usage: UsageSummary }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const money = usageMoney(t, locale, usage);
  const total = formatInt(locale, usage.tokens);
  const [before, after] = t("usageViews.tokens", { tokens: total }).split(total);
  const cache = usage.cacheReadTokens + usage.cacheWriteTokens;
  const single = usage.models.length === 1;
  const price = single ? usage.models[0]?.price : null;
  const parts: { kind: string; label: string; tokens: number; title?: string }[] = [
    { kind: "input", label: t("usageSummary.input"), tokens: usage.inputTokens },
    { kind: "output", label: t("usageSummary.output"), tokens: usage.outputTokens },
  ];
  if (cache > 0) {
    parts.push({
      kind: "cache",
      label: t("usageViews.cache.title"),
      tokens: cache,
      title: t("usageViews.cache.counts", {
        read: formatInt(locale, usage.cacheReadTokens),
        written: formatInt(locale, usage.cacheWriteTokens),
        fresh: formatInt(locale, usage.inputTokens),
      }),
    });
  }
  return (
    <>
      <div className="usage-card__head">
        <span>
          {t("usageSummary.session")}
          <span className="usage-card__total">
            {before}
            <b>{total}</b>
            {after}
          </span>
        </span>
        {money && (
          <span className="usage-card__cost">
            {usage.estimated ? t("usageSummary.estimate") : t("runUsage.columns.cost")}
            <b>{money}</b>
          </span>
        )}
      </div>
      <div className="usage-card__bar" aria-hidden="true">
        {parts.map(({ kind, tokens }) =>
          tokens > 0 ? <span key={kind} data-kind={kind} style={{ flexGrow: tokens }} /> : null,
        )}
      </div>
      <dl aria-label={t("usageSummary.consumption")}>
        {parts.map(({ kind, label, tokens, title }) => (
          <UsageRow key={kind} kind={kind} label={label} value={formatInt(locale, tokens)} title={title} />
        ))}
      </dl>
      {usage.models.length > 0 && (
        <div className="usage-card__section">
          {!single && <span>{t("usageViews.cache.byModel")}</span>}
          <dl>
            {usage.models.map((model) => {
              const short = model.model.split("/").pop() ?? model.model;
              return (
                <UsageRow
                  key={`${model.provider}:${model.model}:${model.plan ? "plan" : "api"}`}
                  label={single ? t("usageViews.cache.byModel") : short}
                  value={single ? short : t("usageViews.tokens", { tokens: formatInt(locale, model.tokens) })}
                  title={model.model}
                  cost={single ? null : usageMoney(t, locale, { costUsd: model.costUsd, estimated: model.plan })}
                />
              );
            })}
          </dl>
        </div>
      )}
      {price && (
        <div className="usage-card__section">
          <span>
            {t("usageSummary.rate")} ({t("usageSummary.perMillion")})
          </span>
          <dl>
            <UsageRow label={t("usageSummary.input")} value={formatUsageUsd(locale, price.input)} />
            <UsageRow label={t("usageSummary.output")} value={formatUsageUsd(locale, price.output)} />
          </dl>
        </div>
      )}
    </>
  );
}

/**
 * A conversation's use, one quiet line: "12,4 mil tokens · ≈ US$ 0,04". Opening it (a resting pointer, the keys'
 * focus, a tap or a long press) shows input, output, the cache, every model and the price that amount came from.
 * Nothing to show (no call, an older server): no line, no empty space.
 */
export function UsageLine({
  usage,
  className,
  compact = false,
  period,
}: {
  usage?: UsageSummary | null;
  className?: string;
  /** Only the tokens in the line (a narrow header); the tip keeps the amount and the detail. */
  compact?: boolean;
  /** The window the amount covers, when it isn't the conversation since it began ("today" for a sidebar section). */
  period?: "today";
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const line = usageLine(t, i18n.language, usage);
  if (!line || !usageHasData(usage)) return null;
  const shown = compact ? t("usageViews.tokens", { tokens: formatTokensShort(t, i18n.language, usage.tokens) }) : line;
  return (
    <Tip
      button
      open={open}
      look="ac-msg__tip usage-tip"
      align="end"
      tip={<UsageTipBody usage={usage} line={line} period={period} />}
    >
      <button
        type="button"
        className={cx("usage-line", className)}
        aria-label={period ? `${t("usageSummary.today")}: ${line}` : line}
        onClick={() => setOpen((was) => !was)}
      >
        {shown}
      </button>
    </Tip>
  );
}

/** The tokens of a section, quiet, inside its own control (a sidebar tab): the tip has the amount and the detail. */
export function UsageBadge({
  usage,
  period,
  className,
}: {
  usage?: UsageSummary | null;
  period?: "today";
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const line = usageLine(t, i18n.language, usage);
  if (!line || !usageHasData(usage)) return null;
  return (
    <Tip look="ac-msg__tip usage-tip" align="end" tip={<UsageTipBody usage={usage} line={line} period={period} />}>
      <span className={cx("usage-badge", className)}>{formatTokensShort(t, i18n.language, usage.tokens)}</span>
    </Tip>
  );
}

function contextWindow(session?: ConversationContextStatus["session"]) {
  if (!session) return null;
  const { usedTokens: used, effectiveWindowTokens: limit } = session;
  if (used == null || !Number.isFinite(used) || used < 0) return null;
  if (limit == null || !Number.isFinite(limit) || limit <= 0) return null;
  const percent = Math.min(100, (used / limit) * 100);
  return { used, limit, percent: percent < 1 ? percent : Math.round(percent) };
}

export function ComposerUsage({
  channelId,
  threadId,
  agentId,
  className,
  enabled = true,
}: {
  channelId: string;
  threadId?: string | null;
  agentId?: string;
  className?: string;
  enabled?: boolean;
}) {
  const { org } = useOrg();
  const { t, i18n } = useTranslation();
  const { data } = useConversationUsage(org.id, channelId, threadId, { enabled });
  const { data: status } = useContextStatus(
    org.id,
    channelId,
    { threadId: threadId ?? null, agentId },
    enabled && Boolean(agentId),
  );
  const button = useRef<HTMLButtonElement>(null);
  const closingFromTrigger = useRef(false);
  const [everOpened, setEverOpened] = useState(false);
  const [open, setOpen] = useState(false);
  const [sideOffset, setSideOffset] = useState<number>();
  const [anchorStyle, setAnchorStyle] = useState<CSSProperties>();
  const context = contextWindow(status?.session);
  useEffect(() => {
    if (!open) return;
    const sync = () => {
      const trigger = button.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      setAnchorStyle({
        position: "fixed",
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        pointerEvents: "none",
        visibility: "hidden",
      });
      const box = trigger.parentElement?.querySelector(":scope > .ac-composer")?.getBoundingClientRect();
      if (box) setSideOffset(rect.top - box.top + 8);
    };
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [open]);
  if (!context && !usageHasData(data)) return null;
  const session = t("usageSummary.session");
  const label = t("agentPage.work.brain.context");
  const locale = i18n.language;
  const occupancy =
    context &&
    t("slashCard.context.occupancy", {
      used: formatInt(locale, context.used),
      window: formatInt(locale, context.limit),
      percent: context.percent > 0 && context.percent < 1 ? "<1" : context.percent,
    });
  const description = occupancy ? `${label}: ${occupancy}` : undefined;
  const measureAnchor = () => {
    const trigger = button.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    setAnchorStyle({
      position: "fixed",
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      pointerEvents: "none",
      visibility: "hidden",
    });
    const box = trigger.parentElement?.querySelector(":scope > .ac-composer")?.getBoundingClientRect();
    if (!box) return;
    // Over the box, however tall its text made it.
    setSideOffset(rect.top - box.top + 8);
  };
  return (
    <>
      <Button
        ref={button}
        size="sm"
        variant="ghost"
        iconOnly
        className={cx("composer-usage__trigger", className)}
        aria-label={session}
        aria-description={description}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-state={open ? "open" : "closed"}
        title={description ?? session}
        onPointerDown={() => {
          closingFromTrigger.current = open;
        }}
        onClick={() => {
          if (closingFromTrigger.current) {
            closingFromTrigger.current = false;
            setOpen(false);
            return;
          }
          const next = !open;
          if (next) {
            measureAnchor();
            setEverOpened(true);
          }
          setOpen(next);
        }}
      >
        <Icon name="chart" />
      </Button>
      {everOpened && (
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) {
              queueMicrotask(() => {
                const active = document.activeElement;
                if (!active || active === document.body || active.getAttribute("aria-hidden") === "true") {
                  button.current?.focus({ preventScroll: true });
                }
              });
            }
          }}
          side="top"
          align="end"
          sideOffset={sideOffset}
          label={session}
          className="composer-usage__pop"
          trigger={<span aria-hidden="true" style={anchorStyle} />}
        >
          {open && (
            <div className="usage-card">
              {context && (
                <div className="usage-card__context">
                  <div className="usage-card__head">
                    <span>{label}</span>
                    {status?.agent && <span title={status.agent.name}>{status.agent.name}</span>}
                  </div>
                  <strong>{occupancy}</strong>
                </div>
              )}
              {usageHasData(data) && <SessionUsage usage={data} />}
            </div>
          )}
        </Popover>
      )}
    </>
  );
}

/** A task's or an ended task's use, as the task manager already carries it. */
export function TaskUsage({ usage, className }: { usage?: UsageSummary | null; className?: string }) {
  return usageHasData(usage) ? <UsageLine usage={usage} className={className} /> : null;
}
