import type { ReviewWords, VideoReview } from "@dougbot/client";
import type { TFunction } from "i18next";
import { StyleSheet, View } from "react-native";
import { Button, type HeaderAction, type HeaderMenuItem } from "@/ui";
import { chooseAction } from "../settings/parts";
import type { ReviewDownloadTarget, useReviewDownload } from "./download";
import { downloadDock } from "./logic";

/** A ZIP-capable design uses one download menu. Single files also have a direct download button. */
export function reviewDownloads(
  review: VideoReview,
  version: number,
  dl: ReturnType<typeof useReviewDownload>,
  w: ReviewWords,
  t: TFunction,
  file: ReviewDownloadTarget,
  zip?: ReviewDownloadTarget,
) {
  const disabled = dl.busy !== null;
  const download: HeaderMenuItem = {
    icon: "download",
    sf: "square.and.arrow.down",
    label: w.download,
    onPress: () => void dl.download(file, "download"),
  };
  const photos: HeaderMenuItem = {
    icon: "photos",
    sf: "photo.on.rectangle",
    label: t("mobile.files.savePhotos"),
    onPress: () => void dl.saveToPhotos(file),
  };
  const bundle: HeaderMenuItem = {
    icon: "download",
    sf: "arrow.down.doc",
    label: w.design.downloadAll,
    onPress: () => {
      if (zip?.url) void dl.download(zip, "zip");
    },
  };
  const menu: HeaderMenuItem[] = [];
  if (file.url) menu.push(download);
  if (zip?.url) menu.push(bundle);
  if (file.url)
    menu.push(photos, {
      icon: "share",
      sf: "square.and.arrow.up",
      label: t("mobile.files.send"),
      onPress: () => void dl.share(file),
    });
  const headerActions: HeaderAction[] = [];
  if (menu.length) {
    const show = () => chooseAction(review.title, menu, t("mobile.common.cancel"));
    if (zip) headerActions.push({ ...download, disabled, menu, onPress: show });
    else
      headerActions.push(
        { ...download, disabled },
        { icon: "more", sf: "ellipsis", label: t("mobile.files.more"), disabled, menu, onPress: show },
      );
  }
  const actions = downloadDock(review, version, !!file.url, !!zip?.url);
  const approvedDock = actions.length > 0;
  const dockActions = approvedDock ? (
    <View style={styles.row}>
      {actions.map((action, i) => {
        const item = action === "download" ? download : action === "photos" ? photos : bundle;
        return (
          <View style={styles.grow} key={action}>
            <Button
              wide
              variant={i === actions.length - 1 ? "primary" : "secondary"}
              label={item.label}
              disabled={disabled}
              loading={dl.busy === action}
              onPress={item.onPress}
            />
          </View>
        );
      })}
    </View>
  ) : undefined;
  return { headerActions, approvedDock, dockActions };
}
const styles = StyleSheet.create({
  row: { flexDirection: "row", gap: 8, alignItems: "center" },
  grow: { flex: 1, minWidth: 0 },
});
