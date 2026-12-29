import type { VideoReviewStatus } from "@dougbot/client";
import { Image } from "expo-image";
import type { VideoThumbnail } from "expo-video";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, type FlatListInstance, type LayoutChangeEvent, StyleSheet, View } from "react-native";
import { Icon, IconButton, PressScale, Text, useTheme } from "@/ui";
import { SCREEN_X, TOUCH } from "@/ui/rhythm";
import { pickOne } from "../shared/PickerSheet";
import { statusIcon } from "./logic";
import { ownSource, useReviewWords } from "./media";
import { useStudioThumbnails } from "./StudioThumbnails";

type Stop = {
  label: string;
  title?: string;
  time?: string;
  seconds?: number;
  image?: string;
  status?: VideoReviewStatus;
  count: number;
};

/** Equal widths let a seek jump straight to any of the 200 scenes without mounting every button. */
const WIDTH = 116;
const GAP = 8;

const keyExtractor = (item: Stop) => item.label;
const getItemLayout = (_: ArrayLike<Stop> | null | undefined, index: number) => ({
  length: WIDTH,
  offset: SCREEN_X + (WIDTH + GAP) * index,
  index,
});

const StopTile = memo(function StopTile({
  item,
  index,
  selected,
  disabled,
  film,
  planning,
  frame,
  status,
  countLabel,
  onPick,
}: {
  item: Stop;
  index: number;
  selected: boolean;
  disabled: boolean;
  film: boolean;
  planning: boolean;
  frame: VideoThumbnail | undefined;
  status: string;
  countLabel: string;
  onPick: (index: number) => void;
}) {
  const { colors: c, radius } = useTheme();
  const picture = useMemo(() => (item.image ? ownSource(item.image, item.image) : frame), [item.image, frame]);
  const handlePress = useCallback(() => onPick(index), [onPick, index]);
  return (
    <PressScale
      accessibilityRole="button"
      accessibilityLabel={[item.label, item.title, item.time, planning ? "" : status, countLabel]
        .filter(Boolean)
        .join(", ")}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={handlePress}
      style={[
        styles.stop,
        {
          backgroundColor: selected ? c.chosen : c.plate,
          borderColor: selected ? c.greenText : "transparent",
          borderRadius: radius.btn,
        },
      ]}
      contentStyle={styles.content}
    >
      {film ? null : (
        <View style={[styles.thumb, { backgroundColor: c.sunken }]}>
          {picture ? (
            <Image
              source={picture}
              contentFit="cover"
              style={StyleSheet.absoluteFill}
              recyclingKey={item.image ?? String(item.seconds)}
            />
          ) : (
            <Icon name={planning ? "layers" : "play"} size={20} color={c.muted} />
          )}
          {item.time ? (
            <View style={styles.timestamp}>
              <Text variant="caption" style={[styles.time, { color: "#fff" }]}>
                {item.time}
              </Text>
            </View>
          ) : null}
          {item.status === "approved" ? (
            <View style={[styles.approved, { backgroundColor: c.green }]}>
              <Icon name="check" size={14} color={c.greenInk} />
            </View>
          ) : null}
        </View>
      )}
      <View style={styles.line}>
        {film ? <Icon name={item.status ? statusIcon(item.status) : "clock"} size={14} color={c.muted} /> : null}
        <Text variant="caption" tone={disabled ? "muted" : "ink"} style={styles.bold}>
          {item.label}
        </Text>
        {film ? (
          <Text variant="caption" tone="muted">
            {status}
          </Text>
        ) : null}
        {item.count > 0 ? (
          <>
            <Icon name="comment" size={12} color={c.muted} />
            <Text variant="caption" tone="muted">
              {item.count}
            </Text>
          </>
        ) : null}
      </View>
    </PressScale>
  );
});

