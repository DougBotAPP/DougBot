import { Button, codeAndBold, Icon, SwapLabel } from "@dougbot/ui";
import { parseMarkdown, plainLine } from "@dougbot/ui/markdown";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useHost } from "../app";
import type { PointerCreateTaskResult, PointerMessage, PointerPollResult, ScreenHitTarget } from "../host/types";
import { prefersReducedMotion } from "../notch/spring-motion";

const pointRoles = new Map<string, [string, string]>([
  ["button", ["Botão", "Button"]],
  ["checkbox", ["Caixa de seleção", "Checkbox"]],
  ["radio", ["Opção", "Option"]],
  ["switch", ["Interruptor", "Switch"]],
  ["tab", ["Aba", "Tab"]],
  ["link", ["Link", "Link"]],
  ["menu", ["Menu", "Menu"]],
  ["menuitem", ["Item de menu", "Menu item"]],
  ["textbox", ["Campo de texto", "Text field"]],
  ["searchbox", ["Busca", "Search field"]],
  ["slider", ["Controle deslizante", "Slider"]],
  ["combobox", ["Lista suspensa", "Dropdown"]],
  ["listbox", ["Lista", "List"]],
  ["option", ["Opção", "Option"]],
  ["treeitem", ["Item", "Item"]],
  ["spinbutton", ["Campo numérico", "Number field"]],
]);

