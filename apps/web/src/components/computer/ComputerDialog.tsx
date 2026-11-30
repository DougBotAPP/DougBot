import type { Agent } from "@dougbot/client";
import { entryLine, entryState } from "@dougbot/client/lib/agent-computer";
import { computerName } from "@dougbot/client/lib/computer";
import { type Seat, screenId } from "@dougbot/client/lib/seat";
import { SeatContext } from "@dougbot/client/lib/seat-context";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { Button, gradientOf } from "@dougbot/ui";
import { type CSSProperties, lazy, type ReactNode, Suspense, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { type EntrySignal, QueueButton, useAgentMachineId } from "@/components/ComputerQueue";
import { useDirectory } from "@/hooks/useDirectory";
import { useOrg } from "../org-context";
import { colorOf } from "../Sky";
import { type AgentComputerView, useAgentComputer } from "./facts";
import { type OpenComputer, OpenComputerContext, OpenedComputerContext, useOpenComputer } from "./open";

const LazyComputerDialog = lazy(() => import("./ComputerDialogModal").then((m) => ({ default: m.ComputerDialog })));

export function ComputerDialog(props: { agent: Agent; open: boolean; onClose: () => void }) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyComputerDialog {...props} />
    </Suspense>
  );
}

/**
 * The computer in the agent's DM header: while turns wait for its computer, "Computador · 4 aguardando" opening the
 * line (with a way on to the computer for whoever may watch it), else, for whoever may watch it, the computer's icon
 * opening the same dialog in place, with a dot while the agent needs someone (amber) or works on it (its color).
 * `queueOnly`: just that line.
 */
export function ComputerButton({ agent, queueOnly }: { agent: Agent; queueOnly?: boolean }) {
  const view = useAgentComputer(agent);
  const openComputer = useOpenComputer();
  const signal = useEntrySignal(agent, view);
  const watch = view.ready && !view.forbidden && view.facts;
  return (
    <QueueButton
      machineId={useAgentMachineId(agent.id)}
      signal={watch ? signal : undefined}
      idle={watch && !queueOnly ? <WatchButton agent={agent} signal={signal} /> : null}
      onOpenComputer={watch ? () => openComputer(agent.id) : undefined}
    />
  );
}

/** What the DM header's computer button signals: its dot's state and the line a screen reader hears with it. */
function useEntrySignal(agent: Agent, view: AgentComputerView): EntrySignal {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const f = view.facts;
  if (!f) return {};
  const entry = entryState(f);
  const state =
    entry.kind === "needsYou" || entry.kind === "needsOther"
      ? "waiting"
      : entry.kind === "working" || entry.kind === "you" || entry.kind === "other"
        ? "live"
        : undefined;
  if (!state) return {};
  return {
    state,
    style: state === "live" ? ({ "--dot": gradientOf(colorOf(agent))[0] } as CSSProperties) : undefined,
    line: entryLine(t, entry, {
      edition: f.edition,
      locale: i18n.language,
      computer: computerName(t, org.name, view.machine, isPersonal(org)),
      lastSeenAt: null,
      person: (id) => dir.memberById.get(id)?.name ?? t("channel.unknownPerson"),
      step: null,
      emailPromised: false,
    }),
  };
}

function WatchButton({ agent, signal }: { agent: Agent; signal: EntrySignal }) {
  const { t } = useTranslation();
  const openComputer = useOpenComputer();
  return (
    <Button
      variant="ghost"
      iconOnly
      icon="computer"
      className="channel__icon dm-computer"
      aria-label={t("agentComputer.button")}
      // Its state for screen readers off the keys' focus too; the kit's tip says name and state on hover and focus.
      aria-description={signal.line}
      title={signal.line ? `${t("agentComputer.button")}\n${signal.line}` : undefined}
      data-state={signal.state}
      style={signal.style}
      onClick={() => openComputer(agent.id)}
    />
  );
}

/**
 * One computer dialog for the workspace: its agent page's entry, the DM's button, a computer's page and the
 * chat's cards open an agent's computer here, in place.
 */
export function ComputerDialogProvider({ children }: { children: ReactNode }) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const [opened, setOpened] = useState<{ agentId: string; seat?: Seat } | null>(null);
  const agent = opened ? dir.agentById.get(opened.agentId) : undefined;
  const open = useCallback<OpenComputer>((agentId, seat) => setOpened({ agentId, ...(seat ? { seat } : {}) }), []);
  const close = useCallback(() => setOpened(null), []);
  const seatOf = useMemo(
    () => (opened?.seat ? { agentId: opened.agentId, seat: opened.seat } : undefined),
    [opened?.agentId, opened?.seat],
  );
  return (
    <OpenComputerContext.Provider value={open}>
      <OpenedComputerContext.Provider value={agent ? agent.id : null}>{children}</OpenedComputerContext.Provider>
      {agent && (
        // The right hand's shared place is another screen than the viewer's own: everything the dialog reads and does
        // goes to the one it was opened for.
        <SeatContext.Provider value={seatOf}>
          <ComputerDialog key={screenId(agent.id, opened?.seat)} agent={agent} open onClose={close} />
        </SeatContext.Provider>
      )}
    </OpenComputerContext.Provider>
  );
}
