/**
 * The Live Activity's answers (docs/adr/doug-0021-lock-screen.md, addendum 2026-12-04): what the lock screen and the
 * Dynamic Island show for the sample team, one scene at a time. `POST /harness/live {"scene": …}` changes the scene
 * the app reads next (it reads every few seconds while open, and for half a minute once closed); `HARNESS_LIVE` is the
 * first one. Answering Rosa's question on the lock screen puts her to work.
 */
import { AURORA, IPE, VENTO } from "../fixtures";
import { type Fixture, fixed, get, id } from "../kit";

const now = () => Math.floor(Date.now() / 1000);
const QUESTION = id(9001);

type Scene = "working" | "several" | "waiting" | "answered" | "done" | "failed" | "long";
let scene: Scene = (process.env.HARNESS_LIVE as Scene | undefined) ?? "working";
/** When each scene's work started, kept so its time runs on between reads. */
const started = new Map<Scene, number>();
const since = (s: Scene, minutesAgo: number) => {
  if (!started.has(s)) started.set(s, now() - minutesAgo * 60);
  return started.get(s) ?? now();
};

const base = {
  detail: "",
  stepsDone: 0,
  steps: 0,
  stepLine: "",
  answers: [] as string[],
  questionId: "",
  threadId: "",
  stale: "Abra o app para ver como está",
};

function stateOf(s: Scene) {
  switch (s) {
    case "working":
    case "several":
      return {
        ...base,
        phase: "work",
        agentId: "a-sony",
        agentName: "Sony",
        role: "Vídeo",
        color: "#22d3ee",
        line: "Cortando o vídeo da Aurora",
        stepsDone: 2,
        steps: 4,
        stepLine: "3 de 4 · legendas",
        since: since(s, 6),
        open: s === "several" ? 3 : 1,
        faces: s === "several" ? ["a-sony", "a-rosa", "a-junin"] : ["a-sony"],
        channelId: VENTO,
      };
    case "waiting":
      return {
        ...base,
        phase: "wait",
        agentId: "a-rosa",
        agentName: "Rosa",
        role: "Design",
        color: "#ec4899",
        line: "Espera você · capa do carrossel",
        detail: "“Fiz duas capas para a Ipê. Qual vai?”",
        answers: ["Vai a 1", "Ver as duas"],
        questionId: QUESTION,
        since: since(s, 3),
        open: 1,
        faces: ["a-rosa"],
        channelId: IPE,
      };
    case "answered":
      return {
        ...base,
        phase: "work",
        agentId: "a-rosa",
        agentName: "Rosa",
        role: "Design",
        color: "#ec4899",
        line: "Finalizando a capa 1 para a Ipê",
        since: since(s, 0),
        open: 1,
        faces: ["a-rosa"],
        channelId: IPE,
      };
    case "done":
      return {
        ...base,
        phase: "done",
        agentId: "a-kiara",
        agentName: "Kiara",
        role: "Financeiro",
        color: "#facc15",
        line: "Cobranças do mês",
        detail: "Cobranças de dezembro · #128 · +4",
        since: since(s, 14),
        open: 0,
        faces: ["a-kiara"],
        channelId: AURORA,
      };
    // The longest words the server sends (its own cuts: a name 32, a role 24, a line 64), many steps, several agents.
    case "long":
      return {
        ...base,
        phase: "work",
        agentId: "a-junin",
        agentName: "Junin Albuquerque de Souza Neto",
        role: "Automações e integraçõ…",
        color: "#60a5fa",
        line: "Conferindo as 48 notas fiscais de novembro contra o extrato do…",
        stepsDone: 7,
        steps: 12,
        stepLine: "8 de 12 · conferir o extrato do Banco do Brasil…",
        since: since(s, 47),
        open: 3,
        faces: ["a-junin", "a-kiara", "a-sony"],
        channelId: AURORA,
      };
    case "failed":
      return {
        ...base,
        phase: "failed",
        agentId: "a-junin",
        agentName: "Junin",
        role: "Código",
        color: "#60a5fa",
        line: "Não terminou · publicar o site novo",
        since: since(s, 9),
        open: 0,
        faces: ["a-junin"],
        channelId: AURORA,
      };
  }
}

export const LIVE_FIXTURES: Fixture[] = [
  fixed("POST", "/harness/live", (_m, url, json) => {
    const asked = (json as { scene?: string } | null)?.scene ?? url.searchParams.get("scene");
    if (asked) {
      scene = asked as Scene;
      started.delete(scene);
    }
    return { scene, state: stateOf(scene) };
  }),
  get("/live-activities/start", () => ({
    available: false,
    start: {
      runId: id(9100),
      agentId: stateOf(scene).agentId,
      agentName: stateOf(scene).agentName,
      agentHandle: stateOf(scene).agentId.slice(2),
      since: now() - 60,
      state: stateOf(scene),
    },
  })),
  get("/live-activities/state", () => {
    const state = stateOf(scene);
    const ended = state.phase === "done" || state.phase === "failed";
    return { state, ended, dismissInMs: ended ? 3600_000 : 0, pushes: false };
  }),
  // Rosa's question answered on the lock screen: she goes on with the cover picked.
  {
    method: "POST",
    pattern: new RegExp(`^/api/app/organizations/[^/]+/questions/${QUESTION}/answer$`),
    body: () => {
      scene = "answered";
      started.delete(scene);
      return { id: QUESTION, status: "answered" };
    },
  },
];
