import { createContext, useContext, useEffect, useRef } from "react";

/** Internal channel from menus/popovers inside a `<Message>` to keep its row `content-visibility: visible` without `:has()`. */
export const MessageOpenContext = createContext<((delta: number) => void) | null>(null);

/** Reports whether a floating menu or popover nested inside a `<Message>` is currently open. */
export function useMessageOpen(open: boolean) {
  const notify = useContext(MessageOpenContext);
  const was = useRef(false);
  useEffect(() => {
    if (!notify) return;
    if (open && !was.current) {
      was.current = true;
      notify(1);
    } else if (!open && was.current) {
      was.current = false;
      notify(-1);
    }
  }, [notify, open]);
  useEffect(() => {
    return () => {
      if (was.current) {
        was.current = false;
        notify?.(-1);
      }
    };
  }, [notify]);
}
