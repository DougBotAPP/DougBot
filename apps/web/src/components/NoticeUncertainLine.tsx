import type { Message } from "@dougbot/client";
import { noticeUncertainLine } from "@dougbot/client/lib/notice-gate";
import { useTranslation } from "react-i18next";
import { ReplyNoteLine } from "./ReplyNoteLine";

/**
 * A message whose phone notification the provider didn't confirm (docs/adr/doug-0204-notice-gatekeeper.md §6): one
 * quiet line under it, so the person knows the ping may not have come; nothing is sent again.
 */
export function NoticeUncertainLine({ message }: { message: Message }) {
  const { t } = useTranslation();
  const line = noticeUncertainLine(t, message.meta);
  return line ? <ReplyNoteLine icon="info" line={line} className="notice-uncertain-line" /> : null;
}
