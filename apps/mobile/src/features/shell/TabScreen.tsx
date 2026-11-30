import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import { useIsFocused, useScrollToTop } from "expo-router";
import { type ReactElement, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Platform,
  Pressable,
  type RefreshControlProps,
  Text as RNText,
  StyleSheet,
  TextInput,
  type TextInputInstance,
  View,
} from "react-native";
import Animated, {
  Easing,
  interpolate,
  type SharedValue,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { LivePause } from "@/agent/live";
import { DB_FONTES } from "@/brand/tokens";
import { useOrg } from "@/providers/org";
import { type HeaderAction, Icon, PersonAvatar, TabFoot, useReducedMotion, useTheme } from "@/ui";
import { DougLogo } from "@/ui/DougLogo";
import { blurHere, tabBarRoom, useReducedTransparency } from "@/ui/FloatingTabBar";
import { GlassCard } from "@/ui/GlassCard";
import { barTint, glassInk, glassLook } from "@/ui/glass-look";
import { PullDoug, useDougRefresh } from "@/ui/motion/PullDoug";
import { router } from "@/ui/navigation";
import { PressScale } from "@/ui/PressScale";
import { PAGE_X } from "@/ui/rhythm";
import { Stage } from "@/ui/Stage";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { useMyFace } from "../shared/tabHeader";

/**
 * The fixed top bar's row (logo, DougBot, "+" and the person's face), under the status bar: the mockups' `.brand`
 * (2 over a 38 row), so the page's title starts 14 under it (`.ttl`), at the mock's line.
 */
export const TOP_ROW = 40;

/**
 * The top of every tab root (rule 5): the small official logo and "DougBot", "+" (new) and the person's face, which
 * opens the settings sheet (rule 4). Fixed, on the third blurred layer: clear at rest over the stage, the glass fading
 * in once the list passes under it (UI thread, `y`).
 */
export function TabTop({ y }: { y?: SharedValue<number> }) {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const safe = useSafeAreaInsets();
  const reduced = useReducedTransparency();
  const blurred = blurHere(reduced);
  const ink = glassInk(scheme);
  const me = useMyFace();
  const orgName = useOrg().org?.name ?? "";
  const glass = useAnimatedStyle(() => ({ opacity: y ? interpolate(y.value, [0, 14], [0, 1], "clamp") : 0 }));
  return (
    <View style={[styles.top, { paddingTop: safe.top, height: safe.top + TOP_ROW }]}>
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, glass]}>
        {blurred ? (
          <BlurView intensity={30} tint={scheme === "dark" ? "dark" : "light"} style={StyleSheet.absoluteFill} />
        ) : null}
        <View style={[StyleSheet.absoluteFill, { backgroundColor: barTint(scheme, blurred) }]} />
        <View style={[styles.hair, { backgroundColor: ink.hair }]} />
      </Animated.View>
      <View style={styles.row}>
        {/* The workspace open now and the way to the others (the redesign's switcher, `.wsb`): the logo, the
            workspace's name with its chevron, "DougBot" small under it. */}
        <PressScale
          onPress={() => router.push("/workspaces-sheet")}
          accessibilityRole="button"
          accessibilityLabel={t("mobile.vidro.workspaces.switch", { name: orgName })}
          hitSlop={6}
          style={styles.switcherPress}
        >
          <View style={styles.switcher}>
            <View style={styles.logo}>
              <DougLogo size={28} />
            </View>
            <View style={styles.names}>
              <View style={styles.nameLine}>
                <RNText
                  accessibilityRole="header"
                  numberOfLines={1}
                  maxFontSizeMultiplier={CHROME_MAX_SCALE}
                  style={[styles.brand, { color: ink.ink }]}
                >
                  {orgName || "DougBot"}
                </RNText>
                <Icon name="chev" size={14} color={ink.ink2} />
              </View>
              {orgName ? (
                <RNText
                  numberOfLines={1}
                  maxFontSizeMultiplier={CHROME_MAX_SCALE}
                  style={[styles.product, { color: ink.ink3 }]}
                >
                  DougBot
                </RNText>
              ) : null}
            </View>
          </View>
        </PressScale>
        <View style={styles.right}>
          <PressScale
            onPress={() => router.push("/new")}
            accessibilityRole="button"
            accessibilityLabel={t("mobile.vidro.new")}
            hitSlop={5}
            style={styles.round}
          >
            <GlassCard kind="clear" radius={17} style={styles.roundFace}>
              <Icon name="plus" size={17} color={ink.ink} />
            </GlassCard>
          </PressScale>
          <PressScale
            onPress={() => router.push("/settings-sheet")}
            accessibilityRole="button"
            accessibilityLabel={t("mobile.vidro.settings")}
            hitSlop={5}
            style={styles.round}
          >
            {me.photo ? (
              <PersonAvatar name={me.name} size={34} radius={17} photo={me.photo} />
            ) : (
              // The mockups' `.orb`: the person's initials on a small glass sphere.
              <GlassCard kind="clear" radius={17} style={styles.roundFace}>
                <RNText maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[styles.initials, { color: ink.ink }]}>
                  {initialsOf(me.name)}
                </RNText>
              </GlassCard>
            )}
          </PressScale>
        </View>
      </View>
    </View>
  );
}

