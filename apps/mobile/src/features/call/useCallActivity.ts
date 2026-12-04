import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { liveFace } from "../live-activity/face";
import { useDirectory } from "../shared/hooks";
import { talkEntry } from "../shortcuts/native";
import type { ActiveCall } from "./CallProvider";
import { voiceState } from "./voice-look";

/**
 * A call with an agent on the lock screen and in the Dynamic Island (docs/adr/doug-0126-talk-from-the-button.md): it
 * follows the call, and its two buttons press the call's. Where the build has no widget extension, nothing shows.
 */
export function useCallActivity(current: ActiveCall | null, hangUp: () => void) {
  const { t } = useTranslation();
  const dir = useDirectory();
  const call = current?.kind === "agent" ? current.call : null;
  const title = current?.title ?? "";
  const latest = useRef({ t, dir, hangUp });
  latest.current = { t, dir, hangUp };
  useEffect(() => {
    if (!call) return;
    const read = () => {
      const s = call.getState();
      const phase = voiceState({
        connecting: s.phase === "connecting",
        failed: s.phase === "failed",
        micOn: s.micOn,
        captionWho: s.caption?.who ?? null,
        level: s.level,
      });
      return { line: latest.current.t(`mobile.shortcuts.bar.${phase}`), phase, muted: !s.micOn };
    };
    let said = "";
    const { color } = liveFace(
      latest.current.dir.agentById.get(call.agentId) ?? { name: title, handle: "", id: call.agentId },
    );
    talkEntry.callStart(title, color, call.getState().startedAt, read());
    const off = call.subscribe(() => {
      const s = call.getState().phase;
      if (s === "ended" || s === "failed") return talkEntry.callEnd();
      const now = read();
      const key = JSON.stringify(now);
      if (key === said) return;
      said = key;
      talkEntry.callUpdate(now);
    });
    const actions = talkEntry.onCallAction(({ action }) => {
      if (action === "mute") call.toggleMic();
      else if (action === "end") latest.current.hangUp();
    });
    return () => {
      off();
      actions?.remove();
      talkEntry.callEnd();
    };
  }, [call, title]);
}
