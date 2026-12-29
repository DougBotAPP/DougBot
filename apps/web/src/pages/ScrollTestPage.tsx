import {
  createDwellClock,
  newRespondentId,
  type ScrollTestFeed,
  type ScrollTestSeen,
  type ScrollTestStep,
  scrollFeedOrder,
  scrollTestStoreKey,
} from "@dougbot/client";
import { Button, Logo, Textarea } from "@dougbot/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "./scroll-test-page.css";

type Phase = "loading" | "ready" | "gone" | "failed";

interface Kept {
  respondent: string;
  done?: boolean;
}

function readKept(token: string): Kept {
  try {
    const raw = localStorage.getItem(scrollTestStoreKey(token));
    const kept = raw ? (JSON.parse(raw) as Kept) : null;
    if (kept && typeof kept.respondent === "string") return kept;
  } catch {
    // Storage refused (a private window): a fresh id, kept for this page's life only.
  }
  return { respondent: newRespondentId() };
}

function writeKept(token: string, kept: Kept) {
  try {
    localStorage.setItem(scrollTestStoreKey(token), JSON.stringify(kept));
  } catch {
    // Not kept past this page: the server still takes one answer per id.
  }
}

/** The filler posts that carry a picture-like block, so the piece isn't the only post with something to look at. */
const VISUAL_FILLERS = new Set([1, 3, 6]);

/**
 * A scroll test's feed (docs/adr/doug-0191-scroll-test.md), opened by a link someone shared by hand. No account and
 * nothing of the workspace: the piece, its caption and plain posts around it, then three questions. Answers go only
 * to the link's maker, without the respondent's name. Reads only `/f/api/<token>`.
 */
