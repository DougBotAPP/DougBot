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
  const ready = previews.filter((p) => p.state === "ready" && p.url);
  const runs = (
    <>
      {asks && (
        <Button size={live || compact ? "sm" : "md"} icon="play" loading={asking} onClick={() => void run()}>
          {t("devArea.run")}
        </Button>
      )}
      {here && !live && (
        <Button size={compact ? "sm" : "md"} icon="eye" onClick={() => setWatching(true)}>
          {t("devArea.watch")}
        </Button>
      )}
    </>
  );
  const links = ready.map((p, i) => (
    // With nothing else to look at, what is already up is what the page is for.
    <Button
      key={p.name}
      size={live || compact ? "sm" : "md"}
      variant={!live && !compact && i === 0 ? "primary" : undefined}
      icon="globe"
      asChild
    >
      <a href={p.url ?? ""} target="_blank" rel="noreferrer">
        {t("devArea.preview.ready", { name: p.name })}
      </a>
    </Button>
  ));
  const pending = previews
    .filter((p) => !ready.includes(p))
    .map((p) => (
      <span key={p.name} className="dev-result__said" data-bad={p.state === "failed" || undefined}>
        {p.state === "failed" ? <Icon name="alert" size={14} /> : <Spinner size={14} />}
        {t(p.state === "failed" ? "devArea.preview.failed" : "devArea.preview.building", { name: p.name })}
      </span>
    ));
  // Over the code with nothing to open and nothing that could run: the code takes the room, and its own place says why.
  if (compact && !live && previews.length === 0 && !online) return null;
  return (
    <section
      className="dev-result"
      aria-label={t("devArea.result")}
      data-live={live || undefined}
      data-compact={compact || undefined}
    >
      {(live || compact) && (
        <div className="dev-result__bar">
          {!live && previews.length === 0 && <span className="dev-result__title">{t("devArea.nothingRuns")}</span>}
          {links}
          {pending}
          {live && <span className="dev-result__said">{t("devArea.screen", { name: agent })}</span>}
          <span className="dev-result__end">
            {runs}
            {live && (
              <Button size="sm" icon="expand" onClick={() => openComputer(m.agentId)}>
                {t("devArea.openScreen")}
              </Button>
            )}
          </span>
        </div>
      )}
      {live ? (
        <div className="dev-result__screen">
          <Suspense fallback={<Spinner />}>
            <AgentScreen agentId={m.agentId} name={agent} working={m.runningTasks > 0} />
          </Suspense>
        </div>
      ) : compact ? null : online || previews.length > 0 ? (
        <EmptyState
          size="panel"
          icon="play"
          title={t("devArea.nothingRuns")}
          actions={
            <>
              {links}
              {runs}
            </>
          }
        >
          {pending.length > 0 ? (
            <span className="dev-result__pending">{pending}</span>
          ) : ready.length === 0 ? (
            t("devArea.nothingRunsText", { name: agent })
          ) : undefined}
        </EmptyState>
      ) : (
        <EmptyState
          size="panel"
          icon="computer"
          title={
            m.machine ? t("devArea.folder.offline", { computer: m.machine.name }) : t("devArea.folder.no_computer")
          }
        />
      )}
    </section>
  );
}
