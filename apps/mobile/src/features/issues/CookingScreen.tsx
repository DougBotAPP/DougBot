import {
  type CookingCrewSetting,
  type Mission,
  type MissionEligibleAgent,
  useApi,
  useCookingChange,
  useCookingQueue,
  useCreateMission,
  useEligibleAgents,
  useIssue,
  useIssueProjects,
  useMission,
  useMissionList,
  useStartCooking,
} from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { router, useLocalSearchParams } from "expo-router";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TextInputInstance } from "react-native";
import { Pressable, RefreshControl, StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, Icon, Text, useTheme } from "@/ui";
import { useChatLive } from "../chat/live";
import { chatHref } from "../links/logic";
import { useMeId, useOrgId, usePullRefresh } from "../shared/hooks";
import { PushedLargeTitle } from "../shared/PushedLargeTitle";
import { SheetHostProvider, useSheet } from "../shared/SheetHost";
import { TextArea } from "../shared/TextArea";
import { TabScreen } from "../shell/TabScreen";
import { Board } from "./CookingBoard";
import { Choice } from "./CookingChoice";
import { Controls } from "./CookingControls";
import { CrewChooser, CrewSummary } from "./CookingCrew";
import { CookingGlyph } from "./CookingGlyph";
import { LiveMission } from "./CookingLive";
import {
  blockedReason,
  boundFolder,
  type CrewSelection,
  crewPayload,
  projectAgents,
  reviewedPlan,
  showEditor,
} from "./cooking";

export function CookingScreen({ tabRoot = false }: { tabRoot?: boolean } = {}) {
  const org = useOrgId(),
    me = useMeId();
  return (
    <SheetHostProvider key={`${org}:${me}`}>
      <Workspace org={org} tabRoot={tabRoot} />
    </SheetHostProvider>
  );
}