export function ScrollTestPage({ token }: { token: string }) {
  const { t, i18n } = useTranslation();
  const [phase, setPhase] = useState<Phase>("loading");
  const [feed, setFeed] = useState<ScrollTestFeed | null>(null);
  const [kept, setKept] = useState<Kept>(() => readKept(token));
  const [step, setStep] = useState<ScrollTestStep>(kept.done ? "done" : "intro");
  // A step changes what is on screen: the page starts at its top again.
  const go = (next: ScrollTestStep) => {
    setStep(next);
    window.scrollTo({ top: 0 });
  };
  const [recall, setRecall] = useState("");
  const [recallNone, setRecallNone] = useState(false);
  const [seen, setSeen] = useState<ScrollTestSeen | null>(null);
  const [understood, setUnderstood] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<"failed" | "full" | null>(null);
  const [justSent, setJustSent] = useState(false);
  const clock = useMemo(() => createDwellClock(), []);
  const measured = useRef(false);
  const onPieceShow = useCallback(
    (on: boolean) => {
      measured.current = true;
      if (on) clock.show(performance.now());
      else clock.hide(performance.now());
    },
    [clock],
  );
  const base = `/f/api/${encodeURIComponent(token)}`;

  const load = useCallback(async () => {
    setPhase("loading");
    try {
      const res = await fetch(base, { credentials: "omit", cache: "no-store" });
      if (res.status === 404) return setPhase("gone");
      if (!res.ok) return setPhase("failed");
      setFeed((await res.json()) as ScrollTestFeed);
      setPhase("ready");
    } catch {
      setPhase("failed");
    }
  }, [base]);

  useEffect(() => {
    writeKept(token, kept);
  }, [token, kept]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    document.title = t("scrollTest.page.title");
    document.documentElement.lang = i18n.language;
  }, [t, i18n.language]);

  const send = async () => {
    if (!seen || sending) return;
    setSending(true);
    setSendError(null);
    const body = JSON.stringify({
      respondent: kept.respondent,
      recall: recallNone ? null : recall.trim() || null,
      seen,
      understood: understood.trim() || null,
      dwellMs: measured.current ? Math.round(clock.total(performance.now())) : null,
    });
    try {
      const res = await fetch(`${base}/answers`, {
        method: "POST",
        credentials: "omit",
        headers: { "content-type": "application/json" },
        body,
      });
      if (res.status === 404) {
        setPhase("gone");
      } else if (res.status === 409) {
        setSendError("full");
      } else if (!res.ok) {
        setSendError("failed");
      } else {
        setKept({ ...kept, done: true });
        setJustSent(true);
        go("done");
      }
    } catch {
      setSendError("failed");
    }
    setSending(false);
  };

  if (phase !== "ready" || !feed) {
    return (
      <main className="st-page st-page--message">
        <Logo size={28} />
        {phase === "loading" && <p className="muted">{t("scrollTest.page.loading")}</p>}
        {phase === "gone" && (
          <>
            <h1 className="st-title">{t("scrollTest.page.gone")}</h1>
            <p className="muted">{t("scrollTest.page.goneHint")}</p>
          </>
        )}
        {phase === "failed" && (
          <>
            <p>{t("scrollTest.page.failed")}</p>
            <Button onClick={() => void load()}>{t("common.retry")}</Button>
          </>
        )}
      </main>
    );
  }

  const piece = `${base}/piece`;

  if (step === "done") {
    return (
      <main className="st-page st-page--message">
        <Logo size={28} />
        <h1 className="st-title">{justSent ? t("scrollTest.page.done") : t("scrollTest.page.already")}</h1>
      </main>
    );
  }

  if (step === "intro") {
    return (
      <main className="st-page st-page--message">
        <Logo size={28} />
        <h1 className="st-title">{t("scrollTest.page.title")}</h1>
        <p className="st-lead">{t("scrollTest.page.intro")}</p>
        <Button variant="primary" className="st-wide" onClick={() => go("feed")}>
          {t("scrollTest.page.start")}
        </Button>
        <p className="st-privacy small muted">{t("scrollTest.page.privacy")}</p>
      </main>
    );
  }

  if (step === "feed") {
    return (
      <main className="st-page st-page--feed">
        <p className="st-feedhint small" role="status">
          {t("scrollTest.page.feedHint")}
        </p>
        <ol className="st-feed">
          {scrollFeedOrder().map((item) =>
            item === "piece" ? (
              <li key="piece" className="st-post">
                <PostHead name={t("scrollTest.page.posts.pieceName")} hue={6} />
                {feed.caption && <p className="st-post__text">{feed.caption}</p>}
                <Piece feed={feed} src={piece} onShow={onPieceShow} />
              </li>
            ) : (
              <li key={item} className="st-post">
                <PostHead name={t(`scrollTest.page.posts.name${item}`)} hue={item} />
                <p className="st-post__text">{t(`scrollTest.page.posts.text${item}`)}</p>
                {VISUAL_FILLERS.has(item) && <div className={`st-post__art st-post__art--${item}`} aria-hidden />}
              </li>
            ),
          )}
        </ol>
        <div className="st-feedend">
          <Button
            variant="primary"
            className="st-wide"
            onClick={() => {
              clock.hide(performance.now());
              go("recall");
            }}
          >
            {t("scrollTest.page.feedDone")}
          </Button>
        </div>
      </main>
    );
  }

  return (
    <main className="st-page st-page--question">
      {step === "recall" && (
        <form
          className="st-question"
          onSubmit={(e) => {
            e.preventDefault();
            if (recall.trim()) go("seen");
          }}
        >
          <p className="st-step small muted">{t("scrollTest.page.step", { n: 1 })}</p>
          <label className="st-ask" htmlFor="st-recall">
            {t("scrollTest.page.recall")}
          </label>
          <Textarea
            id="st-recall"
            value={recall}
            onChange={(e) => setRecall(e.target.value)}
            placeholder={t("scrollTest.page.recallPlaceholder")}
            rows={4}
            maxLength={600}
            autoFocus
          />
          <div className="st-acts">
            <Button
              type="button"
              onClick={() => {
                setRecallNone(true);
                setRecall("");
                go("seen");
              }}
            >
              {t("scrollTest.page.recallNone")}
            </Button>
            <Button type="submit" variant="primary" disabled={!recall.trim()}>
              {t("scrollTest.page.next")}
            </Button>
          </div>
        </form>
      )}
      {step === "seen" && (
        <div className="st-question">
          <p className="st-step small muted">{t("scrollTest.page.step", { n: 2 })}</p>
          <Piece feed={feed} src={piece} small />
          <p className="st-ask">{t("scrollTest.page.seenQ")}</p>
          <fieldset className="st-choices">
            <legend className="ac-visually-hidden">{t("scrollTest.page.seenQ")}</legend>
            {(["yes", "no", "unsure"] as const).map((choice) => (
              <Button
                key={choice}
                onClick={() => {
                  setSeen(choice);
                  go("understood");
                }}
              >
                {t(`scrollTest.seen.${choice}`)}
              </Button>
            ))}
          </fieldset>
        </div>
      )}
      {step === "understood" && (
        <form
          className="st-question"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <p className="st-step small muted">{t("scrollTest.page.step", { n: 3 })}</p>
          <Piece feed={feed} src={piece} small />
          <label className="st-ask" htmlFor="st-understood">
            {t("scrollTest.page.understoodQ")}
          </label>
          <Textarea
            id="st-understood"
            value={understood}
            onChange={(e) => setUnderstood(e.target.value)}
            placeholder={t("scrollTest.page.understoodPlaceholder")}
            rows={3}
            maxLength={600}
          />
          {sendError && (
            <p className="st-error" role="alert">
              {t(sendError === "full" ? "scrollTest.page.full" : "scrollTest.page.failed")}
            </p>
          )}
          <div className="st-acts">
            <Button
              type="button"
              disabled={sending}
              onClick={() => {
                setUnderstood("");
                void send();
              }}
            >
              {t("scrollTest.page.understoodNone")}
            </Button>
            <Button type="submit" variant="primary" disabled={!understood.trim() || sending} loading={sending}>
              {sending ? t("scrollTest.page.sending") : t("scrollTest.page.send")}
            </Button>
          </div>
          <p className="st-privacy small muted">{t("scrollTest.page.privacy")}</p>
        </form>
      )}
    </main>
  );
}

