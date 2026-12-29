import { Image } from "expo-image";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import Animated, { Easing, FadeOut, LinearTransition } from "react-native-reanimated";
import { type FloatingMenuGroup, Icon, IconButton, PressScale, Text, useTheme } from "@/ui";
import { SystemMenu } from "@/ui/SystemMenu";

/** A photo or a file picked for the next message, waiting above the field until it is sent with the words. */
export interface PendingFile {
  id: string;
  uri: string;
  name: string;
  type: string;
  /** `sending` while its upload runs (the thumbnail dims), `failed` when it didn't go (it stays, to try again). */
  state: "waiting" | "sending" | "failed";
  /** Already on the server (a file of this conversation brought back, `lib/attach-recall.ts`): nothing uploads. */
  ref?: { id: string; version: number; title: string };
}

/** How many go in one message. */
export const MAX_PENDING = 10;

const TILE_W = 84;
const TILE_H = 100;
const GAP = 8;
const RADIUS = 12;
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const TILE_OUT = FadeOut.duration(120).easing(EASE_OUT);
const TILE_MOVE = LinearTransition.duration(200).easing(EASE_OUT);

const isImage = (f: PendingFile) => f.type.startsWith("image/");
const isVideo = (f: PendingFile) => f.type.startsWith("video/");

