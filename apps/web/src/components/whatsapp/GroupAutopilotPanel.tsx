import { useWhatsAppGroupConfig } from "@dougbot/client";
import { lazy, Suspense, useState } from "react";
import { useOrg } from "@/components/org-context";
import { useGroupWords } from "./group-words";

const LazyGroupAutopilotDialog = lazy(() =>
  import("./GroupAutopilotDialog").then((m) => ({ default: m.GroupAutopilotDialog })),
);

/**
 * A WhatsApp group's autopilot (docs/adr/doug-0161-whatsapp-group-autopilot.md) for the conversation's header: its
 * name, where it stands in the reader's words, and its settings. The dialog is lazy-split off `WhatsAppPage`.
 */
export function useGroupAutopilot(chatId: string, group: boolean) {
  const { org } = useOrg();
  const w = useGroupWords();
  const config = useWhatsAppGroupConfig(org.id, chatId, group);
  const [open, setOpen] = useState(false);
  if (!group || !config.data) return null;
  const mode = config.data.configured ? config.data.autopilotMode : "default";
  return {
    name: w.open,
    mode,
    state: w.state[mode],
    open: () => setOpen(true),
    dialog: open ? (
      <Suspense fallback={null}>
        <LazyGroupAutopilotDialog config={config.data} onClose={() => setOpen(false)} w={w} />
      </Suspense>
    ) : null,
  };
}