export function PointDestination({
  card,
  pt,
}: {
  card: Pick<NonNullable<PointerPollResult["point"]>, "click" | "label">;
  pt: boolean;
}) {
  const [, computer, app, role, name] =
    /^([^·"\\]{1,48}) · ([^·"\\]{1,64}) · ([^·"\\]{1,32}) "([^"\\]{1,100})"$/u.exec(card.label) ?? [];
  const target = card.click ?? (computer && app && role && name ? { computer, app, button: name } : null);
  if (!target) return <bdi dir="auto">{card.label}</bdi>;
  const key = role
    ?.toLowerCase()
    .replace(/^ax|[ _-]/g, "")
    .replace(/^(pushbutton|botão)$/, "button")
    .replace(/^(textfield|edit)$/, "textbox");
  const kind = key && (pointRoles.get(key)?.[pt ? 0 : 1] ?? (pt ? "Controle" : "Control"));
  return (
    <section className="pt-confirm__target">
      <Icon name={card.click ? "pointerTool" : "fullscreen"} size={18} />
      <bdi dir="auto">{target.button}</bdi>
      <span>
        {!card.click && kind && (
          <>
            <bdi dir="auto">{kind}</bdi> ·{" "}
          </>
        )}
        <bdi dir="auto">{target.app}</bdi> · <bdi dir="auto">{target.computer}</bdi>
      </span>
    </section>
  );
}

const Reply = memo(function Reply({ body }: { body: string }) {
  return parseMarkdown(body, { ranges: true, breaks: true, answers: true }).map((block) => {
    const key = block.range[0];
    switch (block.type) {
      case "list": {
        const List = block.ordered ? "ol" : "ul";
        let offset = key;
        return (
          <List key={key} start={block.start}>
            {block.items.map((item) => {
              offset += item.length + 1;
              return <li key={offset}>{codeAndBold(item)}</li>;
            })}
          </List>
        );
      }
      case "heading":
        return <strong key={key}>{codeAndBold(block.text)}</strong>;
      case "code":
        return <pre key={key}>{block.text}</pre>;
      case "quote":
        return <blockquote key={key}>{codeAndBold(block.text)}</blockquote>;
      case "paragraph":
        return <p key={key}>{codeAndBold(block.text)}</p>;
      case "table":
        return <pre key={key}>{[block.header, ...block.rows].map((row) => row.join("  ")).join("\n")}</pre>;
      case "embed":
        return <p key={key}>{block.target}</p>;
      default:
        return null;
    }
  });
});

export function Activity({ voice = false }: { voice?: boolean }) {
  return (
    <span aria-hidden="true" className={`pt-activity${voice ? " pt-activity--voice" : ""}`}>
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

interface Actions {
  server: string;
  orgId: string;
  agentId: string;
  onOpen: (path?: string) => void;
  onError: (message: string | null) => void;
}

function ReplyActions({
  message,
  context,
  server,
  orgId,
  agentId,
  onOpen,
  onError,
}: Actions & {
  message: PointerMessage;
  context: ScreenHitTarget[];
}) {
  const { t } = useTranslation();
  const host = useHost();
  const [copied, setCopied] = useState(false);
  const [creating, setCreating] = useState(false);
  const [task, setTask] = useState<PointerCreateTaskResult | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timeout);
  }, [copied]);

  const copy = async (paste: boolean) => {
    onError(null);
    try {
      if (paste) {
        const result = await host.pointerPasteReply(message.body);
        if (!result.copied) throw new Error();
      } else await navigator.clipboard.writeText(message.body);
      setCopied(true);
    } catch {
      onError(t("desktop.pointer.copyFailed"));
    }
  };

  const createTask = async () => {
    if (task) return onOpen(task.path);
    if (creating) return;
    onError(null);
    setCreating(true);
    const subject = plainLine(message.body, 110) || t("desktop.pointer.taskTitle");
    const lines = context.map(
      (item, index) =>
        `- ${context.length > 1 ? `#${index + 1} ` : ""}**${item.app}**${item.label ? `: ${item.label}` : ""}`,
    );
    try {
      setTask(
        await host.pointerCreateTask({
          server,
          orgId,
          agentId,
          title: (context[0] ? `${context[0].app}: ${subject}` : subject).slice(0, 140),
          description: [...lines, "", message.body].join("\n").trim(),
        }),
      );
    } catch {
      onError(t("desktop.pointer.taskFailed"));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="pt-actions">
      <Button variant="ghost" size="sm" icon="reply" onClick={() => void copy(true)}>
        {t("desktop.pointer.paste")}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        icon={task ? "external" : "issues"}
        loading={creating}
        onClick={() => void createTask()}
      >
        {task ? t("desktop.pointer.task", { number: task.number }) : t("desktop.pointer.createTask")}
      </Button>
      <Button variant="ghost" size="sm" onClick={() => void copy(false)}>
        <SwapLabel
          icon="copy"
          altIcon="check"
          label={t("desktop.pointer.copy")}
          alt={t("desktop.pointer.copied")}
          showAlt={copied}
        />
      </Button>
    </div>
  );
}

export interface SentTurn {
  key: string;
  pins: ScreenHitTarget[];
}

export function Conversation({
  messages,
  turns,
  working,
  status,
  ...actions
}: Actions & {
  messages: PointerMessage[];
  turns: ReadonlyMap<string, SentTurn>;
  working: boolean;
  status: string | null;
}) {
  const stream = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const last = messages.at(-1);
  const latest = last && (turns.get(last.id)?.key ?? last.id);
  const mine = last?.authorType === "person";
  const { t, i18n } = useTranslation();
  const pt = i18n.language.startsWith("pt");
  const previous = useRef<string>(undefined);
  useLayoutEffect(() => {
    const list = stream.current;
    if (!list || previous.current === latest) return;
    previous.current = latest;
    if (away && !mine) return;
    const row = list.lastElementChild;
    if (row && !mine && row.clientHeight > list.clientHeight) list.scrollTop = (row as HTMLElement).offsetTop;
    else list.scrollTop = list.scrollHeight;
  }, [latest, mine, away]);

  let context: ScreenHitTarget[] = [];
  return (
    <div className="pt-stream" data-flow="stream">
      <div
        className="pt-messages"
        role="log"
        aria-label={t("desktop.pointer.conversation")}
        ref={stream}
        onScroll={(event) => {
          const list = event.currentTarget;
          setAway(list.scrollHeight - list.scrollTop - list.clientHeight > 40);
        }}
      >
        {messages.map((message) => {
          const turn = turns.get(message.id);
          if (turn?.pins.length) context = turn.pins;
          if (message.control) {
            const click = message.control.action === "click";
            return (
              <div key={message.id} className="pt-control-history">
                <Icon name="pointerTool" size={14} />
                <span>
                  {click
                    ? pt
                      ? "Pedido de clique"
                      : "Click requested"
                    : pt
                      ? "Pedido para apontar"
                      : "Pointing requested"}
                </span>
                <PointDestination card={message.control} pt={pt} />
              </div>
            );
          }
          if (!message.body.trim()) return null;
          if (message.authorType === "person") {
            const app = turn?.pins[0]?.app ?? message.screen?.app;
            return (
              <div key={turn?.key ?? message.id} className="pt-question">
                {app && (
                  <span className="pt-origin">
                    <Icon name={turn && turn.pins.length > 1 ? "layers" : "pointer"} size={14} />
                    <span>{app}</span>
                    {turn && turn.pins.length > 1 ? ` +${turn.pins.length - 1}` : ""}
                  </span>
                )}
                {message.body}
              </div>
            );
          }
          return (
            <div className="pt-response" key={message.id}>
              <div className="pt-prose">
                <Reply body={message.body} />
              </div>
              {message.authorType === "agent" && <ReplyActions message={message} context={context} {...actions} />}
            </div>
          );
        })}
        {working && (
          <div role="status" className="pt-working">
            <Activity />
            <span key={status}>{status || t("desktop.pointer.thinking")}</span>
          </div>
        )}
      </div>
      {away && (
        <Button
          size="sm"
          className="pt-jump"
          icon="arrowDown"
          aria-label={t("desktop.pointer.toEnd")}
          onClick={() =>
            stream.current?.scrollTo({
              top: stream.current.scrollHeight,
              behavior: prefersReducedMotion() ? "instant" : "smooth",
            })
          }
        />
      )}
    </div>
  );
}
