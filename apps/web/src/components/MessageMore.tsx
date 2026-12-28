import { type Message, useMe, usePinMessage, useTaskFromMessage } from "@dougbot/client";
import { deliveryOf } from "@dougbot/client/lib/copy-craft";
import { errorText } from "@dougbot/client/lib/errors";
import { messagePath } from "@dougbot/client/lib/message-links";
import { can } from "@dougbot/client/lib/permissions";
import { canReport } from "@dougbot/client/lib/safety";
import { listedText } from "@dougbot/client/lib/voice";
import { Button, Menu } from "@dougbot/ui";
import { chartBlocksOf, chartBlockToWidgetSpec } from "@dougbot/ui/widgets/spec";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { conversationOf, selectedPassages } from "@/chat/passages";
import { useChannelActions } from "@/components/channel-actions";
import { MenuEntries } from "@/components/DesktopMenus";
import { useOrg } from "@/components/org-context";
import {
  contextMenuHandler,
  copyText,
  type MenuEntry,
  QUICK_REACTIONS,
  selectedTextAt,
  tidy,
} from "@/lib/context-menu";
import { useToast } from "@/lib/toast";
import { useLiveVoiceStaticActions } from "@/live-voice/live-voice-context";
import { DOWN, ReactButton, reactionOf, UP, useMessageReactions } from "./Reactions";

const LazyReactionsPopover = lazy(() => import("./ReactionsPopover").then((m) => ({ default: m.ReactionsPopover })));
const LazyPinToDashboard = lazy(() =>
  import("@/components/widgets/PinToDashboard").then((m) => ({ default: m.PinToDashboard })),
);
const LazyCorrectionDialog = lazy(() => import("./MessageFeedback").then((m) => ({ default: m.CorrectionDialog })));
const LazyReportMessageDialog = lazy(() =>
  import("./ReportMessageDialog").then((m) => ({ default: m.ReportMessageDialog })),
);
const LazySaveToWikiDialog = lazy(() => import("./SaveToWiki").then((m) => ({ default: m.SaveToWikiDialog })));

/** A message's address (`messagePath`): its conversation, or a reply's thread, with `?m=` (it scrolls to it). */
export const messageLink = (
  origin: string,
  orgId: string,
  m: Pick<Message, "id" | "channelId"> & { threadId?: string | null },
) => `${origin}${messagePath(orgId, m)}`;

/** Rebuilds `more` entries lazily on menu open so deferred voice availability updates without re-rendering rows. */
const freshEntriesMap = new WeakMap<MenuEntry[], () => MenuEntry[]>();

