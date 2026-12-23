# doug-0225: New AI models reach every server with no update

Status: accepted, 2026-12-23. This instance's own. Uses the signed feed of
[doug-0151](doug-0151-marketplace-feed.md); completes [doug-0077](doug-0077-self-host-updates.md).

## Context

The models people choose from, with their prices, are a table in the code (`MODEL_CATALOG`). A new model of a provider
DougBot already talks to is a few lines of data, yet it reached a self-hosted server only with a new image, and the
desktop app only with a new 200 MB version: hours or days after dougbot.app had it.

## Decision

1. **DougBot's site serves its list, signed.** With `MARKETPLACE_FEED_SERVE=on`, `GET /api/model-feed/v1/models` answers
   the list its code carries: every model in order, with prices, and what Claude Code's aliases mean. The Marketplace
   feed's key signs it (`MARKETPLACE_FEED_SIGNING_KEY`), and `kind: "models"` keeps one body from being read as another.
   Merging a model to `main` and deploying the site is all it takes.
2. **Every other server asks every five minutes** (`MODEL_FEED_URL`, `off` outside production) with the number of the
   list it uses. With nothing newer the answer is an empty 204. A newer list is checked, laid over the catalog in
   memory and kept in `instance_model_feed`, signature included, to be checked again at the next start. "Atualizar
   modelos" asks at once.
3. **A list has a number.** `CATALOG_REVISION` goes up with every change to the catalog; a test holds its hash. A server
   takes only a higher number, so an old copy never comes back, and a server newer than the site keeps its own. Undoing
   a mistake is a list with a higher number.
4. **It is data, never code.** Each row is read field by field: a known provider, whole prices, known words. A wrong
   field refuses the row. No address, header or request shape can come this way.
5. **A model that needs new code says so.** Its row has `needs`, above the `MODEL_FEED_LEVEL` older servers have, and
   they leave it out until they update.
6. **Nothing in use disappears.** A model the newer list dropped stays after the list's own, so an agent set to it and a
   call still running keep their price. An alias moves only to a Claude model the server has.

## Consequences

- "Automático" and Claude Code's aliases move to a new model within minutes on every server, as an update would do.
- The server's price for a model follows the site's, so a wrong price there is wrong everywhere until the next list.
  Usage already recorded is never priced again.
- Whoever holds the feed's key can change prices and which model an alias means on every server that reads it.
- Whether a coding CLI on somebody's computer can run a new model still depends on that CLI's own version.
- New providers, Fast Mode's list and the coding plans' models still come with an update.
- Servers older than this decision need one last update.
