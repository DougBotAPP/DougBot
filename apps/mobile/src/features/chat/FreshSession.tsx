import { Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { useTheme } from "@/ui";
import { DougLogo } from "@/ui/DougLogo";
import { glassInk } from "@/ui/glass-look";

/**
 * A new session's empty screen (the pencil, docs/adr/doug-0056-redesign-vidro-celular.md): nothing but the composer
 * under it. In the Doug's own conversation, his logo, faint, in the middle; nowhere a greeting, a checklist or a
 * ready-made ask. At the top, one quiet line with who started it (`startedLine`, docs/adr/doug-0056-conversation-sessions.md):
 * in a channel the pencil empties everyone's screen.
 */
export function FreshSession({
  doug,
  bottomInset,
  topInset = 0,
  startedLine = null,
}: {
  doug: boolean;
  bottomInset: number;
  topInset?: number;
  startedLine?: string | null;
}) {
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  return (
    <View style={[styles.fill, { paddingBottom: bottomInset }]} pointerEvents="none">
      {startedLine ? (
        <RNText numberOfLines={1} style={[styles.started, { top: topInset + 12, color: ink.ink3 }]}>
          {startedLine}
        </RNText>
      ) : null}
      {doug ? (
        <View style={styles.faint}>
          <DougLogo size={72} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, alignItems: "center", justifyContent: "center" },
  faint: { opacity: 0.16 },
  started: {
    position: "absolute",
    left: 24,
    right: 24,
    textAlign: "center",
    fontFamily: DB_FONTES.texto500,
    fontSize: 12.5,
    lineHeight: 17,
  },
});
