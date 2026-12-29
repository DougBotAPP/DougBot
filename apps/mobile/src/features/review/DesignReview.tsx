import { useApi, type VideoReview, type VideoReviewNote } from "@dougbot/client";
import { Image } from "expo-image";
import { type ComponentRef, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  FlatList,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { appHeaders, lastCookie } from "@/lib/auth";
import { openLink } from "@/lib/open-link";
import {
  Button,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  type HeaderAction,
  type HeaderMenuItem,
  Icon,
  Segmented,
  Sheet,
  Text,
  useTheme,
} from "@/ui";
import { router } from "@/ui/navigation";
import { usePane } from "@/ui/pane";
import { chooseAction } from "../settings/parts";
import { useOrgId } from "../shared/hooks";
import { PushedHeader, tapHaptic, useSurface } from "../shared/parts";
import { Decided, Decision } from "./Decision";
import { type PieceHandle, PieceView, usePieceSource } from "./DesignPiece";
import {
  canDownloadDesignSlide,
  canDownloadDesignZip,
  DESIGN_SCREEN_WIDTH,
  DESIGN_THUMB_WIDTH,
  designDownloadFileName,
  designNotesOf,
  designPrefetchTargets,
  designSlideState,
  designVersion,
  designZipFileName,
  designZipUrl,
  editable,
  pinNumbers,
} from "./design-logic";
import { buildDesignSlideIndex, isDesignSlideMounted } from "./design-window";
import { useReviewDownload } from "./download";
import { fraction, reviewOpen } from "./logic";
import { ownSource, useReviewWords } from "./media";
import { type Draft, NoteDraft } from "./NoteDraft";
import { ReviewNotes } from "./ReviewNotes";
import { ReviewPages, useReviewPages } from "./ReviewPages";
import { SendNext } from "./SendWorkScreen";

/*
 * A design piece's Revisor on the phone (docs/adr/doug-0010-design-review.md), the same review as the web's: its
 * slides one at a time (a sideways swipe turns them, the strip under them jumps), each note a numbered pin where it
 * points; a tap on the slide opens a note there. "Editar" opens the piece itself in the editor; the decision goes back
 * to the designer agent as on a video. A version someone edited by hand has no pictures: its page is shown instead.
 */

const GAP = 16;
/** How much of the window's height a slide takes at most beside its notes. */
const STAGE_TALL = 0.68;
const THUMB_HEIGHT = 64;
const THUMB_GAP = 8;
const EMPTY_PAGES: readonly string[] = [];
const EMPTY_MISSING: readonly number[] = [];
const EMPTY_NOTES: readonly VideoReviewNote[] = [];

/** One thumbnail cell in the horizontal strip, memoized so slide changes only re-render affected tiles. */
const DesignThumb = memo(function DesignThumb({
  n,
  slideKey,
  thumbUri,
  label,
  selected,
  thumbGone,
  waiting,
  aspect,
  onSelect,
  onError,
}: {
  n: number;
  slideKey: string;
  thumbUri: string;
  label: string;
  selected: boolean;
  thumbGone: boolean;
  waiting: number;
  aspect: number;
  onSelect: (n: number) => void;
  onError: (key: string) => void;
}) {
  const { colors: c } = useTheme();
  return (
    <Pressable
      onPress={() => onSelect(n)}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      style={[
        styles.thumb,
        { borderColor: selected ? c.green : c.line, aspectRatio: aspect, backgroundColor: c.sunken },
      ]}
    >
      {thumbGone ? (
        <View style={[StyleSheet.absoluteFill, styles.center]}>
          <Icon name="image" size={16} color={c.faint} />
        </View>
      ) : (
        <Image
          source={ownSource(thumbUri, thumbUri)}
          cachePolicy="memory-disk"
          recyclingKey={thumbUri}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          onError={() => onError(slideKey)}
        />
      )}
      {waiting > 0 ? (
        <View style={[styles.thumbCount, { backgroundColor: c.green }]}>
          <Text variant="caption" style={[styles.pinText, { color: c.greenInk }]}>
            {String(waiting)}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
});

/** One note's pin: a teardrop whose point (bottom-left) sits on the spot. */
function Pin({ n, sent, draft }: { n: number | null; sent?: boolean; draft?: boolean }) {
  const { colors: c } = useTheme();
  return (
    <View
      style={[
        styles.pin,
        {
          backgroundColor: draft ? c.warn : sent ? c.raised : c.green,
          borderColor: "#fff",
        },
      ]}
      pointerEvents="none"
    >
      <Text variant="caption" style={[styles.pinText, { color: draft ? c.onWarn : sent ? c.muted : c.greenInk }]}>
        {n === null ? "+" : String(n)}
      </Text>
    </View>
  );
}

export function DesignReview({ review }: { review: VideoReview }) {
  const w = useReviewWords();
  const d = w.design;
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const api = useApi();
  const orgId = useOrgId();
  const surface = useSurface();
  const room = useReviewPages();
  const tall = usePane().height;
  const [version, setVersion] = useState(review.version);
  const [slide, setSlide] = useState(1);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [aspect, setAspect] = useState(4 / 5);
  // Beside its notes a slide is seen whole, never taller than the page.
  const width = Math.floor(
    Math.min(room.stage - 2 * GAP, room.two ? tall * STAGE_TALL * aspect : Number.POSITIVE_INFINITY),
  );
  const [liveSlides, setLiveSlides] = useState(0);
  const [loadedSlides, setLoadedSlides] = useState<Record<string, boolean>>({});
  const [failedSlides, setFailedSlides] = useState<Record<string, boolean>>({});
  const [failedThumbs, setFailedThumbs] = useState<Record<string, boolean>>({});
  const pager = useRef<ComponentRef<typeof ScrollView>>(null);
  const piece = useRef<PieceHandle>(null);

  // A new version (the designer sent the next one, or someone saved an edit) is the one shown.
  const newest = useRef(review.version);
  useEffect(() => {
    if (review.version !== newest.current) {
      newest.current = review.version;
      setVersion(review.version);
      setSlide(1);
      setDraft(null);
    }
  }, [review.version]);

  const shown = designVersion(review, version);
  const pages = shown?.pages ?? EMPTY_PAGES;
  const missingPages = shown?.missingPages ?? EMPTY_MISSING;
  const live = pages.length === 0 && Boolean(shown?.source);
  const source = usePieceSource(review.id, version, live);
  const count = Math.max(1, pages.length || liveSlides);
  const open = reviewOpen(review, version);
  const notes = useMemo(() => designNotesOf(review.notes, version), [review.notes, version]);
  const numbers = useMemo(() => pinNumbers(notes), [notes]);
  const { missingSet, pinsByPage, openByPage } = useMemo(
    () => buildDesignSlideIndex(missingPages, notes),
    [missingPages, notes],
  );
  const thumbPages = useMemo(() => pages.map((_, i) => i + 1), [pages]);
  const pageUrl = useCallback(
    (n: number, wPx?: number, v = version) =>
      api.videoReviews?.pageUrl?.(orgId, review.id, v, n, wPx ? { w: wPx } : undefined) ?? "",
    [api, orgId, review.id, version],
  );
  const header = [review.client, w.version(version), w.status[review.status]].filter(Boolean).join(" · ");
  const height = width / aspect;

  const dl = useReviewDownload();
  const canDownloadSlide = !live && canDownloadDesignSlide(shown, slide);
  const canDownloadZip = !live && canDownloadDesignZip(shown);
  const slideArtifactId = pages[slide - 1];
  const slideDownloadUrl = canDownloadSlide
    ? pageUrl(slide) || (slideArtifactId ? api.artifacts.fileUrl(orgId, slideArtifactId) : "")
    : "";
  const zipDownloadUrl = canDownloadZip
    ? designZipUrl(api.videoReviews?.pagesZipUrl, api.videoReviews?.pageUrl, orgId, review.id, version, review.title)
    : "";
  const slideTarget = {
    url: slideDownloadUrl,
    cacheKey: `${review.id}-v${version}-p${slide}`,
    fileName: designDownloadFileName(review.title, version, slide, pages.length),
    mime: "image/png",
    mediaKind: "photo" as const,
    sniffImage: true,
  };
  const zipTarget = {
    url: zipDownloadUrl,
    cacheKey: `${review.id}-v${version}-zip`,
    fileName: designZipFileName(review.title, version),
    mime: "application/zip",
  };
  const menuChoices: HeaderMenuItem[] = [
    ...(slideDownloadUrl
      ? [
          {
            icon: "download" as const,
            sf: "square.and.arrow.down" as const,
            label: w.download,
            onPress: () => void dl.download(slideTarget, "download"),
          },
        ]
      : []),
    ...(zipDownloadUrl
      ? [
          {
            icon: "download" as const,
            sf: "arrow.down.doc" as const,
            label: d.downloadAll,
            onPress: () => void dl.download(zipTarget, "zip"),
          },
        ]
      : []),
    ...(slideDownloadUrl
      ? [
          {
            icon: "photos" as const,
            sf: "photo.on.rectangle" as const,
            label: t("mobile.files.savePhotos"),
            onPress: () => void dl.saveToPhotos(slideTarget),
          },
          {
            icon: "share" as const,
            sf: "square.and.arrow.up" as const,
            label: t("mobile.files.send"),
            onPress: () => void dl.share(slideTarget),
          },
        ]
      : []),
  ];
  const headerActions: HeaderAction[] =
    canDownloadZip && menuChoices.length > 0
      ? [
          {
            icon: "download",
            sf: "square.and.arrow.down",
            label: w.download,
            disabled: dl.busy !== null,
            menu: menuChoices,
            onPress: () => chooseAction(review.title, menuChoices, t("mobile.common.cancel")),
          },
        ]
      : slideDownloadUrl
        ? [
            {
              icon: "download",
              sf: "square.and.arrow.down",
              label: w.download,
              disabled: dl.busy !== null,
              onPress: () => void dl.download(slideTarget, "download"),
            },
            {
              icon: "more",
              sf: "ellipsis",
              label: t("mobile.files.more"),
              disabled: dl.busy !== null,
              menu: menuChoices,
              onPress: () => chooseAction(review.title, menuChoices, t("mobile.common.cancel")),
            },
          ]
        : [];
  const approvedDock =
    !open &&
    version === review.version &&
    review.status === "approved" &&
    (Boolean(slideDownloadUrl) || Boolean(zipDownloadUrl));
  const dockActions = approvedDock ? (
    zipDownloadUrl ? (
      <View style={styles.row}>
        {slideDownloadUrl ? (
          <View style={styles.grow}>
            <Button
              variant="secondary"
              wide
              label={w.download}
              loading={dl.busy === "download"}
              disabled={dl.busy !== null}
              onPress={() => void dl.download(slideTarget, "download")}
            />
          </View>
        ) : null}
        <View style={styles.grow}>
          <Button
            variant="primary"
            wide
            label={d.downloadAll}
            loading={dl.busy === "zip"}
            disabled={dl.busy !== null}
            onPress={() => void dl.download(zipTarget, "zip")}
          />
        </View>
      </View>
    ) : (
      <View style={styles.row}>
        <View style={styles.grow}>
          <Button
            variant="secondary"
            wide
            label={t("mobile.files.savePhotos")}
            loading={dl.busy === "photos"}
            disabled={dl.busy !== null}
            onPress={() => void dl.saveToPhotos(slideTarget)}
          />
        </View>
        <View style={styles.grow}>
          <Button
            variant="primary"
            wide
            label={w.download}
            loading={dl.busy === "download"}
            disabled={dl.busy !== null}
            onPress={() => void dl.download(slideTarget, "download")}
          />
        </View>
      </View>
    )
  ) : undefined;

  // Prefetch the next slide and neighboring version's slide into expo-image's disk cache without decoding full-res bitmaps into RAM.
  useEffect(() => {
    if (live) return;
    const urls = designPrefetchTargets(review, version, slide)
      .map(
        (target) =>
          api.videoReviews?.pageUrl?.(orgId, review.id, target.version, target.page, { w: DESIGN_SCREEN_WIDTH }) ?? "",
      )
      .filter(Boolean);
    if (urls.length === 0) return;
    void Image.prefetch(urls, { cachePolicy: "disk", headers: appHeaders(lastCookie()) }).catch(() => {});
  }, [api, live, orgId, review, slide, version]);

  const go = (n: number, animated = true) => {
    const next = Math.max(1, Math.min(count, n));
    setSlide(next);
    setDraft(null);
    if (live) piece.current?.send({ ed: "slide", slide: next });
    else pager.current?.scrollTo({ x: (next - 1) * width, animated });
  };
  const goRef = useRef(go);
  goRef.current = go;
  const selectThumb = useCallback((n: number) => goRef.current(n), []);
  const markThumbFailed = useCallback(
    (key: string) => setFailedThumbs((prev) => (prev[key] ? prev : { ...prev, [key]: true })),
    [],
  );
  const thumbWidth = THUMB_HEIGHT * aspect;
  const getThumbLayout = useCallback(
    (_: ArrayLike<number> | null | undefined, index: number) => ({
      length: thumbWidth,
      offset: (thumbWidth + THUMB_GAP) * index,
      index,
    }),
    [thumbWidth],
  );
  const onPaged = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const n = Math.round(e.nativeEvent.contentOffset.x / width) + 1;
    if (n !== slide) {
      setSlide(n);
      setDraft(null);
    }
  };
  const noteAt = (page: number, x: number, y: number) => {
    if (!open) return;
    tapHaptic();
    setDraft({ atMs: null, endMs: null, page, x: fraction(x), y: fraction(y) });
  };
  const pinsHere = (page: number, h: number) => (
    <>
      {(pinsByPage.get(page) ?? EMPTY_NOTES).map((n: VideoReviewNote) => (
        <View key={n.id} style={[styles.pinAt, { left: (n.x ?? 0) * width, top: (n.y ?? 0) * h }]} pointerEvents="none">
          <Pin n={numbers.get(n.id) ?? null} sent={n.sent} />
        </View>
      ))}
      {draft && draft.page === page && draft.x !== null && draft.y !== null ? (
        <View style={[styles.pinAt, { left: draft.x * width, top: draft.y * h }]} pointerEvents="none">
          <Pin n={null} draft />
        </View>
      ) : null}
    </>
  );

  const picture = (
    <>
      {review.versions.length > 1 ? (
        <Segmented
          wide
          value={String(version)}
          onChange={(v) => {
            setVersion(Number(v));
            setSlide(1);
            setDraft(null);
            setLiveSlides(0);
          }}
          items={review.versions.map((v) => ({ key: String(v.version), label: w.version(v.version) }))}
        />
      ) : null}

      <View style={styles.bar}>
        <Button variant="ghost" size="sm" label="‹" hint={d.prev} disabled={slide <= 1} onPress={() => go(slide - 1)} />
        <Text variant="subhead" style={styles.count}>
          {d.slide(slide, count)}
        </Text>
        <Button
          variant="ghost"
          size="sm"
          label="›"
          hint={d.next}
          disabled={slide >= count}
          onPress={() => go(slide + 1)}
        />
      </View>

      {live ? (
        source.data ? (
          <View style={[styles.sheet, { width }]}>
            <PieceView
              ref={piece}
              html={source.data}
              width={width}
              slide={slide}
              mode="view"
              onMessage={(m) => {
                if (m.ed === "ready") setLiveSlides(m.slides);
              }}
            />
            {/* The page shows; a tap over it is where a note goes. */}
            <Pressable
              style={StyleSheet.absoluteFill}
              disabled={!open}
              onPress={(e) => noteAt(slide, e.nativeEvent.locationX / width, e.nativeEvent.locationY / height)}
              onLayout={(e) => setAspect(e.nativeEvent.layout.width / Math.max(1, e.nativeEvent.layout.height))}
              accessibilityRole="button"
              accessibilityLabel={d.tapHint}
            >
              {pinsHere(slide, height)}
            </Pressable>
          </View>
        ) : (
          <View style={[styles.sheet, styles.center, { width, height: width * 1.25, backgroundColor: c.sunken }]}>
            <Text variant="footnote" tone="muted">
              {source.isError ? d.failedLoad : d.loading}
            </Text>
          </View>
        )
      ) : (
        <ScrollView
          ref={pager}
          horizontal
          pagingEnabled
          showsHorizontalScrollIndicator={false}
          onMomentumScrollEnd={onPaged}
          style={[styles.sheet, { width }]}
        >
          {pages.map((_, i) => {
            const n = i + 1;
            const key = `${version}:${n}`;
            // Mount only the active slide and its immediate neighbors so large decks don't decode every slide into RAM.
            if (!isDesignSlideMounted(n, slide)) {
              return <View key={key} style={{ width, height, backgroundColor: c.sunken }} />;
            }
            const uri = pageUrl(n, DESIGN_SCREEN_WIDTH);
            const state = designSlideState({
              removed: missingSet.has(n),
              failed: Boolean(failedSlides[key]),
              loaded: Boolean(loadedSlides[key]),
            });
            return (
              <Pressable
                key={key}
                disabled={!open || state === "removed"}
                onPress={(e) => noteAt(n, e.nativeEvent.locationX / width, e.nativeEvent.locationY / height)}
                accessibilityRole="image"
                accessibilityLabel={d.slideShort(n)}
                accessibilityHint={open && state !== "removed" ? d.tapHint : undefined}
                style={{ width, height, backgroundColor: c.sunken }}
              >
                {state === "removed" ? (
                  <View style={[StyleSheet.absoluteFill, styles.center, styles.stateBox]}>
                    <Icon name="image" size={28} color={c.faint} />
                    <Text variant="footnote" tone="muted" style={styles.stateText}>
                      {t("reviewHome.fileRemoved")}
                    </Text>
                  </View>
                ) : (
                  <>
                    <Image
                      source={ownSource(uri, uri)}
                      cachePolicy="memory-disk"
                      recyclingKey={uri}
                      style={{ width, height }}
                      contentFit="contain"
                      transition={120}
                      onLoad={(e) => {
                        setLoadedSlides((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
                        if (n === 1 && e.source.width > 0) setAspect(e.source.width / e.source.height);
                      }}
                      onError={() => {
                        setFailedSlides((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
                      }}
                    />
                    {state === "loading" ? (
                      <View
                        style={[StyleSheet.absoluteFill, styles.center, styles.stateBox, { backgroundColor: c.sunken }]}
                        pointerEvents="none"
                      >
                        <ActivityIndicator color={c.muted} />
                        <Text variant="footnote" tone="muted" style={styles.stateText}>
                          {d.loading}
                        </Text>
                      </View>
                    ) : null}
                    {pinsHere(n, height)}
                  </>
                )}
              </Pressable>
            );
          })}
        </ScrollView>
      )}

      {pages.length > 1 ? (
        <FlatList
          data={thumbPages}
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.strip}
          keyExtractor={(n) => `${version}:${n}`}
          initialNumToRender={8}
          maxToRenderPerBatch={6}
          windowSize={5}
          removeClippedSubviews={Platform.OS === "android"}
          getItemLayout={getThumbLayout}
          renderItem={({ item: n }) => {
            const key = `${version}:${n}`;
            return (
              <DesignThumb
                n={n}
                slideKey={key}
                thumbUri={pageUrl(n, DESIGN_THUMB_WIDTH)}
                label={d.slideShort(n)}
                selected={n === slide}
                thumbGone={missingSet.has(n) || Boolean(failedThumbs[key])}
                waiting={openByPage.get(n) ?? 0}
                aspect={aspect}
                onSelect={selectThumb}
                onError={markThumbFailed}
              />
            );
          }}
        />
      ) : null}
    </>
  );
  const talk = (
    <>
      <SendNext review={review} />
      {shown?.editedBy ? (
        <Text variant="footnote" tone="muted">
          {d.editedBy(shown.editedBy.name)}
        </Text>
      ) : null}
      {shown?.note ? (
        <Text variant="footnote" tone="muted">
          {`${w.versionNote}: ${shown.note}`}
        </Text>
      ) : null}

      <View style={styles.row}>
        {open ? (
          <View style={styles.grow}>
            <Button
              variant="secondary"
              size="sm"
              wide
              label={d.wholeTitle}
              onPress={() => setDraft({ atMs: null, endMs: null, page: null, x: null, y: null })}
            />
          </View>
        ) : null}
        {editable(review, version) ? (
          <View style={styles.grow}>
            <Button
              variant="secondary"
              size="sm"
              wide
              label={d.edit}
              onPress={() => {
                tapHaptic();
                router.push(`/review/edit/${review.id}?v=${version}`);
              }}
            />
          </View>
        ) : null}
      </View>
      {!approvedDock && (slideDownloadUrl || zipDownloadUrl) ? (
        <View style={styles.row}>
          {slideDownloadUrl ? (
            <View style={styles.grow}>
              <Button
                variant="secondary"
                size="sm"
                wide
                label={w.download}
                loading={dl.busy === "download"}
                disabled={dl.busy !== null}
                onPress={() => void dl.download(slideTarget, "download")}
              />
            </View>
          ) : null}
          {zipDownloadUrl ? (
            <View style={styles.grow}>
              <Button
                variant="secondary"
                size="sm"
                wide
                label={d.downloadAll}
                loading={dl.busy === "zip"}
                disabled={dl.busy !== null}
                onPress={() => void dl.download(zipTarget, "zip")}
              />
            </View>
          ) : slideDownloadUrl ? (
            <View style={styles.grow}>
              <Button
                variant="secondary"
                size="sm"
                wide
                label={t("mobile.files.savePhotos")}
                loading={dl.busy === "photos"}
                disabled={dl.busy !== null}
                onPress={() => void dl.saveToPhotos(slideTarget)}
              />
            </View>
          ) : null}
        </View>
      ) : null}
      {open && !draft ? (
        <Text variant="footnote" tone="faint" style={styles.hint}>
          {d.tapHint}
        </Text>
      ) : null}

      <GroupedHeader>{w.notesTitle}</GroupedHeader>
      {notes.length > 0 ? (
        <ReviewNotes reviewId={review.id} notes={notes} onSeek={() => {}} pins={numbers} onSlide={(p) => go(p)} />
      ) : (
        <View style={[styles.empty, surface]}>
          <Text variant="footnote" tone="muted">
            {open ? d.noNotes : w.noNotesClosed}
          </Text>
        </View>
      )}

      <GroupedHeader>{w.briefTitle}</GroupedHeader>
      <View style={[styles.empty, surface]}>
        <Text variant="body" tone={review.brief ? "ink" : "muted"} selectable>
          {review.brief || d.briefNone}
        </Text>
      </View>
      {review.links.length > 0 ? (
        <GroupedList>
          {review.links.map((l) => (
            <GroupedRow
              key={l.url}
              icon="link"
              label={l.label || l.url}
              sub={l.label ? l.url : undefined}
              chevron
              onPress={() => openLink(l.url)}
            />
          ))}
        </GroupedList>
      ) : null}
      {!review.agent && !review.sender ? (
        <Text variant="footnote" tone="muted">
          {d.agentGone}
        </Text>
      ) : null}
    </>
  );
  const foot = open ? (
    <Decision key={review.version} review={review} />
  ) : (
    <Decided review={review} version={version} actions={dockActions} />
  );

  return (
    <View style={[styles.fill, { backgroundColor: c.grouped }]}>
      <PushedHeader title={review.title} subtitle={header} solid={false} grouped actions={headerActions} />
      <ReviewPages picture={picture} talk={talk} foot={foot} bottom={approvedDock ? 168 : 120} />
      <Sheet open={open && draft !== null} onClose={() => setDraft(null)} solid>
        {draft ? (
          <NoteDraft
            key={`${draft.page}:${draft.x}:${draft.y}`}
            bare
            review={review}
            version={version}
            draft={draft}
            now={() => 0}
            onEnd={() => {}}
            onClose={() => setDraft(null)}
          />
        ) : null}
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  bar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  count: { fontWeight: "600", fontVariant: ["tabular-nums"] },
  sheet: { borderRadius: 12, overflow: "hidden", alignSelf: "center" },
  center: { alignItems: "center", justifyContent: "center" },
  stateBox: { gap: 8, paddingHorizontal: 24 },
  stateText: { textAlign: "center" },
  strip: { gap: 8, paddingVertical: 2 },
  thumb: { height: 64, borderRadius: 8, borderWidth: 2, overflow: "hidden" },
  thumbCount: {
    position: "absolute",
    top: 3,
    right: 3,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  row: { flexDirection: "row", gap: 8, alignItems: "center" },
  grow: { flex: 1, minWidth: 0 },
  hint: { textAlign: "center" },
  empty: { borderRadius: 16, padding: 12 },
  pinAt: { position: "absolute", width: 0, height: 0 },
  pin: {
    position: "absolute",
    left: 0,
    bottom: 0,
    width: 26,
    height: 26,
    borderWidth: 2,
    borderTopLeftRadius: 13,
    borderTopRightRadius: 13,
    borderBottomRightRadius: 13,
    borderBottomLeftRadius: 3,
    alignItems: "center",
    justifyContent: "center",
    boxShadow: "0 3px 8px rgba(0,0,0,0.4)",
  },
  pinText: { fontWeight: "700", fontSize: 12 },
});
