import { useArtifacts } from "@dougbot/client";
import {
  type RecallItem,
  type RecallKind,
  type RecallMessageSource,
  recallItems,
} from "@dougbot/client/lib/attach-recall";
import type { ForgottenKind } from "@dougbot/client/lib/forgotten-attachment";
import { File } from "expo-file-system";
import { AssetField, getPermissionsAsync, MediaType, Query } from "expo-media-library";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, Icon, type IconName, Text } from "@/ui";
import { useColors } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { ActionList } from "../shared/parts";

/** Each kind's mark in the list. */
const KIND_ICON: Record<RecallKind, IconName> = {
  photo: "image",
  video: "play",
  text: "doc",
  document: "file",
  message: "message",
};

/** Native streaming digest keeps large videos out of the JS heap. */
export function phoneFileHash(uri: string) {
  return new File(uri).digest("SHA-256");
}

/** The size of a file on the phone, 0 when unknown. */
export function phoneFileSize(uri: string): number {
  try {
    const file = new File(uri);
    return file.exists ? file.size : 0;
  } catch {
    return 0;
  }
}

/**
 * The gallery's latest photo, only where the person already let the app see the gallery: this never asks for the
 * permission (the question about a forgotten photo is no reason to). Null otherwise.
 */
export async function latestAllowedPhoto(): Promise<{ uri: string; name: string; type: string } | null> {
  try {
    const perm = await getPermissionsAsync(false, ["photo"]);
    if (!perm.granted) return null;
    const [asset] = await new Query()
      .eq(AssetField.MEDIA_TYPE, MediaType.IMAGE)
      .orderBy({ key: AssetField.CREATION_TIME, ascending: false })
      .limit(1)
      .exe();
    if (!asset) return null;
    const [uri, filename] = await Promise.all([asset.getUri(), asset.getFilename()]);
    if (!uri) return null;
    const name = filename || "photo.jpg";
    const type = /\.png$/i.test(name) ? "image/png" : /\.hei[cf]$/i.test(name) ? "image/heic" : "image/jpeg";
    return { uri, name, type };
  } catch {
    return null;
  }
}

/** This conversation's past, newest first (`recallItems`): its files from the server, its messages from the page. */
export function useRecallItems(orgId: string, channelId: string, messages: readonly RecallMessageSource[]) {
  const files = useArtifacts(orgId, { channelId, kind: "file" });
  const items = useMemo(
    () =>
      recallItems({
        files: (files.artifacts ?? []).map((a) => ({
          id: a.id,
          version: a.version,
          title: a.title,
          kind: a.kind,
          createdAt: a.createdAt,
        })),
        messages,
      }),
    [files.artifacts, messages],
  );
  return { items, loading: files.isLoading };
}

const recallDateFormats = new Map<string, Intl.DateTimeFormat>();
function recallDateFormat(locale: string) {
  const key = locale || "default";
  let fmt = recallDateFormats.get(key);
  if (!fmt) {
    if (recallDateFormats.size >= 16) recallDateFormats.clear();
    fmt = new Intl.DateTimeFormat(locale || undefined, {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
    recallDateFormats.set(key, fmt);
  }
  return fmt;
}

/**
 * "Desta conversa" in the "+" (the clip that goes back in time, `@dougbot/client/lib/attach-recall`): what this
 * conversation already has, newest first. A file comes back attached as it is (nothing uploads again), a message's
 * words join the draft after what is written.
 */
export function RecallSheet({
  orgId,
  channelId,
  messages,
  onPick,
}: {
  orgId: string;
  channelId: string;
  messages: readonly RecallMessageSource[];
  onPick: (item: RecallItem) => void;
}) {
  const { t, i18n } = useTranslation();
  const { items, loading } = useRecallItems(orgId, channelId, messages);
  const when = recallDateFormat(i18n.language);
  return (
    <>
      <SheetTitle title={t("attachRecall.listLabel")} />
      {items.length === 0 ? (
        <Text variant="small" tone="muted" style={styles.status}>
          {loading ? t("attachRecall.loading") : t("attachRecall.empty")}
        </Text>
      ) : (
        <ActionList
          items={items.map((item) => ({
            key: item.key,
            icon: KIND_ICON[item.kind],
            label: item.label,
            hint: `${t(`attachRecall.kind.${item.kind}`)}${item.author ? ` · ${item.author}` : ""} · ${when.format(new Date(item.at))}`,
            oneLine: true,
            onPress: () => onPick(item),
          }))}
        />
      )}
    </>
  );
}

/**
 * The message speaks of a file it doesn't carry (`@dougbot/client/lib/forgotten-attachment`): the latest photo where
 * the gallery is already allowed, a pick, one of this conversation's files, or send it as it is.
 */
export function ForgottenSheet({
  kind,
  orgId,
  channelId,
  latest,
  onLatest,
  onPick,
  onFile,
  onSendAnyway,
}: {
  kind: ForgottenKind;
  orgId: string;
  channelId: string;
  /** The gallery's latest photo, when allowed and the message speaks of a photo. */
  latest: { uri: string; name: string; type: string } | null;
  onLatest: () => void;
  onPick: () => void;
  onFile: (item: RecallItem) => void;
  onSendAnyway: () => void;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const { items } = useRecallItems(orgId, channelId, []);
  const offered = items
    .filter((f) => f.file && (kind === "photo" ? f.kind === "photo" : kind === "video" ? f.kind === "video" : true))
    .slice(0, 3);
  return (
    <>
      <SheetTitle title={t(`attachRecall.forgotten.title.${kind}`)} subtitle={t("attachRecall.forgotten.body")} />
      <View style={styles.fields}>
        <ActionList
          items={[
            ...(latest
              ? [
                  {
                    key: "latest",
                    icon: "photos" as const,
                    label: t("attachRecall.forgotten.latestPhoto"),
                    hint: latest.name,
                    oneLine: true,
                    onPress: onLatest,
                  },
                ]
              : []),
            {
              key: "pick",
              icon: kind === "photo" || kind === "video" ? ("image" as const) : ("file" as const),
              label: t("attachRecall.forgotten.pick"),
              onPress: onPick,
            },
          ]}
        />
        {offered.length > 0 && (
          <>
            <Text variant="small" tone="muted">
              {t("attachRecall.forgotten.fromHere")}
            </Text>
            <ActionList
              items={offered.map((item) => ({
                key: item.key,
                leading: <Icon name={KIND_ICON[item.kind]} size={20} color={c.muted} />,
                label: item.label,
                oneLine: true,
                onPress: () => onFile(item),
              }))}
            />
          </>
        )}
      </View>
      <Button variant="secondary" wide label={t("attachRecall.forgotten.sendAnyway")} onPress={onSendAnyway} />
    </>
  );
}

const styles = StyleSheet.create({
  status: { paddingVertical: 12, textAlign: "center" },
  fields: { gap: 12 },
});
