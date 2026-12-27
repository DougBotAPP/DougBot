import {
  type DevBridge,
  type DevBridgeOrcaAgent,
  type DevBridgeSendMode,
  type DevBridgeSession,
  type DevBridgeToolStatus,
  type Mission,
  newClientId,
  useDevBridgeActions,
  useDevBridgeRead,
} from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import {
  Alert,
  Button,
  Chip,
  CountChip,
  EmptyState,
  FoldRow,
  GroupHeading,
  Icon,
  Select,
  Skeleton,
  Spinner,
} from "@dougbot/ui";
import { type KeyboardEvent, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import "./dev-bridge.css";

export type BridgeLauncher = "t3" | "orca" | null;
export type BridgeSessionKey = `${"t3" | "orca"}:${string}`;

export interface DevBridgeUiState {
  launcher: BridgeLauncher;
  launcherTouched: boolean;
  expandedSession: BridgeSessionKey | null;
  sessionTouched: boolean;
  reading: BridgeSessionKey | null;
  steering: BridgeSessionKey | null;
  steerDrafts: Partial<Record<BridgeSessionKey, string>>;
  sendModes: Partial<Record<BridgeSessionKey, DevBridgeSendMode>>;
  answerDrafts: Partial<Record<BridgeSessionKey, string>>;
  t3Prompt: string;
  orcaPrompt: string;
  orcaAgent: DevBridgeOrcaAgent;
  handoff: { id: string; title: string } | null;
}

export function initialDevBridgeUiState(): DevBridgeUiState {
  return {
    launcher: null,
    launcherTouched: false,
    expandedSession: null,
    sessionTouched: false,
    reading: null,
    steering: null,
    steerDrafts: {},
    sendModes: {},
    answerDrafts: {},
    t3Prompt: "",
    orcaPrompt: "",
    orcaAgent: "claude",
    handoff: null,
  };
}

const sessionKeyOf = (tool: "t3" | "orca", id: string): BridgeSessionKey => `${tool}:${id}`;

const parseSessionKey = (key: BridgeSessionKey | null): { tool: "t3" | "orca"; id: string } | null => {
  if (!key) return null;
  const idx = key.indexOf(":");
  if (idx < 0) return null;
  const tool = key.slice(0, idx);
  if (tool !== "t3" && tool !== "orca") return null;
  return { tool, id: key.slice(idx + 1) };
};

const STATE_TONE: Record<DevBridgeSession["state"], "done" | "waiting" | "error" | "neutral"> = {
  working: "waiting",
  waiting: "waiting",
  idle: "neutral",
  done: "done",
  failed: "error",
  unknown: "neutral",
};

function toolChipTone(status: DevBridgeToolStatus): "done" | "waiting" | "error" | "neutral" {
  if (status.state === "ready") return status.running ? "done" : "neutral";
  if (status.state === "not_running" || status.state === "not_installed") return "waiting";
  if (status.state === "error") return "error";
  return "neutral";
}

type ToolStateKey =
  | "running"
  | "standby"
  | "not_installed"
  | "not_running"
  | "unreachable_boxed"
  | "system_mode"
  | "error";

function toolStateKey(status: DevBridgeToolStatus): ToolStateKey {
  if (status.state === "ready") return status.running ? "running" : "standby";
  return status.state;
}

const isMac = () =>
  typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);

/**
 * The DEV "Orca & T3" tab (docs/adr/doug-0218-orca-t3-dev-bridge.md):
 * retractable T3 Code (MCP) and Orca launchers, collapsible session rows with inline transcripts and steering,
 * actionable neutral busy bar, and focused Orca -> T3 handoff.
 */
