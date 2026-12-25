import {
  type Mission,
  type MissionCommand,
  type MissionCommandDecision,
  type MissionDelivery,
  type MissionSuggestionMeta,
  useApi,
  useMission,
  useMissionAct,
  useMissionCommands,
  useMissionDeliveries,
} from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { executorName, ruleText } from "@dougbot/client/lib/missions";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Pressable, Text as RNText, StyleSheet, View } from "react-native";
import { Button, type IconName, LineIcon, Locked, Text, ToggleSwitch, useTheme, useToast } from "@/ui";
import { FoldedBody } from "../chat/FoldedBody";
import { useCardTop } from "../chat/look";
import { MessageFiles } from "../files/MessageFiles";
import { AgentFace } from "../shared/Face";
import { useColors, useDirectory, useMeId, useOrgId, useWhen } from "../shared/hooks";
import { PromptForm, SheetTitle } from "../shared/PromptForm";
import { successHaptic, tapHaptic, useSurface } from "../shared/parts";
import { useSheet } from "../shared/SheetHost";

/**
 * What a mission waits on a person for besides its reviews and decisions (`cards.tsx`): a command its executor may not
 * run alone, the delivery that ends it, and what someone who can't give it work suggested. In the conversation and,
 * the first two, on the mission's screen: whatever `waitingCount` counts has its answer on the phone.
 */

function Ask({ icon, cap, children }: { icon: IconName; cap: string; children: ReactNode }) {
  const top = useCardTop(8);
  const surface = useSurface();
  const c = useColors();
  return (
    <View style={[styles.card, surface, top]}>
      <View style={styles.cap}>
        <LineIcon name={icon} size={15} color={c.muted} variant="caption" />
        <Text variant="caption" tone="muted" style={[styles.bold, styles.shrink]}>
          {cap}
        </Text>
      </View>
      {children}
    </View>
  );
}

/** Answered: what became of it, in one quiet line. */
function Settled({ icon, ok = false, text }: { icon: IconName; ok?: boolean; text: string }) {
  const surface = useSurface();
  const c = useColors();
  return (
    <View style={[styles.settled, surface]}>
      <LineIcon name={icon} size={15} color={ok ? c.ok : c.muted} variant="small" />
      <Text variant="small" tone="muted" style={styles.grow}>
        {text}
      </Text>
    </View>
  );
}

/** Its message's words are hidden for the card: while it loads there is a card, and one that didn't load says so. */
function NotHere({ icon, cap, failed, retry }: { icon: IconName; cap: string; failed: boolean; retry: () => void }) {
  const { t } = useTranslation();
  const c = useColors();
  return (
    <Ask icon={icon} cap={cap}>
      {failed ? (
        <Button variant="secondary" size="sm" wide label={t("common.retry")} onPress={retry} />
      ) : (
        <ActivityIndicator size="small" color={c.muted} />
      )}
    </Ask>
  );
}

// ── A command ────────────────────────────────────────────────────────────────

export function CommandCard({ missionId, commandId }: { missionId: string; commandId: string }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const mission = useMission(orgId, missionId);
  const commands = useMissionCommands(orgId, missionId);
  const command = commands.data?.commands.find((x) => x.id === commandId);
  if (command && mission.data) return <CommandCardView command={command} mission={mission.data} />;
  const failed = mission.isError || commands.isError;
  // Read, and not among them: nothing to answer.
  if (!failed && !mission.isPending && !commands.isPending) return null;
  return (
    <NotHere
      icon="code"
      cap={t("missions.command.cap", { executor: executorName(mission.data?.executor ?? "claude") })}
      failed={failed}
      retry={() => void Promise.all([mission.refetch(), commands.refetch()])}
    />
  );
}

