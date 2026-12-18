import { type Agent, type Message, useAiStatus, useRoutineAction, useRoutines } from "@dougbot/client";
import { teamProposalOf } from "@dougbot/client/lib/action-cards";
import { createsRoutinesFor, mayAsk } from "@dougbot/client/lib/audience";
import { connectRule, todayYmd } from "@dougbot/client/lib/connect-routines";
import { errorText } from "@dougbot/client/lib/errors";
import { PERSONAL_STARTERS } from "@dougbot/client/lib/new-agent";
import { aiStateOf } from "@dougbot/client/lib/no-ai";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { weekly } from "@dougbot/client/lib/routine-templates";
import { browserTimezone, timezoneName } from "@dougbot/client/lib/routines";
import { teamRole } from "@dougbot/client/lib/setup-checklist";
import { Button, Field, Select } from "@dougbot/ui";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StepDialog } from "@/components/AgentSetup";
import { useChannelActions } from "@/components/channel-actions";
import { DetailsLink } from "@/components/details-link";
import { useOrg } from "@/components/org-context";
import { RequestNote } from "@/components/RequestCard";
import { useDirectory } from "@/hooks/useDirectory";
import { toApiRule } from "@/lib/recurrence";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { useToast } from "@/lib/toast";

/** A template receipt and Doug's automatic first question can arrive in either order, before a person writes. */
export function firstConversation(agent: Agent, messages: readonly Message[] | undefined) {
  return messages?.every(
    (m) =>
      isRightHand(agent) &&
      m.author.type === "agent" &&
      m.author.id === agent.id &&
      !m.agentRunId &&
      (m.meta?.bodyCode === "first_task_ask" || teamProposalOf(m.meta)?.state === "created"),
  );
}

const specialists = [
  "rosa",
  "sony",
  "mark",
  "chess",
  "kiara",
  "junin",
  "joao",
  "nina",
  "analista-resultado",
  "copywriter",
  "diretor-criativo",
  "estrategista-midia",
  "financeiro-trafego",
  "humanizador",
  "operador",
  "pesquisador-growth",
  "revisor-politica",
  "social-media",
] as const;

function firstRequestText(t: TFunction, agent: Agent): string {
  if (isRightHand(agent)) return t("agentSetup.example.doug");
  // A personal starter can have the same handle as a specialist. Templates also get a suffix on a name clash.
  const handle = agent.handle.replace(/-\d+$/, "");
  const specialist = agent.houseInstructions && specialists.find((id) => id === handle);
  if (specialist) return t(`agentSetup.example.${specialist}`);
  const role = teamRole(agent);
  if (role && role !== "custom") return t(`newAgent.roles.${role}.tasks.a`);
  const starter = PERSONAL_STARTERS.find((s) => s.id === (agent.setup?.starter ?? handle));
  if (starter) return t(`newAgent.starters.${starter.id}.tasks.a`);
  return t("agentSetup.example.other");
}

/** One editable example at the end of the opening conversation. Only the composer sends it. */
export function FirstRequest({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const actions = useChannelActions();
  const status = useAiStatus(org.id);
  if (
    !actions?.addToComposer ||
    !mayAsk(org, agent) ||
    agent.former ||
    (org.standing && org.standing.state !== "active")
  )
    return null;
  const text = firstRequestText(t, agent);
  const schedule =
    isRightHand(agent) &&
    createsRoutinesFor(agent) &&
    !org.hiddenTools?.includes("routines") &&
    aiStateOf(status.data, agent.id) === "ready";
  return (
    <RequestNote
      agent={agent}
      title={t("agentSetup.example.title")}
      actions={
        <>
          <Button size="sm" variant="primary" icon="edit" onClick={() => actions.addToComposer?.(text)}>
            {t("agentSetup.example.use")}
          </Button>
          {schedule && <WeeklySummary agent={agent} />}
        </>
      }
    >
      {text}
    </RequestNote>
  );
}

const hours = ["08:00", "09:00", "10:00", "14:00"];

function WeeklySummary({ agent }: { agent: Agent }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const toast = useToast();
  const routines = useRoutines(org.id);
  const save = useRoutineAction(org.id);
  const [open, setOpen] = useState(false);
  const [time, setTime] = useState("09:00");
  const name = t("agentSetup.example.summary");
  const prompt = t("agentSetup.example.prompt");
  const zone = dir.memberById.get(me.user.id)?.timezone || browserTimezone() || "UTC";
  // The prompt is localized. Keep the created id across language changes, but only reopen a routine still in this DM.
  const key = `${STORAGE_KEYS.weeklySummary}.${me.user.id}.${org.id}.${agent.id}`;
  const created = storage.get(key);
  const existing = routines.data?.find(
    (r) =>
      r.agentId === agent.id &&
      r.target.type === "dm" &&
      (r.id === created || r.prompt === prompt) &&
      (!r.createdByUserId || r.createdByUserId === me.user.id),
  );
  if (existing)
    return (
      <DetailsLink className="ac-link" item={{ kind: "routine", id: existing.id }}>
        {existing.name}
      </DetailsLink>
    );
  if (!routines.data) return null;
  const create = () => {
    const rule = toApiRule(connectRule(weekly("MO", time), zone, todayYmd()));
    save.mutate(
      {
        type: "create",
        input: {
          agentId: agent.id,
          name,
          prompt,
          target: { type: "dm" },
          trigger: { type: "schedule", rule },
          report: "always",
        },
      },
      {
        onSuccess: (routine) => {
          if (routine && typeof routine === "object" && "id" in routine && typeof routine.id === "string")
            storage.set(key, routine.id);
          setOpen(false);
          toast.show(t("routines.form.created"), "success");
        },
      },
    );
  };
  return (
    <>
      <Button size="sm" icon="repeat" onClick={() => setOpen(true)}>
        {t("agentSetup.example.weekly")}
      </Button>
      {open && (
        <StepDialog
          title={name}
          description={t("agentSetup.example.explain")}
          ok={t("agentSetup.example.confirm")}
          onOk={create}
          onClose={() => setOpen(false)}
          busy={save.isPending}
          note={save.isError ? <span role="alert">{errorText(t, save.error)}</span> : undefined}
        >
          <Field label={t("agentSetup.example.time", { zone: timezoneName(zone, i18n.language) })}>
            <Select value={time} onValueChange={setTime} options={hours.map((value) => ({ value, label: value }))} />
          </Field>
        </StepDialog>
      )}
    </>
  );
}
