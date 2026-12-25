import type { DmTarget } from "@dougbot/client";
import { addDm, useDms } from "@dougbot/client";
import { canTalk } from "@dougbot/client/lib/audience";
import { isGone } from "@dougbot/client/lib/errors";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { isRightHand, rightHandSeenKey } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Avatar, Button, EmptyState } from "@dougbot/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { ChannelSkeleton } from "@/chat/ChannelSkeleton";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useAgentPanelShown, useOpenAgentPanel } from "@/components/agent-panel-context";
import { LabModelPickerButton } from "@/components/ai/LabModelPicker";
import { ErrorState } from "@/components/Loading";
import { LoadingConversation } from "@/components/LoadingPrimitives";
import { SessionTabs } from "@/components/lab/SessionTabs";
import { NavBack } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { ProfileTrigger } from "@/components/ProfileCard";
import { requestHeaderSearch } from "@/hooks/header-search-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useDmTabs } from "@/hooks/useDmTabs";
import { useSetupSteps } from "@/hooks/useSetupSteps";
import { rightHandSeen } from "@/lib/storage";
import { ChannelPage, type DmSideControl } from "./ChannelPage";

// The greetings include setup dialogs for AI and connectors. A conversation opened at its tail
// needs none of those modules until the greeting itself is on screen.
const AgentSetupIntro = lazy(() => import("@/components/AgentSetup").then((m) => ({ default: m.AgentSetupIntro })));
const RightHandIntro = lazy(() => import("@/components/RightHandIntro").then((m) => ({ default: m.RightHandIntro })));