/** "Ana Ribeiro" → "AR": the first letters of the first and last names. */
export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? "";
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "";
  return `${first}${last}`.toLocaleUpperCase() || "?";
}

/** The small search field's width beside the title (rule 5), and the room between it and "Cancelar" once open. */
const SEARCH_W = 148;
const CANCEL_GAP = 10;

/**
 * A tab's search in place (the owner's call on the redesign): the words typed, given back to the page, which filters
 * what it shows as they come; a row of chips under the field while there are words.
 */
export interface TabSearch {
  query: string;
  onQuery: (query: string) => void;
  /** Under the field while there are words (`Filters`: one scrollable row, faded at its ends). */
  chips?: ReactNode;
}

/**
 * The page's title, small (≈22 Manrope 800), with the small search field beside it (rule 5). With `find`, the field
 * is the page's own search: a tap grows it over the title, full width with "Cancelar" beside it, and the page
 * filters as the words come; "Cancelar" clears them and puts the title back. Without it, the field opens the
 * workspace's search.
 */
export function TitleRow({
  title,
  actions,
  search = true,
  find,
}: {
  title: string;
  actions?: HeaderAction[];
  search?: boolean;
  find?: TabSearch;
}) {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const sunk = scheme === "dark";
  const clear = glassLook(scheme, "clear");
  const well = sunk
    ? styles.sunk
    : { ...clear.rim, borderWidth: clear.rimWidth, backgroundColor: "rgba(255, 255, 255, 0.62)" };
  const words = (
    <>
      <RNText accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: ink.ink }]}>
        {title}
      </RNText>
      {(actions ?? []).map((a) => (
        <Pressable
          key={a.label}
          onPress={a.onPress}
          disabled={a.disabled}
          accessibilityRole="button"
          accessibilityLabel={a.label}
          hitSlop={6}
          style={styles.action}
        >
          <Icon name={a.icon} size={18} color={ink.ink2} />
        </Pressable>
      ))}
    </>
  );
  if (find && search)
    return (
      <SearchInPlace find={find} well={well}>
        {words}
      </SearchInPlace>
    );
  return (
    <View style={styles.titleRow}>
      {words}
      {search ? (
        <Pressable
          onPress={() => router.push("/search")}
          accessibilityRole="search"
          accessibilityLabel={t("mobile.vidro.search")}
          hitSlop={6}
          style={[styles.search, well]}
        >
          <Icon name="search" size={14} color={ink.ink3} />
          <RNText
            numberOfLines={1}
            maxFontSizeMultiplier={CHROME_MAX_SCALE}
            style={[styles.searchText, { color: ink.ink3 }]}
          >
            {t("mobile.vidro.search")}
          </RNText>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * The title row with its search in place: the field sits beside the title until it is focused, then grows to the
 * row's width over the title as the title fades, "Cancelar" coming in quietly at its end; the caret and selection in
 * the lime. One shared value drives the three, on the UI thread.
 */
function SearchInPlace({ find, well, children }: { find: TabSearch; well: object; children: ReactNode }) {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const reduced = useReducedMotion();
  const input = useRef<TextInputInstance>(null);
  const [open, setOpen] = useState(false);
  const [rowWidth, setRowWidth] = useState(0);
  const [cancelWidth, setCancelWidth] = useState(64);
  const progress = useSharedValue(0);
  useEffect(() => {
    progress.value = withTiming(open ? 1 : 0, { duration: reduced ? 0 : 260, easing: Easing.out(Easing.cubic) });
  }, [open, reduced, progress]);
  const full = Math.max(SEARCH_W, rowWidth - 2 * PAGE_X - cancelWidth - CANCEL_GAP);
  const fieldStyle = useAnimatedStyle(() => ({
    width: SEARCH_W + progress.value * (full - SEARCH_W),
    right: PAGE_X + progress.value * (cancelWidth + CANCEL_GAP),
  }));
  const titleStyle = useAnimatedStyle(() => ({ opacity: 1 - progress.value }));
  const cancelStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ translateX: (1 - progress.value) * 16 }],
  }));
  const cancel = () => {
    find.onQuery("");
    input.current?.blur();
    setOpen(false);
  };
  const lime = scheme === "dark" ? "#C5FF52" : ink.green;
  return (
    <View>
      <View style={styles.titleRow} onLayout={(e) => setRowWidth(e.nativeEvent.layout.width)}>
        <Animated.View
          pointerEvents={open ? "none" : "auto"}
          style={[styles.titleWords, { marginRight: SEARCH_W + CANCEL_GAP }, titleStyle]}
        >
          {children}
        </Animated.View>
        <Animated.View style={[styles.search, styles.searchOver, well, fieldStyle]}>
          <Icon name="search" size={14} color={ink.ink3} />
          <TextInput
            ref={input}
            value={find.query}
            onChangeText={find.onQuery}
            onFocus={() => setOpen(true)}
            placeholder={t("mobile.vidro.search")}
            placeholderTextColor={ink.ink3}
            accessibilityRole="search"
            accessibilityLabel={t("mobile.vidro.search")}
            returnKeyType="search"
            autoCorrect={false}
            autoCapitalize="none"
            clearButtonMode="while-editing"
            maxFontSizeMultiplier={CHROME_MAX_SCALE}
            keyboardAppearance={scheme}
            selectionColor={lime}
            cursorColor={lime}
            style={[styles.searchText, styles.searchInput, { color: ink.ink }]}
          />
        </Animated.View>
        <Animated.View pointerEvents={open ? "auto" : "none"} style={[styles.cancel, cancelStyle]}>
          <Pressable onPress={cancel} accessibilityRole="button" hitSlop={8}>
            <RNText
              onLayout={(e) => setCancelWidth(Math.ceil(e.nativeEvent.layout.width))}
              maxFontSizeMultiplier={CHROME_MAX_SCALE}
              style={[styles.cancelText, { color: ink.ink2 }]}
            >
              {t("mobile.common.cancel")}
            </RNText>
          </Pressable>
        </Animated.View>
      </View>
      {find.query.trim() && find.chips ? <View style={styles.chips}>{find.chips}</View> : null}
    </View>
  );
}

