import type { Message } from "@dougbot/client";
import { cacheMessageMeta, keys } from "@dougbot/client";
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
  pngBase64,
  SIGNATURE_IMAGE_MAX_BYTES,
  SIGNATURE_INK,
  SIGNATURE_PEN,
  strokePath,
} from "@dougbot/client/lib/signature-pad";
import { Button, Checkbox, Dialog, DialogBody, DialogFooter, EventPillAction, Segmented } from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { RequestDone, RequestOpen, useExpired } from "@/components/RequestCard";
import { useDirectory } from "@/hooks/useDirectory";
import { inlineWords } from "@/lib/markdown";
import "./sign-document.css";

/**
 * "Assinar" (`request_signature`, docs/adr/doug-0171-draw-to-sign.md) as a waiting pill: for the person it was asked
 * of, Assinar opens the white box, where they draw, upload a picture turned into clean ink or use their saved
 * signature, and Não assinar answers no; anyone else reads whose signature it waits on. Once signed it opens the
 * signed PDF the server saved in the conversation's files; declined and expired say so.
 */
export function SignDocumentCardView({ message, card }: { message: Message; card: SignDocumentCard }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const api = useApi();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [drawing, setDrawing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const passed = useExpired(card.request.until);
  const state = passed && card.request.state === "waiting" ? "expired" : signDocumentState(card, me.user.id);
  const name = card.request.file.title;
  const title = t("actionCard.sign_document.title", { name });
  const saved = useQuery({
    queryKey: keys.savedSignature(org.id),
    queryFn: () => api.signatures.saved(org.id),
    enabled: state === "open",
  });
  // The card turns as soon as the server answers: the event that says the same may come a moment later.
  const turned = (request: SignatureRequest) =>
    cacheMessageMeta(qc, org.id, message.channelId, message.id, (meta) => {
      const was = (meta.actionCard ?? {}) as { params?: Record<string, unknown> };
      return { actionCard: { ...was, params: { ...(was.params ?? {}), request } } };
    });
  const decline = useMutation({
    meta: { silent: true },
    mutationFn: () => api.signatures.decline(org.id, card.request.id),
    onMutate: () => setError(null),
    onSuccess: turned,
    onError: (err) => setError(errorText(t, err)),
  });

  if (state === "signed") {
    const signed = card.request.signedFile;
    return (
      <RequestDone
        done
        label={title}
        action={
          signed ? (
            <EventPillAction
              onClick={() =>
                void navigate({ to: "/org/$orgId/drive", params: { orgId: org.id }, search: { artifact: signed.id } })
              }
            >
              {t("actionCard.sign_document.open")}
            </EventPillAction>
          ) : undefined
        }
      >
        {t("actionCard.sign_document.signed")}: <b>{name}</b>
      </RequestDone>
    );
  }
  if (state === "declined" || state === "expired") {
    return (
      <RequestDone done={false} label={title}>
        {t(state === "declined" ? "actionCard.sign_document.declined" : "actionCard.sign_document.expired", { name })}
      </RequestDone>
    );
  }
  const mine = state === "open";
  const signer = card.forUserId ? dir.memberById.get(card.forUserId)?.name : undefined;
  return (
    <>
      <RequestOpen
        mine={mine}
        icon="edit"
        label={title}
        action={
          mine ? (
            <>
              <EventPillAction onClick={() => decline.mutate()} disabled={decline.isPending}>
                {t("actionCard.sign_document.decline")}
              </EventPillAction>
              <EventPillAction primary onClick={() => setDrawing(true)} disabled={decline.isPending}>
                {t("actionCard.sign_document.sign")}
              </EventPillAction>
            </>
          ) : undefined
        }
        below={
          card.why || error || (!mine && signer) ? (
            <>
              {card.why && <p>{inlineWords(card.why)}</p>}
              {!mine && signer && <p>{t("actionCard.sign_document.waitingFor", { name: signer })}</p>}
              {error && (
                <p className="sign-card__error" role="alert">
                  {error}
                </p>
              )}
            </>
          ) : undefined
        }
      >
        {title}
      </RequestOpen>
      {mine && (
        <SignatureDialog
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
      )}
    </>
  );
}

type SignMode = "saved" | "draw" | "image";

/** The white box, a picture turned into ink, or the signature saved for next time; one send places it on the file. */
function SignatureDialog({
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
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<SignMode | null>(null);
  const [strokes, setStrokes] = useState<PadStroke[]>([]);
  const [prepared, setPrepared] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [saveChecked, setSaveChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mode: SignMode = chosen === "saved" && !saved ? "draw" : (chosen ?? (saved ? "saved" : "draw"));
  const loading = savedLoading && chosen === null;
  const sign = useMutation({
    meta: { silent: true },
    mutationFn: (input: { png: string; save?: boolean }) =>
      api.signatures.sign(org.id, requestId, {
        ...input,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    onMutate: () => setError(null),
    onSuccess: (request, sent) => {
      if (sent.save) void qc.invalidateQueries({ queryKey: keys.savedSignature(org.id) });
      setStrokes([]);
      setPrepared(null);
      onSigned(request);
    },
    onError: (err) => setError(errorText(t, err)),
  });
  const removeSaved = useMutation({
    meta: { silent: true },
    mutationFn: () => api.signatures.removeSaved(org.id),
    onMutate: () => setError(null),
    onSuccess: () => {
      setChosen("draw");
      void qc.invalidateQueries({ queryKey: keys.savedSignature(org.id) });
    },
    onError: (err) => setError(errorText(t, err)),
  });
  const busy = sign.isPending || preparing || removeSaved.isPending;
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

  const chooseImage = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    if (file.type && !["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      setError(t("errors.signature.badImage"));
      return;
    }
    if (file.size > SIGNATURE_IMAGE_MAX_BYTES) {
      setError(t("errors.signature.imageTooBig"));
      return;
    }
    setPreparing(true);
    try {
      const imageBase64 = await fileBase64(file);
      const out = await api.signatures.prepareImage(org.id, { imageBase64 });
      setPrepared(out.png);
    } catch (err) {
      setError(errorText(t, err));
    } finally {
      setPreparing(false);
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
  const modes: { value: SignMode; label: string }[] = [
    ...(saved ? [{ value: "saved" as const, label: t("actionCard.sign_document.savedMode") }] : []),
    { value: "draw", label: t("actionCard.sign_document.drawMode") },
    { value: "image", label: t("actionCard.sign_document.imageMode") },
  ];

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && !busy && onClose()}
      title={title}
      description={description}
      closeLabel={t("common.close")}
      width={560}
      unsaved={mode !== "saved" && (mode === "draw" ? strokes.length > 0 : prepared !== null)}
    >
      <DialogBody>
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="ac-visually-hidden"
          tabIndex={-1}
          aria-label={t("actionCard.sign_document.chooseImage")}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            void chooseImage(file);
          }}
        />
        {loading ? (
          <div className="sign-paper">
            <span className="sign-paper__empty">{t("actionCard.sign_document.loading")}</span>
          </div>
        ) : (
          <>
            <Segmented
              value={mode}
              onValueChange={(value) => setChosen(value as SignMode)}
              options={modes}
              label={t("actionCard.sign_document.modeLabel")}
              disabled={busy}
            />
            {mode === "saved" && saved ? (
              <>
                <div className="sign-paper">
                  <img
                    className="sign-paper__image"
                    src={`data:image/png;base64,${saved.png}`}
                    alt={t("actionCard.sign_document.imagePreview")}
                  />
                </div>
                <div className="sign-card__saved-actions">
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => removeSaved.mutate()}
                    disabled={busy}
                    loading={removeSaved.isPending}
                  >
                    {t("actionCard.sign_document.removeSaved")}
                  </Button>
                </div>
              </>
            ) : mode === "image" ? (
              prepared ? (
                <>
                  <div className="sign-paper">
                    <img
                      className="sign-paper__image"
                      src={`data:image/png;base64,${prepared}`}
                      alt={t("actionCard.sign_document.imagePreview")}
                    />
                  </div>
                  <div className="sign-card__saved-actions">
                    <Button
                      type="button"
                      variant="default"
                      onClick={() => input.current?.click()}
                      disabled={sign.isPending}
                      loading={preparing}
                    >
                      {t("actionCard.sign_document.changeImage")}
                    </Button>
                  </div>
                </>
              ) : (
                <div className="sign-paper sign-paper--pick">
                  <Button
                    type="button"
                    variant="default"
                    onClick={() => input.current?.click()}
                    disabled={sign.isPending}
                    loading={preparing}
                  >
                    {t("actionCard.sign_document.chooseImage")}
                  </Button>
                </div>
              )
            ) : (
              <SignaturePad strokes={strokes} onChange={setStrokes} disabled={busy} />
            )}
            {mode !== "saved" && (
              <label className="sign-card__save" htmlFor="signature-save">
                <Checkbox id="signature-save" checked={saveChecked} onCheckedChange={setSaveChecked} disabled={busy} />
                <span>{t("actionCard.sign_document.save")}</span>
              </label>
            )}
          </>
        )}
        {error && (
          <p className="sign-card__error" role="alert">
            {error}
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        {!loading && mode !== "saved" && (
          <Button type="button" onClick={clear} disabled={(mode === "draw" ? strokes.length === 0 : !prepared) || busy}>
            {t("actionCard.sign_document.clear")}
          </Button>
        )}
        <Button type="button" variant="primary" onClick={send} disabled={!ready || busy} loading={sign.isPending}>
          {t("actionCard.sign_document.send")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** A file as base64 (its bytes, no data URL prefix): what `signatures.prepareImage` takes. */
async function fileBase64(file: Blob): Promise<string> {
  if (typeof file.arrayBuffer === "function") {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  return url.slice(url.indexOf(",") + 1);
}

/** Pointer drawing on a canvas the size of its box, sharp on any screen. Mouse, pen and finger alike. */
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
  const canvas = useRef<HTMLCanvasElement>(null);
  const live = useRef<PadPoint[] | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  const draw = useCallback(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const ratio = window.devicePixelRatio || 1;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, el.width, el.height);
    paintStrokes(ctx, live.current ? [...strokes, live.current] : strokes);
  }, [strokes]);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const measure = () => {
      const box = el.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      el.width = Math.round(box.width * ratio);
      el.height = Math.round(box.height * ratio);
      setSize({ width: box.width, height: box.height });
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  useEffect(() => {
    if (size.width > 0) draw();
  }, [draw, size]);

  const pointAt = (e: React.PointerEvent<HTMLCanvasElement>): PadPoint => {
    const box = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };

  return (
    <div className="sign-pad" data-empty={strokes.length === 0 || undefined}>
      <canvas
        ref={canvas}
        className="sign-pad__canvas"
        role="img"
        aria-label={t("actionCard.sign_document.pad")}
        onPointerDown={(e) => {
          if (disabled || (e.pointerType === "mouse" && e.button !== 0)) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          live.current = [pointAt(e)];
          draw();
        }}
        onPointerMove={(e) => {
          if (!live.current) return;
          // Coalesced events keep a quick stroke's curve: one move event can carry several points.
          const coalesced = e.nativeEvent.getCoalescedEvents?.() ?? [];
          const events = coalesced.length > 0 ? coalesced : [e.nativeEvent];
          const box = e.currentTarget.getBoundingClientRect();
          let moved = false;
          for (const ev of events)
            moved = addPoint(live.current, { x: ev.clientX - box.left, y: ev.clientY - box.top }) || moved;
          if (moved) draw();
        }}
        onPointerUp={() => {
          if (!live.current) return;
          const done = live.current;
          live.current = null;
          onChange([...strokes, done]);
        }}
        onPointerCancel={() => {
          live.current = null;
          draw();
        }}
      />
      <span className="sign-pad__line" aria-hidden="true" />
      <span className="sign-pad__hint" aria-hidden="true">
        {t("actionCard.sign_document.placeholder")}
      </span>
    </div>
  );
}

function paintStrokes(ctx: CanvasRenderingContext2D, strokes: readonly PadStroke[]) {
  ctx.strokeStyle = SIGNATURE_INK;
  ctx.lineWidth = SIGNATURE_PEN;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const s of strokes) {
    const d = strokePath(s);
    if (d) ctx.stroke(new Path2D(d));
  }
}

/** The drawing alone, on a clear ground, cut to its ink: the server places it on the paper. */
function signaturePng(strokes: readonly PadStroke[]): string | null {
  const box = inkBox(strokes);
  if (!box) return null;
  const scale = exportScale(box);
  const out = document.createElement("canvas");
  out.width = Math.ceil(box.width * scale);
  out.height = Math.ceil(box.height * scale);
  const ctx = out.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(scale, 0, 0, scale, -box.x * scale, -box.y * scale);
  paintStrokes(ctx, strokes);
  return pngBase64(out.toDataURL("image/png"));
}
