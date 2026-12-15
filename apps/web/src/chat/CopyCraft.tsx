/*
 * Working on an agent's written delivery in the conversation (`@dougbot/client/lib/copy-craft`): combining the start of
 * one caption option with the end of another, taking back one detail of an earlier version while every other edit
 * stays, and keeping a correction "from now on" for this conversation or for one kind of work.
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
import { Button, OptionList, Segmented } from "@dougbot/ui";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { copyText } from "@/lib/context-menu";
import { useToast } from "@/lib/toast";
import "./copy-craft.css";

// ── Start of one option, end of another ──────────────────────────────────────

/** Under an agent's reply with two or more caption options: pick a start and an end by tapping. */
export function CaptionCombine({ message }: { message: Message }) {
  const { t } = useTranslation();
  const options = useMemo(
    () => (message.author.type === "agent" && !message.local ? captionOptionsOf(message.body) : []),
    [message.author.type, message.local, message.body],
  );
  const [open, setOpen] = useState(false);
  if (options.length < 2) return null;
  return (
    <div className="copy-craft">
      <button type="button" className="ac-link copy-craft__toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t("copyCraft.combine.open")}
      </button>
      {open && <Combiner options={options} />}
    </div>
  );
}

function Combiner({ options }: { options: CaptionOption[] }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(1);
  const first = options[start] ?? options[0];
  const second = options[end] ?? options[1];
  if (!first || !second) return null;
  const combined = combineCaption(first, second);
  const choices = options.map((o, i) => ({ value: String(i), label: o.label }));
  return (
    <section className="copy-craft__panel" aria-label={t("copyCraft.combine.title")}>
      <p className="copy-craft__hint">{t("copyCraft.combine.hint")}</p>
      <div className="copy-craft__pick">
        <span className="copy-craft__pick-label">{t("copyCraft.combine.start")}</span>
        <Segmented
          size="sm"
          label={t("copyCraft.combine.start")}
          value={String(start)}
          onValueChange={(v) => setStart(Number(v))}
          options={choices}
        />
      </div>
      <div className="copy-craft__pick">
        <span className="copy-craft__pick-label">{t("copyCraft.combine.end")}</span>
        <Segmented
          size="sm"
          label={t("copyCraft.combine.end")}
          value={String(end)}
          onValueChange={(v) => setEnd(Number(v))}
          options={choices}
        />
      </div>
      <blockquote className="copy-craft__preview" aria-live="polite">
        <span className="copy-craft__part" data-part="start">
          {first.start}
        </span>
        {second.joint.includes("\n") ? second.joint : " "}
        <span className="copy-craft__part" data-part="end">
          {second.end}
        </span>
      </blockquote>
      {start === end && <p className="copy-craft__hint">{t("copyCraft.combine.same")}</p>}
      <div className="ac-acts">
        <Button
          size="sm"
          icon="copy"
          onClick={() => void copyText(combined, () => toast.show(t("copyCraft.combine.copied")))}
        >
          {t("copyCraft.combine.copy")}
        </Button>
      </div>
    </section>
  );
}

// ── One detail of an earlier version ─────────────────────────────────────────

/**
 * What changed from an earlier version to the reply as it is now, detail by detail: each can be asked back alone
 * (the agent's next version folds into the same reply, `rewriteRows`) or copied with only it undone.
 */
