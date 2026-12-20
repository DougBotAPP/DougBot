import { useMe } from "@dougbot/client";
import { useSyncExternalStore } from "react";
import { perServer, usePlace } from "@/lib/server";
import { readValueSync, writeValueSync } from "@/lib/storage";
import { useOrg } from "@/providers/org";
import { cookingVisibilityKey } from "./places";

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Personal navigation preference on this device. It never changes the workspace's tools. */
export function useCookingVisibility() {
  const { org, orgId } = useOrg();
  const account = useMe().data?.user.id;
  const place = usePlace();
  const key = account && orgId ? perServer(cookingVisibilityKey(account, orgId), place) : null;
  const enabled = useSyncExternalStore(
    subscribe,
    () => !!key && readValueSync(key) !== "off",
    () => false,
  );
  const available = !!key && !org?.hiddenTools?.includes("issues");
  return {
    available,
    visible: available && enabled,
    setVisible(value: boolean) {
      if (!available || !key) return;
      writeValueSync(key, value ? "on" : "off");
      for (const notify of listeners) notify();
    },
  };
}
