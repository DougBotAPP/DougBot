import { useSettings } from "@dougbot/client";
import {
  Button,
  Kbd,
  modKey,
  overLimit,
  Spinner,
  Textarea,
  type TextLimit,
  useVoiceRecorder,
  type VoiceNotice,
  type VoiceTake,
  voiceRecordingSupported,
} from "@dougbot/ui";
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useDictation } from "@/hooks/useDictation";
import { useVoiceNotice } from "@/hooks/useVoiceNotice";
import { useToast } from "@/lib/toast";
import { useOrg } from "./org-context";
import "./answer-field.css";

/** What was said goes after what is typed, in the same sentence. */
const after = (typed: string, said: string) => (typed.trim() ? `${typed.trimEnd()} ${said}` : said);

/**
 * An answer in the person's own words on an agent's card ("Outra resposta", "Responder"), the one field every such
 * card opens: written or spoken. Enter and ⌘/Ctrl+Enter send it. The microphone records with its wave, and what was
 * said lands in the field to be read; Enviar (or ⌘/Ctrl+Enter) while it records ends it and sends the words at once.
 * Where the workspace has no voice, the browser's own recognition listens, as in the composer (`useDictation`).
 * `onSend` takes the words: those just spoken are not in `value` yet.
 */
export function AnswerField({
  channelId,
  value,
  onChange,
  limit,
  disabled,
  sending,
  placeholder,
  onSend,
  onCancel,
}: {
  /** The conversation the card is in: its voice writes the words down. Null: only the browser's can. */
  channelId: string | null;
  value: string;
  onChange: (text: string) => void;
  limit: TextLimit;
  disabled: boolean;
  sending: boolean;
  /** What the field asks, where "your answer" isn't it. */
  placeholder?: string;
  onSend: (words: string) => void;
  onCancel: () => void;
}) {
  const { t, i18n } = useTranslation();
  const asks = placeholder ?? t("question.placeholder");
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const say = useVoiceNotice();
  const settings = useSettings(org.id).data;
  const field = useRef<HTMLTextAreaElement>(null);
  const wave = useRef<HTMLCanvasElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  /** The take ended and its words are on their way. */
  const [reading, setReading] = useState(false);
  /** Send was asked while it recorded or wrote the words down: they go as soon as they are here. */
  const [goes, setGoes] = useState(false);
  const latest = useRef({ value, onChange, onSend, goes });
  useLayoutEffect(() => {
    latest.current = { value, onChange, onSend, goes };
  });
  const asked = (on: boolean) => {
    latest.current.goes = on;
    setGoes(on);
  };

  const said = (words: string) => {
    const now = latest.current;
    const text = after(now.value, words);
    const send = now.goes && !overLimit(text, limit);
    asked(false);
    now.onChange(text);
    if (send) now.onSend(text.trim());
    else field.current?.focus();
  };
  const unheard = (message: string) => {
    asked(false);
    toast.show(message, "error");
    field.current?.focus();
  };

  const dictate = api.voice?.dictate;
  const recorded = Boolean(
    channelId && dictate && settings?.voiceAvailable && settings.voiceMessages && voiceRecordingSupported(),
  );
  const read = async (take: VoiceTake) => {
    if (!dictate || !channelId) return;
    setReading(true);
    const language = i18n.language.split("-")[0] ?? null;
    let text: string | null = null;
    let failed = false;
    try {
      const res = await dictate(org.id, channelId, {
        blob: take.blob,
        durationMs: take.durationMs,
        language,
      });
      text = res.text;
    } catch {
      failed = true;
    }
    if (!alive.current) return;
    setReading(false);
    if (failed) unheard(t("composer.dictation.failed"));
    else if (text?.trim()) said(text.trim());
    else unheard(t("composer.dictation.nothing"));
  };
  const {
    active: recActive,
    phase: recPhase,
    timer: recTimer,
    send: recSend,
    discard: recDiscard,
    micProps,
  } = useVoiceRecorder(
    recorded
      ? {
          allowed: async () => {
            const { allowed } = await api.voice.allowed(org.id).catch(() => ({ allowed: true }));
            if (!allowed) toast.show(t("voice.limit"));
            return allowed;
          },
          onTake: (take) => void read(take),
          onNotice: (notice: VoiceNotice) => {
            asked(false);
            say(notice);
            field.current?.focus();
          },
          // Enter ends the take and writes it in; with ⌘/Ctrl it goes too. The recorder itself ends it.
          onKey: (e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) asked(true);
            return false;
          },
        }
      : undefined,
    wave,
  );
  const browser = useDictation({
    orgId: org.id,
    channelId: channelId ?? "",
    server: false,
    onText: said,
    onError: unheard,
  });
  const dictation = recorded ? undefined : browser;
  const listening = recActive || dictation?.state === "listening";
  const working = reading || dictation?.state === "working";

  const ready = Boolean(value.trim()) && !overLimit(value, limit);
  const send = () => {
    if (disabled || sending || goes) return;
    if (listening || working) {
      asked(true);
      if (recActive) void recSend();
      else if (listening) dictation?.onToggle();
      return;
    }
    if (ready) onSend(value.trim());
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    const fast = e.metaKey || e.ctrlKey;
    // On a button, Enter alone presses it.
    if (!fast && (e.shiftKey || e.target !== field.current)) return;
    e.preventDefault();
    send();
  };
  const dictationLabel = dictation?.labels[dictation.state === "listening" ? "stop" : "start"];
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: ⌘/Ctrl+Enter sends from any of its controls
    <div className="answer" onKeyDown={onKeyDown}>
      <Textarea
        ref={field}
        rows={2}
        autoGrow
        autoFocus
        value={value}
        limit={limit}
        placeholder={asks}
        aria-label={asks}
        disabled={disabled || sending}
        onChange={(e) => onChange(e.target.value)}
      />
      <div className="answer__acts">
        <Button
          size="sm"
          variant="primary"
          aria-keyshortcuts="Meta+Enter Control+Enter"
          disabled={disabled || (!ready && !listening && !working)}
          loading={sending || goes}
          onClick={send}
        >
          {t("channel.send")}
        </Button>
        {recActive ? (
          // biome-ignore lint/a11y/useSemanticElements: a recording's controls, named as one
          <div className="answer__take" role="group" aria-label={t("voice.recording")}>
            <span className="ac-composer__voice-dot" aria-hidden="true" />
            <span ref={recTimer} className="answer__time">
              0:00
            </span>
            <canvas ref={wave} className="ac-composer__wave" />
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="trash"
              aria-label={t("voice.discard")}
              aria-keyshortcuts="Escape"
              title={t("voice.discard")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => recDiscard(true)}
            />
            <Button
              size="sm"
              iconOnly
              icon="check"
              aria-label={t("composer.dictation.stop")}
              aria-keyshortcuts="Enter"
              title={t("composer.dictation.stop")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void recSend()}
            />
          </div>
        ) : working ? (
          <span className="answer__reading" role="status">
            <Spinner size={14} />
            <span>{t("composer.dictation.working")}</span>
          </span>
        ) : (
          <>
            <Button size="sm" variant="ghost" disabled={disabled || sending} onClick={onCancel}>
              {t("common.cancel")}
            </Button>
            <span className="answer__keys" aria-hidden="true">
              <Kbd>{modKey()}</Kbd>
              <Kbd>↵</Kbd>
            </span>
            {(recorded || dictation) && (
              <Button
                size="sm"
                variant={listening ? "primary" : undefined}
                iconOnly
                icon="mic"
                className="answer__mic"
                aria-pressed={listening}
                aria-label={dictationLabel && listening ? dictationLabel : t("voice.record")}
                title={dictationLabel && listening ? dictationLabel : t("voice.record")}
                disabled={disabled || sending}
                loading={recPhase === "starting"}
                // The field keeps the focus: Enter and Esc stay where the person is writing.
                onMouseDown={(e) => e.preventDefault()}
                {...(dictation ? { onClick: dictation.onToggle } : micProps)}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
