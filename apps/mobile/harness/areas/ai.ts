/**
 * The screen harness's fixtures for the AI accounts (harness/README.md), the worst case the AI screens must stay clear
 * on: three Claude accounts and two ChatGPT ones of the same person on two computers, long emails, one Claude account
 * at its limit with Sony stopped on it (the alert, the DM's wait note), and Sony's AI as Quem pensa reads it.
 */
import { DMS, ME_ID, MESSAGES } from "../fixtures";
import { ago, ahead, type Fixture, fixed, get, ID, id } from "../kit";

const MAC = id(701);
const SERVER = id(702);
const DM_SONY = id(191);
const window = (kind: string, usedPercent: number, minutes: number) => ({
  kind,
  usedPercent,
  resetsAt: ahead(minutes),
});
const usage = (five: number, week: number, limited = false) => ({
  windows: [window("five_hour", five, limited ? 95 : 140), window("seven_day", week, 60 * 24 * 3)],
  ...(limited ? { limited: true } : {}),
  source: "turn",
  at: ago(2),
});

const account = (
  n: number,
  kind: "claude_code" | "codex",
  label: string,
  email: string,
  plan: string,
  machine: [string, string],
  extra: Record<string, unknown> = {},
) => ({
  id: id(800 + n),
  kind,
  label,
  email,
  plan,
  status: "active",
  statusKnown: true,
  ownerId: ME_ID,
  ownerName: "Ana Ribeiro",
  mine: true,
  usedBy: [] as string[],
  usedByIds: [] as string[],
  usage: usage(20, 30),
  provider: null,
  keyHint: null,
  shared: true,
  serves: "everyone",
  useOrder: null,
  standInEffort: null,
  movable: true,
  machineId: machine[0],
  computer: machine[1],
  ...extra,
});

const MACBOOK: [string, string] = [MAC, "MacBook Pro da Ana"];
const STUDIO: [string, string] = [SERVER, "Servidor do estúdio"];

export const CLAUDE_OUT = id(801);
export const ACCOUNTS = [
  account(1, "claude_code", "Claude", "ana.ribeiro.estudiofarol.trabalho@gmail.com", "max", MACBOOK, {
    usedBy: ["Sony", "Rosa"],
    usedByIds: ["a-sony", "a-rosa"],
    usage: usage(100, 71, true),
    useOrder: 1,
  }),
  account(2, "claude_code", "Claude 2", "ana@estudiofarol.com.br", "max", MACBOOK, {
    usedBy: ["Junin"],
    usedByIds: ["a-junin"],
    usage: usage(34, 52),
    useOrder: 2,
    standInEffort: "low",
  }),
  account(3, "claude_code", "Claude 3", "financeiro.estudiofarol@outlook.com", "pro", STUDIO, {
    usage: usage(8, 12),
  }),
  account(4, "codex", "ChatGPT", "ana.ribeiro.estudiofarol.trabalho@gmail.com", "plus", MACBOOK, {
    usedBy: ["Kiara"],
    usedByIds: ["a-kiara"],
    usage: usage(46, 20),
    useOrder: 3,
  }),
  account(5, "codex", "ChatGPT 2", "contato@estudiofarol.com.br", "pro", STUDIO, { usage: usage(3, 9) }),
];

const computer = (machineId: string, name: string) => ({
  machineId,
  name,
  online: true,
  mine: true,
  canAdd: true,
  keys: true,
  shares: { claude_code: true, codex: true, key: true },
  off: {},
  brains: { claude_code: true, codex: true },
  own: {},
});

const usageRow = (a: (typeof ACCOUNTS)[number]) => ({
  key: `${a.machineId}:${a.kind}:${a.id}`,
  machineId: a.machineId,
  machineName: a.computer,
  kind: a.kind,
  accountId: a.id,
  label: a.label,
  plan: a.plan,
  provider: null,
  ownerName: a.ownerName,
  mine: true,
  email: a.email,
  signedOut: false,
  serves: "everyone",
  seat: null,
  usage: {
    ...a.usage,
    windows: a.usage.windows.map((w) => ({
      ...w,
      agents: a.usedByIds.map((agentId, i) => ({ agentId, name: a.usedBy[i], percent: Math.round(w.usedPercent / 2) })),
    })),
  },
  agents: a.usedByIds.map((agentId, i) => ({ agentId, name: a.usedBy[i], tokens: 1_200_000 * (i + 1), now: true })),
  monthTokens: a.usedByIds.length * 2_400_000,
});

const MODELS = {
  claude_code: ["opus", "sonnet", "haiku"].map((value) => ({ value, label: value[0]?.toUpperCase() + value.slice(1) })),
  codex: ["gpt-5.5", "gpt-5.5-mini"].map((value) => ({ value, label: value.toUpperCase() })),
};
const options = [
  { kind: "claude_code", available: true, models: MODELS.claude_code, defaultModel: "sonnet" },
  { kind: "codex", available: true, models: MODELS.codex, defaultModel: "gpt-5.5" },
];

