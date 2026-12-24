/**
 * The screen harness's fixtures for Você, Configurações and every page under them, members, invitations,
 * notifications, onboarding (harness/README.md): the mockups' own sample (5 people and 6 agents, 6 apps connected,
 * 64% of the month's AI spent).
 */
import { DEFAULT_PROACTIVITY } from "@dougbot/ui/proactivity";
import { ago, type Fixture, fixed, get, id, ORG } from "../kit";

const connection = (id: string, connector: string, label: string, accountLabel: string | null) => ({
  id,
  connector,
  label,
  serverUrl: "",
  authType: "oauth",
  accountLabel,
  tokenExpiresAt: null,
  createdAt: ago(60 * 24 * 30),
  revokedAt: null,
  status: "active",
  ownerUserId: null,
});

/** Doug Wallet's view (docs/adr/doug-0135-doug-wallet.md §9): the mockup's month, a key of one's own on Transcrição. */
const walletService = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  served: true,
  on: true,
  paidBy: "wallet",
  monthCredits: 0,
  monthCalls: 0,
  price: null,
  ...over,
});
const WALLET = {
  mode: "relay",
  available: true,
  balance: 24_380,
  packs: [
    { id: "p30", brl: 30, credits: 3000 },
    { id: "p100", brl: 100, credits: 10_500 },
    { id: "p250", brl: 250, credits: 27_500, highlight: true },
    { id: "p500", brl: 500, credits: 57_500 },
  ],
  canTopUp: true,
  editable: true,
  pricing: { creditsPerUsd: 1000, marginBps: 1500 },
  month: { since: `${new Date().toISOString().slice(0, 7)}-01T00:00:00.000Z`, credits: 3485, other: [] },
  services: [
    walletService("media", { monthCredits: 140, monthCalls: 2 }),
    walletService("fixed-ip", { monthCredits: 500, monthCalls: 1, price: { unit: "month", credits: 500 } }),
    walletService("house-voice", { monthCredits: 100, monthCalls: 3, price: { unit: "minute", credits: 20 } }),
    walletService("gpt-live"),
    walletService("jev", { monthCredits: 345, monthCalls: 312 }),
    walletService("house-ai", { monthCredits: 2400, monthCalls: 1 }),
    walletService("speech", { paidBy: "own" }),
    walletService("web-search"),
  ],
};

export const SETTINGS_FIXTURES: Fixture[] = [
  fixed("GET", "/api/app/organizations/[^/]+/wallet", WALLET),
  fixed("GET", "/api/app/organizations/[^/]+/wallet/history", {
    balance: WALLET.balance,
    ledger: [
      {
        id: 3,
        kind: "usage",
        service: "house-ai",
        credits: -2400,
        balanceAfter: 24_380,
        generationId: null,
        note: null,
        createdAt: ago(60 * 5),
      },
      {
        id: 2,
        kind: "usage",
        service: "jev",
        credits: -345,
        balanceAfter: 26_780,
        generationId: null,
        note: null,
        createdAt: ago(60 * 26),
      },
      {
        id: 1,
        kind: "topup",
        service: null,
        credits: 27_500,
        balanceAfter: 27_125,
        generationId: null,
        note: null,
        createdAt: ago(60 * 24 * 3),
      },
    ],
    topups: [
      {
        id: "t1",
        pack: "p250",
        amountBrl: 250,
        credits: 27_500,
        status: "approved",
        createdAt: ago(60 * 24 * 3),
        approvedAt: ago(60 * 24 * 3),
      },
    ],
  }),
  // Geral: instinct mode on, as every workspace starts, with the owner's purchase limit set (docs/adr/doug-0080-instinct-mode.md).
  fixed("GET", "/api/app/organizations/[^/]+/instinct", { on: true, purchaseLimitCents: 20_000, canEdit: true }),
  // What waits in each workspace, for the switcher's counts.
  fixed("GET", "/api/app/me/unread", {
    organizations: [
      { orgId: ORG, unread: 3, waiting: 4 },
      { orgId: id(2), unread: 4, waiting: 1 },
      { orgId: id(3), unread: 0, waiting: 0 },
    ],
  }),
  // Notificações: the kinds this workspace can notify, each on (what the server lists, ADR 0071 §8).
  get("/me/proactivity", {
    prefs: DEFAULT_PROACTIVITY,
    stats: { sent: 12, accepted: 6, dismissed: 1, ignored: 2, snoozed: 3, costUsd: 0.43 },
    items: [],
  }),
  get("/agents/[^/]+/ronda", { schedule: "three_daily", timezone: "America/Sao_Paulo" }),
  get("/notification-prefs", {
    categories: [
      "waiting",
      "replies",
      "mentions",
      "whatsapp",
      "threads",
      "tasks",
      "routines",
      "computers",
      "reactions",
    ].map((id) => ({ id, on: id !== "reactions" })),
  }),
  get("/overview", {
    name: "Estúdio Farol",
    role: "owner",
    people: 5,
    agents: 6,
    budgetUsedPercent: 64,
    approvalsWaitingForMe: 2,
    proposalsWaitingForMe: 1,
  }),
  get("/connectors", {
    connections: [
      connection("c-instagram", "instagram", "Instagram", "@estudiofarol"),
      connection("c-drive", "googledrive", "Google Drive", "ana@estudiofarol.com"),
      connection("c-canva", "canva", "Canva", "Estúdio Farol"),
      connection("c-gmail", "gmail", "Gmail", "ana@estudiofarol.com"),
      connection("c-calendar", "googlecalendar", "Google Agenda", "ana@estudiofarol.com"),
      connection("c-meta", "metaads", "Meta Ads", "Estúdio Farol"),
    ],
  }),
  // Skills from the person's computer (docs/adr/doug-0153-skills-from-the-computer.md): Ana's Mac and an older one.
  get("/computer-skills", {
    computers: [
      {
        id: "m-mac",
        name: "Mac da Ana",
        os: "darwin",
        state: "ready",
        skills: [
          {
            folder: ".claude/skills/notas",
            cli: "claude",
            name: "notas",
            description: "Anota as reuniões do jeito do time.",
          },
          {
            folder: ".claude/skills/legenda",
            cli: "claude",
            name: "legenda",
            description: "Escreve a legenda do post no tom do cliente, com as hashtags da semana.",
          },
          {
            folder: ".codex/skills/review",
            cli: "codex",
            name: "review",
            description: "Revisa um pull request.",
            replaces: "installed",
          },
          {
            folder: ".claude/skills/quebrada",
            cli: "claude",
            name: "quebrada",
            description: "",
            problem: { code: "skill.no_frontmatter", message: "SKILL.md has no frontmatter" },
          },
        ],
      },
      { id: "m-pc", name: "Notebook", os: "linux", state: "offline", skills: [] },
    ],
  }),
];
