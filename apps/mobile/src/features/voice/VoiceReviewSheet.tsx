import {
  resetVoiceReview,
  setVoiceReviewValue,
  type VoiceReviewDraft,
  type VoiceReviewResult,
  type VoiceReviewSend,
  voiceFactKey,
  voiceReviewDraft,
  voiceReviewFieldState,
  voiceReviewParts,
  voiceReviewResult,
} from "@dougbot/client/lib/voice-review";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet, TextInput, View } from "react-native";
import { Button, Icon, Sheet, Text } from "@/ui";
import { useColors } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { ActionList, tapHaptic } from "../shared/parts";

export type VoiceReviewOutcome =
  | { send: "audio"; result: VoiceReviewResult }
  | { send: "text"; result: VoiceReviewResult }
  | { send: "asRecorded" };

interface VoiceReviewSheetProps {
  open: boolean;
  /** "Só o texto corrigido" is offered (the conversation can take a typed message). */
  allowText?: boolean;
  /** Reads the take's words (the server's dictation); rejected when it couldn't. */
  read: () => Promise<string>;
  onDone: (outcome: VoiceReviewOutcome) => void;
  /** Slid away: the take stays in the field, to send or delete there. */
  onClose: () => void;
  /** "Apagar áudio": the take is thrown away. */
  onDiscard: () => void;
}

/**
 * The voice eraser on the phone (ADR 0100, addendum 2026-12-15), the web's `VoiceReview` in a sheet: the take's words
 * read back (`voice.dictate`), each fact a field (names, prices, dates, quantities, times), the rest as said. It goes as
 * the audio with the corrected words as its text, or as the corrected text alone; nothing is recorded again and no
 * voice is made.
 */
export function VoiceReviewSheet(props: VoiceReviewSheetProps) {
  const [mounted, setMounted] = useState(props.open);
  useEffect(() => {
    if (props.open) setMounted(true);
  }, [props.open]);
  if (!props.open && !mounted) return null;
  return <VoiceReviewSheetBody {...props} onGone={() => setMounted(false)} />;
}

function VoiceReviewSheetBody({
  open,
  allowText = true,
  read,
  onDone,
  onClose,
  onDiscard,
  onGone,
}: VoiceReviewSheetProps & { onGone: () => void }) {
  const { t } = useTranslation();
  const c = useColors();
  const [state, setState] = useState<"reading" | "failed" | "ready">("reading");
  const [draft, setDraft] = useState<VoiceReviewDraft | null>(null);
  const [send, setSend] = useState<VoiceReviewSend>("audio");
  const [attempt, setAttempt] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: read once per opening and per "Tentar de novo"
  useEffect(() => {
    if (!open) return;
    let live = true;
    setState("reading");
    setSend("audio");
    read()
      .then((text) => {
        if (!live) return;
        setDraft(voiceReviewDraft(text));
        setState("ready");
      })
      .catch(() => {
        if (live) setState("failed");
      });
    return () => {
      live = false;
    };
  }, [open, attempt]);

  const outcome = draft ? voiceReviewResult(draft) : null;
  const ok = outcome?.ok ? outcome.result : null;
  const nothing = state === "ready" && draft !== null && !draft.said;
  const changes = ok?.changes ?? [];

  return (
    <Sheet open={open} onClose={onClose} onGone={onGone} solid>
      <SheetTitle title={t("voiceReview.title")} subtitle={t("voiceReview.intro")} />
      {state === "reading" ? (
        <View style={styles.state} accessibilityLiveRegion="polite">
          <ActivityIndicator color={c.muted} />
          <Text variant="subhead" tone="muted">
            {t("voiceReview.reading")}
          </Text>
        </View>
      ) : null}
      {state === "failed" ? (
        <View style={styles.state}>
          <Text variant="subhead" tone="ink2" style={styles.grow}>
            {t("voiceReview.failed")}
          </Text>
          <Button
            variant="secondary"
            size="sm"
            label={t("voiceReview.retry")}
            onPress={() => setAttempt((n) => n + 1)}
          />
        </View>
      ) : null}
      {nothing ? (
        <Text variant="subhead" tone="muted" style={styles.state}>
          {t("voiceReview.nothingHeard")}
        </Text>
      ) : null}
      {state === "ready" && draft?.said ? (
        <View style={styles.ready}>
          <Words draft={draft} onChange={setDraft} />
          {draft.facts.length === 0 ? (
            <Text variant="footnote" tone="muted">
              {t("voiceReview.noFacts")}
            </Text>
          ) : changes.length > 0 ? (
            <View style={styles.changes} accessibilityLiveRegion="polite">
              <Text variant="footnote" tone="muted" style={styles.grow}>
                {`${t("voiceReview.changes")}: ${changes.map((x) => `${x.from} → ${x.to}`).join(" · ")}`}
              </Text>
              <Button
                variant="text"
                size="sm"
                label={t("voiceReview.undo")}
                onPress={() => setDraft(resetVoiceReview(draft))}
              />
            </View>
          ) : null}
          <ActionList
            items={(allowText ? (["audio", "text"] as const) : (["audio"] as const)).map((way) => ({
              key: way,
              icon: way === "audio" ? ("waveform" as const) : ("text" as const),
              label: t(way === "audio" ? "voiceReview.asAudio" : "voiceReview.asText"),
              hint: t(way === "audio" ? "voiceReview.asAudioHint" : "voiceReview.asTextHint"),
              trailing: send === way ? <Icon name="check" size={18} color={c.greenText} /> : null,
              onPress: () => {
                tapHaptic();
                setSend(way);
              },
            }))}
          />
        </View>
      ) : null}
      <View style={styles.foot}>
        {state === "failed" || nothing ? (
          <Button
            variant="primary"
            wide
            label={t("voiceReview.sendAsRecorded")}
            onPress={() => onDone({ send: "asRecorded" })}
          />
        ) : (
          <Button
            variant="primary"
            wide
            label={send === "text" ? t("voiceReview.sendText") : t("voiceReview.sendAudio")}
            disabled={state !== "ready" || !ok}
            onPress={() => {
              if (ok) onDone({ send, result: ok });
            }}
          />
        )}
        <Button variant="text" wide label={t("voiceReview.discard")} onPress={onDiscard} />
      </View>
    </Sheet>
  );
}

