import type { PromptCache } from "@dougbot/client";
import { useModels } from "@dougbot/client";
import { formatPercent, formatTokensShort } from "@dougbot/client/lib/format";
import { cachePercent, showsPromptCache } from "@dougbot/client/lib/prompt-cache";
import { Card, CardHeader, Meter, Segmented } from "@dougbot/ui";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";

/** One row of the card: an agent (its face) or a model, with its month's cache. */
export interface PromptCacheRow {
  key: string;
  name: string;
  face?: ReactNode;
  cache: PromptCache;
}

/**
 * The month's prompt cache (Configurações › Uso, an agent's Uso): how much of what was sent to the AI the provider
 * read from its cache, the counts under it and the same per agent or per model. Hidden while nothing went through a
 * cache.
 */
export function PromptCacheCard({
  id,
  cache,
  byAgent,
  byModel,
  className,
}: {
  id: string;
  className?: string;
  cache: PromptCache | undefined;
  byAgent?: PromptCacheRow[];
  byModel: (PromptCache & { model: string })[];
}) {
  if (!cache || !showsPromptCache(cache)) return null;
  return <PromptCacheCardBody id={id} cache={cache} byAgent={byAgent} byModel={byModel} className={className} />;
}

function PromptCacheCardBody({
  id,
  cache,
  byAgent,
  byModel,
  className,
}: {
  id: string;
  className?: string;
  cache: PromptCache;
  byAgent?: PromptCacheRow[];
  byModel: (PromptCache & { model: string })[];
}) {
  const { t, i18n } = useTranslation();
  const models = useModels().data?.models ?? [];
  const [by, setBy] = useState<"agent" | "model">(byAgent && byAgent.length > 0 ? "agent" : "model");
  const percent = cachePercent(cache) ?? 0;
  const modelLabelById = new Map(models.map((x) => [x.id, x.label]));
  const modelRows: PromptCacheRow[] = byModel.map((m) => ({
    key: m.model,
    name: m.model ? (modelLabelById.get(m.model) ?? m.model) : t("usageViews.cache.noModel"),
    cache: m,
  }));
  const rows = by === "agent" && byAgent ? byAgent : modelRows;
  const tokens = (n: number) => formatTokensShort(t, i18n.language, n);
  return (
    <Card as="section" className={className} aria-labelledby={id}>
      <CardHeader
        id={id}
        icon="bolt"
        title={t("usageViews.cache.title")}
        hint={{ name: t("usageViews.cache.title"), text: t("usageViews.cache.about") }}
      />
      <div className="plan-cache">
        <div className="plan-cache__lead">
          <p className="plan-cache__rate">
            {t("usageViews.cache.rate", { percent: formatPercent(i18n.language, percent) })}
          </p>
          <Meter value={percent} max={100} label={t("usageViews.cache.title")} />
          <p className="plan-cache__counts">
            {t("usageViews.cache.counts", {
              read: tokens(cache.cacheReadTokens),
              written: tokens(cache.cacheWriteTokens),
              fresh: tokens(cache.inputTokens),
            })}
          </p>
        </div>
        {byAgent && byAgent.length > 0 && modelRows.length > 0 && (
          <Segmented
            size="sm"
            label={t("usageViews.cache.by")}
            value={by}
            onValueChange={setBy}
            options={[
              { value: "agent", label: t("usageViews.cache.byAgent") },
              { value: "model", label: t("usageViews.cache.byModel") },
            ]}
          />
        )}
        {rows.length > 0 && (
          <div className="plan-cache__rows">
            {rows.map((r) => {
              const p = cachePercent(r.cache) ?? 0;
              return (
                <div key={r.key} className="plan-cache__row">
                  {/* A face beside the name and its line: the name's capitals start at the face's top. */}
                  <span className={r.face ? "plan-cache__who ac-faceline" : "plan-cache__who"}>
                    {r.face}
                    <span className="plan-cache__name">
                      <b className={r.face ? "ac-captop" : undefined}>{r.name}</b>
                      <small>{t("usageViews.cache.prompt", { tokens: tokens(r.cache.totalPromptTokens) })}</small>
                    </span>
                  </span>
                  <span className="plan-cache__meter">
                    <Meter value={p} max={100} label={t("usageViews.cache.rowMeter", { name: r.name })} />
                  </span>
                  <span className="plan-cache__value">{formatPercent(i18n.language, p)}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Card>
  );
}