function Workspace({ org, tabRoot }: { org: string; tabRoot: boolean }) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const input = useRef<TextInputInstance | null>(null);
  const sheet = useSheet();
  const params = useLocalSearchParams<{ project?: string; issue?: string }>();
  const issueNumber = Number(params.issue) || 0;
  const [tab, switchTab] = useState<"missions" | "board" | "notes">("missions");
  const mayCreate = can(useOrg().org, "post");
  const issue = useIssue(org, issueNumber, Number.isSafeInteger(issueNumber) && issueNumber > 0);
  const projects = useIssueProjects(org);
  const eligible = useEligibleAgents(org);
  const queue = useCookingQueue(org);
  const list = useMissionList(org, { status: "open" });
  const api = useApi();
  const create = useCreateMission(org);
  const add = useCookingChange(org);
  const start = useStartCooking(org);
  const remove = useCookingChange(org);
  const [confirm, setConfirm] = useState("");

  const [picked, setPicked] = useState(params.project);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [settings, setSettings] = useState<Record<string, CookingCrewSetting[]>>({});
  const [crews, setCrews] = useState<Record<string, CrewSelection>>({});
  const [review, setReview] = useState("");
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const locked = start.isPending || remove.isPending || busy || add.isPending;
  const lock = useRef(false);
  const available = (projects.data?.projects ?? []).filter((p) => !p.archived);
  const project = available.find((p) => p.id === picked) ?? (!picked ? available[0] : undefined);
  const id = project?.id ?? "";
  const folder = boundFolder(project, queue.data?.bindings);
  const folderLabel = queue.data?.folders?.find((f) => f.id === folder)?.name ?? project?.name ?? "";
  const developers = (eligible.data ?? []).filter(
    (a) => a.eligible && a.machine && a.executors.includes("agent") && a.projectFolders !== undefined,
  );
  const source = issue.data?.project?.id === id && !issue.isError ? issue.data : undefined;
  const roster = projectAgents(eligible.data ?? [], folder);
  const policy = queue.data?.policies?.find((p) => p.projectId === id);
  const agents = roster.filter((a) => !policy || policy.memberIds.includes(a.agentId));
  const agent =
    agents.find((a) => a.agentId === choices[id]) ??
    agents.find((a) => source?.assignees.some((w) => w.id === a.agentId)) ??
    agents[0];
  const draft = drafts[id] ?? "";
  const crew = crews[id] ?? [];
  const openCrew = queue.data?.crewEnabled
    ? () =>
        sheet.open(
          <CrewChooser
            initial={crew}
            models={queue.data?.crewModels}
            jev={queue.data?.crewJev}
            project={project?.name}
            leader={agent?.name}
            settings={settings[id] ?? []}
            apply={(next, options) => {
              setCrews((prev) => ({ ...prev, [id]: next }));
              setSettings((prev) => ({ ...prev, [id]: options }));
            }}
          />,
        )
    : undefined;
  const [writing, setWriting] = useState("");
  const write = () => {
    setWriting(id);
    switchTab("missions");
    requestAnimationFrame(() => input.current?.focus());
  };

  const edit = (text: string) => setDrafts((prev) => ({ ...prev, [id]: text }));
  const fromCard = (value: string) => {
    const apply = (text: string) => {
      edit(text);
      switchTab("missions");
      setReview("");
    };
    if (!draft.trim()) {
      apply(value);
      return;
    }
    sheet.open(
      <>
        <Text variant="title">{t("mobile.cook.draft")}</Text>
        <Button
          variant="primary"
          label={t("mobile.cook.append")}
          onPress={() => sheet.close(() => apply(`${draft}\n\n${value}`))}
        />
        <Button variant="secondary" label={t("mobile.cook.replace")} onPress={() => sheet.close(() => apply(value))} />
        <Button variant="ghost" label={t("common.cancel")} onPress={() => sheet.close()} />
      </>,
    );
  };
  const refresh = () => Promise.all([projects.refetch(), eligible.refetch(), queue.refetch(), list.refetch()]);
  const pull = usePullRefresh(refresh);
  const error = projects.isError || (tab === "missions" && (eligible.isError || queue.isError));
  const loading = projects.isPending || (tab === "missions" && (eligible.isPending || queue.isPending));
  const items = queue.data?.items.filter((i) => i.projectId === id) ?? [];
  useEffect(() => {
    if (confirm && !queue.data?.items.some((m) => m.missionId === confirm && m.projectId === id)) setConfirm("");
  }, [id, confirm, queue.data]);
  const live = queue.data?.executions.filter((i) => i.projectId === id) ?? [];
  const orphans = (list.data?.missions ?? []).filter(
    (m) => m.repoDir === folder && m.role === "owner" && queue.data?.candidates.some((x) => x.missionId === m.id),
  );
  const [unlinked, setUnlinked] = useState<Record<string, Mission>>({});
  useEffect(() => {
    if (!queue.data) return;
    const linked = new Set([...queue.data.items, ...queue.data.executions].map((row) => row.missionId));
    setUnlinked((prev) => {
      const remaining = Object.entries(prev).filter(([, m]) => !linked.has(m.id));
      return remaining.length === Object.keys(prev).length ? prev : Object.fromEntries(remaining);
    });
  }, [queue.data]);
  const pending = [...items, ...live].some((x) => x.missionId === unlinked[id]?.id) ? undefined : unlinked[id];
  if (pending && !orphans.some((m) => m.id === pending.id) && !items.some((x) => x.missionId === pending.id))
    orphans.unshift(pending);
  const missingJev = !queue.data?.crewJev && settings[id]?.some((s) => s.jev);
  const submit = async (existing?: Mission) => {
    if (!id || lock.current || error || loading) return;
    if (!existing && (missingJev || !agent?.ready || !draft.trim() || draft.trim().length > 2000 || pending)) return;
    lock.current = true;
    setBusy(true);
    setFailed(false);
    try {
      const m =
        existing ??
        (await create.mutateAsync({
          agentId: agent.agentId,
          channelId: (await api.dms.open(org, { agentId: agent.agentId })).channelId,
          goal: draft.trim(),
          folder,
          executor: "agent",
          commandApproval: "always",
        }));
      if (!existing) {
        edit("");
        setUnlinked((prev) => ({ ...prev, [id]: m }));
      }
      await add.mutateAsync({
        action: "add",
        projectId: id,
        missionId: m.id,
        // An explicit empty list opts into v6 automatic routing even without overrides.
        ...(!existing && queue.data?.crewEnabled && queue.data.crewModels && crew.length ? { crewSettings: [] } : {}),
        ...crewPayload(queue.data?.crewEnabled, crew, !!existing, queue.data?.crewModels ? settings[id] : []),
      });
      setUnlinked((prev) => {
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      if (!existing) {
        setWriting("");
        setCrews((prev) => ({ ...prev, [id]: [] }));
        setSettings((prev) => ({ ...prev, [id]: [] }));
      }
      router.push(chatHref(m.channelId, m.threadId));
    } catch {
      setFailed(true);
      void refresh();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const editor =
    project && tab === "missions" && !error && !loading ? (
      <View style={{ gap: 8 }}>
        <View style={[styles.wrap, { alignItems: "center" }]}>
          <Text variant="footnote" style={{ fontWeight: "600" }}>
            {t("mobile.cook.leader")}
          </Text>
          {agents.map((a) => (
            <Choice
              key={a.agentId}
              label={a.name}
              active={agent?.agentId === a.agentId}
              choose={() => setChoices((prev) => ({ ...prev, [id]: a.agentId }))}
              disabled={busy}
            />
          ))}
        </View>
        {!agent?.ready && (
          <Text tone="muted" variant="footnote">
            {!agent ? t("mobile.cook.noAccess") : t("mobile.cook.offline")}
          </Text>
        )}
        {source && !draft && (
          <Button
            variant="text"
            label={t("mobile.cook.fromTask", { number: issueNumber })}
            disabled={busy}
            onPress={() => edit(source.description.trim() || source.title)}
          />
        )}
        <TextArea
          ref={input}
          editable={!busy}
          value={draft}
          onChangeText={edit}
          minHeight={88}
          maxHeight={112}
          limit={{ max: 2000 }}
          accessibilityLabel={t("mobile.cook.goal", { name: project.name })}
          placeholder={t("mobile.cook.goal", { name: project.name })}
        />
        {missingJev && <Text>{t("mobile.cook.jevReview")}</Text>}
        {openCrew && (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={openCrew}
            style={{ flexDirection: "row", minHeight: 44, alignItems: "center", gap: 8 }}
          >
            <Icon name="members" color={c.greenText} size={18} />
            <Text style={{ flex: 1, fontWeight: "600" }} variant="footnote">
              {t("mobile.cook.temporary")}
            </Text>
            <Text tone="muted" style={{ flexShrink: 1 }} variant="footnote">
              {crew === "auto"
                ? t("mobile.cook.autoCrew")
                : crew.length === 0
                  ? t("mobile.cook.solo")
                  : crew.length === 1
                    ? t("mobile.cook.oneSpecialist")
                    : t("mobile.cook.specialists", { total: crew.length })}
            </Text>
            <Icon name="right" color={c.ink2} size={16} />
          </Pressable>
        )}
        <Button
          wide
          variant="primary"
          label={t("mobile.cook.ask")}
          loading={busy}
          disabled={missingJev || !agent?.ready || !draft.trim() || draft.trim().length > 2000 || !!pending}
          onPress={() => void submit()}
        />
      </View>
    ) : undefined;
  return (
    <CookingFrame
      tabRoot={tabRoot}
      title={t("missions.cooking.title")}
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
    >
      <View style={styles.body}>
        {loading ? (
          <Text>{t("mobile.cook.loading")}</Text>
        ) : error ? (
          <>
            <Text>{t("mobile.cook.fallback")}</Text>
            <Button variant="secondary" label={t("mobile.cook.retry")} onPress={() => void refresh()} />
          </>
        ) : (
          <>
            <Controls
              missions={list.data?.missions ?? []}
              leaders={eligible.data ?? []}
              write={write}
              crew={openCrew}
              project={project}
              projects={available}
              developers={developers}
              queue={queue.data}
              busy={busy}
              mayCreate={mayCreate}
              select={(next, isNew) => {
                setPicked(next);
                setWriting("");
                setReview("");
                setFailed(false);
                if (isNew) {
                  switchTab("board");
                  void projects.refetch();
                }
              }}
            />
            {project && queue.data?.policies && (
              <View style={styles.wrap}>
                {(["missions", "board", "notes"] as const).map((k) => (
                  <Choice
                    key={k}
                    active={tab === k}
                    label={t(`mobile.cook.${k}`)}
                    disabled={busy}
                    choose={() => {
                      switchTab(k);
                      setReview("");
                    }}
                  />
                ))}
              </View>
            )}
            {project && tab !== "missions" ? (
              <Board key={id} projectId={id} notes={tab === "notes"} draft={fromCard} />
            ) : (
              <>
                {showEditor(writing === id, draft, !!source, live.length + items.length + orphans.length)
                  ? editor
                  : project && (
                      <Button
                        variant="secondary"
                        icon="plus"
                        label={t("mobile.cook.newRequest")}
                        onPress={write}
                        disabled={locked}
                      />
                    )}
                {project && !roster.length && <Text>{t("mobile.cook.newHint")}</Text>}
                {failed && <Text accessibilityLiveRegion="polite">{t("mobile.cook.error")}</Text>}
                {!project ? (
                  <Text>{available.length ? t("missions.cooking.chooseProject") : t("mobile.cook.noProjects")}</Text>
                ) : (
                  <>
                    {live.length + items.length + orphans.length > 0 && (
                      <Text style={{ fontWeight: "700" }}>{t("mobile.cook.activity")}</Text>
                    )}
                    {live.length + items.length + orphans.length === 0 && (
                      <Text tone="muted">{t("mobile.cook.empty")}</Text>
                    )}
                    {live.map((m) => (
                      <LiveMission
                        key={m.missionId}
                        row={m}
                        name={
                          roster.find(
                            (a) => a.agentId === list.data?.missions.find((item) => item.id === m.missionId)?.agentId,
                          )?.name
                        }
                        canAsk={!!queue.data?.policies}
                      />
                    ))}
                    {items.map((m, index) => {
                      const reason = blockedReason(
                        !!queue.data?.agentLimits,
                        m.blockedBy,
                        index,
                        live.length,
                        policy?.concurrency,
                      );
                      return (
                        <View key={m.missionId}>
                          <Thread {...m} status={`${t("missions.cooking.queue")} · ${index + 1}`} />
                          {policy?.order === "manual" && items.length > 1 && (
                            <View style={styles.wrap}>
                              {(["up", "down"] as const).map((direction) => (
                                <Button
                                  key={direction}
                                  variant="ghost"
                                  label={t(`mobile.cook.${direction}`)}
                                  disabled={locked || (direction === "up" ? index === 0 : index === items.length - 1)}
                                  onPress={() =>
                                    add.mutate(
                                      { action: "move", missionId: m.missionId, projectId: id, direction },
                                      { onError: () => setFailed(true) },
                                    )
                                  }
                                />
                              ))}
                            </View>
                          )}
                          {reason && (
                            <Text variant="footnote" tone="muted">
                              {t(
                                reason === "order"
                                  ? "mobile.cook.behind"
                                  : reason === "team"
                                    ? "mobile.cook.teamBlock"
                                    : reason === "agent"
                                      ? "mobile.cook.agentBlock"
                                      : "mobile.cook.full",
                              )}
                            </Text>
                          )}
                          <CrewSummary
                            settings={m.crewSettings}
                            autoCrew={m.autoCrew}
                            crew={m.crew}
                            consulted={m.consulted}
                          />
                          {review === m.missionId ? (
                            <Review
                              start={start}
                              blocked={!!reason || locked || confirm === m.missionId}
                              id={m.missionId}
                              projectId={id}
                              folder={folder}
                              folderLabel={folderLabel}
                              agents={agents}
                              close={() => setReview("")}
                            />
                          ) : (
                            <Button
                              variant="secondary"
                              label={t("mobile.cook.plan")}
                              disabled={locked}
                              onPress={() => setReview(m.missionId)}
                            />
                          )}
                          {confirm === m.missionId ? (
                            <View style={{ gap: 8 }}>
                              <Text accessibilityLiveRegion="polite">
                                {t(remove.isError ? "mobile.cook.unqueueError" : "mobile.cook.confirmUnqueue")}
                              </Text>
                              <View style={styles.wrap}>
                                <Button
                                  variant="secondary"
                                  label={t("common.cancel")}
                                  disabled={locked}
                                  onPress={() => setConfirm("")}
                                />
                                <Button
                                  variant="primary"
                                  label={t("mobile.cook.withdraw")}
                                  disabled={locked}
                                  loading={remove.isPending}
                                  onPress={() =>
                                    remove.mutate(
                                      { action: "remove", missionId: m.missionId },
                                      {
                                        onSuccess: () => {
                                          setConfirm("");
                                          setReview((current) => (current === m.missionId ? "" : current));
                                        },
                                      },
                                    )
                                  }
                                />
                              </View>
                            </View>
                          ) : (
                            <Button
                              variant="text"
                              size="md"
                              disabled={locked}
                              label={t("mobile.cook.unqueue")}
                              onPress={() => {
                                remove.reset();
                                setConfirm(m.missionId);
                              }}
                            />
                          )}
                        </View>
                      );
                    })}
                    {orphans.map((m) => (
                      <View key={m.id}>
                        <Thread {...m} status={t("mobile.cook.created")} />
                        {queue.data?.crewEnabled && (
                          <Text tone="muted" variant="footnote">
                            {t("mobile.cook.relinkSolo")}
                          </Text>
                        )}
                        <Button
                          variant="secondary"
                          label={t("mobile.cook.relink")}
                          disabled={busy}
                          onPress={() => void submit(m)}
                        />
                      </View>
                    ))}
                  </>
                )}
              </>
            )}
          </>
        )}
      </View>
    </CookingFrame>
  );
}

function CookingFrame({
  tabRoot,
  title,
  refreshControl,
  children,
}: Pick<ComponentProps<typeof PushedLargeTitle>, "title" | "refreshControl" | "children"> & { tabRoot: boolean }) {
  return tabRoot ? (
    <TabScreen keyboard title={title} noSearch refreshControl={refreshControl}>
      {children}
    </TabScreen>
  ) : (
    <PushedLargeTitle keyboard title={title} aside={<CookingGlyph />} refreshControl={refreshControl}>
      {children}
    </PushedLargeTitle>
  );
}

function Thread({
  title,
  channelId,
  threadId,
  status,
}: {
  title: string;
  channelId: string;
  threadId: string;
  status: string;
}) {
  const { colors: c } = useTheme();
  return (
    <Pressable accessibilityRole="button" onPress={() => router.push(chatHref(channelId, threadId))} style={styles.row}>
      <Icon name="chat" color={c.muted} size={18} />
      <View style={{ flex: 1 }}>
        <Text style={{ fontWeight: "600" }}>{title}</Text>
        <Text variant="footnote" tone="muted">
          {status}
        </Text>
      </View>
      <Icon name="right" size={16} color={c.faint} />
    </Pressable>
  );
}

function Review({
  start,
  blocked,
  id,
  projectId,
  folder,
  folderLabel,
  agents,
  close,
}: {
  start: ReturnType<typeof useStartCooking>;
  blocked: boolean;
  id: string;
  projectId: string;
  folder: string;
  folderLabel: string;
  agents: MissionEligibleAgent[];
  close: () => void;
}) {
  const { t } = useTranslation();
  const org = useOrgId();
  const current = useMission(org, id);
  const m = current.data;

  const live = useChatLive(org, m?.channelId ?? "", !!m);
  const working = live.runs.some(
    (r) => r.threadId === m?.threadId && r.agentId === m?.agentId && r.status !== "failed",
  );
  const agent = agents.find((a) => a.agentId === m?.agentId);
  const allowed =
    !blocked && m && reviewedPlan(m, folder, agent) && !current.isFetching && !current.isError && !working;
  const approve = () => {
    if (!allowed || !m?.machine || start.isPending) return;
    void start
      .mutateAsync({
        missionId: id,
        review: {
          projectId,
          expectedRepoDir: m.repoDir,
          agentId: m.agentId,
          machineId: m.machine.id,
          executor: m.executor,
          commandApproval: m.commandApproval,
          title: m.title,
          planVersion: m.plan.version,
        },
      })
      .then(() => {
        close();
        router.push(chatHref(m.channelId, m.threadId));
      })
      .catch(() => {
        /* Mutation error is rendered below. */
      });
  };
  return (
    <View style={{ gap: 10 }}>
      {m && !current.isError && (
        <>
          <Text>
            {[
              agent?.name,
              m.machine?.name,
              m.repoDir === folder ? folderLabel : t("mobile.cook.folderChanged"),
              `v${m.plan.version}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
          <Text>{m.goal}</Text>
          {m.plan.items
            .filter((i) => i.status !== "dropped")
            .map((i, n) => (
              <Text key={i.id}>
                {n + 1}. {i.title}
              </Text>
            ))}
          <Text variant="footnote" tone="muted">
            {t(!m.plan.total ? "mobile.cook.pending" : "missions.cooking.effect")}
          </Text>
          <Text variant="footnote">{t("mobile.cook.approval")}</Text>
          <Button
            variant="primary"
            label={t("missions.cooking.start")}
            disabled={!allowed}
            loading={start.isPending}
            onPress={approve}
          />
          <Button
            variant="secondary"
            label={t("mobile.cook.changes")}
            onPress={() => router.push(chatHref(m.channelId, m.threadId))}
          />
        </>
      )}
      {start.isError && start.variables?.missionId === id && <Text>{t("mobile.cook.error")}</Text>}
      {(!allowed || (start.isError && start.variables?.missionId === id)) && (
        <Button variant="secondary" label={t("mobile.cook.retry")} onPress={() => void current.refetch()} />
      )}
      <Button variant="ghost" label={t("common.close")} onPress={close} />
    </View>
  );
}
const styles = StyleSheet.create({
  body: { paddingHorizontal: 16, gap: 12 },

  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  row: { flexDirection: "row", gap: 10, paddingVertical: 14, alignItems: "center" },
});