const AttachmentTile = memo(function AttachmentTile({
  file: f,
  position,
  total,
  selected,
  sortable,
  reducedMotion,
  onSelect,
  onRemove,
}: {
  file: PendingFile;
  position: number;
  total: number;
  selected: boolean;
  sortable: boolean;
  reducedMotion: boolean;
  onSelect: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const source = useMemo(() => ({ uri: f.uri }), [f.uri]);
  const motion = reducedMotion ? {} : { exiting: TILE_OUT, layout: TILE_MOVE };
  const handleSelect = useCallback(() => onSelect(f.id), [onSelect, f.id]);
  const handleRemove = useCallback(() => onRemove(f.id), [onRemove, f.id]);
  return (
    <Animated.View {...motion} style={[styles.tile, f.state === "sending" && styles.sending]}>
      <Pressable
        style={[styles.thumb, { backgroundColor: c.sunken, borderColor: c.line2 }]}
        onPress={sortable ? handleSelect : undefined}
        accessibilityRole={sortable ? "button" : "text"}
        accessibilityState={sortable ? { selected } : undefined}
        accessibilityLabel={
          sortable
            ? t("channel.fileOrder.select", { name: f.name, position, total })
            : t(f.state === "sending" ? "mobile.chat.attach.sending" : "mobile.chat.attach.waiting", {
                name: f.name,
              })
        }
      >
        {isImage(f) || isVideo(f) ? (
          <Image
            source={source}
            recyclingKey={f.id}
            contentFit="cover"
            transition={0}
            style={StyleSheet.absoluteFill}
          />
        ) : (
          <View style={styles.fileIn}>
            <Icon name="file" size={22} color={c.muted} />
            <Text variant="caption" tone="muted" numberOfLines={2} style={styles.fileName}>
              {f.name}
            </Text>
          </View>
        )}
        {isVideo(f) ? (
          <View style={styles.play}>
            <Icon name="play" size={14} color="#fff" />
          </View>
        ) : null}
        {f.state === "failed" ? (
          <View style={[styles.failed, { backgroundColor: c.danger }]}>
            <Icon name="x" size={10} color="#fff" />
          </View>
        ) : null}
        {sortable && (
          <>
            {selected && <View style={[styles.selection, { borderColor: c.ink }]} />}
            <View style={[styles.number, { backgroundColor: selected ? c.ink : c.glassSolid }]}>
              <Text variant="caption" style={{ color: selected ? c.bg : c.ink }}>
                {position}
              </Text>
            </View>
          </>
        )}
      </Pressable>
      {/* 24 drawn, 44 to the finger; outside the thumbnail's corner so it never hides the picture. */}
      <Pressable
        onPress={handleRemove}
        disabled={f.state === "sending"}
        accessibilityRole="button"
        accessibilityLabel={t("mobile.chat.attach.remove", { name: f.name })}
        hitSlop={10}
        style={({ pressed }) => [styles.x, { backgroundColor: c.ink }, pressed && styles.pressed]}
      >
        <Icon name="x" size={11} color={c.bg} />
      </Pressable>
    </Animated.View>
  );
});

/**
 * The pictures and files waiting to go with the next message, above the field in the field's column: each a
 * thumbnail (a file, its icon and name) with an × to take it out, then a dashed tile to add another. The words
 * typed are their caption; send sends everything in one message, and a thumbnail dims while its upload runs.
 * A tile that leaves fades and the others close the gap.
 */
export const AttachmentStrip = memo(function AttachmentStrip({
  files,
  onRemove,
  onMove,
  onAdd,
  addMenu,
}: {
  files: PendingFile[];
  onRemove: (id: string) => void;
  onMove: (id: string, by: -1 | 1) => void;
  /** The "+" tile: opens the same picker as the composer's "+" (absent once the message is full). */
  onAdd?: (() => void) | undefined;
  /** What the composer's "+" offers: the tile opens it in the system's menu where there is one (`SystemMenu`). */
  addMenu?: readonly FloatingMenuGroup[];
}) {
  const { t } = useTranslation();
  const { colors: c, reducedMotion } = useTheme();
  const [picked, setPicked] = useState<string | null>(null);
  const scroll = useRef<Animated.ScrollView>(null);
  const index = Math.max(
    0,
    files.findIndex((f) => f.id === picked),
  );
  const active = files[index];
  if (!active) return null;
  const total = files.length;
  const sortable = total > 1 && !files.some((f) => f.state === "sending");
  const move = (by: -1 | 1) => {
    if (!sortable || !files[index + by]) return;
    setPicked(active.id);
    onMove(active.id, by);
    scroll.current?.scrollTo({ x: Math.max(0, index + by - 1) * (TILE_W + GAP), animated: !reducedMotion });
  };
  const motion = reducedMotion ? {} : { exiting: TILE_OUT, layout: TILE_MOVE };
  return (
    <>
      <Animated.ScrollView
        ref={scroll}
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={styles.bleed}
        contentContainerStyle={styles.row}
      >
        {files.map((f, i) => (
          <AttachmentTile
            key={f.id}
            file={f}
            position={i + 1}
            total={total}
            selected={i === index}
            sortable={sortable}
            reducedMotion={reducedMotion}
            onSelect={setPicked}
            onRemove={onRemove}
          />
        ))}
        {onAdd ? (
          <Animated.View {...motion} style={styles.tile}>
            {addMenu ? (
              <SystemMenu groups={addMenu} label={t("mobile.chat.attach.more")} fallback={onAdd}>
                <View style={[styles.thumb, styles.add, styles.centered, { borderColor: c.line2 }]}>
                  <Icon name="plus" size={20} color={c.faint} />
                </View>
              </SystemMenu>
            ) : (
              <PressScale
                onPress={onAdd}
                accessibilityRole="button"
                accessibilityLabel={t("mobile.chat.attach.more")}
                style={[styles.thumb, styles.add, { borderColor: c.line2 }]}
                contentStyle={styles.centered}
              >
                <Icon name="plus" size={20} color={c.faint} />
              </PressScale>
            )}
          </Animated.View>
        ) : null}
      </Animated.ScrollView>
      {sortable && (
        <View style={styles.order}>
          <View accessible accessibilityLiveRegion="polite" style={styles.current}>
            <Text variant="label" tone="ink" style={styles.name} numberOfLines={2}>
              {active.name}
            </Text>
            <Text variant="footnote">{t("channel.fileOrder.position", { position: index + 1, total })}</Text>
          </View>
          {([-1, 1] as const).map((by) => (
            <View key={by} style={[styles.arrow, !files[index + by] && styles.off]}>
              <IconButton
                small
                plate
                icon={by === -1 ? "left" : "right"}
                label={by === -1 ? t("channel.fileOrder.left") : t("channel.fileOrder.right")}
                onPress={() => move(by)}
                disabled={!files[index + by]}
              />
            </View>
          ))}
        </View>
      )}
    </>
  );
});

const styles = StyleSheet.create({
  // Out to the box's edges (the field's column starts after the "+"): the strip scrolls under them.
  bleed: { marginHorizontal: -10 },
  row: { flexDirection: "row", gap: GAP, paddingLeft: 66, paddingRight: 10, paddingVertical: 8 },
  selection: { ...StyleSheet.absoluteFill, borderWidth: 2, borderRadius: RADIUS },
  number: { position: "absolute", top: 4, left: 4, minWidth: 20, alignItems: "center", borderRadius: 6, padding: 2 },
  order: { flexDirection: "row", alignItems: "center", paddingLeft: 56, paddingRight: 2, paddingBottom: 2 },
  current: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8, marginRight: 6 },
  arrow: { padding: 6 },
  off: { opacity: 0.4 },
  name: { flexShrink: 1 },
  tile: { width: TILE_W, height: TILE_H },
  thumb: {
    width: TILE_W,
    height: TILE_H,
    borderRadius: RADIUS,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  sending: { opacity: 0.5 },
  fileIn: { flex: 1, alignItems: "center", justifyContent: "center", gap: 6, padding: 8 },
  fileName: { textAlign: "center" },
  play: {
    position: "absolute",
    left: 6,
    bottom: 6,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: "rgba(0,0,0,.45)",
    alignItems: "center",
    justifyContent: "center",
  },
  failed: {
    position: "absolute",
    left: 6,
    bottom: 6,
    width: 18,
    height: 18,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  x: {
    position: "absolute",
    top: -6,
    right: -6,
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  add: { borderWidth: 1, borderStyle: "dashed" },
  centered: { alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.7 },
});
