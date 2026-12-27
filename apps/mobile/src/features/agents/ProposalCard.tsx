import {
  type AgentDraft,
  type AgentProposalCard,
  type Message,
  useAskAgentProposal,
  useCatalog,
  useChannels,
  useConnections,
  useCreateProposedAgent,
  useCreateProposedRoutine,
  useCustomServers,
  useDenyAgentProposal,
  useMembers,
  useRoles,
} from "@dougbot/client";
import {
  agentProposalEnd,
  agentProposalOf,
  type ProposalLine,
  proposalLines,
  proposalStatus,
  routineLeft,
  suggestedAiText,
} from "@dougbot/client/lib/action-cards";
import { delegateLine, delegateUndoLine } from "@dougbot/client/lib/approval-words";
import { createsRoutinesFor } from "@dougbot/client/lib/audience";
import { connectedItems, itemName } from "@dougbot/client/lib/connected";
import { can } from "@dougbot/client/lib/permissions";
import { sentToText } from "@dougbot/client/lib/proposals";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { holdersOf } from "@dougbot/client/lib/roles";
import { memo, type ReactNode, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { AgentAvatar, Button, Icon, LineIcon, Text, useTheme } from "@/ui";
import { router } from "@/ui/navigation";
import { openConnectAi } from "../ai/NoAiCard";
import { type AskAnswer, AskButtons, AskCard, AskFoot, useAskStore } from "../chat/asks";
import { requestComposerText } from "../chat/composer-request";
import { ConnectorIcon } from "../connectors/ConnectorIcon";
import { chatHref } from "../links/logic";
import { useFailed } from "../routines/hooks";
import { proposedRoutineWhen } from "../routines/rule";
import { useDirectory, useMeId, useWhen } from "../shared/hooks";
import { fullLook } from "./edit";
import { useDelegateUndoAction } from "./RightHandDelegate";

/** "Editar antes" on an agent's proposal card: its edit screen in the app (ADR 0081 addendum 2026-11-20). */
export const openProposalEdit = (messageId: string) =>
  router.push({ pathname: "/agent-proposal/[id]", params: { id: messageId } });

/**
 * An agent's proposal of a new agent (ADR 0081): while it is open, the request card (the agent's reason, the draft
 * in the well, the AI it would think with under "Ver a mudança", what it gets a line each with who gives a line the
 * viewer can't). Criar makes it as it is in one tap, Revisar opens its edit screen in the app, Recusar says no,
 * for who may create agents. Then one line with what was decided; it opens the draft, the lines it got and, once
 * created, the way to the new agent's page.
 *
 * The right hand's (ADR 0137) reads Criar e testar, full width, when it comes with a first task (created, the task goes
 * from the tapper in their DM with it, which opens), then Editar antes and Descartar; a newer one for the same agent
 * puts it away; and a person who can't create agents sends it to whoever may (Pedir a um admin), then reads whom it
 * went to. In their inbox it is the same card.
 */
export const ProposalCard = memo(function ProposalCard({ message: m }: { message: Message }) {
  const card = agentProposalOf(m.meta);
  if (!card || m.author.type !== "agent") return null;
  return <AgentProposalView messageId={m.id} proposerId={m.author.id} card={card} />;
});

/** Subscribes to members + roles only when an open proposal was actually sent to admins. */
const SentToAdminsLine = memo(function SentToAdminsLine({ orgId, askedAt }: { orgId: string; askedAt: string }) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const members = useMembers(orgId).data;
  const roles = useRoles(orgId).data?.roles;
  const sent = useMemo(
    () =>
      sentToText(
        t,
        i18n.language,
        holdersOf(members ?? [], roles ?? [], "create_agents").map((p) => p.name),
        askedAt,
      ),
    [t, i18n.language, members, roles, askedAt],
  );
  return (
    <View style={styles.sent}>
      <LineIcon variant="small" name="send" size={15} color={colors.muted} />
      <Text variant="small" tone="muted" style={styles.fill}>
        {sent}
      </Text>
    </View>
  );
});

