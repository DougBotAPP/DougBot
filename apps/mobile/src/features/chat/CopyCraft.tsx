/*
 * The web's `chat/CopyCraft.tsx` on the phone (`@dougbot/client/lib/copy-craft`): the start of one caption option with
 * the end of another, one detail of an earlier version taken back while every other edit stays, and a correction kept
 * "from now on" for this conversation or for one kind of work.
 */
import { type Message, sendHelpers, useKeepCorrection, usePostMessage } from "@dougbot/client";
import {
  type CaptionOption,
  captionOptionsOf,
  combineCaption,
  correctionText,
  type RevisionHunk,
  restoreHunk,
  restoreKind,
  revisionHunks,
  WORK_KINDS,
  type WorkKind,
  workKindOf,
} from "@dougbot/client/lib/copy-craft";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { Button, Filters, OptionTile, Text, useTheme, useToast } from "@/ui";
import { useDirectory, useMeId, useOrgId } from "../shared/hooks";
import { copyText } from "../shared/parts";

/** A quiet plate under the reply, as a fact's source. */
function Plate({ children, label }: { children: React.ReactNode; label: string }) {
  const { colors: c } = useTheme();
  return (
    <View accessibilityLabel={label} style={[styles.plate, { backgroundColor: c.sunken, borderColor: c.line }]}>
      {children}
    </View>
  );
}

// ── Start of one option, end of another ──────────────────────────────────────

/** Fast superset of `OPTION_HEADER` and `OPTION_WORDS` in `@dougbot/client/lib/copy-craft` (zero false negatives). */
const MAYBE_CAPTION_OPTION =
  /\b(?:op[çc][ãaõ]|options?|legendas?|captions?|vers(?:[ãa]o|ões|ions?)|alternativ|sugest[ãa]o)/i;

/** Cheap 0-allocation precheck before running full multi-line `captionOptionsOf` parsing. */
const mayHaveCaptionOptions = (body: string) =>
  body.length >= 60 &&
  (body.includes("\n") || body.includes("\r")) &&
  (MAYBE_CAPTION_OPTION.test(body) || body.includes("__"));

export function CaptionCombine({ message }: { message: Message }) {
  if (message.author.type !== "agent" || message.local || !mayHaveCaptionOptions(message.body)) return null;
  return <CaptionCombineBody body={message.body} />;
}

function CaptionCombineBody({ body }: { body: string }) {
  const { t } = useTranslation();
  const options = useMemo(() => captionOptionsOf(body), [body]);
  const [open, setOpen] = useState(false);
  if (options.length < 2) return null;
  return (
    <View style={styles.block}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        hitSlop={8}
      >
        <Text variant="caption" tone="muted">
          {t("copyCraft.combine.open")}
        </Text>
      </Pressable>
      {open && <Combiner options={options} />}
    </View>
  );
}

function Combiner({ options }: { options: CaptionOption[] }) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const toast = useToast();
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(1);
  const first = options[start] ?? options[0];
  const second = options[end] ?? options[1];
  if (!first || !second) return null;
  const items = options.map((o, i) => ({ key: String(i), label: o.label }));
  return (
    <Plate label={t("copyCraft.combine.title")}>
      <Text variant="footnote" tone="muted">
        {t("copyCraft.combine.hint")}
      </Text>
      <Text variant="label" tone="muted">
        {t("copyCraft.combine.start")}
      </Text>
      <Filters items={items} value={String(start)} onChange={(k) => setStart(Number(k))} />
      <Text variant="label" tone="muted">
        {t("copyCraft.combine.end")}
      </Text>
      <Filters items={items} value={String(end)} onChange={(k) => setEnd(Number(k))} />
      <View style={[styles.quote, { backgroundColor: c.surface, borderColor: c.line }]}>
        <Text selectable accessibilityLiveRegion="polite">
          <Text style={{ backgroundColor: c.surfaceRaised }}>{first.start}</Text>
          {second.joint.includes("\n") ? second.joint : " "}
          <Text>{second.end}</Text>
        </Text>
      </View>
      {start === end && (
        <Text variant="footnote" tone="muted">
          {t("copyCraft.combine.same")}
        </Text>
      )}
      <Button
        variant="secondary"
        size="sm"
        label={t("copyCraft.combine.copy")}
        onPress={() =>
          void copyText(combineCaption(first, second)).then(
            (ok) => ok && toast({ title: t("copyCraft.combine.copied"), icon: "copy" }),
          )
        }
      />
    </Plate>
  );
}

// ── One detail of an earlier version ─────────────────────────────────────────

export function RevisionDetails({ message, before }: { message: Message; before: string }) {
  if (before === message.body) return null;
  return <RevisionDetailsBody message={message} before={before} />;
}

