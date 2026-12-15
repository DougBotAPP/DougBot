import { type PrintLine, type PrintMask, pixels, printMasks } from "@dougbot/client/lib/print-privacy";
import { type PrintRequest, type PrintScan, usePrintReview } from "@dougbot/client/lib/use-print-review";
import { BlendMode, ClipOp, ImageFormat, Skia, TileMode } from "@shopify/react-native-skia";
import { requireOptionalNativeModule } from "expo";
import { randomUUID } from "expo-crypto";
import { File, Paths } from "expo-file-system";
import { Image } from "expo-image";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Modal, Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, Text, Toggle } from "@/ui";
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
    const scale = Math.min(1, 4096 / Math.max(image.width(), image.height()));
    const width = Math.max(1, Math.round(image.width() * scale));
    const height = Math.max(1, Math.round(image.height() * scale));
    const surface = Skia.Surface.Make(width, height);
    if (!surface) throw new Error();
    try {
      const canvas = surface.getCanvas();
      const bounds = Skia.XYWHRect(0, 0, width, height);
      const full = Skia.XYWHRect(0, 0, image.width(), image.height());
      const paint = Skia.Paint();
      paint.setBlendMode(BlendMode.Src);
      canvas.drawImageRect(image, full, bounds, paint);
      for (const area of areas) {
        const { left, top, wide, tall, sigma } = pixels(area, width, height);
        canvas.save();
        canvas.clipRect(Skia.XYWHRect(left, top, wide, tall), ClipOp.Intersect, false);
        const filter = Skia.ImageFilter.MakeBlur(sigma, sigma, TileMode.Clamp, null);
        paint.setImageFilter(filter);
        canvas.drawImageRect(image, full, bounds, paint);
        filter.dispose();
        canvas.restore();
      }
      paint.dispose();
      surface.flush();
      const output = surface.makeImageSnapshot();
      try {
        const encoded = output.encodeToBase64(ImageFormat.PNG, 100);
        if (!encoded) throw new Error();
        return encoded;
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

export function PrintReview({ request }: { request: PrintRequest<PendingFile> }) {
  const { t } = useTranslation();
  const colors = useColors();
  const { width, height } = useWindowDimensions();
  const safe = useSafeAreaInsets();
  const { source, finish } = request;
  const review = usePrintReview(source, scanPrint, blurPrint);
  const [failed, setFailed] = useState(false);
  const aspect = review.aspect || 1;
  const wide = Math.min(width - safe.left - safe.right - 32, height * 0.42 * aspect);
  const tall = wide / aspect;
  const uri = review.original || !review.image ? source.uri : `data:image/png;base64,${review.image}`;
  const cancel = () => finish(null);
  function confirm() {
    if (!review.ready) return;
    if (!review.changed) return finish(source);
    if (!review.image) return;
    try {
      const output = new File(Paths.cache, `${randomUUID()}.png`);
      output.write(review.image, { encoding: "base64" });
      finish({ ...source, uri: output.uri, name: "print.png", type: "image/png" });
    } catch {
      setFailed(true);
    }
  }
  return (
    <Modal visible animationType="slide" onRequestClose={cancel}>
      <View
        style={{
          flex: 1,
          paddingTop: safe.top + 16,
          paddingBottom: safe.bottom + 16,
          paddingLeft: safe.left + 16,
          paddingRight: safe.right + 16,
          gap: 12,
          backgroundColor: colors.bg,
        }}
      >
        <Text variant="title">{t("printPrivacy.title")}</Text>
        <ScrollView contentContainerStyle={{ gap: 12 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("printPrivacy.manual")}
            disabled={!review.aspect}
            style={{ alignSelf: "center", width: wide, height: tall }}
            onPress={({ nativeEvent }) => review.mark(nativeEvent.locationX / wide, nativeEvent.locationY / tall)}
          >
            <Image source={{ uri }} contentFit="contain" style={{ width: wide, height: tall }} />
          </Pressable>
          <Text variant="small" tone="ink2">
            {t(
              failed || review.failed
                ? "printPrivacy.failed"
                : review.aspect === undefined
                  ? "printPrivacy.scan"
                  : review.unavailable
                    ? "printPrivacy.unavailable"
                    : "printPrivacy.hint",
            )}
          </Text>
          {review.changed ? (
            <Button
              variant="secondary"
              label={t(review.original ? "printPrivacy.preview" : "printPrivacy.compare")}
              onPress={() => review.setOriginal(!review.original)}
            />
          ) : null}
          {review.masks.map((area, index) => {
            const label = `${t(`printPrivacy.${area.kind}`)} ${index + 1}`;
            return (
              <Toggle
                key={label}
                value={!review.excluded.includes(index)}
                onChange={() => review.toggle(index)}
                label={label}
              />
            );
          })}
        </ScrollView>
        <Button
          variant="primary"
          wide
          disabled={!review.ready}
          onPress={confirm}
          label={t(review.changed ? "printPrivacy.copy" : "printPrivacy.original")}
        />
        <Button variant="ghost" wide onPress={cancel} label={t("common.cancel")} />
      </View>
    </Modal>
  );
}
