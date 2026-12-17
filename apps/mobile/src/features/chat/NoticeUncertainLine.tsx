import type { Message } from "@dougbot/client";
import { noticeUncertainLine } from "@dougbot/client/lib/notice-gate";
import { useTranslation } from "react-i18next";
import { ReplyNoteLine } from "./ReplyNoteLine";

/** A message whose phone notification wasn't confirmed (doug-0204 §6), on the phone. The web's `NoticeUncertainLine`. */
export function NoticeUncertainLine({ message }: { message: Message }) {
  const { t } = useTranslation();
  const line = noticeUncertainLine(t, message.meta);
  return line ? <ReplyNoteLine icon="info" line={line} /> : null;
}
