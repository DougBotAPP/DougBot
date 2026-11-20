import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";

/**
 * The work behind an agent's reply, folded (docs/adr/doug-0046-conversation-without-technique.md): a quiet "Ver
 * detalhes" under the reply, closed by default, opening on its steps and the screens' trails. The reply reads alone;
 * what it did, how and with which tools is one click away for whoever wants it. What is for the person (approvals,
 * files, blocks, questions) never goes in here.
 *
 * `lead`: what the reply delivered (`ProofLine`, docs/adr/doug-0040-proof-on-delivery.md), on the same line before the
 * toggle, so a reply has one quiet line under it, never two: the proof first, for the person, then the way to the
 * steps, in the same type.
 */
export function WorkDetails({ lead, children }: { lead?: ReactNode; children: ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className="work-details">
      <div className="work-details__head">
        {lead}
        <button type="button" className="work-details__toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {t(open ? "chat.work.hideDetails" : "chat.work.details")}
        </button>
      </div>
      {open && <div className="work-details__body">{children}</div>}
    </div>
  );
}