function RevisionDetailsBody({ message, before }: { message: Message; before: string }) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const orgId = useOrgId();
  const meId = useMeId();
  const dir = useDirectory();
  const toast = useToast();
  const hunks = useMemo(() => revisionHunks(before, message.body).slice(0, 12), [before, message.body]);
  const [asked, setAsked] = useState<number | null>(null);
  const agentId = message.author.type === "agent" ? message.author.id : null;
  const handle = agentId ? dir.agentById.get(agentId)?.handle : undefined;
  const post = usePostMessage(orgId, message.channelId, {
    me: { id: meId ?? "" },
    mentioned: () => (agentId ? [agentId] : []),
  });
  if (!hunks.length) return null;
  const ask = (h: RevisionHunk, index: number) => {
    const words = t(`copyCraft.restore.${restoreKind(h)}`, { before: h.before.trim(), now: h.now.trim() });
    sendHelpers(post).send(handle ? `@${handle} ${words}` : words, message.threadId);
    setAsked(index);
    toast({ title: t("copyCraft.restore.asked") });
  };
  return (
    <Plate label={t("copyCraft.restore.title")}>
      <Text variant="footnote" tone="muted">
        {t("copyCraft.restore.hint")}
      </Text>
      {hunks.map((h, index) => (
        <View key={`${h.at}:${h.now}`} style={styles.hunk}>
          <Text>
            <Text tone="muted" style={styles.gone}>
              {h.before.trim() || t("copyCraft.restore.added")}
            </Text>
            <Text style={{ color: c.faint }}> → </Text>
            <Text style={styles.now}>{h.now.trim() || t("copyCraft.restore.gone")}</Text>
          </Text>
          <View style={styles.acts}>
            <Button
              variant="secondary"
              size="sm"
              label={t("copyCraft.restore.ask")}
              disabled={!handle || !meId || post.isPending || asked === index}
              onPress={() => ask(h, index)}
            />
            <Button
              variant="ghost"
              size="sm"
              label={t("copyCraft.restore.copyWith")}
              onPress={() =>
                void copyText(restoreHunk(message.body, h)).then(
                  (ok) => ok && toast({ title: t("copyCraft.restore.copied"), icon: "copy" }),
                )
              }
            />
          </View>
        </View>
      ))}
    </Plate>
  );
}

// ── "Faça assim daqui pra frente" ────────────────────────────────────────────

type Choice = "now" | "conversation" | "work";

export function StandingOffer({ message, ask }: { message: Message; ask: string }) {
  if (message.author.type !== "agent") return null;
  const said = correctionText(ask);
  if (!said) return null;
  return <StandingOfferBody message={message} said={said} />;
}

function StandingOfferBody({ message, said }: { message: Message; said: string }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const dir = useDirectory();
  const toast = useToast();
  const keep = useKeepCorrection(orgId);
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<Choice>("conversation");
  const [work, setWork] = useState<WorkKind>(() => workKindOf(said, message.body) ?? "caption");
  const [kept, setKept] = useState(false);
  if (kept) return null;
  const name = dir.agentById.get(message.author.id ?? "")?.name ?? "";
  const kindWord = (k: WorkKind) => t(`copyCraft.standing.kinds.${k}`);
  const save = () => {
    // "Só agora": nothing is kept, the offer leaves.
    if (choice === "now") {
      setKept(true);
      return;
    }
    keep.mutate(
      { messageId: message.id, body: said, scope: choice, work: choice === "work" ? work : null },
      {
        onSuccess: (res) => {
          setKept(true);
          toast({
            title:
              res.scope === "work" && res.work
                ? t("copyCraft.standing.savedWork", { name, kind: kindWord(res.work).toLocaleLowerCase() })
                : t("copyCraft.standing.savedConversation", { name }),
            subtitle: res.keptHere ? t(`copyCraft.standing.keptHere.${res.keptHere}`) : undefined,
          });
        },
        onError: () => toast({ title: t("mobile.app.failed"), icon: "x" }),
      },
    );
  };
  if (!open)
    return (
      <Pressable accessibilityRole="button" onPress={() => setOpen(true)} hitSlop={8} style={styles.block}>
        <Text variant="caption" tone="ink2">
          {t("copyCraft.standing.offer")}
        </Text>
      </Pressable>
    );
  const choices: { key: Choice; title: string; hint: string }[] = [
    { key: "now", title: t("copyCraft.standing.now"), hint: t("copyCraft.standing.nowHint") },
    {
      key: "conversation",
      title: t("copyCraft.standing.conversation"),
      hint: t("copyCraft.standing.conversationHint"),
    },
    { key: "work", title: t("copyCraft.standing.work"), hint: t("copyCraft.standing.workHint") },
  ];
  return (
    <Plate label={t("copyCraft.standing.title")}>
      <Text variant="subhead" accessibilityRole="header">
        {t("copyCraft.standing.title")}
      </Text>
      <Text selectable accessibilityLabel={`${t("copyCraft.standing.said")}: ${said}`}>
        “{said}”
      </Text>
      {choices.map((ch) => (
        <OptionTile
          key={ch.key}
          pressed={choice === ch.key}
          onPress={() => setChoice(ch.key)}
          label={`${ch.title}. ${ch.hint}`}
          style={styles.tile}
        >
          <Text variant="subhead">{ch.title}</Text>
          <Text variant="footnote" tone="muted">
            {ch.hint}
          </Text>
        </OptionTile>
      ))}
      {choice === "work" && (
        <Filters
          items={WORK_KINDS.map((k) => ({ key: k, label: kindWord(k) }))}
          value={work}
          onChange={(k) => setWork(k as WorkKind)}
        />
      )}
      {name && choice !== "now" ? (
        <Text variant="footnote" tone="muted">
          {t("copyCraft.standing.who", { name })}
        </Text>
      ) : null}
      <View style={styles.acts}>
        <Button
          variant="primary"
          size="sm"
          label={choice === "now" ? t("copyCraft.standing.done") : t("copyCraft.standing.save")}
          loading={keep.isPending}
          disabled={keep.isPending}
          onPress={save}
        />
        <Button variant="ghost" size="sm" label={t("copyCraft.standing.cancel")} onPress={() => setOpen(false)} />
      </View>
    </Plate>
  );
}

const styles = StyleSheet.create({
  block: { marginTop: 4 },
  plate: { marginTop: 8, padding: 16, gap: 12, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth },
  quote: { padding: 12, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  hunk: { gap: 8 },
  gone: { textDecorationLine: "line-through" },
  now: { fontWeight: "600" },
  acts: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  tile: { padding: 12, gap: 4 },
});
