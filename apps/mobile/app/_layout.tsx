import "@/lib/crypto-global";
import { keys, useApi, useAuthConfig, useMe } from "@dougbot/client";
import { ErrorBoundary } from "@dougbot/client/lib/error-boundary";
import { serverHost } from "@dougbot/client/lib/server";
import { skyHourOf } from "@dougbot/ui/sky/workspace";
import { useQueryClient } from "@tanstack/react-query";
import { type Href, ThemeProvider as NavigationThemeProvider, Stack, usePathname } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import * as SystemUI from "expo-system-ui";
import { type ComponentRef, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { AppLockOverlay, AppLockProvider, useAppLock } from "@/features/app-lock";
import { Entering } from "@/features/auth/Entering";
import { forgetInvite, loadPendingInvite, waitingAsk } from "@/features/auth/invite";
import { resumesAsk } from "@/features/auth/invite-steps";
import { CompactSummary, useCompactSurface } from "@/features/chat/CompactSummary";
import { FoldSession } from "@/features/chat/FoldSession";
import { type CoverIntent, coverAction, type LayoutChoice } from "@/features/chat/fold-layout";
import { setAppBackdropRef } from "@/features/launch/backdrop-ref";
import { LaunchSplash } from "@/features/launch/LaunchSplash";
import { launchPhaseOf } from "@/features/launch/launch-words";
import { markLaunched } from "@/features/launch/launched";
import { takeLink } from "@/features/links/pending";
import { OnboardingFlow } from "@/features/onboarding/OnboardingFlow";
import { startPushButtons } from "@/features/push/actions";
import { ServerDownPanel, useServerDown } from "@/features/server/ServerDown";
import { ScreenError } from "@/features/shared/ScreenError";
import { usePressWaiting, useTalkSignedOut } from "@/features/shortcuts/useTalk";
import { useWatchSignedOut } from "@/features/watch/WatchInbox";
import { recordScreen } from "@/lib/breadcrumbs";
import { catchGlobalErrors, setErrorScope, startErrorReports } from "@/lib/error-reports";
import { keepLastCrash } from "@/lib/last-crash";
import { newWorkspaceDone, newWorkspaceMade, newWorkspaceShown, useNewWorkspaceAsk } from "@/lib/new-workspace";
import { enteringShown, firstRunMounted, suspendedOf } from "@/lib/org-choice";
import { orientation } from "@/lib/orientation";
import { usePlace, useServer } from "@/lib/server";
import { installUiThreadGuard } from "@/lib/ui-thread-errors";
import { AppProviders } from "@/providers/AppProviders";
import { useAppFonts } from "@/providers/fonts";
import { useOrgGate } from "@/providers/org";
import { useSession } from "@/providers/session";
import { DeletingAccount } from "@/ui/auth/DeletingAccount";
import { SuspendedWorkspace } from "@/ui/auth/SuspendedWorkspace";
import { playEntrance } from "@/ui/motion/light";
import { router, useNavigationTheme } from "@/ui/navigation";
import { useTheme } from "@/ui/theme";

void SplashScreen.preventAutoHideAsync().catch(() => {});
// A phone stands upright everywhere but the agent's screen (`useSideways`), an iPad and an iPhone Duo as they are held.
// iOS starts upright (the plugin); Android only from here.
orientation.rest();
keepLastCrash();
// A notification's button pressed with the app closed starts it in the background: the press is sent before any screen.
startPushButtons();
catchGlobalErrors();
// A worklet that throws on the UI thread is reported and skipped, never the app closing (ADR 0104, 2026-11-30).
installUiThreadGuard();

/**
 * Root: the providers, then the session gate. What breaks while drawing outside `(app)`'s own boundary (the sign-in
 * screens, the server and scan screens, an invitation, a reset, connect, not-found, and the first run, splash,
 * suspended and entering overlays) gets the same screen, "Tentar de novo" drawing it again, instead of the app
 * closing.
 */
export default function RootLayout() {
  return (
    <AppProviders>
      <ErrorBoundary fallback={(error, reset) => <ScreenError error={error as Error} retry={async () => reset()} />}>
        <Gate />
      </ErrorBoundary>
    </AppProviders>
  );
}

/**
 * Signed out → `(auth)`; signed in → `(app)` (the screens, which wait for the organization themselves). The
 * splash (`LaunchSplash`) stays up until the fonts, the session and the organization are known, so nobody sees
 * a flash of the wrong side. Exactly one group is open at any moment: with both guarded (e.g. signed in while the
 * organization still loads), expo-router sends the guarded screen to the first open route, `+not-found`, and
 * the app would stay there once the organization arrived. While the session is still being read (the saved
 * one comes out of SecureStore a moment after launch) `(app)` is the open one, so the URL the app opened with
 * ("/", a push's conversation) is kept: closing it then sent "/" to `+not-found`, still on screen when the
 * session arrived ("Não achamos isso" on every launch). Each side sends a closed screen to the other's start.
 */
function Gate() {
  const fontsReady = useAppFonts();
  const session = useSession();
  const org = useOrgGate();
  const { colors, scheme } = useTheme();
  // The native window under every screen in the theme's background, never iOS's white: it shows for a frame between
  // the launch image and the first drawing, behind a sheet as it rises, around the keyboard and under a screen being
  // pushed. Set before the native launch image goes (`hideNative` waits for the first frame), and again on a change
  // of theme.
  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(colors.bg).catch(() => {});
  }, [colors.bg]);
  const navigationTheme = useNavigationTheme();
  const [choosingRoute, setChoosingRoute] = useState(true);
  const choosing = session.choosingServer && choosingRoute;
  const signedIn = session.signedIn && !choosing;
  const inApp = signedIn || session.pending;
  // The server down or out of reach (a self-hosted one, often): the splash stays and says so, never the first run.
  const down = useServerDown(signedIn && !session.pending);
  const ready = fontsReady && !session.pending && (!signedIn || !org.loading) && down === null;
  // The account was deleted and waits for its date: its own screen, over everything else.
  const me = useMe();
  // Where the phone's error reports go, once the server says (ADR 0104).
  const authConfig = useAuthConfig();
  const reportsTo = authConfig.isSuccess ? (authConfig.data.mobileErrorReports ?? null) : undefined;
  useEffect(() => {
    if (reportsTo !== undefined) void startErrorReports(reportsTo);
  }, [reportsTo]);
  const userId = me.data?.user.id;
  const orgId = org.state?.orgId;
  useEffect(() => setErrorScope({ orgId, userId }), [orgId, userId]);
  const accountDeletion = ready && signedIn ? me.data?.user.deletion : undefined;
  // A workspace being deleted opens as ever, read-only, under its notice (ADR 0088 §7): only a suspension covers it.
  const suspended = ready && signedIn && org.state ? suspendedOf(org.state.orgs, org.state.orgId) : null;
  // Apagar conta opened from a suspended workspace steps aside while it is open (watched only while suspended).
  const [deletingAccount, setDeletingAccount] = useState(false);
  // "Criar um workspace novo" from Adicionar workspace (ADR 0154): the first run on that server once signed in there,
  // until the new workspace is chosen or they go back.
  const server = useServer();
  const ask = useNewWorkspaceAsk();
  const openOrg = org.state?.orgId ?? null;
  const asking = ask !== null && ask.server === server && ready && signedIn && !newWorkspaceMade(ask, openOrg);
  useEffect(() => {
    if (!ask || ask.server !== server || !ready || !signedIn) return;
    if (newWorkspaceMade(ask, openOrg)) newWorkspaceDone();
    else newWorkspaceShown(openOrg);
  }, [ask, server, ready, signedIn, openOrg]);
  const fresh = asking;

  // Opening the app: the native launch image hands over to the animated splash on its first frame (they look
  // the same), which leaves once the app is ready. The fallback hide covers a splash that never lays out.
  const [launching, setLaunching] = useState(true);
  const hideNative = useCallback(() => void SplashScreen.hideAsync().catch(() => {}), []);
  const launched = useCallback(() => {
    setLaunching(false);
    markLaunched();
    // The pages come in as the splash goes (light motion); the splash asked already when it started leaving.
    playEntrance();
  }, []);
  useEffect(() => {
    if (ready) hideNative();
  }, [ready, hideNative]);
  // The server stops answering after the splash left, or while it was leaving (just signed in, nothing cached):
  // it comes back to say so.
  const isDown = down !== null;
  useEffect(() => {
    if (isDown && !launching) setLaunching(true);
  }, [isDown, launching]);

  // Just signed in (not a cold start already signed in): "Entrando…" for a moment while the app fills in. The timer
  // outlives this effect: the session flipping within that moment reruns it past the sign-in check, and clearing the
  // timer there left the screen up for good.
  const [welcoming, setWelcoming] = useState(false);
  const wasSignedIn = useRef<boolean | null>(null);
  useEffect(() => {
    if (session.pending) return;
    const before = wasSignedIn.current;
    wasSignedIn.current = signedIn;
    // A web link opened while signed out opens now; one opened before signing out never does.
    if (before === true && !signedIn) takeLink();
    if (before !== false || !signedIn) return;
    const link = takeLink();
    if (link) setTimeout(() => router.navigate(link as Href), 0);
    setWelcoming(true);
    setTimeout(() => setWelcoming(false), 1400);
  }, [signedIn, session.pending]);
  useTalkSignedOut(!signedIn && !session.pending);
  useWatchSignedOut(!signedIn && !session.pending);
  const accepting = useAcceptPendingInvite(signedIn && !session.pending);
  const entering = enteringShown({ signedIn, launching, welcoming, ready, accepting });
  const wantsFirstRun = ready && signedIn && (org.none || fresh) && !accepting && !accountDeletion;
  const [firstRunShown, setFirstRunShown] = useState(false);
  const firstRun = wantsFirstRun && firstRunShown;
  const suspendedShown = suspended !== null && !deletingAccount;
  const baseCovered = suspendedShown || down !== null || (firstRun && fresh) || !!accountDeletion;

  // A button outside the app pressed (the Action Button, Siri): the splash leaves at once for it.
  const pressWaiting = usePressWaiting();
  const launchPhase = launchPhaseOf({ sessionPending: session.pending, signedIn, orgLoading: org.loading });
  const hasUpdateHero = Boolean(signedIn && me.data?.updateAvailable);
  const appViewRef = useRef<ComponentRef<typeof View>>(null);
  useEffect(() => {
    setAppBackdropRef(appViewRef);
    return () => setAppBackdropRef(null);
  }, []);

  // The navigator is always mounted (so links and pushes can navigate); the splash covers it until ready.
  return (
    // The native bars (headers, back button tint, interface style) read React Navigation's theme: ours.
    <NavigationThemeProvider value={navigationTheme}>
      <PathnameObserver />
      {session.choosingServer ? <ChoosingServerObserver onChange={setChoosingRoute} /> : null}
      {!signedIn && !session.pending ? <ResumeAskObserver /> : null}
      {suspended !== null ? <DeletingAccountObserver onChange={setDeletingAccount} /> : null}
      <AppLockProvider signedIn={signedIn} ready={ready && !launching}>
        <GateContent
          launching={launching}
          down={down}
          scheme={scheme}
          colorsBg={colors.bg}
          appViewRef={appViewRef}
          baseCovered={baseCovered}
          inApp={inApp}
          wantsFirstRun={wantsFirstRun}
          firstRun={firstRun}
          onFirstRunChange={setFirstRunShown}
          fresh={fresh}
          orgName={org.state?.org?.name ?? null}
          entering={entering}
          orgState={org.state}
          suspended={suspended}
          suspendedShown={suspendedShown}
          accountDeletionDueAt={accountDeletion?.dueAt ?? null}
          ready={ready}
          fontsReady={fontsReady}
          hideNative={hideNative}
          launched={launched}
          signedIn={signedIn}
          launchPhase={launchPhase}
          hasUpdateHero={hasUpdateHero}
          pressWaiting={pressWaiting}
        />
      </AppLockProvider>
    </NavigationThemeProvider>
  );
}

