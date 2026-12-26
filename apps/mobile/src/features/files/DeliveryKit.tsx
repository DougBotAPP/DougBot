import {
  type ArtifactDetail,
  useApi,
  useApproveDelivery,
  useApprovedDeliveries,
  useDeliveryApprovals,
} from "@dougbot/client";
import { approvedKit, type KitFile } from "@dougbot/client/lib/delivery-kit";
import { hostParts, type QrPayload, qrCopyText, qrOpenUrl, readQr } from "@dougbot/client/lib/qr-safety";
import { scanFromURLAsync } from "expo-camera";
import { File, Paths } from "expo-file-system";
import { Image } from "expo-image";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { openLinkAsync } from "@/lib/open-link";
import { Button, Icon, Text, useToast } from "@/ui";
import { useColors, useOrgId } from "../shared/hooks";
import { copyText } from "../shared/parts";
import { pictureCopy, saveKitToPhone, shareKitFile } from "./source";

/*
 * The delivery kit and a picture's QR code on the phone (docs/adr/doug-0195-delivery-kit.md): approve the version
 * shown, take every approved version of a conversation home in order (pictures and clips into Fotos one after another,
 * the rest through the share sheet), and read a QR code on the phone itself, shown before anything opens.
 */

/** "Aprovar" for the picture or file shown: its state, its words and the press. Null where it doesn't apply. */
export function useApproveAct(detail: ArtifactDetail | undefined) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const api = useApi();
  const toast = useToast();
  const on = Boolean(detail && detail.kind === "file" && api.artifacts.approve);
  const approvals = useDeliveryApprovals(orgId, on && detail ? detail.id : null);
  const approve = useApproveDelivery(orgId, detail?.id ?? "");
  if (!on || !detail) return null;
  const version = detail.shownVersion;
  const approved = Boolean(approvals.data?.some((a) => a.version === version));
  return {
    approved,
    busy: approve.isPending,
    label: approved
      ? t("deliveryKit.unapproveVersion", { version })
      : detail.version > 1
        ? t("deliveryKit.approveVersion", { version })
        : t("deliveryKit.approve"),
    press: () =>
      approve.mutate(
        { version, approved: !approved },
        {
          onSuccess: () =>
            toast({ title: approved ? t("deliveryKit.approve") : t("deliveryKit.approved"), icon: "checkc" }),
          onError: () => toast({ title: t("deliveryKit.approveFailed"), icon: "x" }),
        },
      ),
  };
}

/**
 * "Baixar aprovados" for a conversation's ⋯: count 0 while nothing is approved. Pictures and clips go to Fotos in
 * delivery order; what Fotos doesn't take is offered through the share sheet, one after another, on a tap.
 */
export function usePhoneDeliveryKit(channelId: string) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const api = useApi();
  const toast = useToast();
  const kit = useApprovedDeliveries(orgId, channelId);
  const items = kit.data?.items ?? [];
  const shareAll = async (rest: KitFile[]) => {
    for (const f of rest) {
      try {
        await shareKitFile(api, orgId, f);
      } catch {
        toast({ title: t("deliveryKit.failed"), icon: "x" });
        return;
      }
    }
  };
  const run = async () => {
    if (items.length === 0) return;
    const { files } = approvedKit(items, {
      folder: kit.data?.conversation ?? t("deliveryKit.folder"),
      fallback: t("deliveryKit.fallbackName"),
    });
    toast({ title: t("deliveryKit.preparing", { done: 0, total: files.length }), icon: "download" });
    try {
      const out = await saveKitToPhone(api, orgId, files, () => {});
      const others = out.rest.length;
      if (out.denied) {
        toast({
          title: t("deliveryKit.galleryDenied"),
          icon: "photos",
          lines: 2,
          action: { label: t("deliveryKit.shareNext"), onPress: () => void shareAll(out.rest) },
        });
        return;
      }
      if (out.failed > 0)
        toast({ title: t("deliveryKit.partial", { failed: out.failed, total: files.length }), icon: "x" });
      if (others > 0) {
        toast({
          title: out.gallery > 0 ? t("deliveryKit.savedGallery", { count: out.gallery }) : t("deliveryKit.order"),
          subtitle: t("deliveryKit.shareRest", { count: others }),
          icon: "photos",
          action: { label: t("deliveryKit.shareNext"), onPress: () => void shareAll(out.rest) },
        });
      } else if (out.gallery > 0) {
        toast({ title: t("deliveryKit.savedGallery", { count: out.gallery }), icon: "photos" });
      }
    } catch {
      toast({ title: t("deliveryKit.failed"), icon: "x" });
    }
  };
  return { count: items.length, run };
}

