import { useChannels, useDms, useMe } from "@dougbot/client";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect } from "react";
import { readValue, STORED, writeValue } from "@/lib/storage";
import { useOrg } from "@/providers/org";
import { router } from "@/ui/navigation";
import { CENTRAL_PATH, startsInCentral } from "../doug-central/logic";
import { useLaunched } from "../launch/launched";
import { inConversation, startHref, withPlace } from "./logic";

/** Saves the last opened conversation only when the serialized value changed, skipping no-op SecureStore writes. */
export async function rememberPlaceIfChanged(
  orgId: string,
  href: string,
  read: (key: string) => Promise<string | null> = readValue,
  write: (key: string, value: string) => Promise<void> = writeValue,
): Promise<boolean> {
  const raw = await read(STORED.lastPlace);
  const next = withPlace(raw, orgId, href);
  if (next === raw) return false;
  await write(STORED.lastPlace, next);
  return true;
}

/** This conversation is where "Onde você parou" opens the next time the app starts (ADR 0108). */
export function useRememberPlace(href: string) {
  const { orgId } = useOrg();
  useFocusEffect(
    useCallback(() => {
      void rememberPlaceIfChanged(orgId, href);
    }, [orgId, href]),
  );
}

/** Once per app start: the choice applies when the app starts, never when Conversas shows again. */
let started = false;

/**
 * When the app starts on Conversas (`focused` once the launch splash leaves), what the person chose opens over it,
 * back to Conversas. Never over a screen a notification or a link opened. Doug Central, when chosen (and on, with two
 * workspaces or more), comes before the workspace's own choice (docs/adr/doug-0212-doug-central.md).
 */
export function useOpenStart(focused: boolean) {
  const { org, orgId } = useOrg();
  const launched = useLaunched();
  const me = useMe().data;
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  const choice = org?.start;
  const central = startsInCentral(me);
  useEffect(() => {
    if (started || !launched) return;
    if (focused && central) {
      started = true;
      router.push(CENTRAL_PATH as never);
      return;
    }
    if (!focused || !choice || choice.page === "home") {
      started = true;
      return;
    }
    if (!channels.data || !dms.data) return;
    started = true;
    const mine = inConversation(channels.data, dms.data);
    void readValue(STORED.lastPlace).then((raw) => {
      const href = startHref(choice, raw, orgId, mine);
      if (href) router.push(href as never);
    });
  }, [launched, focused, central, choice, channels.data, dms.data, orgId]);
}
