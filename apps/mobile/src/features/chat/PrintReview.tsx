import { type PrintLine, type PrintMask, pixels, printMasks } from "@dougbot/client/lib/print-privacy";
import { type PrintRequest, type PrintScan, usePrintReview } from "@dougbot/client/lib/use-print-review";
import { BlendMode, ClipOp, ImageFormat, Skia, TileMode } from "@shopify/react-native-skia";
import { requireOptionalNativeModule } from "expo";
import { randomUUID } from "expo-crypto";
import { File, Paths } from "expo-file-system";
import { Image } from "expo-image";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, Icon, Text, ToggleSwitch } from "@/ui";
import { useColors } from "../shared/hooks";
import type { PendingFile } from "./AttachmentStrip";

const native = requireOptionalNativeModule<{ printLines?(uri: string): Promise<PrintLine[]> }>("DeviceFiles");

async function decode(file: PendingFile) {
  if (!/^(file|content):/.test(file.uri)) throw new Error();
  const data = await Skia.Data.fromURI(file.uri);
  try {
    const image = Skia.Image.MakeImageFromEncoded(data);
    if (!image) throw new Error();
    return image;
  } finally {
    data.dispose();
  }
}

async function scanPrint(file: PendingFile, signal: AbortSignal): Promise<PrintScan> {
  const image = await decode(file);
  const aspect = image.width() / image.height();
  image.dispose();
  if (signal.aborted) throw new Error();
  const lines = await native?.printLines?.(file.uri).catch(() => null);
  return { aspect, masks: printMasks(lines ?? [], aspect), unavailable: !lines };
}

async function blurPrint(file: PendingFile, areas: PrintMask[]) {
  const image = await decode(file);
  try {
    const srcWidth = image.width();
    const srcHeight = image.height();
    const scale = Math.min(1, 4096 / Math.max(srcWidth, srcHeight));
    const width = Math.max(1, Math.round(srcWidth * scale));
    const height = Math.max(1, Math.round(srcHeight * scale));
    const invScaleX = srcWidth / width;
    const invScaleY = srcHeight / height;
    const surface = Skia.Surface.Make(width, height);
    if (!surface) throw new Error();
    try {
      const canvas = surface.getCanvas();
      const bounds = Skia.XYWHRect(0, 0, width, height);
      const full = Skia.XYWHRect(0, 0, srcWidth, srcHeight);
      const paint = Skia.Paint();
      paint.setBlendMode(BlendMode.Src);
      canvas.drawImageRect(image, full, bounds, paint);
      for (const area of areas) {
        const { left, top, wide, tall, sigma } = pixels(area, width, height);
        const pad = Math.ceil(sigma * 3);
        const roiLeft = Math.max(0, left - pad);
        const roiTop = Math.max(0, top - pad);
        const roiRight = Math.min(width, left + wide + pad);
        const roiBottom = Math.min(height, top + tall + pad);
        const roiWide = roiRight - roiLeft;
        const roiTall = roiBottom - roiTop;
        if (roiWide <= 0 || roiTall <= 0) continue;
        canvas.save();
        canvas.clipRect(Skia.XYWHRect(left, top, wide, tall), ClipOp.Intersect, false);
        const filter = Skia.ImageFilter.MakeBlur(sigma, sigma, TileMode.Clamp, null);
        paint.setImageFilter(filter);
        const srcRoi = Skia.XYWHRect(roiLeft * invScaleX, roiTop * invScaleY, roiWide * invScaleX, roiTall * invScaleY);
        const dstRoi = Skia.XYWHRect(roiLeft, roiTop, roiWide, roiTall);
        canvas.drawImageRect(image, srcRoi, dstRoi, paint);
        paint.setImageFilter(null);
        filter.dispose();
        canvas.restore();
      }
      paint.dispose();
      surface.flush();
      const output = surface.makeImageSnapshot();
      try {
        const bytes = output.encodeToBytes(ImageFormat.PNG, 100);
        if (!bytes || bytes.length === 0) throw new Error();
        const fileOut = new File(Paths.cache, `print-${randomUUID()}.png`);
        await fileOut.write(bytes);
        return fileOut.uri;
      } finally {
        output.dispose();
      }
    } finally {
      surface.dispose();
    }
  } finally {
    image.dispose();
  }
}

