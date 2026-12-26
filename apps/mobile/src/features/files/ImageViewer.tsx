import { useArtifact, useMediaOverview } from "@dougbot/client";
import { formatBytes } from "@dougbot/client/lib/files";
import { keepWhole } from "@dougbot/client/lib/format";
import { type PictureComparison, pictureShares, usePictureComparison } from "@dougbot/client/lib/picture-comparison";
import { Image } from "expo-image";
import { StatusBar } from "expo-status-bar";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type FlatList as RNFlatList,
  type StyleProp,
  StyleSheet,
  useWindowDimensions,
  View,
  type ViewStyle,
} from "react-native";
import { FlatList } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  Button,
  Icon,
  type IconName,
  PressScale,
  SCREEN_X,
  Segmented,
  Sheet,
  Text,
  ToastHost,
  useReducedMotion,
  useToast,
} from "@/ui";
import { useAndroidBackDismiss } from "@/ui/android/useAndroidBackDismiss";
import { useMediaOn } from "../media-gen/logic";
import { openNewMedia } from "../media-gen/nav";
import { ModelLogo } from "../media-gen/parts";
import { Face } from "../shared/Face";
import { useColors, useDirectory, useOrgId } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { copyText, goBack } from "../shared/parts";
import { savedAt, useFileActions, useSavedWhen } from "./actions";
import { QrPreview, useApproveAct, usePictureQr } from "./DeliveryKit";
import { decodeFileList, fileInfo, generationFacts, makeParams, pageStep, type ViewerMake, viewerMakes } from "./logic";
import { pictureCopy, thumbSource, useLightPicture } from "./source";
import { tellViewerPlace } from "./viewer-place";
import { ZoomableImage } from "./ZoomableImage";

/**
 * A message's pictures, full screen, as the web's gallery (docs/adr/doug-0011): the picture's own colors blurred behind
 * it; who sent it, when and its size, "2 de 4" and × on top; pinch and double tap to zoom, swipe or ‹ › between the
 * pictures, drag down to close; at the foot a glass bar of icons (Variar, Editar, Virar vídeo where Mídia is on, Enviar,
 * the details, ⋯), Salvar em Fotos as the one wide button, and the message's pictures in a strip. The details (the
 * request, model, format, length, cost) are a sheet. A tap hides and shows the bars.
 */
export function ImageViewer({
  files: rawFiles,
  at,
  from,
}: {
  files: string | string[] | undefined;
  at: string | undefined;
  /** The stack it opened from, told where the person stops. */
  from?: string | undefined;
}) {
  return (
    // Toasts show inside the modal (the app's host sits under it).
    <ToastHost>
      <Viewer rawFiles={rawFiles} at={at} from={from} />
    </ToastHost>
  );
}

const WHITE = "#fff";
const DIM = "rgba(255,255,255,0.6)";
const PLATE = "rgba(255,255,255,0.14)";
/** The glass bar's fill and rim: opaque enough to read over any picture's colors. */
const BAR = "rgba(18,20,18,0.82)";
const RIM = "rgba(255,255,255,0.12)";
/** The strip's tiles and per-slot width (`thumb + border + horizontal margin`). */
const THUMB = 48;
const THUMB_SLOT = THUMB + 4 + 8;
/** The bar's icon buttons: 44, a thumb's reach. */
const ACT = 44;
/** ‹ and ›'s plate: they sit on the picture itself, and a white chevron on a light plate vanishes on a light picture. */
const SCRIM = "rgba(0,0,0,0.45)";
/** The round buttons over the picture. */
const ROUND = 44;

