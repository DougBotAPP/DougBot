import { postAspect, tallPost } from "@dougbot/client/lib/instagram-post";
import { formatDate } from "@dougbot/i18n/format";
import {
  Button,
  Card,
  Chip,
  cx,
  EmptyState,
  FilterToggle,
  GroupHeading,
  Icon,
  SearchField,
  Segmented,
  useVoiceRecorder,
  type VoiceTake,
} from "@dougbot/ui";
import { ymd } from "@dougbot/ui/calendar-days";
import {
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { IG, IgActions, IgAvatar, IgCaption, IgGlyph, IgHead } from "@/components/instagram/InstagramPost";
import { PortalRequestError } from "./api";
import { portalColors } from "./brand";
import { calendarDays, calendarPosts, noticeDays } from "./days";
import { type PortalThemePreference, usePortalTheme } from "./theme";
import type {
  ClientPortalData,
  ClientPost,
  MarkInput,
  PortalActions,
  PortalFiles,
  PostMark,
  PostMedia,
  PostStatus,
  PostType,
} from "./types";
import {
  ago,
  capitalize,
  clock,
  dayKey,
  hashtags,
  hourOf,
  type Locale,
  longDay,
  shortWhen,
  TYPE_ICON,
  type Words,
} from "./words";
import "./client-portal.css";

/**
 * The client's page of the approval portal in the team portal's structure (docs/adr/doug-0105-client-portal-loop.md
 * §4): Aprovar, a post's screen with its Instagram preview and the points the client marks on it, Calendário, Postados
 * and the notices. The link's page draws it from `/p/api/<token>`; the development gallery from a sample.
 */

type PortalTab = "approve" | "calendar" | "posted" | "report";

export type ClientView =
  | { tab: PortalTab }
  | { post: string; version?: number; marking?: boolean; compose?: boolean; general?: boolean };

const WAITING: PostStatus[] = ["sent", "seen", "adjusted"];
const IN_ADJUST: PostStatus[] = ["adjust_requested", "adjusting"];
const TYPES: PostType[] = ["carousel", "reel", "story", "image"];

interface Ctx {
  data: ClientPortalData;
  files: PortalFiles;
  actions: PortalActions;
  w: Words;
  locale: Locale;
  now: number;
  compact: boolean;
  say: (words: string) => void;
}

/** Sun or moon glyph matching the kit's 1.75 stroke weight for the compact mobile theme toggle. */
function ThemeGlyph({ dark }: { dark: boolean }) {
  return dark ? (
    <svg
      width={20}
      height={20}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41" />
    </svg>
  ) : (
    <svg
      width={20}
      height={20}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </svg>
  );
}

/** The server's source, one quiet link, where it offers it (docs/adr/doug-0125-source-offer.md). */
function SourceLink({ href, w }: { href: string | null | undefined; w: Words }) {
  if (!href) return null;
  return (
    <a className="cp-source" href={href} rel="noopener noreferrer">
      {w.sourceCode}
    </a>
  );
}

function useCompact() {
  const query = "(max-width: 767px)";
  const [compact, setCompact] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const on = () => setCompact(list.matches);
    list.addEventListener("change", on);
    return () => list.removeEventListener("change", on);
  }, []);
  return compact;
}

const versionOf = (post: ClientPost, version = post.version) =>
  post.versions.find((v) => v.version === version) ?? post.versions.at(-1);
const coverOf = (post: ClientPost, files: PortalFiles) => {
  const v = versionOf(post);
  const first = v?.media[0];
  if (v?.cover) return files.media(v.cover);
  return first && first.kind === "image" ? files.media(first.id) : null;
};
const tall = (type: PostType) => type === "reel" || type === "story";

export function ClientPortalApp({
  data,
  files,
  actions,
  w,
  locale,
  now,
  start = { tab: "approve" },
  bell: bellAtStart = false,
}: {
  data: ClientPortalData;
  files: PortalFiles;
  actions: PortalActions;
  w: Words;
  locale: Locale;
  now: number;
  start?: ClientView;
  bell?: boolean;
}) {
  const compact = useCompact();
  const theme = usePortalTheme();
  const [view, setView] = useState<ClientView>(start);
  const [bell, setBell] = useState(bellAtStart);
  const [lastTab, setLastTab] = useState<PortalTab>("tab" in start ? start.tab : "approve");
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);
  const ctx: Ctx = { data, files, actions, w, locale, now, compact, say: setToast };
  const waiting = data.posts.filter((p) => WAITING.includes(p.status));
  const unread = data.notices.filter((n) => !n.read).length;
  const open = (post: string) => {
    setView({ post });
    window.scrollTo(0, 0);
  };
  const go = (tab: PortalTab) => {
    setLastTab(tab);
    setView({ tab });
    window.scrollTo(0, 0);
  };
  const post = "post" in view ? data.posts.find((p) => p.id === view.post) : undefined;
  const tab = "tab" in view ? view.tab : lastTab;
  const tabs = [
    {
      id: "approve" as const,
      label: w.tabs.approve,
      long: w.tabs.approveLong,
      icon: "approve" as const,
      badge: waiting.length,
    },
    { id: "calendar" as const, label: w.tabs.calendar, long: w.tabs.calendar, icon: "calendar" as const, badge: 0 },
    { id: "posted" as const, label: w.tabs.posted, long: w.tabs.posted, icon: "check" as const, badge: 0 },
    ...(data.report
      ? [{ id: "report" as const, label: w.tabs.report, long: w.report.title, icon: "chart" as const, badge: 0 }]
      : []),
  ];

  return (
    <div className="cp" style={portalColors(data.team)} data-compact={compact || undefined}>
      {!compact && (
        <aside className="cp-side">
          <Brand ctx={ctx} />
          <nav className="cp-nav" aria-label={w.approvals}>
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                className="cp-nav__item"
                aria-current={tab === t.id && !post ? "page" : undefined}
                onClick={() => go(t.id)}
              >
                <Icon name={t.icon} size={18} />
                <span>{t.long}</span>
                {t.badge > 0 && <span className="cp-count">{t.badge}</span>}
              </button>
            ))}
            <button type="button" className="cp-nav__item" onClick={() => setBell(true)}>
              <Icon name="bell" size={18} />
              <span>{w.tabs.notices}</span>
              {unread > 0 && <span className="cp-count">{unread}</span>}
            </button>
          </nav>
          <div className="cp-side__foot">
            <div className="cp-side__theme">
              <Segmented<PortalThemePreference>
                label={w.themeLabel}
                value={theme.preference}
                onValueChange={theme.setPreference}
                options={[
                  { value: "light", label: w.themeLight },
                  { value: "dark", label: w.themeDark },
                  { value: "system", label: w.themeSystem },
                ]}
              />
            </div>
            <p className="cp-side__by">
              {w.sentBy} <strong>{data.team.name}</strong>
              <SourceLink href={data.source} w={w} />
            </p>
          </div>
        </aside>
      )}
      <main className="cp-main">
        {post ? (
          <PostScreen
            key={post.id}
            ctx={ctx}
            post={post}
            start={view as Extract<ClientView, { post: string }>}
            onBack={() => go(lastTab)}
          />
        ) : (
          <>
            {compact && (
              <header className="cp-top">
                <Brand ctx={ctx} />
                <div className="cp-top__actions">
                  <button
                    type="button"
                    className="cp-iconbtn"
                    aria-label={theme.resolved === "dark" ? w.themeSwitchToLight : w.themeSwitchToDark}
                    onClick={theme.toggle}
                  >
                    <ThemeGlyph dark={theme.resolved === "dark"} />
                  </button>
                  <button
                    type="button"
                    className="cp-iconbtn"
                    aria-label={w.noticesUnread(unread)}
                    onClick={() => setBell(true)}
                  >
                    <Icon name="bell" size={20} />
                    {unread > 0 && <span className="cp-count cp-count--dot">{unread}</span>}
                  </button>
                </div>
              </header>
            )}
            {tab === "approve" && <ApproveScreen ctx={ctx} onOpen={open} />}
            {tab === "calendar" && <CalendarScreen ctx={ctx} onOpen={open} />}
            {tab === "posted" && <PostedScreen ctx={ctx} onOpen={open} />}
            {tab === "report" && <ResultsScreen ctx={ctx} onOpen={open} />}
            {compact && <SourceLink href={data.source} w={w} />}
          </>
        )}
      </main>
      {compact && !post && (
        <nav className="cp-tabbar" aria-label={w.approvals}>
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              className="cp-tabbar__item"
              aria-current={tab === t.id ? "page" : undefined}
              onClick={() => go(t.id)}
            >
              <span className="cp-tabbar__glyph">
                <Icon name={t.icon} size={20} />
                {t.badge > 0 && <span className="cp-count cp-count--dot">{t.badge}</span>}
              </span>
              {t.label}
            </button>
          ))}
        </nav>
      )}
      {bell && (
        <Notices
          ctx={ctx}
          onClose={() => setBell(false)}
          onOpen={(id, noticeId) => {
            setBell(false);
            void actions.readNotices([noticeId]).catch(() => undefined);
            open(id);
          }}
        />
      )}
      {toast && (
        <p className="cp-toast" role="status">
          {toast}
        </p>
      )}
    </div>
  );
}

