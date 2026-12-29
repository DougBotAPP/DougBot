import {
  type ReviewFeedFilter,
  reviewFeedRows,
  useDecideVideoReview,
  useDismissReview,
  useVideoReviews,
  type VideoReviewSummary,
} from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { shownName } from "@dougbot/client/lib/shown-name";
import { labShape } from "@dougbot/client/lib/simple-mode";
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  DougMark,
  EmptyState,
  Icon,
  MobilePlaceIcon,
  PageHeader,
  Spinner,
  TabPanel,
  Tabs,
  useElementWidth,
} from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AgentAvatar, PersonAvatar } from "@/components/AgentAvatar";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useWhen } from "@/components/video-review/ReviewRounds";
import { type ReviewWords, useReviewWords } from "@/components/video-review/words";
import { useDecisionsCount } from "@/hooks/useDecisionsCount";
import { useToast } from "@/lib/toast";
import "./review-home.css";

const LazySendWorkDialog = lazy(() =>
  import("@/components/video-review/SendWork").then((m) => ({ default: m.SendWorkDialog })),
);
const LazyNotificationsPage = lazy(() => import("./NotificationsPage").then((m) => ({ default: m.NotificationsPage })));
const LazyReviewPreview = lazy(() => import("./ReviewPreview").then((m) => ({ default: m.ReviewPreview })));

const OPEN_FILTERS: readonly ReviewFeedFilter[] = ["all", "video", "design"];
const HISTORY_FILTERS: readonly ReviewFeedFilter[] = ["all", "changes", "approved", "dismissed"];

function clock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const timeFormats = new Map<string, Intl.DateTimeFormat>();
function formatUpdatedTime(locale: string, timestamp: number) {
  let fmt = timeFormats.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
    timeFormats.set(locale, fmt);
  }
  return fmt.format(timestamp);
}

export type ReviewPart = "materials" | "decisions";
type Preview = { review: VideoReviewSummary; asking: boolean };