export function RevisionDetails({ message, before }: { message: Message; before: string }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const toast = useToast();
  const dir = useDirectory(org.id);
  const hunks = useMemo(() => revisionHunks(before, message.body).slice(0, 12), [before, message.body]);
  const [asked, setAsked] = useState<number | null>(null);
  const agentId = message.author.type === "agent" ? message.author.id : null;
  const handle = agentId ? dir.agentById.get(agentId)?.handle : undefined;
  const post = usePostMessage(org.id, message.channelId, {
    me: { id: me.user.id },
    mentioned: () => (agentId ? [agentId] : []),
  });
  if (!hunks.length) return null;
  const ask = (h: RevisionHunk, index: number) => {
    const words = t(`copyCraft.restore.${restoreKind(h)}`, { before: h.before.trim(), now: h.now.trim() });
    sendHelpers(post).send(handle ? `@${handle} ${words}` : words, message.threadId);
    setAsked(index);
    toast.show(t("copyCraft.restore.asked"), "info");
  };
  return (
    <section className="copy-craft__panel" aria-label={t("copyCraft.restore.title")}>
      <p className="copy-craft__hint">{t("copyCraft.restore.hint")}</p>
      <ul className="copy-craft__hunks">
        {hunks.map((h, index) => (
          <li key={`${h.at}:${h.now}`} className="copy-craft__hunk">
            <span className="copy-craft__change">
              <del>{h.before.trim() || t("copyCraft.restore.added")}</del>
              <span aria-hidden="true">→</span>
              <ins>{h.now.trim() || t("copyCraft.restore.gone")}</ins>
            </span>
            <span className="copy-craft__hunk-acts">
              <Button
                size="sm"
                variant="ghost"
                icon="repeat"
                disabled={!handle || post.isPending || asked === index}
                onClick={() => ask(h, index)}
              >
                {t("copyCraft.restore.ask")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon="copy"
                onClick={() =>
                  void copyText(restoreHunk(message.body, h), () => toast.show(t("copyCraft.restore.copied")))
                }
              >
                {t("copyCraft.restore.copyWith")}
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ── "Faça assim daqui pra frente" ────────────────────────────────────────────

type Choice = "now" | "conversation" | "work";

/** After a correction turned the reply into this version: keep it just now, here, or for every piece of the kind. */
export function StandingOffer({ message, ask }: { message: Message; ask: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const dir = useDirectory(org.id);
  const keep = useKeepCorrection(org.id);
  const said = correctionText(ask);
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<Choice>("conversation");
  const [work, setWork] = useState<WorkKind>(() => workKindOf(said, message.body) ?? "caption");
  const [kept, setKept] = useState(false);
  const titleId = useId();
  if (!said || kept || message.author.type !== "agent") return null;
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
          toast.show(
            res.scope === "work" && res.work
              ? t("copyCraft.standing.savedWork", { name, kind: kindWord(res.work).toLocaleLowerCase() })
              : t("copyCraft.standing.savedConversation", { name }),
            "info",
            undefined,
            res.keptHere ? t(`copyCraft.standing.keptHere.${res.keptHere}`) : undefined,
          );
        },
      },
    );
  };
  if (!open)
    return (
      <Button size="sm" variant="ghost" icon="bulb" className="copy-craft__offer" onClick={() => setOpen(true)}>
        {t("copyCraft.standing.offer")}
      </Button>
    );
  return (
    <section className="copy-craft__panel" aria-labelledby={titleId}>
      <h4 id={titleId} className="copy-craft__title">
        {t("copyCraft.standing.title")}
      </h4>
      <blockquote className="copy-craft__said" aria-label={t("copyCraft.standing.said")}>
        {said}
      </blockquote>
      <OptionList<Choice>
        aria-labelledby={titleId}
        value={choice}
        onValueChange={setChoice}
        options={[
          { value: "now", title: t("copyCraft.standing.now"), description: t("copyCraft.standing.nowHint") },
          {
            value: "conversation",
            title: t("copyCraft.standing.conversation"),
            description: t("copyCraft.standing.conversationHint"),
          },
          {
            value: "work",
            title: t("copyCraft.standing.work"),
            description: t("copyCraft.standing.workHint"),
            children: (
              <Segmented
                size="sm"
                label={t("copyCraft.standing.kind")}
                value={work}
                onValueChange={setWork}
                options={WORK_KINDS.map((k) => ({ value: k, label: kindWord(k) }))}
              />
            ),
          },
        ]}
      />
      {name && choice !== "now" && <p className="copy-craft__hint">{t("copyCraft.standing.who", { name })}</p>}
      <div className="ac-acts">
        <Button size="sm" variant="primary" loading={keep.isPending} disabled={keep.isPending} onClick={save}>
          {choice === "now" ? t("copyCraft.standing.done") : t("copyCraft.standing.save")}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
          {t("copyCraft.standing.cancel")}
        </Button>
      </div>
    </section>
  );
}
