import type { Database } from "@dougbot/db";
import type { DevAct, DevGitHubMiss } from "@dougbot/ui/dev-pull";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { connectorScope } from "../connectors/catalog";
import {
  activeConnections,
  type ConnectorConnection,
  type ConnectorDeps,
  GITHUB_APP_AUTH,
} from "../connectors/connections";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors";
import { connectionToken, githubHeaders } from "../git/branches";
import { type AppPermissions, appRepoToken, type GitHubAppConfig, type GitHubHttp } from "../git/github-app";
import { agentRepositoryList, parseRepo, repoInList } from "../git/repos";
import type { MissionRow } from "../missions";
import { standingRefusal } from "../standing";
import { freshGrantedKeys, isAllowed, toolAccess } from "../tools/scopes";

/**
 * GitHub as the DEV area calls it (docs/adr/doug-0217-dev-area.md): always for one mission's repository, through the
 * workspace's GitHub (the app's installation token where it is installed, else the connected account's), and only what
 * the mission's agent itself holds there: its repositories, and its scope for the tool that does the same. A person
 * never reaches through an agent what that agent wasn't given.
 */

export interface DevGitHubDeps {
  db: Database;
  connectors: ConnectorDeps;
  readonly app?: GitHubAppConfig | null;
  http: GitHubHttp;
}

/** What the agent must hold for each thing done here: the GitHub tool that does it and its scope. */
const ACTS = {
  read: { tool: "pull_request_read", scope: "pr.read" },
  push: { tool: "git_push", scope: "git.write" },
  open: { tool: "create_pull_request", scope: "pr.write" },
  update: { tool: "update_pull_request_branch", scope: "pr.write" },
  merge: { tool: "merge_pull_request", scope: "pr.merge" },
  rerun: { tool: "actions_run_trigger", scope: "actions.run" },
  issues: { tool: "list_issues", scope: "issues.read" },
} as const satisfies Record<DevAct, { tool: string; scope: string }>;

const PERMISSIONS: Record<DevAct, AppPermissions[]> = {
  // Most first: an installation that hasn't accepted one of them answers for the rest.
  read: [
    {
      contents: "read",
      pull_requests: "read",
      checks: "read",
      statuses: "read",
      actions: "read",
      deployments: "read",
    },
    { contents: "read", pull_requests: "read", checks: "read", statuses: "read" },
    { contents: "read", pull_requests: "read" },
  ],
  push: [{ contents: "write" }],
  open: [{ pull_requests: "write", contents: "read" }],
  update: [{ pull_requests: "write", contents: "write" }],
  merge: [
    { contents: "write", pull_requests: "write", workflows: "write" },
    { contents: "write", pull_requests: "write" },
  ],
  rerun: [{ actions: "write" }],
  issues: [{ issues: "read", pull_requests: "read" }, { issues: "read" }],
};

export type { DevAct, DevGitHubMiss } from "@dougbot/ui/dev-pull";

/** GitHub can't be reached for this, with why as a word the apps explain. */
export class DevGitHubError extends ConflictError {
  constructor(
    readonly miss: DevGitHubMiss,
    message: string,
  ) {
    super(message, `dev.github_${miss}`);
    this.name = "DevGitHubError";
  }
}

export async function githubConnection(db: Database, orgId: string) {
  return (await activeConnections(db, orgId)).find((c) => c.connector === "github") ?? null;
}

function abilitiesFromKeys(connection: ConnectorConnection | null, keys: Set<string>): Record<DevAct, boolean> {
  const has = (act: DevAct) =>
    Boolean(connection) &&
    isAllowed(
      toolAccess(keys, {
        name: ACTS[act].tool,
        scope: connectorScope("github", ACTS[act].scope),
        connectionId: connection?.id ?? null,
      }),
    );
  return {
    read: has("read"),
    push: has("push"),
    open: has("open"),
    update: has("update"),
    merge: has("merge"),
    rerun: has("rerun"),
    issues: has("issues"),
  };
}

/** What the agent may do on the workspace's GitHub, for the buttons and for each call. */
export async function devAbilities(
  db: Database,
  orgId: string,
  agentId: string,
  connection: ConnectorConnection | null,
): Promise<Record<DevAct, boolean>> {
  const keys = connection ? await freshGrantedKeys(db, orgId, agentId) : new Set<string>();
  return abilitiesFromKeys(connection, keys);
}

export interface DevGitHub {
  repo: string;
  /** A call under `/repos/{owner}/{name}`; null when GitHub didn't answer at all. */
  call(path: string, init?: { method?: string; body?: unknown }): Promise<Response | null>;
  /** The answer's body when GitHub said yes, else null. */
  get<T>(path: string): Promise<T | null>;
  token: string;
}

