import { openBrowserAsync } from "expo-web-browser";
import { Linking, Platform } from "react-native";
import { type LinkSystem, openLinkWith } from "./link-routes";

/** How long a Google Maps short link may take to say where it goes before it opens as it is. */
const SHORT_LINK_MS = 3000;

/** Where a short link leads: its redirects followed, the address it ends on. */
async function follow(url: string): Promise<string | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), SHORT_LINK_MS);
  try {
    const res = await fetch(url, { method: "GET", redirect: "follow", signal: abort.signal });
    return res.url && res.url !== url ? res.url : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const SYSTEM: LinkSystem = {
  os: Platform.OS,
  openURL: (url) => Linking.openURL(url),
  canOpenURL: (url) => Linking.canOpenURL(url),
  openBrowser: (url) => openBrowserAsync(url),
  follow,
};

/**
 * Opens a link an agent or a person delivered: every link tap of the app goes through here, and `link-routes.ts`
 * decides (a site with its own app → that app, Google Maps → its app or Apple Maps, any other page → the in-app
 * browser). Our own website's pages (`openOwnPage`) and sign-ins (`openAuthSessionAsync`) keep their own ways.
 */
export function openLink(href: string): void {
  void openLinkAsync(href);
}

/** The same, for a screen that goes on once the link is closed (a page in the in-app browser resolves when it closes). */
export function openLinkAsync(href: string): Promise<void> {
  return openLinkWith(href, SYSTEM);
}
