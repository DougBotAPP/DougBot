import { type ArtifactDetail, isLiveFileKind, useOfficePreview, useOpenAs } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import type { DeckData } from "@dougbot/live/office";
import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { appHeaders, lastCookie } from "@/lib/auth";
import { useOrg } from "@/providers/org";
import { Button, SCREEN_X, Text, useTheme } from "@/ui";
import { router } from "@/ui/navigation";
import { usePane } from "@/ui/pane";
import { LoadFailed } from "../../shared/FirstUse";
import { useErrorToast, useOrgId } from "../../shared/hooks";
import { type OfficeView, officeKindOf } from "../logic";
import { liveRoute } from "../routes";
import type { SketchPicture, SketchSlide } from "../shared/LiveCover";
import { slideHeight } from "../slides/logic";
import { SlideView } from "../slides/SlideView";
import { tableWorkbook } from "../spreadsheet/model";
import { GridBones } from "../spreadsheet/SheetGrid";
import { WorkbookView } from "../spreadsheet/WorkbookView";

/**
 * Office files and old tables in the file screen (ADR 0198): the server reads an upload (`…/preview`) and the phone
 * draws what it read, never the file's bytes: a workbook in the spreadsheet's own grid, read-only, a deck as its
 * slides, one under the other, a Word document's page in the file screen's isolated web view (`useOfficeHtml`). Under
 * the upload, what it is and "Editar como planilha / apresentação / documento", which makes an editable copy beside it.
 */

/** A workbook (an uploaded `xlsx`, `xls`, `ods`, `csv`) or an old table, read-only in the spreadsheet's grid. */
export function SheetPage({ detail }: { detail: ArtifactDetail }) {
  const orgId = useOrgId();
  const content = detail.content;
  const table = content.kind === "table" ? content : null;
  const preview = useOfficePreview(orgId, table ? null : detail.id, detail.shownVersion);
  const workbook = useMemo(
    () =>
      table
        ? tableWorkbook(detail.title, table.columns, table.rows)
        : preview.data?.kind === "workbook"
          ? preview.data.workbook
          : null,
    [table, detail.title, preview.data],
  );
  if (!table && (preview.isError || (preview.data && preview.data.kind !== "workbook")))
    return <Failed onRetry={() => void preview.refetch()} />;
  if (!workbook) return <GridBones />;
  return <WorkbookView workbook={workbook} footer={table ? null : <EditAs detail={detail} view="sheet" />} />;
}

const DECK_PAD_TOP = 16;
const SLIDE_GAP = 16;
const SLIDE_NUMBER_H = 18;
const SLIDE_INNER_GAP = 6;

const slideKeyExtractor = (_: SketchSlide, i: number) => String(i);

const DeckSlideRow = memo(function DeckSlideRow({
  item,
  index,
  deck,
  slideWidth,
  picture,
}: {
  item: SketchSlide;
  index: number;
  deck: DeckData;
  slideWidth: number;
  picture: SketchPicture;
}) {
  return (
    <View style={styles.slide}>
      <Text variant="caption" tone="faint" style={styles.number}>
        {index + 1}
      </Text>
      <SlideView theme={deck.theme} slide={item} width={slideWidth} deck={deck} picture={picture} mode="thumb" />
    </View>
  );
});

/** An uploaded deck (`pptx`), its slides one under the other at the screen's width, read-only. */
export function DeckPage({ detail }: { detail: ArtifactDetail }) {
  const orgId = useOrgId();
  const { colors: c } = useTheme();
  const insets = useSafeAreaInsets();
  const { width } = usePane();
  const preview = useOfficePreview(orgId, detail.id, detail.shownVersion);
  const deck = preview.data?.kind === "deck" ? preview.data.deck : null;
  const slides = useMemo(() => (deck ? deckSketches(deck) : []), [deck]);
  const picture = useMemo<SketchPicture>(() => {
    const headers = appHeaders(lastCookie());
    return (name) => {
      const url = deck?.media[name]?.url;
      return url ? { uri: url, headers } : null;
    };
  }, [deck]);
  const slideWidth = width - SCREEN_X * 2;
  const rowHeight = useMemo(
    () => SLIDE_NUMBER_H + SLIDE_INNER_GAP + slideHeight(slideWidth, deck ?? undefined) + SLIDE_GAP,
    [slideWidth, deck],
  );
  const getItemLayout = useCallback(
    (_: ArrayLike<SketchSlide> | null | undefined, index: number) => ({
      length: rowHeight,
      offset: DECK_PAD_TOP + rowHeight * index,
      index,
    }),
    [rowHeight],
  );
  const renderItem = useCallback(
    ({ item, index }: { item: SketchSlide; index: number }) =>
      deck ? <DeckSlideRow item={item} index={index} deck={deck} slideWidth={slideWidth} picture={picture} /> : null,
    [deck, slideWidth, picture],
  );
  if (preview.isError || (preview.data && !deck)) return <Failed onRetry={() => void preview.refetch()} />;
  if (!deck) return <DeckBones />;
  return (
    <View style={[styles.fill, { backgroundColor: c.sunken }]}>
      <FlatList
        data={slides}
        keyExtractor={slideKeyExtractor}
        getItemLayout={getItemLayout}
        contentContainerStyle={styles.deck}
        initialNumToRender={4}
        windowSize={5}
        renderItem={renderItem}
      />
      <EditAs detail={detail} view="deck" />
      <View style={{ height: insets.bottom, backgroundColor: c.bg }} />
    </View>
  );
}

