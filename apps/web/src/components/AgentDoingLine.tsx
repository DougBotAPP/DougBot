import { agentStateOfRun, useChannels } from "@dougbot/client";
import { workLine } from "@dougbot/client/lib/agent-work";
import { agentStatusText } from "@dougbot/client/lib/presence";
import { cx } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { runStepWords } from "@/chat/run-step";
import { AgentWorkLine } from "@/components/AgentWorkLine";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useAgentPresence } from "@/hooks/usePresence";
import { useStreams } from "@/realtime/context";

/**
 * Under an agent's name while it works, as the mock and the sidebar's row (docs/adr/doug-0055-redesign-vidro.md): the
 * green "···" line of what it does ("montando o relatório"); the role line steps aside meanwhile (style sheet). The
 * agent's DM header and the Doug's row in the sidebar draw it (`className` for where it sits).
 */
export function AgentDoingLine({ agentId, className }: { agentId: string; className?: string }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const channels = useChannels(org.id).data;
  const presence = useAgentPresence(agentId);
  const work = presence?.work ?? null;
  // Its run at work here, for its step in lay words when it set no line of its own.
  const run = useStreams((s) =>
    Object.values(s.runs).find((r) => r.agentId === agentId && agentStateOfRun(r) !== "idle"),
  );
  if (!work) return null;
  if (work.state === "working") {
    // What it does, in its own words ("montando o relatório"), else its step, else "trabalhando". No clock.
    const own = presence?.line ? agentStatusText(t, presence.line, i18n.language)?.text : null;
    const step = run ? runStepWords(t, run, i18n.language) : null;
    return (
      <span
        className={cx("work-line vd-doing", className ?? "channel__topic channel__topic--work")}
        data-tone="working"
      >
        <span className="vd-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span className="work-line__words">{own || step || t("agentWork.working")}</span>
      </span>
    );
  }
  const line = workLine(t, i18n.language, work, {
    agentName: (id) => dir.agentById.get(id)?.name,
    channelName: (id) => channels?.find((c) => c.id === id)?.name,
  });
  // Waiting on someone, in line or coming back later: the words alone, never for how long.
  return line ? (
    <AgentWorkLine line={{ ...line, time: null }} className={className ?? "channel__topic channel__topic--work"} />
  ) : null;
}
