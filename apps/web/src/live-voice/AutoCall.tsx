import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useLiveVoiceActions } from "./live-voice-context";

const LazyNeedsKeyDialog = lazy(() => import("./LiveVoice").then((m) => ({ default: m.NeedsKeyDialog })));

/**
 * A live call with an agent asked for from elsewhere (Doug Central's "Voz ao vivo", docs/adr/doug-0212-doug-central.md,
 * addendum 2026-12-18): started once the workspace says whether live voice works here, exactly as the conversation's own
 * call button starts it; where it doesn't, the same dialog says why and how to turn it on.
 */
export function AutoCall({
  agentId,
  channelId,
  onStarted,
}: {
  agentId: string;
  channelId: string;
  onStarted: () => void;
}) {
  const live = useLiveVoiceActions();
  const { org } = useOrg();
  const name = useDirectory(org.id).agentById.get(agentId)?.name ?? "";
  const [needsKey, setNeedsKey] = useState(false);
  const asked = useRef(false);
  useEffect(() => {
    if (!live || asked.current) return;
    asked.current = true;
    live.callAgentOr(agentId, channelId, () => setNeedsKey(true));
    onStarted();
  }, [live, agentId, channelId, onStarted]);
  if (!needsKey) return null;
  return (
    <Suspense fallback={null}>
      <LazyNeedsKeyDialog name={name} onClose={() => setNeedsKey(false)} />
    </Suspense>
  );
}
