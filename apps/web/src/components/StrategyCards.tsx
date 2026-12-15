import { type Message, type StrategyView, useAgentActions, useStrategies } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { lowerFirst } from "@dougbot/client/lib/format";
import {
  changedParts,
  hasComparison,
  liveStrategy,
  mayActOnSwap,
  type StrategySwap,
  strategyCardsOf,
  strategyTimeline,
  swapAct,
  swapLook,
  swapState,
  swapWords,
} from "@dougbot/client/lib/strategy";
import { Button, cx, Icon } from "@dougbot/ui";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import { useOrg } from "./org-context";
import "./strategy-cards.css";

/**
 * A client's strategy in the conversation (docs/adr/doug-0173-strategy-in-force.md), in every mode: the swap an agent
 * made because a person decided it, and what holds now when someone asks.
 */
export function StrategyCards({ message }: { message: Message }) {
  const { swaps, views } = strategyCardsOf(message);
  if (swaps.length + views.length === 0) return null;
  return <Cards message={message} swaps={swaps} views={views} />;
}

function Cards({ message, swaps, views }: { message: Message; swaps: StrategySwap[]; views: StrategyView[] }) {
  const { org } = useOrg();
  const live = useStrategies(org.id).data;
  return (
    <div className="st-cards">
      {swaps.map((swap) => (
        <SwapCard key={swap.action.id} swap={swap} live={live} channelId={message.channelId} />
      ))}
      {views.map((v) => (
        <TimelineCard key={v.key} view={liveStrategy(v, live)} />
      ))}
    </div>
  );
}

/** A swap just made slides in once; one read again later just stands there. */
const FRESH_MS = 10_000;

function SwapCard({ swap, live, channelId }: { swap: StrategySwap; live?: StrategyView[]; channelId: string }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const toast = useToast();
  const actions = useAgentActions(org.id, channelId);
  const [open, setOpen] = useState(false);
  const [fresh] = useState(() => Date.now() - Date.parse(swap.action.createdAt) < FRESH_MS);
  const details = useId();
  const { action, change } = swap;
  const state = swapState(swap, live);
  const words = swapWords(t, i18n.language, swap, state, {
    viewerId: me.user.id,
    undoneBy:
      action.undoneByUserId === me.user.id
        ? t("agentActions.you")
        : (dir.memberById.get(action.undoneByUserId ?? "")?.name ?? t("agentActions.someone")),
  });
  const act = mayActOnSwap(swap, me.user.id, dir.agentById.get(action.agentId)) ? swapAct(swap, state) : null;
  const busy = actions.undo.isPending || actions.redo.isPending;
  const button = act && (
    <Button
      size="sm"
      loading={busy}
      onClick={() => actions[act].mutate(action.id, { onError: (e) => toast.show(errorText(t, e), "error") })}
    >
      {t(act === "undo" ? "agentActions.undo" : "strategyCard.redo")}
    </Button>
  );
  const common = {
    role: "group",
    "aria-label": `${words.title}: ${change.about}`,
    "data-state": state.kind,
    "data-fresh": fresh || undefined,
  } as const;

  if (swapLook(change) === "parts")
    return (
      // biome-ignore lint/a11y/useSemanticElements: a labelled group inside a message, not a fieldset
      <div {...common} className="st-card st-card--parts vd-glass">
        <div className="st-card__line">
          <div className="st-card__words">
            <p className="st-card__about">
              {change.about}
              {state.kind === "now"
                ? null
                : `, ${lowerFirst(state.kind === "undone" ? words.title : words.after, i18n.language)}`}
            </p>
            {changedParts(change).map((p) => (
              <p key={p.label} className="st-part">
                <span className="st-part__label">{p.label}</span>
                <span className="st-old">{p.before ?? t("strategyCard.wasNone")}</span>
                <Icon name="arrowRight" size={16} className="st-part__arrow" />
                <span className="st-new">{p.after ?? t("strategyCard.gone")}</span>
              </p>
            ))}
          </div>
          {button}
        </div>
        {words.why && <p className="st-card__why">{words.why}</p>}
      </div>
    );

  return (
    // biome-ignore lint/a11y/useSemanticElements: a labelled group inside a message, not a fieldset
    <div {...common} className="st-card vd-glass">
      <div className="st-card__head">
        <b>{words.title}</b>
        <span>{change.about}</span>
      </div>
      <div className="st-swap">
        {change.previous && (
          <div className="st-side st-side--old">
            <small>{words.before}</small>
            <p>{change.previous.headline}</p>
          </div>
        )}
        {change.previous && (
          <span className="st-swap__arrow" aria-hidden="true">
            <Icon name="arrowDown" size={16} />
          </span>
        )}
        <div className="st-side st-side--new">
          <small>{words.after}</small>
          <p>{change.headline}</p>
        </div>
      </div>
      {words.why && <p className="st-card__why">{words.why}</p>}
      {hasComparison(change) && open && (
        <div id={details} className="st-diff">
          {change.previous && (
            <div className="st-diff__row st-diff__row--head" aria-hidden="true">
              <span />
              <span>{t("strategyCard.before")}</span>
              <span>{t("strategyCard.after")}</span>
            </div>
          )}
          {change.parts.map((p) => (
            <div key={p.label} className="st-diff__row">
              <span className="st-diff__label">{p.label}</span>
              {!change.previous || p.before === p.after ? (
                <span className="st-diff__same">
                  {change.previous ? t("strategyCard.same", { value: p.after }) : p.after}
                </span>
              ) : (
                <>
                  <span className={p.before ? "st-old" : "st-none"}>{p.before ?? t("strategyCard.wasNone")}</span>
                  <span className={p.after ? "st-new" : "st-none"}>{p.after ?? t("strategyCard.gone")}</span>
                </>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="st-card__foot">
        {words.foot && <span>{words.foot}</span>}
        <div className="st-card__acts">
          {hasComparison(change) && (
            <Button
              size="sm"
              aria-expanded={open}
              aria-controls={open ? details : undefined}
              onClick={() => setOpen(!open)}
            >
              {t(open ? "strategyCard.close" : change.previous ? "strategyCard.see" : "strategyCard.details")}
            </Button>
          )}
          {button}
        </div>
      </div>
    </div>
  );
}

/** "Qual está valendo?": the one in force with its details, then the ones before, each with why it left. */
function TimelineCard({ view }: { view: StrategyView }) {
  const { t, i18n } = useTranslation();
  const entries = strategyTimeline(t, i18n.language, view);
  return (
    <section className="st-card vd-glass" aria-label={view.about}>
      <div className="st-card__head">
        <b>{view.about}</b>
        {!view.current && <span>{t("strategyCard.none")}</span>}
      </div>
      <ol className="st-time">
        {entries.map((e) => (
          <li key={e.id} className={cx("st-time__item", e.now && "is-now")}>
            <span className="st-time__dot" aria-hidden="true" />
            <div className="st-time__words">
              <small>{e.when}</small>
              <p className="st-time__headline">{e.headline}</p>
              {e.parts.length > 0 && (
                <dl className="st-time__parts">
                  {e.parts.map((p) => (
                    <div key={p.label}>
                      <dt>{p.label}</dt>
                      <dd>{p.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {e.why && <small>{e.why}</small>}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