export const AgentProposalView = memo(function AgentProposalView({
  messageId,
  proposerId,
  card,
}: {
  messageId: string;
  proposerId: string | null;
  card: AgentProposalCard;
}) {
  const { t, i18n } = useTranslation();
  const { orgId, org } = useOrg();
  const meId = useMeId();
  const dir = useDirectory();
  const when = useWhen();
  const create = useCreateProposedAgent(orgId);
  const makeRoutine = useCreateProposedRoutine(orgId);
  const deny = useDenyAgentProposal(orgId);
  const ask = useAskAgentProposal(orgId);
  const failed = useFailed();
  const asks = useAskStore();
  const { draft, why } = card.params;
  const status = proposalStatus(card);
  const decides = status === "open" && can(org, "create_agents");
  const agent = proposerId ? dir.agentById.get(proposerId) : undefined;
  const proposer = agent?.name || t("channel.unknownAgent");
  const rightHand = isRightHand(agent);
  // The person it is for, who can't create agents: they send it on (the right hand's cards only).
  const sends = status === "open" && rightHand && !decides && card.forUserId === meId;
  // Only for the person it was written for: anyone else (an admin from the inbox) gets the plain Criar.
  const firstTask = rightHand && card.forUserId === meId ? card.params.firstTask : undefined;
  const test = Boolean(firstTask);
  const lines = useMemo(
    () => proposalLines(card, { userId: meId ?? "", admin: can(org, "manage_agents") }),
    [card, meId, org],
  );
  // The right hand looked at it for the person it is for (ADR 0139): its line, Desfazer and "Por quê?".
  const delegate = card.delegate;
  const delegateUndo = useDelegateUndoAction(delegate, card.agentId);
  const delegated = delegate
    ? delegateLine(
        t,
        delegate,
        meId ?? null,
        (id) => dir.memberById.get(id)?.name,
        dir.agentById.get(delegate.agentId)?.name ?? "",
      )
    : null;
  const byRightHand =
    status === "created" && delegated && (delegate?.state === "approved" || delegate?.state === "undone");
  const outcome =
    status !== "open"
      ? agentProposalEnd(t, card, status, meId, dir.memberById.get(card.decidedByUserId ?? "")?.name)
      : decides
        ? null
        : t("proposals.waitingAdmin");
  const busy = create.isPending || deny.isPending;
  const createIt = () =>
    create.mutate(
      { messageId, test },
      {
        onSuccess: ({ agent: made, ai, testChannelId }) => {
          asks?.settle(messageId);
          // Nothing to think with yet (the tapper's accounts decide, not the suggestion): it is created all the same,
          // and Connect opens for it here. Tried: its DM, the task in the composer.
          if (ai === "none") openConnectAi({ agentId: made.id });
          else if (testChannelId) {
            if (firstTask) requestComposerText(testChannelId, firstTask);
            router.push(chatHref(testChannelId));
          }
        },
        onError: failed,
      },
    );
  // Changing a proposed agent before creating it: its own screen in the app, on the proposal's draft.
  const edit = () => openProposalEdit(messageId);
  const dismiss = () => deny.mutate(messageId, { onSuccess: () => asks?.settle(messageId), onError: failed });
  // Created, refused, expired or replaced by a newer one: the same card, how it ended where its buttons were, and
  // what can still be done (its page, a routine left to make) under it.
  const open = status === "open";
  const answer: AskAnswer | null = open
    ? null
    : {
        done: status === "created" && delegate?.state !== "undone",
        words: (byRightHand ? delegated : outcome) ?? "",
        time: card.decidedAt ? when.short(card.decidedAt) : undefined,
        note:
          byRightHand && delegate?.state === "approved"
            ? delegateUndoLine(t, i18n.language, delegate, draft.name)
            : null,
        actions:
          byRightHand || (status === "created" && (card.agentId || routineLeft(card))) ? (
            <>
              {byRightHand ? delegateUndo : null}
              {status === "created" && card.agentId ? (
                <Button
                  variant="ghost"
                  size="card"
                  label={t("newAgent.openProfile")}
                  onPress={() => router.push(`/agent/${encodeURIComponent(card.agentId ?? "")}` as never)}
                />
              ) : null}
              {status === "created" &&
              routineLeft(card) &&
              (card.decidedByUserId === meId || createsRoutinesFor(dir.agentById.get(card.agentId ?? ""))) ? (
                // Not made with it (the agent wasn't where it reports yet): made from here once it is, by who made the
                // agent (its owner) or who may make a routine for it (ADR 0085 addendum of 2026-11-17).
                <Button
                  variant="ghost"
                  size="card"
                  label={t("newAgent.routineKeep", { name: draft.routine?.name })}
                  disabled={makeRoutine.isPending}
                  onPress={() => makeRoutine.mutate(messageId, { onError: failed })}
                />
              ) : null}
            </>
          ) : null,
      };
  return (
    <AskCard
      id={messageId}
      kind="agent"
      agentId={proposerId ?? ""}
      waitsFor={decides ? "you" : sends && !card.askedAt ? t("rightHand.card.onlyCreators") : null}
      answer={answer}
      lead={(byRightHand && delegate?.reason) || why || t("actionCard.agentProposal.title", { agent: proposer })}
      well={{
        tile: <AgentAvatar agent={fullLook(draft.appearance)} size={20} name={draft.name} live={false} />,
        title: draft.name,
        detail: [`@${draft.handle}`, draft.role].filter(Boolean).join(" · "),
        more: {
          label: t("ask.seeChange"),
          content: (
            <Text variant="footnote" tone="muted">
              {suggestedAiText(t, draft.ai)}
            </Text>
          ),
        },
      }}
      body={
        (delegated && open) || lines.length > 0 ? (
          <>
            {delegated && open ? (
              <Text variant="footnote" tone="muted">
                {delegated}
              </Text>
            ) : null}
            {lines.length > 0 ? <Lines lines={lines} draft={draft} /> : null}
          </>
        ) : undefined
      }
      foot={
        <AskFoot>
          {decides && rightHand ? (
            <>
              <Button
                variant="primary"
                size="card"
                wide
                icon={test ? "bolt" : undefined}
                label={test ? t("rightHand.card.createTest") : t("newAgent.create", { name: draft.name })}
                disabled={busy}
                onPress={createIt}
              />
              <AskButtons
                primary={
                  <Button
                    variant="secondary"
                    size="card"
                    wide
                    label={t("rightHand.card.editFirst")}
                    disabled={busy}
                    onPress={edit}
                  />
                }
                secondary={
                  <Button
                    variant="ghost"
                    size="card"
                    wide
                    label={t("rightHand.card.dismiss")}
                    disabled={busy}
                    onPress={dismiss}
                  />
                }
              />
            </>
          ) : decides ? (
            <>
              <AskButtons
                primary={
                  <Button
                    variant="primary"
                    size="card"
                    wide
                    label={t("newAgent.create", { name: draft.name })}
                    disabled={busy}
                    onPress={createIt}
                  />
                }
                secondary={
                  <Button
                    variant="secondary"
                    size="card"
                    wide
                    label={t("actionCard.agentProposal.review")}
                    disabled={busy}
                    onPress={edit}
                  />
                }
              />
              <Button variant="ghost" size="card" wide label={t("approval.refuse")} disabled={busy} onPress={dismiss} />
            </>
          ) : sends && card.askedAt ? (
            <SentToAdminsLine orgId={orgId} askedAt={card.askedAt} />
          ) : sends ? (
            <Button
              variant="primary"
              size="card"
              wide
              icon="send"
              label={t("rightHand.card.askAdmin")}
              loading={ask.isPending}
              onPress={() => ask.mutate(messageId, { onError: failed })}
            />
          ) : (
            <Text variant="small" tone="muted">
              {outcome}
            </Text>
          )}
        </AskFoot>
      }
    />
  );
});