/** A direct message with an agent or a person: the channel layout with its own header and empty state. */
export function DmPage({ target, focusMessageId }: { target: DmTarget; focusMessageId?: string }) {
  const { t } = useTranslation();
  useEffect(() => {
    requestHeaderSearch();
  }, []);
  const { org, me } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const dir = useDirectory(org.id);
  const dms = useDms(org.id);
  const kind = "agentId" in target ? "agent" : "person";
  const id = "agentId" in target ? target.agentId : target.userId;
  const knownDm = dms.data?.find((d) => d.with.type === kind && d.with.id === id);
  const dm = useQuery({
    queryKey: ["org", org.id, "dm", kind, id],
    queryFn: async () => {
      const res = await api.dms.open(org.id, target);
      // A DM opened for the first time is in the DM list from its own answer: its search holds to it.
      if (res.dm) addDm(qc, org.id, res.dm);
      return res;
    },
    initialData: knownDm ? { channelId: knownDm.channelId, dm: knownDm } : undefined,
    enabled: Boolean(knownDm) || dms.isFetched,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const dmData = knownDm ? { channelId: knownDm.channelId, dm: knownDm } : dm.data;

  const agent = "agentId" in target ? dir.agentById.get(target.agentId) : undefined;
  const parallel = useDmTabs(me.user.id, org.id, agent && canTalk(agent) ? agent.id : undefined, dmData?.channelId);
  const person = "userId" in target ? dir.memberById.get(target.userId) : undefined;
  const stored = agent?.name ?? person?.name ?? knownDm?.with.name ?? "";
  // An agent named in capitals reads as a name here as in its row and its messages (`shownName`).
  const name = "agentId" in target ? shownName(stored) : stored;
  const rightHand = isRightHand(agent);
  // A new agent's setup checklist (ADR 0155 §2) for whoever sets it up: its greeting and the checklist on top.
  const setup = useSetupSteps(agent).length > 0;
  // Its DM is open, from its row or any other way in: its row's "Novo" goes.
  useEffect(() => {
    if (rightHand) rightHandSeen.mark(rightHandSeenKey(me.user.id, org.id));
  }, [rightHand, me.user.id, org.id]);

  if (dm.isError) {
    // An old link to an archived agent, or to someone who left: gone, said as the agent's and channel's pages say it.
    const toAgent = "agentId" in target;
    return (
      <main className="shell__main">
        <div className="page page--mid">
          {isGone(dm.error) ? (
            <EmptyState icon={toAgent ? "agent" : "person"}>
              {toAgent ? t("agent.notFound") : t("errors.said.notInWorkspace")}
            </EmptyState>
          ) : (
            <ErrorState error={dm.error} onRetry={() => void dm.refetch()} />
          )}
        </div>
      </main>
    );
  }
  if (parallel && "error" in parallel) return <ErrorState error={parallel.error} onRetry={parallel.retry} />;
  if (parallel === null || !dmData || (!agent && !person && !knownDm && dir.loading))
    return <ChannelSkeleton dm={kind} />;

  const owner = agent?.ownerUserId ? dir.memberById.get(agent.ownerUserId) : undefined;
  const role = agent ? agent.role || `@${agent.handle}` : "";
  // The right hand (ADR 0137) says what it is and whose permissions it acts with, never an owner, nor a model: each
  // person's DM with it thinks with their own AI, shown with its maker's logo in the side panel's Como pensa.
  const agentLine = agent
    ? rightHand
      ? `${t("rightHand.label")} · ${t("rightHand.actsAsYou")}`
      : owner
        ? t("dm.subtitle", { role, owner: owner.name })
        : t("dm.subtitleNoOwner", { role })
    : undefined;
  const header = ({ side }: { side: DmSideControl | null }) => {
    const talkableAgent = Boolean(agent && canTalk(agent));
    // The lab's header (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): who it is with as a pill, the
    // conversation's sessions as tabs with "+" for a new one, then how the agent thinks and the side panel's toggle.
    return (
      <header className="channel__header lab-head">
        <NavBack />
        <DmWho agentId={agent?.id} userId={person?.userId} label={t("profile.of", { name })} tip={agentLine}>
          <div className="dm-who__text lab-head__pill">
            {agent ? (
              <AgentAvatar agentId={agent.id} name={agent.name} size="xs" />
            ) : (
              <Avatar name={name} imageUrl={person?.image} size="xs" />
            )}
            <h1 className="channel__title lab-head__name">{name}</h1>
          </div>
        </DmWho>
        {talkableAgent && agent && <SessionTabs channelId={dmData.channelId} name={name} parallel={parallel} />}
        <div className="lab-head__end">
          {/* The model picker stays in calm chat too (docs/adr/doug-0046, addendum 2026-12-09): which AI answers is
              a choice the person makes, not a trace of the work. */}
          {talkableAgent && agent && <LabModelPickerButton agent={agent} className="lab-head__brain" />}
          {side && (
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="sidebar"
              className="channel__icon dm-side-toggle"
              aria-label={t("agentSide.label")}
              aria-pressed={side.open}
              title={t(side.open ? "agentSide.hide" : "agentSide.show")}
              onClick={side.toggle}
            />
          )}
        </div>
      </header>
    );
  };
  const activeChannel = parallel?.active ?? dmData.channelId;
  return (
    <ChannelPage
      channelId={activeChannel}
      focusMessageId={focusMessageId}
      fallback={{
        id: activeChannel,
        name,
        topic: "",
        visibility: "private",
        isMember: true,
        createdAt: "",
      }}
      chrome={{
        header,
        newTab: parallel?.create,
        takeInitial: parallel?.takeInitial,
        composerTarget: name,
        ...(rightHand && agent
          ? {
              composerLabel: `${t("channel.composerDm")} · ${t("rightHand.composerHint")}`,
              intro:
                activeChannel === dmData.channelId ? (
                  <Suspense fallback={<LoadingConversation count={1} />}>
                    <RightHandIntro agent={agent} channelId={activeChannel} />
                  </Suspense>
                ) : undefined,
            }
          : setup && agent
            ? {
                intro: (
                  <Suspense fallback={<LoadingConversation count={1} />}>
                    <AgentSetupIntro agent={agent} />
                  </Suspense>
                ),
                introAfterLoad: true,
              }
            : {}),
        dm: true,
        dmAgentId: agent?.id,
        dmPersonId: person?.userId,
        // Their own roles don't let them talk to agents (docs/adr/doug-0201-agents-answer-the-whole-team.md).
        locked: agent && !canTalk(agent) ? t("channel.perms.agentsDenied") : undefined,
        emptyText: agent ? t("dm.emptyAgent", agentGrammar(agent.name, name)) : undefined,
        emptyTitle: agent ? t("chat.sayHiAgent", agentGrammar(agent.name, name)) : t("chat.sayHiPerson", { name }),
      }}
    />
  );
}

/**
 * Who the DM is with, as one button: an agent's page in the panel beside the conversation, a person's profile card
 * (as their name in a message opens). The button lies over the face and lines so the name stays the page's heading.
 */
function DmWho({
  agentId,
  userId,
  label,
  tip,
  children,
}: {
  agentId?: string;
  userId?: string;
  label: string;
  /** The agent's line whole: under the name it keeps one line and may end in "…". */
  tip?: string;
  children: ReactNode;
}) {
  const openPanel = useOpenAgentPanel();
  const shown = useAgentPanelShown();
  return (
    <div className="dm-who">
      {children}
      {agentId ? (
        <button
          type="button"
          className="profile-trigger dm-who__hit"
          aria-label={label}
          aria-expanded={shown === agentId}
          title={tip}
          onClick={() => openPanel?.(agentId)}
        />
      ) : userId ? (
        <ProfileTrigger actor={{ type: "person", id: userId }} label={label} className="dm-who__hit">
          {null}
        </ProfileTrigger>
      ) : null}
    </div>
  );
}
