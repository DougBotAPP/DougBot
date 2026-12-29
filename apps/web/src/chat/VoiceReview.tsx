import { useApi } from "@dougbot/client";
import {
  resetVoiceReview,
  setVoiceReviewValue,
  type VoiceReviewDraft,
  type VoiceReviewResult,
  type VoiceReviewSend,
  voiceFactKey,
  voiceReviewDraft,
  voiceReviewFieldState,
  voiceReviewParts,
  voiceReviewResult,
} from "@dougbot/client/lib/voice-review";
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  RadioCard,
  RadioGroup,
  Spinner,
  VoicePlayer,
  type VoiceTake,
} from "@dougbot/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import "./voice-review.css";

/** What the dialog hands back when the person sends. */
export type VoiceReviewOutcome =
  | { send: "audio"; result: VoiceReviewResult }
  | { send: "text"; result: VoiceReviewResult }
  | { send: "asRecorded" };

/**
 * The voice eraser (ADR 0100, addendum 2026-12-15): a take read back before it goes. Its words (`voice.dictate`, the
 * same engine the message would use) show as text with a field on each fact (names, prices, dates, quantities, times);
 * only those change, nothing is recorded again and no voice is made. It goes as the audio with the corrected words as
 * the message's text, or as the corrected text alone, and the choice says plainly which.
 */
