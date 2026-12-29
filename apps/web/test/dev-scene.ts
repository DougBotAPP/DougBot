import type { Agent, DevApi, DevChanges, DevIssue, DevLand, DevLocalProjects, DevPull, Mission } from "@dougbot/client";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState, withChatPrefs } from "./fake-api";

/** The DEV area's scene (docs/adr/doug-0217-dev-area.md): a shop with a mission in every state, its code and its PR. */

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const JUNIN = "00000000-0000-4000-8000-0000000de001";
const NILO = "00000000-0000-4000-8000-0000000de002";
const HEAD = "b4e219a0c5d1";

export const DEV_PATCH = `diff --git a/src/frete.ts b/src/frete.ts
index 1111111..2222222 100644
--- a/src/frete.ts
+++ b/src/frete.ts
@@ -8,4 +8,4 @@ import { centavos } from "./moeda";
 export function frete(total: number) {
   // total em centavos
-  return total >= 20000 ? 0 : 1800;
+  return total >= 16000 ? 0 : 1800;
 }
diff --git a/src/componentes/carrinho.tsx b/src/componentes/carrinho.tsx
index 3333333..4444444 100644
--- a/src/componentes/carrinho.tsx
+++ b/src/componentes/carrinho.tsx
@@ -41,3 +41,3 @@ export function Carrinho() {
       <p className="aviso">
-        Frete grátis a partir de R$ 200
+        Frete grátis a partir de R$ 160
       </p>
diff --git a/test/frete.test.ts b/test/frete.test.ts
new file mode 100644
index 0000000..5555555
--- /dev/null
+++ b/test/frete.test.ts
@@ -0,0 +1,4 @@
+test("grátis no limite", () => {
+  expect(frete(16000)).toBe(0);
+  expect(frete(15999)).toBe(1800);
+});
`;

export function devChanges(over: Partial<DevChanges> = {}): DevChanges {
  return {
    state: "ready",
    why: null,
    dir: "projetos/.missoes/frete-gratis",
    busy: false,
    changes: {
      branch: "doug/frete-gratis",
      head: HEAD,
      repo: "acme/loja",
      more: false,
      files: [
        { path: "src/frete.ts", status: "M", additions: 1, deletions: 1, loose: false },
        { path: "src/componentes/carrinho.tsx", status: "M", additions: 1, deletions: 1, loose: false },
        { path: "test/frete.test.ts", status: "A", additions: 4, deletions: 0, loose: false },
      ],
      commits: [
        { sha: HEAD, subject: "Frete grátis a partir de R$ 160", author: "Junin", at: ago(9) },
        { sha: "71c0d2e55aa1", subject: "Testes do limite de frete", author: "Junin", at: ago(14) },
      ],
    },
    ...over,
  };
}

/** Projects in the folders Ana allowed on her Mac (docs/adr/doug-0220-local-folder-and-cli.md). */
export const devLocal = (over: Partial<DevLocalProjects> = {}): DevLocalProjects => ({
  state: "ready",
  computer: { id: "mac", name: "Mac mini", os: "darwin", kind: "connected", system: false },
  folders: ["/Users/ana/projetos"],
  projects: [
    { path: "/Users/ana/projetos/blog", name: "blog", branch: "main", repo: null, loose: 0 },
    { path: "/Users/ana/projetos/clientes/site", name: "site", branch: "main", repo: "acme/site", loose: 3 },
    { path: "/Users/ana/projetos/pessoal/site", name: "site", branch: "novo", repo: null, loose: 0 },
  ],
  ...over,
});

/** The mission's copy of a project in the person's folder, with nothing of GitHub's. */
export function devFolderChanges(landed = false): DevChanges {
  const base = devChanges();
  const changes = base.changes as NonNullable<DevChanges["changes"]>;
  return { ...base, changes: { ...changes, repo: null, project: { branch: "main", landed } } };
}

/** The same folder with a change no commit has yet. */
export function devLoose(): DevChanges {
  const base = devChanges();
  const changes = base.changes as NonNullable<DevChanges["changes"]>;
  return { ...base, changes: { ...changes, files: changes.files.map((f, i) => ({ ...f, loose: i === 0 })) } };
}

const CAN = { read: true, push: true, open: true, update: true, merge: true, rerun: true, issues: true };