/**
 * The small search field of the redesign (rule 5) as a real input, for a screen that searches in place (Memória):
 * the same 148 × 32 well as the tabs' field beside the small title.
 */
export function SmallSearchField({
  value,
  onChangeText,
  placeholder,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
}) {
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const clear = glassLook(scheme, "clear");
  return (
    <View
      style={[
        styles.search,
        scheme === "dark"
          ? styles.sunk
          : { ...clear.rim, borderWidth: clear.rimWidth, backgroundColor: "rgba(255, 255, 255, 0.62)" },
      ]}
    >
      <Icon name="search" size={14} color={ink.ink3} />
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={ink.ink3}
        accessibilityLabel={placeholder}
        returnKeyType="search"
        clearButtonMode="while-editing"
        autoCorrect={false}
        maxFontSizeMultiplier={CHROME_MAX_SCALE}
        keyboardAppearance={scheme}
        selectionColor={scheme === "dark" ? "#C5FF52" : ink.green}
        style={[styles.searchText, styles.searchInput, { color: ink.ink }]}
      />
    </View>
  );
}

/** The scroll position of a tab root, for its top bar's glass. */
export function useTabScroll() {
  const y = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((e) => {
    y.value = e.contentOffset.y;
  });
  return { y, onScroll };
}

export interface TabScreenProps {
  title: string;
  actions?: HeaderAction[];
  /** No search field beside the title. */
  noSearch?: boolean;
  /** The page's own search, in place (`TabSearch`); without it the field opens the workspace's search. */
  find?: TabSearch;
  /** Between the title and the content, scrolling with it (filters, chips). */
  below?: ReactNode;
  children?: ReactNode;
  refreshControl?: ReactElement<RefreshControlProps>;
  onScrollBeginDrag?: () => void;
  /** The list scrolls sideways inside (the widgets): no paging by the parent. */
  scrollEnabled?: boolean;
  /** Kept from the old tab roots' props (`useTabHeader`, `LargeTitleScreen`), with nothing to draw here. */
  brand?: boolean;
  grouped?: boolean;
  pullMark?: ReactNode;
  bare?: boolean;
}

/**
 * A tab root of the redesign: the stage, the fixed top bar, the small title and search, then the content, scrolling
 * under the top bar and clear of the floating tab bar. Agents inside stop moving while the tab is not on show.
 */
