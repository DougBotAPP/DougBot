import { useLiveVoice, useRoster } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { can } from "@dougbot/client/lib/permissions";
import { type MutableRefObject, memo, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, GroupedFooter, GroupedHeader, GroupedList, GroupedRow, SheetScreen, Text } from "@/ui";
import { AgentFace, Face } from "../shared/Face";
import { useDirectory, useMeId, useOrgId } from "../shared/hooks";
import { goBack } from "../shared/parts";
import { TextArea } from "../shared/TextArea";
import { useCalls, useRoomState } from "./CallProvider";
import { inviteableCallAgents } from "./logic";
import type { PhoneRoom } from "./phone-room";

const MAX_AGENTS = 5;
const MAX_PEOPLE = 10;

const PersonPickRow = memo(function PersonPickRow({
  userId,
  name,
  checked,
  disabled,
  onToggle,
}: {
  userId: string;
  name: string;
  checked: boolean;
  disabled: boolean;
  onToggle: (userId: string) => void;
}) {
  const onPress = useCallback(() => onToggle(userId), [onToggle, userId]);
  return (
    <GroupedRow
      label={name}
      leading={<Face who={{ type: "person", id: userId }} size={28} live={false} />}
      checked={checked}
      disabled={disabled}
      onPress={onPress}
    />
  );
});

