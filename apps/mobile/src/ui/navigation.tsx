import {
  DarkTheme,
  DefaultTheme,
  router as expoRouter,
  type Href,
  type NativeStackNavigationOptions,
  type Theme as NavigationTheme,
  Stack,
} from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { isValidElement, type ReactNode, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DB_FONTES } from "@/brand/tokens";
import { clearBarTop, glassHeaderOptions, needsHeaderBlur, pushOnce, stackPushAnimation } from "@/lib/nav";
import { BarLeft } from "./BarLeft";
import { IconButton } from "./IconButton";
import { useLightMotion } from "./motion/light";
import { sheetColors } from "./palette";
import { ClearSide } from "./pane";
import { useSimpleMode } from "./simple-mode";
import { useTheme } from "./theme";

/**
 * Options for the native navigators (react-native-screens through expo-router): the theme the native
 * headers read, the large-title stacks of the tabs, pushed screens and form sheets. Colors always come
 * from our theme, so light/dark follows the person's choice.
 */

const legacyBlur = needsHeaderBlur(Platform.OS, Platform.Version);

/** Where a push goes while a column stands beside the page (features/wide): it answers whether it took it whole. */
let columnPush: ((href: unknown) => boolean) | null = null;
export const setColumnPush = (to: typeof columnPush) => {
  columnPush = to;
};

const push = pushOnce((...args: Parameters<typeof expoRouter.push>) => {
  if (!columnPush?.(args[0])) expoRouter.push(...args);
});
/**
 * The app's router: expo-router's, whose screens a quick double tap would push twice (its stack only folds a push of a
 * screen marked `singular`), pushing each screen once per tap (`pushOnce`). expo-router binds its methods after the
 * first render, so each is read when called. Every screen imports this one, never expo-router's.
 */
export const router: typeof expoRouter = new Proxy(expoRouter, {
  get: (target, key, receiver) => (key === "push" ? push : Reflect.get(target, key, receiver)),
});

/** A piece of the native header that changes with the screen (actions, a custom title). */
export interface HeaderSlotStore {
  get(): ReactNode;
  set(node: ReactNode): void;
  subscribe(listener: () => void): () => void;
}

const MAX_SLOT_DEPTH = 4;

/**
 * Conservative shallow structural equality for header slot nodes: skips redundant `HeaderSlot` re-renders and
 * synchronous native header commits when a screen re-renders with an identical JSX element while always propagating
 * any changed prop, callback reference, key, type, or child.
 */
export function sameSlotNode(a: ReactNode, b: ReactNode, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth >= MAX_SLOT_DEPTH) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameSlotNode(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  if (!isValidElement(a) || !isValidElement(b)) return false;
  if (a.type !== b.type || a.key !== b.key) return false;
  const ap = a.props as Record<string, unknown>;
  const bp = b.props as Record<string, unknown>;
  if (ap === bp) return true;
  const aKeys = Object.keys(ap);
  const bKeys = Object.keys(bp);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.hasOwn(bp, k)) return false;
    const av = ap[k];
    const bv = bp[k];
    if (Object.is(av, bv)) continue;
    if (k === "children" && sameSlotNode(av as ReactNode, bv as ReactNode, depth + 1)) continue;
    return false;
  }
  return true;
}

