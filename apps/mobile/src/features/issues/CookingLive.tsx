import { type CookingQueue, useApi, useMission, useMissionControl } from "@dougbot/client";
import { useMutation } from "@tanstack/react-query";
import { router } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Animated, Pressable, View } from "react-native";
import { useAppActive } from "@/lib/useAppActive";
import { useRealtime } from "@/providers/realtime";
import { Button, Icon, Text, useReducedMotion, useTheme } from "@/ui";
import { useSimpleMode } from "@/ui/simple-mode";
import { useChatLive } from "../chat/live";
import { chatHref } from "../links/logic";
import { useOrgId } from "../shared/hooks";
import { useSheet } from "../shared/SheetHost";
import { TextArea } from "../shared/TextArea";
import { Choice } from "./CookingChoice";
import { CrewSummary } from "./CookingCrew";
import { specialists as interns } from "./cooking";

type Job = keyof typeof interns;
export function Intern({ missions }: { missions: { missionId: string; title: string }[] }) {
  const [id, select] = useState(missions[0]?.missionId ?? "");
  const org = useOrgId(),
    api = useApi();
  const { t } = useTranslation();
  const [job, choose] = useState<Job>("frontend");
  const [question, edit] = useState("");
  const active = useMission(org, id);
  const ask = useMutation({
    mutationFn: () => api.missions.cookingIntern(org, id, { specialty: job, question: question.trim() }),
    retry: false,
    gcTime: 0,
  });
  return (
    <>
      <Text variant="title">{t("mobile.cook.interns")}</Text>
      {!ask.data &&
        missions.map((m) => (
          <Choice
            key={m.missionId}
            label={m.title}
            active={id === m.missionId}
            disabled={ask.isPending}
            choose={() => select(m.missionId)}
          />
        ))}
      {!missions.length && <Text>{t("mobile.cook.internHint")}</Text>}
      {ask.data ? (
        <>
          <Text>{t("mobile.cook.dismissed", { name: ask.data.name })}</Text>
          <Text selectable>{ask.data.answer}</Text>
        </>
      ) : (
        <>
          <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
            {(Object.keys(interns) as Job[]).map((k) => (
              <Choice
                key={k}
                active={k === job}
                disabled={ask.isPending}
                label={t(`mobile.cook.${k}`)}
                choose={() => choose(k)}
              />
            ))}
          </View>
          <Text style={{ fontWeight: "700" }}>{interns[job]}</Text>
          <Text tone="muted">{t("mobile.cook.scope")}</Text>
          <TextArea
            value={question}
            onChangeText={edit}
            editable={!ask.isPending}
            placeholder={t("mobile.cook.question")}
            accessibilityLabel={t("mobile.cook.question")}
            limit={{ max: 2000 }}
          />
          {ask.isError && <Text>{t("mobile.cook.consultFailed")}</Text>}
          <Button
            wide
            variant="primary"
            label={t("mobile.cook.consult")}
            loading={ask.isPending}
            disabled={
              active.data?.role !== "owner" ||
              active.data?.status !== "active" ||
              !question.trim() ||
              question.trim().length > 2000
            }
            onPress={() => ask.mutate()}
          />
        </>
      )}
    </>
  );
}
function Signal({ running, label }: { running: boolean; label: string }) {
  const reduced = useReducedMotion(),
    simple = useSimpleMode();
  const { colors: c } = useTheme();
  const pulse = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (!running || reduced || simple) return;
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.35, duration: 650, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1, duration: 650, useNativeDriver: true }),
      ]),
    );
    animation.start();
    return () => {
      animation.stop();
      pulse.setValue(1);
    };
  }, [pulse, reduced, running, simple]);
  return (
    <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
      <Animated.View
        style={{
          width: 8,
          height: 8,
          borderRadius: 4,
          backgroundColor: running ? c.greenText : c.faint,
          opacity: pulse,
        }}
      />
      <Text variant="footnote" tone="muted" accessibilityLiveRegion="polite" style={{ flex: 1 }}>
        {label}
      </Text>
    </View>
  );
}

export function LiveMission({
  row,
  name,
  canAsk,
}: {
  row: CookingQueue["executions"][number];
  name?: string;
  canAsk: boolean;
}) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const org = useOrgId();
  const active = useAppActive();
  const connected = useRealtime().status === "open" && active;
  const sheet = useSheet();
  const { data: m, isError } = useMission(org, row.missionId);
  const control = useMissionControl(org);
  const chat = useChatLive(org, row.channelId, active);
  const run = chat.runs.find((r) => r.threadId === row.threadId && r.agentId === m?.agentId);
  const running =
    connected &&
    m?.status === "active" &&
    !isError &&
    !!run &&
    !run.retry &&
    !run.stopping &&
    ["thinking", "running"].includes(run.status);
  const step = run?.tool ?? run?.step?.tool;
  const status =
    !connected || isError
      ? t("mobile.cook.reconnecting")
      : run?.status === "failed"
        ? t("mobile.cook.interrupted")
        : run?.status === "waiting_approval" || m?.pending.commands
          ? t("mobile.cook.waiting")
          : running
            ? (step ?? t("mobile.cook.working"))
            : t(`mobile.cook.${row.status}`);
  return (
    <View style={{ gap: 6 }}>
      <Pressable
        accessibilityRole="button"
        style={{ flexDirection: "row", gap: 8, alignItems: "center", minHeight: 54 }}
        onPress={() => router.push(chatHref(row.channelId, row.threadId))}
      >
        <View style={{ flex: 1, gap: 6 }}>
          <Text style={{ fontWeight: "600" }}>{row.title}</Text>
          <Signal
            running={running}
            label={[name, status, m?.plan.total ? `${m.plan.done}/${m.plan.total}` : null].filter(Boolean).join(" · ")}
          />
          {running && run?.step?.said && (
            <Text numberOfLines={2} tone="muted">
              {run.step.said}
            </Text>
          )}
        </View>
        <Icon name="right" color={c.faint} size={16} />
      </Pressable>
      <CrewSummary settings={row.crewSettings} autoCrew={row.autoCrew} crew={row.crew} consulted={row.consulted} />
      {m?.canAct && !isError && (m.status === "active" || m.status === "paused") && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Button
            variant="secondary"
            label={t(m.status === "active" ? "mobile.cook.pause" : "mobile.cook.resume")}
            loading={control.isPending}
            onPress={() => control.mutate({ missionId: m.id, action: m.status === "active" ? "pause" : "resume" })}
          />
          {canAsk && m.status === "active" && m.role === "owner" && (
            <Button
              variant="secondary"
              label={t("mobile.cook.support")}
              onPress={() => sheet.open(<Intern missions={[row]} />)}
            />
          )}
        </View>
      )}
      {control.isError && <Text>{t("mobile.cook.error")}</Text>}
    </View>
  );
}
