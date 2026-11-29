import { el, t } from "./setup";
import { capture, finalStep, forgetTab, look, perform, type TabAction } from "./tab-driver";

/*
 * Agents acting in the person's tabs (docs/adr/doug-0079-person-browser.md), the panel's side: it answers the calls
 * the server sends through the app in its frame. Nothing happens until the person says yes in the panel's own bar
 * ("Ana quer usar suas abas nesta janela", Chrome's debugger asked for on that click); then each agent works in a
 * tab of its own, in a group named after it, Chrome's "started debugging this browser" bar shows over the page, and
 * Parar (or Chrome's Cancel) ends it all at once: the tabs are let go and every later call is refused.
 */

export interface AgentCall {
  agent: { id: string; name: string };
  op: "ask" | "look" | "act" | "capture";
  action?: TabAction & { kind: string };
  settle?: boolean;
}

export type CallReply =
  | { ok: true; allowed?: boolean; look?: unknown; image?: unknown }
  | { ok: false; error: string; code?: "stopped" | "refused" | "no_tab" | "busy" | "declined" };

/**
 * How agents act once allowed (docs/adr/doug-0079-person-browser.md): `approve` stops at the step that can't be undone
 * (a form's submit, send, pay, delete, publish…) and asks the person in the panel; `auto` does it all. The person's
 * choice, kept in the extension.
 */
export type AgentMode = "approve" | "auto";
const MODE_KEY = "agentMode";
/** How long the panel waits for Aprovar before the step is taken as a no (the server waits a little longer). */
const CONFIRM_MS = 170_000;

export function callOf(v: unknown): AgentCall | null {
  if (!v || typeof v !== "object") return null;
  const c = v as Record<string, unknown>;
  const agent = c.agent as Record<string, unknown> | undefined;
  if (!agent || typeof agent.id !== "string" || typeof agent.name !== "string") return null;
  if (c.op !== "ask" && c.op !== "look" && c.op !== "act" && c.op !== "capture") return null;
  const out: AgentCall = { agent: { id: agent.id, name: agent.name.slice(0, 80) }, op: c.op };
  if (c.op === "act") {
    const a = c.action as { kind?: unknown } | undefined;
    if (!a || typeof a !== "object" || typeof a.kind !== "string") return null;
    out.action = a as AgentCall["action"];
    out.settle = c.settle === true;
  }
  return out;
}

interface Deps {
  /** The panel's bar for agents (its own element, beside the one that asks to read a site). */
  bar(): HTMLElement | null;
  windowId(): number | undefined;
  /** The person's yes, Parar or a new mode: the app is told, and through it the server. */
  changed(): void;
}

