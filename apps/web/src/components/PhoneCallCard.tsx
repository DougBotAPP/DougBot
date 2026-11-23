import { usePhoneCall } from "@dougbot/client";
import type { PhoneCallCard } from "@dougbot/client/lib/action-cards";
import { Icon } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "./org-context";
import "./phone-call-card.css";

/**
 * A call a person asked the Doug for, in the conversation (docs/adr/doug-0055-redesign-vidro.md): whom, "Ligando…"
 * while it goes on (read again every few seconds), then how long it lasted and what was said, folded under "Ver
 * conversa". The Doug's own message after it says what came of the call.
 */
export function PhoneCallCardView({ card }: { card: PhoneCallCard }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const call = usePhoneCall(org.id, card.call.id).data;
  const [open, setOpen] = useState(false);
  const status = call?.status ?? "calling";
  const who = card.call.target === "me" ? t("places.call.you") : (card.call.name ?? card.call.to);
  // As a speaker in the transcript, a name: "Você", never the "você" of "Ligando para você".
  const speaker = who.charAt(0).toLocaleUpperCase(i18n.language) + who.slice(1);
  const minutes = call?.seconds ? Math.max(1, Math.round(call.seconds / 60)) : null;
  return (
    <div className="vd-callcard vd-card" data-status={status}>
      <div className="vd-callcard__head">
        <span className="vd-callcard__icon">
          <Icon name="phone" size={18} />
        </span>
        <div className="vd-callcard__text">
          <b>{t("places.call.cardTitle", { who })}</b>
          <small>
            {status === "calling"
              ? t("places.call.calling", { number: card.call.to })
              : status === "ended"
                ? t("places.call.ended", { count: minutes ?? 1 })
                : t("places.call.failed")}
          </small>
        </div>
        {status === "calling" && <span className="vd-callcard__live" aria-hidden="true" />}
      </div>
      {call && call.lines.length > 0 && (
        <>
          <button type="button" className="vd-callcard__toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t("places.call.hideTranscript") : t("places.call.showTranscript")}
          </button>
          {open && (
            <ol className="vd-callcard__lines">
              {call.lines.map((l, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the call's lines, in order, never reordered
                <li key={i} data-who={l.who}>
                  <b>{l.who === "agent" ? "Doug" : speaker}</b> {l.text}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </div>
  );
}
