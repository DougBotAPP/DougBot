import type { Message } from "@dougbot/client";
import { hiddenInstructionsLine, hiddenSitesOf } from "@dougbot/client/lib/hidden-instructions";
import { useTranslation } from "react-i18next";
import { ReplyNoteLine } from "./ReplyNoteLine";

/**
 * Pages that hid instructions for AI agents (ADR 0117, addendum) on the phone: under the reply of a run that read one,
 * a quiet line naming the sites and saying their instructions were ignored. The web's `HiddenInstructionsLine`.
 */
export function HiddenInstructionsLine({ message }: { message: Message }) {
  if (message.author.type !== "agent" || hiddenSitesOf(message.meta).length === 0) return null;
  return <HiddenInstructionsLineBody message={message} />;
}

function HiddenInstructionsLineBody({ message }: { message: Message }) {
  const { t } = useTranslation();
  const line = hiddenInstructionsLine(t, message.meta);
  return line ? <ReplyNoteLine icon="shield" line={line} /> : null;
}
