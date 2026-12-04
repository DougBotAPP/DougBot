import { notifyManager } from "@tanstack/react-query";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
// Doug: ahead of styles.css, the stylesheets in their old order (vite-boot-styles.ts).
import "./boot-styles";
import "./styles.css";
// The side panel's chat-first look, unlayered after the rest (docs/adr/doug-0078-browser-extension.md).
import "./extension.css";
import {
  authConfigQuery,
  createApiClient,
  createSnapshot,
  keys,
  type Me,
  meQuery,
  notifyOncePerFrame,
  outbox,
} from "@dougbot/client";
import { ErrorBoundary } from "@dougbot/client/lib/error-boundary";
import { errorText } from "@dougbot/client/lib/errors";
import {
  holdSkies,
  installHoverPill,
  installLiquidGlass,
  installTitleTips,
  SKELETON_DELAY_MS,
  setClientProductName,
  sight,
  trackInput,
  watchSight,
} from "@dougbot/ui";
import { AppProviders, type AppServices } from "./app/providers";
import { createQueryClient } from "./app/query-client";
import { backToSignIn } from "./app/unauthorized";
import { createBetterAuthClient } from "./auth/better-auth";
import { copyPillAddresses } from "./chat/link-pill-copy";
import { ErrorScreen } from "./components/ErrorScreen";
import { PagePending } from "./components/PagePending";
import { withComposerDraftsSignOut } from "./hooks/useComposerDraft";
import { loadI18n, rebrandLoaded, savedLocale, translateTabTitle } from "./i18n";
import { accountInLink, followAccountChanges, takeAccountMove, watchAccount, withoutAccount } from "./lib/accounts";
import { startAppIcon } from "./lib/app-icon";
import {
  checkAppVersion,
  createVersionWatch,
  fetchIndexHtml,
  loadedEntry,
  reloadForNewVersion,
  startVersionWatch,
  VERSION_CHECK_MS,
} from "./lib/app-version";
import { holdBootCover } from "./lib/boot-cover";
import {
  applyDesktopDevice,
  askForPhone,
  asksForPhone,
  desktopPlatform,
  desktopRenderer,
  inDesktopApp,
} from "./lib/desktop";
import { dropKeylessKeyEvents, tolerateForeignDomEdits } from "./lib/dom-guard";
import { announceConfirmation, emailConfirmedToast } from "./lib/email-confirmation";
import { catchEarlyErrors, reportError, setErrorScope, startErrorReports } from "./lib/error-reports";
import { startExtensionBridge } from "./lib/extension";
import { pageScrollReset } from "./lib/page-scroll";
import { fetchUpdate, loadedCommit, updateCard } from "./lib/release-notes";
import { showReturnNotices } from "./lib/return-notices";
import { installScrollingMark } from "./lib/scrolling-mark";
import { bindPollingToSight } from "./lib/sight-polling";
import { snapshotStore } from "./lib/snapshot-store";
import { installSounds } from "./lib/sounds";
import { STORAGE_KEYS, sessionStore } from "./lib/storage";
import { createToastStore } from "./lib/toast";
import { noteSnapshotRestore, startVitals } from "./lib/vitals";
import { withWebPushSignOut } from "./lib/web-push";
import { resumeWorkspaceSwitch } from "./lib/workspace-switch";
import { routeTree } from "./routeTree.gen";

// Errors from the very start wait for the server to say where reports go (ADR 0104), asked before anything that can
// fail to load (the locale's chunk): a boot that breaks is reported too.
catchEarlyErrors();
tolerateForeignDomEdits();
dropKeylessKeyEvents();
const api = createApiClient();
const authConfig = api.account.authConfig();
void authConfig.then(
  (config) => startErrorReports(config.errorReports ?? null),
  () => startErrorReports(null),
);
// The language's file is the app's own too: index.html's boot fallback reloads or says so, and the error is reported.
// The first screen waits for it, and for nothing else: a server deployed for one client (ADR doug-0032) is named
// beside it, the strings load as they do on any server, and the name reaches them when its answer does.
// Public, one request, asked before the language's file so both travel together: a server with a client sets the name, rebrands
// the bundles already loaded (`rebrandLoaded`, which rewrites the tab's title too) and leaves its answer in the
// cache. A server with no client, or one that doesn't answer, changes nothing at all.
const instanceAnswer = api.system.instance();
const i18n = await loadI18n(savedLocale()).catch((error: unknown) => {
  window.__agentesBootFailed?.();
  throw error;
});
document.documentElement.lang = i18n.language;
translateTabTitle(i18n);
// In the desktop app (ADR 0036): the site draws the window's title bar (desktop.css), with room for a Mac's
// buttons only there; and "this Mac" is this computer's own name.
const platform = desktopPlatform();
if (platform) {
  document.documentElement.dataset.desktop = platform;
  applyDesktopDevice(i18n, platform);
  if (asksForPhone(window.location.search)) askForPhone();
  // Painted in software (Linux's WebKitGTK): the skies stand still, or their frames keep a core busy (holdSkies), and
  // desktop.css drops the blurs and endless loops.
  const renderer = desktopRenderer();
  if (renderer) document.documentElement.dataset.desktopRenderer = renderer;
  if (renderer === "cpu") holdSkies();
}
// Focus rings only while the keys move the focus (`data-pointer` on <html>, read by the stylesheet).
// Focus rings follow keyboard navigation; `watchSight` pauses idle loops when nobody is looking (ADR 0228).
watchSight();
bindPollingToSight();
trackInput();
// Every `title` and icon-only control says its words in the product's tooltip, not the browser's.
installTitleTips();
// Doug: the glass pieces' rims bend what is behind them where the browser can (Chromium); elsewhere, blur only.
installLiquidGlass();
installHoverPill();
// The agent's side shows its scrollbar only while it scrolls (lab.css).
installScrollingMark();
const toasts = createToastStore();
// The app's sounds (ADR 0070): a click or a key switches audio on; the person's choice is in Sua conta.
installSounds();
// The app icon this device picked (ADR 0179): the tab's, or the desktop app's Dock.
startAppIcon();