export function DevBridgePanel({
  mission,
  bridge,
  pending,
  error,
  hasFailedCheck = false,
  ui,
  onUiChange,
  onRetry,
}: {
  mission: Mission;
  bridge: DevBridge | undefined;
  pending: boolean;
  error: unknown;
  hasFailedCheck?: boolean;
  ui: DevBridgeUiState;
  onUiChange: (updater: (prev: DevBridgeUiState) => DevBridgeUiState) => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const actions = useDevBridgeActions(org.id, mission.id);

  const t3RowRef = useRef<HTMLDivElement>(null);
  const t3InputRef = useRef<HTMLTextAreaElement>(null);
  const orcaInputRef = useRef<HTMLTextAreaElement>(null);
  const sessionRowRefs = useRef(new Map<BridgeSessionKey, HTMLDivElement | null>());

  const readingTarget = parseSessionKey(ui.reading);
  const transcript = useDevBridgeRead(org.id, mission.id, readingTarget);

  if (pending && !bridge) {
    return (
      <div className="dev-bridge" aria-hidden="true">
        <Skeleton width="45%" height={18} />
        <Skeleton width="100%" height={48} />
        <Skeleton width="100%" height={48} />
      </div>
    );
  }

  if (!bridge && error) {
    return (
      <div className="dev-bridge">
        <EmptyState
          size="panel"
          icon="alert"
          title={errorText(t, error)}
          actions={<Button onClick={onRetry}>{t("devArea.retry")}</Button>}
        />
      </div>
    );
  }

  if (bridge?.state !== "ready") {
    const state = bridge?.state ?? "unreadable";
    return (
      <div className="dev-bridge">
        <EmptyState
          size="panel"
          icon="code"
          title={t(`devArea.folder.${state}`, { computer: mission.machine?.name ?? "" })}
          actions={<Button onClick={onRetry}>{t("devArea.retry")}</Button>}
        >
          {bridge?.why ?? undefined}
        </EmptyState>
      </div>
    );
  }

  const orcaAgents = bridge.orcaAgents.length > 0 ? bridge.orcaAgents : (["claude", "codex", "opencode"] as const);
  const chosenOrcaAgent = orcaAgents.includes(ui.orcaAgent) ? ui.orcaAgent : orcaAgents[0];
  const activeWriter = bridge.activeWriter;
  const busy = Boolean(activeWriter);
  const activeWriterKey = activeWriter ? sessionKeyOf(activeWriter.tool, activeWriter.id) : null;
  const activeWriterCanStop = Boolean(
    activeWriter?.canStop && (activeWriter.tool === "t3" ? bridge.canAct : bridge.canDriveOrca),
  );

  // Automatic initial disclosure (only before user manually toggles):
  // - Launchers: open T3 when no sessions exist yet; collapse both when sessions exist so active work owns the fold.
  // - Sessions: open pending question > active writer > none; polling never reopens a manually collapsed row.
  const openLauncher: BridgeLauncher = ui.launcherTouched
    ? ui.launcher
    : bridge.sessions.length === 0 && bridge.canAct
      ? "t3"
      : null;

  const autoSessionKey: BridgeSessionKey | null = (() => {
    const waiting = bridge.sessions.find((s) => Boolean(s.pendingQuestion) || s.state === "waiting");
    if (waiting) return sessionKeyOf(waiting.tool, waiting.id);
    if (activeWriter) return sessionKeyOf(activeWriter.tool, activeWriter.id);
    return null;
  })();

  const expandedSessionKey: BridgeSessionKey | null = ui.sessionTouched ? ui.expandedSession : autoSessionKey;

  const toggleLauncher = (which: "t3" | "orca", nextOpen: boolean) => {
    onUiChange((prev) => ({
      ...prev,
      launcherTouched: true,
      launcher: nextOpen ? which : prev.launcher === which ? null : prev.launcher,
    }));
  };

  const toggleSession = (key: BridgeSessionKey, nextOpen: boolean) => {
    onUiChange((prev) => ({
      ...prev,
      sessionTouched: true,
      expandedSession: nextOpen ? key : null,
      reading: nextOpen ? prev.reading : prev.reading === key ? null : prev.reading,
      steering: nextOpen ? prev.steering : prev.steering === key ? null : prev.steering,
    }));
  };

  const focusSession = (key: BridgeSessionKey) => {
    onUiChange((prev) => ({
      ...prev,
      sessionTouched: true,
      expandedSession: key,
    }));
    queueMicrotask(() => {
      sessionRowRefs.current.get(key)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  };

  const runT3 = async () => {
    const prompt = ui.t3Prompt.trim();
    if (!prompt || busy || actions.startT3.isPending) return;
    try {
      const res = await actions.startT3.mutateAsync({
        prompt,
        ...(ui.handoff ? { fromOrcaSessionId: ui.handoff.id, title: ui.handoff.title } : {}),
        clientRequestId: newClientId(),
      });
      const createdKey = res.session ? sessionKeyOf(res.session.tool, res.session.id) : null;
      onUiChange((prev) => ({
        ...prev,
        t3Prompt: "",
        handoff: null,
        launcherTouched: true,
        launcher: null,
        ...(createdKey ? { sessionTouched: true, expandedSession: createdKey } : {}),
      }));
      toast.show(t("devArea.bridge.t3Started"));
    } catch (e) {
      toast.show(errorText(t, e), "error");
    }
  };

  const runOrca = async () => {
    const prompt = ui.orcaPrompt.trim();
    if (!prompt || busy || actions.startOrca.isPending) return;
    try {
      const res = await actions.startOrca.mutateAsync({ agent: chosenOrcaAgent, prompt });
      const createdKey = res.session ? sessionKeyOf(res.session.tool, res.session.id) : null;
      onUiChange((prev) => ({
        ...prev,
        orcaPrompt: "",
        launcherTouched: true,
        launcher: null,
        ...(createdKey ? { sessionTouched: true, expandedSession: createdKey } : {}),
      }));
      toast.show(t("devArea.bridge.orcaStarted"));
    } catch (e) {
      toast.show(errorText(t, e), "error");
    }
  };

  const sendSteer = async (session: DevBridgeSession) => {
    const key = sessionKeyOf(session.tool, session.id);
    const text = (ui.steerDrafts[key] ?? "").trim();
    if (!text || actions.send.isPending) return;
    const mode = session.tool === "t3" ? (ui.sendModes[key] ?? "auto") : undefined;
    try {
      await actions.send.mutateAsync({
        tool: session.tool,
        sessionId: session.id,
        message: text,
        ...(mode && mode !== "auto" ? { mode } : {}),
        clientRequestId: newClientId(),
      });
      onUiChange((prev) => {
        const nextDrafts = { ...prev.steerDrafts };
        delete nextDrafts[key];
        return { ...prev, steering: null, steerDrafts: nextDrafts };
      });
      toast.show(t("devArea.bridge.sent"));
    } catch (e) {
      toast.show(errorText(t, e), "error");
    }
  };

  const sendAnswer = async (session: DevBridgeSession) => {
    const key = sessionKeyOf(session.tool, session.id);
    const requestId = session.pendingRequestId;
    const answer = (ui.answerDrafts[key] ?? "").trim();
    if (session.tool !== "t3" || !requestId || !answer || actions.answerPending.isPending) return;
    try {
      await actions.answerPending.mutateAsync({
        sessionId: session.id,
        requestId,
        answer,
      });
      onUiChange((prev) => {
        const nextAnswers = { ...prev.answerDrafts };
        delete nextAnswers[key];
        return { ...prev, answerDrafts: nextAnswers };
      });
      toast.show(t("devArea.bridge.answered"));
    } catch (e) {
      toast.show(errorText(t, e), "error");
    }
  };

  const stopOne = async (session: Pick<DevBridgeSession, "tool" | "id">) => {
    if (actions.stop.isPending) return;
    try {
      await actions.stop.mutateAsync({ tool: session.tool, sessionId: session.id });
      toast.show(t("devArea.bridge.stopped"));
    } catch (e) {
      toast.show(errorText(t, e), "error");
    }
  };

  const postToChat = async (session: DevBridgeSession) => {
    try {
      await actions.postSummary.mutateAsync({ tool: session.tool, sessionId: session.id });
      toast.show(t("devArea.bridge.broughtToChat"));
    } catch (e) {
      toast.show(errorText(t, e), "error");
    }
  };

  const startHandoffToT3 = (session: DevBridgeSession) => {
    onUiChange((prev) => ({
      ...prev,
      launcherTouched: true,
      launcher: "t3",
      handoff: { id: session.id, title: session.title },
      t3Prompt: prev.t3Prompt.trim() ? prev.t3Prompt : t("devArea.bridge.handoffDefaultPrompt"),
    }));
    queueMicrotask(() => {
      t3RowRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      t3InputRef.current?.focus();
    });
  };

  const onPromptKeyDown = (
    e: KeyboardEvent<HTMLTextAreaElement>,
    which: "t3" | "orca",
    submit: () => Promise<void>,
  ) => {
    if (e.nativeEvent.isComposing || e.repeat) return;
    if (e.key === "Escape") {
      e.preventDefault();
      toggleLauncher(which, false);
      return;
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submit();
    }
  };

  const presetPrompts = {
    fixCheck: t("devArea.bridge.presets.fixCheckPrompt"),
    reviewDiff: t("devArea.bridge.presets.reviewDiffPrompt"),
    runTests: t("devArea.bridge.presets.runTestsPrompt"),
    reproduceBug: t("devArea.bridge.presets.reproduceBugPrompt"),
  };
  const allPresetTexts = new Set(Object.values(presetPrompts));

  const applyPreset = (which: "t3" | "orca", text: string) => {
    onUiChange((prev) => {
      const current = (which === "t3" ? prev.t3Prompt : prev.orcaPrompt).trim();
      // Never silently overwrite custom user text; replace only when empty or another preset.
      const next = !current || allPresetTexts.has(current) ? text : `${current}\n${text}`;
      return which === "t3" ? { ...prev, t3Prompt: next } : { ...prev, orcaPrompt: next };
    });
    queueMicrotask(() => {
      (which === "t3" ? t3InputRef : orcaInputRef).current?.focus();
    });
  };

  const t3Presets = [
    ...(hasFailedCheck
      ? [{ id: "fixCheck", label: t("devArea.bridge.presets.fixCheck"), text: presetPrompts.fixCheck }]
      : []),
    { id: "reviewDiff", label: t("devArea.bridge.presets.reviewDiff"), text: presetPrompts.reviewDiff },
    { id: "runTests", label: t("devArea.bridge.presets.runTests"), text: presetPrompts.runTests },
  ];

  const orcaPresets = [
    { id: "reproduceBug", label: t("devArea.bridge.presets.reproduceBug"), text: presetPrompts.reproduceBug },
    { id: "runTests", label: t("devArea.bridge.presets.runTests"), text: presetPrompts.runTests },
    { id: "reviewDiff", label: t("devArea.bridge.presets.reviewDiff"), text: presetPrompts.reviewDiff },
  ];

  const modHint = isMac() ? "⌘↵" : "Ctrl↵";

  return (
    <div className="dev-bridge">
      <div className="dev-bridge__bar-head">
        <GroupHeading title={t("devArea.bridge.title")} />
        <Button size="sm" variant="ghost" icon="refresh" onClick={onRetry}>
          {t("devArea.bridge.refresh")}
        </Button>
      </div>

      {/* Actionable neutral busy bar when an external session holds the worktree write lock */}
      {activeWriter && (
        <div className="dev-bridge__busy" role="status">
          <div className="dev-bridge__busy-text">
            <Alert tone="neutral" icon="computer">
              {t(activeWriter.state === "waiting" ? "devArea.bridge.busyWaiting" : "devArea.bridge.busyWorking", {
                tool: activeWriter.tool === "t3" ? "T3 Code" : "Orca",
                title: activeWriter.title,
              })}
            </Alert>
          </div>
          <div className="dev-bridge__busy-actions">
            {activeWriterKey && (
              <Button size="sm" variant="ghost" onClick={() => focusSession(activeWriterKey)}>
                {t("devArea.bridge.viewSession")}
              </Button>
            )}
            {activeWriterCanStop && (
              <Button
                size="sm"
                variant="danger"
                loading={actions.stop.isPending}
                onClick={() => void stopOne(activeWriter)}
              >
                {t("devArea.bridge.stop")}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Retractable launchers: mutually exclusive FoldRows so both tools stay 1 click away without clutter */}
      <section className="ac-list dev-bridge__list" aria-label={t("devArea.bridge.title")}>
        <FoldRow
          rowRef={t3RowRef}
          className="dev-bridge__fold"
          open={openLauncher === "t3"}
          onOpenChange={(next) => toggleLauncher("t3", next)}
          face={<Icon name="code" size={16} />}
          title={
            <span className="dev-bridge__fold-title">
              <b>{t("devArea.bridge.t3")}</b>
              {bridge.t3 && (
                <Chip tone={toolChipTone(bridge.t3)}>{t(`devArea.bridge.toolState.${toolStateKey(bridge.t3)}`)}</Chip>
              )}
            </span>
          }
          end={
            bridge.canAct ? <span className="dev-bridge__fold-cue">{t("devArea.bridge.newThread")}</span> : undefined
          }
        >
          <div className="dev-bridge__drawer">
            <div className="dev-bridge__drawer-meta">
              <p className="dev-bridge__note">
                {bridge.project.linked ? t("devArea.bridge.projectLinked") : t("devArea.bridge.projectUnlinked")}
                {bridge.t3?.version ? ` · ${bridge.t3.version}` : ""}
              </p>
              {bridge.canDriveOrca && bridge.t3?.state === "ready" && (
                <div className="dev-bridge__actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={actions.activateT3.isPending}
                    onClick={() =>
                      void actions.activateT3
                        .mutateAsync()
                        .then(() => toast.show(t("devArea.bridge.t3Opened")))
                        .catch((e) => toast.show(errorText(t, e), "error"))
                    }
                  >
                    {t("devArea.bridge.openT3")}
                  </Button>
                </div>
              )}
            </div>
            {bridge.canAct && (
              <div className="dev-bridge__form">
                {ui.handoff && (
                  <div className="dev-bridge__handoff">
                    <span>{t("devArea.bridge.handoffBadge", { title: ui.handoff.title })}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onUiChange((prev) => ({ ...prev, handoff: null }))}
                    >
                      {t("devArea.bridge.clearHandoff")}
                    </Button>
                  </div>
                )}
                <div className="dev-bridge__presets">
                  {t3Presets.map((preset) => (
                    <Button
                      key={preset.id}
                      size="sm"
                      variant="ghost"
                      disabled={actions.startT3.isPending}
                      onClick={() => applyPreset("t3", preset.text)}
                    >
                      {preset.label}
                    </Button>
                  ))}
                </div>
                <textarea
                  ref={t3InputRef}
                  className="dev-bridge__input"
                  value={ui.t3Prompt}
                  onChange={(e) => onUiChange((prev) => ({ ...prev, t3Prompt: e.target.value }))}
                  onKeyDown={(e) => onPromptKeyDown(e, "t3", runT3)}
                  placeholder={t("devArea.bridge.startT3Placeholder")}
                  aria-label={t("devArea.bridge.startT3Title")}
                  disabled={actions.startT3.isPending}
                />
                {activeWriter && ui.handoff && (
                  <div className="dev-bridge__inline-busy">
                    <span className="dev-bridge__note">
                      {t("devArea.bridge.handoffStillBusy", {
                        tool: activeWriter.tool === "t3" ? "T3 Code" : "Orca",
                      })}
                    </span>
                    {activeWriterCanStop && (
                      <Button
                        size="sm"
                        variant="danger"
                        loading={actions.stop.isPending}
                        onClick={() => void stopOne(activeWriter)}
                      >
                        {t("devArea.bridge.stop")}
                      </Button>
                    )}
                  </div>
                )}
                <div className="dev-bridge__submit">
                  <span className="dev-bridge__shortcut" aria-hidden="true">
                    {modHint}
                  </span>
                  <Button
                    size="sm"
                    variant="primary"
                    icon="play"
                    loading={actions.startT3.isPending}
                    disabled={!ui.t3Prompt.trim() || busy}
                    onClick={() => void runT3()}
                  >
                    {t("devArea.bridge.startT3Button")}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </FoldRow>

        <FoldRow
          className="dev-bridge__fold"
          open={openLauncher === "orca"}
          onOpenChange={(next) => toggleLauncher("orca", next)}
          face={<Icon name="computer" size={16} />}
          title={
            <span className="dev-bridge__fold-title">
              <b>{t("devArea.bridge.orca")}</b>
              {bridge.orca && (
                <Chip tone={toolChipTone(bridge.orca)}>
                  {t(`devArea.bridge.toolState.${toolStateKey(bridge.orca)}`)}
                </Chip>
              )}
            </span>
          }
          end={
            bridge.orca?.state === "ready" && bridge.canDriveOrca ? (
              <span className="dev-bridge__fold-cue">{t("devArea.bridge.newAgent")}</span>
            ) : undefined
          }
        >
          <div className="dev-bridge__drawer">
            {bridge.orca && bridge.orca.state !== "ready" ? (
              <p className="dev-bridge__note">
                {bridge.orca.state === "error" ? bridge.orca.why : t(`devArea.bridge.orcaHint.${bridge.orca.state}`)}
              </p>
            ) : (
              <>
                <div className="dev-bridge__drawer-meta">
                  <p className="dev-bridge__note">
                    {bridge.worktree.linked ? t("devArea.bridge.worktreeLinked") : t("devArea.bridge.worktreeUnlinked")}
                    {bridge.orca?.version ? ` · ${bridge.orca.version}` : ""}
                  </p>
                  {bridge.canDriveOrca && (
                    <div className="dev-bridge__actions">
                      {!bridge.worktree.linked && (
                        <Button
                          size="sm"
                          loading={actions.connectOrca.isPending}
                          onClick={() =>
                            void actions.connectOrca
                              .mutateAsync()
                              .then(() => toast.show(t("devArea.bridge.orcaConnected")))
                              .catch((e) => toast.show(errorText(t, e), "error"))
                          }
                        >
                          {t("devArea.bridge.connectOrca")}
                        </Button>
                      )}
                      {bridge.worktree.canActivate && (
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={actions.activateOrca.isPending}
                          onClick={() =>
                            void actions.activateOrca
                              .mutateAsync()
                              .then(() => toast.show(t("devArea.bridge.orcaOpened")))
                              .catch((e) => toast.show(errorText(t, e), "error"))
                          }
                        >
                          {t("devArea.bridge.openOrca")}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
                {bridge.canDriveOrca ? (
                  <div className="dev-bridge__form">
                    <div className="dev-bridge__field">
                      <span className="dev-bridge__field-label">{t("devArea.bridge.agentLabel")}</span>
                      <Select
                        aria-label={t("devArea.bridge.startOrca")}
                        value={chosenOrcaAgent}
                        onValueChange={(v) => onUiChange((prev) => ({ ...prev, orcaAgent: v as DevBridgeOrcaAgent }))}
                        options={orcaAgents.map((id) => ({
                          value: id,
                          label: id === "claude" ? "Claude Code" : id === "codex" ? "Codex" : "OpenCode",
                        }))}
                      />
                    </div>
                    <div className="dev-bridge__presets">
                      {orcaPresets.map((preset) => (
                        <Button
                          key={preset.id}
                          size="sm"
                          variant="ghost"
                          disabled={actions.startOrca.isPending}
                          onClick={() => applyPreset("orca", preset.text)}
                        >
                          {preset.label}
                        </Button>
                      ))}
                    </div>
                    <textarea
                      ref={orcaInputRef}
                      className="dev-bridge__input"
                      value={ui.orcaPrompt}
                      onChange={(e) => onUiChange((prev) => ({ ...prev, orcaPrompt: e.target.value }))}
                      onKeyDown={(e) => onPromptKeyDown(e, "orca", runOrca)}
                      placeholder={t("devArea.bridge.startOrcaPlaceholder")}
                      aria-label={t("devArea.bridge.startOrca")}
                      disabled={actions.startOrca.isPending}
                    />
                    <div className="dev-bridge__submit">
                      <span className="dev-bridge__shortcut" aria-hidden="true">
                        {modHint}
                      </span>
                      <Button
                        size="sm"
                        icon="play"
                        loading={actions.startOrca.isPending}
                        disabled={!ui.orcaPrompt.trim() || busy}
                        onClick={() => void runOrca()}
                      >
                        {t("devArea.bridge.startOrcaButton")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className="dev-bridge__note">{t("devArea.bridge.orcaHint.pairerOnly")}</p>
                )}
              </>
            )}
          </div>
        </FoldRow>
      </section>

      {/* Retractable session rows: 1-line scannable summary when closed, full controls + inline transcript when open */}
      <section aria-label={t("devArea.bridge.sessionsTitle")}>
        <div className="dev-bridge-section-head">
          <GroupHeading title={t("devArea.bridge.sessionsTitle")} />
          {bridge.sessions.length > 0 && <CountChip>{bridge.sessions.length}</CountChip>}
        </div>
        {bridge.sessions.length === 0 ? (
          <p className="dev-bridge__note">{t("devArea.bridge.noSessions")}</p>
        ) : (
          <div className="ac-list dev-bridge__list">
            {bridge.sessions.map((s) => {
              const key = sessionKeyOf(s.tool, s.id);
              const isOpen = expandedSessionKey === key;
              const isReading = ui.reading === key;
              const isSteering = ui.steering === key;
              const steerText = ui.steerDrafts[key] ?? "";
              const sendMode: DevBridgeSendMode = ui.sendModes[key] ?? "auto";
              const answerText = ui.answerDrafts[key] ?? "";
              const canAnswer = s.tool === "t3" && Boolean(s.pendingRequestId) && bridge.canAct;
              const maySteer = s.canSend && (s.tool === "t3" ? bridge.canAct : bridge.canDriveOrca);
              const mayStop = s.canStop && (s.tool === "t3" ? bridge.canAct : bridge.canDriveOrca);
              const toolLabel = s.tool === "t3" ? "T3" : "Orca";
              return (
                <FoldRow
                  key={key}
                  rowRef={(el) => {
                    sessionRowRefs.current.set(key, el);
                  }}
                  className="dev-bridge__fold dev-bridge__session-row"
                  open={isOpen}
                  onOpenChange={(next) => toggleSession(key, next)}
                  title={
                    <span className="dev-bridge__session-line">
                      <Chip tone="neutral">{toolLabel}</Chip>
                      {s.parentThreadId && <Chip tone="neutral">{t("devArea.bridge.subThread")}</Chip>}
                      <span className="dev-bridge__session-name" title={s.title}>
                        {s.title}
                      </span>
                    </span>
                  }
                  end={
                    s.pendingQuestion ? (
                      <Chip tone="waiting">{t("devArea.bridge.needsYou")}</Chip>
                    ) : (
                      <Chip tone={STATE_TONE[s.state]}>{t(`devArea.bridge.sessionState.${s.state}`)}</Chip>
                    )
                  }
                >
                  <div className="dev-bridge__drawer">
                    <span className="dev-bridge__session-meta">
                      {[t(`devArea.bridge.sessionKind.${s.kind}`), s.agent, s.model].filter(Boolean).join(" · ")}
                    </span>
                    {s.pendingQuestion && (
                      <section className="dev-bridge__pending" aria-label={t("devArea.bridge.waitingForYou")}>
                        <div className="dev-bridge__pending-head">
                          <Chip tone="waiting">{t("devArea.bridge.waitingForYou")}</Chip>
                        </div>
                        <p className="dev-bridge__pending-text">{s.pendingQuestion}</p>
                        {canAnswer && (
                          <div className="dev-bridge__steer">
                            <input
                              type="text"
                              value={answerText}
                              onChange={(e) =>
                                onUiChange((prev) => ({
                                  ...prev,
                                  answerDrafts: { ...prev.answerDrafts, [key]: e.target.value },
                                }))
                              }
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.repeat) return;
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  void sendAnswer(s);
                                }
                              }}
                              placeholder={t("devArea.bridge.answerPlaceholder")}
                              aria-label={t("devArea.bridge.answerPlaceholder")}
                            />
                            <Button
                              size="sm"
                              variant="primary"
                              loading={actions.answerPending.isPending}
                              disabled={!answerText.trim()}
                              onClick={() => void sendAnswer(s)}
                            >
                              {t("devArea.bridge.answerButton")}
                            </Button>
                          </div>
                        )}
                      </section>
                    )}
                    {s.summary && <p className="dev-bridge__session-summary">{s.summary}</p>}
                    <div className="dev-bridge__actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          onUiChange((prev) => ({
                            ...prev,
                            reading: prev.reading === key ? null : key,
                          }))
                        }
                      >
                        {isReading ? t("devArea.bridge.closeRead") : t("devArea.bridge.read")}
                      </Button>
                      {s.tool === "orca" && bridge.canAct && (
                        <Button size="sm" variant="ghost" onClick={() => startHandoffToT3(s)}>
                          {t("devArea.bridge.sendToT3")}
                        </Button>
                      )}
                      {maySteer && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            onUiChange((prev) => ({
                              ...prev,
                              steering: prev.steering === key ? null : key,
                            }))
                          }
                        >
                          {t("devArea.bridge.steer")}
                        </Button>
                      )}
                      {bridge.canAct && (
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={actions.postSummary.isPending}
                          onClick={() => void postToChat(s)}
                        >
                          {t("devArea.bridge.bringToChat")}
                        </Button>
                      )}
                      {mayStop && (
                        <Button
                          size="sm"
                          variant="danger"
                          loading={actions.stop.isPending}
                          onClick={() => void stopOne(s)}
                        >
                          {t("devArea.bridge.stop")}
                        </Button>
                      )}
                    </div>

                    {isSteering && (
                      <div className="dev-bridge__steer-wrap">
                        {s.tool === "t3" && (
                          <fieldset className="dev-bridge__mode-toggle" aria-label={t("devArea.bridge.sendModeLabel")}>
                            {(["auto", "steer", "queue"] as const).map((m) => (
                              <button
                                key={m}
                                type="button"
                                className={`dev-bridge__mode-btn${sendMode === m ? " is-active" : ""}`}
                                aria-pressed={sendMode === m}
                                onClick={() =>
                                  onUiChange((prev) => ({
                                    ...prev,
                                    sendModes: { ...prev.sendModes, [key]: m },
                                  }))
                                }
                              >
                                {t(`devArea.bridge.sendMode.${m}`)}
                              </button>
                            ))}
                          </fieldset>
                        )}
                        <div className="dev-bridge__steer">
                          <input
                            type="text"
                            value={steerText}
                            onChange={(e) =>
                              onUiChange((prev) => ({
                                ...prev,
                                steerDrafts: { ...prev.steerDrafts, [key]: e.target.value },
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.repeat) return;
                              if (e.key === "Escape") {
                                e.preventDefault();
                                onUiChange((prev) => ({ ...prev, steering: null }));
                                return;
                              }
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void sendSteer(s);
                              }
                            }}
                            placeholder={t("devArea.bridge.steerPlaceholder")}
                            aria-label={t("devArea.bridge.steerPlaceholder")}
                          />
                          <Button
                            size="sm"
                            variant="primary"
                            loading={actions.send.isPending}
                            disabled={!steerText.trim()}
                            onClick={() => void sendSteer(s)}
                          >
                            {t("devArea.bridge.send")}
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* Inline bounded transcript inside the expanded session row */}
                    {isReading && (
                      <section className="dev-bridge__transcript" aria-label={t("devArea.bridge.transcriptTitle")}>
                        <div className="dev-bridge__card-head">
                          <span className="dev-bridge__card-title">{t("devArea.bridge.transcriptTitle")}</span>
                          <div className="dev-bridge__actions">
                            <Button
                              size="sm"
                              variant="ghost"
                              iconOnly
                              icon="refresh"
                              aria-label={t("devArea.bridge.refresh")}
                              loading={transcript.isFetching}
                              onClick={() => void transcript.refetch()}
                            />
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => onUiChange((prev) => ({ ...prev, reading: null }))}
                            >
                              {t("devArea.bridge.closeRead")}
                            </Button>
                          </div>
                        </div>
                        {transcript.isPending ? (
                          <Spinner />
                        ) : transcript.error ? (
                          <Alert>{errorText(t, transcript.error)}</Alert>
                        ) : (
                          <>
                            {transcript.data?.truncated && (
                              <p className="dev-bridge__note">{t("devArea.bridge.transcriptTruncated")}</p>
                            )}
                            <pre className="dev-bridge__transcript-pre">
                              {transcript.data?.text || t("devArea.bridge.transcriptEmpty")}
                            </pre>
                          </>
                        )}
                      </section>
                    )}
                  </div>
                </FoldRow>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