/**
 * Every screen the person opens, as its route's pattern (ADR 0104, addendum of 2026-11-29; `lib/breadcrumbs.ts`).
 * Isolated as a leaf sibling so screen navigations never re-render `Gate` or `AppLockProvider`.
 */
function PathnameObserver() {
  const pathname = usePathname();
  useEffect(() => recordScreen(pathname), [pathname]);
  return null;
}

const CHOOSING_ROUTES = new Set(["/sign-in", "/server", "/scan"]);

function ChoosingServerObserver({ onChange }: { onChange: (choosing: boolean) => void }) {
  const pathname = usePathname();
  const isChoosing = CHOOSING_ROUTES.has(pathname);
  useLayoutEffect(() => {
    onChange(isChoosing);
  }, [isChoosing, onChange]);
  useEffect(() => () => onChange(true), [onChange]);
  return null;
}

function ResumeAskObserver() {
  const pathname = usePathname();
  useResumeAsk(true, pathname);
  return null;
}

function DeletingAccountObserver({ onChange }: { onChange: (deleting: boolean) => void }) {
  const pathname = usePathname();
  const deleting = pathname === "/account-delete";
  useLayoutEffect(() => {
    onChange(deleting);
  }, [deleting, onChange]);
  useEffect(() => () => onChange(false), [onChange]);
  return null;
}

