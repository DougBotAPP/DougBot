import type { IconShape } from "./types";

/**
 * Subset of `extraIcons` used by `home-widgets/icons.ts` (besides `bootExtraIcons` and `sourceIcons`).
 * Kept in its own module so widget bundles never pull the full 150+ icon atlas (`extra.ts`).
 */
export const widgetExtraIcons = {
  /** Sidebar: Início, the workspace's home. */
  home: [
    ["path", { d: "M3.5 9 10 3.5 16.5 9" }],
    ["path", { d: "M5 7.8v6.7A1.5 1.5 0 0 0 6.5 16h2v-4h3v4h2a1.5 1.5 0 0 0 1.5-1.5V7.8" }],
  ],
  /** Organization settings (sliders). Not in the screens yet; drawn on the same grid. */
  settings: [
    ["path", { d: "M3.5 6h7M15.5 6h1M3.5 14h1M9.5 14h7" }],
    ["circle", { cx: "13", cy: "6", r: "2" }],
    ["circle", { cx: "7", cy: "14", r: "2" }],
  ],
  /** "Corrigir resposta". */
  edit: [["path", { d: "M4 16l1-4 8-8 3 3-8 8zM12 5l3 3" }]],
  /** Artifacts: table. */
  table: [
    ["rect", { x: "3.5", y: "4.5", width: "13", height: "11", rx: "1.5" }],
    ["path", { d: "M3.5 8.5h13M3.5 12h13M8 4.5v11" }],
  ],
  /** A text tool: a T. */
  textTool: [["path", { d: "M4.5 6V4.5h11V6M10 4.5v11M7.5 15.5h5" }]],
  /** The hand: drag the view around. */
  hand: [
    [
      "path",
      {
        d: "M7 10.5V5.25a1.25 1.25 0 0 1 2.5 0V9.5M9.5 9V4a1.25 1.25 0 0 1 2.5 0v5M12 9.5V5.5a1.25 1.25 0 0 1 2.5 0v6c0 3.2-2.1 5.5-5.2 5.5-2 0-3.3-.9-4.4-2.5l-1.6-2.5a1.2 1.2 0 0 1 2-1.4L7 12",
      },
    ],
  ],
  /** Something an AI makes (Gerar imagem): a four-pointed spark and a small one. */
  sparkle: [
    ["path", { d: "M9 4c.4 3.2 1.8 4.6 5 5-3.2.4-4.6 1.8-5 5-.4-3.2-1.8-4.6-5-5 3.2-.4 4.6-1.8 5-5z" }],
    ["path", { d: "M15 3v3M13.5 4.5h3M15.5 14v2.5M14.25 15.25h2.5" }],
  ],
  /** Sidebar: Calendário. */
  calendar: [
    ["path", { d: "M6 3.5h8a3 3 0 0 1 3 3V14a3 3 0 0 1-3 3H3V6.5a3 3 0 0 1 3-3z" }],
    ["path", { d: "M3 8h14M7 2v3M13 2v3" }],
  ],
  /** Routines: event trigger. */
  bolt: [["path", { d: "M11 3 5 11h5l-1 6 6-8h-5z" }]],
  /** Calendar: next week. */
  chevronRight: [["path", { d: "m8 5 5 5-5 5" }]],
  /** "…" menu (more actions). */
  more: [
    ["circle", { cx: "5", cy: "10", r: "1.1" }],
    ["circle", { cx: "10", cy: "10", r: "1.1" }],
    ["circle", { cx: "15", cy: "10", r: "1.1" }],
  ],
  /** "Copiar link". */
  link: [
    [
      "path",
      {
        d: "M8.5 11.5a3 3 0 0 0 4.2 0l2.3-2.3a3 3 0 0 0-4.2-4.2l-1 1M11.5 8.5a3 3 0 0 0-4.2 0L5 10.8A3 3 0 0 0 9.2 15l1-1",
      },
    ],
  ],
  /** A restricted audience (a board, a computer). */
  lock: [
    ["rect", { x: "4.5", y: "9", width: "11", height: "8", rx: "2" }],
    ["path", { d: "M7 9V6.5a3 3 0 0 1 6 0V9" }],
  ],
  /** "Apagar". */
  trash: [
    [
      "path",
      { d: "M4 6h12M8 6V4.5h4V6M5.5 6l.8 9.5a1.5 1.5 0 0 0 1.5 1.5h4.4a1.5 1.5 0 0 0 1.5-1.5L14.5 6M8.5 9v5M11.5 9v5" },
    ],
  ],
  /** "Ativa", "Rodar agora". */
  play: [["path", { d: "M7 4.8v10.4a.6.6 0 0 0 .9.5l8-5.2a.6.6 0 0 0 0-1L7.9 4.3a.6.6 0 0 0-.9.5z" }]],
  /** "Pausada". */
  pause: [
    ["rect", { x: "5.5", y: "4.5", width: "3", height: "11", rx: "1" }],
    ["rect", { x: "11.5", y: "4.5", width: "3", height: "11", rx: "1" }],
  ],
  /** Voice messages: record. */
  mic: [
    ["rect", { x: "7.5", y: "3", width: "5", height: "9", rx: "2.5" }],
    ["path", { d: "M4.8 9.8a5.2 5.2 0 0 0 10.4 0M10 15v2.5" }],
  ],
  /** An image file. */
  image: [
    ["rect", { x: "3.5", y: "4.5", width: "13", height: "11", rx: "2" }],
    ["circle", { cx: "8", cy: "8.5", r: "1.3" }],
    ["path", { d: "m4 14 4-3.5 3 2.5 2.5-2 3 2.5" }],
  ],
  /** "Abrir no celular". */
  phone: [
    ["rect", { x: "5.5", y: "2.5", width: "9", height: "15", rx: "2" }],
    ["path", { d: "M9 14.5h2" }],
  ],
  /** Criar agente: sensitive actions always ask for approval. */
  shield: [["path", { d: "M10 3 4 5.5v4.5c0 3.6 2.6 6.4 6 7 3.4-.6 6-3.4 6-7V5.5z" }]],
  /** Drive: grid view. */
  grid: [
    ["rect", { x: "3.5", y: "3.5", width: "5.5", height: "5.5", rx: "1.6" }],
    ["rect", { x: "11", y: "3.5", width: "5.5", height: "5.5", rx: "1.6" }],
    ["rect", { x: "3.5", y: "11", width: "5.5", height: "5.5", rx: "1.6" }],
    ["rect", { x: "11", y: "11", width: "5.5", height: "5.5", rx: "1.6" }],
  ],
  /** Drive: list view. */
  list: [["path", { d: "M7.5 5h9M7.5 10h9M7.5 15h9M3.8 5h.01M3.8 10h.01M3.8 15h.01" }]],
  /** Drive: group and sort ("Organizar"). */
  layers: [
    ["path", { d: "m10 2.8 7 3.9-7 3.9-7-3.9z" }],
    ["path", { d: "m3 10.6 7 3.9 7-3.9" }],
  ],
  /** Drive: time left in the trash, group by date. */
  clock: [
    ["circle", { cx: "10", cy: "10", r: "7" }],
    ["path", { d: "M10 6.5V10l2.5 1.7" }],
  ],
  /** Threads: the drag handle on a range's start and end caps. */
  grip: [
    ["circle", { cx: "7.5", cy: "5", r: "0.6" }],
    ["circle", { cx: "12.5", cy: "5", r: "0.6" }],
    ["circle", { cx: "7.5", cy: "10", r: "0.6" }],
    ["circle", { cx: "12.5", cy: "10", r: "0.6" }],
    ["circle", { cx: "7.5", cy: "15", r: "0.6" }],
    ["circle", { cx: "12.5", cy: "15", r: "0.6" }],
  ],
  /** Threads: "Arquivar" a thread (a box; `archive` is a zip file). */
  archiveBox: [
    ["rect", { x: "3", y: "3.75", width: "14", height: "3.3", rx: "1" }],
    ["path", { d: "M4.2 7v8.2a.8.8 0 0 0 .8.8h10a.8.8 0 0 0 .8-.8V7M8.3 10.4h3.4" }],
  ],
  /** Numbers a mission's investigation found (analytics, logs, errors). */
  chart: [["path", { d: "M3.5 16.5h13M6.5 13.5v-3M10 13.5v-7.5M13.5 13.5v-5" }]],
  /** Move up in a list. */
  chevronUp: [["path", { d: "m6 12 4-4 4 4" }]],
  /** Live voice (docs/adr/doug-0055-redesign-vidro.md): five bars of a sound's wave, the middle one tallest. */
  waveform: [["path", { d: "M4 8.5v3M7 6v8M10 3.5v13M13 6.5v7M16 9v2" }]],
} satisfies Record<string, IconShape[]>;