export const ReviewStrip = memo(function ReviewStrip({
  film = false,
  planning = false,
  onEdit,
  beforeBrowse,
  title,
  items,
  active,
  onPick,
}: {
  film?: boolean;
  planning?: boolean;
  onEdit?: () => void;
  beforeBrowse?: () => void;
  title: string;
  items: Stop[];
  active: number;
  onPick: (index: number) => void;
}) {
  const w = useReviewWords();
  const s = w.studio;
  const { reducedMotion } = useTheme();
  const row = useRef<FlatListInstance>(null);
  const [width, setWidth] = useState(0);
  const [visible, setVisible] = useState<number[]>([]);
  const observe = useCallback(({ viewableItems }: { viewableItems: ReadonlyArray<{ index?: number | null }> }) => {
    setVisible(viewableItems.flatMap((item) => (item.index == null ? [] : [item.index])));
  }, []);
  const onLayout = useCallback((e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width), []);
  const timeKey = visible.flatMap((i) => (items[i]?.seconds === undefined ? [] : [items[i].seconds])).join(",");
  const times = useMemo(() => (timeKey ? timeKey.split(",").map(Number) : []), [timeKey]);
  const frames = useStudioThumbnails(times);
  const done = useMemo(() => items.filter((item) => item.status === "approved").length, [items]);
  const progress = film ? s.partsProgress : s.progress;
  const state = useMemo(
    () => ({
      approved: film ? s.donePart : s.done,
      changes: s.adjust,
      in_review: s.review,
      archived: s.unavailable,
    }),
    [film, s.adjust, s.done, s.donePart, s.review, s.unavailable],
  );
  const available = (i: number) => !!items[i]?.status && items[i]?.status !== "archived";
  useEffect(() => {
    if (width > 0 && active >= 0 && active < items.length) {
      row.current?.scrollToIndex({ index: active, viewPosition: 0.5, animated: !reducedMotion });
    }
  }, [active, items.length, reducedMotion, width]);
  const renderItem = useCallback(
    ({ item, index }: { item: Stop; index: number }) => {
      const disabled = !item.status || item.status === "archived";
      const status =
        item.status === "in_review" && item.count ? s.noted : item.status ? state[item.status] : s.unavailable;
      const countLabel = item.count > 0 ? w.notesOpen(item.count) : "";
      return (
        <StopTile
          item={item}
          index={index}
          selected={index === active}
          disabled={disabled}
          film={film}
          planning={planning}
          frame={item.seconds === undefined ? undefined : frames.get(item.seconds)}
          status={status}
          countLabel={countLabel}
          onPick={onPick}
        />
      );
    },
    [active, film, frames, onPick, planning, s.noted, s.unavailable, state, w],
  );
  async function browse() {
    beforeBrowse?.();
    const key = await pickOne({
      title: film ? title : s.scenes,
      search: items.length > 8,
      value: String(active),
      options: items.flatMap((item, i) =>
        available(i)
          ? [
              {
                key: String(i),
                label: [item.label, item.title].filter(Boolean).join(" · "),
                sub: [
                  item.time,
                  !planning && item.status && state[item.status],
                  item.count ? w.notesOpen(item.count) : "",
                ]
                  .filter(Boolean)
                  .join(" · "),
              },
            ]
          : [],
      ),
    });
    if (key !== null) onPick(Number(key));
  }
  return (
    <View style={styles.strip}>
      <View style={styles.header}>
        <View style={styles.grow}>
          <Text variant="subhead" style={styles.bold} accessibilityRole="header">
            {title}
          </Text>
          {planning ? null : <Text variant="footnote">{progress(done, items.length)}</Text>}
        </View>
        {onEdit ? <IconButton small icon="pen" label={s.edit} onPress={onEdit} /> : null}
        {items.length > 1 ? (
          <IconButton small icon="list" label={film ? s.film : s.scenes} onPress={() => void browse()} />
        ) : null}
        <IconButton
          small
          icon="left"
          label={film ? s.prevPart : s.prevScene}
          disabled={!available(active - 1)}
          onPress={() => onPick(active - 1)}
        />
        <IconButton
          small
          icon="right"
          label={film ? s.nextPart : s.nextScene}
          disabled={!available(active + 1)}
          onPress={() => onPick(active + 1)}
        />
      </View>
      <FlatList<Stop>
        ref={row}
        horizontal
        onViewableItemsChanged={observe}
        initialNumToRender={5}
        initialScrollIndex={Math.max(0, active)}
        snapToInterval={WIDTH + GAP}
        decelerationRate="fast"
        directionalLockEnabled
        onLayout={onLayout}
        windowSize={5}
        showsHorizontalScrollIndicator={false}
        style={styles.row}
        contentContainerStyle={styles.items}
        data={items}
        keyExtractor={keyExtractor}
        getItemLayout={getItemLayout}
        renderItem={renderItem}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  strip: { alignSelf: "stretch", gap: 8 },
  header: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: TOUCH },
  grow: { flex: 1, minWidth: 0 },
  bold: { fontWeight: "600" },
  row: { marginHorizontal: -SCREEN_X, flexGrow: 0, flexShrink: 0 },
  items: { paddingHorizontal: SCREEN_X, gap: GAP },
  stop: { width: WIDTH, borderWidth: 1 },
  content: { padding: 4, paddingBottom: 8, justifyContent: "center", gap: 4 },
  thumb: {
    width: "100%",
    aspectRatio: 16 / 9,
    overflow: "hidden",
    borderRadius: 8,
    justifyContent: "center",
    alignItems: "center",
  },
  timestamp: {
    position: "absolute",
    right: 4,
    bottom: 4,
    paddingHorizontal: 4,
    backgroundColor: "rgba(0,0,0,0.72)",
    borderRadius: 4,
  },
  approved: {
    position: "absolute",
    left: 4,
    top: 4,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  line: { paddingHorizontal: 4, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 },
  time: { fontVariant: ["tabular-nums"] },
});