export function devPull(over: Partial<DevPull> = {}, pull: Partial<NonNullable<DevPull["pull"]>> = {}): DevPull {
  return {
    state: "ready",
    miss: null,
    repo: "acme/loja",
    branch: "doug/frete-gratis",
    baseBranch: "main",
    remoteSha: HEAD,
    remoteCommits: null,
    compareUrl: "https://github.com/acme/loja/compare/main...doug/frete-gratis",
    can: CAN,
    checks: [
      check("101", "testes", "passed", "6 testes em 41 s"),
      check("102", "lint", "passed", null),
      { ...check("s-3", "Vercel", "passed", "Deployment has completed"), actions: false },
    ],
    previews: [{ name: "Vercel", url: "https://loja-frete-gratis.vercel.app", state: "ready" }],
    pull: {
      number: 81,
      url: "https://github.com/acme/loja/pull/81",
      title: "Frete grátis a partir de R$ 160",
      state: "open",
      draft: false,
      author: "junin-doug",
      headSha: HEAD,
      baseBranch: "main",
      merge: "ready",
      additions: 6,
      deletions: 2,
      files: 3,
      commits: 2,
      methods: ["squash", "merge"],
      reviews: [
        {
          id: 1,
          login: "lia",
          state: "changes_requested",
          body: "Podemos incluir quem compra por R$ 150?",
          url: "https://github.com/acme/loja/pull/81#r1",
          at: ago(6),
        },
      ],
      comments: [
        {
          id: 7,
          login: "lia",
          path: "src/frete.ts",
          line: 10,
          body: "Esse valor merece um nome, não um número solto.",
          url: "https://github.com/acme/loja/pull/81#c7",
          at: ago(5),
        },
      ],
      ...pull,
    },
    ...over,
  };
}

export function check(id: string, name: string, status: DevPull["checks"][number]["status"], summary: string | null) {
  return {
    id,
    name,
    status,
    summary,
    url: `https://github.com/acme/loja/runs/${id}`,
    startedAt: ago(8),
    completedAt: status === "running" ? null : ago(7),
    actions: true,
  };
}

const ISSUES: DevIssue[] = [
  ["Filtro some ao voltar do produto", 92, ["bug"]],
  ["Cupom aceita letra minúscula", 88, ["bug", "checkout"]],
  ["Mostrar prazo antes do endereço", 74, []],
].map(([title, number, labels]) => ({
  title: title as string,
  number: number as number,
  labels: labels as string[],
  body: "Acontece no celular e no computador.",
  url: `https://github.com/acme/loja/issues/${number}`,
  login: "lia",
  updatedAt: ago(60),
}));

export interface DevScene {
  changes: DevChanges;
  pull: DevPull;
  patch: string;
  /** Every call the screen made, for a test to read. */
  calls: { name: keyof DevApi; input: unknown }[];
  issues: DevIssue[];
  /** Where the mission on screen has its project: the agent's folder unless said. */
  repoDir?: string;
  /** The folders of the lead's computer. */
  local: DevLocalProjects;
  land: DevLand;
}