export function ReviewHome({ part }: { part?: ReviewPart }) {
  const { org, me } = useOrg();
  const { t, i18n } = useTranslation();
  const w = useReviewWords();
  const reviews = useVideoReviews(org.id);
  const decisions = useDecisionsCount();
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const [chosen, setChosen] = useState<ReviewPart | undefined>(part);
  const [history, setHistory] = useState(false);
  const [filter, setFilter] = useState<ReviewFeedFilter>("all");
  const [sending, setSending] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const all = reviews.data ?? [];
  const filters = history ? HISTORY_FILTERS : OPEN_FILTERS;
  const rowsByFilter = useMemo(() => {
    const map = new Map<ReviewFeedFilter, VideoReviewSummary[]>();
    for (const key of filters) map.set(key, reviewFeedRows(all, me.user.id, key, history));
    return map;
  }, [all, me.user.id, filters, history]);
  const count = rowsByFilter.get("all")?.length ?? 0;
  const visible = rowsByFilter.get(filter) ?? [];
  const materialTitle = history ? w.feed.history : w.filters.open;
  const decisionTitle = t("places.decisions");
  const wide = width >= 660;
  const selected = chosen ?? "materials";
  // Pick a nonempty queue once. Resolving the last request must not switch tabs under the pointer.
  useEffect(() => {
    if (!chosen && !reviews.isPending && decisions !== null) {
      setChosen(!history && (!count || labShape(org)) && decisions > 0 ? "decisions" : "materials");
    }
  }, [chosen, reviews.isPending, decisions, count, history, org]);
  const materials = (
    <div className="rf-materials">
      <fieldset className="rh__chips" aria-label={t("reviewHome.chipsLabel")}>
        {filters.map((key) => (
          <button
            type="button"
            className="rh__chip"
            key={key}
            aria-pressed={key === filter}
            onClick={() => setFilter(key)}
          >
            {key === "approved" ? w.status.approved : key === "changes" ? w.status.changes : w.feed[key]}
            {key !== "all" && <span>{rowsByFilter.get(key)?.length ?? 0}</span>}
          </button>
        ))}
      </fieldset>
      {reviews.isError && <ErrorState error={reviews.error} onRetry={() => void reviews.refetch()} />}
      {reviews.isPending && <Spinner />}
      {reviews.isSuccess && !visible.length && (
        <EmptyState
          size="panel"
          agent
          mood="deal"
          title={count ? t("decisionsPage.noneHere") : history ? w.feed.emptyHistory : w.empty}
        >
          {count ? (
            <Button onClick={() => setFilter("all")}>{t("decisionsPage.showAll")}</Button>
          ) : history ? null : (
            w.emptyText
          )}
        </EmptyState>
      )}
      {visible.length > 0 && (
        <ul className="rf-list vd-card">
          {visible.map((r) => (
            <FeedRow key={`${r.id}:${r.version}`} review={r} w={w} onOpen={setPreview} />
          ))}
        </ul>
      )}
    </div>
  );
  const pending = (
    <Suspense fallback={null}>
      <LazyNotificationsPage waitingOnly embedded />
    </Suspense>
  );
  const sections = [
    {
      value: "materials",
      label: materialTitle,
      count,
      icon: <MobilePlaceIcon glyph="review" active={false} />,
      panel: materials,
    },
    {
      value: "decisions",
      label: decisionTitle,
      count: decisions,
      icon: <MobilePlaceIcon glyph="decisions" active={false} />,
      panel: pending,
    },
  ] as const;
  return (
    <div className={labShape(org) ? "rh rf-lab" : "page page--full rh"}>
      <div ref={ref} className="rf-body">
        <PageHeader
          title={w.title}
          lead={<DougMark size={44} label="" />}
          meta={reviews.dataUpdatedAt ? w.feed.updated(formatUpdatedTime(i18n.language, reviews.dataUpdatedAt)) : false}
          actions={
            <>
              <Link
                className="rf-tool vd-pill"
                aria-label={w.feed.list}
                title={w.feed.list}
                to="/org/$orgId/review"
                params={{ orgId: org.id }}
                search={{ view: "list" }}
              >
                <Icon name="list" />
              </Link>
              <button
                type="button"
                className="rf-tool vd-pill"
                aria-pressed={history}
                aria-label={w.feed.history}
                title={w.feed.history}
                onClick={() => {
                  setFilter("all");
                  setHistory(!history);
                  setChosen("materials");
                }}
              >
                <Icon name={history ? "chevronLeft" : "clock"} />
              </button>
              <button
                type="button"
                className="rf-tool vd-pill"
                aria-label={w.team.send}
                title={w.team.send}
                onClick={() => setSending(true)}
              >
                <Icon name="plus" />
              </button>
            </>
          }
        />
        {wide ? (
          <div className="rf-columns">
            {sections.map((s) => (
              <section key={s.value} aria-label={s.label}>
                <h2 className="rf-heading">
                  {s.icon}
                  {s.label}
                  {s.count !== null && <span>{s.count}</span>}
                </h2>
                {s.panel}
              </section>
            ))}
          </div>
        ) : (
          <Tabs<ReviewPart>
            value={selected}
            onValueChange={setChosen}
            label={t("lab.review.parts")}
            items={sections.map((s) => ({
              value: s.value,
              label: (
                <>
                  {s.icon}
                  {s.label}
                </>
              ),
              count: s.count ?? undefined,
            }))}
          >
            {sections.map((s) => (
              <TabPanel key={s.value} value={s.value}>
                {s.panel}
              </TabPanel>
            ))}
          </Tabs>
        )}
      </div>
      {sending && (
        <Suspense fallback={null}>
          <LazySendWorkDialog onClose={() => setSending(false)} />
        </Suspense>
      )}
      {preview && (
        <Suspense fallback={null}>
          <LazyReviewPreview summary={preview.review} asking={preview.asking} w={w} onClose={() => setPreview(null)} />
        </Suspense>
      )}
    </div>
  );
}

