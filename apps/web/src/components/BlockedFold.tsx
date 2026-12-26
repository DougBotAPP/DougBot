import { type Message, useBlockedPeople } from "@dougbot/client";
import { fromBlocked } from "@dougbot/client/lib/safety";
import { Button } from "@dougbot/ui";
import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "./org-context";
import "./blocked-fold.css";

const EMPTY_BLOCKED: ReadonlySet<string> = new Set();
const BlockedIdsContext = createContext<ReadonlySet<string> | null>(null);

/**
 * Shares one `useBlockedPeople` subscription across every message row in a conversation instead of
 * mounting a separate query observer and rebuilding a Set per row.
 */
export function BlockedPeopleProvider({ enabled = true, children }: { enabled?: boolean; children: ReactNode }) {
  const { org } = useOrg();
  const blocked = useBlockedPeople(org.id, enabled).data;
  const ids = useMemo<ReadonlySet<string>>(
    () => (blocked && blocked.length > 0 ? new Set(blocked.map((b) => b.userId)) : EMPTY_BLOCKED),
    [blocked],
  );
  return <BlockedIdsContext.Provider value={ids}>{children}</BlockedIdsContext.Provider>;
}

/** Shared blocked-user set when inside `BlockedPeopleProvider`, or `null` when mounted standalone. */
export function useBlockedIdsContext(): ReadonlySet<string> | null {
  return useContext(BlockedIdsContext);
}

/**
 * Whether a message is from someone the signed-in person blocked, and the line that folds it with "Mostrar"
 * (docs/adr/doug-0120-report-and-block.md). `shown` is the person's choice for this message, kept as long as the row stays.
 */
export function useBlockedFold(message: Pick<Message, "author">, enabled = true) {
  const { org } = useOrg();
  const blocked = useBlockedPeople(org.id, enabled).data;
  const ids = useMemo<ReadonlySet<string>>(
    () => (blocked && blocked.length > 0 ? new Set(blocked.map((b) => b.userId)) : EMPTY_BLOCKED),
    [blocked],
  );
  const [shown, setShown] = useState(false);
  return { folded: !shown && fromBlocked(message, ids), show: () => setShown(true) };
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
