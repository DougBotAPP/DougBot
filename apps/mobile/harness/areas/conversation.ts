/**
 * The screen harness's fixtures for a conversation's sessions (Nova sessão, Sessões anteriores) and for asking Doug
 * for a phone call (harness/README.md), answered as the server's routes do (docs/adr/doug-0056-conversation-sessions.md,
 * `apps/server/src/routes/app/sessions-calls.ts`). The sessions keep their state while the server runs, so the
 * pencil empties the conversation and an earlier session can be reopened; a restart of the server starts over.
 */

import { DM_DOUG, MESSAGES, RUNS } from "../fixtures";
import { ago, at, type Fixture, fixed, get, ID, ME_ID } from "../kit";

interface Session {
  id: string | null;
  startedAt: string;
  endedAt: string | null;
  current: boolean;
  title: string | null;
  messages: number;
  spans: { from: string; until: string }[];
  heldRunIds: string[];
  continuesId: string | null;
  startedBy: { id: string; name: string } | null;
  summary: {
    status: "pending" | "done" | "empty" | "failed";
    title: string | null;
    text: string | null;
    decisions: string[];
    openItems: string[];
    files: string[];
  } | null;
}

const ANA = { id: ME_ID, name: "Ana Ribeiro" };

/** Doug's DM: today's session (the mockups' conversation), yesterday's and the first, each with its summary. */
const start = (): Record<string, Session[]> => ({
  [DM_DOUG]: [
    {
      id: "s-today",
      startedAt: at(8, 0),
      endedAt: null,
      current: true,
      title: "Pode. E monta o relatório da semana pros 3 clientes?",
      messages: 4,
      spans: [],
      heldRunIds: [],
      continuesId: null,
      startedBy: ANA,
      summary: null,
    },
    {
      id: "s-yesterday",
      startedAt: at(9, 0, 1),
      endedAt: at(8, 0),
      current: false,
      title: "Quanto cobramos pelo panetone?",
      messages: 12,
      spans: [],
      heldRunIds: [],
      continuesId: null,
      startedBy: ANA,
      summary: {
        status: "done",
        title: "Preço do panetone de Natal",
        text: "Ficou R$ 89 o panetone; o post de lançamento sai na segunda com a foto nova da Rosa.",
        decisions: ["R$ 89 o panetone", "Post na segunda"],
        openItems: ["Confirmar a foto com a Rosa"],
        files: ["Tabela de preços de dezembro"],
      },
    },
    {
      id: null,
      startedAt: at(10, 0, 3),
      endedAt: at(9, 0, 1),
      current: false,
      title: "Monta o cronograma de dezembro do Café Aurora",
      messages: 20,
      spans: [],
      heldRunIds: [],
      continuesId: null,
      startedBy: null,
      summary: {
        status: "done",
        title: "Cronograma de dezembro do Café Aurora",
        text: "Quatro semanas de posts, o Natal na segunda semana e os stories da loja 3 toda sexta.",
        decisions: ["Natal na semana 2"],
        openItems: [],
        files: ["Cronograma de dezembro"],
      },
    },
  ],
});

let sessions = start();
const listOf = (channelId: string) => (sessions[channelId] ??= []);
const now = () => new Date().toISOString();

/** "Nova sessão": the current one closes (its summary is being written) and a new one starts now. */
function startOne(channelId: string): Session {
  const list = listOf(channelId);
  const at = now();
  for (const s of list)
    if (s.current) {
      s.current = false;
      s.endedAt = at;
      s.summary = { status: "pending", title: null, text: null, decisions: [], openItems: [], files: [] };
    }
  const fresh: Session = {
    id: `s-${Date.now()}`,
    startedAt: at,
    endedAt: null,
    current: true,
    title: null,
    messages: 0,
    spans: [],
    // The runs at work here when the pencil was pressed stay in the session before, as the server keeps them.
    heldRunIds: RUNS.filter((r) => r.channelId === channelId && r.status === "running").map((r) => r.runId),
    continuesId: null,
    startedBy: ANA,
    summary: null,
  };
  // A conversation that never had a boundary gets its first session listed too, as the server lists it.
  if (list.length === 0)
    list.push({ ...fresh, id: null, startedAt: ago(60 * 24 * 7), endedAt: at, current: false, startedBy: null });
  list.unshift(fresh);
  return fresh;
}

/** A time inside one of `spans` (the server's `inSpans`). */
const inSpans = (at: string, spans: Session["spans"]) => spans.some((s) => at >= s.from && at < s.until);

/**
 * Back to an earlier session, as the server reopens it (`reopenSession`): a new current one that carries it (what it
 * carried itself, then its own stretch; the first session from the beginning), and holds only the runs at work from
 * outside that: a run made in the reopened session is its own again, its working line back.
 */