function Mark({ ctx, size = 36 }: { ctx: Ctx; size?: number }) {
  return (
    <span className="cp-mark" style={{ width: size, height: size }} aria-hidden>
      {ctx.files.logo ? <img src={ctx.files.logo} alt="" /> : ctx.data.client.name.slice(0, 1)}
    </span>
  );
}

function TeamMark({ ctx }: { ctx: Ctx }) {
  return (
    <span className="cp-mark cp-mark--team" aria-hidden>
      {ctx.data.team.logo ? <img src={ctx.data.team.logo} alt="" /> : ctx.data.team.name.slice(0, 1)}
    </span>
  );
}

function Brand({ ctx }: { ctx: Ctx }) {
  return (
    <div className="cp-brand">
      {ctx.data.team.logo ? <TeamMark ctx={ctx} /> : <Mark ctx={ctx} />}
      <div className="cp-brand__words">
        <strong>{ctx.data.client.name}</strong>
        <span>
          {ctx.w.approvals} · {ctx.data.team.name}
        </span>
      </div>
    </div>
  );
}

/* ── Aprovar ─────────────────────────────────────────────────────────────── */

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

function ApproveScreen({ ctx, onOpen }: { ctx: Ctx; onOpen: (id: string) => void }) {
  const { w, data } = ctx;
  const [query, setQuery] = useState("");
  const [only, setOnly] = useState<PostType | null>(null);
  const matches = (p: ClientPost) => !query || fold(`${p.title} ${p.caption}`).includes(fold(query));
  const waiting = data.posts
    .filter((p) => WAITING.includes(p.status) && matches(p))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const types = TYPES.filter((t) => waiting.some((p) => p.type === t));
  const adjusting = data.posts.filter((p) => IN_ADJUST.includes(p.status) && matches(p));
  const approved = data.posts.filter((p) => p.status === "approved" && matches(p));
  const total = data.posts.filter((p) => WAITING.includes(p.status)).length;

  return (
    <div className="cp-page">
      <header className="cp-head">
        <div>
          <h1 className="cp-title">{w.tabs.approveLong}</h1>
          <p className="cp-sub">{total === 0 ? w.allDone : w.waitingCount(total)}</p>
        </div>
        <SearchField
          size="sm"
          className="cp-search"
          placeholder={w.search}
          aria-label={w.search}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onClear={() => setQuery("")}
          clearLabel={w.clearSearch}
        />
      </header>
      {types.length > 1 && (
        <fieldset className="cp-chips" aria-label={w.byType}>
          <FilterToggle pressed={only === null} onPressedChange={() => setOnly(null)}>
            {w.all} · {waiting.length}
          </FilterToggle>
          {types.map((t) => (
            <FilterToggle key={t} pressed={only === t} onPressedChange={(on) => setOnly(on ? t : null)}>
              {w.typeMany[t]} · {waiting.filter((p) => p.type === t).length}
            </FilterToggle>
          ))}
        </fieldset>
      )}
      {waiting.length === 0 ? (
        <EmptyState icon="approve" title={query ? w.noneFound : w.allApproved}>
          {query ? w.noneFoundText(query) : w.allApprovedText}
        </EmptyState>
      ) : (
        types
          .filter((t) => !only || only === t)
          .map((t) => {
            const list = waiting.filter((p) => p.type === t);
            return (
              <section key={t} className="cp-group">
                <GroupHeading title={w.typeMany[t]} count={list.length} />
                <ul className="cp-grid">
                  {list.map((p) => (
                    <li key={p.id}>
                      <PostCard ctx={ctx} post={p} onOpen={() => onOpen(p.id)} />
                    </li>
                  ))}
                </ul>
              </section>
            );
          })
      )}
      {!only && adjusting.length > 0 && (
        <section className="cp-group">
          <GroupHeading title={w.inAdjust} count={adjusting.length} />
          <Rows ctx={ctx} posts={adjusting} onOpen={onOpen} />
        </section>
      )}
      {!only && approved.length > 0 && (
        <section className="cp-group">
          <GroupHeading title={w.approvedWaiting} count={approved.length} />
          <Rows ctx={ctx} posts={approved} onOpen={onOpen} />
        </section>
      )}
    </div>
  );
}

function StatusChip({ w, status }: { w: Words; status: PostStatus }) {
  return (
    <Chip className="cp-status" data-status={status}>
      {w.status[status]}
    </Chip>
  );
}

function PostCard({ ctx, post, onOpen }: { ctx: Ctx; post: ClientPost; onOpen: () => void }) {
  const { w } = ctx;
  const media = versionOf(post)?.media ?? [];
  const cover = coverOf(post, ctx.files);
  return (
    <Card as="article" className="cp-card ac-card--interactive">
      <button type="button" className="cp-card__hit" onClick={onOpen} aria-label={w.reviewThis(post.title)} />
      <div className="cp-card__cover">
        {cover ? (
          <img src={cover} alt="" loading="lazy" />
        ) : (
          media[0]?.kind === "video" && (
            // A reel with no cover shows its own first second, as Instagram's grid would.
            <video src={`${ctx.files.media(media[0].id)}#t=1`} preload="metadata" muted playsInline aria-hidden />
          )
        )}
        <span className="cp-type">
          <Icon name={TYPE_ICON[post.type]} size={14} />
          {w.typeOne[post.type]}
        </span>
        {media.length > 1 && (
          <span className="cp-pages">
            <Icon name="layers" size={14} />
            {media.length}
          </span>
        )}
        {media[0]?.kind === "video" && (
          <span className="cp-play" aria-hidden>
            <Icon name="play" size={20} />
          </span>
        )}
      </div>
      <div className="cp-card__body">
        <h3 className="cp-card__title">{post.title}</h3>
        <p className="cp-card__meta">
          {post.version > 1 && <span>V{post.version}</span>}
          <span>{ago(w, post.updatedAt, ctx.now)}</span>
        </p>
        <StatusChip w={w} status={post.status} />
        <Button size="sm" block className="cp-card__go" tabIndex={-1} aria-hidden>
          {post.status === "adjusted" ? w.compareApprove : w.review}
        </Button>
      </div>
    </Card>
  );
}

