import {
  keys,
  useDeleteWhatsAppMessage,
  useForwardWhatsApp,
  useMe,
  useReactWhatsApp,
  useReadWhatsAppChat,
  useSendWhatsApp,
  useWhatsApp,
  useWhatsAppChatAgent,
  useWhatsAppMessages,
  useWhatsAppOlderHistory,
  useWhatsAppTyping,
  useWhatsAppUpload,
  type WhatsAppChat,
  type WhatsAppFileSent,
  type WhatsAppMessage,
  type WhatsAppQuote,
  whatsappFileUrl,
  whatsappPhotoUrl,
} from "@dougbot/client";
import { formatClock } from "@dougbot/client/lib/format";
import * as Clipboard from "expo-clipboard";
import * as DocumentPicker from "expo-document-picker";
import { Image } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import { Stack } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  FlatList,
  type FlatListInstance,
  Linking,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  Text as RNText,
  type StyleProp,
  StyleSheet,
  TextInput,
  type TextInputInstance,
  type TextStyle,
  View,
} from "react-native";
import { KeyboardAvoidingView, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, Icon, IconButton, type IconName, useToast } from "@/ui";
import { haptics } from "@/ui/haptics";
import { goBack } from "@/ui/navigation";
import { streamedPart } from "../review/media";
import { Face } from "../shared/Face";
import { useDirectory, useOrgId, useWhen } from "../shared/hooks";
import { JumpButton, QuoteBlock, ReactionPill, ReplyBar, SwipeToReply, UploadBubble } from "./ChatParts";
import { ExpressionPanel } from "./ExpressionPanel";
import {
  agentStoppable,
  chatTitle,
  clockOf,
  fileShape,
  handedLine,
  linkParts,
  openWhatsAppMedia,
  ownFile,
  showPhone,
  startsDay,
  useWhatsAppKeepFresh,
  useWhatsAppSay,
  withoutLast,
} from "./logic";
import { useWa, WA_FONT, type WaColors, WaGlyph, WaPhoto, WaTicks, WaWall } from "./look";
import { AlbumGrid, PictureBubble, VideoBubble } from "./MediaBubbles";
import { MediaPreview } from "./MediaPreview";
import { type AttachChoice, AttachSheet, ForwardSheet, MessageMenu } from "./MessageSheets";
import { LockPill, MicButton, RecordingDot, SlideHint } from "./MicButton";
import {
  type ChatRow,
  type MessageAction,
  newBelow,
  type OutgoingFile,
  outgoingNote,
  outgoingOf,
  PICK_MAX,
  quoteOf,
  rowMessage,
  rowsOf,
} from "./media-rules";
import { useWhatsAppTake } from "./recorder";
import { cancelUpload, retryUpload, startUpload, subscribeUploads, type UploadSend, uploadsIn } from "./uploads";
import { VoiceNote } from "./VoiceNote";
import { useWhatsAppWords, type WhatsAppWords } from "./words";

/** How often the open conversation is asked again while it is in front (see `useWhatsAppKeepFresh`). */
const CHAT_FRESH_MS = 6_000;
const STICKER = 130;
/** WhatsApp's bubble: radius 9, the first of a run with its tail at the top corner on the speaker's side. */
const RADIUS = 9;
const TAIL = 8;
/** A hold on the mic shorter than this was a tap: WhatsApp then says to hold it. */
const TAP_MS = 400;
/** Read this far above the latest, the round "to the latest" button shows (points). */
const AWAY = 280;

const KIND_ICONS: Record<string, IconName> = {
  image: "image",
  video: "play",
  audio: "mic",
  document: "file",
  sticker: "sticker",
  location: "pin",
  contact: "person",
  poll: "list",
};

/**
 * One WhatsApp conversation (docs/adr/doug-0001-whatsapp-numbers.md; addendum of docs/adr/doug-0034-whatsapp-files.md,
 * 2026-11-21) laid out and behaving as WhatsApp's own, in DougBot's colors: its bar with the contact's photo and name,
 * the wall, the day between days, theirs on the left and ours on the right with the tail on the first of each run,
 * the time and ticks inside, quotes, reactions, photos at their own shape, albums, videos that play here or full
 * screen, voice messages. Drag a bubble right to reply; hold it for reactions, copy, forward and delete. Files go
 * through the attach sheet and a preview with a caption, upload with their progress and an × to cancel, and say what
 * WhatsApp made of them. Reading further up, a round button goes back to the latest, counting what came meanwhile.
 * Above the field, a strip says where the number's agent stands here and stops it in one tap.
 */