/** GitHub for `act` on `repo`, as this agent may; throws `DevGitHubError` saying why not. */
export async function devGitHub(
  deps: DevGitHubDeps,
  at: { orgId: string; agentId: string },
  repo: string,
  act: DevAct,
  preloaded?: { connection?: ConnectorConnection | null; abilities?: Record<DevAct, boolean> },
): Promise<DevGitHub> {
  const named = parseRepo(repo);
  if (!named) throw new DevGitHubError("repo_not_allowed", "Not a GitHub repository");
  const [connection, held, repos, keys] = await Promise.all([
    preloaded && "connection" in preloaded
      ? Promise.resolve(preloaded.connection ?? null)
      : githubConnection(deps.db, at.orgId),
    act !== "read" && act !== "issues" ? standingRefusal(deps.db, at.orgId, at.agentId) : Promise.resolve(null),
    agentRepositoryList(deps.db, at.orgId, at.agentId),
    preloaded?.abilities ? Promise.resolve(null) : freshGrantedKeys(deps.db, at.orgId, at.agentId),
  ]);
  if (!connection) throw new DevGitHubError("not_connected", "GitHub isn't connected to this workspace");
  if (held) throw held;
  if (!repoInList(repos, named.owner, named.repo)) {
    throw new DevGitHubError("repo_not_allowed", `${repo} isn't one of this agent's repositories`);
  }
  const abilities = preloaded?.abilities ?? abilitiesFromKeys(connection, keys ?? new Set());
  if (!abilities[act]) {
    throw new DevGitHubError("no_access", "This agent wasn't given this on GitHub");
  }
  const tenant = { db: deps.db, orgId: at.orgId };
  const app = deps.app ?? null;
  const got = app ? await appRepoToken(app, deps.http, tenant, named.owner, named.repo, PERMISSIONS[act]) : null;
  let token = got && "token" in got ? got.token : null;
  if (!token && connection.authType !== GITHUB_APP_AUTH) {
    token = await connectionToken(deps.connectors, connection).catch(() => null);
  }
  if (!token) {
    const miss = got && "miss" in got ? got.miss : "not_installed";
    throw miss === "unreachable"
      ? new DevGitHubError("unreachable", "GitHub didn't answer")
      : miss === "refused"
        ? new DevGitHubError("no_access", "The GitHub app wasn't given this permission")
        : new DevGitHubError("not_installed", `The GitHub app isn't installed on ${repo}`);
  }
  const auth = token;
  const base = `${deps.http.apiUrl}/repos/${encodeURIComponent(named.owner)}/${encodeURIComponent(named.repo)}`;
  const call: DevGitHub["call"] = (path, init = {}) =>
    deps.http
      .fetch(`${base}${path}`, {
        method: init.method ?? "GET",
        headers: { ...githubHeaders(auth), ...(init.body ? { "content-type": "application/json" } : {}) },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      })
      .catch(() => null);
  return {
    repo: `${named.owner}/${named.repo}`,
    call,
    get: async <T>(path: string) => {
      const res = await call(path);
      return res?.ok ? ((await res.json().catch(() => null)) as T | null) : null;
    },
    token: auth,
  };
}

/** GitHub's refusal of a write, in one sentence of its own (never a whole payload). */
export async function githubRefusal(res: Response | null): Promise<Error> {
  if (!res) return new DevGitHubError("unreachable", "GitHub didn't answer");
  const body = (await res.json().catch(() => null)) as { message?: unknown; errors?: unknown } | null;
  const first = Array.isArray(body?.errors) ? (body.errors[0] as { message?: unknown } | undefined) : undefined;
  const said = [body?.message, first?.message].filter((m): m is string => typeof m === "string").join(": ");
  const why = said.replace(/\s+/g, " ").slice(0, 300) || `GitHub answered ${res.status}`;
  if (res.status === 404) return new NotFoundError(why, "dev.github_missing", { why });
  if (res.status === 401 || res.status === 403) return new ForbiddenError(why, "dev.github_refused", { why });
  return new ConflictError(why, "dev.github_refused", { why });
}

/** A person's change through the DEV area, in the audit log under their name. */
export const auditDev = (
  db: Database,
  mission: Pick<MissionRow, "id" | "orgId">,
  userId: string,
  action: string,
  details: Record<string, unknown>,
) =>
  recordAudit(db, {
    orgId: mission.orgId,
    ...actingFor(userId),
    action,
    target: { type: "mission", id: mission.id },
    details,
  });
