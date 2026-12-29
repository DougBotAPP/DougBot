import {
  type CentralCouncil,
  type CouncilMember,
  useCancelDougCouncil,
  useDougCouncil,
  useStartDougCouncil,
} from "@dougbot/client";
import type { DougCentralWorkspace } from "@dougbot/client/lib/doug-central";
import { formatFullDate } from "@dougbot/client/lib/format";
import { shownName } from "@dougbot/client/lib/shown-name";
import { memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { Button, CARD_PAD, Icon, PressScale, SearchField, SkeletonList, Text, TOUCH, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { useOpenMotion } from "@/ui/motion/light";
import { RetryLine } from "../shared/TeamSkyEmpty";
import { TextArea } from "../shared/TextArea";
import {
  activeCouncil,
  blankCouncil,
  councilInput,
  councilOptions,
  councilView,
  crossesWorkspaces,
  currentDraft,
  editQuestion,
  MAX_MEMBERS,
  MEMBER_BATCH,
  QUESTION_LIMIT,
  seatKey,
  toggleMember,
} from "./council-view";
import type { CentralLayout } from "./layout";
import { Notice } from "./Sheets";
import { ToolList } from "./ToolList";

export function Council({
  enabled,
  workspaces,
  layout,
  onStarted,
}: {
  enabled: boolean;
  workspaces: DougCentralWorkspace[];
  layout: CentralLayout;
  onStarted: () => void;
}) {
  const { t } = useTranslation();
  const board = useDougCouncil(enabled);
  const start = useStartDougCouncil();
  const [saved, save] = useState(blankCouncil);
  const [search, setSearch] = useState("");
  const { names, candidates, reports, active } = useMemo(
    () => councilView(board.data, workspaces),
    [board.data, workspaces],
  );
  const draft = board.data ? currentDraft(saved, candidates) : saved;
  useEffect(() => {
    if (draft !== saved) save(draft);
  }, [draft, saved]);

  // Keep the result where the person was watching it when a poll turns a run into a report.
  const [watching, setWatching] = useState<string | null>(null);
  useEffect(() => {
    if (active) setWatching(active.id);
  }, [active]);
  useEffect(() => {
    if (enabled && watching) onStarted();
  }, [enabled, watching, onStarted]);
  const memberSet = useMemo(() => new Set(draft.members), [draft.members]);
  if (!enabled) return null;
  if (board.isPending) return <SkeletonList rows={4} />;
  const retry = board.isError ? <RetryLine onRetry={() => void board.refetch()} /> : null;
  if (!board.data) return retry;

  const current = reports.find((c) => c.id === (active?.id ?? watching));
  const history = reports.filter((c) => c !== current);
  const { members, question, shareOpinions } = draft;
  const full = members.length === MAX_MEMBERS;
  const searchable = !full && candidates.length > MEMBER_BATCH;
  const options = full ? [] : councilOptions(candidates, members, names, searchable ? search : "");
  const input = councilInput(draft, !!active || board.isError || saved !== draft);
  const change = (next: typeof draft) => {
    if (start.isPending) return;
    if (start.isError) start.reset();
    save(next);
  };
  const submit = () => {
    if (!input || start.isPending) return;
    Keyboard.dismiss();
    start.mutate(input, {
      onSuccess: (report) => {
        save(blankCouncil);
        setSearch("");
        setWatching(report.id);
      },
    });
  };
  const sideBySide = layout.hero === "split" && history.length > 0;
  return (
    <View style={styles.stack}>
      {retry}
      <View style={[styles.groups, sideBySide && styles.columns]}>
        <View style={[styles.groups, sideBySide && styles.column]}>
          {current ? <Report key={current.id} report={current} names={names} initialOpen /> : null}
          {active ? null : candidates.length < 2 ? (
            <Notice icon="info" text={t("centralTools.insufficient")} />
          ) : (
            <View style={styles.stack}>
              <View style={styles.field}>
                <Text variant="title" accessibilityRole="header">
                  {t("centralTools.question")}
                </Text>
                <TextArea
                  accessibilityLabel={t("centralTools.question")}
                  placeholder={t("centralTools.placeholder")}
                  value={question}
                  limit={{ max: QUESTION_LIMIT }}
                  editable={!start.isPending}
                  onChangeText={(text) => change(editQuestion(draft, text))}
                />
              </View>
              <View style={styles.group}>
                <Text variant="subhead" tone="ink2">
                  {t("centralTools.select")}
                </Text>
                {searchable ? (
                  <SearchField
                    placeholder={t("aiCockpit.assignment.searchAgents")}
                    accessibilityLabel={t("aiCockpit.assignment.searchAgents")}
                    value={search}
                    onChangeText={setSearch}
                    editable={!start.isPending}
                  />
                ) : null}
                <ToolList key={search} rows={[...members, ...options]} rowKey={seatKey} batch={MEMBER_BATCH}>
                  {(member) => (
                    <CheckRow
                      checked={memberSet.has(member)}
                      disabled={start.isPending}
                      onPress={() => {
                        change(toggleMember(draft, member));
                        setSearch("");
                      }}
                    >
                      <Member member={member} workspace={names.get(member.orgId)} lead={member === members[0]} />
                    </CheckRow>
                  )}
                </ToolList>
                {searchable && search && !options.length ? (
                  <Notice icon="search" text={t("aiCockpit.assignment.noMatches")} />
                ) : null}
              </View>
              <Notice icon="lock" text={t("centralTools.privacy")} />
              {crossesWorkspaces(members) ? (
                <CheckRow
                  checked={shareOpinions}
                  disabled={start.isPending}
                  onPress={() => change({ ...draft, shareOpinions: !shareOpinions })}
                >
                  <Text variant="subhead">{t("centralTools.share")}</Text>
                </CheckRow>
              ) : null}
              {start.isError ? <Notice icon="info" tone="danger" text={t("centralTools.submitFailed")} /> : null}
              <Button
                wide
                variant="primary"
                label={t("centralTools.start")}
                onPress={submit}
                disabled={!input}
                loading={start.isPending}
              />
            </View>
          )}
        </View>
        {history.length ? (
          <View style={[styles.group, sideBySide && styles.column]}>
            <Text variant="title" accessibilityRole="header">
              {t("centralTools.history")}
            </Text>
            {history.map((report, index) => (
              <Report key={report.id} report={report} names={names} initialOpen={!current && index === 0} />
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const CheckRow = memo(function CheckRow({
  checked,
  disabled,
  onPress,
  children,
}: {
  checked: boolean;
  disabled: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <PressScale
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={onPress}
      contentStyle={styles.check}
    >
      <Icon name={checked ? "checkc" : "circle"} size={24} color={checked ? colors.greenText : colors.muted} />
      <View style={styles.column}>{children}</View>
    </PressScale>
  );
});

const Member = memo(function Member({
  member,
  workspace,
  lead,
}: {
  member: CouncilMember;
  workspace?: string;
  lead: boolean;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.field}>
      <Text variant="callout" style={styles.strong}>
        {shownName(member.name)}
        {lead ? (
          <Text variant="footnote" tone="ok">
            {" "}
            · {t("centralTools.lead")}
          </Text>
        ) : null}
      </Text>
      <Text variant="footnote">
        {[member.model === "auto" ? t("brain.auto.label") : member.model, workspace].filter(Boolean).join(" · ")}
      </Text>
    </View>
  );
});

function StopCouncil({ id }: { id: string }) {
  const { t } = useTranslation();
  const cancel = useCancelDougCouncil();
  return (
    <>
      <Button
        variant="secondary"
        wide
        label={t("centralTools.cancel")}
        loading={cancel.isPending}
        onPress={() => cancel.mutate(id)}
      />
      {cancel.isError ? <Notice icon="info" tone="danger" text={t("centralTools.cancelFailed")} /> : null}
    </>
  );
}

/** All returned text stays inert, including model answers, revisions and the moderator's summary. */
const Report = memo(function Report({
  report,
  names,
  initialOpen,
}: {
  report: CentralCouncil;
  names: Map<string, string>;
  initialOpen: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const motion = useOpenMotion();
  const [expanded, setExpanded] = useState(initialOpen);
  const [opinions, setOpinions] = useState(false);
  const active = activeCouncil(report);
  const answered = useMemo(() => report.members.filter((m) => m.answer).length, [report.members]);
  const status = t(`centralTools.status.${report.status}`);
  const date = useMemo(() => formatFullDate(i18n.language, report.createdAt), [i18n.language, report.createdAt]);
  return (
    <GlassCard style={styles.report}>
      <PressScale
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        contentStyle={styles.disclosure}
      >
        <View style={styles.column}>
          {!expanded ? (
            <Text variant="callout" style={styles.strong} numberOfLines={2}>
              {report.question}
            </Text>
          ) : null}
          <Text variant="footnote">{date}</Text>
          <Text variant="subhead" tone="ink2" accessibilityLiveRegion="polite">
            {status} · {answered}/{report.members.length}
          </Text>
        </View>
        <Icon name={expanded ? "chev" : "right"} size={18} color={colors.muted} />
      </PressScale>
      {active ? <StopCouncil id={report.id} /> : null}
      {expanded ? (
        <Animated.View entering={motion.in} exiting={motion.out} layout={motion.slide} style={styles.stack}>
          <Text variant="callout" style={styles.strong} selectable>
            {report.question}
          </Text>
          {(["conclusion", "agreement", "disagreement"] as const).map((field) =>
            report[field] ? (
              <View key={field} style={styles.field}>
                <Text variant="subhead" style={styles.strong} accessibilityRole="header">
                  {t(`centralTools.${field}`)}
                </Text>
                <Text variant="body" selectable>
                  {report[field]}
                </Text>
              </View>
            ) : null,
          )}
          <PressScale
            accessibilityRole="button"
            accessibilityState={{ expanded: opinions }}
            onPress={() => setOpinions(!opinions)}
            contentStyle={styles.disclosure}
          >
            <Text variant="subhead" style={[styles.strong, styles.column]}>
              {t("centralTools.opinions")}
            </Text>
            <Icon name={opinions ? "chev" : "right"} size={18} color={colors.muted} />
          </PressScale>
          {opinions ? (
            <Animated.View entering={motion.in} exiting={motion.out} layout={motion.slide} style={styles.stack}>
              {report.members.map((member, index) => (
                <View key={seatKey(member)} style={styles.group}>
                  <Member member={member} workspace={names.get(member.orgId)} lead={index === 0} />
                  {member.answer ? (
                    <Text selectable>{member.answer}</Text>
                  ) : (
                    <Text variant="footnote">{active ? t("centralTools.pending") : t("centralTools.missing")}</Text>
                  )}
                  {member.revision ? (
                    <>
                      <Text variant="subhead" style={styles.strong}>
                        {t("centralTools.revision")}
                      </Text>
                      <Text selectable>{member.revision}</Text>
                    </>
                  ) : null}
                </View>
              ))}
            </Animated.View>
          ) : null}
        </Animated.View>
      ) : null}
    </GlassCard>
  );
});

const styles = StyleSheet.create({
  stack: { gap: 16 },
  groups: { gap: 24 },
  group: { gap: 8 },
  field: { gap: 4 },
  columns: { flexDirection: "row", alignItems: "flex-start" },
  column: { flex: 1, minWidth: 0 },
  strong: { fontWeight: "600" },
  report: { gap: 12, padding: CARD_PAD },
  check: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: TOUCH, paddingVertical: 12 },
  disclosure: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: TOUCH },
});
