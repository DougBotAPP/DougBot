import { useChannels, useDms } from "@dougbot/client";
import { titledWithUnread, unreadTotal } from "@dougbot/client/lib/unread";
import { useCallback, useEffect, useRef } from "react";
import { useWhatsAppUnread } from "@/hooks/useWhatsAppUnread";
import { observeDocumentTitle } from "@/lib/title-observer";

/**
 * The tab's title carries the unread total, "(3) DougBot" (unread DM messages, mentions of me and unread WhatsApp
 * messages, what the sidebar's numbers add up to; DMs with `hiddenAgents` left out, as the sidebar leaves them), over whatever title a
 * page sets.
 */
export function useUnreadTitle(orgId: string, hiddenAgents: ReadonlySet<string>) {
  const channels = useChannels(orgId).data;
  const dms = useDms(orgId).data;
  const total = unreadTotal(channels ?? [], dms ?? [], hiddenAgents) + useWhatsAppUnread(orgId);
  const totalRef = useRef(total);
  totalRef.current = total;
  const mine = useRef("");
  // The whole title written last: a page's own "(4) …" is never taken for our "(4) " (`titledWithUnread`).
  const written = useRef<string | undefined>(undefined);
  const apply = useCallback((count: number) => {
    const next = titledWithUnread(document.title, count, mine.current, written.current);
    mine.current = next.prefix;
    written.current = next.title;
    if (next.title !== document.title) document.title = next.title;
  }, []);

  useEffect(() => {
    apply(total);
  }, [total, apply]);

  const hasUnread = total > 0;
  useEffect(() => {
    if (!hasUnread) return;
    // Pages set their own titles: put the total back in front each time while unreads exist.
    return observeDocumentTitle(() => apply(totalRef.current));
  }, [hasUnread, apply]);

  useEffect(
    () => () => {
      if (mine.current) {
        const next = titledWithUnread(document.title, 0, mine.current, written.current).title;
        if (next !== document.title) document.title = next;
      }
      mine.current = "";
      written.current = undefined;
    },
    [],
  );
}
