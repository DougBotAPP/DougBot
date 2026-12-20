/**
 * The tray's per-agent Stop on Computer Use (`COMPUTER_USE_STOP_PROTOCOL` in `packages/adapters/src/machine-protocol.ts`):
 * the main process asks each runner which agents use the screen or a browser here (`computerUse.list`) and stops one
 * (`computerUse.stop`). A runner older than the protocol is never asked: its agents simply get no Stop in the menu.
 * Plain functions and one small class, so the menu and the asking are tested without Electron or a runner.
 */
import type { MenuItemConstructorOptions } from "electron";
import { validHomeId } from "./ids";

/**
 * The same number as `COMPUTER_USE_STOP_PROTOCOL`: the main process imports no workspace package, and a test holds the
 * two equal.
 */
export const COMPUTER_USE_STOP_PROTOCOL = 80;
/** How long the menu waits for a runner's answer before it takes none. */
export const ASK_MS = 3000;

export type StopOutcome = "paused" | "idle" | "unconfirmed";

export async function stopHomes(homes: readonly (Pick<RunnerAsks, "ask"> | null)[]): Promise<StopOutcome> {
  const replies = await Promise.all(
    homes.map(async (home) => {
      try {
        const reply = await home?.ask({ type: "desktop.stop" });
        if (typeof reply === "object" && reply && "stopped" in reply && typeof reply.stopped === "boolean")
          return reply.stopped;
      } catch {
        return null;
      }
      return null;
    }),
  );
  if (replies.includes(null)) return "unconfirmed";
  return replies.includes(true) ? "paused" : "idle";
}
/** The id a request from the main process carries, so its reply is taken here and never reaches the windows. */
const ASK_PREFIX = "tray-";
/** An agent's id as the menu carries it (a UUID, or another short id of letters, digits and dashes). */
const AGENT_ID = /^[A-Za-z0-9-]{1,64}$/;

/** One agent using the screen or a browser through one home's runner, as the tray lists it. */
export interface ComputerUseRow {
  homeId: string;
  agentId: string;
  agentName?: string;
  using: ("computer" | "browser")[];
}

/** Whether a runner's `hello` speaks the per-agent Stop. */
export function speaksComputerUse(hello: unknown): boolean {
  const protocol = (hello as { protocol?: unknown } | null)?.protocol;
  return typeof protocol === "number" && protocol >= COMPUTER_USE_STOP_PROTOCOL;
}

/** A runner's `computerUse.list` answer, read defensively: anything not in its shape is left out. */
export function rowsOf(homeId: string, data: unknown): ComputerUseRow[] {
  const agents = (data as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(agents)) return [];
  const rows: ComputerUseRow[] = [];
  for (const a of agents.slice(0, 20)) {
    const o = (a ?? {}) as Record<string, unknown>;
    if (typeof o.agentId !== "string" || !AGENT_ID.test(o.agentId)) continue;
    const using = Array.isArray(o.using)
      ? o.using.filter((u): u is "computer" | "browser" => u === "computer" || u === "browser")
      : [];
    if (using.length === 0) continue;
    const name = typeof o.agentName === "string" ? o.agentName.trim().slice(0, 60) : "";
    rows.push({ homeId, agentId: o.agentId, ...(name ? { agentName: name } : {}), using });
  }
  return rows;
}

/** The menu choice of a row's Stop (`menu-actions.ts` reads it back with `stopChoiceOf`). */
export const stopChoice = (row: ComputerUseRow): string => `cu:${row.homeId}:${row.agentId}`;

/** A Stop choice back into its home and agent; null for anything else. */
export function stopChoiceOf(id: string): { homeId: string; agentId: string } | null {
  const m = /^cu:([^:]+):([^:]+)$/.exec(id);
  if (!m?.[1] || !m[2] || !validHomeId(m[1]) || !AGENT_ID.test(m[2])) return null;
  return { homeId: m[1], agentId: m[2] };
}

/** The tray's items for the agents using the screen or a browser: one Stop each, under a separator. None: nothing. */
export function computerUseItems(
  rows: readonly ComputerUseRow[],
  say: (key: string) => string,
  choose: (id: string) => void,
): MenuItemConstructorOptions[] {
  if (rows.length === 0) return [];
  const label = (row: ComputerUseRow) => {
    const words = say("trayStopUse");
    const name = row.agentName ?? say("trayAnAgent");
    return words.includes("{agent}") ? words.replace("{agent}", name) : `${words} · ${name}`;
  };
  return [{ type: "separator" }, ...rows.map((row) => ({ label: label(row), click: () => choose(stopChoice(row)) }))];
}

/** Two lists of rows with the same agents and uses: the menu stays as it is. */
export const sameRows = (a: readonly ComputerUseRow[], b: readonly ComputerUseRow[]): boolean =>
  a.length === b.length &&
  a.every((row, i) => {
    const other = b[i];
    return (
      other !== undefined &&
      row.homeId === other.homeId &&
      row.agentId === other.agentId &&
      row.agentName === other.agentName &&
      row.using.join() === other.using.join()
    );
  });

/**
 * The main process's own requests to one runner: each gets an id of its own, its reply is taken here (`take`) and never
 * shown to the windows; no answer within `ASK_MS`, a failed reply or a write that fails all read as null.
 */
export class RunnerAsks {
  private seq = 0;
  private readonly waiting = new Map<
    string,
    { done: (value: unknown) => void; timer: ReturnType<typeof setTimeout> }
  >();
  constructor(
    private readonly write: (line: string) => void,
    private readonly timeoutMs = ASK_MS,
  ) {}

  ask(message: Record<string, unknown>): Promise<unknown> {
    this.seq += 1;
    const id = `${ASK_PREFIX}${this.seq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve(null);
      }, this.timeoutMs);
      this.waiting.set(id, { done: resolve, timer });
      try {
        this.write(JSON.stringify({ ...message, id }));
      } catch {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(null);
      }
    });
  }

  /** A line from the runner: true when it was the reply to one of these requests (the caller drops it then). */
  take(line: string): boolean {
    if (!line.includes(`"${ASK_PREFIX}`) || !line.includes('"reply"')) return false;
    let value: { type?: unknown; id?: unknown; ok?: unknown; data?: unknown };
    try {
      value = JSON.parse(line);
    } catch {
      return false;
    }
    if (value?.type !== "reply" || typeof value.id !== "string" || !value.id.startsWith(ASK_PREFIX)) return false;
    const waiting = this.waiting.get(value.id);
    if (waiting) {
      clearTimeout(waiting.timer);
      this.waiting.delete(value.id);
      waiting.done(value.ok === true ? (value.data ?? null) : null);
    }
    return true;
  }

  /** The runner went away: every request waiting reads as unanswered. */
  forget(): void {
    for (const { done, timer } of this.waiting.values()) {
      clearTimeout(timer);
      done(null);
    }
    this.waiting.clear();
  }
}
