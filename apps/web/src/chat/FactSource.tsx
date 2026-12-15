import type { Message } from "@dougbot/client";
import { FactContext, type PickedFact, useFacts } from "@dougbot/client/lib/origins";
import { useFactDetail } from "@dougbot/client/lib/use-fact-detail";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { FileRef } from "./FileRef";
import { MessageRef } from "./MessageRef";
import "./fact-source.css";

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
  const { t } = useTranslation();
  const { org } = useOrg();
  const { chat, file, url, detail, kind, quote, page } = useFactDetail(org.id, message, fact);
  return (
    <aside className="fact-detail" aria-live="polite">
      <div>
        <strong>{t(`origin.${kind}`)}</strong>{" "}
        <button type="button" className="ac-link" onClick={close}>
          {t("common.close")}
        </button>
      </div>
      {url ? (
        <a href={url} target="_blank" rel="noopener noreferrer">
          {detail}
        </a>
      ) : (
        detail
      )}
      {chat && <MessageRef link={chat} />}
      {file && <FileRef link={file} />}
      {page && t("origin.page", { page })}
      {quote && <q>{quote}</q>}
    </aside>
  );
}
