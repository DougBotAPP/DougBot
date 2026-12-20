import {
  type AiChoice,
  PLAN_CHOICES,
  type PlanChoice,
  type PlanGate,
  planLabel,
  planMark,
} from "@dougbot/client/lib/no-ai";
import { Icon, ProviderLogo } from "@dougbot/ui";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";

/** Two common subscriptions and OpenCode's free models, with other plans one click away. */
const FIRST: readonly PlanChoice[] = ["claude", "chatgpt"];
const FREE: PlanChoice = "zen";
const OTHERS = PLAN_CHOICES.filter((c) => !FIRST.includes(c) && c !== FREE);

/**
 * Which AI, as the first thing a new workspace's owner is asked (ADR 0160): one card each, in words, instead of the
 * picker's two controls. A pick opens that plan's own steps (`PlanPanel`, `KeyPanel`), unchanged.
 */
export function ConnectChoices({
  onPick,
  computer,
  settingUp,
  assignComputer,
  onComputer,
  mayAddKey,
  perAgent,
}: {
  onPick: (choice: AiChoice) => void;
  computer: PlanGate["state"];
  settingUp: boolean;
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
  const computerId = useId();
  // Until a computer is confirmed, the workspace key works even on a new server with no runner.
  const keyFirst =
    settingUp &&
    (computer === "missing" ||
      computer === "loading" ||
      computer === "offline" ||
      computer === "paused" ||
      computer === "preparing");
  const needsComputer = keyFirst || computer === "missing";
  const noPlan = <p className="arrival-opts__label">{t("arrival.connect.noPlan")}</p>;
  const card = (choice: AiChoice, lead: ReactNode, title: string, text: string, end?: ReactNode) => (
    <button
      key={choice}
      type="button"
      className="ac-option"
      aria-describedby={needsComputer && choice !== "key" ? computerId : undefined}
      onClick={() => onPick(choice)}
    >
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
  const key =
    mayAddKey &&
    card(
      "key",
      <span className="arrival-opts__tile" aria-hidden="true">
        <Icon name="key" size={16} />
      </span>,
      t("connectAi.key.title"),
      t(needsComputer ? "arrival.connect.keyNow" : "arrival.connect.keyText"),
    );
  return (
    <div className="arrival-opts arrival-opts--choices">
      {keyFirst && noPlan}
      {keyFirst && key}
      {needsComputer && (
        <div className="arrival-opts__computer">
          <span id={computerId}>{t("arrival.connect.computer")}</span>
          {computer === "missing" && onComputer && (
            <button type="button" className="ac-link" onClick={onComputer}>
              {t(assignComputer ? "computers.agents.title" : "aiAccounts.connect.addComputer")}
            </button>
          )}
        </div>
      )}
      {!keyFirst && noPlan}
      {card(
        FREE,
        <ProviderLogo id={planMark(FREE)} size="sm" />,
        t("arrival.connect.free"),
        t("arrival.connect.freeText"),
      )}
      {!keyFirst && key}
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
    </div>
  );
}
