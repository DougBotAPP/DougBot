import { cacheMessageMeta, keys, type Message, useApi } from "@dougbot/client";
import {
  type SavedSignature,
  type SignatureRequest,
  type SignDocumentCard,
  signDocumentState,
} from "@dougbot/client/lib/action-cards";
import { errorText } from "@dougbot/client/lib/errors";
import {
  addPoint,
  exportScale,
  hasSignature,
  inkBox,
  type PadPoint,
  type PadStroke,
  SIGNATURE_IMAGE_MAX_BYTES,
  SIGNATURE_INK,
  SIGNATURE_PEN,
  strokePath,
} from "@dougbot/client/lib/signature-pad";
import { ImageFormat, PaintStyle, Skia, StrokeCap, StrokeJoin } from "@shopify/react-native-skia";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as ImagePicker from "expo-image-picker";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type GestureResponderEvent, Image, StyleSheet, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { useOrg } from "@/providers/org";
import { Button, EventPillAction, EventPillText, Segmented, Sheet, Text, Toggle } from "@/ui";
import { router } from "@/ui/navigation";
import { AskDone, AskWaiting } from "../chat/asks";
import { useDirectory, useMeId } from "../shared/hooks";

/**
 * The Sign card (`request_signature`, docs/adr/doug-0171-draw-to-sign.md), as on the web: for the person it was asked
 * of, Assinar opens a sheet where they draw, upload a picture turned into clean ink or use their saved signature, and
 * Não assinar answers no; anyone else reads whose signature it waits on. Signed, it opens the signed PDF; declined or
 * expired, one line.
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
  const saved = useQuery({
    queryKey: keys.savedSignature(orgId),
    queryFn: () => api.signatures.saved(orgId),
    enabled: state === "open",
  });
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
      {mine ? (
        <SignSheet
          open={drawing}
          title={title}
          requestId={card.request.id}
          saved={saved.data ?? null}
          savedLoading={saved.isPending}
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

type SignMode = "saved" | "draw" | "image";

function SignSheet({
  open,
  title,
  requestId,
  saved,
  savedLoading,
  onClose,
  onSigned,
}: {
  open: boolean;
  title: string;
  requestId: string;
  saved: SavedSignature | null;
  savedLoading: boolean;
  onClose: () => void;
  onSigned: (request: SignatureRequest) => void;
}) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const [chosen, setChosen] = useState<SignMode | null>(null);
  const [strokes, setStrokes] = useState<PadStroke[]>([]);
  const [prepared, setPrepared] = useState<string | null>(null);
  const [saveChecked, setSaveChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mode: SignMode = chosen === "saved" && !saved ? "draw" : (chosen ?? (saved ? "saved" : "draw"));
  const loading = savedLoading && chosen === null;
  const sign = useMutation({
    meta: { silent: true },
    mutationFn: (input: { png: string; save?: boolean }) =>
      api.signatures.sign(orgId, requestId, {
        ...input,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    onMutate: () => setError(null),
    onSuccess: (request, sent) => {
      if (sent.save) void qc.invalidateQueries({ queryKey: keys.savedSignature(orgId) });
      setStrokes([]);
      setPrepared(null);
      onSigned(request);
    },
    onError: (err) => setError(errorText(t, err)),
  });
  const prepare = useMutation({
    meta: { silent: true },
    mutationFn: (imageBase64: string) => api.signatures.prepareImage(orgId, { imageBase64 }),
    onMutate: () => setError(null),
    onSuccess: (out) => setPrepared(out.png),
    onError: (err) => setError(errorText(t, err)),
  });
  const removeSaved = useMutation({
    meta: { silent: true },
    mutationFn: () => api.signatures.removeSaved(orgId),
    onMutate: () => setError(null),
    onSuccess: () => {
      setChosen("draw");
      void qc.invalidateQueries({ queryKey: keys.savedSignature(orgId) });
    },
    onError: (err) => setError(errorText(t, err)),
  });
  const busy = sign.isPending || prepare.isPending || removeSaved.isPending;
  const ready =
    !loading &&
    ((mode === "saved" && Boolean(saved?.png)) ||
      (mode === "draw" && hasSignature(strokes)) ||
      (mode === "image" && Boolean(prepared)));
  const description = loading
    ? t("actionCard.sign_document.hint")
    : mode === "saved"
      ? t("actionCard.sign_document.savedHint")
      : mode === "image"
        ? t("actionCard.sign_document.imageHint")
        : t("actionCard.sign_document.hint");
  const pickImage = async () => {
    try {
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        quality: 0.7,
        base64: true,
        preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
      });
      if (res.canceled) return;
      const base64 = res.assets[0]?.base64;
      if (!base64) return;
      if (Math.floor((base64.length * 3) / 4) > SIGNATURE_IMAGE_MAX_BYTES) {
        setError(t("errors.signature.imageTooBig"));
        return;
      }
      prepare.mutate(base64);
    } catch (err) {
      setError(errorText(t, err));
    }
  };
  const clear = () => {
    setError(null);
    if (mode === "draw") setStrokes([]);
    else if (mode === "image") setPrepared(null);
  };
  const send = () => {
    if (!ready || busy) return;
    if (mode === "saved") {
      if (saved) sign.mutate({ png: saved.png });
    } else if (mode === "image") {
      if (prepared) sign.mutate({ png: prepared, save: saveChecked });
    } else {
      const png = signaturePng(strokes);
      if (png) sign.mutate({ png, save: saveChecked });
    }
  };
  const modes = [
    ...(saved ? [{ key: "saved", label: t("actionCard.sign_document.savedMode") }] : []),
    { key: "draw", label: t("actionCard.sign_document.drawMode") },
    { key: "image", label: t("actionCard.sign_document.imageMode") },
  ];
  return (
    <Sheet open={open} onClose={() => !busy && onClose()} solid>
      <View style={styles.sheet}>
        <Text variant="title" tone="ink">
          {title}
        </Text>
        <Text variant="footnote" tone="muted">
          {description}
        </Text>
        {loading ? (
          <View style={styles.paper}>
            <Text variant="footnote" tone="muted">
              {t("actionCard.sign_document.loading")}
            </Text>
          </View>
        ) : (
          <>
            <Segmented items={modes} value={mode} onChange={(key) => setChosen(key as SignMode)} wide />
            {mode === "saved" && saved ? (
              <>
                <View style={styles.paper}>
                  <Image
                    source={{ uri: `data:image/png;base64,${saved.png}` }}
                    style={styles.paperImage}
                    resizeMode="contain"
                    accessible
                    accessibilityLabel={t("actionCard.sign_document.imagePreview")}
                  />
                </View>
                <View style={styles.savedActions}>
                  <Button
                    variant="ghost"
                    size="sm"
                    label={t("actionCard.sign_document.removeSaved")}
                    onPress={() => removeSaved.mutate()}
                    loading={removeSaved.isPending}
                    disabled={busy}
                  />
                </View>
              </>
            ) : mode === "image" ? (
              prepared ? (
                <>
                  <View style={styles.paper}>
                    <Image
                      source={{ uri: `data:image/png;base64,${prepared}` }}
                      style={styles.paperImage}
                      resizeMode="contain"
                      accessible
                      accessibilityLabel={t("actionCard.sign_document.imagePreview")}
                    />
                  </View>
                  <View style={styles.savedActions}>
                    <Button
                      variant="secondary"
                      size="sm"
                      label={t("actionCard.sign_document.changeImage")}
                      onPress={() => void pickImage()}
                      loading={prepare.isPending}
                      disabled={sign.isPending}
                    />
                  </View>
                </>
              ) : (
                <View style={styles.paper}>
                  <Button
                    variant="secondary"
                    label={t("actionCard.sign_document.chooseImage")}
                    onPress={() => void pickImage()}
                    loading={prepare.isPending}
                    disabled={sign.isPending}
                  />
                </View>
              )
            ) : (
              <SignaturePad strokes={strokes} onChange={setStrokes} disabled={busy} />
            )}
            {mode !== "saved" ? (
              <View style={styles.toggleWrap}>
                <Toggle value={saveChecked} onChange={setSaveChecked} label={t("actionCard.sign_document.save")} />
              </View>
            ) : null}
          </>
        )}
        {error ? (
          <Text variant="footnote" tone="danger" accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
        <View style={styles.actions}>
          {!loading && mode !== "saved" ? (
            <View style={styles.action}>
              <Button
                variant="secondary"
                label={t("actionCard.sign_document.clear")}
                onPress={clear}
                disabled={(mode === "draw" ? strokes.length === 0 : !prepared) || busy}
              />
            </View>
          ) : null}
          <View style={styles.action}>
            <Button
              variant="primary"
              label={t("actionCard.sign_document.send")}
              onPress={send}
              disabled={!ready || busy}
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
      style={styles.paper}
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
  const canvas = surface.getCanvas();
  canvas.scale(scale, scale);
  canvas.translate(-box.x, -box.y);
  const paint = Skia.Paint();
  paint.setColor(Skia.Color(SIGNATURE_INK));
  paint.setStyle(PaintStyle.Stroke);
  paint.setStrokeWidth(SIGNATURE_PEN);
  paint.setStrokeCap(StrokeCap.Round);
  paint.setStrokeJoin(StrokeJoin.Round);
  paint.setAntiAlias(true);
  for (const s of strokes) {
    const path = Skia.Path.MakeFromSVGString(strokePath(s));
    if (path) canvas.drawPath(path, paint);
  }
  surface.flush();
  return surface.makeImageSnapshot().encodeToBase64(ImageFormat.PNG, 100) || null;
}

const styles = StyleSheet.create({
  sheet: { gap: 12, paddingHorizontal: 16, paddingBottom: 16 },
  // White paper and dark ink in both themes: it stands for the page the signature goes on.
  paper: {
    width: "100%",
    aspectRatio: 1.6,
    borderRadius: 16,
    backgroundColor: "#fff",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(23, 23, 22, 0.18)",
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  paperImage: { width: "82%", height: "72%" },
  line: {
    position: "absolute",
    left: 24,
    right: 24,
    bottom: "28%",
    height: 1,
    backgroundColor: "rgba(23, 23, 22, 0.18)",
  },
  hint: { position: "absolute", left: 24, bottom: "31%", color: "#6b6b66" },
  savedActions: { flexDirection: "row" },
  toggleWrap: { marginHorizontal: -14 },
  actions: { flexDirection: "row", gap: 8 },
  action: { flex: 1 },
});