/** The workspace's people to call, but those left out (oneself, who's already on the call). */
const PeopleRows = memo(function PeopleRows({
  except,
  picked,
  onChange,
}: {
  except: readonly string[];
  picked: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  const { t } = useTranslation();
  const dir = useDirectory();
  const people = useMemo(() => {
    const excluded = new Set(except);
    return [...dir.memberById.values()].filter((m) => !excluded.has(m.userId));
  }, [dir.memberById, except]);
  const pickedSet = useMemo(() => new Set(picked), [picked]);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const toggle = useCallback(
    (userId: string) => {
      const cur = pickedRef.current;
      onChange(cur.includes(userId) ? cur.filter((id) => id !== userId) : [...cur, userId]);
    },
    [onChange],
  );
  if (!people.length)
    return (
      <Text variant="footnote" tone="faint">
        {t("liveVoice.invite.none")}
      </Text>
    );
  const full = picked.length >= MAX_PEOPLE;
  return (
    <GroupedList>
      {people.map((person) => {
        const on = pickedSet.has(person.userId);
        return (
          <PersonPickRow
            key={person.userId}
            userId={person.userId}
            name={person.name ?? ""}
            checked={on}
            disabled={!on && full}
            onToggle={toggle}
          />
        );
      })}
    </GroupedList>
  );
});

const AgentPickRow = memo(function AgentPickRow({
  agentId,
  name,
  role,
  checked,
  disabled,
  onToggle,
}: {
  agentId: string;
  name: string;
  role?: string | null;
  checked: boolean;
  disabled: boolean;
  onToggle: (agentId: string) => void;
}) {
  const onPress = useCallback(() => onToggle(agentId), [onToggle, agentId]);
  return (
    <GroupedRow
      label={name}
      sub={role ?? undefined}
      leading={<AgentFace agentId={agentId} size={28} live={false} />}
      checked={checked}
      disabled={disabled}
      onPress={onPress}
    />
  );
});

/** Isolated topic input so typing never re-renders the agent and member lists below. */
const CallTopicField = memo(function CallTopicField({ topicRef }: { topicRef: MutableRefObject<string> }) {
  const { t } = useTranslation();
  const [topic, setTopic] = useState(topicRef.current);
  const onChangeText = useCallback(
    (next: string) => {
      topicRef.current = next;
      setTopic(next);
    },
    [topicRef],
  );
  return (
    <View style={styles.group}>
      <GroupedHeader>{t("liveVoice.call.topic")}</GroupedHeader>
      <TextArea
        value={topic}
        onChangeText={onChangeText}
        maxLength={500}
        minHeight={64}
        placeholder={t("liveVoice.call.topicHint")}
      />
    </View>
  );
});

/**
 * "Chamada de voz" from a conversation's header (docs/adr/doug-0006-live-voice.md, the phone app): the agents on the
 * call (up to 5, the first three picked), a topic they open on, and people to call too. Without the workspace's
 * GPT-Live key the agents wait: the call is between people.
 */
export function StartCallSheet({ channelId, title }: { channelId: string; title: string }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const me = useMeId() ?? "";
  const dir = useDirectory();
  const calls = useCalls();
  const status = useLiveVoice(orgId);
  const roster = useRoster(orgId, channelId);
  const available = status.data?.state === "ok";
  const agents = useMemo(
    () =>
      (roster.data ?? [])
        .filter((r) => r.type === "agent")
        .flatMap((r) => {
          const a = dir.agentById.get(r.id);
          return a ? [a] : [];
        }),
    [roster.data, dir.agentById],
  );
  const [picked, setPicked] = useState<string[] | null>(null);
  const chosen = useMemo(
    () => (available ? (picked ?? agents.slice(0, 3).map((a) => a.id)) : []),
    [available, picked, agents],
  );
  const chosenSet = useMemo(() => new Set(chosen), [chosen]);
  const chosenRef = useRef(chosen);
  chosenRef.current = chosen;
  const toggleAgent = useCallback((agentId: string) => {
    const cur = chosenRef.current;
    setPicked(cur.includes(agentId) ? cur.filter((id) => id !== agentId) : [...cur, agentId]);
  }, []);
  const topicRef = useRef("");
  const [people, setPeople] = useState<string[]>([]);
  const exceptMe = useMemo(() => [me], [me]);
  return (
    <SheetScreen>
      <Text variant="title2">{t("liveVoice.call.title")}</Text>
      <Text variant="footnote" tone="faint">
        {t("liveVoice.call.lead")}
      </Text>
      {agents.length ? (
        <View style={styles.group}>
          <GroupedHeader>{t("liveVoice.phone.agents")}</GroupedHeader>
          <GroupedList>
            {agents.map((agent) => {
              const on = chosenSet.has(agent.id);
              return (
                <AgentPickRow
                  key={agent.id}
                  agentId={agent.id}
                  name={agent.name}
                  role={agent.role}
                  checked={on}
                  disabled={!available || (!on && chosen.length >= MAX_AGENTS)}
                  onToggle={toggleAgent}
                />
              );
            })}
          </GroupedList>
          {!available ? <GroupedFooter>{t("liveVoice.call.keyWhere")}</GroupedFooter> : null}
        </View>
      ) : null}
      {chosen.length > 0 ? <CallTopicField topicRef={topicRef} /> : null}
      <View style={styles.group}>
        <GroupedHeader>{t("liveVoice.call.people")}</GroupedHeader>
        <PeopleRows except={exceptMe} picked={people} onChange={setPeople} />
      </View>
      <Button
        variant="primary"
        wide
        label={chosen.length ? t("liveVoice.call.startWith", { count: chosen.length }) : t("liveVoice.call.peopleOnly")}
        onPress={() => {
          goBack();
          calls?.startRoom(channelId, title, chosen, { topic: topicRef.current.trim() || null, invite: people });
        }}
      />
    </SheetScreen>
  );
}

/** "Chamar pessoa" during a call: they get a mention (a push) and their open app rings. */
export function InviteSheet() {
  const calls = useCalls();
  const current = calls?.current;
  if (current?.kind !== "room") return null;
  return <InviteRows call={current.call} />;
}

function InviteRows({ call }: { call: PhoneRoom }) {
  const { t, i18n } = useTranslation();
  const me = useMeId() ?? "";
  const dir = useDirectory();
  const s = useRoomState(call);
  const [picked, setPicked] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const roomPeople = s.room?.people;
  const here = useMemo(() => [me, ...(roomPeople?.map((p) => p.userId) ?? [])], [me, roomPeople]);
  return (
    <SheetScreen>
      <Text variant="title2">{t("liveVoice.invite.title")}</Text>
      <Text variant="footnote" tone="faint">
        {t("liveVoice.invite.lead")}
      </Text>
      <PeopleRows except={here} picked={picked} onChange={setPicked} />
      {problem ? (
        <Text variant="footnote" tone="danger" accessibilityRole="alert">
          {problem}
        </Text>
      ) : null}
      <Button
        variant="primary"
        wide
        label={t("liveVoice.invite.send")}
        disabled={!picked.length}
        loading={sending}
        onPress={async () => {
          setSending(true);
          setProblem(null);
          try {
            const out = await call.invite(picked);
            if (out.refused.length) {
              setProblem(
                t("liveVoice.invite.refused", {
                  names: out.refused.map((id) => dir.memberById.get(id)?.name ?? "").join(", "),
                }),
              );
              setPicked([]);
            } else goBack();
          } catch (error) {
            setProblem(errorText(t, error, i18n.language));
          } finally {
            setSending(false);
          }
        }}
      />
    </SheetScreen>
  );
}

/** "Convidar agente" during a call: adds talkable agents (or removes ones already in) when live voice is on. */
export function InviteAgentSheet() {
  const calls = useCalls();
  const current = calls?.current;
  if (current?.kind !== "room") return null;
  return <InviteAgentRows call={current.call} />;
}

const EMPTY_IDS: readonly string[] = [];

function InviteAgentRows({ call }: { call: PhoneRoom }) {
  const { t, i18n } = useTranslation();
  const { orgId, org } = useOrg();
  const dir = useDirectory();
  const status = useLiveVoice(orgId);
  const s = useRoomState(call);
  const [picked, setPicked] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const available = status.data?.state === "ok";
  const canTalkAtAll = can(org, "talk_to_agents");
  const currentIds = s.room?.agentIds ?? EMPTY_IDS;
  const inCall = useMemo(
    () =>
      currentIds.flatMap((id) => {
        const a = dir.agentById.get(id);
        return a ? [a] : [];
      }),
    [currentIds, dir.agentById],
  );
  const slots = Math.max(0, MAX_AGENTS - currentIds.length);
  const agents = useMemo(() => inviteableCallAgents(dir.agents, org, currentIds), [dir.agents, org, currentIds]);
  const pickedSet = useMemo(() => new Set(picked), [picked]);
  const toggleAgent = useCallback((agentId: string) => {
    setPicked((cur) => (cur.includes(agentId) ? cur.filter((id) => id !== agentId) : [...cur, agentId]));
  }, []);
  return (
    <SheetScreen>
      <Text variant="title2">{t("liveVoice.inviteAgent.title")}</Text>
      {available ? (
        <Text variant="footnote" tone="faint">
          {t("liveVoice.inviteAgent.lead")}
        </Text>
      ) : null}
      {inCall.length > 0 ? (
        <View style={styles.group}>
          <GroupedHeader>{t("liveVoice.inviteAgent.inCall")}</GroupedHeader>
          <GroupedList>
            {inCall.map((agent) => (
              <GroupedRow
                key={agent.id}
                label={agent.name}
                sub={agent.role ?? undefined}
                leading={<AgentFace agentId={agent.id} size={28} live={false} />}
                disabled={removing === agent.id}
                remove={{
                  label: t("liveVoice.room.removeAgent", { name: agent.name }),
                  onPress: async () => {
                    setRemoving(agent.id);
                    setProblem(null);
                    try {
                      await call.removeAgent(agent.id);
                    } catch (error) {
                      setProblem(errorText(t, error, i18n.language));
                    } finally {
                      setRemoving(null);
                    }
                  },
                }}
              />
            ))}
          </GroupedList>
        </View>
      ) : null}
      {!available ? (
        <View style={styles.group}>
          <Text variant="footnote" tone="faint">
            {t("liveVoice.call.keyWhere")}
          </Text>
          {!can(org, "configure") ? (
            <Text variant="footnote" tone="faint">
              {t("liveVoice.call.keyAsk")}
            </Text>
          ) : null}
        </View>
      ) : !canTalkAtAll ? (
        <Text variant="footnote" tone="faint">
          {t("liveVoice.inviteAgent.noPermission")}
        </Text>
      ) : slots === 0 ? (
        <Text variant="footnote" tone="faint">
          {t("liveVoice.inviteAgent.full", { max: MAX_AGENTS })}
        </Text>
      ) : !agents.length ? (
        <Text variant="footnote" tone="faint">
          {t("liveVoice.inviteAgent.none")}
        </Text>
      ) : (
        <View style={styles.group}>
          <GroupedHeader>{t("liveVoice.phone.agents")}</GroupedHeader>
          <GroupedList>
            {agents.map((agent) => {
              const on = pickedSet.has(agent.id);
              return (
                <AgentPickRow
                  key={agent.id}
                  agentId={agent.id}
                  name={agent.name}
                  role={agent.role}
                  checked={on}
                  disabled={!on && picked.length >= slots}
                  onToggle={toggleAgent}
                />
              );
            })}
          </GroupedList>
        </View>
      )}
      {problem ? (
        <Text variant="footnote" tone="danger" accessibilityRole="alert">
          {problem}
        </Text>
      ) : null}
      {available && canTalkAtAll && slots > 0 && agents.length > 0 ? (
        <Button
          variant="primary"
          wide
          label={t("liveVoice.inviteAgent.send")}
          disabled={!picked.length}
          loading={sending}
          onPress={async () => {
            setSending(true);
            setProblem(null);
            try {
              await call.addAgents(picked);
              goBack();
            } catch (error) {
              setProblem(errorText(t, error, i18n.language));
            } finally {
              setSending(false);
            }
          }}
        />
      ) : null}
    </SheetScreen>
  );
}

const styles = StyleSheet.create({
  group: { gap: 6 },
});