export function CommandCardView({ command: cmd, mission: m }: { command: MissionCommand; mission: Mission }) {
  const { t } = useTranslation();
  const api = useApi();
  const orgId = useOrgId();
  const dir = useDirectory();
  const when = useWhen();
  const toast = useToast();
  const sheet = useSheet();
  const { colors, fonts } = useTheme();
  const act = useMissionAct(orgId, m.id, (decision: MissionCommandDecision) =>
    api.missions.decideCommand(orgId, m.id, cmd.id, decision),
  );
  const failed = (error: unknown) => toast({ title: errorText(t, error), icon: "x" });
  const answer = (decision: MissionCommandDecision) =>
    act.mutate(decision, {
      onSuccess: () => {
        if (decision !== "deny") successHaptic();
      },
      onError: failed,
    });
  const rules = cmd.rules.map(ruleText).join(", ");
  // What "always" covers is said before it is given: a phone has no tip to hover.
  const always = (decision: "always" | "agent", title: string, hint: string) =>
    sheet.open(
      <AlwaysSheet
        title={title}
        hint={hint}
        onAllow={() =>
          act.mutateAsync(decision).then(() => {
            successHaptic();
            sheet.close();
          }, failed)
        }
      />,
    );
  const by = {
    name: (cmd.decidedBy ? dir.memberById.get(cmd.decidedBy)?.name : undefined) ?? t("missions.someone"),
    time: cmd.decidedAt ? when.time(cmd.decidedAt) : "",
  };
  return (
    <Ask icon="code" cap={t("missions.command.cap", { executor: executorName(m.executor) })}>
      <RNText selectable style={[styles.command, { fontFamily: fonts.mono, color: colors.ink }]}>
        {cmd.command}
      </RNText>
      {cmd.state !== "pending" ? (
        <Text variant="small" tone="muted">
          {cmd.state === "expired"
            ? t("missions.command.expired")
            : cmd.always
              ? t("missions.command.alwaysBy", { ...by, rules })
              : cmd.forAgent && cmd.agentKind
                ? t("missions.command.alwaysAgentBy", { ...by, kind: cmd.agentKind })
                : t(cmd.state === "allowed" ? "missions.command.allowedBy" : "missions.command.deniedBy", by)}
        </Text>
      ) : !m.canAct ? (
        <Text variant="small" tone="muted">
          {t("missions.command.waiting")}
        </Text>
      ) : (
        <Locked when={act.isPending} style={styles.answers}>
          <View style={styles.acts}>
            <View style={styles.grow}>
              <Button
                variant="secondary"
                size="sm"
                wide
                label={t("missions.command.deny")}
                onPress={() => answer("deny")}
              />
            </View>
            <View style={styles.grow}>
              <Button
                variant="primary"
                size="sm"
                wide
                label={t("missions.command.allow")}
                loading={act.isPending}
                onPress={() => answer("allow")}
              />
            </View>
          </View>
          {cmd.rules.length > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              wide
              label={t("missions.command.always")}
              onPress={() =>
                always("always", t("missions.command.always"), t("missions.command.alwaysHint", { rules }))
              }
            />
          ) : null}
          {cmd.agentKind ? (
            <Button
              variant="ghost"
              size="sm"
              wide
              label={t("missions.command.alwaysAgent")}
              onPress={() =>
                always(
                  "agent",
                  t("missions.command.alwaysAgent"),
                  t("missions.command.alwaysAgentHint", { kind: cmd.agentKind }),
                )
              }
            />
          ) : null}
        </Locked>
      )}
    </Ask>
  );
}

function AlwaysSheet({ title, hint, onAllow }: { title: string; hint: string; onAllow: () => Promise<unknown> }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  return (
    <>
      <SheetTitle title={title} />
      <Text variant="body" tone="muted">
        {hint}
      </Text>
      <Button
        variant="primary"
        wide
        label={t("missions.command.allow")}
        loading={busy}
        onPress={() => {
          setBusy(true);
          void onAllow().finally(() => setBusy(false));
        }}
      />
    </>
  );
}

// ── The delivery ─────────────────────────────────────────────────────────────

export function DeliveryCard({ missionId, deliveryId }: { missionId: string; deliveryId: string }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const mission = useMission(orgId, missionId);
  const deliveries = useMissionDeliveries(orgId, missionId);
  const delivery = deliveries.data?.find((x) => x.id === deliveryId);
  if (delivery && mission.data) return <DeliveryCardView delivery={delivery} mission={mission.data} />;
  const failed = mission.isError || deliveries.isError;
  if (!failed && !mission.isPending && !deliveries.isPending) return null;
  return (
    <NotHere
      icon="flag"
      cap={t("missions.delivery.label")}
      failed={failed}
      retry={() => void Promise.all([mission.refetch(), deliveries.refetch()])}
    />
  );
}