/** Wait for swipe momentum to settle before checking/downloading/scanning a picture for QR codes. */
const QR_SETTLE_MS = 350;

/**
 * The QR code in the picture shown, read on the phone from its light copy (never sent anywhere): its text, or null.
 * Waits briefly for pager swiping to settle and reuses expo-image's cached file when already on disk.
 */
export function usePictureQr(detail: ArtifactDetail | undefined): string | null {
  const orgId = useOrgId();
  const [found, setFound] = useState<{ key: string; text: string | null } | null>(null);
  const picture = detail?.content.kind === "file" && /^image\//.test(detail.content.contentType) ? detail : undefined;
  const key = picture ? `${picture.id}@${picture.shownVersion}` : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again only for another picture (its key: id and version)
  useEffect(() => {
    if (!picture) return;
    let live = true;
    const timer = setTimeout(() => {
      if (!live) return;
      const copy = pictureCopy(orgId, picture.id, "view", picture.shownVersion);
      void (async () => {
        try {
          let uri: string | null = null;
          try {
            const cached = await Image.getCachePathAsync(copy.cacheKey);
            if (cached) uri = cached.startsWith("file://") ? cached : `file://${cached}`;
          } catch {
            // Cache path unavailable: fall back to the local cache copy.
          }
          if (!live) return;
          if (!uri) {
            const file = new File(Paths.cache, `qr-${picture.id}-${picture.shownVersion}.webp`);
            const local = file.exists
              ? file
              : await File.downloadFileAsync(copy.uri, file, { headers: copy.headers, idempotent: true });
            uri = local.uri;
          }
          if (!live) return;
          const codes = await scanFromURLAsync(uri, ["qr"]);
          if (live) setFound({ key, text: codes.find((c) => c.data)?.data ?? null });
        } catch {
          if (live) setFound({ key, text: null });
        }
      })();
    }, QR_SETTLE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key, orgId]);
  return found?.key === key ? found.text : null;
}

/** A QR code's preview sheet: what it holds, its warnings, then copy, and open only after a second press. */
export function QrPreview({ text, onDone }: { text: string; onDone: () => void }) {
  const { t } = useTranslation();
  const colors = useColors();
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const payload = readQr(text);
  const url = qrOpenUrl(payload);
  const risky = payload.warnings.length > 0;
  const openLabel =
    payload.kind === "phone"
      ? t("deliveryKit.qr.call")
      : payload.kind === "email"
        ? t("deliveryKit.qr.write")
        : payload.kind === "sms"
          ? t("deliveryKit.qr.sendSms")
          : t("deliveryKit.qr.open");
  const copyLabel =
    payload.kind === "wifi" && payload.password
      ? t("deliveryKit.qr.copyPassword")
      : payload.kind === "pix"
        ? t("deliveryKit.qr.copyCode")
        : t("deliveryKit.qr.copy");
  return (
    <View style={styles.sheet}>
      <View style={styles.head}>
        <Text variant="title2">{confirming ? t("deliveryKit.qr.confirmTitle") : t("deliveryKit.qr.title")}</Text>
        <Text variant="footnote" tone="muted">
          {confirming ? t("deliveryKit.qr.confirmBody") : t("deliveryKit.qr.local")}
        </Text>
      </View>
      <View style={[styles.card, { backgroundColor: colors.plate }]}>
        <Text variant="eyebrow" tone="muted">
          {String(t(`deliveryKit.qr.kind.${payload.kind}`))}
        </Text>
        <What payload={payload} />
      </View>
      {payload.warnings.map((w) => (
        <View key={w} style={styles.warning}>
          <Icon name="shield" size={18} color={colors.danger} />
          <Text variant="callout" style={styles.flex}>
            {String(t(`deliveryKit.qr.warning.${w}`))}
          </Text>
        </View>
      ))}
      {payload.kind === "pix" ? (
        <Text variant="footnote" tone="muted">
          {t("deliveryKit.qr.pixNote")}
        </Text>
      ) : null}
      {payload.kind === "blocked" ? (
        <Text variant="footnote" tone="muted">
          {t("deliveryKit.qr.blockedNote")}
        </Text>
      ) : null}
      <View style={styles.actions}>
        {confirming && url ? (
          <>
            <Button
              variant="primary"
              wide
              label={risky ? t("deliveryKit.qr.openAnyway") : openLabel}
              onPress={() => {
                onDone();
                void openLinkAsync(url).catch(() => toast({ title: t("mobile.app.failed"), icon: "x" }));
              }}
            />
            <Button variant="secondary" wide label={t("common.cancel")} onPress={() => setConfirming(false)} />
          </>
        ) : (
          <>
            {url ? <Button variant="primary" wide label={openLabel} onPress={() => setConfirming(true)} /> : null}
            <Button
              variant={url ? "secondary" : "primary"}
              wide
              label={copyLabel}
              onPress={() =>
                void copyText(qrCopyText(payload)).then((ok) =>
                  toast(
                    ok
                      ? { title: t("deliveryKit.qr.copied"), icon: "copy" }
                      : { title: t("mobile.app.failed"), icon: "x" },
                  ),
                )
              }
            />
          </>
        )}
      </View>
    </View>
  );
}

function What({ payload }: { payload: QrPayload }) {
  const { t } = useTranslation();
  switch (payload.kind) {
    case "link": {
      const { lead, site } = hostParts(payload.host);
      return (
        <>
          <Text variant="footnote" tone="muted">
            {t("deliveryKit.qr.opensSite")}
          </Text>
          <Text variant="title">
            <Text variant="title" tone="muted">
              {lead}
            </Text>
            {site}
          </Text>
          <Text variant="footnote" tone="muted" selectable numberOfLines={4}>
            {payload.url}
          </Text>
        </>
      );
    }
    case "email":
      return (
        <>
          <Text variant="title">{payload.address}</Text>
          {payload.subject ? (
            <Text variant="footnote" tone="muted">
              {payload.subject}
            </Text>
          ) : null}
        </>
      );
    case "phone":
    case "sms":
      return (
        <>
          <Text variant="title">{payload.number}</Text>
          {payload.kind === "sms" && payload.body ? (
            <Text variant="footnote" tone="muted" numberOfLines={4}>
              {payload.body}
            </Text>
          ) : null}
        </>
      );
    case "wifi":
      return (
        <>
          {payload.ssid ? <Fact label={t("deliveryKit.qr.network")} value={payload.ssid} /> : null}
          {payload.security ? <Fact label={t("deliveryKit.qr.security")} value={payload.security} /> : null}
          {payload.password ? <Fact label={t("deliveryKit.qr.password")} value={payload.password} /> : null}
          {payload.hidden ? (
            <Text variant="footnote" tone="muted">
              {t("deliveryKit.qr.hiddenNetwork")}
            </Text>
          ) : null}
        </>
      );
    case "pix":
      return (
        <>
          {payload.receiver ? <Fact label={t("deliveryKit.qr.receiver")} value={payload.receiver} /> : null}
          {payload.amount ? <Fact label={t("deliveryKit.qr.amount")} value={payload.amount} /> : null}
          <Text variant="footnote" tone="muted" selectable numberOfLines={3}>
            {payload.code}
          </Text>
        </>
      );
    case "blocked":
    case "text":
      return (
        <Text variant="body" selectable numberOfLines={8}>
          {payload.text}
        </Text>
      );
  }
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.fact}>
      <Text variant="body" tone="muted">
        {label}
      </Text>
      <Text variant="body" selectable style={styles.flex}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: { gap: 16, paddingBottom: 8 },
  head: { gap: 4 },
  card: { gap: 4, padding: 16, borderRadius: 16 },
  warning: { flexDirection: "row", gap: 8, alignItems: "flex-start" },
  actions: { gap: 8 },
  fact: { flexDirection: "row", gap: 12 },
  flex: { flex: 1 },
});