export function VoiceReview({
  orgId,
  channelId,
  take,
  language,
  names,
  onDone,
  onDiscard,
}: {
  orgId: string;
  channelId: string;
  take: VoiceTake;
  language: string | null;
  /** The workspace's people and agents: their names are fields wherever they are said. */
  names: readonly string[];
  onDone: (outcome: VoiceReviewOutcome) => void;
  onDiscard: () => void;
}) {
  const { t } = useTranslation();
  const api = useApi();
  const [state, setState] = useState<"reading" | "failed" | "ready">("reading");
  const [draft, setDraft] = useState<VoiceReviewDraft | null>(null);
  const [send, setSend] = useState<VoiceReviewSend>("audio");
  const [attempt, setAttempt] = useState(0);
  const [url, setUrl] = useState<string>("");
  useEffect(() => {
    const next = URL.createObjectURL(take.blob);
    setUrl(next);
    return () => {
      URL.revokeObjectURL(next);
    };
  }, [take.blob]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: read once per take and per "Tentar de novo" (`attempt`)
  useEffect(() => {
    let live = true;
    setState("reading");
    const dictate = api.voice.dictate;
    if (!dictate) {
      setState("failed");
      return;
    }
    dictate(orgId, channelId, { blob: take.blob, durationMs: take.durationMs, language })
      .then(({ text }) => {
        if (!live) return;
        setDraft(voiceReviewDraft(text, names));
        setState("ready");
      })
      .catch(() => {
        if (live) setState("failed");
      });
    return () => {
      live = false;
    };
  }, [take, attempt]);

  const outcome = draft ? voiceReviewResult(draft) : null;
  const ok = outcome?.ok ? outcome.result : null;
  const nothing = state === "ready" && draft !== null && !draft.said;
  const changes = ok?.changes ?? [];
  const canSend = state === "ready" && Boolean(ok);

  const go = () => {
    if (ok) onDone({ send, result: ok });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onDiscard();
      }}
      title={t("voiceReview.title")}
      description={t("voiceReview.intro")}
      closeLabel={t("common.close")}
      // The take lives only here now: Esc or a press outside never throws it away, only its own buttons and ×.
      unsaved
      width={600}
      className="voice-review"
    >
      <DialogBody className="voice-review__body">
        <VoicePlayer
          src={url}
          peaks={take.peaks}
          durationMs={take.durationMs}
          className="voice-review__player"
          labels={{
            play: t("voice.play"),
            pause: t("voice.pausePlay"),
            seek: t("voice.seek"),
            speed: (speed) => t("voice.speedAt", { speed }),
            expired: t("voice.expired"),
            showText: t("voice.showText"),
            hideText: t("voice.hideText"),
            cantPlay: t("voice.cantPlay"),
            retry: t("common.retry"),
          }}
        />
        {state === "reading" && (
          <div className="voice-review__state" aria-live="polite">
            <Spinner />
            <span>{t("voiceReview.reading")}</span>
            <span className="voice-review__ghost" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          </div>
        )}
        {state === "failed" && (
          <div className="voice-review__state voice-review__state--failed" role="alert">
            <span>{t("voiceReview.failed")}</span>
            <Button variant="default" size="sm" icon="refresh" onClick={() => setAttempt((n) => n + 1)}>
              {t("voiceReview.retry")}
            </Button>
          </div>
        )}
        {nothing && <p className="voice-review__state">{t("voiceReview.nothingHeard")}</p>}
        {state === "ready" && draft && draft.said && (
          <>
            <WordsWithFields draft={draft} onChange={setDraft} />
            {draft.facts.length === 0 ? (
              <p className="voice-review__note">{t("voiceReview.noFacts")}</p>
            ) : (
              <div className="voice-review__changes" aria-live="polite">
                <span className="voice-review__label">{t("voiceReview.changes")}</span>
                {changes.length === 0 ? (
                  <span className="voice-review__note">{t("voiceReview.noChanges")}</span>
                ) : (
                  <>
                    <ul className="voice-review__list">
                      {changes.map((c) => (
                        <li key={`${c.kind}:${c.from}`} className="voice-review__change" data-kind={c.kind}>
                          <span className="voice-review__kind">{t(voiceFactKey(c.kind))}</span>
                          <s>{c.from}</s>
                          <span aria-hidden="true">→</span>
                          <strong>{c.to}</strong>
                        </li>
                      ))}
                    </ul>
                    <Button variant="ghost" size="sm" icon="undo" onClick={() => setDraft(resetVoiceReview(draft))}>
                      {t("voiceReview.undoAll")}
                    </Button>
                  </>
                )}
              </div>
            )}
            <fieldset className="voice-review__send">
              <legend className="voice-review__label">{t("voiceReview.sendAs")}</legend>
              <RadioGroup value={send} onValueChange={setSend} className="voice-review__options">
                <RadioCard
                  id="voice-review-audio"
                  value="audio"
                  checked={send === "audio"}
                  title={t("voiceReview.asAudio")}
                  description={t("voiceReview.asAudioHint")}
                />
                <RadioCard
                  id="voice-review-text"
                  value="text"
                  checked={send === "text"}
                  title={t("voiceReview.asText")}
                  description={t("voiceReview.asTextHint")}
                />
              </RadioGroup>
            </fieldset>
            {ok && (
              <blockquote className="voice-review__preview" data-send={send}>
                {ok.text}
              </blockquote>
            )}
          </>
        )}
      </DialogBody>
      <DialogFooter
        note={
          <Button variant="ghost" size="sm" icon="trash" className="voice-review__discard" onClick={onDiscard}>
            {t("voiceReview.discard")}
          </Button>
        }
      >
        {(state === "failed" || nothing) && (
          <Button variant="primary" onClick={() => onDone({ send: "asRecorded" })}>
            {t("voiceReview.sendAsRecorded")}
          </Button>
        )}
        {state !== "failed" && !nothing && (
          <Button variant="primary" icon="send" disabled={!canSend} onClick={go}>
            {send === "text" ? t("voiceReview.sendText") : t("voiceReview.sendAudio")}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}

/** The words as said, with a field on each fact; a changed one shows what was said under it. */
function WordsWithFields({ draft, onChange }: { draft: VoiceReviewDraft; onChange: (d: VoiceReviewDraft) => void }) {
  const { t } = useTranslation();
  const parts = voiceReviewParts(draft);
  return (
    <p className="voice-review__words">
      {parts.map((part) => {
        if ("text" in part) return <span key={part.key}>{part.text}</span>;
        const fact = draft.facts[part.fact];
        if (!fact) return null;
        const value = draft.values[part.fact] ?? "";
        const state = voiceReviewFieldState(draft, part.fact);
        const kind = t(voiceFactKey(fact.kind));
        return (
          <span key={part.key} className="voice-review__fact" data-kind={fact.kind} data-state={state}>
            <input
              className="voice-review__field"
              value={value}
              maxLength={80}
              spellCheck={false}
              aria-label={t("voiceReview.field", { kind, said: fact.text })}
              aria-invalid={state === "empty" || undefined}
              title={state === "fixed" ? t("voiceReview.wasSaid", { said: fact.text }) : kind}
              style={{ width: `${Math.max(value.length, 2) + 1.5}ch` }}
              onChange={(e) => onChange(setVoiceReviewValue(draft, part.fact, e.target.value))}
              onKeyDown={(e) => {
                // Esc puts back what was said before it closes anything.
                if (e.key === "Escape" && state !== "said") {
                  e.preventDefault();
                  e.stopPropagation();
                  onChange(setVoiceReviewValue(draft, part.fact, fact.text));
                }
              }}
            />
            {state === "fixed" && <span className="voice-review__was">{fact.text}</span>}
            {state === "empty" && (
              <span className="voice-review__was voice-review__was--empty">{t("voiceReview.emptyField")}</span>
            )}
          </span>
        );
      })}
    </p>
  );
}
