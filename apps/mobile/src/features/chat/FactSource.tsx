import type { Message } from "@dougbot/client";
import { FactContext, type PickedFact, useFacts } from "@dougbot/client/lib/origins";
import { useFactDetail } from "@dougbot/client/lib/use-fact-detail";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { openLink } from "@/lib/open-link";
import { Icon, IconButton, type IconName, Text } from "@/ui";
import { useColors, useOrgId } from "../shared/hooks";
import { FileRefText } from "./FileRefText";
import { MessageRefText } from "./MessageRefText";

export function FactSource({ message, children }: { message: Message; children: ReactNode }) {
  const { reader, chosen, close } = useFacts(message);
  if (!reader) return children;
  return (
    <>
      <FactContext.Provider value={reader}>{children}</FactContext.Provider>
      {chosen && <Detail message={message} fact={chosen} close={close} />}
    </>
  );
}

/** One glyph per kind of source, so where a fact came from reads before its words (the web's own list). */
const KIND_ICON: Record<string, IconName> = {
  chat: "message",
  document: "doc",
  web: "globe",
  integration: "plug",
  memory: "book",
  inference: "sparkle",
  unknown: "help",
};

/** A memory's day in the reader's words ("1 de dezembro de 2026"), never the stored ISO date. */
function factDay(date: string, language: string) {
  const day = new Date(`${date}T12:00:00`);
  return Number.isNaN(day.getTime())
    ? date
    : day.toLocaleDateString(language, { day: "numeric", month: "long", year: "numeric" });
}

function Detail({ message, fact, close }: { message: Message; fact: PickedFact; close: () => void }) {
  const { t, i18n } = useTranslation();
  const colors = useColors();
  const { chat, file, url, detail, kind, quote, page } = useFactDetail(useOrgId(), message, fact);
  const shown = kind === "memory" && detail ? factDay(detail, i18n.language) : detail;
  const plain = kind === "unknown" || kind === "inference";
  return (
    <View
      style={[styles.plate, { backgroundColor: colors.plateSoft, borderColor: colors.line }]}
      accessibilityLiveRegion="polite"
    >
      <View style={styles.head}>
        <Icon name={KIND_ICON[kind] ?? "help"} size={16} color={colors.muted} />
        <Text variant="footnote" tone={plain ? "ink2" : "ink"} style={styles.kind}>
          {t(`origin.${kind}`)}
        </Text>
        <IconButton small icon="x" label={t("common.close")} onPress={close} />
      </View>
      <View style={styles.body}>
        {url ? (
          <Pressable
            accessibilityRole="link"
            onPress={() => openLink(url)}
            style={({ pressed }) => [styles.link, pressed && styles.pressed]}
          >
            <Text variant="footnote" style={[styles.grow, { color: colors.greenText }]}>
              {shown}
            </Text>
            <Icon name="out" size={14} color={colors.muted} />
          </Pressable>
        ) : shown ? (
          <Text variant="footnote" tone="ink2">
            {shown}
          </Text>
        ) : null}
        {chat && (
          <Text variant="footnote">
            <MessageRefText link={chat} />
          </Text>
        )}
        {file && (
          <Text variant="footnote">
            <FileRefText link={file} />
          </Text>
        )}
        {page ? (
          <Text variant="footnote" tone="muted">
            {t("origin.page", { page })}
          </Text>
        ) : null}
        {quote ? (
          <View style={[styles.quote, { borderLeftColor: colors.lineStrong }]}>
            <Text variant="footnote" tone="ink2" style={styles.italic}>
              {quote}
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

// Where it came from: a quiet plate under the answer, its kind first, the × beside it.
const styles = StyleSheet.create({
  plate: {
    gap: 8,
    marginVertical: 8,
    paddingLeft: 12,
    paddingRight: 4,
    paddingTop: 4,
    paddingBottom: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  head: { flexDirection: "row", alignItems: "center", gap: 8 },
  kind: { flex: 1, minWidth: 0, fontWeight: "600" },
  body: { gap: 8, paddingRight: 8 },
  link: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 32 },
  grow: { flexShrink: 1 },
  pressed: { opacity: 0.6 },
  quote: { paddingLeft: 12, borderLeftWidth: 2 },
  italic: { fontStyle: "italic" },
});
