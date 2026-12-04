import { parseChart } from "@dougbot/client/lib/chart";
import type { AgentColorName } from "@dougbot/ui/agent/engine";
import { memo, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon, Text } from "@/ui";
import { useColors } from "../shared/hooks";
import { tapHaptic } from "../shared/parts";
import { AnswerBlock, type ReplyAnswers } from "./Answers";
import { ChartCard } from "./ChartCard";
import { CodeCard } from "./CodeCard";
import { keepOpen, keptOpen } from "./kept-sizes";
import { blocksOf, CHAT_TEXT_MAX_SCALE, type Inline } from "./logic";
import { useRowLook } from "./look";
import { Spans, Table } from "./MessageSpans";

/** The invisible copy of the stamp's room, ending a text line (`stampRoom`). */
function Room({ text }: { text: string }) {
  return (
    <Text variant="caption" style={styles.room} accessible={false} importantForAccessibility="no">
      {text}
    </Text>
  );
}

/**
 * A message's text: paragraphs, lists, quotes, headings, bold, italic,
 * @mentions and code (mono only for code).
 */
export const MessageText = memo(function MessageText({
  body,
  muted = false,
  selectable = true,
  accent,
  channelRefs,
  everyone = false,
  ink,
  small = false,
  mine = false,
  answers,
  room,
}: {
  body: string;
  muted?: boolean;
  /**
   * false in chat rows: a long press there opens the message sheet (which has "Copiar texto"), and native
   * selection would float iOS's own "Copiar" bubble over it.
   */
  selectable?: boolean;
  /** The writing agent's color: its charts take its tones. */
  accent?: AgentColorName;
  /** The message's `meta.channelRefs`: the channel each `#name` meant when written. */
  channelRefs?: Record<string, string>;
  /** The message's `meta.mentionsEveryone`: its `@todos` shows in the reader's language, like a mention of them. */
  everyone?: boolean;
  /** Over a solid bubble: the words' color in place of the page's. */
  ink?: string;
  /** On a page, under a title: a step smaller than a conversation's words. */
  small?: boolean;
  /**
   * The person's own bubble: a point under the conversation's words (the mockups' `.mine` at 14.5 against the
   * agent's 15.5), lines at about 1.45.
   */
  mine?: boolean;
  /**
   * An agent's reply: the cards its `::card`, `::map` and `::images` lines draw (docs/adr/doug-0054-rich-answers.md).
   * Without them such a line reads as written.
   */
  answers?: ReplyAnswers | undefined;
  /**
   * The room a bubble's stamp takes at the end of the last line (`stampRoom`): invisible text after the words. Only for
   * a text that ends in a line of text (`endsInText`); one that ends in a card or a table has its stamp under it.
   */
  room?: string | undefined;
}) {
  const c = useColors();
  const look = useRowLook();
  // Kept for the texts read lately (`blocksOf`): a row scrolled back into view doesn't parse its text again.
  const blocks = useMemo(() => blocksOf(body), [body]);
  const inked = ink ? { color: ink } : undefined;
  const variant = small ? "footnote" : "body";
  // In a conversation, the person's Tamanho do texto, which the system's text size grows up to its cap.
  const base = small ? null : look.text;
  const sized = base && mine ? { fontSize: base.fontSize - 1, lineHeight: base.lineHeight - 3 } : base;
  const line = small ? undefined : (sized ?? styles.line);
  const fit = sized ? { maxFontSizeMultiplier: CHAT_TEXT_MAX_SCALE } : {};
  const spans = (inline: Inline[]) => <Spans inline={inline} channelRefs={channelRefs} everyone={everyone} ink={ink} />;
  const tone = muted ? "muted" : "ink";
  const last = blocks.length - 1;
  const tail = (i: number) => (room && i === last ? <Room text={room} /> : null);
  return (
    <View style={styles.wrap}>
      {blocks.map((b, i) => {
        switch (b.kind) {
          case "answer":
            return answers ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one text, in order
              <View key={i} style={ink ? [styles.cut, { backgroundColor: c.bg }] : undefined}>
                <AnswerBlock directive={b.directive} answers={answers} />
              </View>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one text, in order
              <Text key={i} variant={variant} tone={tone} style={[line, inked]} selectable={selectable} {...fit}>
                {`::${b.directive.kind}[${b.directive.refs.join(",")}]`}
              </Text>
            );
          case "code":
            // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one text, in order
            return <Fenced key={i} lang={b.lang} text={b.text} accent={accent} />;
          case "table":
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one text, in order
              <View key={i} style={ink ? [styles.cut, { backgroundColor: c.bg }] : undefined}>
                <Table header={b.header} rows={b.rows} align={b.align} />
              </View>
            );
          case "heading":
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one text, in order
              <Text key={i} variant={variant} tone="ink" style={[line, styles.heading, inked]} {...fit}>
                {spans(b.inline)}
                {tail(i)}
              </Text>
            );
          case "bullet":
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one text, in order
              <View key={i} style={styles.bullet}>
                {/* `muted`: a list's numbers are words, AA on every bubble's fill too. */}
                <Text variant={variant} tone="muted" style={[line, styles.mark, inked]} {...fit}>
                  {b.ordinal ? `${b.ordinal}.` : "•"}
                </Text>
                <Text variant={variant} tone={tone} style={[line, styles.bulletText, inked]} {...fit}>
                  {spans(b.inline)}
                  {tail(i)}
                </Text>
              </View>
            );
          case "details":
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one text, in order
              <View key={i} style={ink ? [styles.cut, { backgroundColor: c.bg }] : undefined}>
                <Details
                  summary={b.summary}
                  body={b.body}
                  muted={muted}
                  accent={accent}
                  channelRefs={channelRefs}
                  answers={answers}
                />
              </View>
            );
          case "quote":
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one text, in order
              <View key={i} style={[styles.quote, { borderLeftColor: ink ?? c.line2 ?? c.line }]}>
                <Text variant={variant} tone="muted" style={[line, inked]} {...fit}>
                  {spans(b.inline)}
                  {tail(i)}
                </Text>
              </View>
            );
          default:
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one text, in order
              <Text key={i} variant={variant} tone={tone} style={[line, inked]} selectable={selectable} {...fit}>
                {spans(b.inline)}
                {tail(i)}
              </Text>
            );
        }
      })}
    </View>
  );
});

