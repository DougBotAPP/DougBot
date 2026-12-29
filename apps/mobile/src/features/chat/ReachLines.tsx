import { type Message, useAddChannelMember, useChannels } from "@dougbot/client";
import { type AgentUnavailableEvent, unavailableNotice } from "@dougbot/client/lib/audience";
import { errorText } from "@dougbot/client/lib/errors";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { can } from "@dougbot/client/lib/permissions";
import { type ReachEntry, reachKey, reachOf, reachOpens } from "@dougbot/client/lib/reach";
import { calmChat } from "@dougbot/client/lib/simple-mode";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg, useOrgMaybe } from "@/providers/org";
import { LineIcon, ROW_CARD_INSET, RowAction, Text, useTheme, useToast } from "@/ui";
import { useDirectory, useOrgId } from "../shared/hooks";
import { tapHaptic } from "../shared/parts";
import { boldRuns } from "./actions";
import { ConsultPairRow, useConsultById } from "./ConsultGroup";
import { useCardTop } from "./look";

const LIST_GAP = 8;

/**
 * On the phone, under an agent's message, every agent it @named that its mention didn't wake (`meta.reach`): one
 * outside the conversation got it by direct message (the two agents' pair row, opening their conversation), one it couldn't call
 * says why. The receipts' card, as the team actions' rows
 * beside it (TeamChecks.tsx): a sunken fill here stood apart from the raised cards under the same reply.
 */
export function ReachLines({ message: m }: { message: Message }) {
  if (m.author.type !== "agent" || reachOf(m.meta).length === 0) return null;
  return <ReachLinesBody message={m} />;
}

function ReachLinesBody({ message: m }: { message: Message }) {
  // Calm chat (docs/adr/doug-0046-conversation-without-technique.md, addendum 2026-12-04): an agent handed work to
  // another by direct message is their own business; what needs a person stays.
  const calm = calmChat(useOrgMaybe()?.org);
  const list = reachOf(m.meta).filter((e) => !(calm && reachOpens(e) && e.consultationId));
  // Cards under the message's words: the body's card gap above them, as every card in a message.
  const cardTop = useCardTop();
  if (list.length === 0) return null;
  return (
    <View style={[styles.list, cardTop]}>
      {list.map((e) => (
        <Row key={e.agentId} entry={e} channelId={m.channelId} authorId={m.author.id ?? ""} />
      ))}
    </View>
  );
}