function Viewer({
  rawFiles,
  at,
  from,
}: {
  rawFiles: string | string[] | undefined;
  at: string | undefined;
  from: string | undefined;
}) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const dir = useDirectory();
  const savedWhen = useSavedWhen();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const reduced = useReducedMotion();
  const pager = useRef<RNFlatList<(typeof files)[number]>>(null);
  const files = useMemo(() => decodeFileList(rawFiles), [rawFiles]);
  const first = Math.min(Math.max(Number(at) || 0, 0), Math.max(files.length - 1, 0));
  const [index, setIndex] = useState(first);
  const [zoomed, setZoomed] = useState(false);
  const [chrome, setChrome] = useState(true);
  const drag = useSharedValue(0);
  const [picked, setPicked] = useState<{ index: number; version: number | undefined } | null>(null);
  const current = files[index];
  const version = picked?.index === index ? picked.version : current?.version;
  const detail = useArtifact(orgId, current?.id ?? null, version).data;
  const pictures = usePictureComparison(orgId, detail, (version) => setPicked({ index, version }));
  const comparing = pictures?.comparing;
  const actions = useFileActions(detail);
  const mediaOn = useMediaOn();
  const [details, setDetails] = useState(false);
  // Approving the version shown and its QR code, read on the phone (docs/adr/doug-0195-delivery-kit.md).
  const approval = useApproveAct(detail);
  const qr = usePictureQr(detail);
  const [qrOpen, setQrOpen] = useState(false);
  const close = useCallback(() => goBack(), []);
  const toggleChrome = useCallback(() => setChrome((v) => !v), []);
  useAndroidBackDismiss(() => {
    if (details) setDetails(false);
    else if (pictures?.comparing) pictures.select(String(pictures.shown));
    else close();
  });
  useEffect(() => {
    if (from) tellViewerPlace(from, index);
  }, [from, index]);

  const onPage = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const i = Math.round(e.nativeEvent.contentOffset.x / width);
      if (i !== index && i >= 0 && i < files.length) setIndex(i);
    },
    [width, index, files.length],
  );
  const prev = pageStep(index, -1, files.length);
  const next = pageStep(index, 1, files.length);
  // The side buttons and the strip: the pager slides there (at once with reduced motion), as a swipe would.
  const turn = useCallback(
    (to: number | null) => {
      if (to === null) return;
      setIndex(to);
      pager.current?.scrollToOffset({ offset: to * width, animated: !reduced });
    },
    [width, reduced],
  );
  const pageLayout = useCallback(
    (_: ArrayLike<(typeof files)[number]> | null | undefined, i: number) => ({
      length: width,
      offset: width * i,
      index: i,
    }),
    [width],
  );
  const thumbLayout = useCallback(
    (_: ArrayLike<(typeof files)[number]> | null | undefined, i: number) => ({
      length: THUMB_SLOT,
      offset: THUMB_SLOT * i,
      index: i,
    }),
    [],
  );
  const pageKey = useCallback(
    (f: (typeof files)[number], i: number) => {
      const shown = picked?.index === i ? picked.version : f.version;
      return `${f.id}@${shown ?? ""}`;
    },
    [picked],
  );
  const thumbKey = useCallback((f: (typeof files)[number]) => `${f.id}@${f.version ?? ""}`, []);
  const renderPage = useCallback(
    ({ item: f, index: i }: { item: (typeof files)[number]; index: number }) => {
      const shown = picked?.index === i ? picked.version : f.version;
      return (
        <Page
          id={f.id}
          {...(shown !== undefined ? { version: shown } : {})}
          width={width}
          height={height}
          drag={drag}
          near={Math.abs(i - index) <= 1}
          onZoomChange={setZoomed}
          onTap={toggleChrome}
          onDismiss={close}
        />
      );
    },
    [picked, width, height, drag, index, toggleChrome, close],
  );
  const renderThumb = useCallback(
    ({ item: f, index: i }: { item: (typeof files)[number]; index: number }) => (
      <Thumb
        id={f.id}
        index={i}
        current={i === index}
        label={t("mobile.files.place", { index: i + 1, count: files.length })}
        onSelect={turn}
      />
    ),
    [index, files.length, t, turn],
  );

  const backdrop = useAnimatedStyle(() => ({
    opacity: 1 - Math.min(Math.abs(drag.value) / (height * 0.6), 0.85),
  }));

  const info = detail ? fileInfo(detail) : null;
  const author = detail ? dir.nameOf(detail.createdBy) : "";
  const place = files.length > 1 ? t("mobile.files.place", { index: index + 1, count: files.length }) : "";
  const sub = detail
    ? [savedWhen(savedAt(detail)), info && info.size !== null ? formatBytes(i18n.language, info.size) : ""]
        .filter(Boolean)
        .map(keepWhole)
        .join(" · ")
    : "";
  const makes = detail ? viewerMakes(detail, mediaOn) : [];
  // Mídia's form, the viewer closed first: the person goes on from there, and Back leads to the conversation.
  const make = (what: ViewerMake) => {
    if (!detail) return;
    const params = makeParams(what, detail);
    close();
    openNewMedia(params);
  };
  const MAKE: Record<ViewerMake, { icon: IconName; label: string }> = {
    vary: { icon: "repeat", label: t("mediaGen.viewerVary") },
    edit: { icon: "pen", label: t("mediaGen.viewerEdit") },
    video: { icon: "play", label: t("mediaGen.viewerToVideo") },
  };

  return (
    <View style={styles.screen}>
      <StatusBar style="light" hidden={!chrome} animated />
      <Animated.View style={[StyleSheet.absoluteFill, styles.black, backdrop]}>
        {/* The picture's own colors, blurred and dimmed behind it, as the web's `.lightbox__ground`. */}
        {current ? <Ground id={current.id} version={version} /> : null}
      </Animated.View>
      {!comparing && (
        <FlatList
          ref={pager}
          data={files}
          keyExtractor={pageKey}
          renderItem={renderPage}
          getItemLayout={pageLayout}
          initialScrollIndex={first}
          horizontal
          pagingEnabled
          scrollEnabled={!zoomed && files.length > 1}
          showsHorizontalScrollIndicator={false}
          windowSize={3}
          initialNumToRender={1}
          maxToRenderPerBatch={2}
          onMomentumScrollEnd={onPage}
          style={StyleSheet.absoluteFill}
        />
      )}

      <Chrome
        visible={chrome}
        drag={drag}
        style={[styles.top, comparing && styles.inFlow, { paddingTop: insets.top + 8 }]}
      >
        {/* Who sent it and when, beside the count and ×: the name wraps, never cut. The file's name is the screen
            reader's, as the web's dialog title. */}
        <View style={styles.who} accessible accessibilityLabel={[info?.name, author, sub].filter(Boolean).join(", ")}>
          {detail ? <Face who={detail.createdBy} size={28} live={false} /> : null}
          <View style={styles.whoText}>
            <Text variant="subhead" style={[styles.bold, { color: WHITE }]} numberOfLines={2}>
              {author}
            </Text>
            {sub ? (
              <Text variant="footnote" style={{ color: DIM }}>
                {sub}
              </Text>
            ) : null}
          </View>
        </View>
        {place ? (
          <View style={styles.place}>
            <Text variant="footnote" style={[styles.bold, { color: WHITE }]}>
              {keepWhole(place)}
            </Text>
          </View>
        ) : null}
        <Round icon="x" label={t("mobile.common.close")} onPress={close} />
      </Chrome>

      {pictures?.comparing && <PicturePair key={pictures.id} pictures={pictures} />}

      {/* Gone while zoomed, as the swipe is: the fingers move the picture then. */}
      {files.length > 1 && !comparing ? (
        <Chrome visible={chrome && !zoomed} drag={drag} style={[styles.sides, { top: height / 2 - ROUND / 2 }]}>
          {prev !== null ? (
            <View style={[styles.side, { left: insets.left + 12 }]}>
              <Round icon="left" label={t("mobile.files.previous")} plate={SCRIM} onPress={() => turn(prev)} />
            </View>
          ) : null}
          {next !== null ? (
            <View style={[styles.side, { right: insets.right + 12 }]}>
              <Round icon="right" label={t("mobile.files.next")} plate={SCRIM} onPress={() => turn(next)} />
            </View>
          ) : null}
        </Chrome>
      ) : null}

      <Chrome
        visible={chrome}
        drag={drag}
        style={[styles.bottom, comparing && styles.inFlow, { paddingBottom: insets.bottom + 12 }]}
      >
        {pictures && (
          <View style={styles.save}>
            <Segmented
              wide
              value={pictures.value}
              onChange={(v) => {
                setZoomed(false);
                pictures.select(v);
              }}
              items={[
                ...pictures.pair.map(({ version }) => ({
                  key: String(version),
                  label: t("artifacts.imageVersion", { version }),
                })),
                { key: "compare", label: t("artifacts.compareImages") },
              ]}
            />
          </View>
        )}
        <View style={styles.bar} accessibilityRole="toolbar" accessibilityLabel={t("mediaGen.viewerActions")}>
          {makes.map((m) => (
            <Act key={m} icon={MAKE[m].icon} label={MAKE[m].label} disabled={!detail} onPress={() => make(m)} />
          ))}
          <Act
            icon="share"
            label={t("mobile.files.send")}
            busy={actions.busy === "share"}
            disabled={!detail}
            onPress={actions.share}
          />
          {qr ? <Act icon="grid" label={t("deliveryKit.qr.look")} onPress={() => setQrOpen(true)} /> : null}
          {approval ? (
            <Act
              icon={approval.approved ? "checks" : "checkc"}
              label={approval.label}
              busy={approval.busy}
              pressed={approval.approved}
              onPress={approval.press}
            />
          ) : null}
          <Act icon="info" label={t("mediaGen.viewerDetails")} disabled={!detail} onPress={() => setDetails(true)} />
          <Act icon="more" label={t("mobile.files.more")} disabled={!detail} onPress={() => actions.more(false)} />
        </View>
        <View style={styles.save}>
          <Button
            variant="primary"
            wide
            label={t("mobile.files.savePhotos")}
            loading={actions.busy === "photos"}
            disabled={!detail}
            onPress={actions.savePhotos}
          />
        </View>
        {files.length > 1 ? (
          <FlatList
            data={files}
            keyExtractor={thumbKey}
            renderItem={renderThumb}
            getItemLayout={thumbLayout}
            horizontal
            showsHorizontalScrollIndicator={false}
            windowSize={5}
            initialNumToRender={8}
            maxToRenderPerBatch={8}
            contentContainerStyle={styles.strip}
            accessibilityLabel={t("mediaGen.viewerStrip")}
          />
        ) : null}
      </Chrome>

      <Sheet open={details} onClose={() => setDetails(false)}>
        {detail ? <Details detail={detail} name={info?.name ?? detail.title} /> : null}
      </Sheet>
      <Sheet open={qrOpen && Boolean(qr)} onClose={() => setQrOpen(false)}>
        {qr ? <QrPreview text={qr} onDone={() => setQrOpen(false)} /> : null}
      </Sheet>
    </View>
  );
}