export function TabScreen({
  title,
  actions,
  noSearch,
  find,
  below,
  children,
  refreshControl,
  onScrollBeginDrag,
  scrollEnabled = true,
}: TabScreenProps) {
  const safe = useSafeAreaInsets();
  const { scheme } = useTheme();
  const focused = useIsFocused();
  const foot = useContext(TabFoot);
  const { y, onScroll } = useTabScroll();
  // Pull to refresh with the Doug (docs/adr/doug-0060-animations.md): he rises in the gap under the top bar.
  const pull = useDougRefresh(refreshControl);
  // A press on the tab already on show takes its list back to the top, as the system's bar did.
  const list = useRef<Animated.ScrollView>(null);
  useScrollToTop(list);
  return (
    <View style={styles.screen}>
      <Stage />
      <LivePause paused={!focused}>
        <Animated.ScrollView
          ref={list}
          onScroll={onScroll}
          onScrollBeginDrag={onScrollBeginDrag}
          scrollEventThrottle={16}
          scrollEnabled={scrollEnabled}
          refreshControl={pull.refreshControl}
          contentInsetAdjustmentBehavior="never"
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            paddingTop: safe.top + TOP_ROW,
            paddingBottom: tabBarRoom(safe.bottom) + (foot?.height ?? 0),
          }}
        >
          <TitleRow title={title} {...(actions ? { actions } : {})} {...(find ? { find } : {})} search={!noSearch} />
          {below}
          {children}
        </Animated.ScrollView>
      </LivePause>
      {/* The page fades out under the floating tab bar and the home indicator (the mockups' `.fade`): one static
          gradient over the list, never a blur. */}
      <LinearGradient
        pointerEvents="none"
        colors={scheme === "dark" ? FADE_DARK : FADE_LIGHT}
        locations={[0, 0.65]}
        style={styles.fade}
      />
      {refreshControl ? (
        <PullDoug y={y} top={safe.top + TOP_ROW} refreshing={pull.refreshing} done={pull.done} />
      ) : null}
      <TabTop y={y} />
      {foot?.node}
    </View>
  );
}

/** The fade's two colors: transparent into the stage's floor (`#070807` dark, `#EEF0EC` light) by 65% of its height. */
const FADE_DARK = ["rgba(7, 8, 7, 0)", "#070807"] as const;
const FADE_LIGHT = ["rgba(238, 240, 236, 0)", "#EEF0EC"] as const;

const styles = StyleSheet.create({
  screen: { flex: 1 },
  fade: { position: "absolute", left: 0, right: 0, bottom: 0, height: 140 },
  top: { position: "absolute", left: 0, right: 0, top: 0 },
  hair: { position: "absolute", left: 0, right: 0, bottom: 0, height: StyleSheet.hairlineWidth },
  row: { height: TOP_ROW, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: PAGE_X },
  logo: { borderRadius: 8, overflow: "hidden" },
  brand: { flexShrink: 1, fontFamily: DB_FONTES.titulo800, fontSize: 16, lineHeight: 18, letterSpacing: -0.32 },
  switcherPress: { flexShrink: 1, minWidth: 0 },
  switcher: { flexDirection: "row", alignItems: "center", gap: 9, minWidth: 0 },
  names: { flexShrink: 1, minWidth: 0 },
  nameLine: { flexDirection: "row", alignItems: "center", gap: 4 },
  product: { fontFamily: DB_FONTES.texto500, fontSize: 11, lineHeight: 13 },
  initials: { fontFamily: DB_FONTES.titulo700, fontSize: 13 },
  right: { marginLeft: "auto", flexDirection: "row", alignItems: "center", gap: 8 },
  round: { width: 34, height: 34, borderRadius: 17 },
  roundFace: { width: 34, height: 34, alignItems: "center", justifyContent: "center" },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: PAGE_X,
    paddingTop: 14,
    paddingBottom: 10,
  },
  title: { flexShrink: 1, fontFamily: DB_FONTES.titulo800, fontSize: 22, lineHeight: 28, letterSpacing: -0.66 },
  action: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  search: {
    marginLeft: "auto",
    width: 148,
    height: 32,
    borderRadius: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 11,
  },
  sunk: { backgroundColor: "rgba(0, 0, 0, 0.28)", borderWidth: 1, borderColor: "rgba(255, 255, 255, 0.05)" },
  // Over the row's right end, grown by `SearchInPlace` (its `right` and `width` animated).
  // The row's 14 on top, the 32 well centered on the 32 of the title's line.
  searchOver: { position: "absolute", top: 14, marginLeft: 0 },
  titleWords: { flex: 1, minWidth: 0, minHeight: 32, flexDirection: "row", alignItems: "center", gap: 10 },
  cancel: { position: "absolute", right: PAGE_X, top: 14, height: 32, justifyContent: "center" },
  cancelText: { fontFamily: DB_FONTES.texto500, fontSize: 14, lineHeight: 20 },
  chips: { paddingBottom: 8 },
  // `minWidth: 0`: a field's own width never squeezes the magnifier beside it out of the pill.
  searchText: { flex: 1, minWidth: 0, fontFamily: DB_FONTES.texto400, fontSize: 12.5 },
  // The field's own look is the pill's: no focus outline of the web's over it.
  searchInput: {
    paddingVertical: 0,
    height: 30,
    ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : null),
  },
});