export function WhatsAppConversationScreen({ accountId, chatId }: { accountId: string; chatId: string }) {
  const w = useWhatsAppWords();
  const { t, i18n } = useTranslation();
  const wa = useWa();
  const orgId = useOrgId();
  const toast = useToast();
  const say = useWhatsAppSay();
  const dir = useDirectory();
  const me = useMe().data?.user.id ?? null;
  const when = useWhen();
  const insets = useSafeAreaInsets();
  const keyboard = useReanimatedKeyboardAnimation();
  const overview = useWhatsApp(orgId);
  const account = overview.data?.accounts.find((a) => a.id === accountId);
  const query = useWhatsAppMessages(orgId, accountId, chatId);
  useWhatsAppKeepFresh(keys.whatsappMessages(orgId, accountId, chatId), CHAT_FRESH_MS);
  const send = useSendWhatsApp(orgId, accountId);
  const upload = useWhatsAppUpload(orgId, accountId);
  const read = useReadWhatsAppChat(orgId, accountId);
  const older = useWhatsAppOlderHistory(orgId, accountId);
  const setAgent = useWhatsAppChatAgent(orgId, accountId);
  const react = useReactWhatsApp(orgId, accountId);
  const remove = useDeleteWhatsAppMessage(orgId, accountId);
  const forward = useForwardWhatsApp(orgId, accountId);
  const typing = useWhatsAppTyping(orgId, accountId, chatId);
  const [text, setText] = useState("");
  const [focused, setFocused] = useState(false);
  const [stickers, setStickers] = useState(false);
  const [attach, setAttach] = useState(false);
  const [picked, setPicked] = useState<OutgoingFile[] | null>(null);
  const [replyTo, setReplyTo] = useState<WhatsAppQuote | null>(null);
  const [menuFor, setMenuFor] = useState<WhatsAppMessage | null>(null);
  const [forwarding, setForwarding] = useState<WhatsAppMessage | null>(null);
  const [seenId, setSeenId] = useState<string | null>(null);
  const [footH, setFootH] = useState(0);
  const input = useRef<TextInputInstance | null>(null);
  const list = useRef<FlatListInstance | null>(null);
  const chat = query.data?.pages[0]?.chat;
  // Pages come the latest first, as the inverted list draws from the bottom up.
  const messages = useMemo(() => query.data?.pages.flatMap((page) => page.messages) ?? [], [query.data]);
  const rows = useMemo(() => rowsOf(messages), [messages]);
  const rowMessages = useMemo(() => rows.map(rowMessage), [rows]);
  const sending = useSyncExternalStore(subscribeUploads, () => uploadsIn(accountId, chatId));
  const connected = account?.status === "connected";
  const agentId = account?.agentId ?? null;
  const agentName = (agentId && dir.nameOf({ type: "agent", id: agentId })) || w.chat.theAi;

  // Opening it, or a message arriving while it is open, is reading it.
  const unread = chat?.unread ?? 0;
  const markRead = read.mutate;
  useEffect(() => {
    if (unread > 0) markRead(chatId);
  }, [unread, chatId, markRead]);
  // Leaving with words in the field ends "typing…" on the other side (the hook's functions are new each render: the
  // latest is read when the screen goes).
  const typingNow = useRef(typing);
  typingNow.current = typing;
  useEffect(() => () => typingNow.current.stopped(), []);

  // The safe area under the field gives way to the keyboard as it rises.
  const foot = useAnimatedStyle(() => ({ paddingBottom: Math.max(8, insets.bottom * (1 - keyboard.progress.value)) }));

  const failed = (e: unknown) => toast({ title: say(e), icon: "x" });

  // Files on their way: through the streamed upload (the phone reads them from disk as they go, never whole in
  // memory), with progress and a cancel. What WhatsApp made of one (a big video as a document) is said once it went.
  const sendFileNow: UploadSend = useCallback(
    (item, options) => upload({ ...item, file: streamedPart(item.file.uri, item.file.name, item.file.type) }, options),
    [upload],
  );
  const afterSent = useCallback(
    (sent: WhatsAppFileSent) => {
      if (sent.why === "too_large") toast({ title: w.upload.sentAsDocument, icon: "file" });
      else if (sent.why === "format") toast({ title: w.upload.sentAsFile, icon: "file" });
    },
    [toast, w],
  );
  const queue = (files: OutgoingFile[], caption = "", asDocument = false, voice = false) => {
    const reply = replyTo?.id ?? null;
    setReplyTo(null);
    files.forEach((file, i) => {
      if (outgoingNote(file) === "too_large") {
        toast({ title: w.errors.tooLarge, icon: "x" });
        return;
      }
      startUpload(
        {
          accountId,
          chatId,
          file,
          // One caption for the lot goes with the first, as WhatsApp's.
          caption: i === 0 ? caption : "",
          replyToId: i === 0 ? reply : null,
          asDocument,
          voice,
        },
        sendFileNow,
        { onSent: afterSent, onFailed: failed },
      );
    });
    // Back to the latest: the new bubbles are there.
    list.current?.scrollToOffset({ offset: 0, animated: true });
  };

  const take = useWhatsAppTake({
    onBlocked: () => toast({ title: w.chat.micBlocked, icon: "x" }),
    onFull: () => {
      setRec("idle");
      void sendTake();
    },
  });
  // The mic, as WhatsApp's: held it records, let go it sends, slid left it drops, slid up it locks (`locked`: the
  // take goes on hands free, with delete and send). A hold's end that comes before the recorder started waits for it.
  const [rec, setRec] = useState<"idle" | "hold" | "locked">("idle");
  // While it records, the other side sees "recording audio…", told again as WhatsApp does.
  const recordingNow = take.recording;
  const takeMs = take.ms;
  useEffect(() => {
    if (recordingNow && takeMs >= 0) typingNow.current.recording();
  }, [recordingNow, takeMs]);
  const holdDx = useSharedValue(0);
  const holdDy = useSharedValue(0);
  const press = useRef<{ at: number; started: boolean; ended: "release" | "cancel" | "lock" | null } | null>(null);
  const endHold = (how: "release" | "cancel" | "lock") => {
    const now = press.current;
    if (!now) return;
    if (!now.started) {
      now.ended = how;
      return;
    }
    if (how === "lock") {
      haptics.medium();
      setRec("locked");
      return;
    }
    press.current = null;
    setRec("idle");
    typing.stopped();
    if (how === "cancel") {
      haptics.firm();
      void take.cancel();
      return;
    }
    if (Date.now() - now.at < TAP_MS) {
      void take.cancel();
      toast({ title: w.chat.holdToRecord, icon: "mic" });
      return;
    }
    void sendTake();
  };
  const hold = {
    onStart: () => {
      if (!connected || press.current) return;
      const now = { at: Date.now(), started: false, ended: null as "release" | "cancel" | "lock" | null };
      press.current = now;
      haptics.light();
      setRec("hold");
      setStickers(false);
      void take.start().then((ok) => {
        if (press.current !== now) return;
        if (!ok) {
          press.current = null;
          setRec("idle");
          return;
        }
        now.started = true;
        // Let go (or slid) while the recorder was still starting, the microphone question included: that was no
        // recording, only the hint is owed.
        if (now.ended === "release" || now.ended === "cancel") {
          press.current = null;
          setRec("idle");
          void take.cancel();
          if (now.ended === "release") toast({ title: w.chat.holdToRecord, icon: "mic" });
        } else if (now.ended === "lock") endHold("lock");
      });
    },
    onRelease: () => endHold("release"),
    onCancel: () => endHold("cancel"),
    onLock: () => endHold("lock"),
  };
  const dropLocked = () => {
    press.current = null;
    setRec("idle");
    typing.stopped();
    void take.cancel();
  };
  const sendLocked = () => {
    press.current = null;
    setRec("idle");
    typing.stopped();
    void sendTake();
  };

  const sendText = () => {
    const body = text.trim();
    if (!body || !connected) return;
    typing.stopped();
    setText("");
    const reply = replyTo;
    setReplyTo(null);
    send.mutate(
      { chatId, text: body, replyToId: reply?.id ?? null },
      {
        // What didn't go comes back to the field, unless the person already wrote something else there.
        onError: (e) => {
          failed(e);
          setText((now) => now || body);
          setReplyTo((now) => now ?? reply);
        },
      },
    );
    list.current?.scrollToOffset({ offset: 0, animated: true });
  };
  const addEmoji = (emoji: string) => {
    setText((now) => now + emoji);
    typing.typing();
  };
  const eraseOne = () => setText((now) => withoutLast(now));
  async function sendTake() {
    const done = await take.stop();
    if (!done) {
      toast({ title: w.chat.tooShort, icon: "x" });
      return;
    }
    queue(
      [
        {
          uri: done.uri,
          name: "voice.m4a",
          type: "audio/mp4",
          size: null,
          kind: "audio",
          seconds: Math.round(done.ms / 1000),
          width: null,
          height: null,
        },
      ],
      "",
      false,
      true,
    );
  }

  // The pickers ask for what WhatsApp sends best: on an iPhone, a JPEG instead of a HEIC and an H.264 video instead of
  // HEVC (`compatible`), which the server would otherwise have to make.
  const pickMedia = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images", "videos"],
      allowsMultipleSelection: true,
      selectionLimit: PICK_MAX,
      orderedSelection: true,
      quality: 0.85,
      preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
    });
    if (res.canceled || res.assets.length === 0) return;
    setPicked(res.assets.map((asset, i) => outgoingOf(asset, i)));
  };
  const shoot = async () => {
    const allowed = await ImagePicker.requestCameraPermissionsAsync();
    if (!allowed.granted) return;
    const res = await ImagePicker.launchCameraAsync({
      mediaTypes: ["images", "videos"],
      quality: 0.85,
      videoMaxDuration: 0,
    });
    const asset = res.canceled ? null : res.assets[0];
    if (asset) setPicked([outgoingOf(asset)]);
  };
  const pickFile = async (audio: boolean) => {
    const res = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: !audio,
      type: audio ? "audio/*" : "*/*",
    });
    if (res.canceled || res.assets.length === 0) return;
    // A document goes as a document (WhatsApp's own choice for anything picked there); an audio file as a voice
    // message would lose its name: it too goes as what it is.
    queue(res.assets.map((asset, i) => outgoingOf(asset, i, true)));
  };
  const choose = (choice: AttachChoice) => {
    if (!connected) return;
    if (choice === "camera") void shoot();
    else if (choice === "gallery") void pickMedia();
    else void pickFile(choice === "audio");
  };

  const title = chat ? chatTitle(chat, w) : "";
  const sub = chat ? (chat.group ? w.group : chat.name && chat.phone ? showPhone(chat.phone) : "") : "";
  const photo = chat?.photo === true ? ownFile((base) => whatsappPhotoUrl(orgId, accountId, chat, base) ?? "") : null;
  const group = chat?.group ?? false;
  const complete = !query.hasNextPage;
  const phone = chat && !chat.group ? chat.phone : null;
  const quietMinutes = account?.agentStyle.quietMinutes ?? 60;
  // While the agent answers here, the field held by the person says what writing does.
  const warn = focused && agentStoppable(chat);
  const below = newBelow(messages, seenId);

  // Reading further up: where the person stopped is remembered, so what arrives below is counted.
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const away = e.nativeEvent.contentOffset.y > AWAY;
    if (away && seenId === null) setSeenId(messages[0]?.id ?? null);
    else if (!away && seenId !== null) setSeenId(null);
  };
  const toLatest = () => {
    list.current?.scrollToOffset({ offset: 0, animated: true });
    setSeenId(null);
  };
  // A quote's tap goes to the message it answers, when it is loaded.
  const goTo = useCallback(
    (messageId: string) => {
      const index = rows.findIndex((row) =>
        row.type === "one" ? row.message.id === messageId : row.messages.some((m) => m.id === messageId),
      );
      if (index >= 0) list.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true });
    },
    [rows],
  );
  const openMedia = useCallback(
    (messageId: string) => openWhatsAppMedia(accountId, chatId, messageId),
    [accountId, chatId],
  );
  const startReply = useCallback((m: WhatsAppMessage) => {
    haptics.light();
    setReplyTo(quoteOf(m));
    input.current?.focus();
  }, []);
  const openMenu = useCallback((m: WhatsAppMessage) => {
    if (m.kind === "deleted") return;
    haptics.medium();
    setMenuFor(m);
  }, []);
  const onAction = (m: WhatsAppMessage, action: MessageAction) => {
    setMenuFor(null);
    if (action === "reply") startReply(m);
    else if (action === "copy") {
      void Clipboard.setStringAsync(m.body).then(() => toast({ title: w.menu.copied, icon: "check" }));
    } else if (action === "forward") setForwarding(m);
    else if (action === "delete") remove.mutate(m.id, { onError: failed });
  };
  const onReact = (m: WhatsAppMessage, emoji: string) => {
    setMenuFor(null);
    haptics.light();
    react.mutate({ messageId: m.id, emoji }, { onError: failed });
  };

  return (
    <View style={[styles.screen, { backgroundColor: wa.wall }]}>
      <Stack.Screen options={{ headerShown: false, title }} />
      <WaWall />
      <View style={[styles.bar, { paddingTop: insets.top, backgroundColor: wa.bar, borderBottomColor: wa.line }]}>
        <IconButton
          icon="back"
          label={t("mobile.common.back")}
          plate
          onPress={() => goBack(`/whatsapp/${accountId}`)}
        />
        {chat ? <WaPhoto id={chat.id} title={title} size={38} photo={photo} /> : null}
        <View style={styles.barText} accessible accessibilityRole="header">
          <RNText numberOfLines={1} style={[styles.barName, { color: wa.ink }]}>
            {title}
          </RNText>
          {sub ? (
            <RNText numberOfLines={1} style={[styles.barSub, { color: wa.sub }]}>
              {sub}
            </RNText>
          ) : null}
        </View>
        {phone ? (
          <Pressable
            onPress={() => void Linking.openURL(`tel:+${phone}`)}
            accessibilityRole="button"
            accessibilityLabel={w.chat.call(title)}
            hitSlop={8}
            style={styles.barButton}
          >
            <WaGlyph name="phone" size={21} color={wa.ink} />
          </Pressable>
        ) : null}
      </View>
      <KeyboardAvoidingView behavior="padding" style={styles.screen}>
        {query.isLoading ? (
          <View style={styles.wait}>
            <ActivityIndicator color={wa.sub} />
          </View>
        ) : query.isError && !query.data ? (
          <View style={styles.wait}>
            <RNText style={[styles.waitText, { color: wa.sub }]}>{w.empty.failed}</RNText>
            <Button
              variant="secondary"
              size="sm"
              label={t("mobile.common.retry")}
              onPress={() => void query.refetch()}
            />
          </View>
        ) : messages.length === 0 && sending.length === 0 ? (
          <View style={styles.wait}>
            <View style={[styles.day, { backgroundColor: wa.dayFill }]}>
              <RNText style={[styles.dayText, { color: wa.dayInk }]}>{w.empty.noMessages}</RNText>
            </View>
          </View>
        ) : (
          <FlatList
            ref={list}
            inverted
            data={rows}
            keyExtractor={(row) => row.id}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.list}
            onEndReachedThreshold={0.6}
            onEndReached={() => {
              if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
            }}
            onScroll={onScroll}
            scrollEventThrottle={64}
            initialNumToRender={14}
            maxToRenderPerBatch={10}
            windowSize={9}
            removeClippedSubviews={Platform.OS === "android"}
            onScrollToIndexFailed={(info) =>
              list.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: true })
            }
            // Inverted: the header sits at the bottom, under the latest message, where WhatsApp shows what is going.
            ListHeaderComponent={
              sending.length > 0 ? (
                <View>
                  {[...sending].reverse().map((u) => (
                    <UploadBubble
                      key={u.id}
                      upload={u}
                      onCancel={() => cancelUpload(u.id)}
                      onRetry={() => retryUpload(u.id, { onSent: afterSent, onFailed: failed })}
                    />
                  ))}
                </View>
              ) : undefined
            }
            renderItem={({ item, index }) => {
              const newest = rowMessage(item);
              const day = startsDay(rowMessages, index, complete);
              const before = rowMessages[index + 1];
              const first =
                day ||
                !before ||
                before.fromMe !== newest.fromMe ||
                (group && before.senderPhone !== newest.senderPhone);
              return (
                <View>
                  {day ? (
                    <View style={[styles.day, { backgroundColor: wa.dayFill }]}>
                      <RNText style={[styles.dayText, { color: wa.dayInk }]}>{when.day(newest.at)}</RNText>
                    </View>
                  ) : null}
                  <Bubble
                    row={item}
                    accountId={accountId}
                    group={group}
                    first={first}
                    me={me}
                    chat={chat ?? null}
                    title={title}
                    photo={photo}
                    onReply={startReply}
                    onMenu={openMenu}
                    onOpen={openMedia}
                    onQuote={goTo}
                  />
                </View>
              );
            }}
            ListFooterComponent={
              query.isFetchingNextPage ? (
                <ActivityIndicator color={wa.sub} style={styles.older} />
              ) : complete && connected ? (
                // Everything kept here is on screen: the phone may still have what came before.
                <View style={styles.older}>
                  <Pressable
                    onPress={() =>
                      older.mutate(chatId, { onSuccess: () => toast({ title: w.askedPhone }), onError: failed })
                    }
                    disabled={older.isPending}
                    accessibilityRole="button"
                    style={[styles.day, { backgroundColor: wa.dayFill }]}
                  >
                    <RNText style={[styles.dayText, { color: wa.dayInk }]}>{w.askPhone}</RNText>
                  </Pressable>
                </View>
              ) : undefined
            }
          />
        )}
        {seenId !== null ? <JumpButton count={below} onPress={toLatest} bottom={footH + 12} /> : null}
        <Animated.View style={[styles.bottom, foot]} onLayout={(e) => setFootH(e.nativeEvent.layout.height)}>
          {chat?.agent ? (
            <AgentStrip
              chat={chat}
              agentId={agentId}
              line={
                warn
                  ? w.chat.takeOver(agentName, quietMinutes)
                  : chat.agent === "on"
                    ? w.chat.strip(agentName)
                    : chat.agent === "quiet" && chat.agentQuietUntil
                      ? w.chat.stripQuiet(agentName, formatClock(i18n.language, chat.agentQuietUntil))
                      : chat.agent === "quiet"
                        ? w.chat.strip(agentName)
                        : chat.agent === "off"
                          ? w.chat.stripOff
                          : handedLine(chat.agentNote, w)
              }
              action={agentStoppable(chat) ? w.chat.stop : chat.agent === "off" ? w.chat.turnOn : w.agent.giveBack}
              busy={setAgent.isPending}
              onPress={() => setAgent.mutate({ chatId, on: !agentStoppable(chat) }, { onError: failed })}
              wa={wa}
            />
          ) : null}
          {replyTo && connected ? <ReplyBar quote={replyTo} other={title} onCancel={() => setReplyTo(null)} /> : null}
          {connected ? (
            <View style={styles.composer}>
              {rec === "locked" ? (
                <>
                  <Pressable
                    onPress={dropLocked}
                    accessibilityRole="button"
                    accessibilityLabel={w.chat.deleteTake}
                    style={styles.side}
                  >
                    <WaGlyph name="trash" size={22} color={wa.danger} />
                  </Pressable>
                  <View style={[styles.field, { backgroundColor: wa.field }]}>
                    <RecordingDot color={wa.danger} />
                    <RNText style={[styles.fieldText, styles.recClock, { color: wa.ink }]}>
                      {clockOf(take.ms / 1000)}
                    </RNText>
                    <RNText numberOfLines={1} style={[styles.fieldText, styles.recWords, { color: wa.sub }]}>
                      {w.chat.recording}
                    </RNText>
                  </View>
                </>
              ) : rec === "hold" ? (
                <View style={[styles.field, styles.holdField, { backgroundColor: wa.field }]}>
                  <RecordingDot color={wa.danger} />
                  <RNText style={[styles.fieldText, styles.recClock, { color: wa.ink }]}>
                    {clockOf(take.ms / 1000)}
                  </RNText>
                  <SlideHint
                    wa={wa}
                    dx={holdDx}
                    text={
                      <RNText numberOfLines={1} style={[styles.hintText, { color: wa.sub }]}>
                        {w.chat.slideCancel}
                      </RNText>
                    }
                  />
                </View>
              ) : (
                <>
                  <Pressable
                    onPress={() => {
                      input.current?.blur();
                      setStickers(false);
                      setAttach(true);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={w.attach.title}
                    style={styles.side}
                  >
                    <WaGlyph name="plus" size={24} color={wa.ink} />
                  </Pressable>
                  <View style={[styles.field, { backgroundColor: wa.field }]}>
                    <TextInput
                      ref={input}
                      value={text}
                      onChangeText={(next) => {
                        setText(next);
                        if (next) typing.typing();
                        else typing.stopped();
                      }}
                      onFocus={() => {
                        setFocused(true);
                        setStickers(false);
                      }}
                      onBlur={() => setFocused(false)}
                      placeholder={w.composer.placeholder}
                      placeholderTextColor={wa.sub}
                      multiline
                      // One line at first on the web too (its text area starts at two rows).
                      {...(Platform.OS === "web" ? ({ rows: 1 } as object) : null)}
                      style={[styles.input, { color: wa.ink }]}
                      accessibilityLabel={w.composer.placeholder}
                    />
                    <Pressable
                      onPress={() => {
                        // Open, the smiley is the keyboard: back to writing, as in WhatsApp.
                        if (stickers) {
                          setStickers(false);
                          input.current?.focus();
                          return;
                        }
                        input.current?.blur();
                        setStickers(true);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={stickers ? w.chat.keyboard : `${w.chat.emoji}, ${w.chat.stickers}`}
                      accessibilityState={{ expanded: stickers }}
                      hitSlop={8}
                      style={styles.inField}
                    >
                      <WaGlyph name={stickers ? "keyboard" : "smile"} size={21} color={wa.soft} />
                    </Pressable>
                  </View>
                  {text.trim() ? null : (
                    <Pressable
                      onPress={() => void shoot()}
                      accessibilityRole="button"
                      accessibilityLabel={w.chat.camera}
                      style={styles.icon}
                    >
                      <WaGlyph name="camera" size={22} color={wa.ink} />
                    </Pressable>
                  )}
                </>
              )}
              {rec === "locked" ? (
                <RoundButton glyph="send" label={w.chat.sendTake} wa={wa} onPress={sendLocked} />
              ) : text.trim() && rec === "idle" ? (
                <RoundButton glyph="send" label={w.chat.send} wa={wa} onPress={sendText} />
              ) : (
                // The same mic from the first touch to the last: the hold's gesture lives on it.
                <MicButton
                  wa={wa}
                  label={`${w.chat.record}. ${w.chat.holdToRecord}`}
                  holding={rec === "hold"}
                  hold={hold}
                  dx={holdDx}
                  dy={holdDy}
                />
              )}
              {rec === "hold" ? <LockPill wa={wa} dy={holdDy} /> : null}
            </View>
          ) : (
            <RNText style={[styles.offline, { color: wa.sub }]}>{account ? w.composer.offline : ""}</RNText>
          )}
          {stickers && connected && rec === "idle" ? (
            <ExpressionPanel
              accountId={accountId}
              chatId={chatId}
              onEmoji={addEmoji}
              onErase={eraseOne}
              onSent={() => setStickers(false)}
            />
          ) : null}
        </Animated.View>
      </KeyboardAvoidingView>
      <AttachSheet open={attach} onClose={() => setAttach(false)} onChoose={choose} />
      <MediaPreview
        files={picked}
        onClose={() => setPicked(null)}
        onSend={(files, caption, asDocument) => {
          setPicked(null);
          queue(files, caption, asDocument);
        }}
      />
      <MessageMenu message={menuFor} onClose={() => setMenuFor(null)} onReact={onReact} onAction={onAction} />
      <ForwardSheet
        accountId={accountId}
        message={forwarding}
        busy={forward.isPending}
        onClose={() => setForwarding(null)}
        onSend={(chatIds) => {
          const m = forwarding;
          if (!m) return;
          forward.mutate(
            { messageId: m.id, chatIds },
            {
              onSuccess: (done) => {
                setForwarding(null);
                toast({ title: w.forward.sent(done.chatIds.length), icon: "check" });
              },
              onError: failed,
            },
          );
        }}
      />
    </View>
  );
}

/** One row as WhatsApp's bubble: a message, or an album of photos and videos. */
const Bubble = memo(function Bubble({
  row,
  accountId,
  group,
  first,
  me,
  chat,
  title,
  photo,
  onReply,
  onMenu,
  onOpen,
  onQuote,
}: {
  row: ChatRow;
  accountId: string;
  group: boolean;
  first: boolean;
  me: string | null;
  chat: WhatsAppChat | null;
  title: string;
  photo: { uri: string; headers?: Record<string, string> } | null;
  onReply: (m: WhatsAppMessage) => void;
  onMenu: (m: WhatsAppMessage) => void;
  onOpen: (messageId: string) => void;
  onQuote: (messageId: string) => void;
}) {
  const w = useWhatsAppWords();
  const wa = useWa();
  const { i18n } = useTranslation();
  const dir = useDirectory();
  const m = rowMessage(row);
  const [gone, setGone] = useState(false);
  const mine = m.fromMe;
  const album = row.type === "album";
  const shape = album ? "album" : gone ? "row" : m.kind === "video" && m.file ? "video" : fileShape(m);
  const fill = mine ? wa.bubbleOut : wa.bubbleIn;
  const edge = mine ? wa.bubbleOutEdge : wa.bubbleInEdge;
  const meta = mine ? wa.metaOut : wa.sub;
  // Who wrote it in the app, when it wasn't the person reading: the agent by its name, or a colleague.
  const author = m.sentByAgentId
    ? dir.nameOf({ type: "agent", id: m.sentByAgentId }) || w.chat.theAi
    : m.sentByUserId && m.sentByUserId !== me
      ? dir.nameOf({ type: "person", id: m.sentByUserId })
      : "";
  const sender = mine ? author || w.you : group ? m.senderName || showPhone(m.senderPhone) || w.unknown : title;
  const clock = formatClock(i18n.language, m.at);
  const reactions = m.reactions ?? [];
  const stamp = (
    <View style={styles.stamp} accessible accessibilityLabel={[clock, mine ? w.tick[m.status] : ""].join(" ")}>
      <RNText style={[styles.clock, { color: meta }]}>{clock}</RNText>
      {mine ? <WaTicks status={m.status} color={meta} read={wa.read} /> : null}
    </View>
  );
  const menu = () => onMenu(m);
  const pill = reactions.length > 0 ? <ReactionPill reactions={reactions} mine={mine} onPress={menu} /> : null;
  if (shape === "sticker") {
    return (
      <SwipeToReply onReply={() => onReply(m)} enabled={m.kind !== "deleted"}>
        <Pressable
          onLongPress={menu}
          delayLongPress={320}
          style={[styles.row, mine ? styles.rowMine : null, reactions.length > 0 ? styles.rowReacted : null]}
        >
          <StickerPicture message={m} accountId={accountId} />
          <View style={[styles.stickerStamp, { backgroundColor: wa.dayFill }]}>{stamp}</View>
          {pill}
        </Pressable>
      </SwipeToReply>
    );
  }
  const media = shape === "picture" || shape === "video" || shape === "album";
  const bare = media && !m.body && !m.quote;
  // Room for the time and ticks at the end of the last line, as WhatsApp leaves it: an invisible copy of them.
  const room = (
    <RNText style={styles.room} accessible={false}>
      {` ${clock}${mine ? "   " : ""}`}
    </RNText>
  );
  const whiteStamp = (
    <View style={styles.stamp}>
      <RNText style={[styles.clock, { color: "#FFFFFF" }]}>{clock}</RNText>
      {mine ? <WaTicks status={m.status} color="#FFFFFF" read={wa.green} /> : null}
    </View>
  );
  return (
    <SwipeToReply onReply={() => onReply(m)} enabled={m.kind !== "deleted"}>
      <Pressable
        onLongPress={menu}
        delayLongPress={320}
        accessibilityHint={w.reply.swipe}
        style={[
          styles.row,
          mine ? styles.rowMine : null,
          first ? styles.rowFirst : null,
          reactions.length > 0 ? styles.rowReacted : null,
        ]}
      >
        <View
          style={[
            styles.bubble,
            shape === "audio" ? styles.bubbleVoice : null,
            media ? styles.bubbleMedia : null,
            { backgroundColor: fill, borderColor: edge },
            first ? (mine ? styles.firstMine : styles.firstTheirs) : null,
          ]}
        >
          {first ? (
            <View
              style={[
                styles.tail,
                mine
                  ? { right: -TAIL, borderTopColor: fill, borderRightColor: "transparent", borderRightWidth: TAIL }
                  : { left: -TAIL, borderTopColor: fill, borderLeftColor: "transparent", borderLeftWidth: TAIL },
              ]}
            />
          ) : null}
          {group && !mine && first ? (
            <RNText numberOfLines={1} style={[styles.who, media ? styles.mediaPad : null, { color: wa.read }]}>
              {m.senderName || showPhone(m.senderPhone) || w.unknown}
            </RNText>
          ) : null}
          {mine && author ? (
            <RNText numberOfLines={1} style={[styles.by, media ? styles.mediaPad : null, { color: wa.byOut }]}>
              {w.sentBy(author)}
            </RNText>
          ) : null}
          {m.quote ? (
            <View style={media ? styles.mediaQuote : null}>
              <QuoteBlock quote={m.quote} other={title} onPress={() => onQuote(m.quote?.id as string)} />
            </View>
          ) : null}
          {row.type === "album" ? (
            <AlbumGrid messages={row.messages} accountId={accountId} onOpen={onOpen} onLongPress={onMenu} />
          ) : null}
          {shape === "picture" ? (
            <PictureBubble
              message={m}
              accountId={accountId}
              onOpen={() => onOpen(m.id)}
              onLongPress={menu}
              onGone={() => setGone(true)}
            />
          ) : null}
          {shape === "video" ? (
            <VideoBubble message={m} accountId={accountId} onOpen={() => onOpen(m.id)} onLongPress={menu} />
          ) : null}
          {shape === "audio" ? (
            <VoiceNote
              message={m}
              accountId={accountId}
              face={!mine && chat ? <WaPhoto id={chat.id} title={title} size={34} photo={photo} /> : null}
              stamp={stamp}
              who={sender}
            />
          ) : null}
          {shape === "row" ? <FileRow message={m} gone={gone} /> : null}
          {m.kind === "deleted" ? (
            <RNText style={[styles.words, styles.gone, { color: wa.sub }]}>
              {w.kind.deleted}
              {room}
            </RNText>
          ) : null}
          {m.body ? (
            <Words text={m.body} style={[styles.words, { color: wa.ink }, media ? styles.caption : null]}>
              {room}
            </Words>
          ) : shape === "row" ? (
            <RNText style={styles.words}>{room}</RNText>
          ) : null}
          {shape === "audio" ? null : (
            <View style={[styles.stampAt, bare ? [styles.stampOver, { backgroundColor: "rgba(10,10,10,0.5)" }] : null]}>
              {bare ? whiteStamp : stamp}
            </View>
          )}
        </View>
        {pill}
      </Pressable>
    </SwipeToReply>
  );
});

/** A sticker, loaded with the session; one WhatsApp no longer has turns into a row that says so. */
function StickerPicture({ message: m, accountId }: { message: WhatsAppMessage; accountId: string }) {
  const orgId = useOrgId();
  const w = useWhatsAppWords();
  const [gone, setGone] = useState(false);
  const source = useMemo(
    () => ownFile((base) => whatsappFileUrl(orgId, accountId, m.id, base)),
    [orgId, accountId, m.id],
  );
  if (gone) return <FileRow message={m} gone />;
  return (
    <Image
      source={source}
      recyclingKey={m.id}
      style={{ width: STICKER, height: STICKER }}
      contentFit="contain"
      accessibilityLabel={w.kind.sticker}
      onError={() => setGone(true)}
    />
  );
}

/** The green round button at the field's end: the mic, or send once there are words. */
function RoundButton({
  glyph,
  label,
  wa,
  onPress,
}: {
  glyph: "mic" | "send";
  label: string;
  wa: WaColors;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.round, { backgroundColor: wa.green, opacity: pressed ? 0.85 : 1 }]}
    >
      <WaGlyph name={glyph} size={21} weight={2} color={wa.onGreen} />
    </Pressable>
  );
}