/** A fenced block: a ```chart that reads as one is drawn; anything else is a code card. */
function Fenced({ lang, text, accent }: { lang: string; text: string; accent?: AgentColorName }) {
  const isChart = lang.toLowerCase() === "chart";
  const chart = useMemo(() => (isChart ? parseChart(text) : null), [isChart, text]);
  if (chart) return <ChartCard spec={chart} {...(accent ? { accent } : {})} />;
  return <CodeCard lang={isChart ? "json" : lang} text={text} />;
}

/** A collapsed block (`<details>`, ADR 0147): its summary opens what only some want to read. */
function Details({
  summary,
  body,
  muted,
  accent,
  channelRefs,
  answers,
}: {
  summary: Inline[];
  body: string;
  muted: boolean;
  accent?: AgentColorName;
  channelRefs?: Record<string, string>;
  answers?: ReplyAnswers | undefined;
}) {
  const c = useColors();
  const sized = useRowLook().text;
  // Opened, it comes back open when its row comes back into view (`keptOpen`), as the person left it.
  const keep = `details:${body}`;
  const [open, setOpen] = useState(() => keptOpen(keep));
  return (
    <View style={[styles.details, { borderColor: c.line }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => {
          tapHaptic();
          keepOpen(keep, !open);
          setOpen(!open);
        }}
        style={({ pressed }) => [styles.summary, pressed && styles.pressed]}
      >
        <Text
          variant="body"
          tone="muted"
          style={[sized ?? styles.line, styles.flex, styles.heading]}
          {...(sized ? { maxFontSizeMultiplier: CHAT_TEXT_MAX_SCALE } : {})}
        >
          {summary.length > 0 ? <Spans inline={summary} channelRefs={channelRefs} /> : "…"}
        </Text>
        <View style={[styles.chev, open ? styles.flip : undefined]}>
          <Icon name="chev" size={15} color={c.muted} />
        </View>
      </Pressable>
      {open ? (
        <MessageText
          body={body}
          muted={muted}
          {...(accent ? { accent } : {})}
          {...(channelRefs ? { channelRefs } : {})}
          answers={answers}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 8, marginTop: 1 },
  /**
   * The stamp's room (`stampRoom`): the same caption as the time, invisible. Not `transparent`: a text whose color is
   * fully transparent is drawn in its default color on Android, so the room showed as a second time; one step of alpha
   * (1/255) is not seen.
   */
  room: { color: "rgba(0,0,0,0.004)" },
  /** Outside a conversation (a task's text, a document): the body's size on a line of ~1.42. */
  line: { lineHeight: 24 },
  flex: { flex: 1 },
  /** A list item's words beside its mark: as wide as they are, never zero in a bubble that sizes itself to them. */
  bulletText: { flexShrink: 1 },
  heading: { fontWeight: "700" },
  bullet: { flexDirection: "row", gap: 8, paddingLeft: 2 },
  mark: { minWidth: 14 },
  quote: { borderLeftWidth: 3, paddingLeft: 10 },
  /** On a solid bubble: a table or a collapsed block stays on the page's color, in the page's ink. */
  cut: { borderRadius: 10, overflow: "hidden" },
  details: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
  },
  // From the top: a summary that wraps keeps its chevron on the first line.
  summary: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  chev: { marginTop: 4 },
  pressed: { opacity: 0.6 },
  flip: { transform: [{ rotate: "180deg" }] },
});