/** The picture's small copy behind it, blurred to its colors and dimmed, so the bars read on any picture. */
const Ground = memo(function Ground({ id, version }: { id: string; version?: number | undefined }) {
  const orgId = useOrgId();
  const source = useMemo(() => {
    const copy = pictureCopy(orgId, id, "tile", version);
    return { uri: copy.uri, headers: copy.headers, cacheKey: copy.cacheKey };
  }, [orgId, id, version]);
  return (
    <>
      <Image
        source={source}
        style={StyleSheet.absoluteFill}
        contentFit="cover"
        blurRadius={60}
        transition={180}
        accessible={false}
      />
      <View style={[StyleSheet.absoluteFill, styles.dim]} />
    </>
  );
});

/** One of the message's pictures in the strip: the one on screen ringed in the green. */
const Thumb = memo(function Thumb({
  id,
  index,
  current,
  label,
  onSelect,
}: {
  id: string;
  index: number;
  current: boolean;
  label: string;
  onSelect: (index: number) => void;
}) {
  const orgId = useOrgId();
  const c = useColors();
  const source = useMemo(() => {
    const src = thumbSource(orgId, id);
    return { uri: src.uri, headers: src.headers };
  }, [orgId, id]);
  const handlePress = useCallback(() => onSelect(index), [onSelect, index]);
  return (
    <PressScale
      to={0.92}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: current }}
      style={[styles.thumb, { borderColor: current ? c.green : "transparent" }]}
    >
      <Image
        source={source}
        style={[styles.thumbImg, { opacity: current ? 1 : 0.6 }]}
        contentFit="cover"
        accessible={false}
      />
    </PressScale>
  );
});

