import { type LiveWork, type Run, type RunStep, type ScreenKind, useCatalog, useRun } from "@dougbot/client";
import type { Activity } from "@dougbot/client/lib/activity";
import { type FailureCause, failureCause } from "@dougbot/client/lib/failure-cause";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { useSavedToolBlock } from "@dougbot/client/lib/reply-details";
import { simpleScreens } from "@dougbot/client/lib/simple-mode";
import {
  appKey,
  callLogo,
  formatDuration,
  formatLineTime,
  quietWork,
  showsActivity,
  type ToolItem,
  type ToolLine,
  taskToolItems,
  toolApps,
  toolCalls,
  toolHead,
  toolIcons,
  toolItemsLive,
  toolLineLabel,
  toolNow,
  toolWhy,
} from "@dougbot/client/lib/work";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { type AgentColor, Icon, PixelSpinner, ToolBlock, type ToolBlockItem, type ToolBlockLine } from "@dougbot/ui";
import type { TFunction } from "i18next";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ConnectorIcon } from "@/components/connector-icon";
import { CodePanel, OutputView } from "@/components/LiveCode";
import { useOrg } from "@/components/org-context";

/**
 * A call's logo: its service's mark as the connectors screens draw it (`callLogo`), or the icon of one of our tools.
 * The task manager draws what a task uses now with the same logos.
 */
export function useCallLogo() {
  const catalog = useCatalog().data?.connectors;
  return useCallback(
    (a: Activity) => {
      const logo = callLogo(a, catalog ?? []);
      if (logo.kind === "service") return <ConnectorIcon def={logo.def} label={logo.label} image={logo.image} />;
      return (
        <span className="tool-logo" aria-hidden="true">
          <Icon name={logo.kind === "mail" ? "mail" : toolIcons(a.kind)[0]} size={14} />
        </span>
      );
    },
    [catalog],
  );
}

const causeWords = (t: TFunction, cause: FailureCause | null) => (cause ? t(`approvals.cause.${cause}`) : null);

/** Build the input and answer paragraphs only when the line opens. */
function ToolAnswer({
  t,
  input,
  answered,
  failed,
}: {
  t: TFunction;
  input: string | null;
  answered: string | null;
  failed: boolean;
}) {
  return (
    <div className="ac-tools__io">
      {input && (
        <>
          <b>{t("chat.work.gave")}</b>
          <span>{input}</span>
        </>
      )}
      {answered && (
        <>
          <b>{failed ? t("chat.work.error") : t("chat.work.answered")}</b>
          <span>{answered}</span>
        </>
      )}
    </div>
  );
}

/** A line of the block from the shared model: its phrase, time, open view (code, output, what it got and gave). */
function blockLine(
  t: TFunction,
  locale: string,
  l: ToolLine,
  logo: ReactNode,
  personal = false,
  /**
   * Simple screens (`simpleScreens`): the line never opens. Every screen says the call in words, with no tool name
   * beside it; what it ran, got and gave is behind the line, for whoever chose the technical screens.
   */
  simple = false,
) {
  const output = l.output ?? [];
  const label = toolLineLabel(t, locale, l, simple);
  const why = toolWhy(t, l, personal);
  // What the tool answered, its own words when it failed: only in the open view, never under the line.
  const answered = l.result ?? why ?? l.why;
  const detail = simple ? undefined : l.code ? (
    <CodePanel code={l.code} output={output} live={l.state === "run"} />
  ) : output.length > 0 ? (
    <OutputView output={output} live={l.state === "run"} />
  ) : l.input || answered ? (
    <ToolAnswer t={t} input={l.input} answered={answered} failed={l.state === "fail"} />
  ) : undefined;
  const line: ToolBlockLine = {
    key: l.key,
    state: l.state,
    logo,
    label,
    time: l.ms !== null && l.state !== "run" ? formatLineTime(locale, l.ms) : undefined,
    count: l.count > 1 ? t("chat.work.times", { count: l.count }) : undefined,
    // Where the tool's own words name the way out (`failureCause`), that, in the person's words.
    why: l.state === "fail" ? (why ?? causeWords(t, failureCause(l.result ?? l.why))) : null,
    detail,
  };
  return line;
}

function useBlockItems(items: ToolItem[]): ToolBlockItem[] {
  const { t, i18n } = useTranslation();
  const logo = useCallLogo();
  const { org } = useOrg();
  const personal = isPersonal(org);
  const simple = simpleScreens(org);
  const locale = i18n.language;
  return useMemo(
    () =>
      items.map(
        (item): ToolBlockItem =>
          item.kind === "call"
            ? { kind: "line", line: blockLine(t, locale, item.line, logo(item.line), personal, simple) }
            : { kind: "note", key: item.key, node: item.text },
      ),
    [items, t, locale, logo, personal, simple],
  );
}

/**
 * The tools of a reply while it works (and kept after, `done`): one line saying what it does now, the apps'
 * logos and the steps, opening into every call; a single call is that call's own line. What it said between calls
 * is inside; the messages it read stay outside, under the block, so "Leu seu recado" is always in sight.
 */
