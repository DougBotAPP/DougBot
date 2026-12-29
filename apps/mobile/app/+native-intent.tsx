import { Platform } from "react-native";
import { openOwnPage } from "@/features/ai/parts";
import { centralFromUrl } from "@/features/doug-central/logic";
import { appLinkFromUrl } from "@/features/links/app-links";
import { rememberLink } from "@/features/links/pending";
import { SHARE_ROUTE } from "@/features/share/inbox";
import { talkFromUrl } from "@/features/shortcuts/logic";
import { talkEntry } from "@/features/shortcuts/native";
import { pressTalk, talkHref } from "@/features/shortcuts/pending";

/**
 * Every URL the system opens the app with (a universal link / App Link to the website, `dougbot://`, or agentes.chat's
 * `agenteschat://` from an older server), before expo-router reads it: the website's address becomes the app's
 * screen (`appLinkFromUrl`), and a page the app has no screen for opens in the browser, the app staying where it was
 * (on its start at launch). What another app shared
 * through the system's share sheet opens "Compartilhar com…"; a link to Doug Central opens it (`centralFromUrl`). `dougbot://talk` is "Falar com o agente"
 * (docs/adr/doug-0126-talk-from-the-button.md): any site can open that link, so only one with a proof made on this
 * phone starts by itself; any other opens the same screen waiting for a tap.
 */
/**
 * Zero-import entry guards keep Metro's `inlineRequires` from loading `shortcuts/logic`, `doug-central/logic` and
 * `links/app-links` (and their transitive icon/portal modules) on normal launches or non-matching deep links.
 */
const TALK_HINT = /talk/i;
const CENTRAL_HINT = /central/i;
const HTTP_HINT = /^https?:\/\//i;

export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string {
  try {
    if (!path || path === "/") return path;
    // The share extension opens the app with `dougbot://dataUrl=…` (expo-share-intent, the first scheme): "Compartilhar com…".
    if (path.includes("dataUrl=")) return SHARE_ROUTE;
    const talk = TALK_HINT.test(path) ? talkFromUrl(path) : null;
    if (talk) {
      // The proof is spent here, before any screen: it never reaches the app's history.
      const proved = talk.proof !== null && talkEntry.consume(talk.proof);
      // Android hands a button's old link over again when the app opens from its recents: its proof is spent.
      if (Platform.OS === "android" && initial && talk.proof !== null && !proved) return "/";
      return talkHref(pressTalk(talk.ask, proved));
    }
    // Doug Central (`dougbot://central?ws=…`, the website's `/central`): its screen, `ws` only when it is an id
    // (docs/adr/doug-0212-doug-central.md); signed out, after the sign-in.
    const central = CENTRAL_HINT.test(path) ? centralFromUrl(path) : null;
    if (central) {
      rememberLink(central);
      return central;
    }
    const link = HTTP_HINT.test(path.trim()) ? appLinkFromUrl(path) : null;
    if (!link) return path;
    if ("web" in link) {
      openOwnPage(path);
      return initial ? "/" : "";
    }
    // Signed out, the sign-in comes first; the link is opened right after it.
    if (link.href.startsWith("/link?")) rememberLink(link.href);
    return link.href;
  } catch {
    return initial ? "/" : path;
  }
}
