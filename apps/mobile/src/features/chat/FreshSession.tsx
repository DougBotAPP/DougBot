import { StyleSheet, View } from "react-native";
import { DougLogo } from "@/ui/DougLogo";

/**
 * A new session's empty screen (the pencil, docs/adr/doug-0056-redesign-vidro-celular.md): nothing but the composer
 * under it. In the Doug's own conversation, his logo, faint, in the middle; nowhere a greeting, a checklist or a
 * ready-made ask.
 */
export function FreshSession({ doug, bottomInset }: { doug: boolean; bottomInset: number }) {
  return (
    <View style={[styles.fill, { paddingBottom: bottomInset }]} pointerEvents="none">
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
});
