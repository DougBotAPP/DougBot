# doug-0069: DougBot presents itself as its own product

Status: accepted (2026-11-26) · This instance's own · Builds on SYNC-DOUG.md ("Marca": `brandText`/`brandTree`),
docs/adr/doug-0032-client-code.md (a client's name) and docs/adr/doug-0044-dougbot-official-repo.md (the repositories)

## Context

DougBot started as a copy of agentes.chat that follows it every day. The apps already rename the original project's
name where text leaves for a person (`packages/i18n/src/brand.ts`), so the screens say DougBot. But the product still
introduced itself as a copy in places a person reads: the repository's page ended on "DougBot is a fork of
agentes.chat", and text written for the agents, which they repeat to people (a refusal, a status), called the
computer app "the agentes app", and the agents signed their commits "Theo (agentes)".

The owner's direction: DougBot is its own product now. People who use it, install it or read its repository should
meet DougBot, and only DougBot, except where the license requires naming where the work comes from.

## Decision

**DougBot names itself, everywhere a person or an agent reads.** No text that reaches a person, and no text an agent
reads and may repeat, calls DougBot a fork, a copy or a version of another product, or names the original project as
the product.

**Attribution stays exactly where the license puts it, and nowhere else:**

- `LICENSE`, `NOTICE` (with its section 7(b) attribution line), `TRADEMARKS.md`, `CLA.md` and `COMMERCIAL.md`;
- copyright headers in files;
- the Appropriate Legal Notices: "Based on agentes.chat by Codari Global, LLC" in Settings › About on the web
  (`settings.about.basedOn`, a `KEPT_KEYS` entry), the phone's About and the desktop's About menu (`menus.rs`), and the
  help page `open-source` (`apps/web/src/docs/doug-docs.ts`);
- the AGPL-3.0 section 13 source offer (`SOURCE_URL`) and the terms.

None of these change, and none of them goes through `brandText` (or goes through and stays as written).

**The repository's page** (`.github/README.md`, `.github/README.pt-BR.md`) presents DougBot and ends on a short
credits line ("Credits: based on agentes.chat by Codari Global, LLC · AGPL-3.0") instead of "a fork of".

**Text for the agents** says "the DougBot app" for the app on a computer (`BRAND_NAME`), and agents sign their commits
"Theo (DougBot)". The runner's binary (`agentes-runner`), its folders, the MCP server's id, the package scope's old
names, storage kinds and every other identifier keep their names: they are code, not words, and renaming them would
break computers, connections and data already out there.

**The rename layer stays.** The daily merge from the project DougBot is based on still brings text that names it;
`brandText`/`brandTree` keep renaming it where it leaves, and `packages/i18n/test/brand.test.ts`,
`packages/engine/test/email-brand.test.ts` and `apps/server/test/brand.test.ts` keep failing on any string that still
would. DougBot's own new text is written with DougBot's name from the start and never says "fork".

**What stays as written, on purpose:** addresses (`agentes.chat` hosts, `ping@agentes.chat`, registry images),
`instance.name` (`"agentes.chat"`, which the apps check in `GET /api/instance`), user agents, encryption labels
(`crypto.ts`, `secret-box.ts`), and documents for the people who maintain the code (`SYNC-DOUG.md`, the workflows,
code comments), where "fork" is the accurate engineering word for how the repositories relate.

## Consequences

- A person meets one product, DougBot, in the apps, the emails, the help, the agents' words and the repository's page;
  the license's attribution is where the license asks for it, unchanged.
- A new string that says "fork" or names the original project as the product is a bug, caught by the brand tests
  where it is the original's name and by review where it is "fork".
- Commits agents make from now on read "Name (DougBot)"; older commits keep their author.
