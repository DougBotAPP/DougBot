import { type AiChoice, PLAN_CHOICES, type PlanChoice, planLabel, planMark } from "@dougbot/client/lib/no-ai";
import { Icon, ProviderLogo } from "@dougbot/ui";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";

/** The two plans most people have, on top; OpenCode's free models last, as the way in without a plan. */
const FIRST: readonly PlanChoice[] = ["claude", "chatgpt"];
const FREE: PlanChoice = "zen";
const OTHERS = PLAN_CHOICES.filter((c) => !FIRST.includes(c) && c !== FREE);

/**
 * Which AI, as the first thing a new workspace's owner is asked (ADR 0160): one card each, in words, instead of the
 * picker's two controls. A pick opens that plan's own steps (`PlanPanel`, `KeyPanel`), unchanged.
 */
export function ConnectChoices({
  onPick,
  needsComputer,
  assignComputer,
  onComputer,
  mayAddKey,
  perAgent,
}: {
  onPick: (choice: AiChoice) => void;
  needsComputer: boolean;
  assignComputer?: boolean;
  onComputer?: () => void;
  mayAddKey: boolean;
  /**
   * For several agents: a plan that will ask for one login per agent there ends its card saying so, quietly, before
   * it is picked (ADR 0160, addendum).
   */
  perAgent?: (choice: PlanChoice) => boolean;
}) {
  const { t } = useTranslation();
  const [others, setOthers] = useState(false);
  const plansId = useId();
  const card = (choice: AiChoice, lead: ReactNode, title: string, text: string, end?: ReactNode) => (
    <button key={choice} type="button" className="ac-option" onClick={() => onPick(choice)}>
      {lead}
      <span className="ac-option__text">
        <span className="ac-option__head">
          <span className="ac-option__title">{title}</span>
          {end}
        </span>
        <span className="ac-option__desc">{text}</span>
      </span>
      <Icon name="chevronRight" className="arrival-opts__end" />
    </button>
  );
  const plan = (choice: PlanChoice) =>
    card(
      choice,
      <ProviderLogo id={planMark(choice)} size="sm" />,
      planLabel(t, choice),
      t(`connectAi.plan.${choice}.tiers`),
      perAgent?.(choice) ? (
        <span className="arrival-opts__tag arrival-opts__tag--quiet">{t("connectAi.team.perAgent")}</span>
      ) : undefined,
    );
  return (
    <div className="arrival-opts arrival-opts--choices">
      {needsComputer && (
        <div className="arrival-opts__computer">
          <span>{t("arrival.connect.computer")}</span>
          {onComputer && (
            <button type="button" className="ac-link" onClick={onComputer}>
              {t(assignComputer ? "computers.agents.title" : "aiAccounts.connect.addComputer")}
            </button>
          )}
        </div>
      )}
      <p className="arrival-opts__label">{t("arrival.connect.subscription")}</p>
      {FIRST.map(plan)}
      <button
        type="button"
        className="ac-option"
        aria-expanded={others}
        aria-controls={plansId}
        onClick={() => setOthers(!others)}
      >
        <span className="arrival-opts__tile arrival-opts__tile--four" aria-hidden="true">
          {OTHERS.slice(0, 4).map((choice) => (
            <ProviderLogo key={choice} id={planMark(choice)} size="xs" />
          ))}
        </span>
        <span className="ac-option__text">
          <span className="ac-option__title">{t("arrival.connect.others")}</span>
          <span className="ac-option__desc">
            {t("arrival.connect.morePlans", {
              names: OTHERS.slice(0, 2)
                .map((choice) => planLabel(t, choice))
                .join(", "),
              count: OTHERS.length - 2,
            })}
          </span>
        </span>
        <Icon name={others ? "chevronUp" : "chevronDown"} className="arrival-opts__end" />
      </button>
      <div id={plansId} className="arrival-opts__more" hidden={!others}>
        {others && OTHERS.map(plan)}
      </div>
      <p className="arrival-opts__label">{t("arrival.connect.noPlan")}</p>
      {card(
        FREE,
        <ProviderLogo id={planMark(FREE)} size="sm" />,
        t("arrival.connect.free"),
        t("arrival.connect.freeText"),
      )}
      {mayAddKey &&
        card(
          "key",
          <span className="arrival-opts__tile" aria-hidden="true">
            <Icon name="key" size={16} />
          </span>,
          t("connectAi.key.title"),
          t(needsComputer ? "arrival.connect.keyNow" : "arrival.connect.keyText"),
        )}
    </div>
  );
}
