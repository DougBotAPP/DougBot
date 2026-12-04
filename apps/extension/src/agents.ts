import {
  AGENT_MODE_KEY,
  AGENTS_PORT,
  type AgentMode,
  type FromPanelPort,
  parseAgentMode,
  type ToPanelPort,
} from "./settings";
import { el, t } from "./setup";
import { capture, finalStep, forgetTab, look, perform, type TabAction } from "./tab-driver";

/*
 * Agents acting in the person's tabs (docs/adr/doug-0079-person-browser.md), the panel's side.
 * Coordinates with the service worker's debugger-hub, tab-cleanup, grouping, agent-window,
 * toolbar badges, and in-page top-layer status/approval card so the user always sees what an
 * agent is doing and can approve or stop from either the page or the side panel.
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

export type { AgentMode };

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

async function workerRpc<T = { ok: boolean; error?: string }>(
  op: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  const res = (await chrome.runtime.sendMessage({ __dougbotWorkerRpc: 1, op, ...payload })) as
    | ({ ok?: boolean; error?: string } & T)
    | undefined;
  if (res && res.ok === false) throw new Error(res.error || "worker request failed");
  return res as T;
}

export function createAgents(deps: Deps) {
  let allowed = false;
  let mode: AgentMode = "approve";
  let currentWorking: string | null = null;
  let currentAnnotate: { tabId: number | null; count: number } = { tabId: null, count: 0 };

  void chrome.storage.local.get(AGENT_MODE_KEY).then((v) => {
    mode = parseAgentMode(v[AGENT_MODE_KEY]);
    deps.changed();
  });

  /** What the bar shows when nothing else is asked: refreshed when the mode changes. */
  let resting: (() => void) | null = null;
  /** Each agent's tab in this session. */
  const tabs = new Map<string, number>();
  const attached = new Set<number>();
  let pendingAsk: ((r: CallReply) => void) | null = null;
  let pendingApproval: { tabId: number; finish: (yes: boolean) => void } | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let idle: ReturnType<typeof setTimeout> | undefined;

  // Persistent reconnecting port to the service worker.
  let port: chrome.runtime.Port | null = null;
  const postToWorker = (msg: FromPanelPort) => {
    try {
      port?.postMessage(msg);
    } catch {
      // Reconnect will re-sync state.
    }
  };

  const connectWorker = () => {
    const next = chrome.runtime.connect({ name: AGENTS_PORT });
    port = next;
    postToWorker({ type: "agent-state", allowed, workingAgent: currentWorking });
    postToWorker({ type: "annotate-state", tabId: currentAnnotate.tabId, count: currentAnnotate.count });
    next.onMessage.addListener((raw) => {
      const msg = raw as ToPanelPort;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "stop-requested") {
        void stop(false);
      } else if (msg.type === "approval-decision") {
        if (pendingApproval && pendingApproval.tabId === msg.tabId) {
          pendingApproval.finish(msg.approved);
        }
      }
    });
    next.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port === next) setTimeout(connectWorker, 300);
    });
  };
  connectWorker();

  const show = (tone: "neutral" | "working" | "waiting", text: string, ...actions: HTMLElement[]) => {
    const b = deps.bar();
    if (!b) return;
    b.dataset.tone = tone;
    const dot = el("span", { className: "bar__dot" });
    b.replaceChildren(
      dot,
      el("span", { className: "bar__text" }, text),
      el("span", { className: "bar__actions" }, ...actions),
    );
    b.hidden = false;
  };
  const hide = () => {
    const b = deps.bar();
    if (b) {
      b.hidden = true;
      delete b.dataset.tone;
      b.replaceChildren();
    }
  };

  const settingsButton = () =>
    el(
      "button",
      {
        type: "button",
        className: "secondary small icon-btn",
        title: t("settingsPage"),
        onclick: () => void chrome.runtime.openOptionsPage(),
      },
      "⚙",
    );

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
          void chrome.storage.local.set({ [AGENT_MODE_KEY]: mode });
          deps.changed();
          resting?.();
        },
      },
      t(mode === "approve" ? "modeApprove" : "modeAuto"),
    );

  const rest = (tone: "neutral" | "working", text: () => string) => {
    resting = () => show(tone, text(), modeButton(), stopButton(), settingsButton());
    resting();
  };

  /** What the notch on the page says while the agent works there, in the panel's language. */
  const workingStatus = (name: string) => ({
    mode: "working" as const,
    agentName: name,
    statusText: t("agentWorking", name),
    stopText: t("agentStop"),
  });

  const working = (name: string, tabId?: number) => {
    currentWorking = name;
    postToWorker({ type: "agent-state", allowed, workingAgent: name });
    if (tabId !== undefined) {
      void workerRpc("page-status", { tabId, payload: workingStatus(name) }).catch(() => undefined);
    }
    rest("working", () => t("agentWorking", name));
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      if (!allowed) return;
      currentWorking = null;
      postToWorker({ type: "agent-state", allowed, workingAgent: null });
      if (tabId !== undefined) {
        void workerRpc("page-status", { tabId, payload: { mode: "clear" } }).catch(() => undefined);
      }
      rest("neutral", () => t("agentAllowed"));
    }, 15_000);
  };

  /**
   * "Aprovar envios": asks the person in BOTH the side panel bar and the in-page top-layer card.
   * Whichever button they click (with `event.isTrusted` on the page) resolves the step immediately.
   */
  function confirmStep(tabId: number, name: string, label: string): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false;
      const promptText = t("agentConfirm", [name, label]);
      const finish = (yes: boolean) => {
        if (done) return;
        done = true;
        if (pendingApproval?.finish === finish) pendingApproval = null;
        clearTimeout(timer);
        postToWorker({ type: "approval-state", waiting: null });
        void workerRpc("page-status", { tabId, payload: workingStatus(name) }).catch(() => undefined);
        resting?.();
        resolve(yes);
      };
      pendingApproval = { tabId, finish };
      const timer = setTimeout(() => finish(false), CONFIRM_MS);
      resting = null;

      postToWorker({ type: "approval-state", waiting: { agentName: name, label, tabId } });
      void workerRpc("page-status", {
        tabId,
        payload: {
          mode: "approval",
          agentName: name,
          label: promptText,
          approveText: t("agentApprove"),
          declineText: t("agentDecline"),
        },
      }).catch(() => undefined);

      show(
        "waiting",
        promptText,
        el("button", { type: "button", className: "primary small", onclick: () => finish(true) }, t("agentApprove")),
        el("button", { type: "button", className: "secondary small", onclick: () => finish(false) }, t("agentDecline")),
      );
    });
  }

  async function stop(notifyWorker = true) {
    allowed = false;
    currentWorking = null;
    if (idle) clearTimeout(idle);
    if (pendingApproval) pendingApproval.finish(false);
    for (const tabId of attached) forgetTab(tabId);
    attached.clear();
    tabs.clear();
    resting = null;
    hide();
    postToWorker({ type: "approval-state", waiting: null });
    postToWorker({ type: "agent-state", allowed: false, workingAgent: null });
    if (notifyWorker) {
      await workerRpc("detach-all").catch(() => undefined);
    }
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
        "waiting",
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
                ensureDebuggerDetachListener();
                allowed = true;
                postToWorker({ type: "agent-state", allowed: true, workingAgent: null });
                deps.changed();
                rest("neutral", () => t("agentAllowed"));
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
    const [active] = await chrome.tabs.query({ active: true, windowId: deps.windowId() });
    if (opening || !active?.id || !/^https?:/i.test(active.url ?? "")) {
      const opened = await workerRpc<{ ok: true; tabId: number }>("open-agent-tab", {
        agent,
        windowId: deps.windowId(),
      });
      tabs.set(agent.id, opened.tabId);
      return opened.tabId;
    }
    tabs.set(agent.id, active.id);
    await workerRpc("group-lent-tab", { tabId: active.id, agent }).catch(() => undefined);
    return active.id;
  }

  const hookedDetachEvents = new WeakSet<object>();
  const ensureDebuggerDetachListener = () => {
    const onDetachEvent = chrome.debugger?.onDetach;
    if (!onDetachEvent || hookedDetachEvents.has(onDetachEvent)) return;
    hookedDetachEvents.add(onDetachEvent);
    onDetachEvent.addListener((source, reason) => {
      if (source.tabId === undefined || !attached.has(source.tabId)) return;
      attached.delete(source.tabId);
      forgetTab(source.tabId);
      if (reason === "canceled_by_user") void stop(false);
    });
  };

  async function attach(tabId: number) {
    if (attached.has(tabId)) return;
    ensureDebuggerDetachListener();
    await workerRpc("attach", { tabId });
    attached.add(tabId);
  }

  ensureDebuggerDetachListener();
  chrome.permissions?.onAdded?.addListener((added) => {
    if (added.permissions?.includes("debugger")) ensureDebuggerDetachListener();
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    attached.delete(tabId);
    forgetTab(tabId);
    for (const [agent, id] of tabs) if (id === tabId) tabs.delete(agent);
  });

  // Stay in sync when the user changes approval mode from the Settings tab.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !(AGENT_MODE_KEY in changes)) return;
    const next = parseAgentMode(changes[AGENT_MODE_KEY]?.newValue);
    if (next === mode) return;
    mode = next;
    deps.changed();
    resting?.();
  });

  async function handle(call: AgentCall): Promise<CallReply> {
    if (call.op === "ask") return ask(call.agent.name);
    if (!allowed) return { ok: false, error: "the person stopped agents in this window", code: "stopped" };
    const opening = call.op === "act" && call.action?.kind === "open";
    const tabId = await tabFor(call.agent, opening);
    await attach(tabId);
    working(call.agent.name, tabId);
    if (call.op === "look") return { ok: true, look: await look(tabId) };
    if (call.op === "capture") return { ok: true, image: await capture(tabId) };
    const action = call.action as TabAction;
    if (mode === "approve") {
      const label = await finalStep(tabId, action).catch(() => null);
      if (label !== null && !(await confirmStep(tabId, call.agent.name, label))) {
        working(call.agent.name, tabId);
        return {
          ok: false,
          code: "declined",
          error: `The person said no to "${label}" in their browser (Aprovar envios): it wasn't done. Don't try it again; ask them in the chat what to change.`,
        };
      }
      working(call.agent.name, tabId);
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
    setAnnotateState(tabId: number | null, count: number) {
      currentAnnotate = { tabId, count };
      postToWorker({ type: "annotate-state", tabId, count });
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
