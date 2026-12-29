import type { Agent } from "@dougbot/client";
import {
  useAiStatus,
  useComputerSetup,
  useConnections,
  useInvitations,
  useMembers,
  useSettings,
} from "@dougbot/client";
import { computerEdition } from "@dougbot/client/lib/computer";
import { emailName } from "@dougbot/client/lib/format";
import { stepPermissions } from "@dougbot/client/lib/home";
import { emailNotOut } from "@dougbot/client/lib/join-requests";
import { aiStateOf, planHoldOf } from "@dougbot/client/lib/no-ai";
import { can } from "@dougbot/client/lib/permissions";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import {
  type FirstRunFacts,
  type FirstRunPowers,
  type FirstRunStep,
  firstRunDone,
  firstRunSteps,
} from "@dougbot/client/lib/setup-checklist";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { usePlanHold } from "@/components/ai/plan-hold";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";

function useFirstRunPowers(): FirstRunPowers {
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const setup = useComputerSetup(org.id);
  const may = stepPermissions(org, me.user.id, dir.agents);
  return {
    owner: org.role === "owner",
    configure: can(org, "configure"),
    createAgents: may.createAgents,
    connectAi: may.connectAi,
    pay: may.pay,
    connectors: can(org, "manage_connectors"),
    invite: may.invite,
    personal: isPersonal(org),
    // Waiting for its first plan (`usePlanHold`'s rule): a lapsed one keeps its rows, and the hold banner says the fix.
    waitsForPlan: planHoldOf(computerEdition(setup.data), org.standing) === "payment",
  };
}

/** The rows this person sees on the right hand's card (none: the card isn't theirs). */
export function useFirstRunSteps(agent: Agent | undefined): FirstRunStep[] {
  const powers = useFirstRunPowers();
  return agent ? firstRunSteps(agent, powers) : [];
}

/** Where the card stands for this person: `open` while a row is left, `complete`, or `none` (not theirs). */
export function useFirstRun(agent: Agent | undefined) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const steps = useFirstRunSteps(agent);
  const status = useAiStatus(org.id);
  const members = useMembers(org.id);
  const detail = useSettings(org.id);
  const invitations = useInvitations(org.id, steps.includes("people"));
  const connections = useConnections(org.id, steps.includes("apps"));
  const live = (connections.data ?? []).filter((c) => !c.revokedAt);
  const held = usePlanHold() !== null;
  const team = dir.agents.filter((a) => !isRightHand(a));
  const aiState = agent ? aiStateOf(status.data, agent.id) : undefined;
  const waiting = invitations.data ?? [];
  const facts: FirstRunFacts = {
    context: Boolean(detail.data?.context?.trim()),
    team: team.length > 0,
    ai: !held && (aiState === "ready" || aiState === "waiting"),
    // A person's own connection isn't the team's apps.
    apps: live.some((c) => !c.ownerUserId),
    people: (members.data?.length ?? 1) > 1 || waiting.length > 0,
  };
  const done = agent?.setup && steps.length > 0 ? firstRunDone(agent.setup, facts) : new Set<FirstRunStep>();
  const ready =
    status.isSuccess &&
    members.isSuccess &&
    (!steps.includes("about") || detail.isSuccess) &&
    (!steps.includes("apps") || connections.isSuccess) &&
    (!steps.includes("people") || !invitations.isPending);
  const left = steps.filter((s) => !done.has(s));
  return {
    steps,
    done,
    facts,
    ready,
    held,
    team,
    connections: live,
    members: members.data?.length ?? 1,
    context: detail.data?.context ?? "",
    invited: waiting.map((i) => emailName(i.email)),
    unsent: waiting.filter((i) => emailNotOut(i.delivery)).map((i) => emailName(i.email)),
    state: steps.length === 0 ? ("none" as const) : left.length > 0 ? ("open" as const) : ("complete" as const),
  };
}