function removeTempFile(uri: string) {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    // Best-effort cache cleanup.
  }
}

export function PrintReview({ request }: { request: PrintRequest<PendingFile> }) {
  const { t } = useTranslation();
  const colors = useColors();
  const { width, height } = useWindowDimensions();
  const safe = useSafeAreaInsets();
  const { source, finish } = request;
  const review = usePrintReview(source, scanPrint, blurPrint);
  const [failed, setFailed] = useState(false);
  const generatedUrisRef = useRef<Set<string>>(new Set());
  const confirmedUriRef = useRef<string | null>(null);
  useEffect(() => {
    const next = review.image;
    if (!next) return;
    generatedUrisRef.current.add(next);
    for (const prev of generatedUrisRef.current) {
      if (prev !== next && prev !== confirmedUriRef.current) {
        removeTempFile(prev);
        generatedUrisRef.current.delete(prev);
      }
    }
  }, [review.image]);
  useEffect(() => {
    const tracked = generatedUrisRef.current;
    return () => {
      for (const stale of tracked) {
        if (stale !== confirmedUriRef.current) removeTempFile(stale);
      }
      tracked.clear();
    };
  }, []);
  const aspect = review.aspect || 1;
  const wide = Math.min(width - safe.left - safe.right - 32, height * 0.42 * aspect);
  const tall = wide / aspect;
  const uri = review.original || !review.image ? source.uri : review.image;
  const cancel = () => finish(null);
  function confirm() {
    if (!review.ready) return;
    if (!review.changed) return finish(source);
    if (!review.image) return;
    try {
      confirmedUriRef.current = review.image;
      finish({ ...source, uri: review.image, name: "print.png", type: "image/png" });
    } catch {
      setFailed(true);
    }
  }
  const scanning = review.aspect === undefined && !(failed || review.failed);
  const state = failed || review.failed ? "failed" : scanning ? "scan" : review.unavailable ? "unavailable" : "hint";
  return (
    <Modal visible animationType="slide" supportedOrientations={["portrait", "landscape"]} onRequestClose={cancel}>
      <View
        style={[
          styles.page,
          {
            paddingTop: safe.top + 16,
            paddingBottom: safe.bottom + 16,
            paddingLeft: safe.left + 16,
            paddingRight: safe.right + 16,
            backgroundColor: colors.bg,
          },
        ]}
      >
        <Text variant="title2" accessibilityRole="header">
          {t("printPrivacy.title")}
        </Text>
        <ScrollView contentContainerStyle={styles.scroll}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("printPrivacy.manual")}
            disabled={!review.aspect}
            style={[
              styles.stage,
              { width: wide, height: tall, backgroundColor: colors.sunken, borderColor: colors.line2 },
            ]}
            onPress={({ nativeEvent }) => review.mark(nativeEvent.locationX / wide, nativeEvent.locationY / tall)}
          >
            <Image source={{ uri }} contentFit="contain" style={{ width: wide, height: tall }} />
            {review.original
              ? null
              : review.masks.map((area, index) => {
                  const off = review.excluded.includes(index);
                  return (
                    <View
                      // biome-ignore lint/suspicious/noArrayIndexKey: areas only grow at the end, their number is their place
                      key={index}
                      pointerEvents="none"
                      style={[
                        styles.area,
                        {
                          left: area.left * wide,
                          top: area.top * tall,
                          width: (area.right - area.left) * wide,
                          height: (area.bottom - area.top) * tall,
                          borderColor: off ? colors.lineStrong : colors.greenText,
                          borderStyle: off ? "dashed" : "solid",
                        },
                      ]}
                    >
                      <View style={[styles.areaNum, { backgroundColor: off ? colors.muted : colors.greenText }]}>
                        <Text variant="caption" style={[styles.areaNumText, { color: colors.bg }]}>
                          {index + 1}
                        </Text>
                      </View>
                    </View>
                  );
                })}
            {scanning ? (
              <View style={styles.scanning} pointerEvents="none">
                <ActivityIndicator />
              </View>
            ) : null}
          </Pressable>
          <View style={styles.status}>
            <View style={styles.statusWords}>
              {scanning ? (
                <ActivityIndicator size="small" />
              ) : (
                <Icon
                  name={state === "failed" ? "flag" : state === "unavailable" ? "info" : "pointer"}
                  size={16}
                  color={state === "failed" ? colors.danger : colors.muted}
                />
              )}
              <Text
                variant="footnote"
                tone={state === "failed" ? "danger" : "ink2"}
                style={styles.grow}
                accessibilityRole={state === "failed" ? "alert" : undefined}
                accessibilityLiveRegion="polite"
              >
                {t(`printPrivacy.${state}`)}
              </Text>
            </View>
            {review.masks.length > 0 ? (
              <View style={styles.statusActs}>
                {review.changed ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={review.original ? "eyeoff" : "eye"}
                    label={t(review.original ? "printPrivacy.preview" : "printPrivacy.compare")}
                    onPress={() => review.setOriginal(!review.original)}
                  />
                ) : null}
                {/* One area alone has its own switch, which already is all of them. */}
                {review.masks.length > 1 ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    label={t(review.allOn ? "printPrivacy.none" : "printPrivacy.all")}
                    onPress={review.toggleAll}
                  />
                ) : null}
              </View>
            ) : null}
          </View>
          {review.masks.length > 0 ? (
            <View style={[styles.areas, { backgroundColor: colors.raised, borderColor: colors.line }]}>
              {review.masks.map((area, index) => {
                const kind = t(`printPrivacy.${area.kind}`);
                const label = `${kind} ${index + 1}`;
                const on = !review.excluded.includes(index);
                return (
                  <Pressable
                    key={label}
                    accessibilityRole="switch"
                    accessibilityLabel={label}
                    accessibilityState={{ checked: on }}
                    onPress={() => review.toggle(index)}
                    style={({ pressed }) => [
                      styles.row,
                      index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line },
                      pressed && { backgroundColor: colors.plate },
                    ]}
                  >
                    <View style={[styles.num, { backgroundColor: on ? colors.attentionSoft : colors.plate }]}>
                      <Text variant="caption" style={[styles.numText, { color: on ? colors.greenText : colors.muted }]}>
                        {index + 1}
                      </Text>
                    </View>
                    <Text tone={on ? "ink" : "muted"} style={styles.grow}>
                      {kind}
                    </Text>
                    <ToggleSwitch value={on} />
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </ScrollView>
        <View style={styles.actions}>
          <Button
            variant="primary"
            wide
            disabled={!review.ready}
            onPress={confirm}
            label={t(review.changed ? "printPrivacy.copy" : "printPrivacy.original")}
          />
          <Button variant="ghost" wide onPress={cancel} label={t("common.cancel")} />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, gap: 16 },
  scroll: { gap: 16 },
  grow: { flex: 1, minWidth: 0 },
  // The picture on its own plate; each area found is drawn over it with its number, dashed once let through.
  stage: { alignSelf: "center", overflow: "hidden", borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  area: { position: "absolute", borderWidth: 1.5, borderRadius: 4 },
  areaNum: {
    position: "absolute",
    top: -9,
    left: -9,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  areaNumText: { fontSize: 11, lineHeight: 14, fontWeight: "700", fontVariant: ["tabular-nums"] },
  scanning: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  // What the screen knows now, then what acts on every area at once: compare, blur all or none.
  status: { gap: 8 },
  statusActs: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  statusWords: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  // Each area as a row: its number as on the picture, its kind, the switch that blurs it.
  areas: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  num: { width: 24, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  numText: { fontWeight: "700", fontVariant: ["tabular-nums"] },
  actions: { gap: 8 },
});
