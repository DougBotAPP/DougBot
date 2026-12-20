import { useSyncExternalStore } from "react";
import { storage } from "@/lib/storage";
import { useOrg } from "../org-context";

const change = "dougbot:cooking-entry";
function subscribe(notify: () => void) {
  window.addEventListener(change, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(change, notify);
    window.removeEventListener("storage", notify);
  };
}

/** Local navigation preference only. Never override the workspace's hidden tools. */
export function useCookingEntry() {
  const { org, me } = useOrg();
  const key = `dougbot.cookingEntry.${me.user.id}.${org.id}`;
  const allowed = !org.hiddenTools?.includes("issues");
  const enabled = useSyncExternalStore(
    subscribe,
    () => storage.get(key) !== "off",
    () => true,
  );
  function setVisible(on: boolean) {
    if (!allowed) return;
    if (on) storage.remove(key);
    else storage.set(key, "off");
    window.dispatchEvent(new Event(change));
    return (storage.get(key) !== "off") === on;
  }
  return { allowed, visible: allowed && enabled, setVisible };
}
