import type { SheetPiece } from "@dougbot/ui/blocks/card-sheet";
import { useMemo } from "react";
import { StyleSheet, View } from "react-native";
import { useTheme } from "@/ui/theme";
import { MessageText } from "../chat/MessageText";
import { useDirectory } from "../shared/hooks";
import { Copy, Part, pieceTones, type Values } from "./SpecBlock";

/** A card's work only reads: nothing on it is a vote, a pick or an edit of the block it came from. */
const STILL: Values = { state: {}, changes: {}, rev: 0, loaded: true, set: () => {}, draw: async () => undefined };

/**
 * The work in a card's description, drawn with the very pieces the conversation drew it with (as `CardSheet` on the
 * web, docs/adr/doug-0200-the-card-looks-like-the-chat.md). The first agent among `members` gives its marks their
 * colour.
 */
export function CardSheet({ pieces, members }: { pieces: readonly SheetPiece[]; members: readonly string[] }) {
  const { scheme } = useTheme();
  const dir = useDirectory();
  const tones = pieceTones(members.map((id) => dir.agentById.get(id)).find(Boolean), scheme);
  const { mark, markInk } = tones;
  const look = useMemo(
    () => ({
      accent: mark,
      accentInk: markInk,
      say: () => {},
      said: new Set<string>(),
      busy: false,
      agentName: "",
      act: () => {},
      acting: false,
      open: () => {},
    }),
    [mark, markInk],
  );
  return (
    <Copy.Provider value={look}>
      <View style={styles.sheet}>
        {pieces.map((p) =>
          "part" in p ? (
            <Part key={p.key} part={p.part} values={STILL} accent={tones.accent} />
          ) : (
            <MessageText key={p.key} body={p.source} />
          ),
        )}
      </View>
    </Copy.Provider>
  );
}

const styles = StyleSheet.create({ sheet: { gap: 16 } });