/**
 * How each line of a proposal reads (its icon and words, who gives it when the viewer can't), for its card and for
 * "Editar antes".
 */
export function useProposalLineWords(draft: AgentDraft) {
  const { t, i18n } = useTranslation();
  const { orgId } = useOrg();
  const dir = useDirectory();
  const { colors } = useTheme();
  const channels = useChannels(orgId);
  const connections = useConnections(orgId);
  const servers = useCustomServers(orgId);
  const catalog = useCatalog();
  const channelNameById = useMemo(() => new Map((channels.data ?? []).map((c) => [c.id, c.name])), [channels.data]);
  const appById = useMemo(() => {
    const items = connectedItems(connections.data ?? [], servers.data ?? [], catalog.data?.connectors ?? []);
    return new Map(items.map((a) => [a.id, a]));
  }, [connections.data, servers.data, catalog.data?.connectors]);
  const mailById = useMemo(() => new Map((draft.mail ?? []).map((b) => [b.accountId, b])), [draft.mail]);
  const shown = useCallback(
    (l: ProposalLine): { icon: ReactNode; text: string } => {
      const says = (level: "read" | "write" | undefined, name: string) =>
        t(level === "write" ? "newAgent.preview.readsWrites" : "newAgent.preview.reads", { name });
      if (l.kind === "channel") {
        const name = channelNameById.get(l.id);
        return {
          icon: <Icon name="hash" size={13} color={colors.muted} />,
          text: name ?? t("actionCard.agentProposal.aChannel"),
        };
      }
      if (l.kind === "app") {
        const item = appById.get(l.id);
        const name = item ? itemName(t, item) : t("actionCard.agentProposal.anApp");
        return {
          icon: <ConnectorIcon def={item?.def ?? null} image={item?.image} label={name} size={16} />,
          text: says(l.level, name),
        };
      }
      if (l.kind === "mail") {
        const box = mailById.get(l.id);
        return { icon: <Icon name="mail" size={13} color={colors.muted} />, text: says(l.level, box?.address ?? "") };
      }
      if (l.kind === "computer") {
        return {
          icon: <Icon name="laptop" size={13} color={colors.muted} />,
          text: t("actionCard.agentProposal.worksOn", { name: draft.computer?.name ?? "" }),
        };
      }
      const routine = draft.routine;
      return {
        icon: <Icon name="clock" size={13} color={colors.muted} />,
        text: routine ? [routine.name, proposedRoutineWhen(t, i18n.language, routine)].join(" · ") : l.id,
      };
    },
    [t, i18n.language, colors.muted, channelNameById, appById, mailById, draft.computer?.name, draft.routine],
  );
  const needs = useCallback(
    (l: ProposalLine) =>
      !l.needs
        ? null
        : l.needs.who === "admin"
          ? t("actionCard.agentProposal.needsAdmin")
          : t("actionCard.agentProposal.needsPerson", {
              name: dir.memberById.get(l.needs.userId)?.name ?? t("actionCard.agentProposal.itsOwner"),
            }),
    [t, dir.memberById],
  );
  return { shown, needs };
}