/** The details sheet: the request (copied with one tap), then the model, format, length and cost Mídia used. */
function Details({ detail, name }: { detail: NonNullable<ReturnType<typeof useArtifact>["data"]>; name: string }) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const toast = useToast();
  const g = detail.generation ?? null;
  const models = useMediaOverview(orgId, Boolean(g)).data?.models;
  const model = g ? models?.find((m) => m.id === g.model) : undefined;
  const facts = g ? generationFacts(g, model?.label ?? null) : [];
  const label = { model: "viewerModel", format: "viewerFormat", length: "viewerLength", cost: "viewerCost" } as const;
  const copy = () =>
    g &&
    void copyText(g.prompt).then((ok) =>
      toast(
        ok ? { title: t("mediaGen.viewerPromptCopied"), icon: "copy" } : { title: t("mobile.app.failed"), icon: "x" },
      ),
    );
  return (
    <View style={styles.details}>
      <Text variant="title2">{name}</Text>
      {g ? (
        <>
          <View style={styles.section}>
            <View style={styles.eyebrowRow}>
              <Text variant="footnote" tone="muted" style={styles.bold}>
                {t("mediaGen.viewerPrompt")}
              </Text>
              <PressScale
                to={0.9}
                onPress={copy}
                accessibilityRole="button"
                accessibilityLabel={t("mediaGen.viewerCopyPrompt")}
                hitSlop={10}
              >
                <Icon name="copy" size={18} />
              </PressScale>
            </View>
            <Text variant="body" selectable>
              {g.prompt}
            </Text>
          </View>
          <View style={styles.section}>
            {facts.map((f) => (
              <View key={f.key} style={styles.fact}>
                <Text variant="body" tone="muted" style={styles.factKey}>
                  {t(`mediaGen.${label[f.key]}`)}
                </Text>
                <View style={styles.factValue}>
                  {f.key === "model" && model ? (
                    <ModelLogo id={model.id} label={model.label} brand={model.brand} />
                  ) : null}
                  <Text variant="body" style={styles.factText}>
                    {f.key === "length"
                      ? t("mediaGen.secondsValue", { count: Number(f.value) })
                      : f.key === "cost"
                        ? t("mediaGen.credits", {
                            count: Number(f.value),
                            formatted: Number(f.value).toLocaleString(i18n.language),
                          })
                        : String(f.value)}
                  </Text>
                </View>
              </View>
            ))}
          </View>
        </>
      ) : (
        <Text variant="body" tone="muted">
          {t("mediaGen.viewerNotGenerated")}
        </Text>
      )}
    </View>
  );
}

