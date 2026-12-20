import { api } from "./api";
import type { StopOutcome } from "./computer-use";
import { labels } from "./menus";
import { systemNotify } from "./notify";
import { discardPointCue } from "./point-cue";
import { runners } from "./runners";

const pending = new Map<string, AbortController>();

export async function stopWithRetry(key: string, send: () => Promise<StopOutcome | "stopped">) {
  const current = new AbortController();
  const previous = pending.get(key);
  pending.set(key, current);
  previous?.abort();
  try {
    while (!current.signal.aborted) {
      const result = await send().catch(() => "unconfirmed");
      if (current.signal.aborted) return;
      const text = labels();
      if (key === "personal" && result !== "unconfirmed") discardPointCue();
      if (result === "paused") {
        await systemNotify("DougBot", text.trayControlPaused ?? "App and screen control paused");
        return;
      }
      if (result !== "unconfirmed") return;
      const message = text.trayStopUnconfirmed ?? "Couldn’t confirm the stop. Control may still be active.";
      try {
        const answer = await api().dialog.showMessageBox({
          type: "warning",
          title: "DougBot",
          message,
          buttons: [text.notifyStop ?? "Stop", text.pairNotNow ?? "Not now"],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
          signal: current.signal,
        });
        if (answer.response !== 0) return;
      } catch {
        if (!current.signal.aborted) await systemNotify("DougBot", message);
        return;
      }
    }
  } finally {
    if (pending.get(key) === current) pending.delete(key);
  }
}

export function stopPersonalControl() {
  void stopWithRetry("personal", () => runners.stopPersonalControl());
}
