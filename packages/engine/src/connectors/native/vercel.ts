import type { ConnectionSecret } from "../connections";
import { json, type NativeCall, NativeError, type NativeService, type NativeTool, pageSize, str } from "./types";

/**
 * Vercel (ADR 0170, docs/adr/doug-0217-dev-area.md): projects, deployments, their build logs and domains, connected
 * with an access token made at vercel.com/account/tokens. Its MCP server only takes the clients Vercel approves, so
 * this reads Vercel's own REST API. A token reaches its account and the teams it was made for: a call without `team`
 * looks in all of them.
 */

const API = "https://api.vercel.com";
const TEAMS_MAX = 10;
const LOG_CHARS = 12_000;

interface VcTeam {
  id: string;
  slug: string;
  name?: string | null;
}
interface VcProject {
  id: string;
  name: string;
  framework?: string | null;
  link?: { type?: string; org?: string; repo?: string; productionBranch?: string } | null;
  updatedAt?: number;
  targets?: Record<string, { url?: string; readyState?: string } | null | undefined>;
}
interface VcDeployment {
  uid?: string;
  id?: string;
  name: string;
  url?: string | null;
  target?: string | null;
  state?: string;
  readyState?: string;
  created?: number;
  createdAt?: number;
  creator?: { username?: string };
  projectId?: string;
  inspectorUrl?: string | null;
  errorMessage?: string | null;
  alias?: string[];
  meta?: Record<string, string | undefined>;
}
interface VcEvent {
  type?: string;
  text?: string;
  payload?: { text?: string };
}

