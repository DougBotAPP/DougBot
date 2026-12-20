import {
  type CookingCrewSetting,
  type Mission,
  type MissionEligibleAgent,
  sendHelpers,
  useApi,
  useMission,
  useMissionControl,
  usePostMessage,
  useStartCooking,
  useThreadMessages,
} from "@dougbot/client";
import { Button, Dialog, DialogBody, DialogFooter, Field, Select, Textarea } from "@dougbot/ui";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useChannelRealtime, useStreams } from "@/realtime/context";
import { CrewSummary } from "./Crew";
import { type Role, roles, useWords } from "./words";

export function MissionPane({
  id,
  crewSettings,
  autoCrew,
  crew,
  consulted,
  crewEnabled,
  folderLabel,
  folder,
  agents,
  projectId,
  wait,
  reply,
  edit,
}: {
  id: string;
  crewSettings?: CookingCrewSetting[];
  autoCrew?: boolean;
  crew?: Role[];
  consulted?: Role[];
  crewEnabled?: boolean;
  folderLabel?: string;
  folder: string;
  agents: MissionEligibleAgent[];
  projectId: string;
  wait?: string;
  reply: string;
  edit: (v: string) => void;
}) {
  const { org } = useOrg(),
    mission = useMission(org.id, id);
  if (mission.isError) return <ErrorState error={mission.error} onRetry={() => void mission.refetch()} />;
  if (!mission.data) return <LoadingList count={3} />;
  return (
    <Detail
      m={mission.data}
      projectId={projectId}
      crewSettings={crewSettings}
      autoCrew={autoCrew}
      crew={crew}
      consulted={consulted}
      crewEnabled={crewEnabled}
      folderLabel={folderLabel}
      folder={folder}
      agents={agents}
      wait={wait}
      reply={reply}
      edit={edit}
    />
  );
}
function Detail({
  m,
  crewSettings,
  autoCrew,
  crew,
  consulted,
  crewEnabled,
  folderLabel,
  folder,
  agents,
  projectId,
  wait,
  reply,
  edit,
}: {
  m: Mission;
  crewSettings?: CookingCrewSetting[];
  autoCrew?: boolean;
  crew?: Role[];
  consulted?: Role[];
  crewEnabled?: boolean;
  folderLabel?: string;
  folder: string;
  agents: MissionEligibleAgent[];
  projectId: string;
  wait?: string;
  reply: string;
  edit: (v: string) => void;
}) {
  const { org, me } = useOrg(),
    w = useWords(),
    { t } = useTranslation();
  const control = useMissionControl(org.id),
    start = useStartCooking(org.id);
  const thread = useThreadMessages(org.id, m.channelId, m.threadId);
  const post = usePostMessage(org.id, m.channelId, { me: { id: me.user.id }, mentioned: () => [m.agentId] });
  useChannelRealtime(org.id, m.channelId, true);
  const run = useStreams(
    (st) =>
      Object.values(st.runs)
        .filter(
          (r) =>
            !r.provisional &&
            r.channelId === m.channelId &&
            r.threadId === m.threadId &&
            r.agentId === m.agentId &&
            ["thinking", "running", "waiting_approval", "queued"].includes(r.status),
        )
        .sort((a, b) => (b.lastEventAt ?? 0) - (a.lastEventAt ?? 0))[0],
  );
  const agent = agents.find((a) => a.agentId === m.agentId);
  const plan = m.plan.items.filter((i) => i.status !== "dropped");
  const [review, setReview] = useState<Mission | null>(null),
    [intern, setIntern] = useState(false);
  const eligible =
    m.canAct &&
    m.role === "owner" &&
    m.executor === "agent" &&
    m.repoDir === folder &&
    m.commandApproval === "always" &&
    !!m.machine?.online &&
    !m.needsComputer &&
    m.machine.executors.includes("agent") &&
    agent?.machine?.id === m.machine.id &&
    agent?.ready;
  const reason =
    wait || (!eligible ? w("blocked") : run || !plan.length || plan.length !== m.plan.total ? w("pending") : undefined);
  const action = m.status === "paused" ? "resume" : "pause";
  const messages = (thread.data ?? []).filter(
    (msg) => msg.body.trim() && msg.channelId === m.channelId && (msg.threadId === m.threadId || msg.id === m.threadId),
  );
  return (
    <>
      <div className="cook-body">
        <div className="cook-row">
          <strong>{m.title}</strong>
          <Link className="ac-link" to="/org/$orgId/threads/$threadId" params={{ orgId: org.id, threadId: m.threadId }}>
            {w("open")}
          </Link>
        </div>
        <span className="cook-note">
          {agent?.name} · {m.machine?.name ?? w("offline")} · {t(`missions.plan.after.${m.status}`)}
        </span>
        {(!!crew?.length || autoCrew) && (
          <CrewSummary settings={crewSettings} autoCrew={autoCrew} crew={crew ?? []} consulted={consulted} />
        )}
        {run && (
          <span role="status" className="cook-live" data-moving={run.status === "running" || run.status === "thinking"}>
            {w("live")} · {run.connector ?? run.tool ?? run.status}
          </span>
        )}
        <div className="cook-section">
          <strong>{w("plan")}</strong>
          {plan.length ? (
            <ol>
              {plan.map((i) => (
                <li key={i.id}>
                  {i.status === "done" ? "✓ " : ""}
                  {i.title}
                </li>
              ))}
            </ol>
          ) : (
            <span className="cook-note">{w("pending")}</span>
          )}
          {m.status === "proposed" && (
            <>
              <div>{reason || w("check")}</div>
              <div>
                <Button variant="primary" disabled={!!reason || start.isPending} onClick={() => setReview(m)}>
                  {w("review")}
                </Button>
              </div>
            </>
          )}
          {m.canAct && (m.status === "active" || m.status === "paused") && (
            <div className="cook-row">
              <Button size="sm" loading={control.isPending} onClick={() => control.mutate({ missionId: m.id, action })}>
                {w(action)}
              </Button>
              {m.status === "active" && eligible && (
                <Button size="sm" onClick={() => setIntern(true)}>
                  {w("intern")}
                </Button>
              )}
            </div>
          )}
          {control.isError && <ErrorState error={control.error} />}
        </div>
        {m.goal !== m.title && <div>{m.goal}</div>}
        {thread.isError ? (
          <ErrorState error={thread.error} onRetry={() => void thread.refetch()} />
        ) : (
          messages.length > 0 && (
            <div className="cook-section">
              <strong>{w("response")}</strong>
              {messages.slice(-12).map((msg) => (
                <div key={msg.id} className="cook-message">
                  {msg.body}
                </div>
              ))}
            </div>
          )
        )}
      </div>
      <div className="cook-dock">
        <Textarea
          rows={2}
          aria-label={w("reply")}
          placeholder={w("reply")}
          value={reply}
          onChange={(e) => edit(e.target.value)}
          maxLength={2000}
        />
        <div className="cook-row">
          {post.isError && <ErrorState error={post.error} />}
          <Button
            variant="primary"
            disabled={!reply.trim() || post.isPending || !m.canAct}
            onClick={() => {
              sendHelpers(post).send(reply.trim(), m.threadId);
              edit("");
            }}
          >
            {w("send")}
          </Button>
        </div>
      </div>
      {intern && m.status === "active" && eligible && <Intern id={m.id} close={() => setIntern(false)} />}
      {review && (
        <Dialog
          open
          title={w("review")}
          description={review.title}
          closeLabel={t("common.close")}
          onOpenChange={(open) => {
            if (!open && !start.isPending) setReview(null);
          }}
        >
          <DialogBody>
            <span>
              {agent?.name} · {review.machine?.name} · {folderLabel ?? review.repoDir}
            </span>
            {crewEnabled && (
              <CrewSummary settings={crewSettings} autoCrew={autoCrew} crew={crew ?? []} consulted={consulted} />
            )}
            <ol>
              {review.plan.items
                .filter((i) => i.status !== "dropped")
                .map((i) => (
                  <li key={i.id}>{i.title}</li>
                ))}
            </ol>
            <span>{w("check")}</span>
            <span>{reason || t("missions.cooking.effect")}</span>
            {start.isError && <ErrorState error={start.error} />}
          </DialogBody>
          <DialogFooter>
            <Button disabled={start.isPending} onClick={() => setReview(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              loading={start.isPending}
              disabled={
                !!reason ||
                start.isPending ||
                m.status !== "proposed" ||
                review.plan.version !== m.plan.version ||
                m.agentId !== review.agentId ||
                m.machine?.id !== review.machine?.id
              }
              variant="primary"
              onClick={() => {
                if (!review.machine) return;
                start.mutate(
                  {
                    missionId: review.id,
                    review: {
                      expectedRepoDir: review.repoDir,
                      projectId,
                      agentId: review.agentId,
                      machineId: review.machine.id,
                      executor: review.executor,
                      commandApproval: review.commandApproval,
                      title: review.title,
                      planVersion: review.plan.version,
                    },
                  },
                  { onSuccess: () => setReview(null) },
                );
              }}
            >
              {t("missions.cooking.start")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}

export function Intern({
  id,
  close,
  missions,
}: {
  id: string;
  close: () => void;
  missions?: { missionId: string; title: string }[];
}) {
  const [selected, select] = useState(id);
  const active = !!selected && (!missions || missions.some((m) => m.missionId === selected));
  const { org } = useOrg(),
    w = useWords(),
    { t } = useTranslation(),
    api = useApi();
  const [question, ask] = useState(""),
    [role, pick] = useState<Role>("frontend");
  const review = useMutation({
    mutationFn: () => api.missions.cookingIntern(org.id, selected, { specialty: role, question: question.trim() }),
    retry: false,
    gcTime: 0,
  });
  return (
    <Dialog
      open
      title={w("intern")}
      description={w("temporary")}
      closeLabel={t("common.close")}
      onOpenChange={(open) => {
        if (!open && !review.isPending) close();
      }}
    >
      <DialogBody>
        {review.data ? (
          <>
            <strong>
              {review.data.name} · {w("dismissed")}
            </strong>
            <div className="cook-message">{review.data.answer}</div>
          </>
        ) : (
          <>
            {missions &&
              (missions.length ? (
                <Field label={w("chooseMission")}>
                  <Select
                    disabled={review.isPending}
                    value={selected}
                    options={missions.map((m) => ({ value: m.missionId, label: m.title }))}
                    onValueChange={(v) => {
                      select(v);
                      ask("");
                      review.reset();
                    }}
                  />
                </Field>
              ) : (
                <span role="status">{w("noMission")}</span>
              ))}
            <Field label={w("role")}>
              <Select
                value={role}
                disabled={review.isPending}
                onValueChange={(value) => pick(value as Role)}
                options={(Object.keys(roles) as Role[]).map((key) => ({
                  value: key,
                  label: `${roles[key]} · ${w(key === "review" ? "reviewer" : key)}`,
                }))}
              />
            </Field>
            <Field label={w("instructions")}>
              <Textarea
                rows={4}
                maxLength={2000}
                value={question}
                disabled={review.isPending}
                onChange={(e) => ask(e.target.value)}
              />
            </Field>
            {review.isError && <ErrorState error={review.error} />}
          </>
        )}
      </DialogBody>
      <DialogFooter>
        <Button disabled={review.isPending} onClick={close}>
          {t("common.close")}
        </Button>
        {!review.data && (
          <Button
            loading={review.isPending}
            disabled={!active || !question.trim() || review.isPending}
            variant="primary"
            onClick={() => review.mutate()}
          >
            {w("ask")}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
