import {
  type Agent,
  type AiStatus,
  type Me,
  type OrgSummary,
  useAccountMachines,
  useComputerSetup,
} from "@dougbot/client";
import { canChooseAgentComputer } from "@dougbot/client/lib/computer";
import {
  type AiChoice,
  aiStateOf,
  gateDims,
  PLAN_CHOICES,
  type PlanChoice,
  planLabel,
  planMark,
} from "@dougbot/client/lib/no-ai";
import { can } from "@dougbot/client/lib/permissions";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Button, Icon, ProviderLogo } from "@dougbot/ui";
import { type ReactNode, type Ref, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { usePlanGates } from "@/components/ai/ConnectAiSteps";
import { ConnectAiProvider, type ConnectAiRequest, useConnectAi } from "@/components/ConnectAi";
import { KnownComputers } from "@/components/devices/KnownComputers";
import { OrgProvider, useOrg } from "@/components/org-context";
import { BackButton, FirstRunStep, FirstRunTeam } from "./FirstRun";
import "./ai-step.css";

const morePlans = PLAN_CHOICES.filter((p) => p !== "claude" && p !== "chatgpt");

/*
 * The rail's Connect an AI step (ADR 0162, amended), the last but a team's people: the arrival's choices as cards
 * (ADR 0160), each opening the same Connect dialog as anywhere in the app for the right hand and the whole team, and
 * the connection summary once it thinks. The step is answered by the data (every agent ready or
 * waiting), never by the dialog closing, so a connect made in another tab moves it on too.
 */

/** Asked again this often while the choices show: this page opens no socket, so no event says a plan can sign in. */
const GATES_POLL_MS = 5000;

/**
 * What the step and the column beside it need from the workspace's shell, which this page is outside of: the
 * workspace and the person (`useOrg`), and the Connect dialog. Mounted only on this step.
 */
export function AiHost({ org, me, children }: { org: OrgSummary; me: Me; children: ReactNode }) {
  return (
    <OrgProvider org={org} me={me}>
      {/* No socket here: the dialog reads its status, computers and plans again as the step does. The workspace's
          pages open only after this step, so the dialog never leaves for one. */}
      <ConnectAiProvider poll={GATES_POLL_MS} settingUp>
        {children}
      </ConnectAiProvider>
    </OrgProvider>
  );
}

/**
 * The dialog a pick opens. For the team (the right hand and the others), Connect for the whole team on the card picked
 * (`start`), the key's included (ADR 0160 addendum, ADR 0162). The right hand alone is its own dialog, on the card
 * picked too.
 */
export function connectRequest(choice: AiChoice, agentIds: readonly string[]): ConnectAiRequest {
  const [first, ...rest] = agentIds;
  if (first === undefined || rest.length > 0) return { agentIds: [...agentIds], start: choice };
  return { agentId: first, start: choice };
}

export function FirstComputer() {
  const connect = useConnectAi();
  return <KnownComputers first onPick={(existing) => connect?.pair({ step: "computer", existing })} />;
}

/**
 * Connect a plan or API key. A self-hosted workspace without a computer can pair one here. Once the server
 * confirms the connection for everyone, show the team and its actual status before leaving the step.
 */
export function AiStep({
  orgId,
  agents,
  status,
  titleRef,
  onBack,
  done,
  leaving,
  picked,
  next,
  onConnected,
  onLater,
  onEnter,
}: {
  orgId: string;
  agents: readonly Agent[];
  status: AiStatus | undefined;
  titleRef: Ref<HTMLHeadingElement>;
  onBack: (() => void) | undefined;
  /** Every agent thinks: the connected screen. */
  done: boolean;
  /** The workspace is opening: both ways out wait. */
  leaving: boolean;
  /** What was connected, as the page names it (the connected screen's tile), when it can. */
  picked: AiChoice | null;
  /** A step comes after this one: the connected screen goes on to it instead of into the workspace. */
  next: boolean;
  /**
   * What the dialog connected ("Claude"): the page names it on the rail and in the heading. Not the card picked, since
   * the dialog's Back leads to every other choice.
   */
  onConnected: (choice: AiChoice) => void;
  /** Connect later: on to the next step, else the onboarding finishes as it is. */
  onLater: () => void;
  onEnter: () => void;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const connect = useConnectAi();
  const mayPair = can(org, "pair_computers");
  const account = useAccountMachines(orgId, !done && mayPair);
  const ids = agents.map((a) => a.id);
  // Read for the first agent other than the right hand, which never has a computer (ADR 0160 addendum), as the
  // dialog reads it; the right hand alone reads its own.
  const reader = agents.find((a) => !isRightHand(a)) ?? agents[0];
  const poll = done ? false : GATES_POLL_MS;
  const gates = usePlanGates(orgId, reader?.id, poll);
  useComputerSetup(orgId, true, poll);
  const [more, setMore] = useState(false);
  const keyAllowed = can(org, "manage_credentials");
  const assign =
    mayPair &&
    account.data?.some((machine) => machine.state === "native") &&
    agents.some((agent) => canChooseAgentComputer(agent, me.user.id));
  const openComputers = () => connect?.pair(assign ? { step: "agents" } : { step: "choose", assign: true });
  const missing = gates.edition === "selfhost" && gates.gateOf("claude").state === "missing";
  const computer = gates.view?.computer;
  if (done)
    return (
      <>
        <FirstRunTeam small mood="celebrate" />
        <FirstRunStep
          title={t("onboarding.setup.connected")}
          lead={picked === "key" ? t("connectAi.key.title") : picked ? planLabel(t, picked) : undefined}
          titleRef={titleRef}
        >
          <div className="frun__wide">
            <div className="frun__box">
              {agents.map((a) => {
                const ready = aiStateOf(status, a.id) === "ready";
                return (
                  <div className="onb-ai__row" key={a.id}>
                    <AgentAvatar name={a.name} agent={{ name: a.name, handle: a.handle, role: a.role }} size="md" />
                    <b>{shownName(a.name)}</b>
                    <span className={ready ? "frun__badge" : "muted"}>
                      {ready && <Icon name="check" size={14} />}
                      {t(ready ? "onboarding.setup.aiReady" : "onboarding.setup.waiting")}
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="frun__footer">
              <Button variant="primary" onClick={onEnter} disabled={leaving} loading={leaving}>
                {t(next ? "onboarding.actions.continue" : "onboarding.setup.open")}
                <Icon name="arrowRight" size={16} />
              </Button>
            </div>
          </div>
        </FirstRunStep>
      </>
    );

  const choose = (choice: AiChoice) => connect?.open({ ...connectRequest(choice, ids), onConnected });
  const option = (id: AiChoice | "pair", mark: ReactNode, title: string, detail: string) => (
    <button
      key={id}
      className="ac-option ac-mediarow"
      type="button"
      disabled={leaving}
      onClick={() => (id === "pair" ? openComputers() : choose(id))}
    >
      <span className="ac-mediarow__face">{mark}</span>
      <span className="ac-mediarow__head ac-option__title">{title}</span>
      <span className="ac-mediarow__end">
        <Icon name="chevronRight" />
      </span>
      <span className="ac-mediarow__body ac-option__desc">{detail}</span>
    </button>
  );
  const plan = (choice: PlanChoice) =>
    option(
      choice,
      <ProviderLogo id={planMark(choice)} size="sm" off={gateDims(gates.gateOf(choice))} />,
      choice === "zen" ? t("arrival.connect.free") : planLabel(t, choice),
      choice === "zen"
        ? t("arrival.connect.freeText")
        : choice === "claude" || choice === "chatgpt"
          ? t("onboarding.setup.usePlan", { name: planLabel(t, choice) })
          : t(`connectAi.plan.${choice}.tiers`),
    );
  return (
    <FirstRunStep
      title={t("onboarding.setup.aiTitle")}
      lead={t(
        missing
          ? keyAllowed
            ? "onboarding.setup.withoutComputer"
            : "onboarding.setup.needsComputer"
          : keyAllowed
            ? "onboarding.setup.aiLead"
            : "onboarding.setup.planLead",
      )}
      titleRef={titleRef}
    >
      <div className="frun__wide">
        <div className="onb-ai__choices">
          {assign ? (
            <Button icon="computer" onClick={openComputers}>
              {t("computers.agents.title")}
            </Button>
          ) : (
            <FirstComputer />
          )}
          {computer && (
            <div className="onb-ai__row onb-ai__computer">
              <Icon name="computer" />
              <span>{computer.name}</span>
              <span className={computer.online ? "frun__badge" : "muted"}>
                {computer.online && <Icon name="check" size={14} />}
                {t(computer.online ? "onboarding.setup.online" : "onboarding.setup.offline")}
              </span>
            </div>
          )}
          {!missing && plan("claude")}
          {!missing && plan("chatgpt")}
          {keyAllowed &&
            option(
              "key",
              <span className="onb-ai__mark">
                <Icon name="key" />
              </span>,
              t("connectAi.key.title"),
              t("onboarding.setup.apiCost"),
            )}
          {missing ? (
            assign ? null : mayPair ? (
              option(
                "pair",
                <span className="onb-ai__mark">
                  <Icon name="computer" />
                </span>,
                t("onboarding.setup.myPlan"),
                t("onboarding.setup.pair"),
              )
            ) : (
              <p className="frun__note">{t("onboarding.setup.askPair")}</p>
            )
          ) : (
            <>
              <Button variant="ghost" aria-expanded={more} onClick={() => setMore(!more)} disabled={leaving}>
                {t("onboarding.setup.more")}
                <Icon name={more ? "chevronUp" : "chevronDown"} size={16} />
              </Button>
              {more && morePlans.map(plan)}
            </>
          )}
          {gates.failed && <Button onClick={gates.retry}>{t("common.retry")}</Button>}
        </div>
        <div className="frun__footer">
          {onBack && <BackButton disabled={leaving} onBack={onBack} />}
          <Button variant="link" disabled={leaving} onClick={onLater}>
            {t("onboarding.flow.ai.later")}
          </Button>
        </div>
      </div>
    </FirstRunStep>
  );
}
