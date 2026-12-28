/*
 * Live blocks on the phone (ADR 0113). Pure, so it is unit-tested. The web view itself is the sandbox here, as for any
 * native host of pages like these: nothing of the app is in it to reach, and these are the rules that keep it so.
 */

/** Frames kept running at once: each is a browser of its own in memory, and the rest wait for a tap. */
export const MAX_LIVE_BLOCKS = 3;

/**
 * In the conversation a block is always this tall, from its first frame: the list never jumps while it loads or
 * grows. A taller page is cut with a fade and "Show all" opens it in place; its own screen shows it all.
 */
export const INLINE_HEIGHT = 380;
/** The editing styles go further: at 380 a style's video showed and the button that picks it did not. */
export const STYLES_HEIGHT = 720;

/**
 * Where a block may go: nowhere. Its page is the first load. Anything else would be how a page sends out what it
 * holds, so it is refused here and never handed to the system to open.
 */
/**
 * A web view for what an agent writes (a block, a page; ADR 0019): its page loads and nothing else does, and it gets
 * no cookies, storage, files, windows, location or camera of the phone's. With `isolatedPage`'s policy inside it,
 * it is cut off from the network too.
 */
export const ISOLATED_WEB_VIEW = {
  // Every address passes this list and is refused by `onShouldStartLoadWithRequest`: one failed here would go to the
  // system to open.
  originWhitelist: ["*"],
  onShouldStartLoadWithRequest: (request: { url: string }) => blockMayLoad(request.url),
  javaScriptEnabled: true,
  javaScriptCanOpenWindowsAutomatically: false,
  setSupportMultipleWindows: false,
  domStorageEnabled: false,
  incognito: true,
  cacheEnabled: false,
  sharedCookiesEnabled: false,
  thirdPartyCookiesEnabled: false,
  allowFileAccess: false,
  allowFileAccessFromFileURLs: false,
  allowUniversalAccessFromFileURLs: false,
  geolocationEnabled: false,
  mediaCapturePermissionGrantType: "deny" as const,
  mediaPlaybackRequiresUserAction: true,
};

export function blockMayLoad(url: string) {
  return url === "about:blank" || url === "about:srcdoc";
}

/** The addresses a tapped link in a block may open (the system's mail and phone too); never a script or a file. */
const TAPPABLE = /^(?:https?:|mailto:|tel:)/i;

/**
 * A link the person tapped in a block's page: a script put in before the page's own catches a real tap on an
 * `<a href>` (`isTrusted`: no script of the page can make one), keeps the page where it is, and tells the app with this
 * frame's own key, which the page's scripts never see. The app opens it with `openLink`; any other way out (a script
 * moving the page, a form) stays refused by `blockMayLoad`, so a page still can't send out what it holds by itself.
 */
export function linkTapScript(key: string): string {
  return `(function(){var w=window.ReactNativeWebView;var post=w&&w.postMessage?w.postMessage.bind(w):null;var key=${JSON.stringify(key)};document.addEventListener("click",function(e){if(!e.isTrusted||!post)return;var t=e.target;var a=t&&t.closest?t.closest("a[href]"):null;if(!a)return;e.preventDefault();e.stopPropagation();post(JSON.stringify({__link:key,href:a.href}));},true);})();true;`;
}

/** The address a tap's message carries: only this frame's key, only an address a tapped link may open. */
export function linkTapOf(data: string, key: string): string | null {
  try {
    const m = JSON.parse(data) as { __link?: unknown; href?: unknown };
    if (m.__link !== key || typeof m.href !== "string") return null;
    return TAPPABLE.test(m.href.trim()) ? m.href.trim() : null;
  } catch {
    return null;
  }
}

/**
 * A PDF's own links (iOS draws PDFs in its web view): a tapped one (`navigationType` "click") opens with `openLink`,
 * never inside the small frame; everything else (the file loading, its redirects, a page anchor) loads as it is.
 */
export function pdfMayLoad(request: { url: string; navigationType?: string }, open: (href: string) => void): boolean {
  if (request.navigationType !== "click") return true;
  if (TAPPABLE.test(request.url)) open(request.url);
  return false;
}

/** What the app says to the page already running: a theme change, or everyone's state when it moved. */
export const hostScript = (message: object) =>
  `window.__dougbotHost&&window.__dougbotHost(${JSON.stringify(message)});true;`;

export const themeScript = (theme: "light" | "dark") => hostScript({ theme });

/**
 * The frames allowed to run, newest in. Whoever asks last gets a place, and the oldest one past the limit gives it
 * up: a long conversation never holds more than `MAX_LIVE_BLOCKS` browsers.
 */
export function withLiveBlock(live: readonly string[], key: string, max = MAX_LIVE_BLOCKS): string[] {
  return [...live.filter((k) => k !== key), key].slice(-max);
}

/**
 * How far a vote's voter tucks under the one before, as the web's stack (`.ac-avatar-stack`): 6 points past a photo,
 * and past initials only the 2-point rings over each other, so no letter is covered.
 */
export const faceOverlap = (afterPhoto: boolean) => ({ marginLeft: afterPhoto ? -6 : -4 });