/** The words as said, wrapped, with a field on each fact; a changed one shows what was said under it. */
function Words({ draft, onChange }: { draft: VoiceReviewDraft; onChange: (d: VoiceReviewDraft) => void }) {
  const { t } = useTranslation();
  const c = useColors();
  return (
    <View style={[styles.words, { backgroundColor: c.sunken, borderColor: c.line }]}>
      {voiceReviewParts(draft).flatMap((part) => {
        if ("text" in part) {
          // Word by word, so the fields wrap with the line as text would; each keyed by where it starts.
          return [...part.text.matchAll(/\S+/g)].map((w) => (
            <Text key={`${part.key}:${w.index}`} variant="body" tone="ink" style={styles.word}>
              {w[0]}
            </Text>
          ));
        }
        const fact = draft.facts[part.fact];
        if (!fact) return [];
        const value = draft.values[part.fact] ?? "";
        const state = voiceReviewFieldState(draft, part.fact);
        const kind = t(voiceFactKey(fact.kind));
        const edge = state === "fixed" ? c.greenText : state === "empty" ? c.danger : c.lineStrong;
        return [
          <View key={part.key} style={styles.fact}>
            <TextInput
              value={value}
              onChangeText={(v) => onChange(setVoiceReviewValue(draft, part.fact, v))}
              maxLength={80}
              autoCorrect={false}
              autoCapitalize="none"
              accessibilityLabel={t("voiceReview.field", { kind, said: fact.text })}
              accessibilityHint={state === "empty" ? t("voiceReview.emptyField") : undefined}
              style={[
                styles.field,
                { color: c.ink, borderColor: edge, backgroundColor: c.raised, borderWidth: state === "said" ? 1 : 1.5 },
              ]}
            />
            {state === "fixed" ? (
              <Text variant="caption" tone="muted" style={styles.was}>
                {fact.text}
              </Text>
            ) : state === "empty" ? (
              <Text variant="caption" tone="danger" style={styles.wasEmpty}>
                {t("voiceReview.emptyField")}
              </Text>
            ) : null}
          </View>,
        ];
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  state: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12, paddingVertical: 16 },
  grow: { flex: 1, minWidth: 160 },
  ready: { gap: 16, paddingBottom: 8 },
  words: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "flex-start",
    columnGap: 5,
    rowGap: 8,
    padding: 14,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  word: { lineHeight: 34 },
  fact: { alignItems: "flex-start" },
  // As tall as a line of the words around it; 44 pt to touch, the field's own height is the line's.
  field: {
    minWidth: 44,
    minHeight: 34,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 10,
    fontSize: 17,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  was: { paddingHorizontal: 10, textDecorationLine: "line-through" },
  wasEmpty: { paddingHorizontal: 10 },
  changes: { flexDirection: "row", alignItems: "center", gap: 8 },
  foot: { gap: 8, paddingTop: 8 },
});
