import { useNavigationContainerRef } from "expo-router";
import { type ComponentType, type ReactNode, useEffect, useMemo, useState } from "react";
import { Platform, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { LivePause } from "@/agent/live";
import { useTheme } from "@/ui";
import { PAD } from "@/ui/device";
import { openedFromColumn, setBeside, touched } from "@/ui/last-touch";
import { setColumnPush } from "@/ui/navigation";
import { PaneRoom } from "@/ui/pane";
import { type Form, shellOf } from "@/ui/pane-layout";
import { Stage } from "@/ui/Stage";
import { BookBar } from "./BookBar";
import { useDeskKeys } from "./desk-keys";
import { useLevelBars } from "./level-bars";
import { useListHidden } from "./list-hidden";
import { openOnPage } from "./navigate";
import { Rail } from "./Rail";
import { OVER, SPREAD } from "./rooms";
import { useWhere } from "./useWhere";
import { CHATS_ROUTE } from "./where";

/**
 * What the book's left page shows of each place. Resolved lazily when `Column` mounts on tablets/foldables
 * (`shell.form !== "phone"`), keeping Portal/Reviews/Tools off phone cold-boot evaluation.
 */
const PAGE_LOADERS: Record<string, () => ComponentType> = {
  [CHATS_ROUTE]: () => (require("../chats/ChatsScreen") as typeof import("../chats/ChatsScreen")).ChatsScreen,
  portal: () => (require("../portal/PortalScreen") as typeof import("../portal/PortalScreen")).PortalScreen,
  reviews: () => {
    const { ReviewsScreen } = require("../review/ReviewsScreen") as typeof import("../review/ReviewsScreen");
    return function ReviewsColumn() {
      return <ReviewsScreen tab />;
    };
  },
  tools: () => (require("../shell/ToolsScreen") as typeof import("../shell/ToolsScreen")).ToolsScreen,
};
const resolvedPages: Record<string, ComponentType> = {};
function resolvePage(name: string): ComponentType | undefined {
  const cached = resolvedPages[name];
  if (cached) return cached;
  const load = PAGE_LOADERS[name];
  if (!load) return undefined;
  const page = load();
  resolvedPages[name] = page;
  return page;
}

/**
 * How the signed-in app stands on this device (`pane-layout.ts`, docs/adr/doug-0237-big-screens.md): the navigation's
 * own stack is the page, and beside it stand an iPad's rail and conversations or an iPhone Duo's left page. The page is
 * always the same view in the same place of the tree, so folding, turning or resizing never starts it again: what was
 * open, half written or half read is there in the new shape.
 */
export function WideShell({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  const { width, height, fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const container = useNavigationContainerRef();
  const place = useWhere((w) => w.place);
  const spread = useWhere((w) => SPREAD.has(w.top));
  const listHidden = useListHidden();
  const shell = shellOf({
    os: Platform.OS,
    pad: PAD,
    width,
    height,
    left: insets.left,
    right: insets.right,
    fontScale,
    chats: place === CHATS_ROUTE,
    spread,
    listHidden,
  });
  const beside = shell.column > 0;
  useLevelBars(!PAD && width > height);
  useDeskKeys(shell.form === "ipad", shell.listFits, listHidden);
  useEffect(() => {
    setBeside(beside);
    if (!beside) return;
    setColumnPush((href) => openedFromColumn() && openOnPage(container, href, (name) => !OVER.has(name)));
    return () => {
      setBeside(false);
      setColumnPush(null);
    };
  }, [beside, container]);
  const wide = shell.form !== "phone";
  return (
    <View style={[styles.row, { backgroundColor: colors.bg }]}>
      {wide ? (
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <Stage />
        </View>
      ) : null}
      {shell.form === "ipad" ? (
        <View onTouchStart={touched.page}>
          <Rail width={shell.rail} listAway={shell.listFits && !beside} />
        </View>
      ) : null}
      {wide ? <Column form={shell.form} place={place} width={shell.column} height={height} /> : null}
      <View
        key="page"
        onTouchStart={touched.page}
        style={[styles.page, shell.rail > 0 || beside ? [styles.sheet, { borderColor: colors.line2 }] : null]}
      >
        <PaneRoom
          width={shell.page}
          height={height}
          form={shell.form}
          beside={beside}
          x={shell.rail + shell.column}
          home={beside || shell.listFits}
          left={shell.rail === 0 && !beside}
        >
          {children}
        </PaneRoom>
        {/* Its edge drawn over it, so the page keeps its whole width. */}
        {shell.rail > 0 || beside ? (
          <View pointerEvents="none" style={[styles.edge, { borderColor: colors.line2 }]} />
        ) : null}
      </View>
    </View>
  );
}

/**
 * What an iPhone Duo's left page keeps at its top: the clock is over the right one alone, and this puts the page's head
 * on the line of the right page's own bar.
 */
const BOOK_TOP = 20;

/** The column: the places seen in it stay drawn behind the one on show, so going back to one finds it as it was. */
function Column({ form, place, width, height }: { form: Form; place: string; width: number; height: number }) {
  const [seen, setSeen] = useState<readonly string[]>([]);
  // Its last width while it is away, so what is kept isn't laid out again at none.
  const [last, setLast] = useState(width);
  if (width > 0 && last !== width) setLast(width);
  if (width > 0 && PAGE_LOADERS[place] && !seen.includes(place)) setSeen([...seen, place]);
  const pages = useMemo(() => seen.map((name) => [name, resolvePage(name)] as const), [seen]);
  const away = width === 0;
  if (seen.length === 0) return null;
  return (
    <View
      onTouchStart={touched.column}
      style={away ? styles.away : { width }}
      accessibilityElementsHidden={away}
      importantForAccessibility={away ? "no-hide-descendants" : "auto"}
    >
      <PaneRoom
        width={width || last}
        height={height}
        form={form}
        part="column"
        left={form === "duo"}
        right={false}
        topMost={form === "duo" ? BOOK_TOP : undefined}
      >
        {pages.map(([name, Page]) =>
          Page ? (
            <View key={name} style={name === place ? styles.fill : styles.away}>
              <LivePause paused={away || name !== place}>
                <Page />
              </LivePause>
            </View>
          ) : null,
        )}
        {form === "duo" ? <BookBar /> : null}
      </PaneRoom>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flex: 1, flexDirection: "row" },
  fill: { flex: 1 },
  away: { display: "none" },
  page: { flex: 1, minWidth: 0 },
  // The page's own edge toward the column: a sheet lying on the stage, its corners round on that side.
  sheet: {
    overflow: "hidden",
    borderTopLeftRadius: 24,
    borderBottomLeftRadius: 24,
    borderCurve: "continuous",
  },
  edge: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 48,
    borderTopLeftRadius: 24,
    borderBottomLeftRadius: 24,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderCurve: "continuous",
  },
});
