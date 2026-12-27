import { useApi, useExportPanorama } from "@dougbot/client";
import {
  type BlockViewPart,
  CREATIVE_LIMITS,
  type PanoramaRect,
  panoramaGeometry,
  type SwapPiece,
} from "@dougbot/ui/blocks/spec";
import { useEventListener } from "expo";
import { Image, type ImageSource } from "expo-image";
import { useVideoPlayer, VideoView } from "expo-video";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type LayoutChangeEvent, Pressable, StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { openLink } from "@/lib/open-link";
import { Button, haptics, Icon, Text } from "@/ui";
import { ownSource } from "../review/media";
import { useColors, useOrgId } from "../shared/hooks";
import { TextArea } from "../shared/TextArea";
import type { MobileSayContext, MobileValues } from "./StudioParts";

/**
 * The creative-review parts of a live block on the phone (ADR 0113, `@dougbot/ui/blocks/creative-review`), the
 * web's `CreativeReview.tsx` in native parts: real comments as copy arguments, the brand-swap test, behind-the-scenes
 * moments approved before use, and a panoramic photo as a continuous carousel exported as real slides.
 */

type View_<K extends string> = Extract<BlockViewPart, { kind: K }>;

function Head({ title, sub, aside }: { title: string; sub?: string; aside?: ReactNode }) {
  return (
    <View style={styles.head}>
      <View style={styles.flex}>
        <Text variant="caption" tone="muted" style={styles.eyebrow}>
          {title.toUpperCase()}
        </Text>
        {sub ? (
          <Text variant="caption" tone="faint">
            {sub}
          </Text>
        ) : null}
      </View>
      {aside}
    </View>
  );
}

function Pill({ text, tone }: { text: string; tone?: "ok" | "warn" }) {
  const c = useColors();
  const color = tone === "ok" ? c.greenText : tone === "warn" ? c.amberInk : c.ink2;
  const border = tone === "ok" ? c.greenGlow : tone === "warn" ? c.amber : c.line2;
  return (
    <View style={[styles.pill, { borderColor: border, backgroundColor: c.raised }]}>
      <Text variant="caption" style={[styles.bold, { color }]}>
        {text}
      </Text>
    </View>
  );
}

function Card({ children }: { children: ReactNode }) {
  const c = useColors();
  return <View style={[styles.card, { backgroundColor: c.sunken, borderColor: c.line2 }]}>{children}</View>;
}

export function CommentProofPart({
  part: p,
  values,
  copy,
}: {
  part: View_<"comment_proof">;
  values: MobileValues;
  copy: MobileSayContext;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const sendKey = `${p.key}.send`;
  const said = copy.said.has(sendKey);
  const chosen = p.items.filter((x) => x.selected);
  const toggle = (id: string) => {
    haptics.selection();
    values.set({ [p.name]: p.selected.includes(id) ? p.selected.filter((x) => x !== id) : [...p.selected, id] });
  };
  return (
    <Card>
      <Head
        title={p.label || t("creativeReview.comments.title")}
        sub={t("creativeReview.comments.lead")}
        aside={
          <Pill
            text={t("creativeReview.comments.count", { count: chosen.length })}
            tone={chosen.length ? "ok" : undefined}
          />
        }
      />
      {p.items.map((item) => (
        <Pressable
          key={item.id}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: item.selected }}
          onPress={() => toggle(item.id)}
          style={[
            styles.item,
            { backgroundColor: c.raised, borderColor: item.selected ? copy.accent : c.line2 },
            item.selected && styles.itemOn,
          ]}
        >
          <View style={styles.quoteRow}>
            <Icon name="quote" size={16} color={copy.accentInk} />
            <View style={styles.flex}>
              <Text variant="body" style={styles.quote}>
                {item.quote}
              </Text>
              <Text variant="caption" tone="faint">
                {item.author ? `${item.author} · ${item.source}` : item.source}
              </Text>
            </View>
          </View>
          <View style={styles.gap4}>
            <Text variant="caption" tone="faint" style={styles.semi}>
              {t("creativeReview.comments.benefit")}
            </Text>
            <Text variant="subhead">{item.benefit}</Text>
          </View>
          <View style={styles.gap4}>
            <Text variant="caption" tone="faint" style={styles.semi}>
              {t("creativeReview.comments.argument")}
            </Text>
            <Text variant="subhead" style={styles.semi}>
              {item.argument}
            </Text>
          </View>
          <View style={styles.rowStart}>
            <Icon
              name={item.selected ? "checkc" : "circle"}
              size={18}
              color={item.selected ? copy.accentInk : c.muted}
            />
            <Text variant="caption" style={[styles.semi, { color: item.selected ? c.ink : c.muted }]}>
              {item.selected ? t("creativeReview.comments.picked") : t("creativeReview.comments.pick")}
            </Text>
          </View>
        </Pressable>
      ))}
      <Button
        variant="primary"
        size="sm"
        wide
        label={
          said
            ? t("blocks.said")
            : chosen.length
              ? t("creativeReview.comments.send")
              : t("creativeReview.comments.none")
        }
        disabled={!chosen.length || copy.busy || said}
        onPress={() =>
          copy.say(
            sendKey,
            t("creativeReview.comments.say", {
              list: chosen.map((x) => `• "${x.quote}" (${x.source}) → ${x.argument}`).join("\n"),
            }),
          )
        }
      />
    </Card>
  );
}