/** A deck's slides as sketches draw them: pictures by their media name. */
export function deckSketches(deck: DeckData): SketchSlide[] {
  return deck.slides
    .filter((s) => !s.hidden)
    .map((s) => ({
      ...(s.bg ? { bg: typeof s.bg === "string" ? s.bg : { asset: s.bg.media } } : {}),
      elements: s.elements.map(({ media, ...el }) => (media ? { ...el, asset: media } : el)),
    }));
}

/**
 * Under an upload: what it is ("Arquivo do Excel") and the way to work on it here ("Editar como planilha"), which makes
 * a copy beside it and opens that; the upload stays as it is. Only for whoever may add files.
 */
export function EditAs({ detail, view }: { detail: ArtifactDetail; view: OfficeView }) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const orgId = useOrgId();
  const { org } = useOrg();
  const openAs = useOpenAs(orgId);
  const failed = useErrorToast();
  const name = detail.content.kind === "file" ? detail.content.name || detail.title : detail.title;
  const kind = officeKindOf(name, view);
  const editAs = view === "sheet" ? "workbook" : view === "deck" ? "deck" : "document";
  const make = () =>
    openAs.mutate(detail.id, {
      // The copy is a live file (ADR 0196): it opens on its own screen.
      onSuccess: (made) =>
        isLiveFileKind(made.kind)
          ? router.push(liveRoute(made.kind, made.id))
          : router.push({ pathname: "/file/[id]", params: { id: made.id } }),
      onError: failed,
    });
  return (
    <View style={[styles.bar, { backgroundColor: c.bg, borderTopColor: c.line2 }]}>
      <Text variant="footnote" tone="faint" numberOfLines={2} style={styles.what}>
        {t(`live.office.kind.${kind}`)}
      </Text>
      {can(org, "upload_files") && detail.inDrive !== false ? (
        <Button
          variant="secondary"
          size="sm"
          label={t(`live.office.editAs.${editAs}`)}
          hint={t("live.office.editAsHint")}
          loading={openAs.isPending}
          onPress={make}
        />
      ) : null}
    </View>
  );
}

function Failed({ onRetry }: { onRetry: () => void }) {
  return (
    <View style={styles.middle}>
      <LoadFailed onRetry={onRetry} />
    </View>
  );
}

/** A deck's shape while it is read: two slides' places. */
function DeckBones() {
  const { colors: c } = useTheme();
  const { width } = usePane();
  const w = width - SCREEN_X * 2;
  return (
    <View style={[styles.fill, styles.deck, { backgroundColor: c.sunken }]} accessibilityState={{ busy: true }}>
      {[0, 1].map((i) => (
        <View key={i} style={[styles.slideBone, { width: w, height: (w * 9) / 16, backgroundColor: c.plate }]} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  middle: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: SCREEN_X },
  deck: { paddingHorizontal: SCREEN_X, paddingTop: DECK_PAD_TOP, paddingBottom: 24 },
  slide: { gap: SLIDE_INNER_GAP, marginBottom: SLIDE_GAP },
  number: { fontVariant: ["tabular-nums"], height: SLIDE_NUMBER_H, lineHeight: SLIDE_NUMBER_H },
  slideBone: { borderRadius: 8 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 52,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  what: { flex: 1, minWidth: 0 },
});
