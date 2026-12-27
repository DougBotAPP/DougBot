import { type Message, useBlockedPeople } from "@dougbot/client";
import { fromBlocked } from "@dougbot/client/lib/safety";
import { Button } from "@dougbot/ui";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "./org-context";
import "./blocked-fold.css";

/**
 * Whether a message is from someone the signed-in person blocked, and the line that folds it with "Mostrar"
 * (docs/adr/doug-0120-report-and-block.md). `shown` is the person's choice for this message, kept as long as the row stays.
 */
export function useBlockedFold(message: Pick<Message, "author">, enabled = true) {
  const { org } = useOrg();
  // Agents can never be blocked people: avoid subscribing every agent message row to the blocked-people query.
  const active = enabled && message.author.type === "person";
  const blocked = useBlockedPeople(org.id, active).data;
  const ids = useMemo(() => (blocked?.length ? new Set(blocked.map((b) => b.userId)) : null), [blocked]);
  const [shown, setShown] = useState(false);
  return { folded: !shown && ids !== null && fromBlocked(message, ids), show: () => setShown(true) };
}

export function BlockedFold({ onShow }: { onShow: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="blocked-fold small muted">
      <span className="blocked-fold__text">{t("safety.blockedMessage")}</span>
      <Button size="sm" variant="ghost" onClick={onShow}>
        {t("safety.show")}
      </Button>
    </div>
  );
}