/** Mounted only when the signed-in account has no workspace yet or is creating another, reading `/invite/` synchronously. */
function FirstRunOverlay({
  fresh,
  orgName,
  onFirstRunChange,
}: {
  fresh: boolean;
  orgName: string | null;
  onFirstRunChange: (mounted: boolean) => void;
}) {
  const pathname = usePathname();
  const onInvite = pathname.startsWith("/invite/");
  const [mountedBefore, setMountedBefore] = useState(false);
  const mounted = firstRunMounted(mountedBefore, true, onInvite);
  if (mounted !== mountedBefore) setMountedBefore(mounted);
  useLayoutEffect(() => {
    onFirstRunChange(mounted);
  }, [mounted, onFirstRunChange]);
  useEffect(() => () => onFirstRunChange(false), [onFirstRunChange]);
  if (!mounted) return null;
  return (
    <View style={onInvite ? { display: "none" } : StyleSheet.absoluteFill}>
      <OnboardingFlow another={fresh ? orgName : null} onLeave={fresh ? newWorkspaceDone : undefined} />
    </View>
  );
}

/** Memoized: the gate reads the address, which changes on every navigation, and nothing here does with it. */
const GateContent = memo(function GateContent({
  launching,
  down,
  scheme,
  colorsBg,
  appViewRef,
  baseCovered,
  inApp,
  wantsFirstRun,
  firstRun,
  onFirstRunChange,
  fresh,
  orgName,
  entering,
  orgState,
  suspended,
  suspendedShown,
  accountDeletionDueAt,
  ready,
  fontsReady,
  hideNative,
  launched,
  signedIn,
  launchPhase,
  hasUpdateHero,
  pressWaiting,
}: {
  launching: boolean;
  down: ReturnType<typeof useServerDown>;
  scheme: "light" | "dark";
  colorsBg: string;
  appViewRef: React.RefObject<ComponentRef<typeof View> | null>;
  baseCovered: boolean;
  inApp: boolean;
  wantsFirstRun: boolean;
  firstRun: boolean;
  onFirstRunChange: (mounted: boolean) => void;
  fresh: boolean;
  orgName: string | null;
  entering: boolean;
  orgState: ReturnType<typeof useOrgGate>["state"];
  suspended: Parameters<typeof SuspendedWorkspace>[0]["suspended"] | null;
  suspendedShown: boolean;
  accountDeletionDueAt: string | null;
  ready: boolean;
  fontsReady: boolean;
  hideNative: () => void;
  launched: () => void;
  signedIn: boolean;
  launchPhase: ReturnType<typeof launchPhaseOf>;
  hasUpdateHero: boolean;
  pressWaiting: boolean;
}) {
  const appLock = useAppLock();
  const compact = useCompactSurface();
  const session = useSession();
  const place = usePlace();
  const owner = signedIn && session.user && orgState ? JSON.stringify([place, session.user.id, orgState.orgId]) : null;
  const summary = compact && inApp && !!orgState && ready && !launching;
  const covered = baseCovered || appLock.locked || appLock.privacyCurtain;
  const [intent, setIntent] = useState<CoverIntent | null>(null);
  const [choice, choose] = useState<LayoutChoice>("auto");
  const previousOwner = useRef(owner);
  const consumed = useRef<CoverIntent | null>(null);
  const blocked =
    covered || !ready || launching || !!suspended || !!accountDeletionDueAt || !!down || entering || firstRun;
  useEffect(() => {
    if (owner !== previousOwner.current) {
      previousOwner.current = owner;
      choose("auto");
    }
    const action = coverAction(intent, owner, compact, blocked);
    if (!intent || action.keep) return;
    setIntent(null);
    if (action.open && consumed.current !== intent) {
      consumed.current = intent;
      router.navigate(action.open);
    }
  }, [intent, owner, compact, blocked]);

  return (
    <>
      <StatusBar style={launching && down === null ? "dark" : scheme === "dark" ? "light" : "dark"} animated />
      {/* Under the suspended screen, app lock or waiting splash the app stays mounted, out of screen readers' reach. */}
      <View
        ref={appViewRef}
        collapsable={false}
        style={{ flex: 1 }}
        pointerEvents={summary ? "none" : "auto"}
        accessibilityElementsHidden={covered || summary}
        importantForAccessibility={covered || summary ? "no-hide-descendants" : "auto"}
      >
        <FoldSession.Provider value={{ choice, choose }}>
          <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colorsBg } }}>
            <Stack.Protected guard={inApp} redirectTo="/sign-in">
              <Stack.Screen name="(app)" />
            </Stack.Protected>
            <Stack.Protected guard={!inApp} redirectTo="/">
              <Stack.Screen name="(auth)" />
            </Stack.Protected>
          </Stack>
        </FoldSession.Provider>
      </View>
      {summary && orgState ? (
        covered ? (
          <View style={[StyleSheet.absoluteFill, { backgroundColor: colorsBg }]} />
        ) : (
          <CompactSummary
            key={owner ?? orgState.orgId}
            orgId={orgState.orgId}
            selected={intent?.owner === owner ? intent.route : null}
            pick={(route) => setIntent(route && owner ? { owner, route } : null)}
          />
        )
      ) : null}
      {/* No workspace to open yet (none, or one still being set up): the first run, over the navigator (a waiting
          invitation is accepted instead). */}
      {wantsFirstRun ? <FirstRunOverlay fresh={fresh} orgName={orgName} onFirstRunChange={onFirstRunChange} /> : null}
      {entering ? <Entering org={orgName} /> : null}
      {orgState && suspended && suspendedShown ? <SuspendedWorkspace state={orgState} suspended={suspended} /> : null}
      {accountDeletionDueAt ? <DeletingAccount dueAt={accountDeletionDueAt} /> : null}
      {/* App lock gate and app-switcher privacy curtain sit above every screen and right beneath LaunchSplash. */}
      <AppLockOverlay />
      {launching ? (
        <LaunchSplash
          ready={ready}
          fontsReady={fontsReady}
          onShown={hideNative}
          onDone={launched}
          waiting={down ? <ServerDownPanel down={down} /> : null}
          eyesClosed={down !== null && !down.checking}
          dusk={down !== null && skyHourOf(serverHost(down.server)) === "dusk"}
          toHeader={signedIn}
          phase={launchPhase}
          hasUpdateHero={hasUpdateHero}
          backdropRef={appViewRef}
          hurry={pressWaiting}
        />
      ) : null}
    </>
  );
});

