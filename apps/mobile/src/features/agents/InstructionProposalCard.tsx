import { type Message, type Proposal, useCardProposals, useDecideProposals } from "@dougbot/client";
import {
  appLabel,
  type ChangedLine,
  cardDecidedBy,
  cardHead,
  cardOutcome,
  chosenRows,
  firstChange,
  isOpen,
  messageProposalCards,
  proposalSections,
  proposalTarget,
  proposalTitle,
  proposerOf,
  rowStatus,
  staleCount,
} from "@dougbot/client/lib/proposals";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, Chip, DiffView, haptics, Icon, IconButton, Text, ToggleSwitch, useTheme, useToast } from "@/ui";
import { boldRuns } from "../chat/actions";
import { type AskStore, proposalPages } from "../chat/ask-store";
import { type AskAnswer, AskButtons, AskCard, AskFoot, useWaitingAsks } from "../chat/asks";
import { MessageText } from "../chat/MessageText";
import { IconTile } from "../connectors/ConnectorIcon";
import { useFailed } from "../routines/hooks";
import { Face } from "../shared/Face";
import { useDirectory, useMeId, useWhen } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { useSheet } from "../shared/SheetHost";

const EMPTY_OFF: ReadonlySet<string> = new Set();

/** The proposal cards an agent's message carries (`meta.memoryUpdates`, or an older `meta.proposalId`). */
export const InstructionProposals = memo(function InstructionProposals({ message: m }: { message: Message }) {
  const cards = useMemo(() => messageProposalCards(m.meta), [m.meta]);
  if (cards.length === 0) return null;
  return (
    <>
      {cards.map((ids) => (
        <InstructionProposalCard key={ids.join(",")} ids={ids} />
      ))}
    </>
  );
});

/** The bar can open a proposal even while its message is outside the list's render window. */
export function InstructionProposalSheet({ id, store }: { id: string; store: AskStore }) {
  const sheet = useSheet();
  const { t } = useTranslation();
  const [selected, select] = useState(id);
  const { pages, at, ids } = proposalPages(useWaitingAsks(store), selected);
  useEffect(() => {
    if (!ids) sheet.close();
  }, [ids, sheet]);
  if (!ids) return null;
  return (
    <>
      {pages.length > 1 && (
        <View style={styles.steps}>
          <IconButton
            small
            icon="left"
            label={t("approval.draft.previous")}
            disabled={at === 0}
            onPress={() => select(pages[at - 1]?.id ?? selected)}
          />
          <Text variant="footnote" tone="muted">
            {t("approval.draft.position", { n: at + 1, total: pages.length })}
          </Text>
          <IconButton
            small
            icon="right"
            label={t("approval.draft.next")}
            disabled={at === pages.length - 1}
            onPress={() => select(pages[at + 1]?.id ?? selected)}
          />
        </View>
      )}
      <InstructionProposalCard ids={ids} review />
    </>
  );
}

/**
 * The web's card for what an agent proposed (its own or its teammates' instructions, roles and apps, or the org
 * context): each change once, a row per agent and kind of change with its switch when there are several, and
 * Aceitar and Recusar for the rows you may decide. Each row applies on its own. No Editar on the phone.
 */
