// Sets portal clients' logos from files, by the client's name, through the same engine call as the app's "Trocar logo"
// (`PUT …/portal/clients/{client}/logo`: cut to a square, stored, told to the portal). Reads the server's own env (the
// database, the file storage, the approval portal: its bridge or the one kept here), so run it where the server runs:
//   bun apps/server/scripts/portal-client-logo.ts [--org <orgId>] [--dry-run] "Acme" acme.png "Globex" globex.png
// A name matches a client's shown name or its id, ignoring case, accents and punctuation; failing that, the one client
// whose name starts with it. Without --org, the workspace the portal belongs to. --dry-run only says what it would set.
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "@dougbot/config";
import { createDatabase } from "@dougbot/db";
import { portalClientNaming, portalOf, portalWorkspace, setPortalClientLogo } from "@dougbot/engine";
import { createLogger } from "../src/logger";
import { approvalPortalAdapters, platformBlobStore } from "../src/start";
import { matchPortalClient } from "./portal-client-match";

const TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

const { values, positionals } = parseArgs({
  options: { org: { type: "string" }, "dry-run": { type: "boolean", default: false } },
  allowPositionals: true,
});
if (positionals.length === 0 || positionals.length % 2 !== 0) {
  console.error('usage: portal-client-logo.ts [--org <orgId>] [--dry-run] "<client name>" <file> [...]');
  process.exit(2);
}

const config = loadConfig();
const handle = createDatabase({ url: config.DATABASE_URL, poolMax: 2 });
const db = handle.db;
try {
  await handle.ping();
  const blobs = platformBlobStore(config, db);
  const { approvalPortal } = approvalPortalAdapters(config, db, blobs, createLogger("warn"));
  const orgId = values.org ?? (await portalWorkspace(db));
  if (!orgId) throw new Error("no workspace has an approval portal: pass --org <orgId>");
  const portal = await portalOf(db, approvalPortal, orgId);
  if (!portal) throw new Error("this server has no approval portal on");

  const [naming, items, cards, looks] = await Promise.all([
    portalClientNaming(db, orgId),
    portal.items(),
    portal.cards(),
    portal.clientLooks(),
  ]);
  const ids = new Set<string>([
    ...items.map((i) => i.client),
    ...cards.map((c) => c.client),
    ...Object.keys(looks.logos),
  ]);
  const clients = [...ids].map((id) => ({ id, name: naming.names.get(id) ?? null }));
  for (let i = 0; i < positionals.length; i += 2) {
    const wanted = positionals[i] as string;
    const path = positionals[i + 1] as string;
    const contentType = TYPES[extname(path).toLowerCase()];
    if (!contentType) throw new Error(`${path}: a PNG, JPEG or WebP file`);
    const client = matchPortalClient(clients, wanted);
    const imageBase64 = readFileSync(path).toString("base64");
    if (values["dry-run"]) {
      console.log(`would set ${client.name ?? client.id} (${client.id}) ← ${path}`);
      continue;
    }
    const { logo } = await setPortalClientLogo({ blobs, portal }, orgId, client.id, { imageBase64, contentType });
    console.log(`${client.name ?? client.id} (${client.id}) ← ${path}: ${logo}`);
  }
} finally {
  await handle.close();
}
