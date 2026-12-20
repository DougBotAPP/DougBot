import { type DevPull, type Mission, useDesktopStatus } from "@dougbot/client";
import { isOpenMission } from "@dougbot/client/lib/missions";
import { Button, EmptyState, Icon, Spinner } from "@dougbot/ui";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOpenComputer } from "@/components/computer/open";
import { useOrg } from "@/components/org-context";

const AgentScreen = lazy(() => import("@/live-voice/AgentScreen").then((m) => ({ default: m.AgentScreen })));

/**
 * What the code does (docs/adr/doug-0217-dev-area.md): the previews the branch's host built (Vercel, Netlify,
 * Cloudflare… through GitHub's deployments), each in a tab of its own, and the agent's screen with the project open.
 */
export function DevResult({
  mission: m,
  agent,
  pull,
  onTell,
  compact,
}: {
  mission: Mission;
  agent: string;
  pull: DevPull | undefined;
  onTell: (body: string) => Promise<boolean>;
  /** Over the code: with nothing to show it takes only what its words need. */
  compact: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const openComputer = useOpenComputer();
  const [watching, setWatching] = useState(false);
  const [asking, setAsking] = useState(false);
  const screen = useDesktopStatus(org.id, m.agentId, { poll: 30_000 });
  const online = Boolean(m.machine?.online);
  const here = online && Boolean(screen.data?.available);
  const live = here && (watching || Boolean(screen.data?.running));
  const previews = pull?.previews ?? [];
  const asks = m.canAct && isOpenMission(m) && online;
  const run = async () => {
    setAsking(true);
    if (await onTell(t("devArea.runAsk"))) setWatching(true);
    setAsking(false);
  };
  return (
    <section
      className="dev-result"
      aria-label={t("devArea.result")}
      data-live={live || undefined}
      data-compact={compact || undefined}
    >
      {(previews.length > 0 || live) && (
        <div className="dev-result__bar">
          {previews.map((p) =>
            p.state === "ready" && p.url ? (
              <Button key={p.name} size="sm" icon="globe" asChild>
                <a href={p.url} target="_blank" rel="noreferrer">
                  {t("devArea.preview.ready", { name: p.name })}
                </a>
              </Button>
            ) : (
              <span key={p.name} className="dev-result__said" data-bad={p.state === "failed" || undefined}>
                {p.state === "failed" ? <Icon name="alert" size={14} /> : <Spinner size={14} />}
                {t(p.state === "failed" ? "devArea.preview.failed" : "devArea.preview.building", { name: p.name })}
              </span>
            ),
          )}
          {live && (
            <>
              <span className="dev-result__said">{t("devArea.screen", { name: agent })}</span>
              <span className="dev-result__end">
                {asks && (
                  <Button size="sm" variant="ghost" icon="play" loading={asking} onClick={() => void run()}>
                    {t("devArea.run")}
                  </Button>
                )}
                <Button size="sm" variant="ghost" icon="expand" onClick={() => openComputer(m.agentId)}>
                  {t("devArea.openScreen")}
                </Button>
              </span>
            </>
          )}
        </div>
      )}
      {live ? (
        <div className="dev-result__screen">
          <Suspense fallback={<Spinner />}>
            <AgentScreen agentId={m.agentId} name={agent} working={m.runningTasks > 0} />
          </Suspense>
        </div>
      ) : (
        <EmptyState
          size={compact ? "inline" : "panel"}
          icon="play"
          title={t("devArea.nothingRuns")}
          actions={
            <>
              {asks && (
                <Button icon="play" loading={asking} onClick={() => void run()}>
                  {t("devArea.run")}
                </Button>
              )}
              {here && (
                <Button variant="ghost" icon="eye" onClick={() => setWatching(true)}>
                  {t("devArea.watch")}
                </Button>
              )}
            </>
          }
        >
          {online
            ? t("devArea.nothingRunsText", { name: agent })
            : m.machine
              ? t("devArea.folder.offline", { computer: m.machine.name })
              : t("devArea.folder.no_computer")}
        </EmptyState>
      )}
    </section>
  );
}
