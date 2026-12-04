/**
 * The screen harness's fixtures for Decisões, Portal, Revisão and Ferramentas (harness/README.md): the mockups' own
 * sample (the "Cacau e canela" post to approve, Gmail to connect, R$ 40 of ads, the team's idea; Café Aurora, Vento Sul
 * and Ipê in the portal).
 */
import { ago, ahead, type Fixture, get, ID, id } from "../kit";

const AURORA = id(201);
const IPE = id(203);
const POST_CACAU = id(301);
const APPROVAL_POST = id(401);
const APPROVAL_ADS = id(402);

const notice = (
  nid: string,
  kind: string,
  agent: string,
  latest: Record<string, unknown>,
  source: Record<string, unknown>,
  minutes: number,
) => ({
  id: nid,
  kind,
  waiting: true,
  actors: [{ type: "agent", id: agent }],
  count: 1,
  source,
  latest,
  readAt: null,
  doneAt: null,
  snoozedUntil: null,
  createdAt: ago(minutes),
  updatedAt: ago(minutes),
});

/** What the notices' fixtures say, as the server writes them (a test reads them: `harness-words.test.ts`). */
export const NOTIFICATIONS = [
  notice(
    "n-post",
    "approval",
    "a-rosa",
    { title: "Post “Cacau e canela”", detail: "Café Aurora · amanhã 10h", expiresAt: ahead(60 * 20) },
    { approvalId: APPROVAL_POST, channelId: AURORA, artifactId: POST_CACAU },
    30,
  ),
  notice(
    "n-gmail",
    "admin_ask",
    "a-kiara",
    // As `request_connection` writes it: the app's name, and the agent's own reason (required) as the text.
    { title: "Gmail", text: "Para ler as 6 cobranças do mês", reason: "connector" },
    { action: "connector", agentId: "a-kiara" },
    50,
  ),
  notice(
    "n-ads",
    "approval",
    "a-junin",
    { title: "R$ 40 em anúncio", detail: "Ipê · teste de 3 dias", expiresAt: ahead(60 * 30) },
    { approvalId: APPROVAL_ADS, channelId: IPE },
    70,
  ),
  notice(
    "n-idea",
    "proposal_waiting",
    "a-doug",
    { title: "Relatório toda sexta", detail: "já fez 3 vezes à mão" },
    { proposalId: "p-friday", agentId: "a-doug" },
    90,
  ),
];

const client = (slug: string, name: string, counts: Record<string, number>, next: string | null) => ({
  client: slug,
  name,
  // The sample logos the harness serves (`IMAGES`): Café Aurora's "A", Vento Sul's "V", Ipê's "I".
  logo: `/img/logo-${slug.split("-")[0] === "cafe" ? "aurora" : slug.split("-")[0]}.svg`,
  counts: { todo: 0, doing: 0, approval: 0, adjusting: 0, approved: 0, scheduled: 0, posted: 0, ...counts },
  open: (counts.approval ?? 0) + (counts.adjusting ?? 0),
  next,
});

/** The team's idea of the mockups' Decisões: Doug made the Friday report by hand three times. */
const IDEA = {
  id: "p-friday",
  agentId: "a-doug",
  proposedByAgentId: "a-doug",
  target: { type: "agent_instructions", agentId: "a-doug" },
  title: "Relatório toda sexta",
  why: "já fez 3 vezes à mão",
  status: "pending",
  stale: false,
  canDecide: true,
  createdAt: ago(90),
};

/** A post on the portal's pipeline, at its stage; a client's words when it asked for a change. */
const entry = (
  client: string,
  id: string,
  title: string,
  type: string,
  stage: string,
  note: string | null,
  minutes: number,
) => ({
  client,
  kind: "post",
  id,
  title,
  type,
  stage,
  members: [],
  produceOn: null,
  postOn: null,
  late: false,
  note,
  link: null,
  updatedAt: Date.now() - minutes * 60_000,
});

export const TABS_FIXTURES: Fixture[] = [
  get("/proposals", { proposals: [IDEA] }),
  get("/notifications", { items: NOTIFICATIONS, counts: { waiting: NOTIFICATIONS.length }, nextCursor: null }),
  get("/notifications/count", { unread: 2, waiting: NOTIFICATIONS.length }),
  get(`/approvals/${ID}`, (m: RegExpMatchArray) =>
    m[1] === APPROVAL_ADS
      ? {
          id: APPROVAL_ADS,
          agentId: "a-junin",
          channelId: IPE,
          tool: "meta_ads_set_budget",
          connector: "meta-ads",
          scope: "ads:spend",
          title: "R$ 40 em anúncio",
          detail: "Ipê · teste de 3 dias",
          params: {},
          status: "pending",
          expiresAt: ahead(60 * 30),
          createdAt: ago(70),
          canDecide: true,
        }
      : undefined,
  ),
  get("/portal", {
    clients: [
      client("cafe-aurora", "Café Aurora", { approved: 4, approval: 1 }, ahead(60 * 20)),
      client("vento-sul", "Vento Sul Imóveis", { approved: 3, approval: 2 }, null),
      client("ipe-investimentos", "Ipê Investimentos", { approved: 4, adjusting: 1 }, null),
    ],
  }),
  get("/portal/pipeline", {
    day: new Date().toISOString().slice(0, 10),
    entries: [
      entry(
        "ipe-investimentos",
        "pp-1",
        "Carrossel do Ipê",
        "carousel",
        "adjusting",
        "Pode ser num verde mais claro?",
        60,
      ),
      entry("cafe-aurora", "pp-2", "Notas de cacau & canela", "reel", "approval", null, 30),
      entry("vento-sul", "pp-3", "Vista Mar", "carousel", "approval", null, 90),
      entry("vento-sul", "pp-4", "Varanda gourmet", "image", "approval", null, 120),
    ],
  }),
];
