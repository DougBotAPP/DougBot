import { memo, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, type ListRenderItemInfo, Platform, Pressable, StyleSheet, View } from "react-native";
import { Button, haptics, Icon, Text } from "@/ui";
import { usePane } from "@/ui/pane";
import { useColors } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { MONO } from "../shared/parts";
import { useSheet } from "../shared/SheetHost";
import { type Piece, passagePieces, pickedPassages } from "./passages";

const passageKey = (_piece: Piece, index: number) => String(index);

const PassageRow = memo(function PassageRow({
  piece,
  index,
  on,
  onToggle,
}: {
  piece: Piece;
  index: number;
  on: boolean;
  onToggle: (index: number) => void;
}) {
  const c = useColors();
  const onPress = useCallback(() => onToggle(index), [onToggle, index]);
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: on }}
      accessibilityLabel={piece.text}
      style={({ pressed }) => [
        styles.piece,
        index > 0 && piece.join === "\n\n" ? styles.block : null,
        { backgroundColor: on ? c.chip : pressed ? c.sunken : "transparent" },
      ]}
    >
      <View
        style={[styles.box, { borderColor: on ? c.ink : c.lineStrong, backgroundColor: on ? c.ink : "transparent" }]}
      >
        {on ? <Icon name="check" size={14} color={c.raised} /> : null}
      </View>
      <Text variant="body" tone={on ? "ink" : "ink2"} style={[styles.words, piece.code && styles.code]}>
        {`${piece.mark ?? ""}${piece.text}`}
      </Text>
    </Pressable>
  );
});

/**
 * "Citar trecho" on a message (docs/adr/doug-0232-quote-a-passage.md): its text in sentences, items and lines, each one
 * picked with a tap; the picked ones go into this conversation's field as quotes, where its caret is.
 */
export function PassageSheet({ body, onQuote }: { body: string; onQuote: (passages: string[]) => void }) {
  const { t } = useTranslation();
  const sheet = useSheet();
  const { height } = usePane();
  const pieces = useMemo(() => passagePieces(body), [body]);
  const [picked, setPicked] = useState<ReadonlySet<number>>(() => new Set(pieces.length === 1 ? [0] : []));
  const toggle = useCallback((i: number) => {
    haptics.selection();
    setPicked((now) => {
      const next = new Set(now);
      if (!next.delete(i)) next.add(i);
      return next;
    });
  }, []);
  const quote = useCallback(() => {
    const passages = pickedPassages(pieces, picked);
    // Once the sheet is gone: the keyboard comes up for the field, not for a sheet on its way out.
    sheet.close(() => onQuote(passages));
  }, [pieces, picked, sheet, onQuote]);
  const listStyle = useMemo(() => ({ maxHeight: height * 0.5 }), [height]);
  const renderPiece = useCallback(
    ({ item, index }: ListRenderItemInfo<Piece>) => (
      <PassageRow piece={item} index={index} on={picked.has(index)} onToggle={toggle} />
    ),
    [picked, toggle],
  );
  return (
    <>
      <SheetTitle title={t("channel.passage.title")} subtitle={t("channel.passage.hint")} />
      {/* A long message scrolls here, the button under it always in reach. */}
      <FlatList
        data={pieces}
        extraData={picked}
        keyExtractor={passageKey}
        renderItem={renderPiece}
        style={listStyle}
        nestedScrollEnabled
        showsVerticalScrollIndicator={false}
        initialNumToRender={16}
        maxToRenderPerBatch={12}
        windowSize={5}
        removeClippedSubviews={Platform.OS === "android"}
      />
      <Button variant="primary" wide label={t("channel.passage.quote")} disabled={picked.size === 0} onPress={quote} />
    </>
  );
}

const styles = StyleSheet.create({
  piece: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    minHeight: 44,
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderRadius: 12,
    marginBottom: 2,
  },
  block: { marginTop: 8 },
  box: {
    width: 20,
    height: 20,
    borderRadius: 6,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  words: { flex: 1 },
  code: { fontFamily: MONO, fontSize: 15 },
});
