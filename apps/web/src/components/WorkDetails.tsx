import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";

/**
 * The work behind an agent's reply, folded (docs/adr/doug-0038-conversation-without-technique.md): a quiet "Ver
 * detalhes" under the reply, closed by default, opening on its steps and the screens' trails. The reply reads alone;
 * what it did, how and with which tools is one click away for whoever wants it. What is for the person (approvals,
 * files, blocks, questions) never goes in here.
 */
export function WorkDetails({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className="work-details">
      <button
        type="button"
        className="ac-link ac-link--muted work-details__toggle"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {t(open ? "chat.work.hideDetails" : "chat.work.details")}
      </button>
      {open && <div className="work-details__body">{children}</div>}
    </div>
  );
}