function PicturePair({ pictures }: { pictures: PictureComparison }) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState<Record<number, { width: number; height: number }>>({});
  const shares = pictureShares(pictures.pair, loaded);
  const choose = async () => {
    const key = await pickOne({
      title: t("artifacts.compareWith"),
      value: String(pictures.peer.version),
      options: pictures.others.map(({ version }) => ({
        key: String(version),
        label: t("artifacts.imageVersion", { version }),
      })),
    });
    if (key) pictures.compare(Number(key));
  };
  return (
    <View style={styles.pair}>
      {pictures.pair.map(({ version }, i) => {
        const label = t("artifacts.imageVersion", { version });
        return (
          <View key={version} style={styles.pane}>
            <View style={[styles.print, styles.center]}>
              <VersionImage
                id={pictures.id}
                version={version}
                label={label}
                size={shares[i]}
                onSize={(width, height) => setLoaded((s) => ({ ...s, [version]: { width, height } }))}
              />
            </View>
            <View style={styles.caption}>
              {version === pictures.shown ? (
                <View
                  style={styles.chosen}
                  accessible
                  accessibilityLabel={`${t("artifacts.selectedVersion")}, ${label}`}
                >
                  <Icon name="check" size={16} color={WHITE} />
                  <Text variant="footnote" style={{ color: WHITE }}>
                    {label}
                  </Text>
                </View>
              ) : pictures.others.length > 1 ? (
                <Button
                  variant="secondary"
                  size="sm"
                  label={label}
                  hint={t("artifacts.compareWith")}
                  onPress={() => void choose()}
                />
              ) : (
                <Text variant="footnote" style={{ color: WHITE }}>
                  {label}
                </Text>
              )}
            </View>
          </View>
        );
      })}
    </View>
  );
}

function VersionImage({
  id,
  version,
  label,
  size,
  onSize,
}: {
  id: string;
  version: number;
  label: string;
  size: ReturnType<typeof pictureShares>[number] | undefined;
  onSize: (width: number, height: number) => void;
}) {
  const { t } = useTranslation();
  const picture = useLightPicture(useOrgId(), id, version, "view");
  const [failed, setFailed] = useState(false);
  if (failed || picture.isError)
    return (
      <Text variant="footnote" style={{ color: WHITE }}>
        {t("files.previewFailed")}
      </Text>
    );
  if (!picture.source) return <ActivityIndicator color={WHITE} />;
  return (
    <Image
      source={picture.source}
      contentFit="contain"
      style={size}
      accessible
      accessibilityLabel={label}
      onLoad={({ source }) => onSize(source.width, source.height)}
      onError={() => setFailed(picture.fail())}
    />
  );
}

const Page = memo(function Page({
  id,
  version,
  width,
  height,
  drag,
  near,
  onZoomChange,
  onTap,
  onDismiss,
}: {
  id: string;
  version?: number;
  width: number;
  height: number;
  drag: SharedValue<number>;
  /** Only the pictures next to the one on screen load. */
  near: boolean;
  onZoomChange: (z: boolean) => void;
  onTap: () => void;
  onDismiss: () => void;
}) {
  const orgId = useOrgId();
  // The viewer's copy (2048 px): enough for a phone's screen at 3x, a fraction of a camera's original.
  const picture = useLightPicture(orgId, near ? id : null, version, "view");
  return (
    <View style={{ width, height, alignItems: "center", justifyContent: "center" }}>
      {picture.source ? (
        <ZoomableImage
          uri={picture.source.uri}
          headers={picture.source.headers}
          cacheKey={picture.source.cacheKey}
          onError={() => void picture.fail()}
          width={width}
          height={height}
          drag={drag}
          onZoomChange={onZoomChange}
          onTap={onTap}
          onDismiss={onDismiss}
        />
      ) : picture.isError ? (
        <Icon name="image" size={30} color={DIM} />
      ) : (
        <ActivityIndicator color={WHITE} />
      )}
    </View>
  );
});