/** Where the number's agent stands here, by its name, with the one action that changes it. */
function AgentStrip({
  chat,
  agentId,
  line,
  action,
  busy,
  onPress,
  wa,
}: {
  chat: WhatsAppChat;
  agentId: string | null;
  line: string;
  action: string;
  busy: boolean;
  onPress: () => void;
  wa: WaColors;
}) {
  return (
    <View
      style={[styles.strip, { backgroundColor: wa.bar, borderColor: wa.stripEdge }]}
      accessibilityLiveRegion="polite"
    >
      {agentId && chat.agent !== "person" ? <Face who={{ type: "agent", id: agentId }} size={20} live={false} /> : null}
      <RNText style={[styles.stripText, { color: wa.soft }]}>{line}</RNText>
      <Pressable
        onPress={onPress}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel={action}
        hitSlop={{ top: 7, bottom: 7 }}
        style={({ pressed }) => [
          styles.stripButton,
          { backgroundColor: wa.stripButton, opacity: busy ? 0.6 : pressed ? 0.85 : 1 },
        ]}
      >
        <RNText style={[styles.stripButtonText, { color: wa.stripButtonInk }]}>{action}</RNText>
      </Pressable>
    </View>
  );
}

/** Any other file: its kind's icon, its name, and where it opens. */
function FileRow({ message: m, gone = false }: { message: WhatsAppMessage; gone?: boolean }) {
  const w = useWhatsAppWords();
  const wa = useWa();
  const kind = m.kind in w.kind ? (m.kind as keyof WhatsAppWords["kind"]) : "other";
  const name = m.media?.fileName || w.kind[kind];
  return (
    <View style={[styles.file, { backgroundColor: m.fromMe ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.04)" }]}>
      <Icon name={KIND_ICONS[m.kind] ?? "message"} size={22} color={wa.soft} />
      <View style={styles.fileText}>
        <RNText numberOfLines={2} style={[styles.fileName, { color: wa.ink }]}>
          {name}
        </RNText>
        {m.media ? (
          <RNText style={[styles.fileSub, { color: m.fromMe ? wa.metaOut : wa.sub }]}>
            {gone ? w.fileGone : w.fileOnPhone}
          </RNText>
        ) : null}
      </View>
    </View>
  );
}

/**
 * A message's words with its addresses as WhatsApp shows them: blue, underlined, a tap opens them where the phone
 * opens such a thing (the browser, the app the address belongs to, the mail), a long press copies them. Words with
 * no address stay selectable; with one they aren't, as a selectable text takes the taps meant for its links on iOS.
 */
function Words({ text, style, children }: { text: string; style: StyleProp<TextStyle>; children: React.ReactNode }) {
  const wa = useWa();
  const w = useWhatsAppWords();
  const toast = useToast();
  const parts = useMemo(() => linkParts(text), [text]);
  const linked = parts.some((part) => part.href);
  return (
    <RNText selectable={!linked} style={style}>
      {parts.map((part, i) =>
        part.href ? (
          <RNText
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed text, by position
            key={i}
            accessibilityRole="link"
            onPress={() => void Linking.openURL(part.href as string).catch(() => undefined)}
            onLongPress={() => {
              haptics.light();
              void Clipboard.setStringAsync(part.text).then(() => toast({ title: w.chat.linkCopied, icon: "check" }));
            }}
            style={[styles.link, { color: wa.read }]}
          >
            {part.text}
          </RNText>
        ) : (
          part.text
        ),
      )}
      {children}
    </RNText>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingBottom: 9,
    borderBottomWidth: 1,
  },
  barText: { flex: 1, minWidth: 0 },
  barName: { fontFamily: WA_FONT.s, fontSize: 16, lineHeight: 20 },
  barSub: { fontFamily: WA_FONT.r, fontSize: 12.5, lineHeight: 16 },
  barButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  wait: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 },
  waitText: { fontFamily: WA_FONT.r, fontSize: 15, textAlign: "center" },
  list: { paddingHorizontal: 10, paddingVertical: 8 },
  day: {
    alignSelf: "center",
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 5,
    marginTop: 8,
    marginBottom: 6,
  },
  dayText: { fontFamily: WA_FONT.m, fontSize: 12.5 },
  older: { alignItems: "center", paddingVertical: 8 },
  row: { alignItems: "flex-start", marginTop: 3, paddingLeft: 6 },
  rowMine: { alignItems: "flex-end", paddingLeft: 0, paddingRight: 6 },
  rowFirst: { marginTop: 6 },
  rowReacted: { marginBottom: 16 },
  bubble: {
    maxWidth: "79%",
    paddingTop: 6,
    paddingBottom: 7,
    paddingLeft: 10,
    paddingRight: 9,
    borderRadius: RADIUS,
    borderWidth: 1,
  },
  bubbleVoice: { width: "80%", paddingTop: 4, paddingBottom: 6, paddingLeft: 6 },
  bubbleMedia: { padding: 3, paddingTop: 3, paddingBottom: 3, paddingLeft: 3, paddingRight: 3 },
  mediaPad: { paddingHorizontal: 6, paddingTop: 3 },
  mediaQuote: { marginBottom: 0 },
  firstMine: { borderTopRightRadius: 0 },
  firstTheirs: { borderTopLeftRadius: 0 },
  tail: { position: "absolute", top: 0, width: 0, height: 0, borderTopWidth: 9 },
  who: { fontFamily: WA_FONT.s, fontSize: 13, lineHeight: 18, marginBottom: 1 },
  by: { fontFamily: WA_FONT.s, fontSize: 12.5, lineHeight: 17, marginBottom: 2 },
  words: { fontFamily: WA_FONT.r, fontSize: 15.5, lineHeight: 21 },
  caption: { paddingHorizontal: 6, paddingTop: 5, paddingBottom: 3 },
  room: { fontFamily: WA_FONT.r, fontSize: 11.5, color: "transparent" },
  gone: { fontStyle: "italic" },
  link: { textDecorationLine: "underline" },
  pressed: { opacity: 0.85 },
  stampAt: { position: "absolute", right: 9, bottom: 5 },
  stampOver: { right: 8, bottom: 8, borderRadius: 8, paddingHorizontal: 5, paddingVertical: 1 },
  stamp: { flexDirection: "row", alignItems: "center", gap: 3 },
  stickerStamp: { borderRadius: 8, paddingHorizontal: 6, paddingVertical: 2, marginTop: 2 },
  clock: { fontFamily: WA_FONT.r, fontSize: 11.5, fontVariant: ["tabular-nums"] },
  file: { flexDirection: "row", alignItems: "center", gap: 10, padding: 8, borderRadius: 6, marginBottom: 2 },
  fileText: { flexShrink: 1, gap: 2 },
  fileName: { fontFamily: WA_FONT.m, fontSize: 14.5 },
  fileSub: { fontFamily: WA_FONT.r, fontSize: 12 },
  bottom: { paddingHorizontal: 8, paddingTop: 8, gap: 8 },
  strip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 44,
    paddingVertical: 6,
    paddingLeft: 12,
    paddingRight: 6,
    marginHorizontal: 2,
    borderRadius: 12,
    borderWidth: 1,
  },
  stripText: { flex: 1, fontFamily: WA_FONT.r, fontSize: 13.5, lineHeight: 18 },
  stripButton: { height: 32, paddingHorizontal: 12, borderRadius: 16, alignItems: "center", justifyContent: "center" },
  stripButtonText: { fontFamily: WA_FONT.s, fontSize: 13 },
  composer: { flexDirection: "row", alignItems: "flex-end", gap: 4 },
  side: { width: 40, height: 44, alignItems: "center", justifyContent: "center" },
  icon: { width: 36, height: 44, alignItems: "center", justifyContent: "center" },
  field: {
    flex: 1,
    minHeight: 42,
    borderRadius: 21,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 16,
    paddingRight: 6,
    gap: 6,
  },
  input: {
    flex: 1,
    fontFamily: WA_FONT.r,
    fontSize: 16,
    lineHeight: 21,
    maxHeight: 120,
    paddingTop: 10,
    paddingBottom: 10,
  },
  inField: { width: 34, height: 44, alignItems: "center", justifyContent: "center" },
  fieldText: { fontFamily: WA_FONT.r, fontSize: 16 },
  recClock: { fontVariant: ["tabular-nums"], marginRight: 6 },
  recWords: { flexShrink: 1 },
  holdField: { marginLeft: 2 },
  hintText: { fontFamily: WA_FONT.r, fontSize: 15 },
  round: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", marginLeft: 2 },
  offline: { fontFamily: WA_FONT.r, fontSize: 14, textAlign: "center", paddingVertical: 16 },
});
