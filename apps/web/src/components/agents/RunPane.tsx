import type { Agent } from "@dougbot/client";
import { runsInChannel, useArtifacts } from "@dougbot/client";
import { simpleScreens } from "@dougbot/client/lib/simple-mode";
import { toolItemsLive, toolPhrase } from "@dougbot/client/lib/work";
import { Button, Icon, Segmented } from "@dougbot/ui";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useStopRun } from "@/components/StopRun";
import { useStreams } from "@/realtime/context";

type Tab = "now" | "screen" | "files";

/**
 * The conversation's right glass pane (docs/adr/doug-0055-redesign-vidro.md): Agora, the run at work here, its steps as
 * a timeline in lay words (doug-0046's `toolPhrase`, simple screens unless the person asked for technical), Parar and
 * Dar uma ideia; with nothing at work, the agent's own page (`idle`). Tela: the agent's computer, as the side column
 * already showed it (`screen`). Arquivos: what this conversation made.
 */
export function RunPane({
  agent,
  channelId,
  idle,
  screen,
}: {
  agent: Agent;
  channelId: string;
  idle: ReactNode;
  screen: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const [tab, setTab] = useState<Tab>("now");
  const run = useStreams((s) => runsInChannel(s, channelId).find((r) => r.agentId === agent.id && !r.provisional));
  const { canStop, stop } = useStopRun();
  const simple = simpleScreens(org);
  const items = run ? toolItemsLive(run.work ?? []) : [];
  const since = run?.startedAt ? Math.max(0, Math.round((Date.now() - run.startedAt) / 60_000)) : null;
  return (
    <div className="vd-runpane">
      <Segmented
        size="sm"
        label={t("places.run.tabs")}
        value={tab}
        onValueChange={(v) => setTab(v as Tab)}
        options={[
          { value: "now", label: t("places.run.now") },
          { value: "screen", label: t("places.run.screen") },
          { value: "files", label: t("places.run.files") },
        ]}
      />
      {tab === "now" &&
        (run ? (
          <>
            <div className="vd-runpane__head">
              <AgentAvatar agentId={agent.id} name={agent.name} size="sm" />
              <div>
                <b>{agent.name}</b>
                <small>{since === null ? t("places.run.working") : t("places.run.since", { count: since })}</small>
              </div>
            </div>
            <ol className="vd-timeline">
              {items.map((item, i) => {
                const last = i === items.length - 1;
                if (item.kind !== "call") return null;
                const state = item.line.state === "run" && !last ? "done" : item.line.state;
                return (
                  <li key={item.key} className="vd-timeline__step" data-state={state}>
                    <span className="vd-timeline__dot" aria-hidden="true">
                      {state === "done" && <Icon name="check" size={14} />}
                    </span>
                    <span>{toolPhrase(t, item.line, i18n.language, simple)}</span>
                  </li>
                );
              })}
              {items.length === 0 && (
                <li className="vd-timeline__step" data-state="run">
                  <span className="vd-timeline__dot" aria-hidden="true" />
                  <span>{t("places.run.thinking")}</span>
                </li>
              )}
            </ol>
            <div className="vd-runpane__acts">
              {canStop(run) && (
                <Button onClick={() => stop(run)} className="vd-runpane__btn">
                  {t("places.run.stop")}
                </Button>
              )}
              <Button
                className="vd-runpane__btn"
                onClick={() => document.querySelector<HTMLTextAreaElement>(".ac-composer textarea")?.focus()}
              >
                {t("places.run.idea")}
              </Button>
            </div>
          </>
        ) : (
          idle
        ))}
      {tab === "screen" && screen}
      {tab === "files" && <RunFiles channelId={channelId} />}
    </div>
  );
}

function RunFiles({ channelId }: { channelId: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const files = useArtifacts(org.id, { channelId }).artifacts ?? [];
  if (files.length === 0) return <p className="vd-muted">{t("places.run.noFiles")}</p>;
  return (
    <ul className="vd-runfiles">
      {files.slice(0, 50).map((f) => (
        <li key={f.id}>
          <Icon name="file" size={16} />
          <span>{f.title}</span>
        </li>
      ))}
    </ul>
  );
}