function reopen(channelId: string, id: string | null): Session | undefined {
  const list = listOf(channelId);
  const earlier = list.find((s) => s.id === id && !s.current);
  if (!earlier) return undefined;
  const spans = [
    ...earlier.spans,
    { from: earlier.id === null ? new Date(0).toISOString() : earlier.startedAt, until: earlier.endedAt ?? now() },
  ];
  const fresh = startOne(channelId);
  fresh.title = earlier.title;
  fresh.continuesId = earlier.id;
  fresh.spans = spans;
  fresh.heldRunIds = RUNS.filter((r) => fresh.heldRunIds.includes(r.runId) && !inSpans(r.createdAt, spans)).map(
    (r) => r.runId,
  );
  return fresh;
}

const idOf = (raw: string | undefined) => (raw === "first" ? null : (raw ?? null));

/** The call Doug places for "Me ligue": ringing at first, then (read again) ended with what was said. */
const CALL = {
  id: "00000000-0000-4000-8000-000000000701",
  to: "+5511999990101",
  seconds: 125,
  lines: [
    { who: "agent", text: "Oi, Ana! O relatório da semana está pronto. Quer que eu mande para os três clientes hoje?" },
    { who: "person", text: "Manda sim, depois das 17h." },
  ],
};

export const CONVERSATION_FIXTURES: Fixture[] = [
  get(`/channels/${ID}/sessions`, (m: RegExpMatchArray) => ({ sessions: listOf(m[1] ?? "") })),
  {
    method: "POST",
    pattern: new RegExp(`^/api/app/organizations/[^/]+/channels/${ID}/sessions$`),
    body: (m: RegExpMatchArray) => ({ session: startOne(m[1] ?? "") }),
  },
  {
    method: "POST",
    pattern: new RegExp(`^/api/app/organizations/[^/]+/channels/${ID}/sessions/${ID}/reopen$`),
    body: (m: RegExpMatchArray) => {
      const session = reopen(m[1] ?? "", idOf(m[2]));
      return session ? { session } : undefined;
    },
  },
  {
    method: "PUT",
    pattern: new RegExp(`^/api/app/organizations/[^/]+/channels/${ID}/sessions/current$`),
    body: (m: RegExpMatchArray, _url: URL, json: unknown) => {
      const session = reopen(m[1] ?? "", idOf((json as { id?: string | null } | null)?.id ?? "first"));
      return session ? { session } : undefined;
    },
  },
  get(`/channels/${ID}/sessions/${ID}/messages`, (m: RegExpMatchArray) => {
    const s = listOf(m[1] ?? "").find((x) => x.id === idOf(m[2]));
    if (!s) return undefined;
    const until = s.endedAt ?? now();
    return {
      messages: (MESSAGES[m[1] ?? ""] ?? []).filter((x) => x.createdAt >= s.startedAt && x.createdAt < until),
    };
  }),
  // Whether Doug can call: yes, with the owner's line, and Ana's number already kept.
  get("/phone-calls/ready", { state: "ready", canSetUp: true, myNumber: CALL.to }),
  {
    method: "POST",
    pattern: /^\/api\/app\/organizations\/[^/]+\/phone-calls$/,
    body: (_m: RegExpMatchArray, _url: URL, json: unknown) => {
      const ask = (json ?? {}) as { to?: string | null; channelId?: string | null };
      return {
        call: {
          ...CALL,
          to: ask.to ?? CALL.to,
          status: "calling",
          seconds: null,
          lines: [],
          createdAt: now(),
          endedAt: null,
        },
        channelId: ask.channelId ?? DM_DOUG,
        messageId: "m-call-1",
      };
    },
  },
  get(`/phone-calls/${ID}`, { ...CALL, status: "ended", createdAt: ago(5), endedAt: ago(3) }),
  fixed("GET", "/api/app/account/phone", { number: CALL.to }),
  fixed("PUT", "/api/app/account/phone", (_m: RegExpMatchArray, _url: URL, json: unknown) => ({
    number: (json as { number?: string | null } | null)?.number ?? null,
  })),
  // The phone line (an older server's way to tell whether there is one): the owner's, connected.
  get("/phone-line", {
    state: "ok",
    fromNumber: "+551140028922",
    mine: { url: "https://linha.exemplo.app", fromNumber: "+551140028922", hint: "a9f2" },
    editable: true,
    engine: "house",
    engines: ["gpt-live", "house"],
    canChoose: true,
    credits: { perMinute: 2, balance: 480 },
  }),
];

/** Back to the start (a test, or `harness/up.sh server`). */
export const resetConversations = () => {
  sessions = start();
};
