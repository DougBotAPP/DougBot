import { useEffect, useMemo, useState } from "react";
import {
  type VoiceReviewDraft,
  type VoiceReviewResult,
  type VoiceReviewSend,
  voiceReviewDraft,
  voiceReviewResult,
} from "./voice-review";

export type VoiceReviewOutcome =
  | { send: "audio"; result: VoiceReviewResult }
  | { send: "text"; result: VoiceReviewResult }
  | { send: "asRecorded" };

/** A web recording or an open phone sheet owns each read. A late reply cannot replace another take. */
export function useVoiceReview(
  source: object | boolean,
  read: () => Promise<string>,
  names?: readonly string[],
  allowText = true,
) {
  const [draft, setDraft] = useState<VoiceReviewDraft | null>(null);
  const [failed, setFailed] = useState(false);
  const [choice, setSend] = useState<VoiceReviewSend>("audio");
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: capture the reader and names once per recording, opening or retry
  useEffect(() => {
    setDraft(null);
    setFailed(false);
    if (!source) return;
    if (source === true) setSend("audio");
    let live = true;
    async function load() {
      try {
        const text = await read();
        if (live) setDraft(voiceReviewDraft(text, names));
      } catch {
        if (live) setFailed(true);
      }
    }
    void load();
    return () => {
      live = false;
    };
  }, [source, attempt]);
  const outcome = useMemo(() => draft && voiceReviewResult(draft), [draft]);
  const ok = source && outcome?.ok ? outcome.result : null;
  return {
    draft,
    setDraft,
    state: failed ? "failed" : draft ? "ready" : "reading",
    send: allowText ? choice : ("audio" as VoiceReviewSend),
    setSend,
    retry: () => setAttempt((n) => n + 1),
    ok,
    nothing: draft?.said === "",
    changes: ok?.changes ?? [],
  };
}
