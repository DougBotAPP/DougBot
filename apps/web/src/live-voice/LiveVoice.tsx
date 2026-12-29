import type { Agent } from "@dougbot/client";
import { useChannelLiveRoom } from "@dougbot/client";
import { Button, Icon } from "@dougbot/ui";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useAfterBoot } from "@/lib/after-boot";
import { HandsetIcon } from "./icons";
import { type LiveVoiceApi, useLiveVoiceActions } from "./live-voice-context";

export { useLiveVoiceActions };

const LazyLiveVoiceBridgeImpl = lazy(() =>
  import("./LiveVoiceBridge").then((m) => ({ default: m.LiveVoiceBridgeImpl })),
);
const LazyStartCallDialog = lazy(() => import("./LiveVoiceRuntime").then((m) => ({ default: m.StartCallDialog })));
const LazyNeedsKeyDialog = lazy(() => import("./LiveVoiceRuntime").then((m) => ({ default: m.NeedsKeyDialog })));

export function NeedsKeyDialog({ name, onClose }: { name: string; onClose: () => void }) {
  return (
    <Suspense fallback={null}>
      <LazyNeedsKeyDialog name={name} onClose={onClose} />
    </Suspense>
  );
}

/** Lazy runtime bridge mounted inside `DeferredLiveVoiceProvider` without remounting consumers. */
export function LiveVoiceBridge({ onSync }: { onSync: (api: LiveVoiceApi) => void }) {
  return (
    <Suspense fallback={null}>
      <LazyLiveVoiceBridgeImpl onSync={onSync} />
    </Suspense>
  );
}

/**
 * The header's call button: "Entrar" while the conversation's room is live, else a phone that starts one (with the
 * agents picked; in an agent's DM, that agent).
 */
export function CallButton({
  channelId,
  title,
  agents,
  dmAgent,
  variant = "header",
}: {
  channelId: string;
  /** The conversation's name as its header shows it ("#geral", or the person or agent of a DM). */
  title: string;
  agents: Agent[];
  dmAgent?: Agent;
  /**
   * `composer`: the green waveform at the composer's end (docs/adr/doug-0055-redesign-vidro.md); with no voice engine
   * it still shows, and says why and how to turn it on.
   */
  variant?: "header" | "composer";
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const live = useLiveVoiceActions();
  const booted = useAfterBoot();
  const room = useChannelLiveRoom(org.id, channelId, Boolean(live) && booted);
  const [picking, setPicking] = useState(false);
  const [needsKey, setNeedsKey] = useState(false);
  if (!live) return null;
  const inThisCall = live.roomChannel === channelId && live.room?.getState().phase === "live";
  const current = room.data;
  if (current && !inThisCall) {
    return (
      <Button size="sm" variant="primary" className="lv-join" onClick={() => live.startRoom(channelId, [], title)}>
        <HandsetIcon />
        {t("liveVoice.call.join", { count: current.people.length })}
      </Button>
    );
  }
  const start = () => {
    if (dmAgent) live.callAgentOr(dmAgent.id, channelId, () => setNeedsKey(true));
    else if (agents.length) setPicking(true);
    else live.startRoom(channelId, [], title);
  };
  return (
    <>
      <button
        type="button"
        className={variant === "composer" ? "vd-voice" : "ac-btn ac-btn--ghost ac-btn--icon channel__icon"}
        aria-label={dmAgent ? t("liveVoice.call.callAgent", { name: dmAgent.name }) : t("liveVoice.call.start")}
        title={dmAgent ? t("liveVoice.call.callAgent", { name: dmAgent.name }) : t("liveVoice.call.start")}
        disabled={inThisCall || Boolean(dmAgent && live.agentCall && live.agentCall.getState().phase !== "ended")}
        onClick={start}
      >
        {variant === "composer" && (dmAgent || agents.length > 0) ? (
          <Icon name="waveform" size={20} />
        ) : (
          <HandsetIcon />
        )}
      </button>
      {needsKey && (
        <Suspense fallback={null}>
          <LazyNeedsKeyDialog name={dmAgent?.name ?? ""} onClose={() => setNeedsKey(false)} />
        </Suspense>
      )}
      {picking && (
        <Suspense fallback={null}>
          <LazyStartCallDialog
            agents={agents}
            available={live.available}
            onClose={() => setPicking(false)}
            onStart={(ids, options) => {
              setPicking(false);
              live.startRoom(channelId, ids, title, options);
            }}
          />
        </Suspense>
      )}
    </>
  );
}
