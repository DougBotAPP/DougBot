/**
 * The screen harness's fixtures for Você, Configurações and every page under them, members, invitations,
 * notifications, onboarding (harness/README.md): the mockups' own sample (5 people and 6 agents, 6 apps connected,
 * 64% of the month's AI spent).
 */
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

export const SETTINGS_FIXTURES: Fixture[] = [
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
  get("/notification-prefs", {
    categories: ["waiting", "replies", "mentions", "threads", "tasks", "routines", "computers", "reactions"].map(
      (id) => ({ id, on: id !== "reactions" }),
    ),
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
];
