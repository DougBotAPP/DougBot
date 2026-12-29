import { cacheMessageMeta, type Message, useApi, useMe } from "@dougbot/client";
import { type SignatureRequest, type SignDocumentCard, signDocumentState } from "@dougbot/client/lib/action-cards";
import { errorText } from "@dougbot/client/lib/errors";
import {
  addPoint,
  exportScale,
  hasSignature,
  inkBox,
  type PadPoint,
  type PadStroke,
  SIGNATURE_INK,
  SIGNATURE_PEN,
  signatureMethods,
  strokePath,
} from "@dougbot/client/lib/signature-pad";
import { ImageFormat, PaintStyle, Skia, StrokeCap, StrokeJoin } from "@shopify/react-native-skia";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type GestureResponderEvent, Image, StyleSheet, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { useOrg } from "@/providers/org";
import { Button, EventPillAction, EventPillText, Segmented, Sheet, Text } from "@/ui";
import { router } from "@/ui/navigation";
import { AskDone, AskWaiting } from "../chat/asks";
import { useDirectory, useMeId } from "../shared/hooks";
import { pickSignature, suggestedSignature } from "./signature-image";

/**
 * The Sign card (`request_signature`, docs/adr/doug-0171-draw-to-sign.md), as on the web: for the person it was asked
 * of, Assinar opens a sheet with the white box and Não assinar answers no; anyone else reads whose signature it waits
 * on. Signed, it opens the signed PDF; declined or expired, one line.
 */
export function SignDocument({ message, card }: { message: Message; card: SignDocumentCard }) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const meId = useMeId();
  const dir = useDirectory();
  const [drawing, setDrawing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = signDocumentState(card, meId);
  const name = card.request.file.title;
  const title = t("actionCard.sign_document.title", { name });
  const turned = (request: SignatureRequest) =>
    cacheMessageMeta(qc, orgId, message.channelId, message.id, (meta) => {
      const was = (meta.actionCard ?? {}) as { params?: Record<string, unknown> };
      return { actionCard: { ...was, params: { ...(was.params ?? {}), request } } };
    });
  const decline = useMutation({
    meta: { silent: true },
    mutationFn: () => api.signatures.decline(orgId, card.request.id),
    onMutate: () => setError(null),
    onSuccess: turned,
    onError: (err) => setError(errorText(t, err)),
  });

  if (state === "signed") {
    const signed = card.request.signedFile;
    return (
      <View>
        <AskDone
          done
          words={`${t("actionCard.sign_document.signed")}: ${name}`}
          actions={
            signed ? (
              <EventPillAction
                label={t("actionCard.sign_document.open")}
                onPress={() => router.push(`/file/${signed.id}` as never)}
              />
            ) : null
          }
        />
      </View>
    );
  }
  if (state === "declined" || state === "expired") {
    return (
      <View>
        <AskDone
          done={false}
          words={t(state === "declined" ? "actionCard.sign_document.declined" : "actionCard.sign_document.expired", {
            name,
          })}
        />
      </View>
    );
  }
  const mine = state === "open";
  const signer = card.forUserId ? (dir.memberById.get(card.forUserId)?.name ?? null) : null;
  return (
    <>
      <AskWaiting
        forMe={mine}
        mark="pen"
        words={title}
        actions={
          mine ? (
            <>
              <EventPillAction
                key="no"
                label={t("actionCard.sign_document.decline")}
                onPress={() => decline.mutate()}
                loading={decline.isPending}
              />
              <EventPillAction
                key="sign"
                primary
                label={t("actionCard.sign_document.sign")}
                onPress={() => setDrawing(true)}
                disabled={decline.isPending}
              />
            </>
          ) : null
        }
        below={
          card.why || error || (!mine && signer) ? (
            <EventPillText>
              {card.why ? <Text variant="footnote">{card.why}</Text> : null}
              {!mine && signer ? (
                <Text variant="footnote" tone="muted">
                  {t("actionCard.sign_document.waitingFor", { name: signer })}
                </Text>
              ) : null}
              {error ? (
                <Text variant="footnote" tone="danger" accessibilityRole="alert">
                  {error}
                </Text>
              ) : null}
            </EventPillText>
          ) : null
        }
      />
      {mine && drawing ? (
        <SignSheet
          open={drawing}
          title={title}
          requestId={card.request.id}
          onClose={() => setDrawing(false)}
          onSigned={(request) => {
            turned(request);
            setDrawing(false);
          }}
        />
      ) : null}
    </>
  );
}

