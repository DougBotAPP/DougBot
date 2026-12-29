import { useWhatsAppMessages, type WhatsAppMessage, whatsappFileUrl, whatsappThumbUrl } from "@dougbot/client";
import { formatClock } from "@dougbot/client/lib/format";
import { mediaKindOf } from "@dougbot/client/lib/whatsapp-media-kind";
import { Image } from "expo-image";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { type NativeScrollEvent, type NativeSyntheticEvent, Text as RNText, StyleSheet, View } from "react-native";
import { ScrollView } from "react-native-gesture-handler";
import { type SharedValue, useSharedValue } from "react-native-reanimated";
import { usePane } from "@/ui/pane";
import { VideoPlayer } from "../files/VideoPlayer";
import { ZoomableImage } from "../files/ZoomableImage";
import { useDirectory, useOrgId, useWhen } from "../shared/hooks";
import { ownFile, showPhone } from "./logic";
import { WA_FONT } from "./look";
import { closeMedia, MediaFrame } from "./MediaFrame";
import { viewerItems, viewerStart, viewerWindow } from "./media-rules";
import { useWhatsAppWords } from "./words";

const DIM = "rgba(255,255,255,0.72)";

/**
 * A conversation's photos and videos full screen, as WhatsApp opens them: black, who sent it and when on top with
 * "3 of 12", swipe sideways between them all, pinch or double tap to zoom a photo, a video playing with its bar
 * (play, the timeline to scrub, time, sound), drag down to close. A tap hides and shows the bar. Only the one on
 * screen and its neighbors load; only the one on screen plays.
 */
export function WhatsAppMediaScreen({
  accountId,
  chatId,
  messageId,
}: {
  accountId: string;
  chatId: string;
  messageId: string;
}) {
  const { i18n } = useTranslation();
  const w = useWhatsAppWords();
  const orgId = useOrgId();
  const dir = useDirectory();
  const when = useWhen();
  const { width, height } = usePane();
  const query = useWhatsAppMessages(orgId, accountId, chatId);
  const { items, positions } = useMemo(
    () => viewerItems(query.data?.pages.flatMap((p) => p.messages) ?? []),
    [query.data],
  );
  // The item on screen, by id: older pages loading in front of it never move what the person looks at (F42 of the
  // redesign's QA: opened cold, the viewer used to land on the first item).
  const start = viewerStart(positions, messageId, {
    loading: query.isLoading,
    hasOlder: Boolean(query.hasNextPage),
    fetchingOlder: query.isFetchingNextPage,
  });
  const [shownId, setShownId] = useState<string | null>(null);
  const wantsOlder = start === "older";
  const fetchOlder = query.fetchNextPage;
  useEffect(() => {
    if (wantsOlder) void fetchOlder();
  }, [wantsOlder, fetchOlder]);
  const opened = typeof start === "object" ? start.at : null;
  const index = (shownId ? positions.get(shownId) : undefined) ?? opened ?? 0;
  const [zoomed, setZoomed] = useState(false);
  const [chrome, setChrome] = useState(true);
  const drag = useSharedValue(0);
  const current = items[index];
  const title = useMemo(() => {
    const chat = query.data?.pages[0]?.chat;
    if (!current) return "";
    if (current.fromMe) {
      const author = current.sentByAgentId
        ? dir.nameOf({ type: "agent", id: current.sentByAgentId })
        : current.sentByUserId
          ? dir.nameOf({ type: "person", id: current.sentByUserId })
          : "";
      return author || w.you;
    }
    return current.senderName || showPhone(current.senderPhone) || chat?.name || w.unknown;
  }, [current, dir, w, query.data]);
  const sub = current
    ? [
        `${when.day(current.at)} ${formatClock(i18n.language, current.at)}`,
        items.length > 1 ? w.media.place(index + 1, items.length) : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const onPage = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const i = Math.round(e.nativeEvent.contentOffset.x / width);
    if (i !== index && i >= 0 && i < items.length) setShownId(items[i]?.id ?? null);
  };
  const toggleChrome = useCallback(() => setChrome((v) => !v), []);
  const { first, end } = viewerWindow(items.length, index);
  return (
    <MediaFrame
      title={title}
      sub={sub}
      drag={drag}
      height={height}
      chrome={chrome}
      caption={current?.kind === "image" ? current.body : null}
    >
      {opened !== null && items.length > 0 ? (
        <ScrollView
          // Opened once the tapped item is known, at its place; and again at the same item if older pages came.
          key={`${items.length}`}
          horizontal
          pagingEnabled
          scrollEnabled={!zoomed && items.length > 1}
          showsHorizontalScrollIndicator={false}
          contentOffset={{ x: index * width, y: 0 }}
          onMomentumScrollEnd={onPage}
          style={StyleSheet.absoluteFill}
        >
          <View style={{ width: first * width }} />
          {items.slice(first, end).map((m, i) => (
            <Page
              key={m.id}
              message={m}
              accountId={accountId}
              width={width}
              height={height}
              drag={drag}
              here={first + i === index}
              onZoomChange={setZoomed}
              onTap={toggleChrome}
              onDismiss={closeMedia}
            />
          ))}
          <View style={{ width: (items.length - end) * width }} />
        </ScrollView>
      ) : null}
    </MediaFrame>
  );
}

/** One photo or video of the pager. */
const Page = memo(function Page({
  message: m,
  accountId,
  width,
  height,
  drag,
  here,
  onZoomChange,
  onTap,
  onDismiss,
}: {
  message: WhatsAppMessage;
  accountId: string;
  width: number;
  height: number;
  drag: SharedValue<number>;
  here: boolean;
  onZoomChange: (zoomed: boolean) => void;
  onTap: () => void;
  onDismiss: () => void;
}) {
  const orgId = useOrgId();
  const w = useWhatsAppWords();
  const [broken, setBroken] = useState(false);
  const file = useMemo(
    () => ownFile((base) => whatsappFileUrl(orgId, accountId, m.id, base)),
    [orgId, accountId, m.id],
  );
  const box = { width, height, alignItems: "center" as const, justifyContent: "center" as const };
  if (mediaKindOf(m) === "video") {
    if (here && !broken) {
      return (
        <View style={box}>
          <VideoPlayer source={file} name={w.kind.video} variant="screen" onFailed={() => setBroken(true)} />
        </View>
      );
    }
    return (
      <View style={box}>
        {m.thumb ? (
          <Image
            source={ownFile((base) => whatsappThumbUrl(orgId, accountId, m.id, base))}
            style={{ width, height: width }}
            contentFit="contain"
          />
        ) : null}
        {broken ? <RNText style={styles.broken}>{w.media.cantPlay}</RNText> : null}
      </View>
    );
  }
  return (
    <View style={box}>
      <ZoomableImage
        uri={file.uri}
        headers={file.headers}
        cacheKey={`whatsapp:${m.id}`}
        width={width}
        height={height}
        drag={drag}
        onZoomChange={onZoomChange}
        onTap={onTap}
        onDismiss={onDismiss}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  broken: { fontFamily: WA_FONT.r, fontSize: 14, color: DIM, marginTop: 12 },
});
