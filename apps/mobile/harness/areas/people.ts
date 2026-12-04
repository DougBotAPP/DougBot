/**
 * The screen harness's fixtures for the agent's profile, the person's sheet, the steps sheet, live voice and the
 * agent's computer (harness/README.md): the mockups' own sample (Rosa may use Instagram and Google Drive, Canva is
 * off; she knows 12 things).
 */
import { ago, type Fixture, fixed, get, ID, ME_ID } from "../kit";

const connection = (connectionId: string, connector: string, label: string, granted: boolean) => ({
  connectionId,
  connector,
  label,
  custom: false,
  state: granted ? "granted" : "off",
  scopes: [],
});

const def = (id: string, label: string, iconUrl: string, brandColor: string | null) => ({
  id,
  label,
  description: "",
  kind: "remote_mcp",
  category: "social",
  auth: ["oauth"],
  oauthConfigured: true,
  available: true,
  serverUrl: "",
  iconUrl,
  brandColor,
  scopes: [],
  tools: [],
});

const MEMORIES = [
  "A Café Aurora prefere fotos com luz natural.",
  "O Ipê não usa emoji nas legendas.",
  "Capas do carrossel em 1080 × 1350.",
  "A Vento Sul aprova os posts com a Marina.",
  "Hashtags só no primeiro comentário.",
  "A paleta do Ipê é verde e creme.",
  "Posts da Café Aurora saem às 10h.",
  "O logo da Vento Sul vai no canto de baixo.",
  "Legendas curtas, no máximo três linhas.",
  "Reels com legenda queimada no vídeo.",
  "A Ana revisa tudo que vai para o Ipê.",
  "Nada de fundo preto nos posts da Café Aurora.",
].map((text, i) => ({
  id: `m-${i + 1}`,
  agentId: "a-rosa",
  kind: "fact",
  text,
  source: "",
  uses: 12 - i,
  lastUsedAt: ago(60 * (i + 1)),
  pinned: false,
  archived: false,
  lowTrust: false,
  createdAt: ago(60 * 24 * (i + 2)),
}));

/** Junin's computer with Ana in control (she took it over): the screen, the trackpad and the dock with Devolver. */
const TAKEOVER = {
  id: "h-junin",
  agentId: "a-junin",
  runId: null,
  machineId: "m-studio",
  screen: "desktop",
  kind: "takeover",
  instructions: "",
  status: "active",
  requestedForUserId: ME_ID,
  controllerUserId: ME_ID,
  note: null,
  expiresAt: null,
  createdAt: ago(3),
  resolvedAt: null,
};

export const PEOPLE_FIXTURES: Fixture[] = [
  // Voice on in the workspace (the house voice): the composer's waveform calls the DM's agent.
  get("/live-voice", { state: "ok", engine: "house", chosenEngine: null, gptLiveKey: false, editable: true }),
  // Doug at work on the week's report, its own line naming it (the `chat` mockup's "montando o relatório").
  get("/agent-status", {
    agents: [
      {
        agentId: "a-doug",
        presence: "online",
        status: { by: "self", text: "Montando o relatório", kind: null, subject: null, emoji: null, until: null },
        activeAt: new Date().toISOString(),
        working: true,
        work: null,
      },
      // Kiara at rest, saying in her own words what she watches over: "OK" at her row's right on Conversas.
      {
        agentId: "a-kiara",
        presence: "online",
        status: {
          by: "self",
          text: "Acompanhando as cobranças do mês",
          kind: null,
          subject: null,
          emoji: null,
          until: null,
        },
        activeAt: new Date().toISOString(),
        working: false,
        work: null,
      },
    ],
  }),
  get(`/agents/a-junin/desktop`, {
    available: true,
    reason: null,
    detail: null,
    running: true,
    startedAt: ago(40),
    controllerUserId: ME_ID,
    handoff: TAKEOVER,
    viewers: 1,
    canControl: true,
    controlRefusal: null,
    held: false,
    browserOnDesktop: true,
  }),
  get(`/agents/${ID}/access`, {
    all: false,
    builtins: [],
    connectors: [
      connection("c-instagram", "instagram", "Instagram", true),
      connection("c-drive", "googledrive", "Google Drive", true),
      connection("c-canva", "canva", "Canva", false),
    ],
  }),
  get(`/agents/${ID}/memories`, { memories: MEMORIES }),
  fixed("GET", "/api/app/connectors/catalog", {
    connectors: [
      def("instagram", "Instagram", "/connectors/instagram.svg", "#E4405F"),
      def("googledrive", "Google Drive", "/connectors/googledrive.svg", "#1FA463"),
      def("canva", "Canva", "/brands/canva.svg", null),
    ],
  }),
];