function SignSheet({
  open,
  title,
  requestId,
  onClose,
  onSigned,
}: {
  open: boolean;
  title: string;
  requestId: string;
  onClose: () => void;
  onSigned: (request: SignatureRequest) => void;
}) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const api = useApi();
  const [strokes, setStrokes] = useState<PadStroke[]>([]);
  const [error, setError] = useState<string | null>(null);
  const sign = useMutation({
    meta: { silent: true },
    mutationFn: (png: string) =>
      api.signatures.sign(orgId, requestId, { png, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    onMutate: () => setError(null),
    onSuccess: (request) => {
      setStrokes([]);
      onSigned(request);
    },
    onError: (err) => setError(errorText(t, err)),
  });
  const name = useMe().data?.user.name ?? "";
  const [method, setMethod] = useState("draw");
  const [upload, setUpload] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const preview = method === "suggest" ? suggestion : upload;
  const choose = async () => {
    setReading(true);
    setError(null);
    try {
      setUpload(await pickSignature());
    } catch {
      setError(t("actionCard.sign_document.invalidImage"));
    } finally {
      setReading(false);
    }
  };
  const send = () => {
    const png = method === "draw" ? signaturePng(strokes) : preview;
    if (png) sign.mutate(png);
  };
  return (
    <Sheet open={open} onClose={() => !sign.isPending && onClose()} solid>
      <View style={styles.sheet}>
        <Text variant="title" tone="ink">
          {title}
        </Text>
        <Text variant="footnote" tone="muted">
          {t("actionCard.sign_document.notice")}
        </Text>
        <Segmented
          wide
          value={method}
          items={signatureMethods.map((key) => ({ key, label: t(`actionCard.sign_document.${key}`) }))}
          onChange={(key) => {
            if (sign.isPending || reading) return;
            setError(null);
            setMethod(key);
            if (key === "suggest") {
              const png = suggestedSignature(name);
              setSuggestion(png);
              if (!png) setError(t("actionCard.sign_document.noSuggestion"));
            }
          }}
        />
        {method === "draw" ? (
          <SignaturePad strokes={strokes} onChange={setStrokes} disabled={sign.isPending} />
        ) : (
          <View style={[styles.pad, styles.preview]}>
            {preview ? (
              <Image
                source={{ uri: `data:image/png;base64,${preview}` }}
                resizeMode="contain"
                accessibilityLabel={t("actionCard.sign_document.pad")}
                style={styles.image}
              />
            ) : method === "upload" ? (
              <Button
                variant="primary"
                label={t("actionCard.sign_document.choose")}
                loading={reading}
                onPress={choose}
              />
            ) : null}
          </View>
        )}
        {error ? (
          <Text variant="footnote" tone="danger" accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
        <View style={styles.actions}>
          {method !== "suggest" && (
            <View style={styles.action}>
              <Button
                variant="secondary"
                label={t("actionCard.sign_document.clear")}
                onPress={() => (method === "draw" ? setStrokes([]) : setUpload(null))}
                disabled={(method === "draw" ? strokes.length === 0 : !upload) || sign.isPending}
              />
            </View>
          )}
          <View style={styles.action}>
            <Button
              variant="primary"
              label={t("actionCard.sign_document.send")}
              onPress={send}
              disabled={method === "draw" ? !hasSignature(strokes) : !preview}
              loading={sign.isPending}
            />
          </View>
        </View>
      </View>
    </Sheet>
  );
}

/**
 * The white box, drawn with a finger: it takes the touch as soon as it starts and keeps it, so the sheet neither
 * scrolls nor slides away under a stroke.
 */
function SignaturePad({
  strokes,
  onChange,
  disabled,
}: {
  strokes: PadStroke[];
  onChange: (strokes: PadStroke[]) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const live = useRef<PadPoint[] | null>(null);
  const [, redraw] = useState(0);
  const at = (e: GestureResponderEvent): PadPoint => ({ x: e.nativeEvent.locationX, y: e.nativeEvent.locationY });
  const shown = live.current ? [...strokes, live.current] : strokes;
  return (
    <View
      style={styles.pad}
      accessible
      accessibilityLabel={t("actionCard.sign_document.pad")}
      onStartShouldSetResponder={() => !disabled}
      onMoveShouldSetResponder={() => !disabled}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(e) => {
        live.current = [at(e)];
        redraw((n) => n + 1);
      }}
      onResponderMove={(e) => {
        if (live.current && addPoint(live.current, at(e))) redraw((n) => n + 1);
      }}
      onResponderRelease={() => {
        const done = live.current;
        live.current = null;
        if (done) onChange([...strokes, done]);
      }}
      onResponderTerminate={() => {
        live.current = null;
        redraw((n) => n + 1);
      }}
    >
      <View style={styles.line} pointerEvents="none" />
      {shown.length === 0 ? (
        <Text variant="footnote" style={styles.hint} pointerEvents="none">
          {t("actionCard.sign_document.placeholder")}
        </Text>
      ) : null}
      <Svg style={StyleSheet.absoluteFill} pointerEvents="none">
        {shown.map((s, i) => (
          <Path
            // biome-ignore lint/suspicious/noArrayIndexKey: strokes only grow at the end and clear all at once.
            key={i}
            d={strokePath(s)}
            stroke={SIGNATURE_INK}
            strokeWidth={SIGNATURE_PEN}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        ))}
      </Svg>
    </View>
  );
}

/** The drawing alone on a clear ground, cut to its ink, as a PNG's base64: the server places it on the paper. */
function signaturePng(strokes: readonly PadStroke[]): string | null {
  const box = inkBox(strokes);
  if (!box) return null;
  const scale = exportScale(box);
  const surface = Skia.Surface.Make(Math.ceil(box.width * scale), Math.ceil(box.height * scale));
  if (!surface) return null;
  const paint = Skia.Paint();
  let snapshot: ReturnType<typeof surface.makeImageSnapshot> | null = null;
  try {
    const canvas = surface.getCanvas();
    canvas.scale(scale, scale);
    canvas.translate(-box.x, -box.y);
    paint.setColor(Skia.Color(SIGNATURE_INK));
    paint.setStyle(PaintStyle.Stroke);
    paint.setStrokeWidth(SIGNATURE_PEN);
    paint.setStrokeCap(StrokeCap.Round);
    paint.setStrokeJoin(StrokeJoin.Round);
    paint.setAntiAlias(true);
    for (const s of strokes) {
      const path = Skia.Path.MakeFromSVGString(strokePath(s));
      if (!path) continue;
      try {
        canvas.drawPath(path, paint);
      } finally {
        path.dispose();
      }
    }
    surface.flush();
    snapshot = surface.makeImageSnapshot();
    return snapshot.encodeToBase64(ImageFormat.PNG, 100) || null;
  } finally {
    snapshot?.dispose();
    paint.dispose();
    surface.dispose();
  }
}

const styles = StyleSheet.create({
  sheet: { gap: 12, paddingHorizontal: 16, paddingBottom: 16 },
  // White paper and dark ink in both themes: it stands for the page the signature goes on.
  pad: {
    width: "100%",
    aspectRatio: 1.6,
    borderRadius: 16,
    backgroundColor: "#fff",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(23, 23, 22, 0.18)",
    overflow: "hidden",
  },
  line: {
    position: "absolute",
    left: 24,
    right: 24,
    bottom: "28%",
    height: 1,
    backgroundColor: "rgba(23, 23, 22, 0.18)",
  },
  hint: { position: "absolute", left: 24, bottom: "31%", color: "#6b6b66" },
  preview: { alignItems: "center", justifyContent: "center" },
  image: { width: "88%", height: "80%" },
  actions: { flexDirection: "row", gap: 8 },
  action: { flex: 1 },
});
