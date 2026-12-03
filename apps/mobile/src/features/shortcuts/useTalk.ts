import { mayAsk } from "@dougbot/client/lib/audience";
import { rightHandOf } from "@dougbot/client/lib/right-hand";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Alert } from "react-native";
import { signedInServers, usePlace } from "@/lib/server";
import { useOrg } from "@/providers/org";
import { router } from "@/ui/navigation";
import { useDirectory } from "../shared/hooks";
import { keptAgent, type TalkAgent } from "./logic";
import { talkEntry } from "./native";
import { onTalkPress, pressTalk, talkHref, waitingTalk } from "./pending";
import { forgetTalk, rememberTalkAgents, setTalkSettings, talkSettings } from "./store";

/** Takes what an App Intent left (iOS), as a press the system vouches for. */
function takeNative() {
  const left = talkEntry.take();
  if (left) pressTalk(left.ask, true, left.at);
}

/**
 * In the signed-in app: tells the phone's buttons which agents there are, and answers a press with its screen, also one
 * left while the app was closed, signed out or moving to another workspace.
 */
export function TalkInbox() {
  const place = usePlace();
  const { orgId, org } = useOrg();
  const dir = useDirectory();

  useEffect(() => {
    if (dir.loading || !org) return;
    const entry = (a: { id: string; name: string }): TalkAgent => ({
      place,
      orgId,
      id: a.id,
      name: a.name,
      workspace: org.name,
    });
    const list = dir.agents.filter((a) => mayAsk(org, a));
    const lead = rightHandOf(list) ?? list[0];
    const ordered = lead ? [lead, ...list.filter((a) => a.id !== lead.id)] : list;
    const now = ordered.map(entry);
    rememberTalkAgents({ place, orgId }, now, lead ? entry(lead) : null);
    const { agent } = talkSettings();
    const kept = keptAgent(agent, { place, orgId }, now, signedInServers());
    if (agent && JSON.stringify(kept) !== JSON.stringify(agent)) setTalkSettings({ agent: kept });
  }, [dir.loading, dir.agents, org, orgId, place]);

  // One of several screens may be up: the press opens on top, once.
  useEffect(() => {
    let opened = 0;
    const open = () => {
      const p = waitingTalk();
      if (!p || p.id === opened) return;
      opened = p.id;
      router.navigate(talkHref(p));
    };
    takeNative();
    // The tree just mounted: the first navigation waits for the stack.
    const first = setTimeout(open, 0);
    const off = onTalkPress(() => setTimeout(open, 0));
    const heard = talkEntry.onTalk(takeNative);
    return () => {
      clearTimeout(first);
      off();
      heard?.remove();
    };
  }, []);
  return null;
}

/** Signed out: a press says that signing in comes first, and waits for it (`TalkInbox` takes it from there). */
export function useTalkSignedOut(signedOut: boolean) {
  const { t } = useTranslation();
  useEffect(() => {
    if (!signedOut) return;
    forgetTalk();
    const say = () => {
      takeNative();
      if (waitingTalk()) Alert.alert(t("mobile.shortcuts.signInTitle"), t("mobile.shortcuts.signInBody"));
    };
    say();
    const heard = talkEntry.onTalk(say);
    const off = onTalkPress(() => {
      if (waitingTalk()) Alert.alert(t("mobile.shortcuts.signInTitle"), t("mobile.shortcuts.signInBody"));
    });
    return () => {
      heard?.remove();
      off();
    };
  }, [signedOut, t]);
}
