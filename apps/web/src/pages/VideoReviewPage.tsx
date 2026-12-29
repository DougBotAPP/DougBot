import {
  filterReviews,
  firstTab,
  foldersByClient,
  mixedIn,
  type ReviewWho,
  reviewTabsByWho,
  teamPeople,
  useApproveManyReviews,
  useVideoReviews,
  type VideoReviewSummary,
} from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { relativeTime } from "@dougbot/client/lib/format";
import { shownName } from "@dougbot/client/lib/shown-name";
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
  Toolbar,
} from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AgentAvatar, PersonAvatar } from "@/components/AgentAvatar";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { roundLine, useWhen, WhatsAppNotice } from "@/components/video-review/ReviewRounds";
import { type ReviewWords, useReviewWords } from "@/components/video-review/words";
import { useToast } from "@/lib/toast";
import { ReviewHome, type ReviewPart } from "./ReviewHome";
import type { VideoReviewDetailPageProps } from "./VideoReviewDetailPage";
import "./video-review.css";

const LazySendWorkDialog = lazy(() =>
  import("@/components/video-review/SendWork").then((m) => ({ default: m.SendWorkDialog })),
);
const LazyTemplateGalleryDialog = lazy(() =>
  import("@/components/video-review/TemplateGalleryDialog").then((m) => ({ default: m.TemplateGalleryDialog })),
);
const LazyVideoReviewDetailPage = lazy(() =>
  import("./VideoReviewDetailPage").then((m) => ({ default: m.VideoReviewDetailPage })),
);

/*
 * Video review library & home (docs/adr/doug-0007-video-review.md): the videos and designs agents or teammates sent
 * for review. The detail player, design reviewer and timeline studio live in `VideoReviewDetailPage.tsx` so opening
 * the review list never downloads detail-only code.
 */

const TONE: Record<VideoReviewSummary["status"], ChipTone> = {
  in_review: "waiting",
  changes: "neutral",
  approved: "done",
  archived: "neutral",
};
const ICON = { in_review: "eye", changes: "edit", approved: "check", archived: "archiveBox" } as const;

function StatusChip({ status, w }: { status: VideoReviewSummary["status"]; w: ReviewWords }) {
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

/** Lazy bridge for routes that still import `VideoReviewDetailPage` from `VideoReviewPage.tsx`. */
export function VideoReviewDetailPage(props: VideoReviewDetailPageProps) {
  return (
    <Suspense
      fallback={
        <div className="page page--full vr-page">
          <Spinner />
        </div>
      }
    >
      <LazyVideoReviewDetailPage {...props} />
    </Suspense>
  );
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
      {sending && (
        <Suspense fallback={null}>
          <LazySendWorkDialog onClose={() => setSending(false)} />
        </Suspense>
      )}
      {showStyles && (
        <Suspense fallback={null}>
          <LazyTemplateGalleryDialog open onClose={() => setShowStyles(false)} />
        </Suspense>
      )}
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
