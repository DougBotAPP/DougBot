import {
  CHANGELOG,
  type ChangeEntry,
  type ChangeKind,
  changesByDay,
  changeWords,
  unseenChanges,
} from "@dougbot/client/lib/changelog";
import { Button, Chip, type ChipTone, Dialog, DialogBody, Icon, type IconName } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import "./updates.css";

/**
 * Novidades (docs/adr/doug-0166-novidades.md): what changed, in people's words, with an example of each. Opened from
 * the rail's "…". The words are this instance's own, beside it, in Portuguese and English: any other language reads
 * English.
 */
const WORDS = {
  pt: {
    title: "Novidades",
    subtitle: "O que mudou no DougBot",
    kinds: { new: "Novo", better: "Melhorou", fixed: "Corrigido" } satisfies Record<ChangeKind, string>,
    ask: "Você",
    result: "O que acontece",
    try: "Experimentar",
    today: "Hoje",
    yesterday: "Ontem",
  },
  en: {
    title: "What's new",
    subtitle: "What changed in DougBot",
    kinds: { new: "New", better: "Improved", fixed: "Fixed" } satisfies Record<ChangeKind, string>,
    ask: "You",
    result: "What happens",
    try: "Try it",
    today: "Today",
    yesterday: "Yesterday",
  },
};

export type UpdatesWords = (typeof WORDS)["pt"];

export function useUpdatesWords(): UpdatesWords {
  const { i18n } = useTranslation();
  return i18n.language?.toLowerCase().startsWith("pt") ? WORDS.pt : WORDS.en;
}

/** The last entry this person saw, in this browser (a convenience: forgetting it only shows the dot again). */
const SEEN_KEY = "dougbot.updates.seen";

function readSeen(): string | null {
  try {
    return localStorage.getItem(SEEN_KEY);
  } catch {
    return null;
  }
}

/** How many entries this person hasn't seen, and a way to mark them all seen. */
export function useUnseenUpdates(): { unseen: number; markSeen: () => void } {
  const [seen, setSeen] = useState(readSeen);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => e.key === SEEN_KEY && setSeen(e.newValue);
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const markSeen = useCallback(() => {
    const newest = CHANGELOG[0]?.id ?? null;
    if (!newest) return;
    try {
      localStorage.setItem(SEEN_KEY, newest);
    } catch {
      // A private window keeps no storage: the dot just shows again next time.
    }
    setSeen(newest);
  }, []);
  return { unseen: unseenChanges(CHANGELOG, seen), markSeen };
}

function dayLabel(date: string, language: string, w: UpdatesWords): string {
  const day = new Date(`${date}T12:00:00`);
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  const diff = Math.round((today.getTime() - day.getTime()) / 86_400_000);
  if (diff === 0) return w.today;
  if (diff === 1) return w.yesterday;
  return new Intl.DateTimeFormat(language, { day: "numeric", month: "long" }).format(day);
}

export function UpdatesDialog({ orgId, onClose }: { orgId: string; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const w = useUpdatesWords();
  const navigate = useNavigate();
  const days = changesByDay(CHANGELOG);
  const go = (where: string) => {
    onClose();
    void navigate({ to: `/org/${orgId}${where}` } as never);
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => !next && onClose()}
      title={w.title}
      description={w.subtitle}
      closeLabel={t("common.close")}
      width={640}
    >
      <DialogBody>
        <div className="updates" data-updates>
          {days.map((day) => (
            <section key={day.date} className="updates__day" aria-label={dayLabel(day.date, i18n.language, w)}>
              <h3 className="updates__date">{dayLabel(day.date, i18n.language, w)}</h3>
              <ul className="updates__list">
                {day.entries.map((entry) => (
                  <UpdateCard key={entry.id} entry={entry} w={w} language={i18n.language} onTry={go} />
                ))}
              </ul>
            </section>
          ))}
        </div>
      </DialogBody>
    </Dialog>
  );
}

/** New in the brand's green, a fix as done, an improvement quiet. */
const KIND_TONE: Record<ChangeKind, ChipTone> = { new: "info", better: "neutral", fixed: "done" };

function UpdateCard({
  entry,
  w,
  language,
  onTry,
}: {
  entry: ChangeEntry;
  w: UpdatesWords;
  language: string;
  onTry: (where: string) => void;
}) {
  const words = changeWords(entry, language);
  return (
    <li className="updates__card" data-kind={entry.kind}>
      <div className="updates__head">
        <span className="updates__tile" aria-hidden="true">
          <Icon name={entry.icon as IconName} size={16} />
        </span>
        <Chip tone={KIND_TONE[entry.kind]}>{w.kinds[entry.kind]}</Chip>
      </div>
      <h4 className="updates__title">{words.title}</h4>
      <p className="updates__body">{words.body}</p>
      {words.example && (
        <div className="updates__example">
          <p className="updates__ask">
            <span className="updates__who">{w.ask}</span>
            {words.example.ask}
          </p>
          <p className="updates__result">
            <Icon name="arrowRight" size={14} />
            <span>
              <span className="updates__who">{w.result}</span>
              {words.example.result}
            </span>
          </p>
        </div>
      )}
      {entry.where && (
        <div className="updates__acts">
          <Button size="sm" variant="default" icon="arrowUpRight" onClick={() => onTry(entry.where ?? "")}>
            {w.try}
          </Button>
        </div>
      )}
    </li>
  );
}