const onUnauthorized = () => backToSignIn({ router, queryClient, toasts, i18n });

const queryClient = createQueryClient({
  onUnauthorized,
  onMutationError: (message) => toasts.show(message, "error"),
  describeError: (error) => errorText(i18n.t, error, i18n.language),
});
if (!(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT) {
  notifyManager.setScheduler(notifyOncePerFrame());
}
startVitals(api, queryClient);

// The answers above are the cache's: the sign-in guards don't ask again, and the first render's `useClientLook` reads
// the client's name without a second request.
void queryClient.prefetchQuery({ ...authConfigQuery(api), queryFn: () => authConfig });
void instanceAnswer.then(
  (instance) => {
    queryClient.setQueryData(keys.instance, instance);
    // The language's bundle was branded when it downloaded, before the answer was here (ADR doug-0032): the bundles
    // already in the instance are branded again, so every string drawn from now on reads the client's name — and the
    // tab's title, already written as the build's, follows. A second call (the render's `ClientBrand`) is a no-op.
    if (instance.client?.name) {
      setClientProductName(instance.client.name);
      rebrandLoaded(i18n);
    }
  },
  () => {},
);

// The last lists and chats saved on this device show at once; everything revalidates as usual.
const snapshot = createSnapshot(queryClient, snapshotStore);
snapshot.start();
// Another of the browser's accounts took this tab (ADR 0183), by the workspace menu or by the address the desktop app
// opened (`?as=`): what the one before saved or left waiting to send stays behind.
const accountMoved = takeAccountMove();
const asAccount = accountInLink(window.location.search);
if (accountMoved || (asAccount && inDesktopApp())) sessionStore.remove(STORAGE_KEYS.outbox);
// In the browser extension's side panel: the bridge to the tab beside it (docs/adr/doug-0078-browser-extension.md).
startExtensionBridge();
followAccountChanges();
// A workspace switch that loaded this page (another account): its curtain goes on here.
resumeWorkspaceSwitch();
watchAccount(api, () => queryClient.getQueryData<Me | null>(keys.me)?.user.id ?? null);
// What waits for the connection survives a reload of this tab: a new version loaded after a deploy, for one.
outbox.keep(queryClient, {
  read: () => sessionStore.get(STORAGE_KEYS.outbox),
  write: (value) => sessionStore.set(STORAGE_KEYS.outbox, value),
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") void snapshot.flush();
});
/** Opening never waits longer than this for the snapshot (a slow disk loads from the server instead). */
const SNAPSHOT_WAIT_MS = 300;

const pageScroll = pageScrollReset();
const router = createRouter({
  routeTree,
  context: { queryClient, api },
  defaultPreload: "intent",
  defaultPreloadStaleTime: 30_000,
  // A page change keeps the screen before until the next one is ready; past 150 ms (the kit's skeleton delay) the next
  // page's skeleton stands in, for at least 300 ms on web so it never flashes, or 0 ms in the desktop shell.
  defaultPendingMs: SKELETON_DELAY_MS,
  defaultPendingMinMs: inDesktopApp() ? 0 : 300,
  defaultPendingComponent: PagePending,
  scrollRestoration: true,
  scrollToTopSelectors: pageScroll.selectors,
  // No View Transitions: they freeze the whole page while the next one renders (the sidebar's pill
  // stalled mid-slide). Each page's main fades in on mount instead (layout.css).
});

router.subscribe("onBeforeLoad", pageScroll.track);

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

// What an error report says about where it happened: the route's pattern, the workspace and the person, by id.
router.subscribe("onResolved", () => {
  const match = router.state.matches.at(-1);
  setErrorScope({
    route: match?.routeId,
    orgId: (match?.params as { orgId?: string } | undefined)?.orgId,
    userId: queryClient.getQueryData<Me | null>(keys.me)?.user.id,
  });
});

// A deploy while this tab is open: say so, and the next page change loads the new app.
const versionWatch = startVersionWatch(
  createVersionWatch({
    loaded: loadedEntry(),
    fetchHtml: fetchIndexHtml,
    // What the new version brings when the server says (release.json), else the plain toast.
    onStale: () =>
      void fetchUpdate(loadedCommit()).then((update) => {
        if (update) updateCard.show(update);
        else
          toasts.show(i18n.t("common.newVersion"), "info", {
            label: i18n.t("common.reload"),
            run: () => window.location.reload(),
          });
      }),
  }),
);
router.subscribe("onBeforeNavigate", ({ toLocation, fromLocation }) => {
  if (versionWatch.stale && fromLocation && toLocation.href !== fromLocation.href) {
    window.location.assign(toLocation.href);
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void checkAppVersion();
});
window.addEventListener("online", () => void checkAppVersion());
document.addEventListener("copy", copyPillAddresses);
setInterval(() => {
  if (sight() === "present") void checkAppVersion();
}, VERSION_CHECK_MS);

// Back from a provider's sign-in that didn't connect (a connector, the GitHub App, a mailbox): why, once.
showReturnNotices(i18n.t, toasts.show);

const services: AppServices = {
  api,
  // Signing out also stops this browser's notifications for the account (ADR 0071) and forgets unsent texts.
  auth: withComposerDraftsSignOut(
    withWebPushSignOut(
      createBetterAuthClient(window.location.origin, () => i18n.language),
      api,
    ),
  ),
  queryClient,
  i18n,
  toasts,
};

// The confirmation email's link: wherever `/` then goes, the person hears how it went.
const confirmation = emailConfirmedToast(window.location.search);
if (confirmation) {
  window.history.replaceState(null, "", window.location.pathname);
  void announceConfirmation(confirmation, {
    auth: services.auth,
    t: i18n.t,
    show: toasts.show,
    me: () => queryClient.fetchQuery({ ...meQuery(api), staleTime: 0 }),
  });
}

const root = document.getElementById("root");
if (!root) throw new Error("#root element missing from index.html");
// index.html's boot screen stays over the app until the app draws something of its own, then fades into it.
holdBootCover(root);

// The address names an account. In the desktop app, whose window the app itself steers, the browser moves to it
// before anything is read; refused (not signed in on this window any more), the page opens as whoever is. In a
// browser a link never moves the account by itself: whoever opened the address (the service worker, for a clicked
// notification) moved it first, and the name only keeps the account before's saved start out of this load.
if (asAccount) {
  const { pathname, search, hash } = window.location;
  window.history.replaceState(window.history.state, "", withoutAccount(pathname, search, hash));
}
const arrived =
  asAccount && inDesktopApp() ? api.account.switchDeviceAccount(asAccount).catch(() => {}) : Promise.resolve();
const restoreStartedAt = performance.now();
const restored = arrived
  .then(() => (accountMoved || asAccount ? snapshotStore.remove().then(() => false) : snapshot.restore()))
  .catch(() => false)
  .then((found) => {
    noteSnapshotRestore({ hit: Boolean(found), parseMs: Math.round(performance.now() - restoreStartedAt) });
    // The saved `me` let the app open without asking: ask now (no session: sign-in, and the snapshot goes).
    if (!found) return;
    outbox.show(queryClient);
    void queryClient
      .fetchQuery({ ...meQuery(api), staleTime: 0 })
      .then((me) => {
        if (!me) onUnauthorized();
      })
      .catch(() => {});
  });
/** A render error a boundary caught (the error screen) or none did: logged as React would, and reported. */
const renderError = (error: unknown) => {
  console.error(error);
  reportError(error);
};

// A page's code from before a deploy is gone: the new version, with the boot sky in between (ErrorScreen).
window.addEventListener("vite:preloadError", () => void reloadForNewVersion());

// In the desktop shell, warm an immutable hashed `/assets/*` cache lazily after load without delaying boot.
if (inDesktopApp() && typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  const registerAssetSw = () => {
    void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
  };
  if (document.readyState === "complete") registerAssetSw();
  else window.addEventListener("load", registerAssetSw, { once: true });
}

// The account the address names comes first, however long its answer takes: the page never opens as another one.
void arrived
  .then(() => Promise.race([restored, new Promise((resolve) => setTimeout(resolve, SNAPSHOT_WAIT_MS))]))
  .then(() => {
    createRoot(root, { onCaughtError: renderError, onUncaughtError: renderError }).render(
      <StrictMode>
        {/* Above the router's own boundary: a provider that throws (theme, toasts, sign-in) gets the crash screen. */}
        <ErrorBoundary
          fallback={(error) => (
            <I18nextProvider i18n={i18n}>
              <ErrorScreen error={error as Error} reset={() => window.location.reload()} />
            </I18nextProvider>
          )}
        >
          <AppProviders services={services}>
            <RouterProvider router={router} />
          </AppProviders>
        </ErrorBoundary>
      </StrictMode>,
    );
  });