function Rows({ ctx, posts, onOpen }: { ctx: Ctx; posts: ClientPost[]; onOpen: (id: string) => void }) {
  return (
    <ul className="cp-rows">
      {posts.map((p) => {
        const cover = coverOf(p, ctx.files);
        return (
          <li key={p.id}>
            <button type="button" className="cp-row" onClick={() => onOpen(p.id)}>
              <span className="cp-thumb">{cover && <img src={cover} alt="" />}</span>
              <span className="cp-row__words">
                <strong>{p.title}</strong>
                <span>
                  {ctx.w.typeOne[p.type]} · {ctx.w.hint[p.status]}
                </span>
              </span>
              <Icon name="chevronRight" size={16} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/* ── A post's screen ─────────────────────────────────────────────────────── */

type Where = { page: number | null; x: number | null; y: number | null; atSeconds: number | null };

/** What the client began to say and hasn't sent: it goes along from the request to a point of the art. */
interface Said {
  text: string;
  voice: VoiceTake | null;
  files: File[];
  links: string[];
}
const NOTHING_SAID: Said = { text: "", voice: null, files: [], links: [] };

function PostScreen({
  ctx,
  post,
  start,
  onBack,
}: {
  ctx: Ctx;
  post: ClientPost;
  start: Extract<ClientView, { post: string }>;
  onBack: () => void;
}) {
  const { w, compact, actions } = ctx;
  const [version, setVersion] = useState(start.version ?? post.version);
  const [marking, setMarking] = useState(Boolean(start.marking));
  const [page, setPage] = useState(1);
  const [compose, setCompose] = useState<Where | null>(
    start.compose ? { page: 1, x: 0.58, y: 0.42, atSeconds: null } : null,
  );
  const [general, setGeneral] = useState(Boolean(start.general));
  const [said, setSaid] = useState(NOTHING_SAID);
  /** The point being marked belongs to the request the client began: what they said goes with it. */
  const [saidGoes, setSaidGoes] = useState(false);
  const [busy, setBusy] = useState<"approve" | "send" | null>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const current = version === post.version;
  const shown = versionOf(post, version);
  const media = shown?.media ?? [];
  const marks = post.marks.filter((m) => m.version === version);
  const drafts = marks.filter((m) => !m.sentAt);
  const canMark = post.can.mark && current;
  const compare = post.status === "adjusted" && post.versions.length > 1;
  const isVideo = media[0]?.kind === "video";

  // Opening a post is the client seeing it: once, as the page opens it.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    void actions.open(post.id).catch(() => undefined);
  }, [actions, post.id]);
  useEffect(() => setVersion((v) => (v > post.version ? post.version : v)), [post.version]);

  const failed = (error: unknown) => {
    if (error instanceof PortalRequestError && error.code === "portal.version_changed") ctx.say(w.changed);
    else ctx.say((error instanceof PortalRequestError && w.refused[error.code]) || w.failed);
  };
  const approve = async () => {
    setBusy("approve");
    try {
      await actions.approve(post.id, post.version);
      ctx.say(w.approvedToast);
    } catch (error) {
      failed(error);
    } finally {
      setBusy(null);
    }
  };
  const send = async () => {
    setBusy("send");
    try {
      await actions.send(post.id);
      ctx.say(w.sentToast);
    } catch (error) {
      failed(error);
    } finally {
      setBusy(null);
    }
  };
  const mark = (withSaid: boolean) => {
    setGeneral(false);
    setSaidGoes(withSaid);
    if (!isVideo) return setMarking(true);
    const el = video.current;
    el?.pause();
    setCompose({ page: null, x: null, y: null, atSeconds: el ? Math.round(el.currentTime * 100) / 100 : 0 });
  };

  const actionsRow = (post.can.approve || post.can.mark) && current && (
    <div className="cp-actions">
      {compact && marking && (
        <p className="cp-pinhint" role="status">
          {w.tapPoint}
        </p>
      )}
      {canMark && !marking && (isVideo || drafts.length > 0) && (
        <Button icon={isVideo ? "edit" : "pin"} onClick={() => mark(false)}>
          {isVideo ? w.markVideo : w.markAnother}
        </Button>
      )}
      <div className="cp-actions__row">
        {canMark &&
          (marking ? (
            <Button icon="close" onClick={() => setMarking(false)}>
              {w.cancel}
            </Button>
          ) : (
            <Button icon="edit" onClick={() => setGeneral(true)}>
              {w.askChange}
            </Button>
          ))}
        {drafts.length > 0 ? (
          <Button variant="primary" icon="send" loading={busy === "send"} onClick={() => void send()}>
            {w.sendMarks(drafts.length)}
          </Button>
        ) : (
          post.can.approve && (
            <Button variant="primary" icon="check" loading={busy === "approve"} onClick={() => void approve()}>
              {w.approve}
            </Button>
          )
        )}
      </div>
      {drafts.length > 0 && <p className="cp-quiet">{w.marksTogether}</p>}
    </div>
  );

  const banner = compare && (
    <Card className="cp-compare">
      <div className="cp-compare__words">
        <strong>{w.adjustedTitle}</strong>
        <span>{w.adjustedText(post.version)}</span>
      </div>
      <Segmented
        block
        label={w.versionLabel}
        value={String(version)}
        onValueChange={(v) => setVersion(Number(v))}
        options={post.versions.map((v) => ({ value: String(v.version), label: `V${v.version}` }))}
      />
    </Card>
  );
  const when = post.publishedAt ?? post.scheduledFor;

  return (
    <div className="cp-post" data-marking={marking || undefined}>
      <header className="cp-post__bar">
        <Button variant="ghost" size="sm" icon="chevronLeft" onClick={onBack}>
          {w.back}
        </Button>
        {compact && <span className="cp-post__crumb">{post.title}</span>}
      </header>
      <div className="cp-post__cols">
        <div className="cp-stage">
          {compact && banner}
          <InstaFrame
            ctx={ctx}
            post={post}
            media={media}
            cover={shown?.cover ?? null}
            marks={marks}
            page={page}
            onPage={setPage}
            marking={marking && canMark}
            video={video}
            onTime={(t, d) => {
              setTime(t);
              if (d) setDuration(d);
            }}
            onPin={(x, y) => {
              setMarking(false);
              setCompose({ page, x, y, atSeconds: null });
            }}
          />
          {!compact && marking && <p className="cp-pinhint">{w.tapPoint}</p>}
          {isVideo && (
            <Timeline
              marks={marks}
              time={time}
              duration={duration}
              onSeek={(t) => {
                if (video.current) video.current.currentTime = t;
              }}
            />
          )}
        </div>
        <div className="cp-panel">
          <div className="cp-panel__head">
            <span className="cp-type cp-type--plain">
              <Icon name={TYPE_ICON[post.type]} size={14} />
              {w.typeOne[post.type]}
            </span>
            <h1 className="cp-post__title">{post.title}</h1>
            <p className="cp-statusline">
              <StatusChip w={w} status={post.status} />
              <span>{w.hint[post.status]}</span>
            </p>
            {when && (
              <p className="cp-fact">
                <Icon name="calendar" size={16} />
                {post.status === "published" ? w.wentOut : w.goesOut} {longDay(ctx.locale, when)} ·{" "}
                {hourOf(ctx.locale, when)}
              </p>
            )}
            {!current && (
              <p className="cp-fact">
                <Icon name="clock" size={16} />
                {w.olderVersion(version)}
                <Button variant="link" onClick={() => setVersion(post.version)}>
                  {w.seeVersion(post.version)}
                </Button>
              </p>
            )}
          </div>
          {!compact && banner}
          {!compact && actionsRow}
          {post.status === "approved" && <p className="cp-done">{w.approvedNote}</p>}
          {marks.length > 0 && (
            <Marks
              ctx={ctx}
              marks={marks}
              onSeek={(m) => {
                if (m.atSeconds !== null && video.current) video.current.currentTime = m.atSeconds;
                if (m.page) setPage(m.page);
              }}
            />
          )}
          <Caption w={w} caption={post.caption} />
          {post.versions.length > 1 && (
            <Card className="cp-box">
              <GroupHeading title={w.versions} count={post.versions.length} level={3} />
              <ul className="cp-list">
                {[...post.versions].reverse().map((v) => (
                  <li key={v.version}>
                    <button
                      type="button"
                      className="cp-line"
                      aria-current={v.version === version ? "true" : undefined}
                      onClick={() => setVersion(v.version)}
                    >
                      <span className="cp-vtag">V{v.version}</span>
                      <span className="cp-line__words">
                        <strong>{v.version === post.version ? w.current : w.previous}</strong>
                        {v.note && <span>{v.note}</span>}
                        <small>
                          {shortWhen(ctx.locale, v.at)} · {ctx.data.team.name}
                        </small>
                      </span>
                      {v.version === version && <Icon name="eye" size={16} />}
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <Card className="cp-box">
            <GroupHeading title={w.historyTitle} count={post.history.length} level={3} />
            <ul className="cp-list">
              {post.history.map((h) => (
                <li key={h.id} className="cp-hist" data-kind={h.kind}>
                  <span className="cp-hist__dot" aria-hidden />
                  <span className="cp-line__words">
                    <strong>{w.history[h.kind](h.version)}</strong>
                    {h.kind === "new_version" && h.text && <span className="cp-hist__note">“{h.text}”</span>}
                    <small>
                      {shortWhen(ctx.locale, h.at)} · {h.by ?? ctx.data.team.name} · V{h.version}
                    </small>
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      </div>
      {compact && actionsRow && <div className="cp-dock">{actionsRow}</div>}
      {compose && (
        <MarkSheet
          ctx={ctx}
          post={post}
          media={media}
          where={compose}
          start={saidGoes ? said : NOTHING_SAID}
          onKept={() => {
            if (saidGoes) setSaid(NOTHING_SAID);
          }}
          onClose={() => setCompose(null)}
          onFailed={failed}
        />
      )}
      {general && (
        <GeneralSheet
          ctx={ctx}
          post={post}
          said={said}
          onSaid={setSaid}
          onMark={canMark ? () => mark(true) : undefined}
          onClose={() => setGeneral(false)}
          onFailed={failed}
        />
      )}
    </div>
  );
}

function InstaFrame({
  ctx,
  post,
  media,
  cover,
  marks,
  page,
  onPage,
  marking,
  video,
  onTime,
  onPin,
}: {
  ctx: Ctx;
  post: ClientPost;
  media: PostMedia[];
  cover: string | null;
  marks: PostMark[];
  page: number;
  onPage: (page: number) => void;
  marking: boolean;
  video: RefObject<HTMLVideoElement | null>;
  onTime: (time: number, duration: number) => void;
  onPin: (x: number, y: number) => void;
}) {
  const { w, files } = ctx;
  const strip = useRef<HTMLDivElement>(null);
  const [aspect, setAspect] = useState(tall(post.type) ? 9 / 16 : 0.8);
  const [playing, setPlaying] = useState(false);
  const handle = ctx.data.client.handle;
  useEffect(() => {
    const el = strip.current;
    if (el?.clientWidth) el.scrollTo({ left: (page - 1) * el.clientWidth, behavior: "smooth" });
  }, [page]);
  const avatar = <IgAvatar name={ctx.data.client.name} logo={files.logo} />;
  const pins = (index: number) =>
    marks
      .map((m, i) => ({ m, n: i + 1 }))
      .filter(({ m }) => m.page === index + 1 && m.x !== null && m.y !== null)
      .map(({ m, n }) => (
        <span
          key={m.id}
          className="cp-pin"
          data-draft={!m.sentAt || undefined}
          style={{ left: `${(m.x ?? 0) * 100}%`, top: `${(m.y ?? 0) * 100}%` }}
        >
          {n}
        </span>
      ));
  const frame = (
    <div className="ig-media" style={{ aspectRatio: String(aspect) }} data-marking={marking || undefined}>
      <div
        ref={strip}
        className="ig-strip"
        onScroll={(e) => {
          const el = e.currentTarget;
          const next = Math.round(el.scrollLeft / Math.max(1, el.clientWidth)) + 1;
          if (next !== page) onPage(next);
        }}
      >
        {media.map((m, i) => (
          // biome-ignore lint/a11y/noStaticElementInteractions: the pin mode's tap is the point itself; the general request is the keyboard's way
          // biome-ignore lint/a11y/useKeyWithClickEvents: a point on a picture is chosen by pointer
          <div
            key={m.id}
            className="ig-slide"
            onClick={(e) => {
              if (!marking) return;
              const box = e.currentTarget.getBoundingClientRect();
              onPin((e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height);
            }}
          >
            {m.kind === "video" ? (
              // biome-ignore lint/a11y/useMediaCaption: the client's own post, as it goes out
              <video
                ref={i === 0 ? video : undefined}
                src={files.media(m.id)}
                poster={cover ? files.media(cover) : undefined}
                playsInline
                preload="metadata"
                loop
                onClick={(e) => {
                  const el = e.currentTarget;
                  if (el.paused) void el.play();
                  else el.pause();
                }}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onLoadedMetadata={(e) => onTime(0, e.currentTarget.duration)}
                onTimeUpdate={(e) => onTime(e.currentTarget.currentTime, e.currentTarget.duration)}
              />
            ) : (
              <img
                src={files.media(m.id)}
                alt=""
                onLoad={(e) => {
                  if (i !== 0 || tall(post.type)) return;
                  const img = e.currentTarget;
                  setAspect(postAspect(img.naturalWidth, img.naturalHeight));
                }}
              />
            )}
            {pins(i)}
          </div>
        ))}
      </div>
      {media.length > 1 && (
        <span className="ig-count">
          {page}/{media.length}
        </span>
      )}
      {post.type === "story" && (
        <div className="ig-storybars">
          {media.map((m) => (
            <span key={m.id} />
          ))}
        </div>
      )}
      {media[0]?.kind === "video" && !playing && (
        <span className="ig-bigplay" aria-hidden>
          <Icon name="play" size={20} />
        </span>
      )}
      {post.type === "reel" && (
        <>
          <div className="ig-rail" aria-hidden>
            <IgGlyph d={IG.heart} />
            <IgGlyph d={IG.comment} />
            <IgGlyph d={IG.repost} />
            <IgGlyph d={IG.send} />
          </div>
          <div className="ig-reelfoot">
            <p className="ig-who">
              {avatar}
              <strong>{handle}</strong>
              <span className="ig-follow">{ctx.locale === "pt-BR" ? "Seguir" : "Follow"}</span>
            </p>
            <p className="ig-reelcap">{post.caption.split("\n")[0] || post.title}</p>
          </div>
        </>
      )}
    </div>
  );
  if (tall(post.type)) return <div className="ig ig--tall">{frame}</div>;
  return (
    <div className={tallPost(aspect) ? "ig ig--tall" : "ig"}>
      <IgHead avatar={avatar} handle={handle} />
      {frame}
      <IgActions count={media.length} page={page} />
      <IgCaption
        handle={handle}
        caption={post.caption}
        empty={w.noCaption}
        more={ctx.locale === "pt-BR" ? "mais" : "more"}
      />
    </div>
  );
}

function Timeline({
  marks,
  time,
  duration,
  onSeek,
}: {
  marks: PostMark[];
  time: number;
  duration: number;
  onSeek: (t: number) => void;
}) {
  const total = duration > 0 && Number.isFinite(duration) ? duration : 0;
  return (
    <div className="cp-timeline">
      <div className="cp-timeline__track">
        <span className="cp-timeline__done" style={{ width: total ? `${(time / total) * 100}%` : "0%" }} />
        {total > 0 &&
          marks
            .filter((m) => m.atSeconds !== null)
            .map((m) => (
              <button
                key={m.id}
                type="button"
                className="cp-timeline__tick"
                data-draft={!m.sentAt || undefined}
                style={{ left: `${((m.atSeconds ?? 0) / total) * 100}%` }}
                aria-label={clock(m.atSeconds ?? 0)}
                onClick={() => onSeek(m.atSeconds ?? 0)}
              />
            ))}
      </div>
      <span className="cp-timeline__clock">
        {clock(time)} / {clock(total)}
      </span>
    </div>
  );
}

function Voice({ src, seconds, wave, w }: { src: string | undefined; seconds: number; wave: number[]; w: Words }) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const bars = wave.length ? wave : Array.from({ length: 24 }, () => 0.3);
  return (
    <span className="cp-voice">
      <button
        type="button"
        className="cp-voice__play"
        aria-label={w.listen}
        onClick={() => {
          const el = audio.current;
          if (!el) return;
          if (el.paused) void el.play();
          else el.pause();
        }}
      >
        <Icon name={playing ? "pause" : "play"} size={14} />
      </button>
      <span className="cp-voice__wave" aria-hidden>
        {bars.map((h, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a wave's bars are its positions
          <i key={i} style={{ height: `${4 + Math.min(1, Math.max(0, h)) * 20}px` }} />
        ))}
      </span>
      <span className="cp-voice__time">{clock(seconds)}</span>
      {/* biome-ignore lint/a11y/useMediaCaption: the client's own voice note, its words written beside it */}
      <audio
        ref={audio}
        src={src}
        preload="none"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
      />
    </span>
  );
}

function Marks({ ctx, marks, onSeek }: { ctx: Ctx; marks: PostMark[]; onSeek: (mark: PostMark) => void }) {
  const { w } = ctx;
  const drafts = marks.filter((m) => !m.sentAt).length;
  const [removing, setRemoving] = useState<string | null>(null);
  return (
    <Card className="cp-box">
      <GroupHeading title={w.marks} count={marks.length} note={drafts > 0 ? w.toSend(drafts) : undefined} level={3} />
      <ul className="cp-list">
        {marks.map((m, i) => (
          <li key={m.id} className="cp-markrow" data-draft={!m.sentAt || undefined}>
            <button type="button" className="cp-markrow__n" onClick={() => onSeek(m)} aria-label={String(i + 1)}>
              {i + 1}
            </button>
            <span className="cp-line__words">
              <span className="cp-where">
                {m.atSeconds !== null ? (
                  <>
                    <Icon name="clock" size={14} />
                    {clock(m.atSeconds)}
                  </>
                ) : m.page !== null ? (
                  <>
                    <Icon name="pin" size={14} />
                    {w.slide(m.page)}
                  </>
                ) : (
                  w.wholePost
                )}
              </span>
              {m.voice && (
                <Voice w={w} src={ctx.files.mark(m.id, "voice")} seconds={m.voice.seconds} wave={m.voice.wave} />
              )}
              {m.text ? (
                <span className="cp-markrow__text">
                  {m.voice && <small className="cp-tag">{w.transcription}</small>}
                  {m.text}
                </span>
              ) : (
                m.voice && (
                  <small className="cp-quiet">
                    {m.voice.transcription === "pending" ? w.transcribing : w.notTranscribed}
                  </small>
                )
              )}
              {m.attachments.length > 0 && (
                <span className="cp-files">
                  {m.attachments.map((a) => (
                    <a
                      key={a.id}
                      href={ctx.files.mark(m.id, a.id)}
                      target="_blank"
                      rel="noreferrer"
                      className="cp-file"
                    >
                      {a.contentType.startsWith("image/") ? (
                        <img src={ctx.files.mark(m.id, a.id)} alt={a.name} />
                      ) : (
                        <Icon name="file" size={16} />
                      )}
                    </a>
                  ))}
                </span>
              )}
              {m.links.map((l) => (
                <a key={l} href={l} target="_blank" rel="noreferrer" className="cp-link">
                  {l.replace(/^https?:\/\//, "")}
                </a>
              ))}
              <small>{m.sentAt ? `${w.youSent} ${ago(w, m.sentAt, ctx.now)}` : w.youDraft}</small>
            </span>
            {!m.sentAt && (
              <Button
                variant="ghost"
                size="sm"
                icon="trash"
                iconOnly
                aria-label={w.removeMark}
                loading={removing === m.id}
                onClick={() => {
                  setRemoving(m.id);
                  void ctx.actions
                    .unmark(m.id)
                    .catch(() => ctx.say(w.failed))
                    .finally(() => setRemoving(null));
                }}
              />
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Caption({ w, caption }: { w: Words; caption: string }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = caption.trim();
  return (
    <Card className="cp-box">
      <GroupHeading
        title={w.caption}
        note={text ? w.captionCount(text.length, hashtags(text)) : undefined}
        aside={
          text ? (
            <Button
              size="sm"
              icon={copied ? "check" : "copy"}
              onClick={() => {
                void navigator.clipboard?.writeText(text).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                });
              }}
            >
              {copied ? w.copied : w.copy}
            </Button>
          ) : undefined
        }
        level={3}
      />
      {text ? (
        <>
          <p className="cp-caption" data-open={open || undefined}>
            {text.split(/(#[\p{L}\d_]+|@[\w.]+)/u).map((part, i) =>
              /^[#@]/.test(part) ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: the caption's pieces in their order
                <span key={i} className="cp-tagword">
                  {part}
                </span>
              ) : (
                part
              ),
            )}
          </p>
          {text.length > 220 && (
            <Button variant="link" onClick={() => setOpen((o) => !o)}>
              {open ? w.seeLess : w.seeMore}
            </Button>
          )}
        </>
      ) : (
        <p className="cp-quiet">{w.noCaption}</p>
      )}
    </Card>
  );
}

function Sheet({
  title,
  close,
  onClose,
  children,
  foot,
  side,
}: {
  title: string;
  close: string;
  onClose: () => void;
  children: ReactNode;
  foot?: ReactNode;
  side?: boolean;
}) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the backdrop closes the sheet; Esc and its close button are the keyboard's
    <div className={cx("cp-sheetwrap", side && "cp-sheetwrap--side")} role="presentation" onClick={onClose}>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: Esc closes it (above); the click only keeps it from the backdrop */}
      <section
        className={cx("cp-sheet", side && "cp-sheet--side")}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="cp-sheet__head">
          <h2>{title}</h2>
          <Button variant="ghost" size="sm" icon="close" iconOnly aria-label={close} onClick={onClose} />
        </header>
        {children}
        {foot && <footer className="cp-sheet__foot">{foot}</footer>}
      </section>
    </div>
  );
}

const ACCEPT =
  "image/png,image/jpeg,image/webp,image/gif,image/heic,application/pdf,video/mp4,video/quicktime,video/webm";

function Chosen({ files, onRemove, w }: { files: File[]; onRemove: (i: number) => void; w: Words }) {
  if (files.length === 0) return null;
  return (
    <ul className="cp-chosen">
      {files.map((f, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: files chosen in order; two may share a name
        <li key={`${f.name}-${i}`}>
          <Icon name={f.type.startsWith("image/") ? "image" : "file"} size={16} />
          <span>{f.name}</span>
          <Button
            variant="ghost"
            size="sm"
            icon="close"
            iconOnly
            aria-label={w.removeFile(f.name)}
            onClick={() => onRemove(i)}
          />
        </li>
      ))}
    </ul>
  );
}

const downsample = (peaks: number[], n: number) => {
  if (peaks.length <= n) return peaks;
  const step = peaks.length / n;
  return Array.from({ length: n }, (_, i) =>
    Math.max(0, ...peaks.slice(Math.floor(i * step), Math.floor((i + 1) * step))),
  );
};

/** The page's microphone, the same on a marked point and on a general request. */
function useNote(ctx: Ctx, onTake: (take: VoiceTake) => void) {
  const wave = useRef<HTMLCanvasElement | null>(null);
  const rec = useVoiceRecorder(
    {
      onTake,
      onNotice: (notice) => {
        if (notice === "blocked" || notice === "noMic" || notice === "failed") ctx.say(ctx.w.micBlocked);
        else if (notice === "tooShort" || notice === "silent") ctx.say(ctx.w.emptyVoice);
      },
    },
    wave,
  );
  return { rec, wave, recording: rec.phase !== "idle" };
}

function Recording({ note, w }: { note: ReturnType<typeof useNote>; w: Words }) {
  return (
    <>
      <span className="cp-recording" role="status">
        <span className="cp-recording__dot" aria-hidden />
        <canvas ref={note.wave} className="cp-recording__wave" aria-hidden />
        <span>{clock(note.rec.seconds)}</span>
      </span>
      <Button
        variant="primary"
        icon="stop"
        iconOnly
        aria-label={w.stopRecording}
        onClick={() => void note.rec.send()}
      />
    </>
  );
}

/** A recording not sent yet: to hear before it goes, or to delete. */
function KeptVoice({ voice, onRemove, w }: { voice: VoiceTake; onRemove: () => void; w: Words }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(voice.blob);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [voice.blob]);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a recording and its two buttons, not a form's fields
    <div className="cp-voicekept" role="group" aria-label={w.voiceKept}>
      <Voice src={src} seconds={voice.durationMs / 1000} wave={downsample(voice.peaks, 48)} w={w} />
      <Button variant="ghost" size="sm" icon="trash" iconOnly aria-label={w.removeVoice} onClick={onRemove} />
    </div>
  );
}

const voiceInput = (voice: VoiceTake | null): MarkInput["voice"] =>
  voice && {
    blob: voice.blob,
    fileName: voice.contentType.includes("mp4") ? "nota.m4a" : "nota.webm",
    seconds: voice.durationMs / 1000,
    wave: downsample(voice.peaks, 48),
  };

function Links({ links, onRemove, w }: { links: string[]; onRemove: (link: string) => void; w: Words }) {
  return links.map((l) => (
    <span key={l} className="cp-linkchip">
      {l.replace(/^https?:\/\//, "")}
      <Button
        variant="ghost"
        size="sm"
        icon="close"
        iconOnly
        aria-label={w.removeFile(l)}
        onClick={() => onRemove(l)}
      />
    </span>
  ));
}

function MarkSheet({
  ctx,
  post,
  media,
  where,
  start,
  onKept,
  onClose,
  onFailed,
}: {
  ctx: Ctx;
  post: ClientPost;
  media: PostMedia[];
  where: Where;
  /** What the client had already said on the request this point belongs to. */
  start: Said;
  onKept: () => void;
  onClose: () => void;
  onFailed: (error: unknown) => void;
}) {
  const { w } = ctx;
  const [text, setText] = useState(start.text);
  const [files, setFiles] = useState(start.files);
  const [voice, setVoice] = useState(start.voice);
  const [links, setLinks] = useState(start.links);
  const [saving, setSaving] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const note = useNote(ctx, setVoice);
  const slide = where.page ? media[where.page - 1] : media[0];
  const video = where.atSeconds !== null;
  const save = async () => {
    setSaving(true);
    try {
      await ctx.actions.mark(post.id, {
        version: post.version,
        page: where.page,
        x: where.x,
        y: where.y,
        atSeconds: where.atSeconds,
        text,
        voice: voiceInput(voice),
        files,
        links,
      });
      onKept();
      onClose();
    } catch (error) {
      onFailed(error);
    } finally {
      setSaving(false);
    }
  };
  const ready = Boolean(text.trim() || voice || files.length || links.length);
  return (
    <Sheet
      title={w.markSheet}
      close={w.close}
      onClose={onClose}
      foot={
        <div className="cp-composer">
          <Button icon="plus" iconOnly aria-label={w.attach} onClick={() => picker.current?.click()} />
          <input
            ref={picker}
            type="file"
            multiple
            accept={ACCEPT}
            hidden
            onChange={(e) => {
              const chosen = [...(e.currentTarget.files ?? [])];
              setFiles((was) => [...was, ...chosen].slice(0, 6));
              e.currentTarget.value = "";
            }}
          />
          {note.recording ? (
            <Recording note={note} w={w} />
          ) : (
            <>
              <textarea
                rows={1}
                placeholder={video ? w.markPlaceholderVideo : w.markPlaceholder}
                aria-label={video ? w.markPlaceholderVideo : w.markPlaceholder}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              {ready ? (
                <Button
                  variant="primary"
                  icon="send"
                  iconOnly
                  aria-label={w.save}
                  loading={saving}
                  onClick={() => void save()}
                />
              ) : (
                <Button variant="primary" icon="mic" iconOnly aria-label={w.record} onClick={() => note.rec.begin()} />
              )}
            </>
          )}
        </div>
      }
    >
      <div className="cp-sheet__body">
        <div className="cp-wherecard ac-faceline">
          <span className="cp-wherecard__thumb">
            {slide && slide.kind === "image" ? (
              <img src={ctx.files.media(slide.id)} alt="" />
            ) : (
              <Icon name="video" size={20} />
            )}
            {where.x !== null && where.y !== null && (
              <span className="cp-pin cp-pin--mini" style={{ left: `${where.x * 100}%`, top: `${where.y * 100}%` }} />
            )}
          </span>
          <span className="cp-line__words">
            <strong className="ac-captop">
              {video ? w.ofVideo(clock(where.atSeconds ?? 0)) : where.page ? w.slide(where.page) : w.wholePost}
            </strong>
            <small>{video ? w.momentOfVideo : w.pointOnImage}</small>
          </span>
        </div>
        {voice && <KeptVoice voice={voice} w={w} onRemove={() => setVoice(null)} />}
        <Chosen files={files} w={w} onRemove={(i) => setFiles((was) => was.filter((_, j) => j !== i))} />
        <Links links={links} w={w} onRemove={(l) => setLinks((was) => was.filter((x) => x !== l))} />
        <p className="cp-quiet">{w.markHint}</p>
      </div>
    </Sheet>
  );
}

function GeneralSheet({
  ctx,
  post,
  said,
  onSaid,
  onMark,
  onClose,
  onFailed,
}: {
  ctx: Ctx;
  post: ClientPost;
  said: Said;
  onSaid: Dispatch<SetStateAction<Said>>;
  /** Marks where on the art or in the video, taking along what was said. */
  onMark?: () => void;
  onClose: () => void;
  onFailed: (error: unknown) => void;
}) {
  const { w } = ctx;
  const { text, voice, files, links } = said;
  const add = (more: Partial<Said>) => {
    onSaid((was) => ({ ...was, ...more }));
    setProblem(null);
  };
  const note = useNote(ctx, (take) => add({ voice: take }));
  const [link, setLink] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const video = versionOf(post)?.media[0]?.kind === "video";
  const addLink = () => {
    const raw = link.trim();
    if (!raw) return;
    try {
      const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      if (!url.hostname.includes(".")) throw new Error("no host");
      add({ links: [...new Set([...links, url.toString()])].slice(0, 20) });
      setLink("");
    } catch {
      setProblem(w.badLink);
    }
  };
  const send = async () => {
    if (!text.trim() && !voice && files.length === 0 && links.length === 0) {
      setProblem(w.emptyRequest);
      return;
    }
    setSaving(true);
    try {
      await ctx.actions.request(post.id, {
        version: post.version,
        text,
        voice: voiceInput(voice),
        files,
        links,
      });
      ctx.say(w.sentToast);
      onSaid(NOTHING_SAID);
      onClose();
    } catch (error) {
      onFailed(error);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Sheet
      title={w.askChange}
      close={w.close}
      onClose={onClose}
      foot={
        <div className="cp-sheet__buttons">
          <Button onClick={onClose}>{w.cancel}</Button>
          <Button variant="primary" icon="send" loading={saving} disabled={note.recording} onClick={() => void send()}>
            {w.sendRequest}
          </Button>
        </div>
      }
    >
      <div className="cp-sheet__body">
        <p className="cp-quiet">{w.askChangeText(w.typeOne[post.type].toLowerCase())}</p>
        <label className="cp-field">
          <span>{w.whatToChange}</span>
          <textarea
            rows={5}
            placeholder={w.whatToChangeExample}
            value={text}
            onChange={(e) => add({ text: e.target.value })}
          />
        </label>
        {note.recording ? (
          <div className="cp-composer">
            <Recording note={note} w={w} />
          </div>
        ) : voice ? (
          <KeptVoice voice={voice} w={w} onRemove={() => add({ voice: null })} />
        ) : (
          <Button icon="mic" onClick={() => note.rec.begin()}>
            {w.record}
          </Button>
        )}
        {onMark && (
          <Button icon={video ? "clock" : "pin"} disabled={note.recording} onClick={onMark}>
            {video ? w.markMoment : w.markPoint}
          </Button>
        )}
        <button type="button" className="cp-drop" onClick={() => picker.current?.click()}>
          <Icon name="upload" size={20} />
          <strong>{w.addFiles}</strong>
          <small>{w.filesLimit}</small>
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          accept={ACCEPT}
          hidden
          onChange={(e) => {
            const chosen = [...(e.currentTarget.files ?? [])];
            add({ files: [...files, ...chosen].slice(0, 10) });
            e.currentTarget.value = "";
          }}
        />
        <Chosen files={files} w={w} onRemove={(i) => add({ files: files.filter((_, j) => j !== i) })} />
        <div className="cp-field">
          <span>{w.links}</span>
          <span className="cp-linkrow">
            <input
              placeholder={w.pasteLink}
              aria-label={w.pasteLink}
              value={link}
              onChange={(e) => setLink(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addLink();
                }
              }}
            />
            <Button size="sm" onClick={addLink}>
              {w.add}
            </Button>
          </span>
          <Links links={links} w={w} onRemove={(l) => add({ links: links.filter((x) => x !== l) })} />
        </div>
        {problem && (
          <p className="cp-problem" role="alert">
            {problem}
          </p>
        )}
      </div>
    </Sheet>
  );
}

/* ── Calendário ──────────────────────────────────────────────────────────── */

function CalendarScreen({ ctx, onOpen }: { ctx: Ctx; onOpen: (id: string) => void }) {
  const { w, data, locale, compact, files } = ctx;
  const [offset, setOffset] = useState(0);
  const today = dayKey(ctx.now);
  const days = calendarDays(ctx.now, offset);
  const posts = calendarPosts(data.posts);
  const byDay = (key: string) => posts.get(key) ?? [];
  const fmt = (key: string, options: Intl.DateTimeFormatOptions) =>
    formatDate(locale, `${key}T12:00:00`, options).replace(".", "");
  const first = days[0] ?? today;
  const last = days[34] ?? today;
  const range = `${fmt(first, { day: "numeric", month: "short" })} – ${fmt(last, { day: "numeric", month: "short", year: "numeric" })}`;
  const agendaDays = days.filter((d) => d === today || posts.has(d));
  return (
    <div className="cp-page">
      <header className="cp-head">
        <div>
          <h1 className="cp-title">{w.calendarTitle}</h1>
          <p className="cp-sub">{w.calendarText}</p>
        </div>
      </header>
      <div className="cp-calbar">
        <span className="cp-calbar__nav">
          <Button
            size="sm"
            icon="chevronLeft"
            iconOnly
            aria-label={w.earlier}
            onClick={() => setOffset((o) => o - 1)}
          />
          <Button size="sm" disabled={offset === 0} onClick={() => setOffset(0)}>
            {w.today}
          </Button>
          <Button size="sm" icon="chevronRight" iconOnly aria-label={w.later} onClick={() => setOffset((o) => o + 1)} />
        </span>
        <span className="cp-calbar__range">{range}</span>
      </div>
      {compact ? (
        <div className="cp-agenda">
          {agendaDays.map((d) => (
            <section key={d} className="cp-agenda__day">
              <h2 data-today={d === today || undefined}>
                {d === today ? w.todayDot : ""}
                {capitalize(fmt(d, { weekday: "long", day: "numeric", month: "short" }))}
              </h2>
              {byDay(d).length === 0 ? (
                <p className="cp-quiet">{w.nothingScheduled}</p>
              ) : (
                <ul className="cp-rows">
                  {byDay(d).map(({ post: p, at }) => {
                    const cover = coverOf(p, files);
                    return (
                      <li key={p.id}>
                        <button type="button" className="cp-row" onClick={() => onOpen(p.id)}>
                          <span className="cp-row__time">{hourOf(locale, at)}</span>
                          <span className="cp-thumb">{cover && <img src={cover} alt="" />}</span>
                          <span className="cp-row__words">
                            <strong>{p.title}</strong>
                            <span>{w.typeOne[p.type]}</span>
                          </span>
                          <StatusChip w={w} status={p.status} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          ))}
        </div>
      ) : (
        <section className="cp-month" aria-label={w.calendarTitle}>
          {w.weekdays.map((d) => (
            <span key={d} className="cp-month__dow" aria-hidden>
              {d}
            </span>
          ))}
          {days.map((d) => (
            <div
              key={d}
              className="cp-month__cell"
              data-today={d === today || undefined}
              data-past={d < today || undefined}
            >
              <span className="cp-month__num">{Number(d.slice(8))}</span>
              {byDay(d).map(({ post: p, at }) => (
                <button
                  key={p.id}
                  type="button"
                  className="cp-event"
                  data-status={p.status}
                  onClick={() => onOpen(p.id)}
                >
                  <span className="cp-event__time">{hourOf(locale, at)}</span>
                  <span className="cp-event__title">{p.title}</span>
                </button>
              ))}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

/* ── Postados ────────────────────────────────────────────────────────────── */

function ResultsScreen({ ctx, onOpen }: { ctx: Ctx; onOpen: (id: string) => void }) {
  const { data, w, locale } = ctx;
  const report = data.report;
  if (!report) return null;
  const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" });
  const from = Date.parse(report.from);
  const to = Date.parse(report.to);
  const posts = data.posts
    .filter((post) => {
      const at = Date.parse(post.publishedAt ?? "");
      return post.status === "published" && at > from && at <= to;
    })
    .sort((a, b) => Date.parse(b.publishedAt ?? "") - Date.parse(a.publishedAt ?? ""));
  return (
    <div className="cp-page">
      <header className="cp-head">
        <div>
          <h1 className="cp-title">{w.report.title}</h1>
          <p className="cp-sub">
            {w.report.period} · {date.formatRange(from, to)}
          </p>
        </div>
      </header>
      <dl className="cp-results">
        {(["sent", "changes", "approved", "published"] as const).map((metric) => (
          <div key={metric}>
            <dt>{w.report[metric]}</dt>
            <dd>{report.current[metric]}</dd>
            <dd>
              {w.report.previous} · {report.previous[metric]}
            </dd>
          </div>
        ))}
      </dl>
      <section className="cp-group">
        <GroupHeading title={w.report.publications} count={posts.length} />
        {posts.length ? <Rows ctx={ctx} posts={posts} onOpen={onOpen} /> : <p className="cp-sub">{w.report.empty}</p>}
      </section>
    </div>
  );
}

function PostedScreen({ ctx, onOpen }: { ctx: Ctx; onOpen: (id: string) => void }) {
  const { w, data, locale, compact, files } = ctx;
  const [offset, setOffset] = useState(0);
  const month = useMemo(() => {
    const d = new Date(ctx.now);
    return new Date(d.getFullYear(), d.getMonth() + offset, 1);
  }, [ctx.now, offset]);
  const key = ymd(month).slice(0, 7);
  const posted = data.posts
    .filter((p) => p.status === "published" && p.publishedAt && dayKey(p.publishedAt).startsWith(key))
    .sort((a, b) => Date.parse(b.publishedAt ?? "") - Date.parse(a.publishedAt ?? ""));
  const label = capitalize(formatDate(locale, month, { month: "long", year: "numeric" }));
  return (
    <div className="cp-page">
      <header className="cp-head">
        <div>
          <h1 className="cp-title">{w.postedTitle}</h1>
          <p className="cp-sub">{w.postedText}</p>
        </div>
      </header>
      <div className="cp-calbar">
        <span className="cp-calbar__nav">
          <Button
            size="sm"
            icon="chevronLeft"
            iconOnly
            aria-label={w.prevMonth}
            onClick={() => setOffset((o) => o - 1)}
          />
          <span className="cp-calbar__month">{label}</span>
          <Button
            size="sm"
            icon="chevronRight"
            iconOnly
            aria-label={w.nextMonth}
            disabled={offset >= 0}
            onClick={() => setOffset((o) => o + 1)}
          />
        </span>
      </div>
      {posted.length === 0 ? (
        <EmptyState icon="check" title={w.nothingPosted}>
          {w.nothingPostedText}
        </EmptyState>
      ) : (
        <ul className={cx("cp-posted", !compact && "cp-posted--wide")}>
          {posted.map((p) => {
            const cover = coverOf(p, files);
            const media = versionOf(p)?.media ?? [];
            return (
              <li key={p.id}>
                <Card className="cp-postedcard">
                  <button
                    type="button"
                    className="cp-postedcard__cover"
                    onClick={() => onOpen(p.id)}
                    aria-label={p.title}
                  >
                    {cover && <img src={cover} alt="" />}
                    {media[0]?.kind === "video" && (
                      <span className="cp-play" aria-hidden>
                        <Icon name="play" size={18} />
                      </span>
                    )}
                  </button>
                  <div className="cp-postedcard__body">
                    <p className="cp-postedcard__meta">
                      <Icon name={TYPE_ICON[p.type]} size={14} />
                      {w.typeOne[p.type]} · {shortWhen(locale, p.publishedAt ?? "")}
                    </p>
                    <h3 className="cp-card__title">{p.title}</h3>
                    <div className="cp-postedcard__acts">
                      <Button size="sm" icon="download" asChild>
                        <a href={files.download(p.id)} download>
                          {media[0]?.kind === "video"
                            ? w.downloadVideo
                            : media.length > 1
                              ? w.downloadImages
                              : w.downloadImage}
                        </a>
                      </Button>
                      {p.postUrl && (
                        <Button size="sm" variant="ghost" icon="external" asChild>
                          <a href={p.postUrl} target="_blank" rel="noreferrer">
                            {w.seePost}
                          </a>
                        </Button>
                      )}
                    </div>
                  </div>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/* ── Avisos ──────────────────────────────────────────────────────────────── */

function Notices({
  ctx,
  onClose,
  onOpen,
}: {
  ctx: Ctx;
  onClose: () => void;
  onOpen: (postId: string, noticeId: string) => void;
}) {
  const { w, data, now, locale } = ctx;
  const [only, setOnly] = useState<"all" | "unread">("all");
  const unread = data.notices.filter((n) => !n.read).length;
  const groups = noticeDays(data.notices, only, now, locale, w);
  const posts = useMemo(() => new Map(data.posts.map((p) => [p.id, p])), [data.posts]);
  return (
    <Sheet title={w.notices} close={w.close} onClose={onClose} side>
      <div className="cp-notice__bar">
        <Segmented
          size="sm"
          label={w.show}
          value={only}
          onValueChange={setOnly}
          options={[
            { value: "all", label: w.allNotices },
            { value: "unread", label: w.unread(unread) },
          ]}
        />
        {unread > 0 && (
          <Button variant="link" onClick={() => void ctx.actions.readNotices("all").catch(() => ctx.say(w.failed))}>
            {w.readAll}
          </Button>
        )}
      </div>
      <div className="cp-sheet__body">
        {groups.length === 0 && <p className="cp-quiet">{w.noNotices}</p>}
        {groups.map(({ key, label, list }) => (
          <section key={key} className="cp-notice__group">
            <h3>{label}</h3>
            <ul className="cp-list">
              {list.map((n) => {
                const post = posts.get(n.postId);
                const cover = post ? coverOf(post, ctx.files) : null;
                return (
                  <li key={n.id}>
                    <button
                      type="button"
                      className="cp-notice"
                      data-unread={!n.read || undefined}
                      onClick={() => onOpen(n.postId, n.id)}
                    >
                      <TeamMark ctx={ctx} />
                      <span className="cp-line__words">
                        <span>{w.notice[n.kind](post?.title ?? "", data.team.name)}</span>
                        <small>
                          {data.team.name} · {ago(w, n.at, now)}
                        </small>
                      </span>
                      {cover && (
                        <span className="cp-thumb">
                          <img src={cover} alt="" />
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </Sheet>
  );
}