export function DeliveryCardView({ delivery: d, mission: m }: { delivery: MissionDelivery; mission: Mission }) {
  const { t } = useTranslation();
  const api = useApi();
  const orgId = useOrgId();
  const meId = useMeId();
  const dir = useDirectory();
  const when = useWhen();
  const c = useColors();
  const toast = useToast();
  const sheet = useSheet();
  const [wiki, setWiki] = useState(true);
  const accept = useMissionAct(orgId, m.id, (saveToWiki: boolean) =>
    api.missions.acceptDelivery(orgId, m.id, d.id, { saveToWiki }),
  );
  const changes = useMissionAct(orgId, m.id, (note: string) =>
    api.missions.requestDeliveryChanges(orgId, m.id, d.id, note),
  );
  const check = useMissionAct(orgId, m.id, (input: { itemId: string; checked: boolean }) =>
    api.missions.checkDelivery(orgId, m.id, d.id, input.itemId, input.checked),
  );
  const failed = (error: unknown) => toast({ title: errorText(t, error), icon: "x" });

  if (d.status === "superseded") return <Settled icon="undo" text={t("missions.delivery.superseded")} />;
  if (d.status !== "pending") {
    const accepted = d.status === "accepted";
    const said = t(accepted ? "missions.delivery.accepted" : "missions.delivery.changesAsked");
    const by = d.decidedBy
      ? t("missions.review.by", {
          name: dir.memberById.get(d.decidedBy)?.name ?? t("missions.someone"),
          time: d.decidedAt ? when.time(d.decidedAt) : "",
        })
      : null;
    return (
      <Settled
        icon={accepted ? "check" : "reply"}
        ok={accepted}
        text={[said, by, d.note].filter(Boolean).join(" · ")}
      />
    );
  }

  const decides = m.canAct && m.status !== "done" && m.status !== "canceled";
  const mine = (item: MissionDelivery["checklist"][number]) => meId !== null && item.checkedBy.includes(meId);
  return (
    <Ask icon="flag" cap={t(decides ? "missions.status.awaitingClose" : "missions.status.readyToClose")}>
      <Text variant="body" style={styles.bold}>
        {d.auto ? t("missions.delivery.allDone") : t("missions.delivery.title", { title: m.title })}
      </Text>
      {d.auto ? (
        <Text variant="small" tone="muted">
          {t("missions.delivery.allDoneText")}
        </Text>
      ) : d.summary ? (
        <FoldedBody body={d.summary} />
      ) : null}
      {d.artifactIds.length > 0 ? (
        <MessageFiles files={d.artifactIds.map((id) => ({ id, title: "", deleted: false }))} />
      ) : null}
      {d.checklist.length > 0 ? (
        <View>
          <Text variant="caption" tone="muted" style={styles.bold}>
            {t("missions.delivery.check")}
            {" · "}
            {t("missions.delivery.checked", { done: d.checklist.filter(mine).length, total: d.checklist.length })}
          </Text>
          {d.checklist.map((item) => {
            const on = mine(item);
            return (
              <Pressable
                key={item.id}
                disabled={!m.canAct || check.isPending}
                onPress={() => {
                  tapHaptic();
                  check.mutate({ itemId: item.id, checked: !on }, { onError: failed });
                }}
                accessibilityRole="checkbox"
                accessibilityLabel={item.text}
                accessibilityState={{ checked: on, disabled: !m.canAct }}
                style={({ pressed }) => [styles.item, pressed && styles.pressed]}
              >
                <LineIcon name={on ? "checkc" : "circle"} size={18} color={on ? c.ok : c.faint} variant="body" />
                <Text variant="body" tone={on ? "muted" : "ink"} style={styles.grow}>
                  {item.text}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {decides ? (
        <Locked when={accept.isPending} style={styles.answers}>
          <Pressable
            onPress={() => {
              tapHaptic();
              setWiki(!wiki);
            }}
            accessibilityRole="switch"
            accessibilityLabel={t("missions.delivery.saveToWiki")}
            accessibilityState={{ checked: wiki }}
            style={styles.wiki}
          >
            <Text variant="small" style={styles.grow}>
              {t("missions.delivery.saveToWiki")}
            </Text>
            <ToggleSwitch value={wiki} />
          </Pressable>
          <View style={styles.acts}>
            <View style={styles.grow}>
              <Button
                variant="secondary"
                size="sm"
                wide
                label={t("missions.delivery.askChanges")}
                onPress={() =>
                  sheet.open(
                    <PromptForm
                      leading={<AgentFace agentId={m.agentId} size={32} />}
                      title={t("missions.delivery.noteLabel")}
                      placeholder={t("missions.delivery.notePlaceholder")}
                      submitLabel={t("missions.delivery.sendChanges")}
                      onSubmit={(note) =>
                        changes.mutateAsync(note).then(() => {
                          sheet.close();
                          toast({ title: t("missions.delivery.sentStamp"), agentId: m.agentId });
                        }, failed)
                      }
                    />,
                  )
                }
              />
            </View>
            <View style={styles.grow}>
              <Button
                variant="primary"
                size="sm"
                wide
                label={t("missions.delivery.accept")}
                loading={accept.isPending}
                onPress={() =>
                  accept.mutate(wiki, {
                    onSuccess: () => {
                      successHaptic();
                      toast({ title: t("missions.delivery.accepted"), agentId: m.agentId });
                    },
                    onError: failed,
                  })
                }
              />
            </View>
          </View>
        </Locked>
      ) : (
        <Text variant="small" tone="muted">
          {t("missions.delivery.readOnly")}
        </Text>
      )}
    </Ask>
  );
}

// ── A suggestion ─────────────────────────────────────────────────────────────

/** Under a person's message that asked the agent for work without the right to: Aceitar or Recusar for who decides. */
export function SuggestionCard({ messageId, suggestion }: { messageId: string; suggestion: MissionSuggestionMeta }) {
  const { t } = useTranslation();
  const api = useApi();
  const orgId = useOrgId();
  const toast = useToast();
  const mission = useMission(orgId, suggestion.missionId);
  const act = useMissionAct(orgId, suggestion.missionId, (outcome: "accept" | "decline") =>
    api.missions.suggestion(orgId, suggestion.missionId, messageId, outcome),
  );
  // The message says so once it is read again.
  const status = suggestion.status === "pending" ? (act.data?.status ?? "pending") : suggestion.status;
  if (status !== "pending")
    return (
      <Settled
        icon={status === "accepted" ? "check" : "x"}
        ok={status === "accepted"}
        text={t(`missions.suggestion.${status}`)}
      />
    );
  const answer = (outcome: "accept" | "decline") =>
    act.mutate(outcome, {
      onSuccess: (out) => toast({ title: t(`missions.suggestion.${out.status}Toast`) }),
      onError: (error) => toast({ title: errorText(t, error), icon: "x" }),
    });
  return (
    <Ask icon="clock" cap={t("missions.suggestion.pending")}>
      {mission.data?.canAct ? (
        <Locked when={act.isPending} style={styles.acts}>
          <View style={styles.grow}>
            <Button
              variant="secondary"
              size="sm"
              wide
              label={t("missions.suggestion.decline")}
              onPress={() => answer("decline")}
            />
          </View>
          <View style={styles.grow}>
            <Button
              variant="primary"
              size="sm"
              wide
              label={t("missions.suggestion.accept")}
              loading={act.isPending}
              onPress={() => answer("accept")}
            />
          </View>
        </Locked>
      ) : (
        <Text variant="small" tone="muted">
          {t("missions.suggestion.waits")}
        </Text>
      )}
    </Ask>
  );
}

const styles = StyleSheet.create({
  card: { padding: 12, borderRadius: 20, gap: 8 },
  cap: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  bold: { fontWeight: "600" },
  grow: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  pressed: { opacity: 0.85 },
  settled: {
    marginTop: 8,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 20,
  },
  command: { fontSize: 14, lineHeight: 20 },
  answers: { gap: 8 },
  acts: { flexDirection: "row", gap: 8 },
  item: { flexDirection: "row", alignItems: "flex-start", gap: 10, paddingVertical: 11 },
  wiki: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 44 },
});
