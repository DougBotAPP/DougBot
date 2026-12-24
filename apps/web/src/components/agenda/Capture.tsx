import {
  type AgendaPlanning,
  type AgendaTaskInput,
  useAgendaWrite,
  useChannels,
  useIssueProjects,
  useSettings,
} from "@dougbot/client";
import { shortLength } from "@dougbot/client/lib/agenda";
import type { Phrase, PhraseMark } from "@dougbot/client/lib/agenda-phrase";
import { formatTime } from "@dougbot/client/lib/format";
import { Button, Icon, type IconName } from "@dougbot/ui";
import { type ReactNode, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { useActors } from "@/components/actors";
import { useOrg } from "@/components/org-context";
import { useDictation } from "@/hooks/useDictation";
import { useToast } from "@/lib/toast";
import { repeatWords, whenWords } from "./words";

/** The task being written, for the day to show where it would go. */
export interface Draft {
  title: string;
  ymd: string | null;
  time: number | null;
  minutes: number;
  agentId: string | null;
}

/**
 * One line to write a task as one says it: the day, the time, how long, how often and the project are read as it is
 * typed and shown under it. A press on a piece takes it back into the title; a time that is taken offers the next free.
 */
export function Capture({
  now,
  planning,
  agents,
  onDraft,
  onAdd,
}: {
  now: Date;
  planning: AgendaPlanning;
  agents: { id: string; name: string; handle?: string }[];
  onDraft: (draft: Draft | null) => void;
  onAdd: (input: AgendaTaskInput, agentId: string | null) => Promise<boolean>;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const actors = useActors();
  const input = useRef<HTMLInputElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const projects = useIssueProjects(org.id).data?.projects ?? [];
  const settings = useSettings(org.id).data;
  // The workspace's voice writes a recording down for a conversation the person reads; nothing is posted there.
  const channelId = useChannels(org.id).data?.[0]?.id ?? "";

  const line = useAgendaWrite({ now, planning, onAdd, language: i18n.language, projects, agents });
  const { text, phrase, day, time, minutes, noDay, past, clash, offerAt, saving, change, submit, drop } = line;

  // Once sent, the task itself takes its place.
  const draftKey = text.trim() && !saving ? JSON.stringify([phrase.title, day, time, minutes, phrase.agentId]) : "";
  const say = useRef(onDraft);
  say.current = onDraft;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the draft is its key
  useEffect(() => {
    say.current(draftKey ? { title: phrase.title, ymd: day, time, minutes, agentId: phrase.agentId } : null);
  }, [draftKey]);
  useEffect(() => () => say.current(null), []);

  const dictation = useDictation({
    orgId: org.id,
    channelId,
    server: Boolean(channelId && settings?.voiceAvailable && settings.voiceMessages),
    onText: (said) => {
      line.say(said);
      input.current?.focus();
    },
    onError: (message) => toast.show(message, "error"),
  });

  const listening = dictation?.state === "listening";

  return (
    <form
      className="agenda-write"
      onSubmit={(e) => {
        e.preventDefault();
        void submit().then(() => input.current?.focus());
      }}
    >
      <div className="agenda-write__line">
        <div className="agenda-write__field">
          <div className="agenda-write__mirror" aria-hidden="true" ref={mirror}>
            {marked(text, phrase)}
          </div>
          <input
            ref={input}
            value={text}
            aria-label={t("agenda.write.label")}
            placeholder={t("agenda.write.example")}
            autoComplete="off"
            spellCheck={false}
            maxLength={300}
            onChange={(e) => change(e.target.value)}
            onScroll={(e) => {
              if (mirror.current) mirror.current.style.transform = `translateX(${-e.currentTarget.scrollLeft}px)`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && text) {
                e.preventDefault();
                e.stopPropagation();
                change("");
              }
            }}
          />
        </div>
        {dictation && (
          <Button
            type="button"
            variant="ghost"
            iconOnly
            icon={listening ? "stop" : "mic"}
            aria-label={listening ? t("agenda.write.listening") : t("agenda.write.talk")}
            aria-pressed={listening}
            loading={dictation.state === "working"}
            onClick={dictation.onToggle}
          />
        )}
        <Button
          variant="primary"
          type="submit"
          iconOnly
          icon="send"
          aria-label={t("agenda.write.add")}
          disabled={!phrase.title}
          loading={saving}
        />
      </div>
      <div className="agenda-write__read" data-on={text.trim() ? "" : undefined} inert={!text.trim()}>
        <div>
          <div className="agenda-write__facts" aria-live="polite">
            {phrase.day ? (
              <Piece
                icon="calendar"
                phrase={phrase}
                kinds={phrase.repeat ? [] : time !== null ? ["time", "day"] : ["day"]}
                onDrop={drop}
              >
                {whenWords(t, i18n.language, phrase.day, time, now)}
              </Piece>
            ) : (
              <button
                type="button"
                className="agenda-fact"
                title={t("agenda.write.changeDay", { day: noDay ? t("agenda.task.today") : t("agenda.write.noDay") })}
                onClick={line.toggleDay}
              >
                <Icon name="calendar" size={16} />
                {day ? whenWords(t, i18n.language, day, time, now) : t("agenda.write.noDay")}
              </button>
            )}
            {phrase.minutes !== null && (
              <Piece icon="clock" phrase={phrase} kinds={["length"]} onDrop={drop}>
                {shortLength(phrase.minutes)}
              </Piece>
            )}
            {phrase.repeat && day && (
              <Piece icon="repeat" phrase={phrase} kinds={["repeat"]} onDrop={drop}>
                {repeatWords(t, i18n.language, { ...phrase.repeat, timezone: "UTC", start: day })}
              </Piece>
            )}
            {phrase.priority && (
              <Piece icon="flag" phrase={phrase} kinds={["priority"]} onDrop={drop}>
                {t("agenda.write.high")}
              </Piece>
            )}
            {phrase.projectId && (
              <Piece icon="folder" phrase={phrase} kinds={["project"]} onDrop={drop}>
                {projects.find((p) => p.id === phrase.projectId)?.name}
              </Piece>
            )}
            {phrase.agentId && (
              <Piece phrase={phrase} kinds={["agent"]} onDrop={drop}>
                <ActorAvatar
                  actor={{ type: "agent", id: phrase.agentId }}
                  size="xs"
                  name={actors.name({ type: "agent", id: phrase.agentId })}
                />
                {t("agenda.write.agent", { name: actors.name({ type: "agent", id: phrase.agentId }) })}
              </Piece>
            )}
            {past && <span className="agenda-fact agenda-late">{t("agenda.write.past")}</span>}
            {line.checking && <span className="agenda-fact">{t("agenda.write.checking")}</span>}
            {line.checkAgain && (
              <>
                <span className="agenda-fact agenda-late">{t("agenda.write.checkFailed")}</span>
                <button type="button" className="agenda-fact agenda-fact--offer" onClick={line.checkAgain}>
                  {t("common.retry")}
                </button>
              </>
            )}
            {clash && (
              <span className="agenda-fact agenda-late">{t("agenda.write.clash", { title: clash.title })}</span>
            )}
            {offerAt !== null && (
              <button
                type="button"
                className="agenda-fact agenda-fact--offer"
                onClick={() => {
                  line.takeOffer();
                  input.current?.focus();
                }}
              >
                {t(time === null ? "agenda.write.fits" : "agenda.write.use", {
                  time: formatTime(i18n.language, offerAt),
                })}
              </button>
            )}
          </div>
        </div>
      </div>
    </form>
  );
}

/** The words with what was understood of them marked. */
function marked(text: string, phrase: Phrase) {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of phrase.marks) {
    out.push(text.slice(at, m.start), <mark key={m.start}>{text.slice(m.start, m.end)}</mark>);
    at = m.end;
  }
  out.push(text.slice(at));
  return out;
}

/** What was understood: a press says it isn't that, and its words go back into the title. */
function Piece({
  icon,
  phrase,
  kinds,
  onDrop,
  children,
}: {
  icon?: IconName;
  phrase: Phrase;
  /** The pieces behind it, the one to take off first; none: nothing of its own to take off. */
  kinds: Phrase["marks"][number]["kind"][];
  onDrop: (mark: PhraseMark) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const mark = kinds.map((k) => phrase.marks.find((m) => m.kind === k)).find(Boolean);
  const words = (
    <>
      {icon && <Icon name={icon} size={16} />}
      {children}
    </>
  );
  if (!mark) return <span className="agenda-fact">{words}</span>;
  return (
    <button
      type="button"
      className="agenda-fact"
      title={t("agenda.write.drop", { words: mark.text })}
      onClick={() => onDrop(mark)}
    >
      {words}
    </button>
  );
}
