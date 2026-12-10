import type { UsageSummary } from "@dougbot/client";
import { useConversationUsage } from "@dougbot/client";
import { formatTokensShort } from "@dougbot/client/lib/format";
import { usageDetail, usageHasData, usageLine } from "@dougbot/client/lib/usage";
import { cx, Tip } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import "@/components/usage-line.css";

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
  const parts = usageDetail(t, i18n.language, usage);
  return (
    <Tip
      button
      open={open}
      look="ac-msg__tip usage-tip"
      align="end"
      tip={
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
      }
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

/** A conversation's (a thread's, or a channel's main timeline's) use, read when it is shown and refreshed quietly. */
export function ConversationUsage({
  channelId,
  threadId,
  className,
  enabled = true,
}: {
  channelId: string;
  threadId?: string | null;
  className?: string;
  enabled?: boolean;
}) {
  const { org } = useOrg();
  const { data } = useConversationUsage(org.id, channelId, threadId, { enabled });
  return usageHasData(data) ? <UsageLine usage={data} className={className} /> : null;
}

/** A task's or an ended task's use, as the task manager already carries it. */
export function TaskUsage({ usage, className }: { usage?: UsageSummary | null; className?: string }) {
  return usageHasData(usage) ? <UsageLine usage={usage} className={className} /> : null;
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
  const parts = usageDetail(t, i18n.language, usage);
  return (
    <Tip
      look="ac-msg__tip usage-tip"
      align="end"
      tip={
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
      }
    >
      <span className={cx("usage-badge", className)}>
        {t("usageViews.tokens", { tokens: formatTokensShort(t, i18n.language, usage.tokens) })}
      </span>
    </Tip>
  );
}