function FeedRow({
  review: r,
  w,
  onOpen,
}: {
  review: VideoReviewSummary;
  w: ReviewWords;
  onOpen: (p: Preview) => void;
}) {
  const { org } = useOrg();
  const { t } = useTranslation();
  const when = useWhen();
  const toast = useToast();
  const decide = useDecideVideoReview(org.id, r.id);
  const dismiss = useDismissReview(org.id, r.id);
  const [confirm, setConfirm] = useState<"approve" | "dismiss" | null>(null);
  const open = r.status === "in_review";
  const unavailable = !r.agent && !r.sender;
  const maker = r.agent ? shownName(r.agent.name) : r.sender?.name;
  const client = r.account?.name || r.client;
  const by = [client, maker].filter(Boolean).join(" · ");
  const busy = decide.isPending || dismiss.isPending;
  const fail = (e: unknown) => toast.show(errorText(t, e), "error");
  const setDismissed = (dismissed: boolean) => {
    const message = dismissed ? w.feed.hidden : w.feed.undone;
    const action = dismissed ? { label: t("notifications.toast.undo"), run: () => setDismissed(false) } : undefined;
    dismiss.mutate(
      { version: r.version, dismissed },
      {
        onSuccess: () => {
          setConfirm(null);
          toast.show(message, "success", action);
        },
        onError: fail,
      },
    );
  };
  const approve = () =>
    decide.mutate({ version: r.version, decision: "approve" }, { onSuccess: () => setConfirm(null), onError: fail });
  const description = r.excerpt || r.taskTitle;
  return (
    <li className="rf-row">
      <button type="button" className="rf-open" onClick={() => onOpen({ review: r, asking: false })}>
        <Cover r={r} />
        <span className="rf-info">
          <span className="rf-meta">
            <strong>
              {r.agent ? (
                <AgentAvatar agentId={r.agent.id} size="sm" name={maker ?? ""} />
              ) : r.sender ? (
                <PersonAvatar id={r.sender.id} size="sm" name={r.sender.name} />
              ) : null}
              {by || w.feed[r.medium]}
            </strong>
            <time dateTime={r.updatedAt}>{when(r.updatedAt)}</time>
          </span>
          <span className="rf-title">
            <b>{r.title}</b> <small>{w.version(r.version)}</small>
          </span>
          {description && description !== r.title && <span className="rf-description">{description}</span>}
          {open && unavailable && !r.dismissed && <span className="rf-state">{w.agentGone}</span>}
          {(!open || r.openNotes > 0 || r.dismissed) && (
            <span className="rf-state">
              {[
                open ? (r.dismissed ? w.feed.dismissed : null) : w.status[r.status],
                r.openNotes ? w.notesOpen(r.openNotes) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          )}
        </span>
      </button>
      {open && (
        <div className="rf-acts">
          {r.dismissed ? (
            <Button loading={dismiss.isPending} onClick={() => setDismissed(false)}>
              {w.feed.restore}
            </Button>
          ) : (
            <>
              <Button
                variant="primary"
                icon="check"
                disabled={busy || unavailable}
                onClick={() => setConfirm("approve")}
              >
                {w.approve}
              </Button>
              <Button icon="edit" disabled={busy || unavailable} onClick={() => onOpen({ review: r, asking: true })}>
                {w.feed.changes}
              </Button>
              <Button className="rf-dismiss" icon="trash" disabled={busy} onClick={() => setConfirm("dismiss")}>
                {w.feed.dismiss}
              </Button>
            </>
          )}
        </div>
      )}
      {confirm && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v && !busy) setConfirm(null);
          }}
          title={`${r.title} · ${w.version(r.version)}`}
          closeLabel={w.cancel}
          width={440}
        >
          <DialogBody>{confirm === "approve" ? w.feed.approveConfirm : w.feed.dismissHint}</DialogBody>
          <DialogFooter>
            <Button disabled={busy} onClick={() => setConfirm(null)}>
              {w.cancel}
            </Button>
            <Button
              variant="primary"
              loading={busy}
              onClick={() => (confirm === "approve" ? approve() : setDismissed(true))}
            >
              {confirm === "approve" ? w.approve : w.feed.dismiss}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </li>
  );
}

/** Only visible videos without a post cover need to fetch their first frame. */
function Cover({ r }: { r: VideoReviewSummary }) {
  const api = useApi();
  const { org } = useOrg();
  const slot = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [broken, setBroken] = useState<string>();
  const [duration, setDuration] = useState(0);
  const video = r.medium === "video";
  const picture = video
    ? r.poster
      ? api.artifacts.pictureUrl(org.id, r.poster, { size: "tile" })
      : null
    : r.cover
      ? (api.videoReviews?.pageUrl?.(org.id, r.id, r.coverVersion ?? r.version, 1, { w: 320 }) ??
        api.artifacts.fileUrl(org.id, r.cover))
      : null;
  const preview = picture && broken !== picture ? picture : null;
  const src = video && r.artifactId && !preview ? api.videoReviews?.videoUrl?.(org.id, r.id, r.version) : undefined;
  useEffect(() => {
    const el = slot.current;
    if (!src || !el) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting), {
      rootMargin: "160px",
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [src]);
  return (
    <span className="rf-cover" ref={slot}>
      {preview ? (
        <img alt="" loading="lazy" src={preview} onError={() => setBroken(preview)} />
      ) : src && visible && broken !== src ? (
        <video
          muted
          playsInline
          preload="metadata"
          src={`${src}#t=0.1`}
          onError={() => setBroken(src)}
          onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
        />
      ) : (
        <Icon name={video ? "video" : "image"} size={20} />
      )}
      {video && (
        <span>
          <Icon name="play" size={14} />
          {Number.isFinite(duration) && duration > 0 ? clock(duration * 1000) : null}
        </span>
      )}
    </span>
  );
}