export function createHeaderSlot(initial: ReactNode): HeaderSlotStore {
  let node = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => node,
    set(next) {
      if (sameSlotNode(node, next)) return;
      node = next;
      for (const l of listeners) l();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Keeps `node` (an element rebuilt on every render of the screen) in a stable store, so the screen's
 * header options stay the same object and `setOptions` isn't called on every render; `HeaderSlot` shows
 * the latest node inside the header.
 */
export function useHeaderSlot(node: ReactNode): HeaderSlotStore {
  const [slot] = useState(() => createHeaderSlot(node));
  useLayoutEffect(() => {
    slot.set(node);
  }, [slot, node]);
  return slot;
}

/** Renders the latest node of a `useHeaderSlot` store. */
export function HeaderSlot({ slot }: { slot: HeaderSlotStore }) {
  const node = useSyncExternalStore(slot.subscribe, slot.get, slot.get);
  return <>{node}</>;
}

/** React Navigation's theme from ours (back button tint, header text, userInterfaceStyle of the bars). */
export function useNavigationTheme(): NavigationTheme {
  const { colors, scheme } = useTheme();
  return useMemo(() => {
    const base = scheme === "dark" ? DarkTheme : DefaultTheme;
    return {
      ...base,
      dark: scheme === "dark",
      // DougBot's type in the system's bars too: Manrope for titles, Inter for the rest.
      fonts: {
        regular: { fontFamily: DB_FONTES.texto400, fontWeight: "400" },
        medium: { fontFamily: DB_FONTES.texto500, fontWeight: "500" },
        bold: { fontFamily: DB_FONTES.titulo700, fontWeight: "700" },
        heavy: { fontFamily: DB_FONTES.titulo800, fontWeight: "800" },
      },
      colors: {
        ...base.colors,
        primary: colors.ink,
        background: colors.bg,
        card: colors.bg,
        text: colors.ink,
        border: colors.line,
        notification: colors.ink,
      },
    };
  }, [colors, scheme]);
}

/**
 * The bar over content that scrolls under it: the system glass on iOS 26 (nothing set, so the system
 * draws it), a blur on older iOS, an opaque bar on Android (content starts below it).
 */
function useScrollUnderBar(): NativeStackNavigationOptions {
  const simple = useSimpleMode();
  const { colors, scheme } = useTheme();
  return useMemo<NativeStackNavigationOptions>(() => {
    if (!simple && Platform.OS === "ios") {
      return legacyBlur
        ? {
            headerTransparent: true,
            headerBlurEffect: scheme === "dark" ? "systemChromeMaterialDark" : "systemChromeMaterialLight",
          }
        : {};
    }
    return { headerTransparent: false, headerStyle: { backgroundColor: colors.bg } };
  }, [colors.bg, scheme, simple]);
}

/**
 * The stack inside a tab (Conversas, Portal, Decisões, Revisão, Ferramentas). The title is set here too so the first
 * frame already has it.
 */
export function TabStack({ title }: { title: string }) {
  // The redesign's tab roots draw their own top (`TabScreen`: the logo, "+", the face, the small title and search),
  // so the stack shows no native bar; the title still names the screen for VoiceOver and the back buttons.
  return (
    <Stack screenOptions={TAB_ROOT_OPTIONS} screenLayout={clearLayout}>
      <Stack.Screen name="index" options={{ title }} />
    </Stack>
  );
}

/** A tab's page keeps clear of a closed iPhone Duo's column; the system's bar around it finds its own place. */
export const clearLayout = ({ children }: { children: ReactNode }) => <ClearSide>{children}</ClearSide>;

const TAB_ROOT_OPTIONS: NativeStackNavigationOptions = {
  headerShown: false,
  contentStyle: { backgroundColor: "transparent" },
};

/**
 * A pushed screen (conversation, mission, agent, delete account): native bar, back chevron only, the
 * edge swipe back, the platform's push animation. Opaque by default (lists and composers lay out below
 * it); `PushedHeader` switches a screen to a bar its content scrolls under. On Android the back button is a
 * round plate floating like iOS 26's glass one (the toolbar's own arrow sat bare on the bar).
 */
export function usePushedOptions(): NativeStackNavigationOptions {
  const { colors } = useTheme();
  // The system's own Reduce Motion, never the theme's (always on while the app keeps still): the push stays the
  // platform's native one (docs/adr/doug-0147-mobile-stability-first.md).
  const lightMotion = useLightMotion();
  const { t } = useTranslation();
  const backTitle = t("mobile.common.back");
  return useMemo<NativeStackNavigationOptions>(
    () => ({
      headerShown: true,
      title: "",
      headerBackButtonDisplayMode: "minimal",
      // Hidden by the minimal button, but VoiceOver reads it: without it the back button was named after the
      // route group under it, "(tabs)".
      headerBackTitle: backTitle,
      headerTransparent: false,
      headerStyle: { backgroundColor: colors.bg },
      headerShadowVisible: false,
      headerTitleStyle: { color: colors.ink, fontFamily: DB_FONTES.titulo700, fontWeight: "700" },
      headerTintColor: colors.ink,
      gestureEnabled: true,
      // From the right on every platform (Android's native iOS-style push, not its flat default); a cross-fade with
      // less motion.
      animation: stackPushAnimation(Platform.OS, lightMotion),
      // The cross-fade short (the push keeps the platform's own length).
      ...(!lightMotion ? { animationDuration: 200 } : {}),
      contentStyle: { backgroundColor: colors.bg },
      ...plateBack(backTitle),
    }),
    [colors, backTitle, lightMotion],
  );
}

/** Android's back button: a round plate (the toolbar's own arrow hidden); iOS keeps the system's. */
function plateBack(label: string): NativeStackNavigationOptions {
  if (Platform.OS !== "android") return {};
  return {
    headerBackVisible: false,
    headerLeft: ({ canGoBack }) =>
      canGoBack ? (
        <BarLeft>
          <IconButton icon="back" label={label} plate onPress={() => goBack()} />
        </BarLeft>
      ) : null,
  };
}

/**
 * Back to the screen this one was opened from, so leaving a flow lands where the person was; `fallback` (home by
 * default) when it was opened by a link with nothing under it.
 */
export function goBack(fallback: Href = "/") {
  if (router.canGoBack()) router.back();
  else router.replace(fallback);
}

/** The bar of a pushed screen whose content scrolls under it (needs `contentInsetAdjustmentBehavior="automatic"`). */
export function useScrollUnderPushedOptions(): NativeStackNavigationOptions {
  const bar = useScrollUnderBar();
  return useMemo<NativeStackNavigationOptions>(
    () =>
      // On iOS, clear the opaque defaults of `usePushedOptions` (options merge by spread, so an explicit
      // `undefined` lets iOS 26 draw its own glass bar).
      Platform.OS === "ios" ? { headerTransparent: undefined, headerStyle: undefined, ...bar } : bar,
    [bar],
  );
}

/** Frosted glass navigation bar for pushed scroll-under screens such as conversations, applied from frame 0. */
export function useGlassPushedOptions(): NativeStackNavigationOptions {
  const { scheme, colors } = useTheme();
  const simple = useSimpleMode();
  return useMemo<NativeStackNavigationOptions>(
    () =>
      simple
        ? { headerTransparent: true, headerShadowVisible: false, headerStyle: { backgroundColor: colors.bg } }
        : (glassHeaderOptions(scheme, Platform.OS, Platform.Version) as NativeStackNavigationOptions),
    [colors.bg, scheme, simple],
  );
}

/**
 * On a closed iPhone Duo the system's bar starts below the screen's top: its glass would leave a strip over itself, so
 * the conversation draws the whole ground (`barGround` in `ChatScreen`).
 */
export const ON_GROUND = { headerBlurEffect: "none" } as const;

/** Over a full-bleed cover (the agent's sky): a clear bar on both platforms, the back button over the art. */
export const coverBarOptions: NativeStackNavigationOptions = {
  headerTransparent: true,
  headerStyle: { backgroundColor: "transparent" },
};

/**
 * A native form sheet (Requests, Você): drag to dismiss, detents, the grabber, and on iOS the screen behind
 * scales back. `detents` are fractions of the screen height, ascending, or `"fitToContents"`: the sheet is as tall
 * as what it holds (its content in `SheetScreen fit`), the same on every screen size. On iOS 26 the system draws its
 * corners (floating, concentric with the screen's); a radius of ours would square them off at the bottom. Sheets sit on the grouped gray
 * (white cards on it, like iOS), lifted above the screen in dark (`sheetColors`); `raised` for a sheet that is
 * one white card. The content goes in `SheetSurface` (`SheetScreen` does it): its colors, and Android's grabber.
 */
export function useFormSheetOptions(
  detents: number[] | "fitToContents",
  background: "raised" | "bg" = "bg",
): NativeStackNavigationOptions {
  const { colors: screen, scheme } = useTheme();
  const colors = useMemo(() => sheetColors(screen, scheme), [screen, scheme]);
  const key = typeof detents === "string" ? detents : detents.join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the detents array
  return useMemo<NativeStackNavigationOptions>(() => {
    // One white card in light; in dark the lifted sheet either way.
    const fill = background === "raised" ? screen.raised : colors.grouped;
    if (Platform.OS === "web") return webSheetOptions(detents, fill, scheme);
    return {
      headerShown: false,
      presentation: "formSheet",
      sheetAllowedDetents: detents,
      sheetGrabberVisible: true,
      ...(Platform.OS === "ios" && !legacyBlur ? null : { sheetCornerRadius: 28 }),
      sheetExpandsWhenScrolledToEdge: true,
      contentStyle: { backgroundColor: fill },
    };
  }, [key, background, colors, screen, scheme]);
}

/**
 * The phone app has no sheets on the web, where only the screen harness runs it (harness/README.md): there a form
 * sheet is drawn as iOS shows one at its first detent, over the screen it opened from, so a screenshot compares with
 * its mockup. The veil is the sheet's own spread shadow; nothing of the phone's own sheets changes.
 */
function webSheetOptions(
  detents: number[] | "fitToContents",
  fill: string,
  scheme: "light" | "dark",
): NativeStackNavigationOptions {
  const first = typeof detents === "string" ? null : (detents[0] ?? 1);
  return {
    headerShown: false,
    presentation: "transparentModal",
    contentStyle: {
      // A top in percent is of the screen's height (a margin's would be of its width).
      // A sheet that fits its content: pinned to the foot at its own height (a column's `marginTop: auto` collapsed it).
      ...(first === null
        ? { position: "absolute", left: 0, right: 0, bottom: 0 }
        : { position: "absolute", left: 0, right: 0, bottom: 0, top: `${Math.round((1 - first) * 100)}%` }),
      backgroundColor: fill,
      borderTopLeftRadius: 32,
      borderTopRightRadius: 32,
      overflow: "hidden",
      boxShadow: `0px 0px 0px 100vmax ${scheme === "dark" ? "rgba(0, 0, 0, 0.55)" : "rgba(13, 14, 12, 0.25)"}`,
    },
  };
}

/**
 * The room a pushed screen keeps on top for its clear iOS bar, so tabs and lists start below the bar and never behind
 * the back button (`clearBarTop`: the stack's own height, never less than the status bar and a bar).
 */
export function useClearBarTop(): number {
  const reported = useHeaderHeight();
  const insets = useSafeAreaInsets();
  return clearBarTop(Platform.OS, reported, insets.top);
}
