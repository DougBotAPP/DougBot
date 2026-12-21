import {
  type DevBridge,
  type DevBridgeOrcaAgent,
  type DevBridgeSession,
  type DevBridgeToolStatus,
  type Mission,
  newClientId,
  useDevBridgeActions,
  useDevBridgeRead,
} from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Alert, Button, Chip, EmptyState, GroupHeading, Icon, Select, Skeleton, Spinner } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import "./dev-bridge.css";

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

/**
 * The DEV "Orca & T3" tab (docs/adr/doug-0218-orca-t3-dev-bridge.md):
 * inspects Orca worktrees/agents/workers and headless T3 Code MCP threads in the mission's folder, lets authorized
 * users launch T3 threads (directly or as a handoff from Orca), launch/open Orca (pairer), read transcripts,
 * steer active sessions, interrupt one thread/worker, and bring summaries back to the mission conversation.
 */
export function DevBridgePanel({
  mission,
  bridge,
  pending,
  error,
  onRetry,
}: {
  mission: Mission;
  bridge: DevBridge | undefined;
  pending: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const actions = useDevBridgeActions(org.id, mission.id);

  const [t3Prompt, setT3Prompt] = useState("");
  const [handoff, setHandoff] = useState<{ id: string; title: string } | null>(null);
  const [orcaAgent, setOrcaAgent] = useState<DevBridgeOrcaAgent>("claude");
  const [orcaPrompt, setOrcaPrompt] = useState("");
  const [reading, setReading] = useState<{ tool: "t3" | "orca"; id: string } | null>(null);
  const [steering, setSteering] = useState<{ tool: "t3" | "orca"; id: string; text: string } | null>(null);

  const transcript = useDevBridgeRead(org.id, mission.id, reading);

  if (pending && !bridge) {
    return (
      <div className="dev-bridge" aria-hidden="true">
        <Skeleton width="45%" height={18} />
        <Skeleton width="100%" height={120} />
        <Skeleton width="100%" height={90} />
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

  if (!bridge || bridge.state !== "ready") {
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
  const chosenOrcaAgent = orcaAgents.includes(orcaAgent) ? orcaAgent : orcaAgents[0];
  const busy = Boolean(bridge.activeWriter);

  const runT3 = async () => {
    const prompt = t3Prompt.trim();
    if (!prompt) return;
    try {
      await actions.startT3.mutateAsync({
        prompt,
        ...(handoff ? { fromOrcaSessionId: handoff.id, title: handoff.title } : {}),
        clientRequestId: newClientId(),
      });
      setT3Prompt("");
      setHandoff(null);
      toast.show(t("devArea.bridge.t3Started"));
    } catch (e) {
      toast.show(errorText(t, e), "error");
    }
  };

  const runOrca = async () => {
    const prompt = orcaPrompt.trim();
    if (!prompt) return;
    try {
      await actions.startOrca.mutateAsync({ agent: chosenOrcaAgent, prompt });
      setOrcaPrompt("");
      toast.show(t("devArea.bridge.orcaStarted"));
    } catch (e) {
      toast.show(errorText(t, e), "error");
    }
  };

  const sendSteer = async () => {
    if (!steering || !steering.text.trim()) return;
    try {
      await actions.send.mutateAsync({
        tool: steering.tool,
        sessionId: steering.id,
        message: steering.text.trim(),
        clientRequestId: newClientId(),
      });
      setSteering(null);
      toast.show(t("devArea.bridge.sent"));
    } catch (e) {
      toast.show(errorText(t, e), "error");
    }
  };

  const stopOne = async (session: DevBridgeSession) => {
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

  const sessionsSection = (
    <section aria-label={t("devArea.bridge.sessionsTitle")}>
      <div className="dev-bridge-section-head">
        <GroupHeading title={t("devArea.bridge.sessionsTitle")} />
      </div>
      {bridge.sessions.length === 0 ? (
        <p className="dev-bridge__note">{t("devArea.bridge.noSessions")}</p>
      ) : (
        <ul className="dev-bridge__sessions">
          {bridge.sessions.map((s) => {
            const maySteer = s.canSend && (s.tool === "t3" ? bridge.canAct : bridge.canDriveOrca);
            const mayStop = s.canStop && (s.tool === "t3" ? bridge.canAct : bridge.canDriveOrca);
            const isSteering = steering?.tool === s.tool && steering.id === s.id;
            return (
              <li key={`${s.tool}:${s.id}`} className="dev-bridge__session">
                <div className="dev-bridge__session-head">
                  <div className="dev-bridge__session-title">
                    <Chip tone="neutral">{t(`devArea.bridge.sessionKind.${s.kind}`)}</Chip>
                    <b>{s.title}</b>
                  </div>
                  <Chip tone={STATE_TONE[s.state]}>{t(`devArea.bridge.sessionState.${s.state}`)}</Chip>
                </div>
                {(s.model || s.agent) && (
                  <span className="dev-bridge__session-meta">{[s.agent, s.model].filter(Boolean).join(" · ")}</span>
                )}
                {s.summary && <p className="dev-bridge__session-summary">{s.summary}</p>}
                {s.pendingQuestion && <Alert>{s.pendingQuestion}</Alert>}
                <div className="dev-bridge__actions">
                  <Button size="sm" variant="ghost" onClick={() => setReading({ tool: s.tool, id: s.id })}>
                    {t("devArea.bridge.read")}
                  </Button>
                  {s.tool === "orca" && bridge.canAct && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setHandoff({ id: s.id, title: s.title });
                        if (!t3Prompt.trim()) {
                          setT3Prompt(s.summary || s.title);
                        }
                      }}
                    >
                      {t("devArea.bridge.sendToT3")}
                    </Button>
                  )}
                  {maySteer && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setSteering(isSteering ? null : { tool: s.tool, id: s.id, text: "" })}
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
                    <Button size="sm" variant="danger" loading={actions.stop.isPending} onClick={() => void stopOne(s)}>
                      {t("devArea.bridge.stop")}
                    </Button>
                  )}
                </div>
                {isSteering && steering && (
                  <div className="dev-bridge__steer">
                    <input
                      type="text"
                      value={steering.text}
                      onChange={(e) => setSteering({ ...steering, text: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void sendSteer();
                      }}
                      placeholder={t("devArea.bridge.steerPlaceholder")}
                      aria-label={t("devArea.bridge.steerPlaceholder")}
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      loading={actions.send.isPending}
                      disabled={!steering.text.trim()}
                      onClick={() => void sendSteer()}
                    >
                      {t("devArea.bridge.send")}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );

  return (
    <div className="dev-bridge">
      <div className="dev-bridge__bar">
        <div className="dev-bridge__bar-head">
          <GroupHeading title={t("devArea.bridge.title")} />
          <Button size="sm" variant="ghost" icon="refresh" onClick={onRetry}>
            {t("devArea.bridge.refresh")}
          </Button>
        </div>
        <p className="dev-bridge__note">{t("devArea.bridge.subtitle")}</p>
      </div>

      {bridge.activeWriter && (
        <Alert>
          {t("devArea.bridge.busyNotice", {
            tool: bridge.activeWriter.tool === "t3" ? "T3 Code" : "Orca",
            title: bridge.activeWriter.title,
          })}
        </Alert>
      )}

      {bridge.sessions.length > 0 && sessionsSection}

      {/* Bounded transcript drawer */}
      {reading && (
        <section className="dev-bridge__transcript" aria-label={t("devArea.bridge.transcriptTitle")}>
          <div className="dev-bridge__card-head">
            <span className="dev-bridge__card-title">
              {t("devArea.bridge.transcriptTitle")}
              {transcript.data?.session.title ? ` · ${transcript.data.session.title}` : ""}
            </span>
            <Button size="sm" variant="ghost" onClick={() => setReading(null)}>
              {t("devArea.bridge.closeRead")}
            </Button>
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

      <div className="dev-bridge__cards">
        {/* T3 Code (MCP) card */}
        <section className="dev-bridge__card" aria-label={t("devArea.bridge.t3")}>
          <div className="dev-bridge__card-head">
            <span className="dev-bridge__card-title">
              <Icon name="code" size={16} />
              {t("devArea.bridge.t3")}
            </span>
            {bridge.t3 && (
              <Chip tone={toolChipTone(bridge.t3)}>{t(`devArea.bridge.toolState.${toolStateKey(bridge.t3)}`)}</Chip>
            )}
          </div>
          <p className="dev-bridge__note">
            {bridge.project.linked ? t("devArea.bridge.projectLinked") : t("devArea.bridge.projectUnlinked")}
            {bridge.t3?.version ? ` · ${bridge.t3.version}` : ""}
          </p>
          {bridge.canAct && (
            <div className="dev-bridge__form">
              {handoff && (
                <div className="dev-bridge__handoff">
                  <span>{t("devArea.bridge.handoffBadge", { title: handoff.title })}</span>
                  <Button size="sm" variant="ghost" onClick={() => setHandoff(null)}>
                    {t("devArea.bridge.clearHandoff")}
                  </Button>
                </div>
              )}
              <textarea
                className="dev-bridge__input"
                value={t3Prompt}
                onChange={(e) => setT3Prompt(e.target.value)}
                placeholder={t("devArea.bridge.startT3Placeholder")}
                aria-label={t("devArea.bridge.startT3Title")}
                disabled={actions.startT3.isPending}
              />
              <div className="dev-bridge__actions">
                <Button
                  size="sm"
                  variant="primary"
                  icon="play"
                  loading={actions.startT3.isPending}
                  disabled={!t3Prompt.trim() || busy}
                  onClick={() => void runT3()}
                >
                  {t("devArea.bridge.startT3Button")}
                </Button>
              </div>
            </div>
          )}
        </section>

        {/* Orca card */}
        <section className="dev-bridge__card" aria-label={t("devArea.bridge.orca")}>
          <div className="dev-bridge__card-head">
            <span className="dev-bridge__card-title">
              <Icon name="computer" size={16} />
              {t("devArea.bridge.orca")}
            </span>
            {bridge.orca && (
              <Chip tone={toolChipTone(bridge.orca)}>{t(`devArea.bridge.toolState.${toolStateKey(bridge.orca)}`)}</Chip>
            )}
          </div>
          {bridge.orca && bridge.orca.state !== "ready" ? (
            <p className="dev-bridge__note">
              {bridge.orca.state === "error" ? bridge.orca.why : t(`devArea.bridge.orcaHint.${bridge.orca.state}`)}
            </p>
          ) : (
            <>
              <p className="dev-bridge__note">
                {bridge.worktree.linked ? t("devArea.bridge.worktreeLinked") : t("devArea.bridge.worktreeUnlinked")}
                {bridge.orca?.version ? ` · ${bridge.orca.version}` : ""}
              </p>
              {bridge.canDriveOrca ? (
                <>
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
                  <div className="dev-bridge__form">
                    <Select
                      aria-label={t("devArea.bridge.startOrca")}
                      value={chosenOrcaAgent}
                      onValueChange={(v) => setOrcaAgent(v as DevBridgeOrcaAgent)}
                      options={orcaAgents.map((id) => ({
                        value: id,
                        label: id === "claude" ? "Claude Code" : id === "codex" ? "Codex" : "OpenCode",
                      }))}
                    />
                    <textarea
                      className="dev-bridge__input"
                      value={orcaPrompt}
                      onChange={(e) => setOrcaPrompt(e.target.value)}
                      placeholder={t("devArea.bridge.startOrcaPlaceholder")}
                      aria-label={t("devArea.bridge.startOrca")}
                      disabled={actions.startOrca.isPending}
                    />
                    <div className="dev-bridge__actions">
                      <Button
                        size="sm"
                        icon="play"
                        loading={actions.startOrca.isPending}
                        disabled={!orcaPrompt.trim() || busy}
                        onClick={() => void runOrca()}
                      >
                        {t("devArea.bridge.startOrcaButton")}
                      </Button>
                    </div>
                  </div>
                </>
              ) : (
                <p className="dev-bridge__note">{t("devArea.bridge.orcaHint.pairerOnly")}</p>
              )}
            </>
          )}
        </section>
      </div>

      {bridge.sessions.length === 0 && sessionsSection}
    </div>
  );
}
