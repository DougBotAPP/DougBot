import type { CalendarProposal } from "@dougbot/client";
import { useCalendarAction } from "@dougbot/client";
import { slotText } from "@dougbot/client/lib/calendar";
import { joinNames } from "@dougbot/client/lib/format";
import { ApprovalCard, Button } from "@dougbot/ui";
import { Trans, useTranslation } from "react-i18next";
import { useActors } from "@/components/actors";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

/** An event an agent proposed: confirming makes it and invites the people. */
export function Proposal({ proposal }: { proposal: CalendarProposal }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const actors = useActors();
  const action = useCalendarAction(org.id);
  const agent = { type: "agent" as const, id: proposal.agentId };
  const when = slotText(i18n.language, proposal.start, proposal.end);
  const people = joinNames(proposal.participants.map(actors.name), t);
  return (
    <ApprovalCard
      status="waiting"
      aria-label={t("calendar.proposal")}
      avatar={actors.avatar(agent)}
      who={
        <Trans t={t} i18nKey="calendar.proposes" values={{ name: actors.name(agent) }} components={[<b key="b" />]} />
      }
      title={proposal.title}
      detail={[t("calendar.proposalDetail", { when, people }), proposal.note].filter(Boolean).join(" · ")}
      actions={
        <>
          <Button
            size="sm"
            variant="primary"
            disabled={action.isPending}
            loading={action.isPending && action.variables?.type === "confirm"}
            onClick={() =>
              action.mutate(
                { type: "confirm", id: proposal.id },
                { onSuccess: () => toast.show(t("calendar.confirmed")) },
              )
            }
          >
            {t("calendar.confirm")}
          </Button>
          <Button
            size="sm"
            disabled={action.isPending}
            loading={action.isPending && action.variables?.type === "dismiss"}
            onClick={() => action.mutate({ type: "dismiss", id: proposal.id })}
          >
            {t("calendar.otherTime")}
          </Button>
        </>
      }
    />
  );
}
