import type { AppNotification } from "@dougbot/client";
import { relativeTime } from "@dougbot/client/lib/format";
import { alertDue } from "@dougbot/client/lib/routine-alerts";
import { Button, Dialog, DialogBody, DialogFooter } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AskAgentButton } from "@/components/AskAgentButton";
import { DetailsLink } from "@/components/details-link";
import { useOrg } from "@/components/org-context";
import { useAlertActs } from "@/hooks/useAlertActs";
import { useDirectory } from "@/hooks/useDirectory";
import "./routine-alert.css";

/**
 * A routine's alert with no message of its own (docs/adr/doug-0165-routine-alerts.md, addendum 2026-12-16): its words
 * whole, by when, who found it, and what to do about it. The routine itself is a link by its name, never what opens.
 */
export function RoutineAlertDialog({ notice: n, onClose }: { notice: AppNotification; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const acts = useAlertActs(org.id, n.id, onClose);
  const actor = n.actors[0];
  const agentId = n.source.agentId ?? (actor?.type === "agent" ? actor.id : undefined);
  const agent = agentId ? dir.agentById.get(agentId) : undefined;
  const due = alertDue(t, i18n.language, n.latest.dueAt);
  const title = n.latest.title ?? n.source.label ?? "";
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      leading={agent ? <AgentAvatar agentId={agent.id} name={agent.name} size="sm" /> : undefined}
      closeLabel={t("common.close")}
      width={480}
    >
      <DialogBody className="routine-alert">
        {due && (
          <p className={due.late ? "routine-alert__due routine-alert__due--late" : "routine-alert__due"}>{due.text}</p>
        )}
        {n.latest.text && <p className="routine-alert__text">{n.latest.text}</p>}
        <p className="routine-alert__from">
          {agent && <>{agent.name} · </>}
          {n.source.routineId && n.source.label && (
            <>
              <DetailsLink className="routine-alert__link" item={{ kind: "routine", id: n.source.routineId }}>
                {n.source.label}
              </DetailsLink>
              {" · "}
            </>
          )}
          {relativeTime(t, i18n.language, n.updatedAt)}
        </p>
      </DialogBody>
      <DialogFooter className="routine-alert__acts">
        {/* It answers there with what it found already quoted, so nobody types it again. */}
        {agent && (
          <AskAgentButton agent={agent} draft={`> ${title}\n\n`} label={t("team.sectors.ask", { name: agent.name })} />
        )}
        <Button loading={acts.doing === "tomorrow"} onClick={acts.later}>
          {t("notifications.snoozeMenu.tomorrow")}
        </Button>
        <Button variant="primary" loading={acts.doing === "done"} onClick={acts.done}>
          {t("notifications.done")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