export function LiveTools({
  work,
  kept,
  agentName,
  color,
  done,
  stopped,
  open = false,
  inDetails = false,
}: {
  agentName: string;
  color?: AgentColor;
  /** Stopped by someone: the call running then shows as stopped. */
  stopped?: boolean;
  /** Opens on its steps (the working bar's popover, opened to see them). */
  open?: boolean;
  /** Inside "Ver detalhes" (ADR doug-0046): the block alone, open, whatever the person's setting. */
  inDetails?: boolean;
} & ({ work: LiveWork[]; kept?: never; done?: boolean } | { work?: never; kept: ToolItem[]; done: true })) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const over = Boolean(stopped || done);
  const visible = !done || inDetails || showsActivity(org);
  const items = useMemo(() => (visible ? (kept ?? toolItemsLive(work, over)) : []), [visible, kept, work, over]);
  const blockItems = useBlockItems(items);
  const logo = useCallLogo();
  const calls = toolCalls(items);
  // Done, its tools are the summary the person chose not to see (`showActivity`).
  if (!visible) return null;
  // A lone quick read that only fed the answer: no card, as if it called nothing (once done, what it said on the way
  // is in its reply).
  const quiet = quietWork(items);
  const now = quiet ? null : toolNow(items);
  if (!now) {
    const said = quiet && done ? [] : items.filter((i) => i.kind === "say");
    // Nothing called yet: what it said, as lines.
    return said.length > 0 ? (
      <div className="live-work-notes">
        {said.map((i) => (
          <p key={i.key} className="live-work__say">
            {i.text}
          </p>
        ))}
      </div>
    ) : null;
  }
  const one = calls === 1;
  const head = toolHead(t, i18n.language, items, calls, done ? null : now, simpleScreens(org));
  return (
    <ToolBlock
      defaultOpen={open || inDetails}
      logos={toolApps(items).map((a) => <span key={appKey(a)}>{logo(a)}</span>)}
      head={head}
      // Its own line is closed until clicked, as the block it stands for (code that runs shows when opened).
      items={
        one
          ? blockItems.map((i) =>
              i.kind === "line" ? { ...i, line: { ...i.line, defaultOpen: open || inDetails } } : i,
            )
          : blockItems
      }
      color={color}
      label={t("chat.work.block", agentGrammar(agentName))}
      one={one}
    />
  );
}

/**
 * A task's steps in the task manager's panel (ADR 0128): the same block and lines as a reply's, open, from the task's
 * own steps (`useTaskSteps`). While it works, its last call still waiting for a result is the one running.
 */
export function TaskStepsBlock({
  steps,
  run,
  working,
  agentName,
  color,
}: {
  steps: RunStep[];
  run: Pick<Run, "createdAt" | "finishedAt">;
  working: boolean;
  agentName: string;
  color?: AgentColor;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const logo = useCallLogo();
  const items = useMemo(() => taskToolItems(steps, run, working), [steps, run, working]);
  const blockItems = useBlockItems(items);
  const calls = toolCalls(items);
  if (calls === 0) return null;
  const head = toolHead(t, i18n.language, items, calls, working ? toolNow(items) : null, simpleScreens(org));
  return (
    <ToolBlock
      defaultOpen
      logos={toolApps(items).map((a) => <span key={appKey(a)}>{logo(a)}</span>)}
      head={head}
      items={blockItems}
      color={color}
      label={t("chat.work.block", agentGrammar(agentName))}
    />
  );
}

/**
 * The tools of a saved reply: closed, "Usou 4 ferramentas · 12 s" with the apps' logos from `meta.work`; its
 * steps load from `GET …/runs/{id}` only when opened (one request per opened message). A single call is its own
 * line from `meta.work` ("Criou uma rotina"), opening on what it was given and answered.
 */
export function SavedTools({
  runId,
  meta,
  agentName,
  color,
  skipScreens = [],
  inDetails = false,
}: {
  runId: string;
  meta: Record<string, unknown> | undefined;
  agentName: string;
  color?: AgentColor;
  /** Screens whose calls have their own card on the message (`BrowserTrailCard`): left out here. */
  skipScreens?: ScreenKind[];
  /** Inside "Ver detalhes" (ADR doug-0046): shown whatever the person's setting, open, its steps loading at once. */
  inDetails?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const [open, setOpen] = useState(inDetails);
  const run = useRun(org.id, open ? runId : null);
  const logo = useCallLogo();
  const block = useSavedToolBlock(meta, run.data, skipScreens, "web", inDetails || showsActivity(org));
  const blockItems = useBlockItems(block?.items ?? []);
  if (!block) return null;
  const { calls, lone, apps, durationMs } = block;
  if (lone) {
    const line = blockLine(t, i18n.language, lone, logo(lone), isPersonal(org), simpleScreens(org));
    const wait = run.isError ? (
      t("chat.work.failed")
    ) : !run.data ? (
      <PixelSpinner size={14} color={color} label={t("common.loading")} />
    ) : undefined;
    return (
      <ToolBlock
        one
        logos={[]}
        head={{ text: line.label }}
        items={run.data && calls === 1 ? blockItems : [{ kind: "line", line: { ...line, detail: wait } }]}
        color={color}
        label={t("chat.work.block", agentGrammar(agentName))}
        // Its steps stay once loaded: closing the line doesn't change what it says.
        onToggle={(o) => o && setOpen(true)}
      />
    );
  }
  const status: ToolBlockItem[] = run.isError
    ? [{ kind: "note", key: "error", node: t("chat.work.failed") }]
    : !run.data
      ? [
          {
            kind: "note",
            key: "loading",
            node: <PixelSpinner size={14} color={color} label={t("common.loading")} />,
          },
        ]
      : [];
  return (
    <ToolBlock
      logos={apps.map((a) => <span key={appKey(a)}>{logo(a)}</span>)}
      head={{
        text: calls > 0 ? t("chat.work.used", { count: calls }) : t("chat.work.block", agentGrammar(agentName)),
        time: durationMs !== null ? formatDuration(t, durationMs) : undefined,
      }}
      items={status.length ? [...status, ...blockItems] : blockItems}
      color={color}
      label={t("chat.work.block", agentGrammar(agentName))}
      defaultOpen={inDetails}
      onToggle={setOpen}
    />
  );
}
