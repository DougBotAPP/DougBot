import type { Database } from "@dougbot/db";
import { getOrMake } from "../format";
import { CONNECTOR_CATALOG } from "./catalog";
import {
  type ConnectorListingEntry,
  connectorListing,
  connectorOffer,
  connectorStates,
  type ServerCatalog,
} from "./listing";
import { composioToolName, MCP_PRESETS } from "./presets";
import { CONNECTOR_NAMES, connectorSlug as slug } from "./sites";

/**
 * Every app DougBot connects, as one agent reads it (docs/adr/doug-0072-connectors-via-dougbot.md, §5): what each does,
 * whether this workspace has it, and how to get it. The prompt carries one line pointing here instead of the whole
 * catalog (about 100 apps): the Doug and the agents ask `apps_catalog` when a person names an app or asks what can be
 * connected, so an app is never called off or missing on a guess.
 */

export type AppState = "connected" | "needs_reconnect" | "not_connected" | "unavailable" | "soon";

export interface CatalogApp {
  id: string;
  label: string;
  category: string;
  description: string;
  state: AppState;
  /** Through Composio (by this server's own key or DougBot's connector relay). */
  viaComposio: boolean;
  /** What it does, in a few words each: its actions (Composio) or its scopes (our connectors). */
  can: string[];
}

const MAILBOXES_VIA_COMPOSIO = new Set(["gmail", "outlook"]);
/** The mailboxes connected by IMAP (ADR 0038): off only with `MAIL_IMAP_ENABLED=false`. */
const IMAP_MAILBOXES = new Set(["icloud", "email"]);

/** Display the same action names that agents can call. Give each response its own mutable list. */
const actionWords = new Map<string, string[]>();
for (const { id, composio } of MCP_PRESETS) {
  if (composio)
    actionWords.set(
      id,
      composio.actions.map((a) => composioToolName(composio, a).replace(/_+/g, " ").trim()),
    );
}

function capabilities(entry: ConnectorListingEntry): string[] {
  const words = actionWords.get(entry.id);
  if (words) return words.slice();
  const own = CONNECTOR_CATALOG[entry.id];
  if (own) return Object.values(own.scopes).map((s) => s.label);
  return [];
}

/**
 * Why an app can't be connected on this installation, and who does what about it: the exact reason, so the agent
 * never guesses. Composio's apps need this server's own key or DougBot's connector relay, both chosen by whoever runs
 * the server; our own connectors need the server's OAuth app for them.
 */
export function unavailableWhy(label: string, viaComposio: boolean): string {
  if (viaComposio) {
    return `${label} connects through DougBot's connector relay, which this installation turned off (COMPOSIO_RELAY_URL=off), and it has no Composio key of its own (COMPOSIO_API_KEY). Whoever runs this server turns either back on (SELF_HOSTING.md, "Apps through Composio"); nobody in the workspace can do it from the app. Meanwhile use ${label}'s web version in your browser, the person signing in.`;
  }
  if (IMAP_MAILBOXES.has(slug(label))) {
    return `${label} mailboxes are turned off on this server (MAIL_IMAP_ENABLED=false): whoever runs it turns them back on.`;
  }
  return `${label} needs this server's own sign-in app for it (an OAuth app whoever runs the server registers, SELF_HOSTING.md), or an API key when it takes one (Settings › Connected apps › Add MCP). Meanwhile use its web version in your browser.`;
}

/** Whether a service of the catalog connects through Composio (here, or if this server had it on). */
export const connectsViaComposio = (id: string, catalog?: ServerCatalog) =>
  MAILBOXES_VIA_COMPOSIO.has(id) || Boolean(catalog && connectorOffer(id, catalog)?.via === "composio");

/** The apps and how this workspace stands with each (`person`: of personal connections only theirs count). */
export async function appsCatalog(
  db: Database,
  orgId: string,
  catalog: ServerCatalog,
  person: string | null,
): Promise<CatalogApp[]> {
  const listing = connectorListing(catalog);
  const states = await connectorStates(db, orgId, catalog, { workspace: listing }, person);
  const byLabel = new Map(listing.map((e) => [e.label.toLowerCase(), e]));
  return states.map((s) => {
    const entry =
      byLabel.get(s.label.toLowerCase()) ?? listing.find((e) => s.names.some((n) => slug(n) === slug(e.id)));
    const ownNumbers = s.state === "own_numbers";
    return {
      id: entry?.id ?? slug(s.label),
      label: s.label,
      category: entry?.category ?? "email",
      description: ownNumbers
        ? "The workspace's own WhatsApp numbers, on its WhatsApp page: used with the whatsapp_* tools, never through a connector."
        : s.description,
      state: s.state === "own_numbers" || s.state === "usable" || s.state === "not_given" ? "connected" : s.state,
      // The mailboxes Gmail and Outlook go through Composio too (ADR 0038), outside the listing.
      viaComposio: !ownNumbers && (entry?.via === "composio" || MAILBOXES_VIA_COMPOSIO.has(slug(s.label))),
      can: entry && !ownNumbers ? capabilities(entry) : [],
    };
  });
}

const STATE_WORDS: Record<AppState, string> = {
  connected: "Connected in this workspace",
  needs_reconnect: "Connected, but its sign-in stopped working: someone who manages apps clicks Reconnect on its row",
  not_connected: "Not connected yet, ready in one tap: request_connection (service",
  unavailable: "Not available on this installation",
  soon: "Not open to DougBot yet (its vendor hasn't approved one-click apps)",
};

