import { useSendWhatsAppSticker, useWhatsAppStickers, whatsappFileUrl } from "@dougbot/client";
import { EMOJI_CATEGORIES, EMOJIS, type EmojiCategoryId } from "@dougbot/ui/emoji-data";
import { Image } from "expo-image";
import { useCallback, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, Text as RNText, StyleSheet, View } from "react-native";
import { useToast } from "@/ui";
import { usePane } from "@/ui/pane";
import { useOrgId } from "../shared/hooks";
import { ownFile, useWhatsAppSay } from "./logic";
import { useWa, WA_FONT, WaGlyph } from "./look";
import { useWhatsAppWords } from "./words";

const CELL = 76;
const STICKER_GAP = 4;
const STICKER_ROW_H = CELL + STICKER_GAP;
const EMOJI_COLS = 8;
const PANEL_H = 280;
/** The tab last open, kept while the app runs: WhatsApp opens the panel where it was. */
let lastTab: "emoji" | "stickers" = "emoji";

type EmojiItem = (typeof EMOJIS)[number];

/** Emojis pre-grouped once by category so tab taps never filter the whole catalog. */
const EMOJIS_BY_CATEGORY = new Map<EmojiCategoryId, readonly EmojiItem[]>(
  EMOJI_CATEGORIES.map((id) => [id, EMOJIS.filter((e) => e.category === id)]),
);

/** Each category's first emoji, the tab that jumps to it. */
const CATEGORY_MARKS: Record<EmojiCategoryId, string> = Object.fromEntries(
  EMOJI_CATEGORIES.map((id) => [id, EMOJIS_BY_CATEGORY.get(id)?.[0]?.emoji ?? "🙂"]),
) as Record<EmojiCategoryId, string>;

/**
 * What opens from the smiley under the field, as in WhatsApp: the emoji (a tap writes one in the field, ⌫ erases the
 * last) and the number's stickers (the latest it sent or received, `…/whatsapp/accounts/{id}/stickers`; a tap sends one).
 */
export function ExpressionPanel({
  accountId,
  chatId,
  onEmoji,
  onErase,
  onSent,
  stickersAllowed = true,
}: {
  accountId: string;
  chatId: string;
  onEmoji: (emoji: string) => void;
  onErase: () => void;
  onSent: () => void;
  stickersAllowed?: boolean;
}) {
  const wa = useWa();
  const w = useWhatsAppWords();
  const [tab, setTab] = useState(lastTab);
  const activeTab = stickersAllowed ? tab : "emoji";
  const tabs = stickersAllowed ? (["emoji", "stickers"] as const) : (["emoji"] as const);
  const pick = (next: typeof tab) => {
    lastTab = next;
    setTab(next);
  };
  return (
    <View style={[styles.panel, { borderTopColor: wa.line }]}>
      <View style={styles.tabs} accessibilityRole="tablist">
        {tabs.map((id) => (
          <Pressable
            key={id}
            onPress={() => pick(id)}
            accessibilityRole="tab"
            accessibilityState={{ selected: activeTab === id }}
            hitSlop={{ top: 6, bottom: 6 }}
            style={[styles.tab, activeTab === id ? { backgroundColor: wa.field } : null]}
          >
            <RNText style={[styles.tabText, { color: activeTab === id ? wa.ink : wa.sub }]}>
              {id === "emoji" ? w.chat.emoji : w.chat.stickers}
            </RNText>
          </Pressable>
        ))}
        <View style={styles.grow} />
        {activeTab === "emoji" ? (
          <Pressable
            onPress={onErase}
            onLongPress={onErase}
            accessibilityRole="button"
            accessibilityLabel={w.chat.erase}
            hitSlop={8}
            style={styles.erase}
          >
            <WaGlyph name="erase" size={22} color={wa.soft} />
          </Pressable>
        ) : null}
      </View>
      {activeTab === "emoji" ? (
        <EmojiGrid onEmoji={onEmoji} />
      ) : (
        <Stickers accountId={accountId} chatId={chatId} onSent={onSent} />
      )}
    </View>
  );
}