/**
 * A request made through a link still waits on this phone (ADR 0090 §3): opening the app returns to its screen, once,
 * from the sign-in a signed-out launch lands on. Back from there stays on the sign-in, and the request keeps waiting.
 */
function useResumeAsk(signedOut: boolean, pathname: string) {
  const resumed = useRef(false);
  useEffect(() => {
    if (!signedOut || resumed.current || !resumesAsk(pathname)) return;
    resumed.current = true;
    const asked = waitingAsk();
    if (asked) router.navigate(`/invite/${asked.token}`);
  }, [signedOut, pathname]);
}

/**
 * An invitation opened before signing in (features/auth/invite.ts), once the person is in: an email invitation is
 * accepted and its organization becomes the current one; a link's page opens again, for the account to ask to
 * join. True while one is being accepted (the first run waits).
 */
function useAcceptPendingInvite(signedIn: boolean): boolean {
  const api = useApi();
  const qc = useQueryClient();
  const org = useOrgGate();
  const [accepting, setAccepting] = useState(false);
  const choose = org.choose;
  useEffect(() => {
    if (!signedIn) return;
    let alive = true;
    void loadPendingInvite().then(async (next) => {
      if (!next || !alive) return;
      if ("open" in next) {
        forgetInvite();
        router.navigate(next.open);
        return;
      }
      setAccepting(true);
      try {
        const { orgId } = await api.orgs.acceptInvitation(next.accept, next.mail);
        await qc.invalidateQueries({ queryKey: keys.me });
        choose(orgId);
      } catch {
        // Expired, used or for another e-mail: the invitation's own screen says why when it is opened again.
      } finally {
        forgetInvite();
        if (alive) setAccepting(false);
      }
    });
    return () => {
      alive = false;
    };
  }, [signedIn, api, qc, choose]);
  return accepting;
}
