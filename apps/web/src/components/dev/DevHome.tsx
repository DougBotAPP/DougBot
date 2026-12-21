import { ApiError, useCreateMission, useGitHubRepos, useSettings } from "@dougbot/client";
import { devPicks, devPlaceOf, devRepoPicks, OTHER_PROJECT } from "@dougbot/client/dev";
import { errorText } from "@dougbot/client/lib/errors";
import { formatBytes } from "@dougbot/client/lib/files";
import { Alert, Button, Composer, ComposerFile, Icon, overLimit, Select } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { lazy, type ReactNode, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { MissionAiPicker } from "@/components/missions/MissionAiPicker";
import { CommandApprovalSelect } from "@/components/missions/MissionBits";
import { MissionHome, NoMissionLead, useMissionLead } from "@/components/missions/MissionLead";
import { useOrg } from "@/components/org-context";
import { useDictation } from "@/hooks/useDictation";
import { pickFiles, useDropAnywhere } from "@/hooks/usePickedFiles";
import { canRecordScreen, clock, useScreenRecorder } from "@/hooks/useScreenRecorder";
import { useTextLimit } from "@/hooks/useTextLimit";
import { useToast } from "@/lib/toast";
import { DevComputerTools } from "./DevComputerTools";
import { DevLinks } from "./DevLinks";
import { DevTeam } from "./DevTeam";
import { clearDevDraft, devDraft, useDevDraft } from "./draft";
import type { DevPlace } from "./place";
import "./dev-home.css";

const DevIssues = lazy(() => import("./DevIssues").then((m) => ({ default: m.DevIssues })));

/** The server's cap for one request. */
const FILES_MAX = 10;
/** The project's name goes with the goal where its folder isn't known: it keeps its room under the server's 2000. */
const GOAL_MAX = 1800;

/**
 * DEV's first screen (docs/adr/doug-0217-dev-area.md): a new request, already open. What to build, with files, prints
 * and a recording of the screen; the project, who leads and who programs; the team and what each delivers; and the
 * services the code goes through. The requests already made stay in the list beside it.
 */
export function DevHome({ place, focus }: { place: DevPlace; focus: boolean }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const navigate = useNavigate();
  const create = useCreateMission(org.id);
  const [draft, change] = useDevDraft(org.id);
  const limit = useTextLimit(GOAL_MAX);
  const box = useRef<HTMLTextAreaElement>(null);

  const missions = useMemo(() => [...place.active, ...place.ended], [place.active, place.ended]);
  const picks = useMemo(() => devPicks(missions), [missions]);
  // What GitHub reaches and no request touched yet: the first one has a project to choose too.
  const github = useGitHubRepos(org.id, true);
  const repos = useMemo(
    () => devRepoPicks(picks, github.data?.accounts.flatMap((a) => a.repositories) ?? []),
    [picks, github.data],
  );
  const projectId = draft.projectId ?? picks[0]?.id;
  const project = [...picks, ...repos].find((p) => p.id === projectId);
  const lead = useMissionLead({ open: true, agentId: draft.agentId ?? project?.agentId ?? "" });
  const { agent, machine } = lead;
  const team = draft.team.filter((m) => m.agentId !== agent?.id);
  // Who programs: picked among this lead's AIs, so another lead starts from its own.
  const ai = draft.ai && draft.ai.agentId === agent?.id ? draft.ai.input : null;

  const [sending, setSending] = useState<{ at: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The agent GitHub refused for want of access: who manages it gives it here, and the request goes on. */
  const [lacksGitHub, setLacksGitHub] = useState<string | null>(null);
  const [issues, setIssues] = useState(false);
  /** What went up already, by file and conversation: trying again sends nothing twice. */
  const uploaded = useRef(new Map<string, string>());

  const busy = sending !== null || create.isPending;
  const asksAccess = Boolean(agent && lacksGitHub === agent.id);
  const tooLong = overLimit(draft.goal, limit);

  useEffect(() => {
    if (focus) box.current?.focus({ preventScroll: true });
  }, [focus]);

  const add = (files: File[]) => {
    if (busy) return;
    const now = devDraft(org.id).files;
    const room = FILES_MAX - now.length;
    setError(files.length > room ? t("devArea.home.tooMany", { max: FILES_MAX }) : null);
    if (room > 0) change({ files: [...now, ...pickFiles(files.slice(0, room))] });
    box.current?.focus();
  };
  const screen = useScreenRecorder((file) => add([file]));
  const dropping = useDropAnywhere(add, busy);

  const settings = useSettings(org.id);
  const dictation = useDictation({
    orgId: org.id,
    channelId: lead.channelId,
    server: Boolean(lead.channelId && settings.data?.voiceAvailable && settings.data.voiceMessages),
    onText: (said) => {
      change({ goal: [devDraft(org.id).goal.trimEnd(), said].filter(Boolean).join(" ") });
      box.current?.focus();
    },
    onError: (message) => toast.show(message),
  });

  const submit = async (giveAccess = false) => {
    const goal = draft.goal.trim();
    if (!agent || !goal || tooLong || busy || screen.recording) return;
    setError(null);
    const on = devPlaceOf(project, { id: agent.id, machineId: agent.machine?.id });
    try {
      const channelId = await lead.where();
      const attachments: string[] = [];
      for (const [i, f] of draft.files.entries()) {
        const key = `${channelId}:${f.key}`;
        let id = uploaded.current.get(key);
        if (!id) {
          setSending({ at: i + 1, total: draft.files.length });
          id = (await api.artifacts.upload(org.id, f.file, { channelId })).id;
          uploaded.current.set(key, id);
        }
        attachments.push(id);
      }
      const mission = await create.mutateAsync({
        agentId: agent.id,
        goal: on && "named" in on ? `${goal}\n\n${t("devArea.inProject", { name: on.named })}` : goal,
        ...(on && "repo" in on ? { repo: on.repo, ...(giveAccess ? { giveAccess: true } : {}) } : {}),
        ...(on && "folder" in on ? { folder: on.folder } : {}),
        channelId,
        ...(lead.pickedApproval ? { commandApproval: lead.pickedApproval } : {}),
        ...(ai ? { ai } : {}),
        ...(team.length > 0 ? { team } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      clearDevDraft(org.id);
      toast.show(t("missions.new.created", { name: agent.name }));
      void navigate({ to: "/org/$orgId/dev", params: { orgId: org.id }, search: { m: mission.id } });
    } catch (e) {
      if (agent.canManage && e instanceof ApiError && e.code === "dev.github_no_access") setLacksGitHub(agent.id);
      else setError(errorText(t, e));
    } finally {
      setSending(null);
    }
  };

  const withRepo = [...picks, ...repos].filter((p) => p.name.includes("/"));
  const notice = tooLong ? (
    <p className="dev-home__note">{limit.over?.(draft.goal.length)}</p>
  ) : asksAccess && !busy ? (
    <div className="dev-home__note ac-actline">
      <span>{t("devArea.needsGitHub", { name: agent?.name ?? "" })}</span>
      <Button size="sm" variant="primary" onClick={() => void submit(true)}>
        {t("devArea.allowStart")}
      </Button>
    </div>
  ) : undefined;
  const status = sending
    ? sending.total > 1
      ? t("devArea.home.sendingOf", { at: sending.at, total: sending.total })
      : t("devArea.home.sending")
    : create.isPending && project && devPlaceOf(project, { id: agent?.id ?? "", machineId: machine?.id })
      ? t("devArea.bringing")
      : null;

  return (
    <div className="dev-home" data-dropping={dropping || undefined}>
      <div className="dev-home__in">
        <header className="dev-home__head">
          <h1>{t("devArea.home.title")}</h1>
          <p>{t("devArea.emptyText")}</p>
        </header>
        <div className="dev-home__ask">
          <Composer
            value={draft.goal}
            onChange={(goal) => change({ goal })}
            onSend={() => void submit(asksAccess)}
            label={t("devArea.goal")}
            placeholder={t("devArea.goalExample")}
            sendLabel={t("devArea.start")}
            sendText={t("devArea.start")}
            attachLabel={t("bugReport.attach")}
            onFiles={add}
            attachments={
              draft.files.length > 0
                ? draft.files.map((f) => (
                    <ComposerFile
                      key={f.key}
                      name={f.file.name}
                      icon={f.file.type.startsWith("video/") ? "video" : "file"}
                      preview={f.preview ?? undefined}
                      detail={formatBytes(i18n.language, f.file.size)}
                      status={busy ? "uploading" : "done"}
                      removeLabel={t("bugReport.remove", { name: f.file.name })}
                      onRemove={() => {
                        if (f.preview) URL.revokeObjectURL(f.preview);
                        change({ files: draft.files.filter((x) => x.key !== f.key) });
                      }}
                    />
                  ))
                : undefined
            }
            sendBlocked={busy || tooLong || screen.recording || !agent}
            disabled={busy}
            notice={notice}
            dictation={dictation}
            textareaRef={box}
          />
          <div className="dev-home__tools">
            {canRecordScreen() &&
              (screen.recording ? (
                <Button size="sm" variant="danger" icon="stop" onClick={screen.stop}>
                  {t("bugReport.stop", { time: clock(screen.seconds) })}
                </Button>
              ) : (
                <Button size="sm" variant="ghost" icon="video" disabled={busy} onClick={() => void screen.start()}>
                  {t("bugReport.record")}
                </Button>
              ))}
            {withRepo.length > 0 && agent && (
              <Button size="sm" variant="ghost" icon="issue" disabled={busy} onClick={() => setIssues(true)}>
                {t("devArea.home.issue")}
              </Button>
            )}
          </div>
          <p className="ac-visually-hidden" aria-live="polite">
            {status}
          </p>
          {status && (
            <p className="dev-home__status" aria-hidden="true">
              {status}
            </p>
          )}
          {screen.failed && <Alert>{t("bugReport.recordFailed")}</Alert>}
          {error && <Alert>{error}</Alert>}
        </div>

        {lead.none ? (
          <NoMissionLead lead={lead} />
        ) : (
          <>
            <fieldset className="dev-home__grid" disabled={busy}>
              {picks.length + repos.length > 0 && (
                <Pick label={t("devArea.project")}>
                  {(label) => (
                    <Select
                      aria-label={label}
                      value={projectId}
                      placeholder={t("devArea.pickProject")}
                      onValueChange={(id) => {
                        const who = picks.find((p) => p.id === id)?.agentId;
                        change({ projectId: id, ...(who ? { agentId: who } : {}) });
                      }}
                      options={[
                        ...picks.map((p) => ({ value: p.id, label: p.name })),
                        ...repos.map((p) => ({
                          value: p.id,
                          label: p.name,
                          // Told apart only from projects already worked on.
                          ...(picks.length > 0 ? { group: "GitHub" } : {}),
                        })),
                        { value: OTHER_PROJECT, label: t("devArea.otherProject") },
                      ]}
                    />
                  )}
                </Pick>
              )}
              <Pick label={t("devArea.lead")}>
                {(label) => (
                  <Select
                    aria-label={label}
                    value={agent?.id}
                    onValueChange={(agentId) => change({ agentId })}
                    placeholder={lead.pending ? "…" : undefined}
                    options={lead.options}
                  />
                )}
              </Pick>
              {agent && (
                <Pick label={t("missions.new.who")}>
                  {() => (
                    <MissionAiPicker
                      agent={agent}
                      draft={ai}
                      disabled={busy}
                      onChange={(next) => change({ ai: { agentId: agent.id, input: next } })}
                    />
                  )}
                </Pick>
              )}
              <Pick label={t("missions.commandApproval.label")}>
                {() => <CommandApprovalSelect value={lead.approval} onChange={lead.setApproval} />}
              </Pick>
              {lead.homes.length > 0 && <MissionHome lead={lead} />}
            </fieldset>
            {machine && !machine.online && (
              <p className="dev-home__offline ac-iconline">
                <Icon name="computer" size={14} />
                <span>{t("missions.new.offline", { name: machine.name })}</span>
              </p>
            )}
            <DevTeam
              leadId={agent?.id}
              team={team}
              hasRecording={draft.files.some((f) => f.file.type.startsWith("video/"))}
              onChange={(next) => change({ team: next })}
            />
          </>
        )}
        <DevLinks />
        <DevComputerTools key={agent?.id ?? "none"} agentId={agent?.id} />
      </div>
      {dropping && (
        <div className="dev-home__drop" aria-hidden="true">
          <Icon name="image" size={20} />
          <b>{t("devArea.home.drop")}</b>
        </div>
      )}
      {issues && agent && (
        <Suspense fallback={null}>
          <DevIssues
            repos={withRepo.map((p) => ({ repo: p.name, agentId: p.agentId || agent.id }))}
            first={project?.name}
            onClose={() => setIssues(false)}
            onPick={(picked) => {
              setIssues(false);
              const of = withRepo.find((p) => p.name === picked.repo);
              change({ goal: picked.goal, agentId: picked.agentId, ...(of ? { projectId: of.id } : {}) });
              box.current?.focus();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

function Pick({ label, children }: { label: string; children: (label: string) => ReactNode }) {
  return (
    <div className="ac-field">
      <span className="ac-field__label">{label}</span>
      {children(label)}
    </div>
  );
}
