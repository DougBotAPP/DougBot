import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { Button, GroupedHeader, GroupedList, Sheet, Text, useFieldText } from "@/ui";
import { LimeInput } from "@/ui/LimeInput";
import { useColors } from "../shared/hooks";
import { NEVER_ASK_REASON_MAX } from "./never-ask";

export { needsNeverAskReason } from "./never-ask";

type Pending = { done: (reason: string | null) => void };

let present: ((ask: Pending) => void) | null = null;

/**
 * "Nunca perguntar"'s written reason, asked as the web's `ApprovalsLevelDialog` does (ADR doug-0152).
 * Asks why an agent (or every agent) may act without asking, in the app's sheet after the level's picker: resolves
 * with the reason written (trimmed), or null when the person cancels. Null at once when no host is mounted.
 */
export function askNeverAskReason(): Promise<string | null> {
  return new Promise((resolve) => {
    if (!present) {
      resolve(null);
      return;
    }
    present({ done: resolve });
  });
}

/** The host of `askNeverAskReason`, mounted once at the app's root beside the picker's. Mounts Sheet only when opened. */
export function NeverAskReasonHost() {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(false);
  const [session, setSession] = useState(0);
  const current = useRef<Pending | null>(null);

  useEffect(() => {
    present = (next) => {
      current.current?.done(null);
      current.current = next;
      setSession((n) => n + 1);
      setShown(true);
      setOpen(true);
    };
    return () => {
      present = null;
    };
  }, []);

  const finish = useCallback((reason: string | null) => {
    const pending = current.current;
    current.current = null;
    pending?.done(reason);
    setOpen(false);
  }, []);

  const hide = useCallback(() => {
    if (!current.current) setShown(false);
  }, []);

  if (!shown) return null;
  return <NeverAskReasonSheet key={session} open={open} onFinish={finish} onGone={hide} />;
}

const NeverAskReasonSheet = memo(function NeverAskReasonSheet({
  open,
  onFinish,
  onGone,
}: {
  open: boolean;
  onFinish: (reason: string | null) => void;
  onGone: () => void;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const words = useFieldText("body");
  const [why, setWhy] = useState("");
  const reason = why.trim();
  const title = t("approvalsLevel.never.title");
  const label = t("aiGov.neverAsk.reason");

  const bar = (
    <View style={styles.bar}>
      <Pressable
        onPress={() => onFinish(null)}
        accessibilityRole="button"
        hitSlop={10}
        style={({ pressed }) => [styles.cancel, pressed && styles.pressed]}
      >
        <Text variant="body" tone="ink2" numberOfLines={1}>
          {t("mobile.common.cancel")}
        </Text>
      </Pressable>
      <Text variant="title" style={styles.title} accessibilityRole="header" numberOfLines={1}>
        {title}
      </Text>
      <View style={styles.side} />
    </View>
  );

  return (
    <Sheet open={open} onClose={() => onFinish(null)} onGone={onGone} header={bar} solid>
      <View style={styles.body}>
        <View>
          <GroupedHeader hint={{ name: t("common.about", { label }), text: t("aiGov.neverAsk.reasonHint") }}>
            {label}
          </GroupedHeader>
          <GroupedList>
            <LimeInput
              value={why}
              onChangeText={setWhy}
              multiline
              autoFocus
              maxLength={NEVER_ASK_REASON_MAX}
              placeholder={t("aiGov.neverAsk.reasonPlaceholder")}
              placeholderTextColor={c.faint}
              accessibilityLabel={label}
              style={[styles.input, words, { color: c.ink }]}
            />
          </GroupedList>
        </View>
        <Button
          variant="primary"
          wide
          label={t("aiGov.neverAsk.save")}
          disabled={!reason}
          onPress={() => {
            if (reason) onFinish(reason);
          }}
        />
      </View>
    </Sheet>
  );
});

const styles = StyleSheet.create({
  // The sheet's bar, as the picker's: Cancelar at the left, the title centered, 44 tall under the grabber.
  bar: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44, paddingHorizontal: 16 },
  cancel: { minWidth: 72, minHeight: 44, justifyContent: "center" },
  title: { flex: 1, textAlign: "center" },
  side: { minWidth: 72 },
  pressed: { opacity: 0.6 },
  body: { gap: 16, paddingBottom: 16 },
  input: { minHeight: 120, paddingHorizontal: 16, paddingVertical: 12, textAlignVertical: "top" },
});
