# doug-0069: DougBot presents itself as its own product

Status: accepted (2026-11-26) · This instance's own · Builds on SYNC-DOUG.md ("Marca": `brandText`/`brandTree`),
docs/adr/doug-0032-client-code.md (a client's name) and docs/adr/doug-0044-dougbot-official-repo.md (the repositories)

## Context

DougBot follows the origin project's public work every day (SYNC-DOUG.md). The apps already rename the origin
project's name where text leaves for a person (`packages/i18n/src/brand.ts`), so the screens say DougBot. But the
product still referred to another name in places a person reads: the repository's page ended on a credit line
naming another product, and text written for the agents, which they repeat to people (a refusal, a status), called
the computer app by the earlier name, and the agents signed their commits with the earlier name too.

The owner's direction: DougBot is its own product now. People who use it, install it or read its repository should
meet DougBot, and only DougBot, except where the license requires keeping the notices.

## Decision

**DougBot names itself, everywhere a person or an agent reads.** No text that reaches a person, and no text an agent
reads and may repeat, refers to another product's name as this product's, or presents DougBot as coming from
elsewhere.

**The license notices stay exactly where the license puts them, and nowhere else:**

- `LICENSE`, `NOTICE`, `TRADEMARKS.md`, `CLA.md` and `COMMERCIAL.md`;
- copyright headers in files;
- the Appropriate Legal Notices: the license notices in Settings › About on the web
  (`settings.about.basedOn`, a `KEPT_KEYS` entry), the phone's About and the desktop's About menu (`menus.rs`), and the
  help page `open-source` (`apps/web/src/docs/doug-docs.ts`);
- the AGPL-3.0 section 13 source offer (`SOURCE_URL`) and the terms.

None of these change, and none of them goes through `brandText` (or goes through and stays as written).

**The repository's page** (`.github/README.md`, `.github/README.pt-BR.md`) presents DougBot and ends on a short
credits line ("Credits: free software under the AGPL-3.0" / "software livre sob a licença AGPL-3.0").

**Text for the agents** says "the DougBot app" for the app on a computer (`BRAND_NAME`), and agents sign their commits
"Theo (DougBot)". The runner's binary (`agentes-runner`), its folders, the MCP server's id, the package scope's old
names, storage kinds and every other identifier keep their names: they are code, not words, and renaming them would
break computers, connections and data already out there.

**The rename layer stays.** The daily merge from the origin project still brings text that names it;
`brandText`/`brandTree` keep renaming it where it leaves, and `packages/i18n/test/brand.test.ts`,
`packages/engine/test/email-brand.test.ts` and `apps/server/test/brand.test.ts` keep failing on any string that still
would. DougBot's own new text is written with DougBot's name from the start and never borrows another product's.

**What stays as written, on purpose:** addresses (the `OFFICIAL_HOSTS` entries, the notification e-mail, registry
images), `instance.name` (what the apps check in `GET /api/instance`), user agents, encryption labels
(`crypto.ts`, `secret-box.ts`), and documents for the people who maintain the code (`SYNC-DOUG.md`, the workflows,
code comments), where the sync's mechanics are described as they work.

## Consequences

- A person meets one product, DougBot, in the apps, the emails, the help, the agents' words and the repository's page;
  the license's notices are where the license asks for them, unchanged.
- A new string that names the origin project as the product is a bug, caught by the brand tests
  where it is the origin's name and by review anywhere else.
- Commits agents make from now on read "Name (DougBot)"; older commits keep their author.