function EmojiGrid({ onEmoji }: { onEmoji: (emoji: string) => void }) {
  const wa = useWa();
  const { width } = usePane();
  const size = Math.floor((width - 16) / EMOJI_COLS);
  const [category, setCategory] = useState<EmojiCategoryId>(EMOJI_CATEGORIES[0] ?? "smileys");
  const listRef = useRef<FlatList<EmojiItem>>(null);
  const list = EMOJIS_BY_CATEGORY.get(category) ?? [];
  const keyExtractor = useCallback((e: EmojiItem) => e.emoji, []);
  const getItemLayout = useCallback(
    (_: ArrayLike<EmojiItem> | null | undefined, index: number) => ({
      length: size,
      offset: size * index,
      index,
    }),
    [size],
  );
  const renderItem = useCallback(
    ({ item }: { item: EmojiItem }) => (
      <Pressable
        onPress={() => onEmoji(item.emoji)}
        accessibilityRole="button"
        accessibilityLabel={item.name}
        style={({ pressed }) => [
          { width: size, height: size },
          styles.emojiCell,
          pressed ? { backgroundColor: wa.field } : null,
        ]}
      >
        <RNText style={styles.emoji}>{item.emoji}</RNText>
      </Pressable>
    ),
    [onEmoji, size, wa.field],
  );
  const pickCategory = (id: EmojiCategoryId) => {
    setCategory(id);
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  };
  return (
    <View style={styles.grow}>
      <FlatList
        ref={listRef}
        data={list}
        numColumns={EMOJI_COLS}
        keyExtractor={keyExtractor}
        getItemLayout={getItemLayout}
        renderItem={renderItem}
        initialNumToRender={6}
        maxToRenderPerBatch={8}
        windowSize={3}
        keyboardShouldPersistTaps="always"
        contentContainerStyle={styles.emojiGrid}
      />
      <View style={[styles.categories, { borderTopColor: wa.line }]}>
        {EMOJI_CATEGORIES.map((id) => (
          <Pressable
            key={id}
            onPress={() => pickCategory(id)}
            accessibilityRole="tab"
            accessibilityState={{ selected: id === category }}
            accessibilityLabel={id}
            style={[styles.category, id === category ? { backgroundColor: wa.field } : null]}
          >
            <RNText style={[styles.categoryMark, id === category ? null : styles.categoryOff]}>
              {CATEGORY_MARKS[id]}
            </RNText>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

function Stickers({ accountId, chatId, onSent }: { accountId: string; chatId: string; onSent: () => void }) {
  const orgId = useOrgId();
  const wa = useWa();
  const w = useWhatsAppWords();
  const toast = useToast();
  const say = useWhatsAppSay();
  const { width } = usePane();
  const stickers = useWhatsAppStickers(orgId, accountId, true);
  const send = useSendWhatsAppSticker(orgId, accountId);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const list = stickers.data?.stickers ?? [];
  const cols = Math.max(1, Math.floor((width - 16 + STICKER_GAP) / STICKER_ROW_H));
  const keyExtractor = useCallback((s: (typeof list)[number]) => s.messageId, []);
  const getItemLayout = useCallback(
    (_: ArrayLike<(typeof list)[number]> | null | undefined, index: number) => ({
      length: STICKER_ROW_H,
      offset: STICKER_ROW_H * index,
      index,
    }),
    [],
  );
  const renderItem = useCallback(
    ({ item: sticker }: { item: (typeof list)[number] }) => (
      <Pressable
        onPress={() => {
          setSendingId(sticker.messageId);
          send.mutate(
            { chatId, messageId: sticker.messageId },
            {
              onSuccess: onSent,
              onError: (e) => toast({ title: say(e), icon: "x" }),
              onSettled: () => setSendingId(null),
            },
          );
        }}
        disabled={send.isPending}
        accessibilityRole="button"
        accessibilityLabel={w.kind.sticker}
        accessibilityState={{ busy: sendingId === sticker.messageId }}
        style={({ pressed }) => [styles.cell, pressed ? { backgroundColor: wa.field } : null]}
      >
        <Image
          source={ownFile((base) => whatsappFileUrl(orgId, accountId, sticker.messageId, base))}
          style={[styles.sticker, sendingId === sticker.messageId ? styles.sendingSticker : null]}
          contentFit="contain"
        />
        {sendingId === sticker.messageId ? <ActivityIndicator color={wa.green} style={styles.spin} /> : null}
      </Pressable>
    ),
    [orgId, accountId, chatId, onSent, send, sendingId, say, toast, w.kind.sticker, wa.field, wa.green],
  );
  if (stickers.isPending) return <ActivityIndicator color={wa.sub} style={styles.wait} />;
  if (list.length === 0) return <RNText style={[styles.none, { color: wa.sub }]}>{w.chat.stickersNone}</RNText>;
  return (
    <FlatList
      key={`stickers-${cols}`}
      data={list}
      numColumns={cols}
      keyExtractor={keyExtractor}
      getItemLayout={getItemLayout}
      renderItem={renderItem}
      extraData={sendingId}
      initialNumToRender={4}
      maxToRenderPerBatch={6}
      windowSize={3}
      columnWrapperStyle={cols > 1 ? styles.stickerRow : undefined}
      contentContainerStyle={styles.grid}
      keyboardShouldPersistTaps="handled"
    />
  );
}

const styles = StyleSheet.create({
  panel: { height: PANEL_H, borderTopWidth: StyleSheet.hairlineWidth, marginHorizontal: -8 },
  tabs: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8 },
  tab: { height: 32, paddingHorizontal: 12, borderRadius: 16, justifyContent: "center" },
  tabText: { fontFamily: WA_FONT.s, fontSize: 14 },
  grow: { flex: 1 },
  erase: { width: 40, height: 32, alignItems: "center", justifyContent: "center" },
  emojiGrid: { paddingHorizontal: 8 },
  emojiCell: { alignItems: "center", justifyContent: "center", borderRadius: 8 },
  emoji: { fontSize: 28 },
  categories: {
    flexDirection: "row",
    justifyContent: "space-around",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  category: { width: 36, height: 32, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  categoryMark: { fontSize: 18 },
  categoryOff: { opacity: 0.55 },
  wait: { marginTop: 32 },
  none: { fontFamily: WA_FONT.r, fontSize: 14, textAlign: "center", paddingTop: 32, paddingHorizontal: 24 },
  grid: { padding: 8, paddingBottom: 4 },
  stickerRow: { gap: STICKER_GAP },
  cell: {
    width: CELL,
    height: CELL,
    marginBottom: STICKER_GAP,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  sticker: { width: CELL - 12, height: CELL - 12 },
  sendingSticker: { opacity: 0.4 },
  spin: { position: "absolute" },
});