/** One call to Vercel. `writes`: a timeout may have happened on its side. */
async function vercelCall<T>(
  http: typeof fetch,
  secret: ConnectionSecret,
  path: string,
  query: Record<string, string | number | undefined> = {},
  body?: unknown,
): Promise<T> {
  if (!secret.apiKey) {
    throw new NativeError("connector.needs_reconnect", "Vercel's access token is missing: reconnect it.");
  }
  const url = new URL(path, API);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  let res: Response;
  try {
    res = await http(url.toString(), {
      method: body === undefined ? "GET" : "POST",
      signal: AbortSignal.timeout(30_000),
      headers: {
        authorization: `Bearer ${secret.apiKey}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw body === undefined
      ? new NativeError("connector.failed", "Vercel didn't answer. Try again in a minute.")
      : new NativeError(
          "connector.unknown_result",
          "Vercel didn't answer in time: it may have happened. Look at the deployments (list_deployments) before trying again.",
        );
  }
  const answer = (await res.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
  if (res.ok && answer !== null) return answer;
  // Promoting answers with no body.
  if (res.ok && body !== undefined) return {} as T;
  const said = (answer?.error?.message ?? `HTTP ${res.status}`).slice(0, 300);
  // Vercel answers a bad token with 403 and `invalidToken`; a 403 without it is a team or a project out of its reach.
  if (res.status === 401 || (answer?.error as { invalidToken?: boolean } | undefined)?.invalidToken) {
    throw new NativeError(
      "connector.needs_reconnect",
      "Vercel refused the access token (it expired or was deleted): someone who manages connectors reconnects it with a new one.",
    );
  }
  if (res.status === 429) {
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    const at = new Date(reset > 0 ? reset * 1000 : Date.now() + 60_000);
    throw new NativeError(
      "connector.rate_limited",
      `Vercel takes no more calls until ${at.toISOString().slice(11, 16)} UTC.`,
      at,
    );
  }
  if (res.ok || res.status >= 500) {
    throw new NativeError("connector.failed", "Vercel is having trouble right now. Try again in a minute.");
  }
  throw new NativeError("connector.refused", `Vercel refused it: "${said}"`);
}

/** `team_…` or a team's slug, as Vercel's query takes each. */
const teamQuery = (team: string): Record<string, string | undefined> =>
  !team ? {} : team.startsWith("team_") ? { teamId: team } : { slug: team };

const teamsOf = async (call: Pick<NativeCall, "http" | "secret">) =>
  (await vercelCall<{ teams?: VcTeam[] }>(call.http, call.secret, "/v2/teams", { limit: TEAMS_MAX })).teams ?? [];

/**
 * A read in one team, or in the account and each of its teams when none was named. One that refuses is left out while
 * another answers: a token made for one team can't read the rest.
 */
async function acrossTeams<T>(
  call: NativeCall,
  team: string,
  read: (query: Record<string, string | undefined>) => Promise<T[]>,
) {
  if (team) return (await read(teamQuery(team))).map((row) => ({ row, team }));
  const teams = await teamsOf(call);
  const places = [{ query: {}, team: undefined as string | undefined }].concat(
    teams.map((t) => ({ query: { teamId: t.id }, team: t.slug })),
  );
  const answers = await Promise.allSettled(places.map((p) => read(p.query)));
  if (answers.every((a) => a.status === "rejected")) throw (answers[0] as PromiseRejectedResult).reason;
  return answers.flatMap((a, i) =>
    a.status === "fulfilled" ? a.value.map((row) => ({ row, team: places[i]?.team })) : [],
  );
}

const when = (ms: number | undefined) => (ms ? new Date(ms).toISOString() : undefined);

const deploymentView = (d: VcDeployment, team?: string) => ({
  id: d.uid ?? d.id,
  project: d.name,
  ...(team ? { team } : {}),
  url: d.url ? `https://${d.url}` : undefined,
  state: d.readyState ?? d.state,
  target: d.target ?? "preview",
  branch: d.meta?.githubCommitRef ?? d.meta?.gitlabCommitRef,
  commit: d.meta?.githubCommitSha ?? d.meta?.gitlabCommitSha,
  message: d.meta?.githubCommitMessage ?? d.meta?.gitlabCommitMessage,
  by: d.creator?.username,
  created: when(d.created ?? d.createdAt),
  ...(d.inspectorUrl ? { details: d.inspectorUrl } : {}),
  ...(d.errorMessage ? { error: d.errorMessage } : {}),
});

const teamInput = {
  type: "string" as const,
  description: "The team's id or slug, as the lists give it. Leave out for the account's own.",
};
const deploymentInput = { type: "string" as const, minLength: 1, description: "Its id (dpl_…) or its address." };
const projectInput = { type: "string" as const, minLength: 1, description: "The project's id or name." };

/** A deployment's address or id as Vercel's path takes it. */
function deploymentRef(v: unknown): string {
  let s = str(v).trim();
  if (s.startsWith("https://")) s = s.slice(8);
  else if (s.startsWith("http://")) s = s.slice(7);
  // Strip from the first `/` on the final line, avoiding quadratic backtracking on `/\/.*$/`.
  const lineStart =
    Math.max(s.lastIndexOf("\n"), s.lastIndexOf("\r"), s.lastIndexOf("\u2028"), s.lastIndexOf("\u2029")) + 1;
  const slash = s.indexOf("/", lineStart);
  if (slash >= 0) s = s.slice(0, slash);
  return encodeURIComponent(s);
}

const tools: Record<string, NativeTool> = {
  list_projects: {
    description:
      "The account's Vercel projects, of every team it reaches: the repository, framework and production address.",
    input: {
      properties: {
        search: { type: "string", maxLength: 100 },
        team: teamInput,
        limit: { type: "integer", minimum: 1 },
      },
    },
    async run(input, call) {
      const rows = await acrossTeams(call, str(input.team), async (query) => {
        const answer = await vercelCall<{ projects?: VcProject[] }>(call.http, call.secret, "/v10/projects", {
          ...query,
          limit: pageSize(input.limit),
          search: str(input.search),
        });
        return answer.projects ?? [];
      });
      const seen = new Set<string>();
      return json(
        rows.flatMap(({ row: p, team }) => {
          if (seen.has(p.id)) return [];
          seen.add(p.id);
          return {
            id: p.id,
            name: p.name,
            ...(team ? { team } : {}),
            framework: p.framework ?? undefined,
            repository: p.link?.org && p.link.repo ? `${p.link.org}/${p.link.repo}` : p.link?.repo,
            production: p.targets?.production?.url ? `https://${p.targets.production.url}` : undefined,
            updated: when(p.updatedAt),
          };
        }),
      );
    },
  },
  list_deployments: {
    description:
      "Recent deployments, newest first: state (BUILDING, READY, ERROR, CANCELED), address, branch and commit. Filter by project, state or target.",
    input: {
      properties: {
        project: projectInput,
        team: teamInput,
        state: { type: "string", enum: ["BUILDING", "ERROR", "INITIALIZING", "QUEUED", "READY", "CANCELED"] },
        target: { type: "string", enum: ["production", "preview"] },
        limit: { type: "integer", minimum: 1 },
      },
    },
    async run(input, call) {
      const limit = pageSize(input.limit);
      const project = str(input.project);
      const rows = await acrossTeams(call, str(input.team), async (query) => {
        const answer = await vercelCall<{ deployments?: VcDeployment[] }>(call.http, call.secret, "/v6/deployments", {
          ...query,
          limit,
          state: str(input.state),
          target: str(input.target),
          ...(project.startsWith("prj_") ? { projectId: project } : project ? { app: project } : {}),
        });
        return answer.deployments ?? [];
      });
      const seen = new Set<string>();
      return json(
        rows
          .filter(({ row }) => {
            const id = row.uid ?? row.id ?? "";
            return seen.has(id) ? false : Boolean(seen.add(id));
          })
          .sort((a, b) => (b.row.created ?? b.row.createdAt ?? 0) - (a.row.created ?? a.row.createdAt ?? 0))
          .slice(0, limit)
          .map(({ row, team }) => deploymentView(row, team)),
      );
    },
  },
  get_deployment: {
    description: "One deployment by its id or its address: state, addresses, branch, commit and why it failed.",
    input: { properties: { deployment: deploymentInput, team: teamInput }, required: ["deployment"] },
    async run(input, call) {
      const d = await vercelCall<VcDeployment>(
        call.http,
        call.secret,
        `/v13/deployments/${deploymentRef(input.deployment)}`,
        teamQuery(str(input.team)),
      );
      return json({ ...deploymentView(d), addresses: d.alias?.map((a) => `https://${a}`) });
    },
  },
  get_deployment_build_logs: {
    description: "The end of a deployment's build log: where a failed build says why.",
    input: { properties: { deployment: deploymentInput, team: teamInput }, required: ["deployment"] },
    external: true,
    async run(input, call) {
      const events = await vercelCall<VcEvent[]>(
        call.http,
        call.secret,
        `/v3/deployments/${deploymentRef(input.deployment)}/events`,
        { ...teamQuery(str(input.team)), builds: 1, direction: "forward", follow: 0, limit: -1 },
      );
      const text = (Array.isArray(events) ? events : [])
        .flatMap((e) => (e.text ?? e.payload?.text ?? "").trimEnd() || [])
        .join("\n");
      if (!text) return { content: "This deployment has no build log." };
      return { content: text.length > LOG_CHARS ? `[…]\n${text.slice(-LOG_CHARS)}` : text };
    },
  },
  list_domains: {
    description: "A project's domains and whether each is verified.",
    input: { properties: { project: projectInput, team: teamInput }, required: ["project"] },
    async run(input, call) {
      const answer = await vercelCall<{
        domains?: { name: string; verified?: boolean; gitBranch?: string | null; redirect?: string | null }[];
      }>(call.http, call.secret, `/v9/projects/${encodeURIComponent(str(input.project))}/domains`, {
        ...teamQuery(str(input.team)),
        limit: 50,
      });
      return json(
        (answer.domains ?? []).map((d) => ({
          name: d.name,
          verified: d.verified,
          branch: d.gitBranch ?? undefined,
          redirects_to: d.redirect ?? undefined,
        })),
      );
    },
  },
  redeploy: {
    description: "Build and publish a deployment again, with the same code, where it was (preview or production).",
    input: { properties: { deployment: deploymentInput, team: teamInput }, required: ["deployment"] },
    async run(input, call) {
      const query = teamQuery(str(input.team));
      const was = await vercelCall<VcDeployment>(
        call.http,
        call.secret,
        `/v13/deployments/${deploymentRef(input.deployment)}`,
        query,
      );
      const made = await vercelCall<VcDeployment>(
        call.http,
        call.secret,
        "/v13/deployments",
        { ...query, forceNew: 1 },
        {
          name: was.name,
          deploymentId: was.id ?? was.uid,
          ...(was.target === "production" ? { target: "production" } : {}),
        },
      );
      return json(deploymentView(made));
    },
  },
  promote_deployment: {
    description: "Put a ready deployment on the project's production address, without building it again.",
    input: { properties: { deployment: deploymentInput, team: teamInput }, required: ["deployment"] },
    async run(input, call) {
      const query = teamQuery(str(input.team));
      const d = await vercelCall<VcDeployment>(
        call.http,
        call.secret,
        `/v13/deployments/${deploymentRef(input.deployment)}`,
        query,
      );
      if (!d.projectId) throw new NativeError("connector.refused", "Vercel didn't say which project it belongs to.");
      await vercelCall(call.http, call.secret, `/v10/projects/${d.projectId}/promote/${d.id ?? d.uid}`, query, {});
      return { content: `${d.name} is going to production with ${d.url ?? d.id}.` };
    },
  },
};

export const vercel: NativeService = {
  tools,
  async account(secret, http) {
    const { user } = await vercelCall<{ user?: { id?: string; uid?: string; username?: string; email?: string } }>(
      http,
      secret,
      "/v2/user",
    );
    const id = user?.id ?? user?.uid;
    if (!id) throw new NativeError("connector.refused", "Vercel didn't say whose token this is.");
    return { label: user?.username ?? user?.email ?? id, id };
  },
};