/** One app in full: what it does and exactly what to do now. */
export function describeApp(app: CatalogApp): string {
  const lines = [`${app.label} (${app.category}): ${app.description}`];
  if (app.can.length > 0) lines.push(`Can: ${app.can.join("; ")}.`);
  if (app.state === "not_connected") {
    lines.push(
      `${STATE_WORDS.not_connected} "${app.label}"): a Connect card here; whoever can connect apps signs in on ${app.label}'s own page and you go on by yourself.${app.viaComposio ? " It connects through Composio, on DougBot's account when this server has no key of its own: nothing to set up." : ""}`,
    );
  } else if (app.state === "unavailable")
    lines.push(`${STATE_WORDS.unavailable}. ${unavailableWhy(app.label, app.viaComposio)}`);
  else lines.push(`${STATE_WORDS[app.state]}.`);
  return lines.join("\n");
}

/** The whole catalog in short: connected first, then what connects in one tap, then the rest, by category. */
export function catalogSummary(apps: CatalogApp[]): string {
  const of = (state: AppState) => apps.filter((a) => a.state === state);
  const byCategory = (list: CatalogApp[]) => {
    const groups = new Map<string, string[]>();
    for (const a of list) getOrMake(groups, a.category, () => []).push(a.label);
    return [...groups].map(([category, labels]) => `  ${category}: ${labels.join(", ")}`).join("\n");
  };
  const parts: string[] = [];
  const connected = of("connected");
  parts.push(`Connected here: ${connected.length > 0 ? connected.map((a) => a.label).join(", ") : "none yet"}.`);
  const reconnect = of("needs_reconnect");
  if (reconnect.length > 0) parts.push(`Need reconnecting: ${reconnect.map((a) => a.label).join(", ")}.`);
  const ready = of("not_connected");
  if (ready.length > 0) {
    parts.push(`Ready to connect in one tap (request_connection with the app's name):\n${byCategory(ready)}`);
  }
  const soon = of("soon");
  if (soon.length > 0) parts.push(`Not open to DougBot yet: ${soon.map((a) => a.label).join(", ")}.`);
  const off = of("unavailable");
  if (off.length > 0) {
    const composio = off.filter((a) => a.viaComposio);
    const rest = off.filter((a) => !a.viaComposio);
    if (composio.length > 0) {
      parts.push(
        `Unavailable on this installation: ${composio.map((a) => a.label).join(", ")}. They connect through DougBot's connector relay, which this installation turned off (COMPOSIO_RELAY_URL=off), and it has no Composio key of its own (COMPOSIO_API_KEY): whoever runs the server turns either back on (SELF_HOSTING.md); nobody can from the app.`,
      );
    }
    for (const a of rest) parts.push(`Unavailable: ${unavailableWhy(a.label, false)}`);
  }
  parts.push('For what one app does and how to get it: apps_catalog with "app".');
  return parts.join("\n");
}

// IDs win over labels, then preset aliases and alternate names. For instance Drive has its
// own id even on servers where Google Workspace also answers to that name.
function indexConnectorNames() {
  const all = [...Object.values(CONNECTOR_CATALOG), ...MCP_PRESETS];
  const index = new Map<string, { id: string; label: string }>();
  function add(name: string, service: { id: string; label: string }) {
    const key = slug(name);
    if (key && !index.has(key)) index.set(key, service);
  }
  for (const entry of all) add(entry.id, entry);
  for (const entry of all) add(entry.label, entry);
  for (const entry of MCP_PRESETS) for (const name of entry.aliases ?? []) add(name, entry);
  for (const entry of all) for (const name of CONNECTOR_NAMES[entry.id] ?? []) add(name, entry);
  return index;
}
const connectorNames = indexConnectorNames();

/**
 * A catalog connector or one-click MCP server by its id, its name ("GitHub", "google-drive") or what it does when a
 * preset answers to that (`McpPreset.aliases`: "geração de mídia"). With `server`, as this
 * server's "Conectar um app" lists it, whether it connects here (`soon`: its vendor hasn't approved DougBot).
 */
export function catalogConnector(
  name: string,
  server?: ServerCatalog,
): { id: string; label: string; available: boolean; soon: boolean } | null {
  const match = connectorNames.get(slug(name));
  if (!match) return null;
  const { id, label } = match;
  if (!server) return { id, label, available: true, soon: false };
  const offer = connectorOffer(id, server);
  return offer ? { id, label: offer.label, available: offer.available, soon: offer.soon } : null;
}

/** The apps a name points at: its id, its label, or a word of its label or description ("instagram", "email"). */
export function findApps(apps: CatalogApp[], name: string): CatalogApp[] {
  const key = slug(name);
  if (!key) return [];
  const exact = apps.filter((a) => slug(a.id) === key || slug(a.label) === key);
  if (exact.length > 0) return exact;
  const alias = connectorNames.get(key)?.id;
  if (alias) {
    const matches = apps.filter((a) => a.id === alias);
    if (matches.length) return matches;
  }
  return apps.filter((a) => slug(a.label).includes(key) || slug(a.description).includes(key)).slice(0, 5);
}