export const InstructionProposalCard = memo(function InstructionProposalCard({
  ids,
  review = false,
}: {
  ids: string[];
  review?: boolean;
}) {
  const { t } = useTranslation();
  const { orgId, org } = useOrg();
  const dir = useDirectory();
  const when = useWhen();
  const { colors } = useTheme();
  const meId = useMeId();
  const toast = useToast();
  const failed = useFailed();
  const rows = useCardProposals(orgId, ids);
  const decide = useDecideProposals(orgId);
  const [off, setOff] = useState<ReadonlySet<string>>(EMPTY_OFF);
  const decides = useMemo(() => rows.some((p) => isOpen(p) && p.canDecide), [rows]);
  const [first] = rows;
  const agentName = useCallback((id: string) => dir.anyAgent(id)?.name || t("channel.unknownAgent"), [dir, t]);
  const orgName = org?.name ?? "";
  const groups = useMemo(() => (rows.length > 0 ? proposalSections(rows) : []), [rows]);
  const texts = useMemo(() => groups.flatMap((g) => (g.kind === "text" && g.lines.length > 0 ? [g] : [])), [groups]);
  const headText = useMemo(() => {
    if (!first) return "";
    const head = cardHead(t, rows, agentName(proposerOf(first)), agentName, org ?? orgName);
    return boldRuns(t(head.key, head.values) as string)
      .map((r) => r.text)
      .join("");
  }, [first, t, rows, agentName, org, orgName]);
  if (!first) return null;
  const { chosen, all } = chosenRows(rows, off);
  const many = rows.length > 1;
  const toggle = (id: string) =>
    setOff((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const run = (decision: "accept" | "refuse") =>
    decide.mutate(
      { ids: chosen.map((p) => p.id), decision },
      {
        onSuccess: ({ failed: lost }) => {
          const stale = staleCount(lost);
          const ofAgent = lost.some((f) => rows.some((p) => p.id === f.id && !isTextRow(p)));
          if (stale > 0)
            toast({
              title: t(ofAgent ? "proposals.staleSomeAgent" : "proposals.staleSome", { count: stale }),
              icon: "x",
            });
          const other = lost.find((f) => staleCount([f]) === 0);
          if (other) failed(other.error);
        },
      },
    );
  const rowList = (list: Proposal[]) => (
    <>
      {list.map((p) => {
        const name = p.target.type === "org_context" ? orgName : agentName(p.agentId);
        const status = rowStatus(t, p);
        const on = p.canDecide && !off.has(p.id);
        return (
          <View key={p.id} style={styles.row}>
            <View style={styles.line}>
              {p.target.type === "org_context" ? (
                <Icon name="members" size={24} color={colors.ink2} />
              ) : (
                <Face who={{ type: "agent", id: p.agentId }} size={24} live={false} />
              )}
            </View>
            <View style={styles.fill}>
              <View style={styles.line}>
                <Text variant="body" style={styles.bold} numberOfLines={1}>
                  {name}
                </Text>
              </View>
              <SettingChange p={p} />
            </View>
            {status ? (
              <View style={styles.line}>
                <Text variant="footnote" tone="faint">
                  {status}
                </Text>
              </View>
            ) : null}
            {many && isOpen(p) ? (
              <Pressable
                disabled={!p.canDecide || decide.isPending}
                onPress={() => {
                  haptics.selection();
                  toggle(p.id);
                }}
                accessibilityRole="switch"
                accessibilityLabel={t("proposals.include", { name })}
                accessibilityState={{ checked: on, disabled: !p.canDecide }}
                hitSlop={8}
              >
                <ToggleSwitch value={on} />
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </>
  );
  const firstLine = firstChange(texts[0]?.lines);
  const change =
    texts.length > 0 ? { label: t("ask.seeChange"), content: <Diffs lines={texts.map((g) => g.lines)} /> } : null;
  const only = many ? undefined : first;
  // A request card like every other, the rows and their switches above the decision. Waiting on someone else it
  // says whom; decided, the same card says who decided and when where its buttons were.
  const waiting = rows.some(isOpen);
  const decidedAt = rows.reduce<string | null>(
    (at, r) => (r.decidedAt && (!at || r.decidedAt > at) ? r.decidedAt : at),
    null,
  );
  const answer: AskAnswer | null = waiting
    ? null
    : {
        done: cardOutcome(t, rows).accepted,
        words: cardDecidedBy(t, rows, meId ?? ""),
        time: decidedAt ? when.short(decidedAt) : undefined,
      };
  const lead = only ? proposalTitle(t, only, org ?? orgName, agentName) : headText;
  const body = only ? (
    only.target.type === "agent_access" ? (
      <SettingChange p={only} />
    ) : null
  ) : (
    rowList(groups.flatMap((g) => g.rows))
  );
  const buttons = decides && (
    <AskButtons
      primary={
        <Button
          variant="primary"
          size="card"
          wide
          label={
            !many
              ? t("proposals.accept")
              : all
                ? t("proposals.acceptAll")
                : t("proposals.acceptSome", { count: chosen.length })
          }
          disabled={decide.isPending || chosen.length === 0}
          onPress={() => run("accept")}
        />
      }
      secondary={
        <Button
          variant="secondary"
          size="card"
          wide
          label={t("proposals.refuse")}
          disabled={decide.isPending || chosen.length === 0}
          onPress={() => run("refuse")}
        />
      }
    />
  );
  if (only?.target.type === "memory") {
    return (
      <View style={styles.correction}>
        <Text variant="body" style={styles.bold}>
          {lead}
        </Text>
        {change?.content}
        {buttons || (
          <Text variant="footnote" tone="muted">
            {rowStatus(t, only)}
          </Text>
        )}
      </View>
    );
  }
  if (review) {
    return (
      <>
        <SheetTitle
          leading={<Face who={{ type: "agent", id: proposerOf(first) }} size={32} live={false} />}
          title={lead}
        />
        {change?.content}
        {only?.target.type === "agent_role" && <SettingChange p={only} />}
        {body}
        {buttons}
      </>
    );
  }
  return (
    <AskCard
      id={ids.join(",")}
      kind="proposal"
      agentId={proposerOf(first)}
      waitsFor={decides ? "you" : rowStatus(t, first)}
      answer={answer}
      lead={lead}
      well={
        only
          ? {
              tile: <IconTile name={only.target.type === "agent_access" ? "bolt" : "file"} size={20} bare />,
              title: proposalTarget(t, only, agentName, org ?? orgName),
              detail:
                only.target.type === "agent_role"
                  ? t("proposals.roleLine", { from: only.before, to: only.after })
                  : firstLine?.text,
              more: change,
            }
          : firstLine
            ? { tile: <IconTile name="file" size={20} bare />, title: firstLine.text, more: change }
            : null
      }
      body={body}
      foot={buttons && <AskFoot>{buttons}</AskFoot>}
    />
  );
});

/** What "Ver a mudança" opens: each change once. */
const Diffs = memo(function Diffs({ lines }: { lines: ChangedLine[][] }) {
  return (
    <>
      {lines.map((l) => (
        <ProseDiff key={l.map((x) => x.text).join("\n")} lines={l} />
      ))}
    </>
  );
});

/** A change to instructions or the context as the web draws it: Markdown blocks, added on green, removed on red. */
const ProseDiff = memo(function ProseDiff({ lines }: { lines: ChangedLine[] }) {
  const { t } = useTranslation();
  return (
    <DiffView
      prose
      lines={lines}
      render={(text, kind) => <MessageText body={text} small muted={kind === "del"} selectable={false} />}
      folded={(count) => t("proposals.sameLines", { count })}
    />
  );
});

const isTextRow = (p: Proposal) =>
  p.target.type === "memory" || p.target.type === "agent_instructions" || p.target.type === "org_context";

/** What a role or access row changes: "Função: Dev → Revisora", or a chip per app turned on or off. */
const SettingChange = memo(function SettingChange({ p }: { p: Proposal }) {
  const { t } = useTranslation();
  if (p.target.type === "agent_role")
    return (
      <Text variant="footnote" tone="muted">
        {t("proposals.roleLine", { from: p.before, to: p.after })}
      </Text>
    );
  if (p.target.type !== "agent_access") return null;
  return (
    <View style={styles.chips}>
      {(p.access ?? []).map((l) => (
        <Chip
          key={l.id}
          icon={l.on ? "plus" : "x"}
          label={t(l.on ? "proposals.accessOn" : "proposals.accessOff", { app: appLabel(t, l) })}
        />
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  correction: { gap: 12 },
  steps: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 12 },
  row: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  /** A row's first line, as tall as its switch: the face, the name and the state sit centered on it. */
  line: { minHeight: 28, justifyContent: "center" },
  fill: { flex: 1, minWidth: 0, gap: 4 },
  bold: { fontWeight: "600" },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
});
