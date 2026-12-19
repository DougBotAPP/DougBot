/*
 * The panel's own line to the server (docs/adr/doug-0079-person-browser.md, addendum 2026-12-07): the app API with the
 * person's cookie (the extension holds the server's host permission, so Chrome sends it), JSON only, from the
 * extension's origin, which the server accepts for the extensions named in `BROWSER_EXTENSION_IDS`. No app in a frame:
 * the panel is its own small screen for working in the browser.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface Api {
  origin: string;
  get<T>(path: string): Promise<T>;
  send<T>(method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, json?: unknown): Promise<T>;
}

export function createApi(origin: string): Api {
  async function call<T>(method: string, path: string, json?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${origin}/api/app${path}`, {
        method,
        credentials: "include",
        headers: json === undefined ? {} : { "content-type": "application/json" },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new ApiError(0, "network", error instanceof Error ? error.message : String(error));
    }
    if (res.status === 204) return undefined as T;
    const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    if (!res.ok) {
      throw new ApiError(res.status, body?.error?.code ?? `http_${res.status}`, body?.error?.message ?? res.statusText);
    }
    return body as T;
  }
  return {
    origin,
    get: (path) => call("GET", path),
    send: (method, path, json) => call(method, path, json),
  };
}

// ── What the panel reads ─────────────────────────────────────────────────────────────────────────────────────────────

export interface Org {
  id: string;
  name: string;
}

export interface Agent {
  id: string;
  name: string;
  handle: string;
  /** What it does in the team ("Gerente da operação"), shown beside its name. */
  role?: string | null;
  canTalk?: boolean;
  builtin?: unknown;
  appearance?: { color?: string };
  photo?: string | null;
  /** Its API model (`auto`: each run picks), when `brain.kind` is `model`; a computer's brain otherwise. */
  model?: string | null;
  /** `maker`: on Automático, the API maker its models come from (whose logo the app shows beside it). */
  brain?: { kind?: string; maker?: string } | null;
  /** Whether this person may change it (its AI among the rest). */
  canEdit?: boolean;
}

/** An agent's AI as the app's picker reads it (`GET …/agents/{id}/brain`, the `AgentBrain` schema). */
export interface AgentBrain {
  brain: string;
  model: string | null;
  effectiveModel?: string | null;
  effort?: string | null;
  canEdit?: boolean;
  options?: {
    kind: string;
    available: boolean;
    defaultModel?: string | null;
    models: { value: string; label: string; recommended?: boolean }[];
  }[];
}

export async function brainOf(api: Api, orgId: string, agentId: string): Promise<AgentBrain> {
  return api.get<AgentBrain>(`/organizations/${orgId}/agents/${agentId}/brain`);
}

/** Changes a computer brain's model or effort (`PUT …/brain`), as the app's `modelPickerSave` does. */
export async function setBrain(
  api: Api,
  orgId: string,
  agentId: string,
  body: { brain: string; model?: string | null; effort?: string },
): Promise<void> {
  await api.send("PUT", `/organizations/${orgId}/agents/${agentId}/brain`, body);
}

/** A model the workspace can use, as the app's picker lists it (`GET …/models`). */
export interface ModelChoice {
  id: string;
  label: string;
  provider: string;
}

export async function modelsOf(api: Api, orgId: string): Promise<ModelChoice[]> {
  const out = await api.get<{ models: (ModelChoice & { available: boolean })[] }>(`/organizations/${orgId}/models`);
  return (out.models ?? []).filter((m) => m.available).map(({ id, label, provider }) => ({ id, label, provider }));
}

/** The workspace's provider keys, to keep an agent on a key of its new model's provider. Null: not readable here. */
export async function keysOf(api: Api, orgId: string): Promise<{ id: string; provider: string }[] | null> {
  const out = await api
    .get<{ credentials: { id: string; provider: string; revokedAt: string | null }[] }>(
      `/organizations/${orgId}/credentials`,
    )
    .catch(() => null);
  return out ? out.credentials.filter((c) => !c.revokedAt) : null;
}

export interface Message {
  id: string;
  channelId: string;
  threadId: string | null;
  author: { type: "person" | "agent" | "system"; id?: string };
  body: string;
  agentRunId?: string | null;
  clientId?: string | null;
  meta?: Record<string, unknown> | null;
  createdAt: string;
}

export async function myOrgs(api: Api): Promise<Org[]> {
  const me = await api.get<{ organizations: Org[] }>("/me");
  return me.organizations ?? [];
}

export async function agentsOf(api: Api, orgId: string): Promise<Agent[]> {
  const out = await api.get<{ agents: Agent[] }>(`/organizations/${orgId}/agents`);
  return (out.agents ?? []).filter((a) => a.canTalk !== false);
}

/**
 * The panel's own conversation with an agent (docs/adr/doug-0078-browser-extension.md, addendum 2026-12-18): its
 * sessions and history stay out of the DM the apps open. A server from before that opens the apps' DM, as it did.
 */
export async function dmWith(api: Api, orgId: string, agentId: string): Promise<string> {
  const out = await api.send<{ channelId: string }>("POST", `/organizations/${orgId}/dms`, {
    agentId,
    surface: "chrome",
  });
  return out.channelId;
}

/**
 * A panel session (docs/adr/doug-0079-person-browser.md, addendum 2026-12-11): a thread of the person's DM with the
 * agent, its root marked `panelSession`. `working` while a run of it is under way, `waiting` while one waits on the
 * person (an approval, a question).
 */
export interface PanelSession {
  id: string;
  channelId: string;
  agentId: string | null;
  title: string;
  startedAt: string;
  lastAt: string;
  state: "working" | "waiting" | "idle";
  tabLink: string | null;
  openedByAgentId: string | null;
}

/** The person's latest panel sessions in this workspace, newest activity first. */
export async function panelSessionsOf(api: Api, orgId: string): Promise<PanelSession[]> {
  const out = await api.get<{ sessions: PanelSession[] }>(`/organizations/${orgId}/panel-sessions`);
  return out.sessions ?? [];
}

/** One session's messages: its root, then its latest replies, oldest first. */
export async function threadOf(api: Api, orgId: string, channelId: string, root: string): Promise<Message[]> {
  const out = await api.get<{ messages: Message[] }>(
    `/organizations/${orgId}/channels/${channelId}/messages?threadId=${root}&limit=200`,
  );
  return out.messages ?? [];
}

export async function socketTicket(api: Api, orgId: string): Promise<string> {
  const out = await api.send<{ ticket: string }>("POST", "/realtime/ticket", { orgId });
  return out.ticket;
}