function Row({ entry: e, channelId, authorId }: { entry: ReachEntry; channelId: string; authorId: string }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const orgId = useOrgId();
  const { org } = useOrg();
  const dir = useDirectory();
  const channel = useChannels(orgId).data?.find((c) => c.id === channelId);
  // A DM isn't in the channel list: "in this conversation".
  const place = channel ? t("reach.inChannel", { name: channel.name }) : t("reach.inHere");
  const agent = dir.agentById.get(e.agentId);
  const g = agentGrammar(agent?.name ?? `@${e.handle}`);
  const handed = Boolean(e.consultationId);
  const talk = useConsultById(channelId, reachOpens(e) ? e.consultationId : undefined);
  // Who manages channels may add it here, as on the web: one handed over by direct message for not being in the
  // channel, or one a private conversation kept out. A DM has no members to add.
  const addable =
    Boolean(channel) &&
    ((handed && e.reason === "not_in_channel") || Boolean(e.private)) &&
    can(org, "manage_channels");
  const runs = boldRuns(t(reachKey(e) as "reach.handed", { ...g, place }) as string);
  const detail = [
    !handed && e.outside ? t("reach.outside", { place }) : null,
    e.routine ? t("reach.routine", { name: e.routine.name }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  // Handed to it by direct message: the two agents talking, as the pill that opens their conversation. The list's gap
  // stands between it and what is above or under it.
  if (talk)
    return (
      <View style={styles.talk}>
        <ConsultPairRow askerId={authorId} channelId={channelId} items={[talk]} place="list" />
        {addable ? <AddToChannel agentId={e.agentId} channelId={channelId} name={g.name} /> : null}
      </View>
    );
  return (
    <View style={[styles.one, { backgroundColor: colors.raised, borderColor: colors.line2 }]}>
      <View style={styles.head}>
        <LineIcon name={handed ? "chat" : "info"} size={15} color={colors.muted} variant="small" />
        <View style={styles.words}>
          <Text variant="small" tone="ink2">
            {runs.map((r, i) =>
              r.bold ? (
                <Text key={String(i)} variant="small" tone="ink" style={styles.bold}>
                  {r.text}
                </Text>
              ) : (
                r.text
              ),
            )}
          </Text>
          {detail ? (
            <Text variant="caption" tone="faint" numberOfLines={1} style={styles.detail}>
              {detail}
            </Text>
          ) : null}
        </View>
      </View>
      {/* The action under the words, on their column: beside them it squeezed the words into three cut lines. */}
      {addable ? (
        <View style={styles.act}>
          <AddToChannel agentId={e.agentId} channelId={channelId} name={g.name} />
        </View>
      ) : null}
    </View>
  );
}

/** "Adicionar ao grupo": the agent joins this channel, as the web's reach row offers. */
function AddToChannel({ agentId, channelId, name }: { agentId: string; channelId: string; name: string }) {
  const { t } = useTranslation();
  const toast = useToast();
  const add = useAddChannelMember(useOrgId());
  return (
    <RowAction
      label={t("reach.add")}
      disabled={add.isPending || add.isSuccess}
      onPress={() => {
        tapHaptic();
        add.mutate(
          { channelId, member: { agentId } },
          {
            onSuccess: () => toast({ title: t("reach.added", { name }) }),
            onError: (error: unknown) => toast({ title: errorText(t, error), icon: "x" }),
          },
        );
      }}
    />
  );
}

/** In place of the composer, in an agent's conversation, for who may not call agents (`canTalk`): why, in one line. */
export function AgentLocked() {
  const { t } = useTranslation();
  return (
    <View style={styles.locked}>
      <Text variant="small" tone="muted" style={styles.lockedText}>
        {unavailableNotice(t)}
      </Text>
    </View>
  );
}

/**
 * Over the composer, as the web's line under my message: why each agent my message here named won't answer me
 * (`agent.unavailable`), in my words.
 */
export function UnavailableLines({ notices }: { notices: AgentUnavailableEvent[] }) {
  if (notices.length === 0) return null;
  return <UnavailableLinesBody notices={notices} />;
}

function UnavailableLinesBody({ notices }: { notices: AgentUnavailableEvent[] }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return (
    <View style={styles.unavailable} accessibilityLiveRegion="polite">
      {notices.map((n) => (
        <View key={n.agentId} style={styles.unavailableRow}>
          <LineIcon name="lock" size={13} color={colors.muted} variant="footnote" />
          <Text variant="footnote" tone="muted" style={styles.grow}>
            {unavailableNotice(t)}
          </Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: LIST_GAP },
  locked: { alignItems: "center", paddingVertical: 6 },
  unavailable: { gap: 4, paddingHorizontal: 16, paddingBottom: 6 },
  unavailableRow: { flexDirection: "row", alignItems: "flex-start", gap: 6 },
  grow: { flex: 1, minWidth: 0 },
  lockedText: { textAlign: "center" },
  bold: { fontWeight: "600" },
  // The icon on the words' first line, the words across the card, as wide as they are; the action under them on their
  // column.
  one: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    gap: 4,
    paddingVertical: 12,
    ...ROW_CARD_INSET,
    borderWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: 14,
    borderTopRightRadius: 14,
    borderBottomRightRadius: 14,
    borderBottomLeftRadius: 6,
  },
  head: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  words: { flexShrink: 1, minWidth: 0 },
  // The text column: the icon's 15 and the 8 after it.
  act: { paddingLeft: 15 + 8, alignItems: "flex-start" },
  // The pill and, under it on its left edge, Adicionar ao grupo.
  talk: { alignItems: "flex-start", gap: 4 },
  detail: { marginTop: 2 },
});
