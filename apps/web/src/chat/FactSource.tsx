import type { Message } from "@dougbot/client";
import { FactContext, type PickedFact, useFacts } from "@dougbot/client/lib/origins";
import { useFactDetail } from "@dougbot/client/lib/use-fact-detail";
import { Button, Icon, type IconName } from "@dougbot/ui";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { FileRef } from "./FileRef";
import { MessageRef } from "./MessageRef";
import "./fact-source.css";

/** One glyph per kind of source, so where a fact came from reads before its words. */
const KIND_ICON: Record<string, IconName> = {
  chat: "message",
  document: "document",
  web: "globe",
  integration: "plug",
  memory: "book",
  inference: "sparkle",
  unknown: "question",
};

/** A memory's day in the reader's words ("1 de dezembro de 2026"), never the stored ISO date. */
export function factDay(date: string, language: string) {
  const day = new Date(`${date}T12:00:00`);
  return Number.isNaN(day.getTime())
    ? date
    : day.toLocaleDateString(language, { day: "numeric", month: "long", year: "numeric" });
}

export function FactSource({ message, children }: { message: Message; children: ReactNode }) {
  const { reader, chosen, close } = useFacts(message);
  if (!reader) return children;
  return (
    <>
      <FactContext.Provider value={reader}>{children}</FactContext.Provider>
      {chosen && <Detail message={message} fact={chosen} close={close} />}
    </>
  );
}

function Detail({ message, fact, close }: { message: Message; fact: PickedFact; close: () => void }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const { chat, file, url, detail, kind, quote, page } = useFactDetail(org.id, message, fact);
  const shown = kind === "memory" && detail ? factDay(detail, i18n.language) : detail;
  return (
    <aside className="fact-detail" data-kind={kind} aria-live="polite">
      <div className="fact-detail__head">
        <span className="ac-iconline fact-detail__kind">
          <Icon name={KIND_ICON[kind] ?? "question"} size={16} />
          <strong>{t(`origin.${kind}`)}</strong>
        </span>
        <Button size="sm" variant="ghost" icon="close" aria-label={t("common.close")} onClick={close} />
      </div>
      {url ? (
        <a className="ac-link fact-detail__link" href={url} target="_blank" rel="noopener noreferrer">
          {shown}
          <Icon name="external" size={14} />
        </a>
      ) : shown ? (
        <span className="fact-detail__line">{shown}</span>
      ) : null}
      {chat && <MessageRef link={chat} />}
      {file && <FileRef link={file} />}
      {page && <span className="fact-detail__line">{t("origin.page", { page })}</span>}
      {quote && <q className="fact-detail__quote">{quote}</q>}
    </aside>
  );
}