function Pieces({ pieces, mark }: { pieces: SwapPiece[]; mark: string }) {
  return (
    <Text variant="subhead">
      {pieces.map((piece, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one text, in order
        <Text key={i} variant="subhead" style={piece.brand ? [styles.bold, { backgroundColor: mark }] : undefined}>
          {piece.text}
        </Text>
      ))}
    </Text>
  );
}

const alpha = (hex: string, a: number) =>
  /^#[0-9a-f]{6}$/i.test(hex)
    ? `${hex}${Math.round(a * 255)
        .toString(16)
        .padStart(2, "0")}`
    : hex;

export function BrandSwapPart({
  part: p,
  values,
  copy,
}: {
  part: View_<"brand_swap">;
  values: MobileValues;
  copy: MobileSayContext;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const sendKey = `${p.key}.send`;
  const said = copy.said.has(sendKey);
  const typed = typeof values.state[p.name] === "string" ? (values.state[p.name] as string) : "";
  const differential = p.asks ? typed.trim() : p.differential;
  return (
    <Card>
      <Head
        title={p.label || t("creativeReview.swap.title")}
        sub={t("creativeReview.swap.lead")}
        aside={
          <Pill
            text={
              p.generic
                ? t("creativeReview.swap.generic", { rival: p.rival })
                : t("creativeReview.swap.specific", { brand: p.brand })
            }
            tone={p.generic ? "warn" : "ok"}
          />
        }
      />
      <View style={[styles.item, { backgroundColor: c.raised, borderColor: c.line2 }]}>
        <Text variant="caption" tone="faint" style={styles.semi}>
          {t("creativeReview.swap.original")}
        </Text>
        <Pieces pieces={p.original} mark={alpha(copy.accent, 0.3)} />
      </View>
      <View style={styles.center}>
        <Icon name="down" size={16} color={c.muted} />
      </View>
      <View style={[styles.item, { backgroundColor: c.raised, borderColor: c.amber }]}>
        <Text variant="caption" tone="faint" style={styles.semi}>
          {t("creativeReview.swap.swapped", { rival: p.rival })}
        </Text>
        <Pieces pieces={p.swapped} mark={alpha(c.amber, 0.3)} />
      </View>
      {p.mentions === 0 ? (
        <Text variant="caption" tone="faint">
          {t("creativeReview.swap.noMention")}
        </Text>
      ) : null}
      {p.why ? (
        <Text variant="caption" tone="muted">
          {p.why}
        </Text>
      ) : null}
      {p.asks ? (
        <View style={styles.gap4}>
          <Text variant="subhead" style={styles.semi}>
            {p.question || t("creativeReview.swap.ask", { brand: p.brand })}
          </Text>
          <TextArea
            value={typed}
            maxLength={200}
            placeholder={t("creativeReview.swap.placeholder")}
            onChangeText={(text: string) => values.set({ [p.name]: text })}
          />
        </View>
      ) : (
        <View style={styles.gap4}>
          <Text variant="caption" tone="faint" style={styles.semi}>
            {t("creativeReview.swap.differential")}
          </Text>
          <Text variant="subhead" style={styles.semi}>
            {p.differential}
          </Text>
        </View>
      )}
      <Button
        variant="primary"
        size="sm"
        wide
        label={said ? t("blocks.said") : t("creativeReview.swap.send")}
        disabled={!differential || copy.busy || said}
        onPress={() =>
          copy.say(
            sendKey,
            t(p.asks ? "creativeReview.swap.say" : "creativeReview.swap.sayKeep", { text: differential }),
          )
        }
      />
    </Card>
  );
}

/** 61200 → "1:01.2". */
const clockOf = (ms: number) => {
  const tenths = Math.floor(ms / 100);
  const s = Math.floor(tenths / 10);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}.${tenths % 10}`;
};

function ActiveMomentPlayer({ url, inMs, outMs, label }: { url: string; inMs: number; outMs: number; label: string }) {
  const { t } = useTranslation();
  const source = useMemo(() => ownSource(url), [url]);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const autoStarted = useRef(false);
  const player = useVideoPlayer(source, (video) => {
    video.timeUpdateEventInterval = 0;
  });

  useEffect(() => {
    player.timeUpdateEventInterval = playing ? 0.1 : 0;
  }, [player, playing]);

  useEffect(() => {
    autoStarted.current = false;
    const startIfReady = () => {
      if (player.status === "error") {
        setFailed(true);
        return;
      }
      if (autoStarted.current || player.status !== "readyToPlay") return;
      autoStarted.current = true;
      player.currentTime = inMs / 1000;
      player.play();
    };
    const sub = player.addListener("statusChange", startIfReady);
    startIfReady();
    return () => sub.remove();
  }, [player, inMs]);

  useEventListener(player, "timeUpdate", ({ currentTime }) => {
    if (currentTime >= outMs / 1000) player.pause();
  });
  useEventListener(player, "playingChange", ({ isPlaying }) => setPlaying(isPlaying));

  const toggle = () => {
    if (failed) return;
    if (playing) return player.pause();
    if (player.currentTime < inMs / 1000 || player.currentTime >= outMs / 1000 - 0.05) player.currentTime = inMs / 1000;
    player.play();
  };

  return (
    <Pressable
      onPress={toggle}
      accessibilityRole="button"
      accessibilityLabel={`${playing ? t("creativeReview.outtakes.pause") : t("creativeReview.outtakes.play")}: ${label}`}
      style={styles.moment}
    >
      <VideoView
        player={player}
        contentFit="cover"
        surfaceType="textureView"
        nativeControls={false}
        pointerEvents="none"
        style={StyleSheet.absoluteFill}
      />
      {!playing ? (
        <View style={styles.momentPlay}>
          <Icon name={failed ? "info" : "play"} size={22} color="#fff" />
        </View>
      ) : null}
      <View style={styles.momentTime}>
        <Text variant="caption" style={styles.momentTimeText}>
          {failed ? t("creativeReview.outtakes.failed") : `${clockOf(inMs)}–${clockOf(outMs)}`}
        </Text>
      </View>
    </Pressable>
  );
}

const Moment = memo(function Moment({
  id,
  url,
  inMs,
  outMs,
  label,
  active,
  onActivate,
}: {
  id: string;
  url: string;
  inMs: number;
  outMs: number;
  label: string;
  active: boolean;
  onActivate: (id: string) => void;
}) {
  const { t } = useTranslation();
  if (active) return <ActiveMomentPlayer url={url} inMs={inMs} outMs={outMs} label={label} />;
  return (
    <Pressable
      onPress={() => onActivate(id)}
      accessibilityRole="button"
      accessibilityLabel={`${t("creativeReview.outtakes.play")}: ${label}`}
      style={styles.moment}
    >
      <View style={styles.momentPlay}>
        <Icon name="play" size={22} color="#fff" />
      </View>
      <View style={styles.momentTime}>
        <Text variant="caption" style={styles.momentTimeText}>
          {`${clockOf(inMs)}–${clockOf(outMs)}`}
        </Text>
      </View>
    </Pressable>
  );
});

export function OuttakesPart({
  part: p,
  values,
  copy,
}: {
  part: View_<"outtakes">;
  values: MobileValues;
  copy: MobileSayContext;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const api = useApi();
  const orgId = useOrgId();
  const [activeId, setActiveId] = useState<string | null>(null);
  const activate = useCallback((id: string) => setActiveId(id), []);
  const sendKey = `${p.key}.send`;
  const said = copy.said.has(sendKey);
  const approved = p.items.filter((x) => x.decision === "approved");
  const decide = (key: string, v: "approved" | "declined" | null) => {
    haptics.selection();
    values.set({ [key]: v });
  };
  return (
    <Card>
      <Head
        title={p.label || t("creativeReview.outtakes.title")}
        sub={t("creativeReview.outtakes.lead")}
        aside={
          <Pill
            text={
              p.pending
                ? t("creativeReview.outtakes.pending", { count: p.pending })
                : t("creativeReview.outtakes.allReviewed")
            }
            tone={p.pending ? undefined : "ok"}
          />
        }
      />
      {p.items.map((item) => (
        <View
          key={item.id}
          style={[
            styles.item,
            {
              backgroundColor: c.raised,
              borderColor: item.decision === "approved" ? c.greenGlow : c.line2,
              opacity: item.decision === "declined" ? 0.72 : 1,
            },
          ]}
        >
          <Moment
            id={item.id}
            url={api.artifacts.fileUrl(orgId, item.artifactId, { version: item.version })}
            inMs={item.sourceInMs}
            outMs={item.sourceOutMs}
            label={item.label}
            active={activeId === item.id}
            onActivate={activate}
          />
          <View style={styles.rowStart}>
            <Pill text={t(`creativeReview.outtakes.kind.${item.kind}`)} />
            <Text variant="subhead" style={[styles.semi, styles.flex]}>
              {item.label}
            </Text>
          </View>
          <View style={styles.gap4}>
            <Text variant="caption" tone="faint" style={styles.semi}>
              {t("creativeReview.outtakes.heard")}
            </Text>
            <Text variant="subhead">“{item.heard}”</Text>
          </View>
          {item.why ? (
            <Text variant="caption" tone="muted">
              {item.why}
            </Text>
          ) : null}
          {item.decision ? (
            <View style={styles.rowBetween}>
              <Pill
                text={
                  item.decision === "approved"
                    ? t("creativeReview.outtakes.approved")
                    : t("creativeReview.outtakes.declined")
                }
                tone={item.decision === "approved" ? "ok" : undefined}
              />
              <Button
                variant="ghost"
                size="sm"
                label={t("creativeReview.outtakes.undo")}
                onPress={() => decide(item.stateKey, null)}
              />
            </View>
          ) : (
            <View style={styles.rowEven}>
              <View style={styles.flex}>
                <Button
                  variant="primary"
                  size="sm"
                  wide
                  label={t("creativeReview.outtakes.approve")}
                  onPress={() => decide(item.stateKey, "approved")}
                />
              </View>
              <View style={styles.flex}>
                <Button
                  variant="secondary"
                  size="sm"
                  wide
                  label={t("creativeReview.outtakes.decline")}
                  onPress={() => decide(item.stateKey, "declined")}
                />
              </View>
            </View>
          )}
        </View>
      ))}
      <Button
        variant="primary"
        size="sm"
        wide
        label={
          said
            ? t("blocks.said")
            : approved.length
              ? t("creativeReview.outtakes.send")
              : t("creativeReview.outtakes.noneApproved")
        }
        disabled={!approved.length || copy.busy || said}
        onPress={() =>
          copy.say(
            sendKey,
            t("creativeReview.outtakes.say", {
              list: approved
                .map(
                  (x) =>
                    `• ${x.label} (${t(`creativeReview.outtakes.kind.${x.kind}`)}, ${clockOf(x.sourceInMs)}–${clockOf(x.sourceOutMs)}, ${x.artifactId}): "${x.heard}"`,
                )
                .join("\n"),
            }),
          )
        }
      />
    </Card>
  );
}

/** A slide: the photo placed so `frame` fills a box `w` × `h`. */
const Slice = memo(function Slice({
  source,
  frame,
  w,
  h,
  n,
}: {
  source: ImageSource;
  frame: PanoramaRect;
  w: number;
  h: number;
  n: number;
}) {
  const c = useColors();
  return (
    <View style={[styles.slice, { width: w, height: h, borderColor: c.line2 }]}>
      <Image
        source={source}
        contentFit="fill"
        style={{
          position: "absolute",
          width: w / frame.w,
          height: h / frame.h,
          left: -(frame.x * w) / frame.w,
          top: -(frame.y * h) / frame.h,
        }}
      />
      <View style={styles.sliceN}>
        <Text variant="caption" style={styles.momentTimeText}>
          {n}
        </Text>
      </View>
    </View>
  );
});

export function PanoramaPart({
  part: p,
  values,
  blockId,
  version,
}: {
  part: View_<"panorama">;
  values: MobileValues;
  blockId: string;
  version: number;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const api = useApi();
  const orgId = useOrgId();
  const exporting = useExportPanorama(orgId, blockId, version);
  const [width, setWidth] = useState(0);
  const [natural, setNatural] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const aspect = p.aspect ?? natural;
  const geometry = useMemo(
    () => (aspect ? panoramaGeometry(aspect, p.slides, p.slideRatio, p.offset) : null),
    [aspect, p.slides, p.slideRatio, p.offset],
  );
  const uri = api.artifacts.pictureUrl(orgId, p.artifactId, { version: p.version, size: "view" });
  const photoSource = useMemo(() => ownSource(uri), [uri]);
  const stageH = aspect && width ? width / aspect : 0;

  const offsetSV = useSharedValue(p.offset);
  const startSV = useSharedValue(p.offset);
  useEffect(() => {
    if (!dragging) offsetSV.value = p.offset;
  }, [p.offset, dragging, offsetSV]);

  const beginDrag = useCallback(() => {
    haptics.selection();
    setDragging(true);
  }, []);
  const commitDrag = useCallback(
    (next: number) => {
      setDragging(false);
      values.set({ [p.name]: Math.round(next * 1000) / 1000, [p.filesKey]: [] });
    },
    [values, p.name, p.filesKey],
  );
  const cancelDrag = useCallback(() => {
    setDragging(false);
  }, []);

  const axis = geometry?.axis ?? null;
  const winW = geometry?.window.w ?? 1;
  const winH = geometry?.window.h ?? 1;

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(axis !== null)
        .onStart(() => {
          startSV.value = offsetSV.value;
          scheduleOnRN(beginDrag);
        })
        .onUpdate((e) => {
          const isY = axis === "y";
          const size = isY ? stageH : width;
          const room = isY ? 1 - winH : 1 - winW;
          if (size > 0 && room > 0) {
            const delta = isY ? e.translationY : e.translationX;
            const raw = startSV.value + delta / size / room;
            offsetSV.value = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
          }
        })
        .onEnd((_, success) => {
          if (success) {
            scheduleOnRN(commitDrag, offsetSV.value);
          } else {
            offsetSV.value = startSV.value;
            scheduleOnRN(cancelDrag);
          }
        }),
    [axis, winW, winH, width, stageH, offsetSV, startSV, beginDrag, commitDrag, cancelDrag],
  );

  const dragStyle = useAnimatedStyle(() => {
    const off = offsetSV.value;
    const tx = axis === "x" ? (1 - winW) * off * width : 0;
    const ty = axis === "y" ? (1 - winH) * off * stageH : 0;
    return {
      transform: [{ translateX: Number.isFinite(tx) ? tx : 0 }, { translateY: Number.isFinite(ty) ? ty : 0 }],
    };
  });

  const setSlides = (n: number) => {
    haptics.selection();
    values.set({
      [p.slidesKey]: Math.min(CREATIVE_LIMITS.slidesMax, Math.max(CREATIVE_LIMITS.slidesMin, n)),
      [p.filesKey]: [],
    });
  };
  const slideW = width ? Math.min(132, (width - 8) / 2.4) : 0;
  const slideH = slideW / p.slideRatio;

  return (
    <Card>
      <Head title={p.label || t("creativeReview.panorama.title")} sub={p.why || t("creativeReview.panorama.lead")} />
      <View style={styles.rowBetween}>
        <Button
          variant="secondary"
          size="sm"
          label="−"
          hint={t("creativeReview.panorama.slides")}
          disabled={p.slides <= CREATIVE_LIMITS.slidesMin}
          onPress={() => setSlides(p.slides - 1)}
        />
        <Text variant="subhead" style={styles.semi}>
          {t("live.kinds.slideCount", { count: p.slides })}
        </Text>
        <Button
          variant="secondary"
          size="sm"
          label="+"
          hint={t("creativeReview.panorama.slides")}
          disabled={p.slides >= CREATIVE_LIMITS.slidesMax}
          onPress={() => setSlides(p.slides + 1)}
        />
      </View>
      <GestureDetector gesture={panGesture}>
        <View
          onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
          style={[styles.stage, { height: stageH || 120, backgroundColor: c.raised }]}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={t("creativeReview.panorama.drag")}
          accessibilityValue={{ min: 0, max: 100, now: Math.round(p.offset * 100) }}
          onAccessibilityAction={(e) => {
            const by =
              e.nativeEvent.actionName === "increment" ? 0.1 : e.nativeEvent.actionName === "decrement" ? -0.1 : 0;
            if (by) values.set({ [p.name]: Math.min(1, Math.max(0, p.offset + by)), [p.filesKey]: [] });
          }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        >
          <Image
            source={photoSource}
            contentFit="cover"
            style={StyleSheet.absoluteFill}
            onLoad={(e) => {
              const { width: w, height: h } = e.source;
              if (w && h) setNatural(w / h);
            }}
          />
          {geometry && width ? (
            <>
              {/* Dim what stays out along the scrollable axis, driven on the UI thread with GPU transforms. */}
              {axis === "x" ? (
                <>
                  <Animated.View
                    pointerEvents="none"
                    style={[styles.dim, { left: -width, top: 0, bottom: 0, width }, dragStyle]}
                  />
                  <Animated.View
                    pointerEvents="none"
                    style={[styles.dim, { left: winW * width, top: 0, bottom: 0, width }, dragStyle]}
                  />
                </>
              ) : null}
              {axis === "y" ? (
                <>
                  <Animated.View
                    pointerEvents="none"
                    style={[styles.dim, { left: 0, right: 0, top: -stageH, height: stageH }, dragStyle]}
                  />
                  <Animated.View
                    pointerEvents="none"
                    style={[styles.dim, { left: 0, right: 0, top: winH * stageH, height: stageH }, dragStyle]}
                  />
                </>
              ) : null}
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.window,
                  {
                    left: 0,
                    top: 0,
                    width: winW * width,
                    height: winH * stageH,
                  },
                  dragStyle,
                ]}
              >
                {geometry.frames.map((_, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the slides in order
                  <View key={i} style={[styles.cut, i > 0 && styles.cutLine]}>
                    <View style={styles.sliceN}>
                      <Text variant="caption" style={styles.momentTimeText}>
                        {i + 1}
                      </Text>
                    </View>
                  </View>
                ))}
              </Animated.View>
            </>
          ) : null}
        </View>
      </GestureDetector>
      <Text variant="caption" tone="faint">
        {geometry?.axis
          ? t("creativeReview.panorama.drag")
          : geometry
            ? t("creativeReview.panorama.whole")
            : t("creativeReview.panorama.loading")}
      </Text>
      {geometry && slideW ? (
        <View style={styles.strip}>
          {geometry.frames.map((frame, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the slides in order
            <Slice key={i} source={photoSource} frame={frame} w={slideW} h={slideH} n={i + 1} />
          ))}
        </View>
      ) : null}
      {p.files.length ? (
        <View style={styles.rowWrap}>
          {p.files.map((id, i) => (
            <Button
              key={id}
              variant="secondary"
              size="sm"
              label={t("creativeReview.panorama.open", { n: i + 1 })}
              onPress={() => openLink(api.artifacts.fileUrl(orgId, id))}
            />
          ))}
        </View>
      ) : null}
      <Text variant="caption" tone={exporting.isError ? "danger" : "faint"} accessibilityLiveRegion="polite">
        {exporting.isError
          ? t("creativeReview.panorama.failed")
          : exporting.isPending
            ? t("creativeReview.panorama.exporting")
            : p.files.length
              ? t("creativeReview.panorama.exported", { count: p.files.length })
              : t("creativeReview.panorama.ratio", { ratio: p.ratio })}
      </Text>
      <Button
        variant={p.files.length ? "secondary" : "primary"}
        size="sm"
        wide
        loading={exporting.isPending}
        label={
          p.files.length ? t("creativeReview.panorama.again") : t("creativeReview.panorama.export", { count: p.slides })
        }
        disabled={!geometry || exporting.isPending || dragging}
        onPress={() => exporting.mutate(p.name)}
      />
    </Card>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  bold: { fontWeight: "700" },
  semi: { fontWeight: "600" },
  eyebrow: { fontWeight: "600", letterSpacing: 0.6 },
  gap4: { gap: 4 },
  card: { gap: 12, padding: 12, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth },
  head: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  item: { gap: 12, padding: 16, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  itemOn: { borderWidth: 1.5 },
  quoteRow: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  quote: { fontStyle: "italic" },
  rowStart: { flexDirection: "row", alignItems: "center", gap: 8 },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  rowEven: { flexDirection: "row", gap: 8 },
  rowWrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  center: { alignItems: "center" },
  moment: {
    width: "100%",
    aspectRatio: 16 / 9,
    borderRadius: 10,
    overflow: "hidden",
    backgroundColor: "#000",
  },
  momentPlay: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.28)",
  },
  momentTime: {
    position: "absolute",
    left: 4,
    bottom: 4,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: "rgba(0,0,0,0.55)",
  },
  momentTimeText: { color: "#fff", fontWeight: "700", fontVariant: ["tabular-nums"] },
  stage: { width: "100%", borderRadius: 10, overflow: "hidden" },
  dim: { position: "absolute", backgroundColor: "rgba(0,0,0,0.5)" },
  window: { position: "absolute", flexDirection: "row", borderWidth: 2, borderColor: "#fff", borderRadius: 4 },
  cut: { flex: 1 },
  cutLine: { borderLeftWidth: 1, borderLeftColor: "rgba(255,255,255,0.85)", borderStyle: "dashed" },
  strip: { flexDirection: "row", flexWrap: "wrap", gap: 4 },
  slice: { overflow: "hidden", borderRadius: 6, borderWidth: StyleSheet.hairlineWidth },
  sliceN: {
    position: "absolute",
    top: 4,
    left: 4,
    minWidth: 20,
    paddingHorizontal: 4,
    borderRadius: 999,
    alignItems: "center",
    backgroundColor: "rgba(0,0,0,0.55)",
  },
});