/** The bars: fade with a tap, and while the picture is dragged away. */
function Chrome({
  visible,
  drag,
  style,
  children,
}: {
  visible: boolean;
  drag: SharedValue<number>;
  style: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const shown = useSharedValue(1);
  useEffect(() => {
    shown.value = withTiming(visible ? 1 : 0, { duration: 180 });
  }, [visible, shown]);
  const anim = useAnimatedStyle(() => ({
    opacity: shown.value * (1 - Math.min(Math.abs(drag.value) / 80, 1)),
  }));
  return (
    <Animated.View pointerEvents={visible ? "box-none" : "none"} style={[style, anim]}>
      {children}
    </Animated.View>
  );
}

function Round({
  icon,
  label,
  onPress,
  disabled = false,
  plate = PLATE,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  plate?: string;
}) {
  return (
    <PressScale
      to={0.9}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      style={[styles.round, { backgroundColor: plate }]}
      contentStyle={styles.center}
    >
      <Icon name={icon} size={20} color={WHITE} />
    </PressScale>
  );
}

/** One of the glass bar's icon buttons: the icon alone, its name for the screen reader. */
function Act({
  icon,
  label,
  onPress,
  busy = false,
  disabled = false,
  pressed,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
  /** A toggle's state (Aprovar): said to the screen reader. */
  pressed?: boolean;
}) {
  return (
    <PressScale
      to={0.9}
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy, disabled, ...(pressed === undefined ? {} : { selected: pressed }) }}
      style={styles.act}
      contentStyle={styles.center}
    >
      {busy ? <ActivityIndicator color={WHITE} /> : <Icon name={icon} size={22} color={WHITE} />}
    </PressScale>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "transparent" },
  black: { backgroundColor: "#000" },
  dim: { backgroundColor: "rgba(0,0,0,0.55)" },
  top: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: SCREEN_X,
    paddingBottom: 8,
  },
  who: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8 },
  whoText: { flex: 1, gap: 2 },
  place: { paddingHorizontal: 12, height: 32, borderRadius: 16, justifyContent: "center", backgroundColor: PLATE },
  bold: { fontWeight: "600" },
  round: { width: ROUND, height: ROUND, borderRadius: ROUND / 2 },
  center: { alignItems: "center", justifyContent: "center" },
  inFlow: { position: "relative" },
  pair: { flex: 1, flexDirection: "row", gap: 8, paddingHorizontal: SCREEN_X, paddingBottom: 8 },
  pane: { flex: 1, gap: 8 },
  print: { flex: 1 },
  caption: { minHeight: 44, alignItems: "center", justifyContent: "center" },
  chosen: { flexDirection: "row", gap: 4, alignItems: "center" },
  sides: { position: "absolute", left: 0, right: 0, height: ROUND },
  side: { position: "absolute", top: 0 },
  bottom: { position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: SCREEN_X, gap: 12 },
  bar: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignSelf: "center",
    width: "100%",
    maxWidth: 420,
    padding: 4,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: RIM,
    backgroundColor: BAR,
  },
  act: { width: ACT, height: ACT, borderRadius: 12 },
  save: { alignSelf: "center", width: "100%", maxWidth: 420 },
  strip: { paddingHorizontal: 2, alignItems: "center", flexGrow: 1, justifyContent: "center" },
  thumb: {
    width: THUMB + 4,
    height: THUMB + 4,
    marginHorizontal: 4,
    borderRadius: 10,
    borderWidth: 2,
    padding: 0,
    overflow: "hidden",
  },
  thumbImg: { width: THUMB, height: THUMB, borderRadius: 8 },
  details: { gap: 16, paddingHorizontal: SCREEN_X, paddingBottom: 16 },
  section: { gap: 4 },
  eyebrowRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  fact: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 36 },
  factKey: { width: 96 },
  factValue: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8 },
  factText: { flexShrink: 1 },
});
