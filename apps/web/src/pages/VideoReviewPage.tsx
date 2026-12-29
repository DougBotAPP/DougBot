import {
  filterReviews,
  firstTab,
  foldersByClient,
  mixedIn,
  type ReviewScene,
  type ReviewWho,
  reviewTabsByWho,
  teamPeople,
  useAddReviewNote,
  useAddVoiceReviewNote,
  useApproveManyReviews,
  useDecideVideoReview,
  useDeleteReviewNote,
  useVideoReview,
  useVideoReviews,
  type VideoReview,
  type VideoReviewNote,
  type VideoReviewNoteKind,
  type VideoReviewSummary,
  voiceFailure,
} from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { relativeTime } from "@dougbot/client/lib/format";
import { useCommentSteps } from "@dougbot/client/lib/review-comments";
import { shownName } from "@dougbot/client/lib/shown-name";
import { showsAdvanced } from "@dougbot/client/lib/simple-mode";
import {
  Button,
  Checkbox,
  Chip,
  type ChipTone,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  Icon,
  PageHeader,
  Segmented,
  Select,
  Spinner,
  Tabs,
  Tip,
  Toolbar,
} from "@dougbot/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AgentAvatar, PersonAvatar } from "@/components/AgentAvatar";
import { DesignReviewBody } from "@/components/design-review/DesignReview";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { carries, dropped, linksIn, NoteAttachments, useAttachments } from "@/components/video-review/Attachments";
import { ChangesBox } from "@/components/video-review/ChangesBox";
import { CommentSteps } from "@/components/video-review/CommentSteps";
import { keepWatched, usePlaybackPosition, watchedAt } from "@/components/video-review/playback";
import { ReviewComparison } from "@/components/video-review/ReviewComparison";
import { ReviewLog, roundLine, useWhen, WhatsAppNotice } from "@/components/video-review/ReviewRounds";
import { useNoteRecorder } from "@/components/video-review/recorder";
import { SendNextVersion, SendWorkDialog } from "@/components/video-review/SendWork";
import { SceneEdit, Storyboard, sceneName } from "@/components/video-review/Storyboard";
import { TemplateGalleryDialog } from "@/components/video-review/TemplateGalleryDialog";
import { TimelineStudio } from "@/components/video-review/TimelineStudio";
import { useStoryboard } from "@/components/video-review/useStoryboard";
import { frameCode, type ReviewWords, timecode, useReviewWords } from "@/components/video-review/words";
import { Recut } from "@/components/video-studio/Recut";
import { useToast } from "@/lib/toast";
import {
  cursorLabel,
  type FrameBox,
  FrameMark,
  type FrameSpot,
  frameBoxOf,
  pointOnFrame,
  useFrameSelection,
} from "../components/video-review/FrameMark";
import { ReviewHome, type ReviewPart } from "./ReviewHome";
import "./video-review.css";

/*
 * Video review (docs/adr/doug-0007-video-review.md): the videos agents sent for review, and one video's player with
 * notes pinned to a point or a stretch, typed or said, then "Aprovar" or "Pedir ajustes". The player works like an
 * editor's: space plays, J/K/L change the speed, the arrows step a frame (with Shift a second), a click on the picture
 * opens a note right there. On a phone the same tap opens the note; the buttons under the picture do the rest. A photo,
 * a clip or a link dropped on the picture opens a note at that point carrying it, for the editor to put in.
 *
 * Simple by default (doug-0012, addendum 2026-11-27 "the client's view"): two actions, Aprovar and Pedir mudanças, and
 * one box for what changes (typed, said, with a photo, a clip or a link), opened by that button or by a tap on the
 * picture at that second. The editor's tools (frames, speed, HD, marks, versions, the keys' line) show with Modo Dev
 * (`showsAdvanced`) or this page's own "Ferramentas"; the keys work either way.
 */

const TONE: Record<VideoReviewSummary["status"], ChipTone> = {
  in_review: "waiting",
  changes: "neutral",
  approved: "done",
  archived: "neutral",
};
const ICON = { in_review: "eye", changes: "edit", approved: "check", archived: "archiveBox" } as const;
const RATES = [0.5, 1, 1.5, 2] as const;
/** Until the video says otherwise (`useFrameRate`): what the agents render shorts at. */
const DEFAULT_FPS = 25;

export function StatusChip({ status, w }: { status: VideoReviewSummary["status"]; w: ReviewWords }) {
  return (
    <Chip tone={TONE[status]} icon={ICON[status]}>
      {w.status[status]}
    </Chip>
  );
}

/** Both shells keep the complete library one click from the personal queue. */
export function VideoReviewsPage({ view, part }: { view?: "list"; part?: ReviewPart }) {
  const { org, me } = useOrg();
  return view === "list" ? <ReviewList /> : <ReviewHome key={`${org.id}:${me.user.id}:${part}`} part={part} />;
}

const VIEW_KEY = "dougbot.review.view";
const FOLDERS_KEY = "dougbot.review.folders";