export async function devScene(over: Partial<DevScene> = {}) {
  const state = withChatPrefs(seedState(), { advanced: true });
  const org = state.me?.organizations[0];
  if (org) org.name = "Acme";
  const base = state.agents.find((a) => a.id === ADA_ID) as Agent;
  const agent = (id: string, name: string, role: string): Agent => ({
    ...base,
    id,
    name,
    handle: name.toLowerCase(),
    role,
  });
  state.agents.push(agent(JUNIN, "Junin", "Programação"), agent(NILO, "Nilo", "Programação"));
  const api = createFakeApi(state);
  const scene: DevScene = {
    changes: devChanges(),
    pull: devPull(),
    patch: DEV_PATCH,
    calls: [],
    issues: ISSUES,
    local: { state: "not_yours", computer: null, folders: [], projects: [] },
    land: { state: "landed", branch: "main", files: [] },
    ...over,
  };
  const machine: Mission["machine"] = {
    id: "mac",
    name: "Mac mini",
    online: true,
    lentBy: null,
    executors: ["claude"],
  };
  const made = async (agentId: string, title: string, more: Partial<Mission>): Promise<Mission> => ({
    ...(await api.missions.create(ORG_ID, { agentId, goal: title, channelId: ENG_ID })),
    title,
    agentId,
    status: "active",
    canAct: true,
    canManage: true,
    role: "owner",
    machine,
    runningTasks: 0,
    repoDir: "projetos/loja",
    repo: "acme/loja",
    baseBranch: "main",
    worktreeState: "ready",
    pending: { decisions: 0, provisional: 0, reviews: 0, suggestions: 0, joinRequests: 0, commands: 0 },
    ...more,
  });
  const pullOf = (number: number, checks: NonNullable<Mission["pull"]>["checks"]): Mission["pull"] => ({
    number,
    title: "",
    url: `https://github.com/acme/loja/pull/${number}`,
    state: "open",
    draft: false,
    checks,
  });
  const free = await made(JUNIN, "Campanha de frete", {
    branch: "doug/frete-gratis",
    pull: pullOf(81, "passed"),
    ...(over.repoDir ? { repoDir: over.repoDir, repo: null, pull: null } : {}),
  });
  const list = await made(NILO, "Lista de pedidos", {
    branch: "doug/filtro-ao-voltar",
    pending: { ...free.pending, decisions: 1 },
  });
  const search = await made(ADA_ID, "Busca por nome", { branch: "doug/busca-no-topo", runningTasks: 1 });
  const pages = await made(NILO, "Paginar a lista", {
    branch: "doug/paginar-lista",
    repo: "acme/api-de-pedidos",
    pull: pullOf(12, "failed"),
  });
  const over1 = await made(JUNIN, "Trocar o rodapé", {
    branch: "doug/rodape",
    repo: "acme/site",
    status: "done",
    closedAt: ago(3000),
  });
  const active = [free, list, search, pages];
  const ended = [over1];
  state.messages.push({
    id: free.threadId,
    channelId: free.channelId,
    threadId: null,
    author: { type: "person", id: state.members[0]?.userId ?? "" },
    body: "Campanha de frete",
    mentionedAgentIds: [],
    agentRunId: null,
    meta: {},
    createdAt: ago(21),
  });
  await api.threads.create(ORG_ID, {
    id: free.threadId,
    channelId: free.channelId,
    firstMessageId: free.threadId,
    lastMessageId: free.threadId,
    title: free.title,
    mission: { id: free.id, agentId: JUNIN, status: "active", planDone: 1, planTotal: 3, waitingYou: 0 },
  } as Parameters<typeof api.threads.create>[1]);
  // It was opened before anything was said in it: what came earlier would be its context, not its conversation.
  const one = api.threads.get;
  api.threads.get = async (orgId, threadId) => ({ ...(await one(orgId, threadId)), createdAt: ago(21) });
  const say = (author: { type: "person" | "agent"; id: string }, body: string, minutes: number) =>
    state.messages.push({
      id: `dev-${minutes}`,
      channelId: free.channelId,
      threadId: free.threadId,
      author,
      body,
      mentionedAgentIds: [],
      agentRunId: null,
      createdAt: ago(minutes),
    });
  const me = { type: "person" as const, id: state.members[0]?.userId ?? "" };
  say(me, "Dê frete grátis a partir de R$ 160.", 20);
  say(
    { type: "agent", id: JUNIN },
    "Pronto. O limite agora é `16000` centavos em `frete.ts`, e o aviso do carrinho acompanha.",
    9,
  );
  api.missions.list = async (_org, query) => ({
    missions: query?.status === "closed" ? ended : query?.status === "waiting_you" ? [list] : active,
    counts: { active: active.length, waitingYou: 1, closed: ended.length },
  });
  api.missions.get = async (_org, id) => [...active, ...ended].find((m) => m.id === id) ?? free;
  const note = (name: keyof DevApi, input: unknown) => void scene.calls.push({ name, input });
  api.dev = {
    projects: async (_o, { at }) => ({
      ...scene.local,
      projects: scene.local.projects.filter((p) => !at || p.path === at),
    }),
    land: async (_o, id) => {
      note("land", id);
      const { changes } = scene.changes;
      if (scene.land.state === "landed" && changes?.project) changes.project.landed = true;
      return { ...structuredClone(scene.changes), land: scene.land };
    },
    changes: async () => structuredClone(scene.changes),
    diff: async () => ({ patch: scene.patch, truncated: false }),
    edit: async (_o, _m, edit) => {
      note("edit", edit);
      scene.patch = scene.patch.replace(`+  return total >= ${edit.from}`, `+  return total >= ${edit.to}`);
      scene.changes = devLoose();
    },
    discard: async (_o, _m, files) => note("discard", files),
    commit: async (_o, _m, input) => {
      note("commit", input);
      scene.changes = devChanges();
      return { ...scene.changes, pushed: Boolean(input.push) };
    },
    pull: async () => structuredClone(scene.pull),
    openPull: async (_o, _m, input) => {
      note("openPull", input);
      scene.pull = devPull();
      return scene.pull;
    },
    merge: async (_o, _m, input) => {
      note("merge", input);
      scene.pull = devPull({}, { state: "merged" });
      return scene.pull;
    },
    update: async (_o, _m, input) => {
      note("update", input);
      return scene.pull;
    },
    checkLog: async (_o, _m, checkId) => ({
      check: scene.pull.checks.find((c) => c.id === checkId) ?? check(checkId, "testes", "failed", null),
      log: "bun test v1.4.4\n\ntest/frete.test.ts:\n✗ grátis no limite\n  esperado 0, recebido 1800\n\n5 pass, 1 fail",
    }),
    rerun: async (_o, _m, checkId) => {
      note("rerun", checkId);
      return scene.pull;
    },
    fix: async (_o, _m, checkId) => {
      note("fix", checkId);
      return { delivered: true };
    },
    issues: async (_o, q) => {
      note("issues", q);
      return scene.issues.filter((i) => i.title.toLowerCase().includes((q.q ?? "").toLowerCase()));
    },
    computerTools: async () => ({
      state: "ready",
      why: null,
      machineName: "Mac da loja",
      orca: { state: "ready", running: true, version: "0.0.81" },
      t3: { state: "ready", running: false, version: "0.1.16", syncedCount: 1 },
      orcaAgents: ["claude", "codex"],
      canDriveOrca: true,
    }),
    bridge: async () => ({
      state: "ready",
      why: null,
      orca: { state: "ready", running: true, version: "0.0.81" },
      t3: { state: "ready", running: false, version: "0.1.16", syncedCount: 1 },
      worktree: { linked: true, branch: free.branch ?? undefined, canActivate: true },
      project: { linked: false },
      sessions: [],
      orcaAgents: ["claude", "codex"],
      canAct: true,
      canDriveOrca: true,
      activeWriter: null,
    }),
    connectOrca: async () => {
      note("connectOrca", {});
      return api.dev!.bridge("", "");
    },
    activateOrca: async () => {
      note("activateOrca", {});
      return { ok: true };
    },
    activateT3: async () => {
      note("activateT3", {});
      return { ok: true };
    },
    startT3: async (_o, _m, input) => {
      note("startT3", input);
      return api.dev!.bridge("", "");
    },
    startOrca: async (_o, _m, input) => {
      note("startOrca", input);
      return api.dev!.bridge("", "");
    },
    readSession: async (_o, _m, tool, sessionId) => ({
      session: {
        id: sessionId,
        tool,
        kind: tool === "t3" ? "thread" : "agent",
        title: "Sessão",
        state: "idle",
        canSend: true,
        canStop: false,
      },
      text: "ok",
      truncated: false,
    }),
    sendSession: async (_o, _m, tool, sessionId, input) => {
      note("sendSession", { tool, sessionId, ...input });
      return api.dev!.bridge("", "");
    },
    answerPending: async (_o, _m, sessionId, input) => {
      note("answerPending", { sessionId, ...input });
      return api.dev!.bridge("", "");
    },
    stopSession: async (_o, _m, tool, sessionId) => {
      note("stopSession", { tool, sessionId });
      return api.dev!.bridge("", "");
    },
    postSessionSummary: async (_o, _m, tool, sessionId, noteText) => {
      note("postSessionSummary", { tool, sessionId, note: noteText });
      return { delivered: true };
    },
  };
  return { api, state, scene, missions: { free, list, search, pages }, agents: { JUNIN, NILO } };
}
