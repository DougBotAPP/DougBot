/**
 * The screen harness's fixtures for the Cronograma estratégico (the portal's board: lists, cards, the card's screen)
 * (harness/README.md): Café Aurora's two weeks of the mockups (`crono`), with their reels, carousels and stories.
 */
import { type Fixture, get } from "../kit";

const CLIENT = "cafe-aurora";
const ms = (day: string) => new Date(`${day}T12:00:00Z`).getTime();

const card = (
  id: string,
  list: string,
  order: number,
  title: string,
  type: "reel" | "carousel" | "story" | "image",
  stage: "todo" | "doing" | "approval" | "adjusting" | "scheduled",
  postOn: string,
  extra: {
    members?: string[];
    comments?: number;
    checks?: [number, number];
    labels?: string[];
    description?: string;
    produceOn?: string;
  },
) => ({
  id,
  client: CLIENT,
  title,
  type,
  state: stage === "todo" ? "todo" : "doing",
  caption: "",
  date: postOn,
  editor: null,
  owner: null,
  note: "",
  files: [],
  produceOn: extra.produceOn ?? null,
  list,
  order,
  description: extra.description ?? "",
  labels: extra.labels ?? [],
  members: extra.members ?? [],
  checklist: Array.from({ length: extra.checks?.[1] ?? 0 }, (_, i) => ({
    id: `${id}-c${i}`,
    text: `Passo ${i + 1}`,
    done: i < (extra.checks?.[0] ?? 0),
  })),
  comments: Array.from({ length: extra.comments ?? 0 }, (_, i) => ({
    id: `${id}-m${i}`,
    by: "u-ana",
    text: "Ok",
    at: ms("2026-11-20"),
  })),
  item: null,
  task: null,
  done: false,
  material: false,
  createdAt: ms("2026-11-18"),
  updatedAt: ms("2026-11-20"),
  stage,
  review: null,
  postOn,
  link: null,
});

const WEEK_1 = [
  card("pc-1", "pl-1", 1, "Notas de cacau & canela", "reel", "approval", "2026-12-03T10:00", {
    members: ["a-rosa"],
    comments: 2,
    checks: [2, 3],
    produceOn: "2026-12-01",
    description: "Reel de 15s com as capas novas. Legenda puxando para o café de inverno, CTA para a loja 3",
  }),
  card("pc-2", "pl-1", 2, "5 jeitos de pedir seu café", "carousel", "doing", "2026-12-05", {
    members: ["a-rosa", "a-doug"],
    checks: [1, 4],
    description: "Um por slide.",
  }),
  card("pc-3", "pl-1", 3, "Bastidores da loja 3", "story", "todo", "2026-12-06", { members: ["a-sony"] }),
  card("pc-4", "pl-1", 4, "Lançamento do panetone", "reel", "scheduled", "2026-12-07", {
    members: ["a-sony"],
    comments: 4,
    labels: ["lb-boost"],
  }),
];
const WEEK_2 = [
  card("pc-5", "pl-2", 1, "Natal na Café Aurora", "carousel", "adjusting", "2026-12-10", { members: ["a-rosa"] }),
  card("pc-6", "pl-2", 2, "Enquete do sabor de dezembro", "story", "todo", "2026-12-12", { members: ["a-kiara"] }),
];

export const BOARD_FIXTURES: Fixture[] = [
  get(`/portal/clients/${CLIENT}/plan`, {
    client: CLIENT,
    lists: [
      // Each list's own week, Thursday to Monday as the seed's (docs/adr/doug-0057-redesign-vidro-celular.md): the
      // heads say "3–7 dez", "10–14 dez", and a card held over Semana 2 says "5 dez → 12 dez" (`cronodrag`).
      {
        id: "pl-1",
        name: "Semana 1 · Lançamento",
        kind: "plan",
        week: { from: "2026-12-03", to: "2026-12-07" },
        cards: WEEK_1,
      },
      { id: "pl-2", name: "Semana 2", kind: "plan", week: { from: "2026-12-10", to: "2026-12-14" }, cards: WEEK_2 },
      { id: "pl-m", name: "Materiais", kind: "materials", cards: [] },
    ],
    unlisted: [],
    loose: [],
    labels: [{ id: "lb-boost", name: "Impulsionar", color: "green" }],
  }),
];