const brainOf = (agentId: string) => {
  const on = ACCOUNTS.find((a) => a.usedByIds.includes(agentId));
  return {
    agentId,
    brain: on?.kind ?? "claude_code",
    model: on?.kind === "codex" ? "gpt-5.5" : "sonnet",
    effectiveModel: on?.kind === "codex" ? "gpt-5.5" : "sonnet",
    computer: { machineId: MAC, name: "MacBook Pro da Ana", online: true },
    options,
    machines: [
      { machineId: MAC, name: "MacBook Pro da Ana", online: true, options },
      { machineId: SERVER, name: "Servidor do estúdio", online: true, options },
    ],
    canEdit: true,
    account: on?.id ?? null,
    accountPinned: false,
    effort: null,
    speed: "standard",
    contextTokens: null,
    accounts: ACCOUNTS.filter((a) => a.machineId === MAC),
    canManageAccounts: true,
    accountsSupported: true,
    onlyOwner: false,
    canUsePlans: true,
    canUseOthersPlans: true,
    ownSignIn: false,
    ownUsage: {},
    keys: [],
  };
};

// Sony's DM: Ana asked for the reel, and Sony stopped at the Claude account's limit.
if (!DMS.some((d) => d.channelId === DM_SONY))
  DMS.push({
    channelId: DM_SONY,
    with: { type: "agent", id: "a-sony", name: "Sony", handle: "sony" },
    lastMessage: {
      id: "m-sony-2",
      body: "O plano do Claude chegou ao limite.",
      createdAt: ago(4),
      authorType: "agent",
    },
    unread: 0,
    lastReadAt: ago(4),
    everRead: true,
  });
MESSAGES[DM_SONY] = [
  {
    id: "m-sony-1",
    channelId: DM_SONY,
    threadId: null,
    author: { type: "person", id: ME_ID },
    body: "Sony, corta o reel do Vento Sul em 30 segundos e me manda até as 15h?",
    mentionedAgentIds: [],
    agentRunId: null,
    meta: {},
    createdAt: ago(6),
  },
  {
    id: "m-sony-2",
    channelId: DM_SONY,
    threadId: null,
    author: { type: "agent", id: "a-sony" },
    body: "O plano do Claude chegou ao limite. Respondo às 15:35, quando ele renovar.",
    mentionedAgentIds: [],
    agentRunId: "r-sony-wait",
    meta: {
      bodyCode: "plan_limit_wait",
      bodyParams: { plan: "Claude", when: "às 15:35" },
      usageWait: { runId: "r-sony-wait", forUserId: ME_ID, resetsAt: ahead(95) },
    },
    createdAt: ago(4),
  },
] as never;

export const AI_FIXTURES: Fixture[] = [
  // Sony's DM in one session, as the server lists a conversation with no boundary yet.
  get(`/channels/${DM_SONY}/sessions`, {
    sessions: [
      {
        id: null,
        startedAt: ago(60),
        endedAt: null,
        current: true,
        title: null,
        messages: 2,
        spans: [],
        heldRunIds: [],
        continuesId: null,
        startedBy: null,
        summary: null,
      },
    ],
  }),
  // Opening an agent's DM on the web asks for its channel.
  fixed("POST", "/api/app/organizations/[^/]+/dms", (_m: RegExpMatchArray, _u: URL, body: unknown) => {
    const agentId = (body as { agentId?: string } | null)?.agentId;
    const dm = DMS.find((d) => d.with.id === agentId) ?? DMS[0];
    return { channelId: dm?.channelId };
  }),
  get("/ai-accounts", {
    accounts: ACCOUNTS,
    computers: [computer(MAC, "MacBook Pro da Ana"), computer(SERVER, "Servidor do estúdio")],
  }),
  get("/usage/plans", { month: "2026-11", money: true, accounts: ACCOUNTS.map(usageRow), api: [] }),
  get("/ai-limits", {
    alerts: [
      {
        id: "lim-1",
        accountId: CLAUDE_OUT,
        machineId: MAC,
        kind: "claude_code",
        provider: null,
        label: "Claude",
        plan: "max",
        email: "ana.ribeiro.estudiofarol.trabalho@gmail.com",
        until: ahead(95),
        since: ago(5),
        mine: true,
        // Rosa stopped on it (her row "Em pausa · limite da IA"); Sony thinks on another account, still at work.
        agents: [{ id: "a-rosa", name: "Rosa" }],
        backup: null,
      },
    ],
  }),
  get(`/agents/${ID}/brain`, (m: RegExpMatchArray) => brainOf(m[1] ?? "")),
  get("/machines", {
    machines: [
      { id: MAC, name: "MacBook Pro da Ana", online: true, mode: "user", pairedByUserId: ME_ID, agents: [] },
      { id: SERVER, name: "Servidor do estúdio", online: true, mode: "system", pairedByUserId: ME_ID, agents: [] },
    ],
  }),
];
