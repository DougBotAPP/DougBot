import type { MessageMedia } from "@dougbot/client";
import { useSettings } from "@dougbot/client";
import { mediaTabsOf } from "@dougbot/client/lib/media";
import type { PickerTab } from "@dougbot/ui";
import { lazy, Suspense, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";

const LazyGifTab = lazy(() => import("./MediaPickerTabs").then((m) => ({ default: m.GifTab })));
const LazyStickerTab = lazy(() => import("./MediaPickerTabs").then((m) => ({ default: m.StickerTab })));

/** What the composer needs for its picker with tabs: the tabs, their names and the emoji button's. */
export interface MediaTabs {
  tabs: PickerTab[];
  labels: { dialog: string; tabs: string };
  button: string;
}

/**
 * The composer picker's GIFs and stickers tabs (ADR 0091), each a click that sends (`onSend`) in the conversation
 * the composer writes to. GIFs only where this server has GIF search and the workspace has them on; stickers where
 * the workspace has them on and has agents. Neither: null, and the button is the emoji picker it always was.
 */
export function useMediaTabs(onSend: (media: MessageMedia) => void): MediaTabs | null {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const settings = useSettings(org.id).data;
  const dir = useDirectory(org.id);
  const open = mediaTabsOf(settings, dir.agents.length, Boolean(api.gifs));
  const gifs = open.includes("gifs");
  const stickers = open.includes("stickers");
  return useMemo(() => {
    const tabs: PickerTab[] = [];
    if (gifs) {
      tabs.push({
        id: "gifs",
        label: t("media.picker.gifs"),
        render: ({ close, autoFocus }) => (
          <Suspense fallback={null}>
            <LazyGifTab
              autoFocus={autoFocus}
              onPick={(media) => {
                onSend(media);
                close();
              }}
            />
          </Suspense>
        ),
      });
    }
    if (stickers) {
      tabs.push({
        id: "stickers",
        label: t("media.picker.stickers"),
        render: ({ close, autoFocus }) => (
          <Suspense fallback={null}>
            <LazyStickerTab
              autoFocus={autoFocus}
              onPick={(media) => {
                onSend(media);
                close();
              }}
            />
          </Suspense>
        ),
      });
    }
    if (tabs.length === 0) return null;
    return {
      tabs,
      labels: { dialog: t("media.picker.button"), tabs: t("media.picker.tabs") },
      button: t("media.picker.button"),
    };
  }, [gifs, stickers, onSend, t]);
}
