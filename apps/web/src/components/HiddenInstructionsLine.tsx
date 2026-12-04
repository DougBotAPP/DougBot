import type { Message } from "@dougbot/client";
import { hiddenInstructionsLine } from "@dougbot/client/lib/hidden-instructions";
import { Icon } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import "./hidden-instructions-line.css";

/**
 * Pages that hid instructions for AI agents (ADR 0117, addendum): under the reply of a run that read one, a quiet line
 * naming the sites and saying their instructions were ignored. Nothing on any other message.
 */
export function HiddenInstructionsLine({ message }: { message: Message }) {
  const { t } = useTranslation();
  const line = message.author.type === "agent" ? hiddenInstructionsLine(t, message.meta) : null;
  if (!line) return null;
  return (
    <p className="hidden-line ac-iconline">
      <Icon name="shield" size={14} />
      <span className="hidden-line__t">{line}</span>
    </p>
  );
}