/** "…" on any message: the same list as its right click (`useMessageMenu`'s `more`). */
export function MessageMoreMenu({ entries }: { entries: MenuEntry[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (!entries.length) return null;
  const build = freshEntriesMap.get(entries);
  const shown = open && build ? build() : entries;
  return (
    <Menu
      align="end"
      label={t("channel.more")}
      onOpenChange={setOpen}
      trigger={<Button variant="ghost" size="sm" iconOnly icon="more" aria-label={t("channel.more")} />}
    >
      <MenuEntries entries={shown} />
    </Menu>
  );
}

/** "Responder" on the hover bar: in place for DMs and threads, in the panel for groups. */
export function ReplyButton({ message }: { message: Message }) {
  const { t } = useTranslation();
  const actions = useChannelActions();
  if (!actions?.reply || message.local) return null;
  return (
    <Button
      variant="ghost"
      size="sm"
      iconOnly
      icon="reply"
      aria-label={t("channel.reply")}
      title={t("channel.reply")}
      onClick={() => actions.reply?.(message)}
    />
  );
}

/** People's messages: the same glass bar as agents': Reagir, Responder and "…". */
export function PersonMessageActions({
  message,
  authorName,
  more,
}: {
  message: Message;
  authorName: string;
  more: MenuEntry[];
}) {
  const { t } = useTranslation();
  const reactions = useMessageReactions(message.id, message.reactions);
  return (
    <div className="ac-msg__actions" role="toolbar" aria-label={t("channel.actions", { name: authorName })}>
      <ReactButton onPick={(emoji) => reactions.toggle(reactionOf(emoji))} />
      <ReplyButton message={message} />
      <MessageMoreMenu entries={more} />
    </div>
  );
}

/**
 * A message's menu (lib/context-menu.ts), one list for its right click and its "…" (`more`): reactions with every
 * emoji, Responder, Copiar texto, Copiar link, Fixar mensagem, Salvar na wiki. With text selected in it, the
 * selection's own menu (Copiar, Citar, Responder; Salvar na wiki saves the selection). `touch` is the same menu for a tap on
 * touch, where it stands in for the bar. An agent's reply (`feedback`) has Ajudou, Não ajudou and Corrigir resposta in
 * it, on every screen: the bar keeps one way to react. `dialog` goes with the message. Fixar needs `post` (the server's rule) and a conversation that isn't
 * read only.
 */
export function useMessageMenu(
  message: Message,
  channelName: string,
  options: { feedback?: boolean; agentName?: string; readOnly?: boolean; onSaveSkill?: () => void } = {},
) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const actions = useChannelActions();
  const live = useLiveVoiceStaticActions();
  const reactions = useMessageReactions(message.id, message.reactions, { feedback: options.feedback });
  // What Salvar na wiki saves: the selection when it was asked, else the whole message.
  const [saving, setSaving] = useState<string | null>(null);
  const [correcting, setCorrecting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [reporting, setReporting] = useState(false);
  const meId = useMe().data?.user.id ?? null;
  const pin = usePinMessage(org.id);
  // "Criar tarefa" (ADR doug-0018): the message's thread becomes the task's conversation, nothing moves.
  const toTask = useTaskFromMessage(org.id);
  const navigate = useNavigate();
  // An agent's chart can go on a board as a widget (ADR 0135): the first one the message has that reads as one.
  const chart = useMemo(
    () =>
      message.author.type === "agent" && message.author.id && !message.local && !options.readOnly
        ? (chartBlocksOf(message.body).find((b) => chartBlockToWidgetSpec(b) !== null) ?? null)
        : null,
    [message.author.type, message.author.id, message.local, message.body, options.readOnly],
  );
  const [pinningChart, setPinningChart] = useState(false);
  const entries = (selected: string): MenuEntry[] => {
    if (message.local) return [];
    const copy = (text: string, id: string, label: string): MenuEntry => ({
      kind: "item",
      id,
      label,
      icon: "copy",
      run: () => void copyText(text, () => toast.show(t("contextMenu.textCopied"))),
    });
    const reply: MenuEntry[] = actions?.reply
      ? [
          {
            kind: "item",
            id: "reply",
            label: t("contextMenu.reply"),
            icon: "reply",
            run: () => actions.reply?.(message),
          },
        ]
      : [];
    if (actions?.replyInThread) {
      reply.push({
        kind: "item",
        id: "reply-in-thread",
        label: t("threads.popover.replyAside"),
        icon: "thread",
        run: () => actions.replyInThread?.(message),
      });
    }
    const copyLink: MenuEntry = {
      kind: "item",
      id: "copy-link",
      label: t("messageRefs.copy"),
      icon: "link",
      run: () =>
        void copyText(messageLink(window.location.origin, org.id, message), () =>
          toast.show(t("contextMenu.linkCopied")),
        ),
    };
    const wiki = (text: string): MenuEntry => ({
      kind: "item",
      id: "wiki",
      label: t("contextMenu.saveToWiki"),
      icon: "book",
      run: () => setSaving(text),
    });
    if (selected) {
      // Read now: the menu may drop the selection before the choice.
      const quotePassages = actions?.quotePassages;
      const view = quotePassages && conversationOf(document.getSelection()?.anchorNode ?? null);
      const passages = view ? selectedPassages(view, document.getSelection()) : [];
      const quote: MenuEntry[] =
        quotePassages && passages.length > 0
          ? [
              {
                kind: "item",
                id: "quote",
                label: t("channel.passage.quote"),
                icon: "quote",
                run: () => quotePassages(passages),
              },
            ]
          : [];
      return [
        copy(selected, "copy", t("contextMenu.copy")),
        ...quote,
        ...reply,
        { kind: "separator" },
        copyLink,
        wiki(selected),
      ];
    }
    // A file with no words has no text to copy or save; a voice message only what was typed beside it.
    const text = listedText(message.body, message.meta);
    const words = text.trim() !== "";
    const delivery = words && message.author.type === "agent" ? deliveryOf(text) : null;
    const pinned = Boolean(message.pinned);
    const pinEntry: MenuEntry | null =
      options.readOnly || !can(org, "post")
        ? null
        : {
            kind: "item",
            id: "pin",
            label: t(pinned ? "contextMenu.unpin" : "contextMenu.pin"),
            icon: "pin",
            run: () =>
              pin.mutate(
                { channelId: message.channelId, messageId: message.id, pinned: !pinned },
                { onSuccess: () => toast.show(t(pinned ? "contextMenu.unpinned" : "contextMenu.pinned")) },
              ),
          };
    // Only where people may post: the task is made by the person, from what they can read.
    const taskEntry: MenuEntry | null =
      options.readOnly || !can(org, "post")
        ? null
        : {
            kind: "item",
            id: "task",
            label: t("contextMenu.makeTask"),
            icon: "issues",
            run: () =>
              toTask.mutate(message.id, {
                onSuccess: (task) => {
                  toast.show(
                    t(task.created ? "contextMenu.taskMade" : "contextMenu.taskHeld", { number: task.number }),
                    "success",
                    {
                      label: t("contextMenu.openTask"),
                      run: () =>
                        void navigate({
                          to: "/org/$orgId/issues",
                          params: { orgId: org.id },
                          search: { open: String(task.number) } as never,
                        }),
                    },
                  );
                },
                onError: (error) => toast.show(errorText(t, error), "error"),
              }),
          };
    return [
      {
        kind: "reactions",
        label: t("contextMenu.react"),
        emojis: QUICK_REACTIONS,
        pick: (emoji) => reactions.toggle(reactionOf(emoji)),
        more: { label: t("reactions.add"), run: () => setPicking(true) },
      },
      ...reply,
      // An agent's reply: what feeds its learning, in every menu (the bar keeps only Reagir, Responder and "…").
      ...(options.feedback
        ? ([
            {
              kind: "item",
              id: "helpful",
              label: t("channel.helpful"),
              icon: "thumbUp",
              run: () => reactions.toggle(UP),
            },
            {
              kind: "item",
              id: "not-helpful",
              label: t("channel.notHelpful"),
              icon: "thumbDown",
              run: () => reactions.toggle(DOWN),
            },
            { kind: "item", id: "correct", label: t("channel.correct"), icon: "edit", run: () => setCorrecting(true) },
          ] satisfies MenuEntry[])
        : []),
      // Ouvir (ADR doug-0006): told by voice, as its agent would tell it, reactions included.
      ...(words && live?.isAvailable()
        ? ([
            {
              kind: "item",
              id: "listen",
              label: t("liveVoice.listen.menu"),
              icon: "play",
              run: () => live.listen(message),
            },
          ] satisfies MenuEntry[])
        : []),
      { kind: "separator" },
      ...(words ? [copy(text, "copy-text", t("contextMenu.copyText"))] : []),
      // An agent's delivery without its introduction and explanation (`deliveryOf`), beside the whole text.
      ...(delivery
        ? ([
            {
              kind: "item",
              id: "copy-delivery",
              label: t("copyCraft.copyDelivery"),
              icon: "copy",
              run: () => void copyText(delivery, () => toast.show(t("copyCraft.deliveryCopied"))),
            },
          ] satisfies MenuEntry[])
        : []),
      copyLink,
      { kind: "separator" },
      ...(taskEntry ? [taskEntry] : []),
      ...(pinEntry ? [pinEntry] : []),
      ...(chart
        ? ([
            {
              kind: "item",
              id: "pin-widget",
              label: t("widgets.pin.label"),
              icon: "grid",
              run: () => setPinningChart(true),
            },
          ] satisfies MenuEntry[])
        : []),
      ...(words ? [wiki(text)] : []),
      ...(options.onSaveSkill
        ? ([
            {
              kind: "item",
              id: "save-skill",
              label: t("skills.fromRun.action"),
              icon: "bulb",
              run: options.onSaveSkill,
            },
          ] satisfies MenuEntry[])
        : []),
      // Another's message, a person's or an agent's: what the stores' rules for a place like this one ask for.
      ...(canReport(message, meId)
        ? ([
            { kind: "separator" },
            {
              kind: "item",
              id: "report",
              label: t("safety.report"),
              icon: "flag",
              run: () => setReporting(true),
            },
          ] satisfies MenuEntry[])
        : []),
    ];
  };
  const onContextMenu = contextMenuHandler((e) => entries(selectedTextAt(e.target)));
  const more = tidy(entries(""));
  freshEntriesMap.set(more, () => tidy(entries("")));
  // A tap on touch opens the same menu the bar's "…" does.
  const touch = more;
  const dialog = (
    <>
      {saving !== null && (
        <Suspense fallback={null}>
          <LazySaveToWikiDialog
            open
            onClose={() => setSaving(null)}
            text={saving}
            source={{ kind: "message", channelId: message.channelId, messageId: message.id }}
            from={t("wiki.fromMessage", { channel: channelName })}
          />
        </Suspense>
      )}
      {pinningChart && chart && message.author.id && (
        <Suspense fallback={null}>
          <LazyPinToDashboard
            orgId={org.id}
            messageId={message.id}
            agentId={message.author.id}
            block={chart}
            onClose={() => setPinningChart(false)}
          />
        </Suspense>
      )}
      {reporting && (
        <Suspense fallback={null}>
          <LazyReportMessageDialog open onOpenChange={setReporting} message={message} />
        </Suspense>
      )}
      {correcting && (
        <Suspense fallback={null}>
          <LazyCorrectionDialog
            open
            onOpenChange={setCorrecting}
            messageId={message.id}
            agentName={options.agentName ?? ""}
          />
        </Suspense>
      )}
      {picking && (
        <Suspense fallback={null}>
          <LazyReactionsPopover
            open
            onOpenChange={setPicking}
            onPick={(emoji) => reactions.toggle(reactionOf(emoji))}
            side="bottom"
            align="end"
            // The whole row's box (`.ac-msg` is positioned): the picker opens beside the row, as its menu did.
            trigger={<span aria-hidden="true" style={{ position: "absolute", inset: 0, pointerEvents: "none" }} />}
          />
        </Suspense>
      )}
    </>
  );
  return { onContextMenu, touch, more, dialog };
}