export function createAgents(deps: Deps) {
  let allowed = false;
  let mode: AgentMode = "approve";
  void chrome.storage.local.get(MODE_KEY).then((v) => {
    mode = v[MODE_KEY] === "auto" ? "auto" : "approve";
    deps.changed();
  });
  /** What the bar shows when nothing else is asked: refreshed when the mode changes. */
  let resting: (() => void) | null = null;
  /** Each agent's tab in this window. */
  const tabs = new Map<string, number>();
  const attached = new Set<number>();
  let groupId: number | undefined;
  let pendingAsk: ((r: CallReply) => void) | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let idle: ReturnType<typeof setTimeout> | undefined;
  // The service worker lets the tabs go if the panel closes with them still attached.
  const port = chrome.runtime.connect({ name: "agents" });

  const show = (text: string, ...actions: HTMLElement[]) => {
    const b = deps.bar();
    if (!b) return;
    // The buttons stay together: when the row is narrow they go under the words as one group.
    b.replaceChildren(
      el("span", { className: "bar__text" }, text),
      el("span", { className: "bar__actions" }, ...actions),
    );
    b.hidden = false;
  };
  const hide = () => {
    const b = deps.bar();
    if (b) {
      b.hidden = true;
      b.replaceChildren();
    }
  };
  const stopButton = () =>
    el("button", { type: "button", className: "secondary small", onclick: () => void stop() }, t("agentStop"));
  /** The mode, as a button that switches it: "Aprovar envios" ⇄ "Automático". */
  const modeButton = () =>
    el(
      "button",
      {
        type: "button",
        className: "secondary small",
        title: t(mode === "approve" ? "modeApproveHint" : "modeAutoHint"),
        onclick: () => {
          mode = mode === "approve" ? "auto" : "approve";
          void chrome.storage.local.set({ [MODE_KEY]: mode });
          deps.changed();
          resting?.();
        },
      },
      t(mode === "approve" ? "modeApprove" : "modeAuto"),
    );
  const rest = (text: () => string) => {
    resting = () => show(text(), modeButton(), stopButton());
    resting();
  };
  const working = (name: string) => {
    rest(() => t("agentWorking", name));
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => allowed && rest(() => t("agentAllowed")), 15_000);
  };

  /** "Aprovar envios": the person says yes to the step that can't be undone, or no (or nothing in time). */
  function confirmStep(name: string, label: string): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (yes: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resting?.();
        resolve(yes);
      };
      const timer = setTimeout(() => finish(false), CONFIRM_MS);
      resting = null;
      show(
        t("agentConfirm", [name, label]),
        el("button", { type: "button", className: "primary small", onclick: () => finish(true) }, t("agentApprove")),
        el("button", { type: "button", className: "secondary small", onclick: () => finish(false) }, t("agentDecline")),
      );
    });
  }

  async function stop() {
    allowed = false;
    if (idle) clearTimeout(idle);
    for (const tabId of attached) await chrome.debugger.detach({ tabId }).catch(() => undefined);
    attached.clear();
    port.postMessage({ attached: [] });
    tabs.clear();
    resting = null;
    hide();
    deps.changed();
  }

  function ask(name: string): Promise<CallReply> {
    if (allowed) return Promise.resolve({ ok: true, allowed: true });
    pendingAsk?.({ ok: false, error: "asked again", code: "refused" });
    return new Promise((resolve) => {
      pendingAsk = resolve;
      const answer = (r: CallReply) => {
        if (pendingAsk === resolve) pendingAsk = null;
        resolve(r);
      };
      show(
        t("agentAsk", name),
        el(
          "button",
          {
            type: "button",
            className: "primary small",
            // Asked straight from the click (a request after an await is refused).
            onclick: () =>
              void chrome.permissions.request({ permissions: ["debugger"] }).then((granted) => {
                if (!granted) {
                  hide();
                  return answer({ ok: true, allowed: false });
                }
                allowed = true;
                deps.changed();
                rest(() => t("agentAllowed"));
                answer({ ok: true, allowed: true });
              }),
          },
          t("allow"),
        ),
        el(
          "button",
          {
            type: "button",
            className: "secondary small",
            onclick: () => {
              hide();
              answer({ ok: true, allowed: false });
            },
          },
          t("notNow"),
        ),
        modeButton(),
      );
    });
  }

  async function tabFor(agent: AgentCall["agent"], opening: boolean): Promise<number> {
    const known = tabs.get(agent.id);
    if (known !== undefined && (await chrome.tabs.get(known).catch(() => null))) return known;
    let tab: chrome.tabs.Tab | undefined;
    const [active] = await chrome.tabs.query({ active: true, windowId: deps.windowId() });
    if (opening || !active?.id || !/^https?:/i.test(active.url ?? "")) {
      tab = await chrome.tabs.create({
        url: "about:blank",
        windowId: deps.windowId(),
        active: true,
        ...(active ? { index: active.index + 1 } : {}),
      });
    } else tab = active;
    if (tab.id === undefined) throw new Error("Chrome didn't open a tab");
    tabs.set(agent.id, tab.id);
    // The agent's tabs in a group of their own, named after the agent: the person sees which tabs it has.
    try {
      groupId = await chrome.tabs.group({
        tabIds: [tab.id],
        ...(groupId !== undefined ? { groupId } : { createProperties: { windowId: deps.windowId() } }),
      });
      await chrome.tabGroups.update(groupId, { title: `DougBot · ${agent.name}`, color: "purple" });
    } catch {
      groupId = undefined;
    }
    return tab.id;
  }

  async function attach(tabId: number) {
    if (attached.has(tabId)) return;
    await chrome.debugger.attach({ tabId }, "1.3");
    attached.add(tabId);
    port.postMessage({ attached: [...attached] });
  }

  chrome.debugger.onDetach.addListener((source, reason) => {
    if (source.tabId === undefined || !attached.has(source.tabId)) return;
    attached.delete(source.tabId);
    forgetTab(source.tabId);
    // Cancel on Chrome's own bar is the person's stop.
    if (reason === "canceled_by_user") void stop();
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    attached.delete(tabId);
    forgetTab(tabId);
    for (const [agent, id] of tabs) if (id === tabId) tabs.delete(agent);
  });

  async function handle(call: AgentCall): Promise<CallReply> {
    if (call.op === "ask") return ask(call.agent.name);
    if (!allowed) return { ok: false, error: "the person stopped agents in this window", code: "stopped" };
    const opening = call.op === "act" && call.action?.kind === "open";
    const tabId = await tabFor(call.agent, opening);
    await attach(tabId);
    working(call.agent.name);
    if (call.op === "look") return { ok: true, look: await look(tabId) };
    if (call.op === "capture") return { ok: true, image: await capture(tabId) };
    const action = call.action as TabAction;
    if (mode === "approve") {
      const label = await finalStep(tabId, action).catch(() => null);
      if (label !== null && !(await confirmStep(call.agent.name, label))) {
        working(call.agent.name);
        return {
          ok: false,
          code: "declined",
          error: `The person said no to "${label}" in their browser (Aprovar envios): it wasn't done. Don't try it again; ask them in the chat what to change.`,
        };
      }
      working(call.agent.name);
    }
    const out = await perform(tabId, action, call.settle === true);
    return { ok: true, ...(out ? { look: out } : {}) };
  }

  return {
    get allowed() {
      return allowed;
    },
    get mode() {
      return mode;
    },
    /** One call at a time: a plan's steps come in order, and two agents don't type over each other. */
    answer(call: AgentCall): Promise<CallReply> {
      const next = queue.then(() =>
        handle(call).catch((error: unknown) => ({
          ok: false as const,
          error: error instanceof Error ? error.message : String(error),
        })),
      );
      queue = next.catch(() => undefined);
      return next;
    },
    stop,
  };
}