function PostHead({ name, hue }: { name: string; hue: number }) {
  return (
    <header className="st-post__head">
      <span className={`st-post__face st-post__face--${hue % 8}`} aria-hidden>
        {name.slice(0, 1)}
      </span>
      <span className="st-post__name">{name}</span>
    </header>
  );
}

/**
 * The piece as a feed shows it. In the feed, its time at least half on screen is measured (`onShow`) and a video
 * plays muted while it is in view, as feeds play them.
 */
function Piece({
  feed,
  src,
  small,
  onShow,
}: {
  feed: ScrollTestFeed;
  src: string;
  small?: boolean;
  onShow?: (on: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !onShow || typeof IntersectionObserver === "undefined") return;
    let on = false;
    const set = (next: boolean) => {
      if (next === on) return;
      on = next;
      onShow(next);
      if (video.current) {
        if (next) void video.current.play().catch(() => {});
        else video.current.pause();
      }
    };
    const observer = new IntersectionObserver(
      ([entry]) => set(Boolean(entry && entry.intersectionRatio >= 0.5 && document.visibilityState === "visible")),
      { threshold: [0, 0.5, 1] },
    );
    observer.observe(el);
    const hidden = () => document.visibilityState !== "visible" && set(false);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", hidden);
      set(false);
    };
  }, [onShow]);
  const ratio = feed.width && feed.height ? `${feed.width} / ${feed.height}` : undefined;
  return (
    <div ref={ref} className={small ? "st-piece st-piece--small" : "st-piece"} style={{ aspectRatio: ratio }}>
      {feed.media === "video" ? (
        <video ref={video} src={src} muted loop playsInline preload="metadata" controls={small} />
      ) : (
        <img src={src} alt="" draggable={false} />
      )}
    </div>
  );
}
