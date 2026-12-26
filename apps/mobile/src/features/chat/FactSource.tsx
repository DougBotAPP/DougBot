import type { Message } from "@dougbot/client";
import { FactContext, type PickedFact, useFacts } from "@dougbot/client/lib/origins";
import { useFactDetail } from "@dougbot/client/lib/use-fact-detail";
import { type CitationProps, useMemorySource } from "@dougbot/client/lib/use-memory-source";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { openLink } from "@/lib/open-link";
import { Button, Icon, IconButton, type IconName, Text, useFieldText } from "@/ui";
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

const factDateFormats = new Map<string, Intl.DateTimeFormat>();

/** A memory's day in the reader's words ("1 de dezembro de 2026"), never the stored ISO date. */
function factDay(date: string, language: string) {
  const day = new Date(`${date}T12:00:00`);
  if (Number.isNaN(day.getTime())) return date;
  const key = language || "default";
  let fmt = factDateFormats.get(key);
  if (!fmt) {
    if (factDateFormats.size >= 16) factDateFormats.clear();
    fmt = new Intl.DateTimeFormat(language || undefined, { day: "numeric", month: "long", year: "numeric" });
    factDateFormats.set(key, fmt);
  }
  return fmt.format(day);
}

function Detail({ message, fact, close }: { message: Message; fact: PickedFact; close: () => void }) {
  const { t, i18n } = useTranslation();
  const colors = useColors();
  const orgId = useOrgId();
  const { chat, file, url, detail, kind, quote, page } = useFactDetail(orgId, message, fact);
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
        {fact.origin?.kind === "memory" && fact.origin.id && (
          <MemoryCitation
            key={message.id + fact.origin.id}
            orgId={orgId}
            messageId={message.id}
            memoryId={fact.origin.id}
            word={fact.text}
          />
        )}
      </View>
    </View>
  );
}

// Where it came from: a quiet plate under the answer, its kind first, the × beside it.
const styles = StyleSheet.create({
  editor: { borderWidth: 1, borderRadius: 10, padding: 10, minHeight: 84, maxHeight: 200, textAlignVertical: "top" },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 },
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

function MemoryCitation(props: CitationProps) {
  const { t } = useTranslation();
  const colors = useColors();
  const font = useFieldText("body");
  const { notice, quote, scope, status, pending, editor, suggest } = useMemorySource(props, t);
  if (notice)
    return (
      <Text variant="footnote" tone="muted">
        {notice}
      </Text>
    );
  return (
    <>
      <View style={[styles.quote, { borderLeftColor: colors.lineStrong }]}>
        <Text variant="footnote" tone="ink2" style={styles.italic}>
          {quote}
        </Text>
      </View>
      <Text variant="footnote" tone="muted">
        {scope}
      </Text>
      {suggest && (
        <View style={styles.actions}>
          <Button size="sm" variant="secondary" label={t("origin.suggest")} onPress={suggest} />
        </View>
      )}
      {editor && (
        <>
          <Text variant="footnote">{t("origin.newText")}</Text>
          <TextInput
            accessibilityLabel={t("origin.newText")}
            multiline
            maxLength={8000}
            style={[styles.editor, font, { color: colors.ink, borderColor: colors.lineStrong }]}
            value={editor.text}
            onChangeText={editor.change}
            editable={!editor.busy}
          />
        </>
      )}
      {status && <Text variant="subhead">{status}</Text>}
      {pending && (
        <Text variant="footnote" tone="ink2">
          {pending}
        </Text>
      )}
      {(editor || pending) && (
        <Text variant="footnote" tone="muted">
          {t("origin.approval")}
        </Text>
      )}
      {editor?.error && (
        <Text variant="footnote" tone="danger" accessibilityRole="alert">
          {editor.error}
        </Text>
      )}
      {editor && (
        <View style={styles.actions}>
          <Button
            size="sm"
            variant="primary"
            loading={editor.busy}
            disabled={editor.disabled}
            label={t("origin.review")}
            onPress={editor.submit}
          />
          <Button size="sm" variant="ghost" disabled={editor.busy} label={t("common.cancel")} onPress={editor.cancel} />
        </View>
      )}
    </>
  );
}
