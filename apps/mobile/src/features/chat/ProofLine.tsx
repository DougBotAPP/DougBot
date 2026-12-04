import type { Message } from "@dougbot/client";
import { calmProofOf, type ProofItem, type ProofKind, proofLine, proofOf } from "@dougbot/client/lib/proof";
import { calmChat } from "@dougbot/client/lib/simple-mode";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { openLink } from "@/lib/open-link";
import { useOrgMaybe } from "@/providers/org";
import { Icon, type IconName, Text } from "@/ui";
import { router } from "@/ui/navigation";
import { useColors } from "../shared/hooks";

const ICONS: Record<ProofKind, IconName> = {
  file: "file",
  image: "image",
  task: "issue",
  link: "link",
  action: "send",
};

/**
 * Proof on delivery (docs/adr/doug-0040-proof-on-delivery.md) on the phone: under an agent's reply, one quiet line of
 * what its run really delivered, each opening what it names (a file's screen, the task, the page in the browser). The
 * first few, then "+N", which shows the rest. The web's `ProofLine`, with the same rules (`proofOf`, `proofLine`).
 * `style`: its place inside another line (the folded work's, `WorkDetails`). In calm chat
 * (docs/adr/doug-0046-conversation-without-technique.md, addendum 2026-12-04) only files, pictures and pages.
 */
export function ProofLine({ message, style }: { message: Message; style?: StyleProp<ViewStyle> }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const calm = calmChat(useOrgMaybe()?.org);
  const items = (calm ? calmProofOf : proofOf)(message.meta);
  if (message.author.type !== "agent" || items.length === 0) return null;
  const { shown, more } = proofLine(items, open);
  return (
    <View style={[styles.line, open && styles.open, style]} accessibilityLabel={t("deliveryProof.group")}>
      {shown.map((item) => (
        <Chip key={`${item.kind}:${item.ref ?? item.label}`} item={item} />
      ))}
      {more > 0 ? (
        <Pressable
          onPress={() => setOpen(true)}
          accessibilityRole="button"
          accessibilityLabel={t("deliveryProof.showAll")}
          hitSlop={HIT}
          style={({ pressed }) => [styles.chip, pressed && styles.pressed]}
        >
          <Text variant="caption" tone="faint" style={styles.tabular}>
            +{more}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** Words this short never shrink in the line. */
const SHORT = 12;

/** Up and down to the 44 a finger needs; the chips stay a footnote's height. */
const HIT = { top: 10, bottom: 10 };

function Chip({ item }: { item: ProofItem }) {
  const { t } = useTranslation();
  const c = useColors();
  const label = item.kind === "image" ? item.label || t("deliveryProof.screenshot") : item.label;
  const ref = item.ref;
  const go =
    (item.kind === "file" || item.kind === "image") && ref
      ? () => router.push({ pathname: "/file/[id]", params: { id: ref } })
      : item.kind === "task" && ref
        ? () => router.push(`/issues/${ref}`)
        : item.kind === "link" && ref
          ? () => openLink(ref)
          : null;
  const inner = (
    <>
      <Icon name={ICONS[item.kind]} size={13} color={c.faint} />
      <Text variant="caption" tone="faint" style={styles.label} numberOfLines={1}>
        {label}
      </Text>
    </>
  );
  // A short one ("#42", "Print") keeps its words whole: only long names give way when the line is narrow.
  const short = label.length <= SHORT && styles.short;
  if (!go) return <View style={[styles.chip, short]}>{inner}</View>;
  return (
    <Pressable
      onPress={go}
      accessibilityRole={item.kind === "link" ? "link" : "button"}
      accessibilityLabel={label}
      hitSlop={HIT}
      style={({ pressed }) => [styles.chip, short, pressed && styles.pressed]}
    >
      {inner}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "center", columnGap: 12, rowGap: 4, marginTop: 8, overflow: "hidden" },
  open: { flexWrap: "wrap" },
  chip: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 24, flexShrink: 1, maxWidth: 200 },
  short: { flexShrink: 0 },
  label: { flexShrink: 1 },
  tabular: { fontVariant: ["tabular-nums"] },
  pressed: { opacity: 0.6 },
});