function ReviewList() {
  const { org, me } = useOrg();
  const when = useWhen();
  const w = useReviewWords();
  const { t, i18n } = useTranslation();
  const api = useApi();
  const reviews = useVideoReviews(org.id);
  const all = reviews.data ?? [];
  // By who made it (docs/adr/doug-0015-team-work-review.md): the agents' work, the team's, and what was asked of me.
  const tabs = useMemo(() => reviewTabsByWho(all, me.user.id), [all, me.user.id]);
  const [who, setWho] = useState<ReviewWho>("agents");
  const picked = useRef(false);
  useEffect(() => {
    if (picked.current || !reviews.isSuccess) return;
    picked.current = true;
    setWho(firstTab(tabs));
  }, [reviews.isSuccess, tabs]);
  const [person, setPerson] = useState("all");
  const [medium, setMedium] = useState<"all" | "video" | "design">("all");
  const [filter, setFilter] = useState<"open" | "all">("open");
  // List or big icons, like Finder; kept for next time.
  const [view, setViewNow] = useState<"list" | "icons">(() =>
    localStorage.getItem(VIEW_KEY) === "icons" ? "icons" : "list",
  );
  const setView = (next: "list" | "icons") => {
    setViewNow(next);
    localStorage.setItem(VIEW_KEY, next);
  };
  // One folder per client (on by default), each open or closed; kept for next time.
  const [byClient, setByClientNow] = useState(() => localStorage.getItem(FOLDERS_KEY) !== "off");
  const setByClient = (next: boolean) => {
    setByClientNow(next);
    localStorage.setItem(FOLDERS_KEY, next ? "on" : "off");
  };
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  // Selecting: tick several and approve them at once, without opening each (the client then approves at the portal).
  const [picking, setPicking] = useState(false);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const approveMany = useApproveManyReviews(org.id);
  const toast = useToast();
  const people = useMemo(() => teamPeople(all, me.user.id), [all, me.user.id]);
  const shownPerson = who === "team" && people.some((p) => p.id === person) ? person : null;
  // Vídeos or Peças, only where this tab holds both.
  const mixed = mixedIn(all, who, me.user.id);
  const list = useMemo(
    () => filterReviews(all, { who, person: shownPerson, medium: mixed ? medium : "all", status: filter }, me.user.id),
    [all, who, shownPerson, mixed, medium, filter, me.user.id],
  );
  const open = filterReviews(all, { who, person: shownPerson, medium: "all", status: "open" }, me.user.id).length;
  const [sending, setSending] = useState(false);
  const [showStyles, setShowStyles] = useState(false);
  // A task that asked for several videos (doug-0012 §13) shows them together, under the task, in their order.
  // What can be approved from here: what is still waiting, and only what is on screen.
  const pickable = (r: VideoReviewSummary) => r.status !== "approved";
  const shownIds = useMemo(() => new Set(list.filter((r) => r.status !== "approved").map((r) => r.id)), [list]);
  const chosen = useMemo(() => [...ticked].filter((id) => shownIds.has(id)), [ticked, shownIds]);
  const toggle = (ids: readonly string[], on: boolean) =>
    setTicked((cur) => {
      const next = new Set(cur);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  const stopPicking = () => {
    setPicking(false);
    setTicked(new Set());
  };
  const approveChosen = () =>
    approveMany.mutate(chosen, {
      onSuccess: ({ ok, failed }) => {
        setConfirming(false);
        stopPicking();
        if (failed > 0) toast.show(w.team.pick.partly(ok, failed), "error");
        else toast.show(w.team.pick.done(ok), "success");
      },
      onError: (e) => {
        setConfirming(false);
        toast.show(errorText(t, e, i18n.language), "error");
      },
    });
  const row = (r: VideoReviewSummary, inTask: boolean) => {
    const className = `${view === "icons" ? "vr-row vr-row--icon" : "vr-row"}${picking ? " vr-row--pick" : ""}`;
    const body = rowBody(r, inTask);
    if (!picking)
      return (
        <Link to="/org/$orgId/review/$reviewId" params={{ orgId: org.id, reviewId: r.id }} className={className}>
          {body}
        </Link>
      );
    const on = ticked.has(r.id);
    return (
      <button
        type="button"
        className={`${className}${on ? " vr-row--ticked" : ""}`}
        aria-pressed={on}
        disabled={!pickable(r)}
        onClick={() => toggle([r.id], !on)}
      >
        <span className="vr-row__tick" aria-hidden="true">
          {on && <Icon name="check" />}
        </span>
        {body}
      </button>
    );
  };
  const rowBody = (r: VideoReviewSummary, inTask: boolean) => (
    <>
      {r.medium === "design" && r.cover ? (
        <img
          className="vr-row__cover"
          src={
            api.videoReviews?.pageUrl?.(org.id, r.id, r.coverVersion ?? r.version, 1, { w: 320 }) ??
            api.artifacts.pictureUrl(org.id, r.cover, { size: "tile" })
          }
          alt=""
          loading="lazy"
        />
      ) : r.agent ? (
        <AgentAvatar agentId={r.agent.id} size="sm" name={shownName(r.agent.name)} />
      ) : r.sender ? (
        <PersonAvatar id={r.sender.id} size="sm" name={r.sender.name} />
      ) : (
        <Icon name={r.medium === "design" ? "image" : "video"} />
      )}
      <span className="vr-row__words">
        <span className="vr-row__title">{inTask && r.taskPart ? w.editor.part(r.taskPart) : r.title}</span>
        <span className="vr-row__meta">
          {[
            r.film && `${r.film.title} · ${w.studio.part} ${r.film.part}`,
            inTask ? "" : r.client,
            w.version(r.version),
            inTask ? "" : r.agent ? w.by(shownName(r.agent.name)) : r.sender ? w.editor.sentBy(r.sender.name) : "",
            r.openNotes > 0 ? w.notesOpen(r.openNotes) : "",
            roundLine(r.round, w.editor, when),
            relativeTime(t, i18n.language, r.updatedAt),
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </span>
      {r.sender?.id === me.user.id && r.status === "changes" ? (
        <Chip tone="waiting" icon="edit">
          {w.editor.toDo}
        </Chip>
      ) : (
        <StatusChip status={r.status} w={w} />
      )}
    </>
  );

  // The task groups of a set of rows, as the list shows them.
  const rowsOf = (rows: VideoReviewSummary[]) =>
    tasksTogether(rows).map((g) =>
      g.rows.length === 1 && g.rows[0] ? (
        <li key={g.rows[0].id}>{row(g.rows[0], false)}</li>
      ) : (
        <li key={g.key} className="vr-task">
          <TaskHead rows={g.rows} all={reviews.data ?? []} />
          <ul className="vr-list vr-task__videos">
            {g.rows.map((r) => (
              <li key={r.id}>{row(r, true)}</li>
            ))}
          </ul>
        </li>
      ),
    );

  return (
    <div className="page page--full vr-page">
      <Link to="/org/$orgId/review" params={{ orgId: org.id }} className="ac-back">
        <Icon name="chevronLeft" />
        {t("reviewHome.backToReview")}
      </Link>
      <PageHeader
        title={w.title}
        meta={w.meta}
        actions={
          <>
            <Button size="sm" variant="ghost" icon="sparkle" onClick={() => setShowStyles(true)}>
              {w.templates.button}
            </Button>
            <Button variant="primary" size="sm" icon="upload" onClick={() => setSending(true)}>
              {w.team.send}
            </Button>
          </>
        }
      />
      <div className="tabs-bar">
        <Tabs
          value={who}
          onValueChange={setWho}
          label={w.title}
          items={tabs.map((tab) => ({ value: tab.key, label: w.team.tabs[tab.key], count: tab.waiting || undefined }))}
        >
          {null}
        </Tabs>
      </div>
      <Toolbar label={w.title}>
        {who === "team" && people.length > 0 && (
          <Select
            size="sm"
            aria-label={w.team.tabs.team}
            value={shownPerson ?? "all"}
            onValueChange={setPerson}
            options={[
              { value: "all", label: w.team.everyone },
              ...people.map((p) => ({
                value: p.id,
                label: p.waiting > 0 ? `${p.name} · ${p.waiting}` : p.name,
                leading: <PersonAvatar id={p.id} size="xs" name={p.name} />,
              })),
            ]}
          />
        )}
        {mixed && (
          <Segmented
            label={w.team.kindLabel}
            size="sm"
            value={medium}
            onValueChange={setMedium}
            options={[
              { value: "all", label: w.team.medium.all },
              { value: "video", label: w.team.medium.video },
              { value: "design", label: w.team.medium.design },
            ]}
          />
        )}
        <Segmented
          label={w.team.view.label}
          size="sm"
          value={view}
          onValueChange={setView}
          options={[
            { value: "icons", label: <Icon name="grid" label={w.team.view.icons} />, title: w.team.view.icons },
            { value: "list", label: <Icon name="list" label={w.team.view.list} />, title: w.team.view.list },
          ]}
        />
        <Segmented
          label={w.team.folders.label}
          size="sm"
          value={byClient ? "on" : "off"}
          onValueChange={(v) => setByClient(v === "on")}
          options={[
            { value: "on", label: w.team.folders.on },
            { value: "off", label: w.team.folders.off },
          ]}
        />
        <Segmented
          label={w.title}
          size="sm"
          value={filter}
          onValueChange={setFilter}
          options={[
            { value: "open", label: who === "mine" ? w.editor.toDo : w.filters.open, count: open },
            { value: "all", label: w.filters.all },
          ]}
        />
        <Button
          size="sm"
          variant="ghost"
          icon={picking ? "close" : "check"}
          onClick={() => (picking ? stopPicking() : setPicking(true))}
          disabled={!picking && shownIds.size === 0}
          aria-pressed={picking}
        >
          {picking ? w.team.pick.stop : w.team.pick.start}
        </Button>
      </Toolbar>
      {picking && (
        <section className="vr-pickbar" aria-label={w.team.pick.start}>
          <span>{w.team.pick.count(chosen.length)}</span>
          <Button
            size="sm"
            variant="primary"
            icon="check"
            disabled={chosen.length === 0}
            onClick={() => setConfirming(true)}
          >
            {w.team.pick.approve}
          </Button>
        </section>
      )}
      {confirming && (
        <Dialog
          open
          onOpenChange={(o) => !o && !approveMany.isPending && setConfirming(false)}
          title={w.team.pick.approveTitle(chosen.length)}
          closeLabel={t("common.close")}
          width={440}
        >
          <DialogBody>{w.team.pick.approveText}</DialogBody>
          <DialogFooter>
            <Button type="button" onClick={() => setConfirming(false)} disabled={approveMany.isPending}>
              {w.team.cancel}
            </Button>
            <Button variant="primary" icon="check" loading={approveMany.isPending} onClick={approveChosen}>
              {w.approve}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
      {shownPerson && (
        <WhatsAppNotice person={people.find((p) => p.id === shownPerson) ?? { id: shownPerson, name: "" }} />
      )}
      {sending && <SendWorkDialog onClose={() => setSending(false)} />}
      <TemplateGalleryDialog open={showStyles} onClose={() => setShowStyles(false)} />
      {reviews.isError && <ErrorState error={reviews.error} onRetry={() => void reviews.refetch()} />}
      {reviews.isPending && <Spinner />}
      {reviews.isSuccess && list.length === 0 && (
        <EmptyState
          size="page"
          agent
          mood="deal"
          title={who === "mine" ? w.team.emptyMine : who === "team" ? w.team.emptyTeam : w.team.emptyAgents}
          actions={
            who === "team" ? (
              <Button variant="primary" icon="upload" onClick={() => setSending(true)}>
                {w.team.send}
              </Button>
            ) : undefined
          }
        >
          {who === "mine" ? w.team.emptyMineText : who === "team" ? w.team.emptyTeamText : w.team.emptyAgentsText}
        </EmptyState>
      )}
      {list.length > 0 && !byClient && (
        <ul className={view === "icons" ? "vr-list vr-list--icons" : "vr-list"}>{rowsOf(list)}</ul>
      )}
      {list.length > 0 && byClient && (
        <div className="vr-folders">
          {foldersByClient(list).map((f) => {
            const name = f.client || w.team.folders.noClient;
            const key = f.client || "\u0000";
            const isClosed = closed.has(key) && !picking;
            const ids = f.rows.filter(pickable).map((r) => r.id);
            const all = ids.length > 0 && ids.every((id) => ticked.has(id));
            const some = ids.some((id) => ticked.has(id));
            return (
              <section key={key} className="vr-folder" aria-label={name}>
                <header className="vr-folder__head">
                  {picking && ids.length > 0 && (
                    <Checkbox
                      checked={all ? true : some ? "indeterminate" : false}
                      onCheckedChange={(on) => toggle(ids, on)}
                      aria-label={w.team.pick.all(name)}
                    />
                  )}
                  <button
                    type="button"
                    className="vr-folder__toggle"
                    aria-expanded={!isClosed}
                    title={isClosed ? w.team.folders.open : w.team.folders.close}
                    onClick={() =>
                      setClosed((cur) => {
                        const next = new Set(cur);
                        if (next.has(key)) next.delete(key);
                        else next.add(key);
                        return next;
                      })
                    }
                  >
                    <Icon name={isClosed ? "chevronRight" : "chevronDown"} />
                    <Icon name="folder" />
                    <span className="vr-folder__name">{name}</span>
                    <span className="vr-folder__count">{f.rows.length}</span>
                  </button>
                </header>
                {!isClosed && (
                  <ul className={view === "icons" ? "vr-list vr-list--icons" : "vr-list"}>{rowsOf(f.rows)}</ul>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * The list in groups: the videos of one task together (two or more of it in the list), where the first of them stands,
 * in the task's order; anything else alone.
 */
function tasksTogether(list: VideoReviewSummary[]) {
  const shown = new Map<string, number>();
  // Only a task's videos are its parts (doug-0012 §13); a design piece sent for a task stands alone.
  const part = (r: VideoReviewSummary) => (r.medium === "video" ? r.taskId : null);
  for (const r of list) {
    const task = part(r);
    if (task) shown.set(task, (shown.get(task) ?? 0) + 1);
  }
  const groups: { key: string; rows: VideoReviewSummary[] }[] = [];
  const at = new Map<string, { key: string; rows: VideoReviewSummary[] }>();
  for (const r of list) {
    const task = part(r);
    if (task && (shown.get(task) ?? 0) > 1) {
      const group = at.get(task);
      if (group) group.rows.push(r);
      else {
        const made = { key: `task:${task}`, rows: [r] };
        at.set(task, made);
        groups.push(made);
      }
    } else groups.push({ key: r.id, rows: [r] });
  }
  for (const g of groups) g.rows.sort((a, b) => (a.taskPart ?? 1) - (b.taskPart ?? 1));
  return groups;
}

/** A task's line over its videos: which task, whose, how many videos it has and how many are approved. */
function TaskHead({ rows, all }: { rows: VideoReviewSummary[]; all: VideoReviewSummary[] }) {
  const { org } = useOrg();
  const w = useReviewWords();
  const first = rows[0];
  if (!first) return null;
  const videos = all.filter((r) => r.medium === "video" && r.taskId === first.taskId);
  const approved = videos.filter((r) => r.status === "approved").length;
  const title = first.taskTitle ?? first.title;
  return (
    <div className="vr-task__head">
      <span className="vr-task__title">
        {first.taskNumber ? (
          <Link
            to="/org/$orgId/issues/$number"
            params={{ orgId: org.id, number: String(first.taskNumber) }}
            className="ac-link"
          >
            {w.editor.taskGroup(first.taskNumber, title)}
          </Link>
        ) : (
          title
        )}
      </span>
      <span className="vr-row__meta">
        {[
          first.client,
          first.sender ? w.editor.sentBy(first.sender.name) : "",
          w.editor.videos(videos.length),
          w.editor.partsApproved(approved, videos.length),
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
    </div>
  );
}

/** On a video of a task with several: the task's other videos, one click away, each with where it stands. */
function TaskParts({ review }: { review: VideoReview }) {
  const { org } = useOrg();
  const w = useReviewWords();
  const reviews = useVideoReviews(org.id);
  const parts = (reviews.data ?? [])
    .filter((r) => review.taskId && r.taskId === review.taskId)
    .sort((a, b) => (a.taskPart ?? 1) - (b.taskPart ?? 1));
  if (parts.length < 2) return null;
  return (
    <nav className="vr-parts" aria-label={w.editor.videosOfTask}>
      <span className="small muted">{w.editor.videosOfTask}</span>
      {parts.map((r) => (
        <Link
          key={r.id}
          to="/org/$orgId/review/$reviewId"
          params={{ orgId: org.id, reviewId: r.id }}
          className="vr-parts__one"
          data-status={r.status}
          aria-current={r.id === review.id ? "page" : undefined}
          title={`${w.editor.part(r.taskPart ?? 1)} · ${w.status[r.status]}`}
        >
          {r.status === "approved" ? (
            <Icon name="check" size={14} />
          ) : r.status === "changes" ? (
            <Icon name="edit" size={14} />
          ) : null}
          {r.taskPart ?? 1}
        </Link>
      ))}
    </nav>
  );
}

/**
 * The video's frame rate, read off the frames it shows while playing (`requestVideoFrameCallback`): the smallest step
 * between two frames' media times. Until then, and where the browser can't tell, `DEFAULT_FPS`.
 */
function useFrameRate(video: HTMLVideoElement | null) {
  const [fps, setFps] = useState(DEFAULT_FPS);
  useEffect(() => {
    if (!video || !("requestVideoFrameCallback" in video)) return;
    let last = -1;
    let best = Number.POSITIVE_INFINITY;
    let seen = 0;
    let handle = 0;
    const tick = (_now: number, meta: { mediaTime: number }) => {
      if (last >= 0) {
        const step = meta.mediaTime - last;
        if (step > 0.005 && step < best) best = step;
        seen += 1;
        if (seen >= 12 && Number.isFinite(best)) {
          setFps(Math.min(120, Math.max(12, Math.round(1 / best))));
          return;
        }
      }
      last = meta.mediaTime;
      handle = video.requestVideoFrameCallback(tick);
    };
    handle = video.requestVideoFrameCallback(tick);
    return () => video.cancelVideoFrameCallback(handle);
  }, [video]);
  return fps;
}

/** An optional point or area on the video, independent of the time range and the words in the box. */
interface Draft extends FrameSpot {
  atMs: number;
  endMs: number | null;
  kind: VideoReviewNoteKind | null;
  /** Playing on to the stretch's end: the box steps aside until it is marked. */
  marking: boolean;
}

const VOLUME_KEY = "vr-volume";
function savedVolume(): number {
  try {
    const v = Number(localStorage.getItem(VOLUME_KEY));
    return Number.isFinite(v) && v >= 0 && v <= 1 && localStorage.getItem(VOLUME_KEY) !== null ? v : 1;
  } catch {
    return 1;
  }
}

const TOOLS_KEY = "vr-tools";
function savedTools(): boolean {
  try {
    return localStorage.getItem(TOOLS_KEY) === "1";
  } catch {
    return false;
  }
}

function where(atMs: number | null, endMs: number | null, w: ReviewWords) {
  if (atMs === null) return w.whole;
  return endMs !== null ? `${timecode(atMs)}–${timecode(endMs)}` : timecode(atMs);
}

function NoteRow({
  note,
  w,
  sentTo,
  mine,
  active,
  onSeek,
  onRemove,
}: {
  note: VideoReviewNote;
  w: ReviewWords;
  /** "Enviada ao Diego" for a person's review; absent: to the agent. */
  sentTo?: string;
  mine: boolean;
  active: boolean;
  onSeek: () => void;
  onRemove: () => void;
}) {
  return (
    <li className="vr-note" data-sent={note.sent || undefined} data-active={active || undefined}>
      {note.atMs === null ? (
        <span className="vr-note__time vr-note__time--whole">{w.whole}</span>
      ) : (
        <button type="button" className="vr-note__time" onClick={onSeek}>
          {where(note.atMs, note.endMs, w)}
        </button>
      )}
      <span className="vr-note__words">
        {note.kind && <span className="vr-note__kind">{w.kinds[note.kind]}</span>}
        {note.body && <span className="vr-note__body">{note.body}</span>}
        <NoteAttachments items={note.attachments} w={w} />
        <span className="vr-note__meta">
          {[
            note.author?.name,
            note.voice ? w.voice : "",
            // The client's notes come from the portal; the others went to whoever makes the next version.
            note.fromClient ? w.editor.fromPortal : note.sent ? (sentTo ?? w.sent) : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </span>
      {mine && !note.sent && (
        <Button variant="ghost" size="sm" icon="trash" iconOnly aria-label={w.remove} onClick={onRemove} />
      )}
    </li>
  );
}

/** Under the picture: a bar to scrub, with each note as a tick (a point) or a band (a stretch). */
function Scrubber({
  scenes,
  nowMs,
  duration,
  notes,
  draft,
  onSeek,
  w,
}: {
  scenes: ReviewScene[];
  nowMs: number;
  duration: number;
  notes: VideoReviewNote[];
  draft: Draft | null;
  onSeek: (ms: number) => void;
  w: ReviewWords;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const pct = (ms: number) => `${duration > 0 ? Math.min(100, Math.max(0, (ms / duration) * 100)) : 0}%`;
  // Reserve room for the playhead. Hundreds of full-height divisions would hide the progress bar on a phone.
  const cuts = useMemo(() => scenes.slice(1).filter((_, i) => (i + 1) % Math.ceil(scenes.length / 30) === 0), [scenes]);
  const msAt = (clientX: number) => {
    const box = bar.current?.getBoundingClientRect();
    if (!box || box.width === 0) return 0;
    return Math.round(Math.min(1, Math.max(0, (clientX - box.left) / box.width)) * duration);
  };
  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    onSeek(msAt(e.clientX));
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) onSeek(msAt(e.clientX));
  };
  return (
    <div
      ref={bar}
      className="vr-scrub"
      role="slider"
      tabIndex={0}
      aria-label={w.scrub}
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(nowMs)}
      aria-valuetext={`${timecode(nowMs)} / ${timecode(duration)}`}
      onPointerDown={down}
      onPointerMove={move}
      onKeyDown={(e) => {
        const stepMs = e.shiftKey ? 5000 : 1000;
        let next: number | null = null;
        if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = nowMs - stepMs;
        else if (e.key === "ArrowRight" || e.key === "ArrowUp") next = nowMs + stepMs;
        else if (e.key === "PageDown") next = nowMs - 10000;
        else if (e.key === "PageUp") next = nowMs + 10000;
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = duration;
        if (next === null) return;
        e.preventDefault();
        e.stopPropagation();
        onSeek(next);
      }}
    >
      <div className="vr-scrub__track">
        <div className="vr-scrub__done" style={{ width: pct(nowMs) }} />
        {cuts.map((scene) => (
          <span key={scene.startMs} className="vr-scrub__cut" style={{ insetInlineStart: pct(scene.startMs) }} />
        ))}
        {notes
          .filter((n) => n.atMs !== null)
          .map((n) =>
            n.endMs !== null ? (
              <span
                key={n.id}
                className="vr-scrub__band"
                data-sent={n.sent || undefined}
                style={{ insetInlineStart: pct(n.atMs ?? 0), width: `calc(${pct(n.endMs)} - ${pct(n.atMs ?? 0)})` }}
              />
            ) : (
              <span
                key={n.id}
                className="vr-scrub__tick"
                data-sent={n.sent || undefined}
                style={{ insetInlineStart: pct(n.atMs ?? 0) }}
              />
            ),
          )}
        {draft && (
          <span
            className="vr-scrub__band vr-scrub__band--draft"
            style={{
              insetInlineStart: pct(draft.atMs),
              width: `calc(${pct(draft.endMs ?? (draft.marking ? Math.max(draft.atMs, nowMs) : draft.atMs))} - ${pct(draft.atMs)})`,
            }}
          />
        )}
      </div>
      <div className="vr-scrub__head" style={{ insetInlineStart: pct(nowMs) }} />
    </div>
  );
}

function ReviewBody({
  review,
  w,
  player,
  onDraft,
  studio,
  project,
}: {
  studio: boolean;
  project?: string;
  review: VideoReview;
  w: ReviewWords;
  player: React.RefObject<string | null>;
  onDraft: (open: boolean) => void;
}) {
  const s = w.studio;
  const [approving, setApproving] = useState<number | null>(null);
  const [full, setFull] = useState(false);
  const [playFailed, setPlayFailed] = useState(false);
  useEffect(() => {
    const sync = () => setFull(document.fullscreenElement === document.documentElement);
    sync();
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);
  const { org, me } = useOrg();
  const api = useApi();
  const toast = useToast();
  const { t, i18n } = useTranslation();
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const bindVideo = useCallback((el: HTMLVideoElement | null) => {
    video.current = el;
    setVideoEl(el);
  }, []);
  const [version, setVersion] = useState(review.version);
  const [nowMs, setNowMs] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState<number>(1);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [frame, setFrame] = useState<FrameBox | null>(null);
  const [volume, setVolumeState] = useState(savedVolume);
  const [muted, setMuted] = useState(false);
  const [draftText, setDraftText] = useState("");
  /** The one box for what changes is open: at `draft`'s point, or about the whole video when there is no draft. */
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    onDraft(asking);
    return () => onDraft(false);
  }, [asking, onDraft]);
  /** "Enviar mudanças" with words in the box: its note is being kept, and the changes go right after. */
  const [saveThenSend, setSaveThenSend] = useState(false);
  const [dropping, setDropping] = useState(false);
  const draftFiles = useAttachments(review);
  // The editor's tools: Modo Dev shows them always; anyone else turns them on here, kept for this browser.
  const [toolsWanted, setToolsWanted] = useState(savedTools);
  const tools = showsAdvanced(org) || toolsWanted;
  const toggleTools = () => {
    const next = !toolsWanted;
    setToolsWanted(next);
    try {
      localStorage.setItem(TOOLS_KEY, next ? "1" : "0");
    } catch {
      // A browser that keeps nothing: the choice lasts this page.
    }
  };
  const addNote = useAddReviewNote(org.id, review.id);
  const addVoice = useAddVoiceReviewNote(org.id, review.id);
  const removeNote = useDeleteReviewNote(org.id, review.id);
  // Who gets the decision: the agent that made it, or the person who sent it from a task (doug-0012).
  const maker = review.agent ?? review.sender ?? null;
  const decide = useDecideVideoReview(org.id, review.id);

  // A new version arrived while the page was open: show it.
  const latest = review.version;

  const shown = review.versions.find((v) => v.version === version) ?? review.versions.at(-1);
  // The light copy plays unless the person asks for the original (HD); switching keeps the place.
  const [hd, setHd] = useState(false);
  const resumeAt = useRef<number | null>(null);
  // The original plays at once while the light copy is made, read a part at a time (doug-0012, addendum 2026-11-27).
  // Once it played, it keeps playing for this visit when the copy lands (`held`): the picture never jumps. Only an
  // original this browser can't decode (ProRes) waits for the copy (`undecodable`), which loads by itself when the
  // review, read again every few seconds, says it's ready.
  const [held, setHeld] = useState<string | null>(null);
  const [undecodable, setUndecodable] = useState<string | null>(null);
  const original = !shown?.light || ((hd || held === shown.artifactId) && undecodable !== shown.artifactId);
  // Asked as the original by name while the copy is made, so a part read after it lands is never the copy's bytes.
  const videoSrc = (v: { version: number; artifactId: string }) =>
    api.videoReviews?.videoUrl(org.id, review.id, v.version, { original }) ??
    api.artifacts.fileUrl(org.id, v.artifactId);
  const toggleHd = () => {
    resumeAt.current = video.current?.currentTime ?? null;
    if (original) {
      setHd(false);
      setHeld(null);
    } else setHd(true);
  };
  const fps = useFrameRate(videoEl);
  const notes = useMemo(() => review.notes.filter((n) => n.version === version), [review.notes, version]);
  const isLatest = version === review.version;
  const open = isLatest && review.status === "in_review";
  const failed = () => toast.show(w.failed, "error");
  const voiceFailed = (e: unknown) => toast.show(voiceFailure(w, e) ?? w.failed, "error");

  const story = useStoryboard(review, shown, notes, duration, nowMs, video, asking, w, player, studio, project);
  const { scene, segmented, parts, loop, setLoop, setEditing } = story;
  const hasBoard = segmented || parts;
  const canEditScenes = studio && !!api.videoReviews?.updateScenes && open && duration > 0 && duration <= 21600000;
  const clock = (ms: number) => (tools ? frameCode(ms, fps) : hasBoard ? timecode(ms).split(".")[0] : timecode(ms));
  const checkedUntil = studio && shown?.checkedUntilMs;
  const waitForDraft = () => toast.show(s.unsaved, "error");

  // Playing, a fast clock: `timeupdate` comes only four times a second, too coarse for a frame counter.
  useEffect(() => {
    if (!playing || !videoEl) return;
    let frame = 0;
    const tick = () => {
      if (loop && videoEl.currentTime * 1000 >= loop.endMs) videoEl.currentTime = loop.startMs / 1000;
      setNowMs(Math.round(videoEl.currentTime * 1000));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, videoEl, loop]);

  usePlaybackPosition(review.id, videoEl);

  // Where the frame sits in the player, kept as the page resizes: the rings are drawn on it.
  useEffect(() => {
    const box = videoEl?.parentElement;
    if (!videoEl || !box) return;
    const measure = () => setFrame(frameBoxOf(videoEl));
    const watch = new ResizeObserver(measure);
    watch.observe(box);
    videoEl.addEventListener("loadedmetadata", measure);
    measure();
    return () => {
      watch.disconnect();
      videoEl.removeEventListener("loadedmetadata", measure);
    };
  }, [videoEl]);

  useEffect(() => {
    if (!videoEl) return;
    videoEl.volume = volume;
    videoEl.muted = muted;
  }, [videoEl, volume, muted]);
  const setVolume = useCallback((next: number) => {
    const v = Math.min(1, Math.max(0, Math.round(next * 100) / 100));
    setVolumeState(v);
    setMuted(v === 0);
    try {
      localStorage.setItem(VOLUME_KEY, String(v));
    } catch {
      // A browser that keeps nothing: the volume lasts this page.
    }
  }, []);

  const seek = useCallback(
    (ms: number) => {
      const v = video.current;
      if (!v) return;
      const to = Math.min(Math.max(0, ms), duration || ms);
      setLoop(null);
      v.currentTime = to / 1000;
      setNowMs(Math.round(to));
    },
    [duration, setLoop],
  );
  const comments = useCommentSteps(
    review.notes,
    version,
    nowMs,
    (ms) => {
      video.current?.pause();
      seek(ms);
    },
    w,
  );
  const changeVersion = useCallback(
    (v: number) => {
      setLoop(null);
      setPlayFailed(false);
      setApproving(null);
      setEditing(null);
      setVersion(v);
      setNowMs(0);
      setDuration(0);
      setPlaying(false);
      resumeAt.current = null;
    },
    [setLoop, setEditing],
  );
  const lastVersion = useRef(latest);
  useEffect(() => {
    if (lastVersion.current !== latest && !asking) {
      lastVersion.current = latest;
      changeVersion(latest);
    }
  }, [changeVersion, latest, asking]);
  const step = useCallback(
    (frames: number) => {
      const v = video.current;
      if (!v) return;
      v.pause();
      // Aim at a frame's middle, so the browser shows that frame and not the one before it.
      const frame = Math.floor(v.currentTime * fps + 1e-3) + frames;
      seek(((Math.max(0, frame) + 0.5) / fps) * 1000);
    },
    [fps, seek],
  );
  const toggle = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (v.paused) void v.play();
    else v.pause();
  }, []);
  const setSpeed = useCallback((next: number) => {
    const v = video.current;
    if (v) v.playbackRate = next;
    setRate(next);
  }, []);
  const faster = (dir: 1 | -1) => {
    const v = video.current;
    if (!v) return;
    const at = RATES.indexOf(rate as (typeof RATES)[number]);
    const next = RATES[Math.min(RATES.length - 1, Math.max(0, (at < 0 ? 1 : at) + dir))] ?? 1;
    setSpeed(next);
    if (v.paused) void v.play();
  };

  const prevFocus = useRef<HTMLElement | null>(null);
  const openDraft = (spot: FrameSpot | null = null, kind: VideoReviewNoteKind | null = null) => {
    const v = video.current;
    if (!v || !open) return;
    if (!asking) prevFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    v.pause();
    const atMs = Math.round(v.currentTime * 1000);
    setDraft({
      atMs,
      endMs: draft?.atMs === atMs ? draft.endMs : null,
      kind,
      ...(spot ?? { x: null, y: null }),
      marking: false,
    });
    setAsking(true);
  };
  /** "Pedir mudanças": the box about the whole video, the picture paused. */
  const openWhole = () => {
    if (!open) return;
    setLoop(null);
    if (!asking) prevFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    video.current?.pause();
    setDraft(null);
    setAsking(true);
  };
  const openRange = (start: number, end: number | null, body = "") => {
    setLoop(null);
    openDraft();
    setDraft({ atMs: start, endMs: end, kind: body ? "text" : null, x: null, y: null, marking: false });
    setDraftText(body);
  };
  const closeDraft = () => {
    setDraft(null);
    setAsking(false);
    setDraftText("");
    draftFiles.clear();
    const restore = prevFocus.current;
    prevFocus.current = null;
    if (restore?.isConnected) queueMicrotask(() => restore.focus());
  };
  const markEnd = () => {
    const v = video.current;
    if (!v || !draft) return;
    const end = Math.round(v.currentTime * 1000);
    v.pause();
    setDraft({ ...draft, marking: false, endMs: end > draft.atMs + 40 ? end : null });
  };
  const startMarking = () => {
    if (!draft) return;
    setDraft({ ...draft, marking: true, endMs: null });
    void video.current?.play();
  };
  const draftReady = !draftFiles.busy && (draftText.trim() !== "" || draftFiles.count > 0);
  /** What the box holds, as a note at its point (or about the whole video). */
  const boxNote = () => ({
    version,
    atMs: draft ? draft.atMs : null,
    endMs: draft?.endMs ?? null,
    kind: draft?.kind ?? null,
    x: draft?.x ?? null,
    y: draft?.y ?? null,
    areaWidth: draft?.areaWidth,
    areaHeight: draft?.areaHeight,
    attachments: draftFiles.inputs,
  });
  /** "Salvar e continuar": the note goes in the list, the box closes, the video is there to go on with. */
  const saveDraft = () => {
    if (!asking || !draftReady) return;
    addNote.mutate({ ...boxNote(), body: draftText.trim() }, { onSuccess: closeDraft, onError: failed });
  };

  const recorder = useNoteRecorder(
    (blob, fileName) => {
      // Said aloud: a note at the box's point, carrying what it holds; the box stays open for "Enviar mudanças".
      addVoice.mutate(
        { ...boxNote(), file: blob, fileName, language: i18n.language?.slice(0, 2) },
        { onSuccess: () => draftFiles.clear(), onError: voiceFailed },
      );
    },
    () => toast.show(w.micBlocked, "error"),
    (words) => toast.show(words, "error"),
  );
  const talk = () => {
    if (recorder.recording) recorder.stop();
    else {
      video.current?.pause();
      recorder.start();
    }
  };

  // The editor's keys, anywhere on the page but in a field.
  const keys = useRef({
    toggle,
    step,
    faster,
    openDraft,
    closeDraft,
    markEnd,
    draft,
    asking,
    volume,
    setVolume,
    setMuted,
  });
  keys.current = { toggle, step, faster, openDraft, closeDraft, markEnd, draft, asking, volume, setVolume, setMuted };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target instanceof Element ? e.target : null;
      if (el?.closest("[role=dialog], [role=menu], [role=listbox]")) return;
      if (el?.closest("input, textarea, select, [contenteditable='true']")) {
        if (e.key === "Escape") {
          e.preventDefault();
          keys.current.closeDraft();
        }
        return;
      }
      if (
        el?.closest(
          "button, a[href], summary, [role=button], [role=tab], [role=radio], [role=switch], [role=checkbox], [role=combobox], [role=slider]",
        ) &&
        [" ", "Enter", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)
      ) {
        return;
      }
      const k = keys.current;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const handled = (() => {
        switch (key) {
          case " ":
          case "k":
            if (k.draft?.marking) k.markEnd();
            else k.toggle();
            return true;
          case "j":
            k.faster(-1);
            return true;
          case "l":
            k.faster(1);
            return true;
          case "ArrowLeft":
            k.step(e.shiftKey ? -fps : -1);
            return true;
          case "ArrowRight":
            k.step(e.shiftKey ? fps : 1);
            return true;
          case "Enter":
          case "n":
            if (k.draft?.marking) k.markEnd();
            else if (!k.asking) k.openDraft();
            return true;
          case "Escape":
            k.closeDraft();
            return true;
          case "m":
            k.setMuted((m) => !m);
            return true;
          case "ArrowUp":
            k.setVolume(k.volume + 0.1);
            return true;
          case "ArrowDown":
            k.setVolume(k.volume - 0.1);
            return true;
          default:
            return false;
        }
      })();
      if (handled) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fps]);

  const onPicture = (spot: FrameSpot | null) => {
    if (draft?.marking) {
      markEnd();
      return;
    }
    if (!open) {
      toggle();
      return;
    }
    openDraft(spot, draft?.kind ?? null);
  };
  const selection = useFrameSelection(videoEl, frame, open && !draft?.marking, onPicture);
  const marker = selection.preview ?? draft;
  const pictureAction = draft?.marking ? w.markEnd : open ? w.noteHere : playing ? w.pause : w.play;

  // A photo, a clip or a link dropped on the picture: a note at that point and frame, about B-roll unless said otherwise.
  const onDrop = (e: React.DragEvent<HTMLDivElement>) => {
    setDropping(false);
    if (!open) return;
    e.preventDefault();
    const { files, links } = dropped(e.dataTransfer);
    if (files.length === 0 && links.length === 0) return;
    if (!asking) {
      openDraft(pointOnFrame(e, frame), "broll");
    } else if (draft?.marking) {
      markEnd();
    }
    if (files.length > 0) draftFiles.addFiles(files);
    if (links.length > 0) draftFiles.addLinks(links);
  };
  const dragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!open || !carries(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dropping) setDropping(true);
  };
  // A pasted screenshot or link in a note's field goes in as an attachment; text pastes as text.
  const pasteInto = (at: typeof draftFiles) => (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files];
    if (files.length > 0) {
      e.preventDefault();
      at.addFiles(files);
      return;
    }
    const text = e.clipboardData.getData("text/plain").trim();
    const urls = linksIn(text);
    if (urls.length === 1 && urls[0] === text) {
      e.preventDefault();
      at.addLinks(urls);
    }
  };

  const decideAs = (decision: "approve" | "changes") =>
    decide.mutate({ decision, version }, { onSuccess: closeDraft, onError: failed });
  // "Enviar mudanças": what the box holds becomes a note, then every note of this version goes to the maker.
  const unsent = notes.some((n) => !n.sent);
  const canSend = !!maker && !draftFiles.busy && !recorder.recording && !addVoice.isPending && (draftReady || unsent);
  const sendChanges = () => {
    if (!canSend) return;
    if (!draftReady) {
      decideAs("changes");
      return;
    }
    setSaveThenSend(true);
    addNote.mutate(
      { ...boxNote(), body: draftText.trim() },
      { onSuccess: () => decideAs("changes"), onError: failed, onSettled: () => setSaveThenSend(false) },
    );
  };
  const sending = saveThenSend || (decide.isPending && decide.variables?.decision === "changes");

  const lastRound = review.rounds?.at(-1);
  const decidedLine =
    review.status === "archived"
      ? t("reviewHome.archivedFilesRemoved")
      : review.status === "changes" && lastRound?.fromClient && !lastRound.answeredAt
        ? `${w.changesBy(lastRound.askedBy)} · ${relativeTime(t, i18n.language, lastRound.askedAt)}`
        : review.decidedBy && review.status !== "in_review"
          ? `${review.status === "approved" ? w.approvedBy(review.decidedBy.name) : w.changesBy(review.decidedBy.name)}${
              review.decidedAt ? ` · ${relativeTime(t, i18n.language, review.decidedAt)}` : ""
            }`
          : null;

  const nearNote = (n: VideoReviewNote) =>
    n.atMs !== null && (n.endMs !== null ? nowMs >= n.atMs && nowMs <= n.endMs : Math.abs(nowMs - n.atMs) < 700);

  const extras = (
    <>
      {shown && <CommentSteps steps={comments} w={w} />}
      {tools && <p className="vr-muted vr-keys">{open ? w.keys : w.keysClosed}</p>}

      {/* A person's video has no agent's brief: its task says what was asked. */}
      {!(review.sender && !review.brief && review.links.length === 0) && (
        <section className="vr-brief" aria-label={w.briefTitle}>
          <h2 className="vr-notes__title">{w.briefTitle}</h2>
          <p className={review.brief ? "vr-brief__text" : "vr-muted"}>{review.brief || w.noBrief}</p>
          {review.links.length > 0 && (
            <div className="vr-brief__links">
              {review.links.map((link) => (
                <Button key={link.url} size="sm" icon="external" asChild>
                  <a href={link.url} target="_blank" rel="noreferrer noopener">
                    {link.label}
                  </a>
                </Button>
              ))}
            </div>
          )}
        </section>
      )}
    </>
  );
  return (
    <div data-full={full || undefined} className="vr-detail" data-studio={hasBoard || undefined}>
      <div className="vr-stage">
        {shown && (
          // biome-ignore lint/a11y/useSemanticElements: this drop target contains the video and its status panels.
          <div
            className="vr-picture"
            data-noting={open || undefined}
            data-dropping={dropping || undefined}
            data-has-draft={frame && marker ? "" : undefined}
            role="button"
            tabIndex={0}
            aria-label={selection.cursor ? `${pictureAction}. ${cursorLabel(selection.cursor, w)}` : pictureAction}
            aria-description={studio && open && !draft?.marking ? w.areaKeys : undefined}
            {...(studio ? selection.handlers : { onClick: selection.handlers.onClick })}
            onDragOver={dragOver}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
            }}
            onDrop={onDrop}
          >
            {/* biome-ignore lint/a11y/useMediaCaption: an edit in review has no captions yet; the notes say what is in it. */}
            <video
              key={`${shown.version}:${shown.artifactId}:${original ? "original" : "light"}`}
              data-version={shown.version}
              ref={bindVideo}
              className="vr-video"
              src={videoSrc(shown)}
              playsInline
              preload="auto"
              onLoadedMetadata={(e) => {
                if (!shown.light) setHeld(shown.artifactId);
                const length = e.currentTarget.duration;
                setDuration(Number.isFinite(length) ? Math.round(length * 1000) : 0);
                setPlayFailed(false);
                e.currentTarget.playbackRate = rate;
                if (resumeAt.current !== null) {
                  e.currentTarget.currentTime = resumeAt.current;
                  resumeAt.current = null;
                } else if (player.current === review.id) {
                  player.current = null;
                  void e.currentTarget.play()?.catch(() => {});
                } else {
                  const back = watchedAt(review.id, version);
                  if (back > 0 && back < length * 1000 - 1000) e.currentTarget.currentTime = back / 1000;
                }
              }}
              onPlay={() => setPlaying(true)}
              onPause={(e) => {
                setPlaying(false);
                keepWatched(review.id, version, e.currentTarget.currentTime * 1000);
                setNowMs(Math.round(e.currentTarget.currentTime * 1000));
              }}
              onEnded={(e) => {
                setPlaying(false);
                keepWatched(review.id, version, 0);
                if (loop) {
                  e.currentTarget.currentTime = loop.startMs / 1000;
                  void e.currentTarget.play()?.catch(() => {});
                } else story.advance();
              }}
              onError={(e) => {
                // Only a file this browser can't decode waits for the copy; a dropped connection doesn't.
                const code = e.currentTarget.error?.code;
                if (code === MediaError.MEDIA_ERR_DECODE || code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) {
                  setUndecodable(shown.artifactId);
                  setHeld(null);
                  if (shown.light && original) return;
                }
                setPlayFailed(true);
              }}
              onSeeked={(e) => setNowMs(Math.round(e.currentTarget.currentTime * 1000))}
              onTimeUpdate={(e) => {
                if (!playing) setNowMs(Math.round(e.currentTarget.currentTime * 1000));
              }}
            />
            {undecodable === shown.artifactId && !shown.light && (
              <p className="vr-preparing small">{w.editor.preparing}</p>
            )}
            {frame && notes.filter(nearNote).map((n) => <FrameMark key={n.id} frame={frame} spot={n} />)}
            {frame && marker && <FrameMark frame={frame} spot={marker} draft />}
            {studio && open && !draft?.marking && !marker && !dropping && (
              <span
                className="vr-tap-hint vr-area-hint"
                data-over-tap={!asking && notes.length === 0 ? "" : undefined}
                aria-hidden="true"
              >
                <span>{w.areaHint}</span>
                <span>{w.areaKeys}</span>
              </span>
            )}
            {dropping && (
              <div className="vr-dropzone" aria-hidden="true">
                <Icon name="attach" />
                {w.dropHere}
              </div>
            )}
            {draft?.marking && (
              <div className="vr-marking" role="status">
                <Icon name="flag" />
                {w.marking(timecode(draft.atMs))}
              </div>
            )}
            {open && !asking && notes.length === 0 && !dropping && (
              <p className="vr-tap-hint" aria-hidden="true">
                {t("reviewHome.tapHint")}
              </p>
            )}
          </div>
        )}

        {playFailed && (
          <div className="vr-story__warning" role="alert">
            {s.failed}
            <Button
              size="sm"
              icon="refresh"
              onClick={() => {
                setPlayFailed(false);
                video.current?.load();
              }}
            >
              {s.retry}
            </Button>
          </div>
        )}
        <Scrubber
          scenes={story.scenes}
          nowMs={nowMs}
          duration={duration}
          notes={notes}
          draft={draft}
          onSeek={seek}
          w={w}
        />

        <div className="vr-transport">
          <div className="vr-transport__group">
            <Button
              size="sm"
              icon={playing ? "pause" : "play"}
              iconOnly
              aria-label={playing ? w.pause : w.play}
              onClick={toggle}
            />
            {tools && (
              <>
                <Button size="sm" variant="ghost" onClick={() => step(-fps)} aria-label={w.back1s}>
                  −1s
                </Button>
                <Button size="sm" variant="ghost" onClick={() => step(-1)} aria-label={w.back1f}>
                  −1f
                </Button>
                <Button size="sm" variant="ghost" onClick={() => step(1)} aria-label={w.fwd1f}>
                  +1f
                </Button>
                <Button size="sm" variant="ghost" onClick={() => step(fps)} aria-label={w.fwd1s}>
                  +1s
                </Button>
              </>
            )}
          </div>
          <div className="vr-transport__group">
            <Button
              size="sm"
              variant="ghost"
              icon={muted || volume === 0 ? "mute" : "volume"}
              iconOnly
              aria-label={muted ? w.unmute : w.mute}
              onClick={() => (muted && volume === 0 ? setVolume(0.8) : setMuted(!muted))}
            />
            <input
              type="range"
              className="vr-volume"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              aria-label={w.volume}
              onChange={(e) => {
                setVolume(Number(e.target.value));
                if (Number(e.target.value) > 0) setMuted(false);
              }}
            />
          </div>
          <span className="vr-transport__clock" data-long={duration >= 3600000 || undefined}>
            {clock(nowMs)} <span className="vr-muted">/ {clock(duration)}</span>
          </span>
          {tools && (
            <Segmented
              label={w.speed}
              size="sm"
              value={String(rate)}
              onValueChange={(v) => setSpeed(Number(v))}
              options={RATES.map((r) => ({ value: String(r), label: `${r}×` }))}
            />
          )}
          {segmented && (
            <Button
              size="sm"
              variant={loop ? "default" : "ghost"}
              icon="repeat"
              iconOnly
              aria-pressed={!!loop}
              aria-label={s.loop}
              title={s.loop}
              disabled={asking}
              onClick={story.toggleLoop}
            />
          )}
          {!hasBoard && canEditScenes && !asking && (
            <Button size="sm" variant="ghost" icon="plus" onClick={story.edit}>
              {s.split}
            </Button>
          )}
          {studio && typeof document !== "undefined" && document.fullscreenEnabled && (
            <Button
              size="sm"
              variant="ghost"
              icon={full ? "shrink" : "fullscreen"}
              iconOnly
              aria-label={full ? s.exit : s.full}
              onClick={() => {
                if (full) void document.exitFullscreen().catch(failed);
                else void document.documentElement.requestFullscreen().catch(failed);
              }}
            />
          )}
          {!showsAdvanced(org) && (
            // Quiet on purpose: one icon, its name in the kit's tip (and to screen readers), so it shares the row.
            <Tip tip={t("reviewHome.tools")} look="ac-hint__bubble ac-glass" align="end" button>
              <Button
                size="sm"
                variant={toolsWanted ? "default" : "ghost"}
                icon="settings"
                iconOnly
                aria-label={t("reviewHome.tools")}
                aria-pressed={toolsWanted}
                onClick={toggleTools}
              />
            </Tip>
          )}
        </div>
        {!studio && extras}
      </div>

      <div className="vr-side" data-asking={open && asking ? "" : undefined}>
        {hasBoard && (
          <div className="vr-current">
            <div>
              <span className="vr-current__label">
                {parts ? s.part : s.scene} {String((parts ? story.slot : story.index) + 1).padStart(2, "0")}
                {segmented && scene && (
                  <small>
                    {timecode(scene.startMs)} – {timecode(scene.endMs)}
                  </small>
                )}
              </span>
              <h2>{segmented && scene ? sceneName(scene, story.index, s) : review.title}</h2>
            </div>
            {segmented && canEditScenes && (
              <Button
                size="sm"
                variant="ghost"
                icon="edit"
                iconOnly
                aria-label={s.edit}
                title={s.edit}
                disabled={story.busy || asking}
                onClick={story.edit}
              />
            )}
          </div>
        )}
        <div className="vr-head">
          <div className="vr-head__line">
            <StatusChip status={review.status} w={w} />
            {hasBoard && review.versions.length > 1 ? (
              <Select
                size="sm"
                aria-label={w.versionsLabel}
                value={String(version)}
                onValueChange={(v) => {
                  if (asking) waitForDraft();
                  else changeVersion(Number(v));
                }}
                options={review.versions.map((v) => ({ value: String(v.version), label: w.version(v.version) }))}
              />
            ) : tools && review.versions.length > 1 ? (
              <Segmented
                label={w.versionsLabel}
                size="sm"
                value={String(version)}
                onValueChange={(v) => {
                  if (asking) return waitForDraft();
                  if (Number(v) !== version) changeVersion(Number(v));
                }}
                options={review.versions.map((v) => ({ value: String(v.version), label: w.version(v.version) }))}
              />
            ) : (
              <span className="vr-muted">{w.version(version)}</span>
            )}
            {!hasBoard && !tools && review.versions.length > 1 && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  if (asking) return waitForDraft();
                  changeVersion(isLatest ? (review.versions.at(-2)?.version ?? version) : review.version);
                }}
              >
                {isLatest ? t("reviewHome.previousVersion") : t("reviewHome.currentVersion")}
              </Button>
            )}
            <ReviewComparison review={review} w={w} video={video} version={version} />
            {tools && shown?.light && (
              <Button
                size="sm"
                variant={original ? "default" : "ghost"}
                aria-pressed={original}
                title={original ? w.hdOn : w.hdOff}
                onClick={toggleHd}
              >
                {w.hd}
              </Button>
            )}
            {shown && (
              <Button size="sm" variant="ghost" icon="download" asChild>
                <a href={api.artifacts.fileUrl(org.id, shown.artifactId)} download>
                  {w.download}
                </a>
              </Button>
            )}
          </div>
          {shown?.note && (
            <p className="vr-muted">
              <b>{w.versionNote}:</b> {shown.note}
            </p>
          )}
          {decidedLine && <p className="vr-muted">{decidedLine}</p>}
          {review.status === "changes" && (
            <p className="vr-muted">
              {review.sender
                ? w.editor.waitingNext(review.sender.name, review.version + 1)
                : w.waitingNext(review.version + 1)}
            </p>
          )}
          {review.task && (
            <Link
              to="/org/$orgId/issues/$number"
              params={{ orgId: org.id, number: String(review.task.number) }}
              className="ac-link small"
            >
              {w.editor.openTask(review.task.number)}
            </Link>
          )}
        </div>

        {asking && !open && (
          <div className="vr-story__warning">
            <p>{w.feed.stale}</p>
            <p>{draftText}</p>
            <Button size="sm" onClick={closeDraft}>
              {w.cancel}
            </Button>
          </div>
        )}
        {checkedUntil && !asking && (
          <Button className="vr-limit" size="sm" variant="ghost" onClick={() => story.jump(checkedUntil)}>
            {s.checked(timecode(checkedUntil))}
          </Button>
        )}
        {studio && !!shown?.captionAlerts?.length && !asking && (
          <details className="vr-alerts">
            <summary>
              {s.alerts} · {shown.captionAlerts.length}
            </summary>
            {shown.captionAlerts.map((a) => (
              <div key={`${a.atMs}:${a.endMs}:${a.code}`} className="vr-alerts__row">
                <Button size="sm" icon="play" onClick={() => story.jump(a.atMs)}>
                  {timecode(a.atMs)}
                </Button>
                <span>{a.code === "low_caption_contrast" ? s.caption : s.unsafe}</span>
                {open && !asking && (
                  <Button
                    size="sm"
                    onClick={() => {
                      story.jump(a.atMs);
                      openRange(a.atMs, a.endMs ?? null, s.falseAlarm);
                    }}
                  >
                    {s.report}
                  </Button>
                )}
              </div>
            ))}
          </details>
        )}
        <section className="vr-notes" aria-label={w.notesTitle}>
          <div className="vr-notes__head">
            <h2 className="vr-notes__title">
              {w.notesTitle} {story.inView.length > 0 && <span className="vr-muted">{story.inView.length}</span>}
            </h2>
            {segmented && (
              <Segmented
                label={w.notesTitle}
                size="sm"
                value={story.whole ? "all" : "scene"}
                onValueChange={(v) => story.setWhole(v === "all")}
                options={[
                  { value: "scene", label: s.notes },
                  { value: "all", label: s.all, count: notes.length },
                ]}
              />
            )}
          </div>
          {story.inView.length === 0 ? (
            <p className="vr-muted">{segmented && !story.whole ? s.empty : open ? w.noNotes : w.noNotesClosed}</p>
          ) : (
            <ul className="vr-notes__list">
              {story.inView.map((note) => (
                <NoteRow
                  key={note.id}
                  note={note}
                  w={w}
                  mine={note.author?.id === me.user.id}
                  sentTo={
                    review.sender ? w.editor.sentTo(review.sender.name.split(" ")[0] || review.sender.name) : undefined
                  }
                  active={comments.current ? comments.current.id === note.id : nearNote(note)}
                  onSeek={() => comments.go(note)}
                  onRemove={() => removeNote.mutate(note.id, { onError: failed })}
                />
              ))}
            </ul>
          )}
        </section>

        {open && !asking && hasBoard && (
          <Button className="vr-note-here" size="sm" icon="message" onClick={() => openDraft()}>
            {s.add} · {timecode(nowMs)}
          </Button>
        )}
        {open && asking && (
          <ChangesBox
            w={w}
            studio={studio}
            reference={
              studio && review.film
                ? story.slots
                    .slice(0, story.slot)
                    .findLast((p) => p.review?.status === "approved" && p.review.artifactId)?.review
                : undefined
            }
            preserve={story.scenes.some((a) => a.approved)}
            at={draft}
            fps={fps}
            tools={tools}
            text={draftText}
            onText={setDraftText}
            files={draftFiles}
            recorder={recorder}
            transcribing={addVoice.isPending}
            saving={addNote.isPending && !saveThenSend}
            sending={sending}
            canSave={draftReady}
            canSend={canSend}
            onKind={(kind) => draft && setDraft({ ...draft, kind: draft.kind === kind ? null : kind })}
            onMark={startMarking}
            onPaste={pasteInto(draftFiles)}
            onDropFiles={(files, links) => {
              draftFiles.addFiles(files);
              draftFiles.addLinks(links);
            }}
            onTalk={talk}
            onSave={saveDraft}
            onSend={sendChanges}
            onClose={closeDraft}
          />
        )}

        <ReviewLog rounds={review.rounds ?? []} />

        {review.sender && review.sender.id === me.user.id && review.status !== "approved" && (
          <SendNextVersion review={review} />
        )}

        {open && !asking && (
          <div className="vr-decide">
            {!maker && <p className="vr-muted">{w.agentGone}</p>}
            <div className="vr-decide__acts">
              <Button
                variant="default"
                icon="edit"
                disabled={!maker || !!(segmented && scene?.approved)}
                title={segmented && scene?.approved ? s.preserved : undefined}
                onClick={() => (segmented && scene ? openRange(scene.startMs, scene.endMs) : openWhole())}
              >
                {hasBoard ? s.changes : t("reviewHome.askChangesButton")}
              </Button>
              {segmented && scene && canEditScenes && (
                <Button
                  variant={scene.approved ? "default" : "primary"}
                  icon={scene.approved ? "undo" : "check"}
                  loading={story.busy}
                  onClick={() =>
                    story.update(story.scenes.map((v) => (v === scene ? { ...v, approved: !v.approved } : v)))
                  }
                >
                  {scene.approved ? s.undo : s.approve}
                </Button>
              )}
              <Button
                variant={segmented && story.scenes.some((a) => !a.approved) ? "ghost" : "primary"}
                icon="check"
                disabled={!maker || story.busy}
                loading={decide.isPending && decide.variables?.decision === "approve"}
                onClick={() => {
                  if (!hasBoard) return decideAs("approve");
                  video.current?.pause();
                  setApproving(version);
                }}
              >
                {parts || (studio && review.film) ? s.approvePart : segmented ? s.finish : w.approve}
              </Button>
              {segmented && (
                <Button size="sm" variant="ghost" onClick={openWhole}>
                  {unsent ? s.send : s.whole}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
      {open && approving === version && (
        <Dialog
          open
          title={review.film ? s.confirmPart(review.film.part) : s.confirm}
          closeLabel={w.cancel}
          width={440}
          onOpenChange={(v) => !v && setApproving(null)}
        >
          <DialogBody>
            <strong>
              {review.title} · {w.version(version)}
            </strong>
            {story.scenes.length > 1 && (
              <p>{s.progress(story.scenes.filter((a) => a.approved).length, story.scenes.length)}</p>
            )}
            {unsent && <p>{s.pending}</p>}
          </DialogBody>
          <DialogFooter>
            <Button onClick={() => setApproving(null)}>{w.cancel}</Button>
            <Button variant="primary" icon="check" loading={decide.isPending} onClick={() => decideAs("approve")}>
              {parts || (studio && review.film) ? s.approvePart : s.finish}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
      {shown && hasBoard && (
        <Storyboard
          review={review}
          slots={story.slots}
          scenes={story.scenes}
          src={videoSrc(shown)}
          index={story.index}
          notes={notes}
          parts={parts}
          showParts={story.show}
          jump={story.jump}
          visit={story.visit}
          w={w}
          busy={story.busy || asking}
          latest={isLatest}
          continuous={story.continuous}
          onContinuous={story.sequence}
          auto={!shown.scenes?.length}
        />
      )}
      {canEditScenes && story.editing?.version === version && (
        <SceneEdit
          key={version}
          w={w}
          scenes={story.editing.scenes}
          index={story.editing.index}
          nowMs={story.editing.nowMs}
          busy={story.busy}
          save={story.update}
          close={() => story.setEditing(null)}
        />
      )}
      {studio && isLatest && !asking && <Recut review={review} video={videoEl} busy={story.busy} />}
      {studio && <div className="vr-extras">{extras}</div>}
    </div>
  );
}

/** Which view of a video opens: the review (notes and decision) or the editor's timeline. */
export type ReviewTab = "review" | "timeline";

export function VideoReviewDetailPage({
  reviewId,
  initialTab,
  studio = false,
  project,
}: {
  reviewId: string;
  initialTab?: ReviewTab;
  studio?: boolean;
  project?: string;
}) {
  const { org } = useOrg();
  const w = useReviewWords();
  const review = useVideoReview(org.id, reviewId);
  const player = useRef<string | null>(null);
  const navigate = useNavigate();
  const [hasDraft, setHasDraft] = useState(false);
  const [tab, setTab] = useState<ReviewTab>(initialTab ?? "review");
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);
  const chooseTab = (next: ReviewTab) => {
    setTab(next);
    void navigate({
      to: studio ? "/org/$orgId/video-studio/review/$reviewId" : "/org/$orgId/review/$reviewId",
      params: { orgId: org.id, reviewId },
      search: { ...(project ? { project } : {}), ...(next === "timeline" ? { tab: "timeline" as const } : {}) },
      replace: true,
    });
  };
  const video = review.data?.medium === "video";
  const latest = review.data?.versions.find((v) => v.version === review.data?.version);
  return (
    <div className="page page--full vr-page" data-plus={studio || undefined}>
      {studio ? (
        <Link
          to="/org/$orgId/video-studio"
          params={{ orgId: org.id }}
          search={project ? { project } : { films: true }}
          className="ac-back"
        >
          <Icon name="chevronLeft" />
          {w.studio.title}
        </Link>
      ) : (
        <Link to="/org/$orgId/review" params={{ orgId: org.id }} className="ac-back">
          <Icon name="chevronLeft" />
          {w.back}
        </Link>
      )}
      {review.isError && <ErrorState error={review.error} onRetry={() => void review.refetch()} />}
      {review.isPending && <Spinner />}
      {review.data && (
        <>
          <PageHeader
            title={
              !studio ? (
                review.data.title
              ) : (
                <span className="vr-review-title" title={review.data.film?.title ?? review.data.title}>
                  {review.data.film?.title ?? review.data.title}
                </span>
              )
            }
            meta={[review.data.client, review.data.agent ? w.by(review.data.agent.name) : ""]
              .filter(Boolean)
              .join(" · ")}
            actions={
              video ? (
                <Segmented
                  label={w.timeline.tabsLabel}
                  disabled={hasDraft}
                  size="sm"
                  value={tab}
                  onValueChange={chooseTab}
                  options={[
                    { value: "review", label: w.timeline.tabs.review },
                    {
                      value: "timeline",
                      label: w.timeline.tabs.timeline,
                      ...(latest?.hasTimeline
                        ? { mark: <span className="vr-tab-dot" aria-hidden="true" />, title: w.timeline.hasTimeline }
                        : {}),
                    },
                  ]}
                />
              ) : undefined
            }
          />

          {!studio && <TaskParts review={review.data} />}
          {review.data.medium === "design" ? (
            <DesignReviewBody review={review.data} w={w} />
          ) : tab === "timeline" ? (
            <TimelineStudio studio={studio} review={review.data} w={w} />
          ) : (
            <ReviewBody
              studio={studio}
              project={project}
              key={review.data.id}
              review={review.data}
              w={w}
              player={player}
              onDraft={setHasDraft}
            />
          )}
        </>
      )}
    </div>
  );
}
