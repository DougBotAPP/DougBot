// "Mudar para Google" on Conectores (docs/adr/doug-0099-native-google-workspace.md, addendum 2026-12-17): a Composio
// Gmail moves only onto its own owner's Google sign-in. The person finds it on their own mailbox, on Pessoal, whatever
// the team's size; Equipe offers it only for a mailbox of the team's, onto the team's sign-in.
import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { CATALOG, createFakeApi, fakeMailOf, NOW, ORG_ID, seedState } from "./fake-api";
import { MAIL_PROVIDERS } from "./fakes/mail";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};

const GOOGLE = {
  ...structuredClone(CATALOG.connectors[0]),
  id: "google-workspace",
  label: "Google Workspace",
  description: "Agenda, Drive e Gmail.",
  auth: ["oauth"],
  serverUrl: "https://www.googleapis.com/",
  iconUrl: null,
  scopes: [],
  tools: [],
  available: true,
  availableBundles: ["calendar_read", "calendar", "drive_file", "drive", "gmail_read", "gmail"],
} as (typeof CATALOG.connectors)[number];

/**
 * ana@acme.com through Composio (the person's own, or the team's with `box: "team"`), and a Google sign-in of the
 * same address with Gmail: the person's own (`personal`) or the team's.
 */
async function openWith(options: {
  members: "two" | "one";
  signIn: "personal" | "team";
  role: "owner" | "member";
  box?: "mine" | "team";
}) {
  const state = seedState({ connections: [] });
  const me = state.me?.user.id ?? "";
  if (options.members === "one") state.members = state.members.filter((m) => m.userId === me);
  const org = state.me?.organizations[0];
  if (org && options.role === "member") org.role = "member";
  state.connections.push({
    id: "conn-google",
    connector: "google-workspace",
    label: "Google Workspace",
    serverUrl: "https://www.googleapis.com/",
    authType: "oauth",
    accountLabel: "ana@acme.com",
    tokenExpiresAt: null,
    createdAt: NOW.toISOString(),
    revokedAt: null,
    grantedBundles: ["gmail"],
    ownerUserId: options.signIn === "personal" ? me : null,
  } as (typeof state.connections)[number]);
  const api = createFakeApi(state);
  const mail = fakeMailOf.get(api);
  if (!mail) throw new Error("no mail fake");
  mail.providers = structuredClone(MAIL_PROVIDERS);
  mail.accounts = [
    {
      id: "mail-composio",
      provider: "gmail",
      via: "composio",
      address: "ana@acme.com",
      offActions: [],
      askActions: [],
      aliases: [],
      defaultFrom: null,
      label: "ana@acme.com",
      status: "active",
      lastError: null,
      preset: null,
      createdAt: NOW.toISOString(),
      ownerUserId: options.box === "team" ? null : me,
      agents: [],
    } as (typeof mail.accounts)[number],
  ];
  await renderApp(`/org/${ORG_ID}/settings/connectors`, { api });
  await settle(8);
  return state;
}

const migrateButton = () => screen().queryByRole("button", { name: "Migrar para Google" });
const connectButton = () => screen().queryByRole("button", { name: "Conectar Google Workspace" });
const ownerTabs = () => screen().queryByRole("radiogroup", { name: "Apps conectados" });
const toTab = async (name: RegExp) => {
  const tabs = ownerTabs();
  if (!tabs) throw new Error("no tabs");
  await click(within(tabs).getByRole("radio", { name }));
  await settle(4);
};

const withGoogle = async (run: () => Promise<void>) => {
  CATALOG.connectors.push(GOOGLE);
  try {
    await run();
  } finally {
    CATALOG.connectors.splice(CATALOG.connectors.indexOf(GOOGLE), 1);
  }
};

test("the person switches their own Composio mailbox onto their own Google sign-in from Pessoal, in a team of two", async () => {
  await withGoogle(async () => {
    for (const role of ["member", "owner"] as const) {
      const state = await openWith({ members: "two", signIn: "personal", role });
      await toTab(/Pessoal/);
      const button = migrateButton();
      expect(button).not.toBeNull();
      await click(button as HTMLElement);
      await settle(4);
      expect(state.calls.find((c) => c.method === "mail.migrateGoogle")?.args).toEqual([
        ORG_ID,
        "mail-composio",
        "conn-google",
      ]);
      // Equipe shows only the team's mailboxes: the person's own isn't switched from there.
      if (role === "owner") {
        await toTab(/Equipe/);
        expect(migrateButton()).toBeNull();
      }
      cleanup();
    }
  });
});

test("the team's sign-in never takes a person's mailbox: the notice offers their own Google instead", async () => {
  await withGoogle(async () => {
    for (const members of ["one", "two"] as const) {
      await openWith({ members, signIn: "team", role: "owner" });
      if (ownerTabs()) await toTab(/Pessoal/);
      expect(migrateButton()).toBeNull();
      expect(connectButton()).not.toBeNull();
      cleanup();
    }
  });
});

test("a mailbox of the team's switches onto the team's sign-in from Equipe, for who manages connectors", async () => {
  await withGoogle(async () => {
    const state = await openWith({ members: "two", signIn: "team", role: "owner", box: "team" });
    if (ownerTabs()) await toTab(/Equipe/);
    const button = migrateButton();
    expect(button).not.toBeNull();
    await click(button as HTMLElement);
    await settle(4);
    expect(state.calls.find((c) => c.method === "mail.migrateGoogle")?.args).toEqual([
      ORG_ID,
      "mail-composio",
      "conn-google",
    ]);
  });
});