/** What the proposed agent gets, a line each; a line the viewer can't give says who does, one it got takes a check. */
const Lines = memo(function Lines({ lines, draft }: { lines: ProposalLine[]; draft: AgentDraft }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { shown, needs } = useProposalLineWords(draft);
  return (
    <View style={styles.lines} accessibilityLabel={t("actionCard.agentProposal.lines", { name: draft.name })}>
      {lines.map((l) => {
        const { icon, text } = shown(l);
        const who = [
          l.kind === "routine" && l.given === false ? t("actionCard.agentProposal.routineNotMade") : null,
          needs(l),
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <View key={l.key} style={styles.line}>
            <View style={styles.mark}>{l.given ? <Icon name="check" size={13} color={colors.success} /> : icon}</View>
            <View style={styles.fill}>
              <Text variant="footnote" tone="ink2">
                {text}
                {/* Someone else gives it: it doesn't wait on the viewer, so no amber. */}
                {who ? <Text style={{ color: colors.muted }}>{` · ${who}`}</Text> : null}
              </Text>
              {l.kind === "routine" && draft.routine ? (
                <Text variant="footnote" tone="muted" numberOfLines={2}>
                  {draft.routine.prompt}
                </Text>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  lines: { gap: 4 },
  line: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  mark: { width: 16, height: 18, alignItems: "center", justifyContent: "center" },
  // Its words wrap: the icon stays on the first line.
  sent: { flexDirection: "row", alignItems: "flex-start", gap: 6 },
});
