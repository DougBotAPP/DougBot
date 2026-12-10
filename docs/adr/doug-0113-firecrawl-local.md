# doug-0113: Firecrawl Local, built into the server

Status: accepted (2026-12-03) · This instance's own · Builds on ADR 0109 (web reading for every agent), ADR doug-0068
(Firecrawl for pages a plain read can't open) and ADR doug-0062 (a program run by the server with none of its
environment)

## Context

Firecrawl turned blocked and JavaScript-only pages into text (doug-0068), but only with a paid key, one page per call,
and only after a plain GET failed. Every other page was the GET's text, with the site's menus and footers in it. People
also asked the Doug to "install Firecrawl". Firecrawl now has a program of its own, `firecrawl-local` (Rust,
AGPL-3.0): one binary that serves Firecrawl's v2 API on the machine it runs on, with no key, account or database.

## Decision

1. **The server runs it (opt-in via `FIRECRAWL_LOCAL=on`, off by default).** `apps/server/src/firecrawl-local/` starts `firecrawl-local serve` on `127.0.0.1`, on a free
   port (`FIRECRAWL_LOCAL_PORT`), and waits up to 10 seconds for `/health`. A crash starts it again, with longer waits
   each time (500 ms to 30 s). Shutting down asks it to end, kills it after 3 seconds, and ends its Chrome with it
   (its own process group). Off by default (`FIRECRAWL_LOCAL=off`) so production starts no extra process unless enabled;
   not found or not answering is logged, and everything works as in doug-0068.
2. **`web_fetch` asks Local first**, then the hosted or the operator's own Firecrawl when set, then the server's own
   GET. Local's reads are usage rows of model `firecrawl-local` at 0; the hosted ones keep
   `FIRECRAWL_SCRAPE_NANO_USD`. A workspace with its own way out (a lent computer, ADR 0237, or its fixed IP, ADR
   doug-0075) reads that way first, since Firecrawl Local leaves from the server's address. Without Local, doug-0068's
   order is unchanged.
3. **Two new tools**, where the server has Local or a Firecrawl key, with no scope, like `web_fetch`:
   - `web_map {url, search?, limit?}`: a site's addresses (at most 100, 40 by default).
   - `web_crawl {url, limit?, max_depth?, include_paths?, exclude_paths?}`: up to 15 pages as Markdown, in at most 60
     seconds and 30,000 characters, each page with its share. A stopped run or one out of time cancels the job; out of
     time, the pages read so far are given. One crawl's pages cost one credit each on the hosted service.
4. **Everyone knows it is there.** Agents read it among their means (`turnMeans`), the Doug in its tools
   (`FIRECRAWL_LOCAL_LINE`): asked to install Firecrawl, it says it is already active. `GET /api/instance` says
   `firecrawlLocal`, for the apps to show; the address is never said. A step shows the site and its path, never the
   query.
5. **The image** compiles the pinned release (0.1.1, its own lock file) in a Rust stage on the machine that builds,
   cross-compiling for the other platform, and ships a Chromium wrapper with `--no-sandbox` (the container drops the
   capabilities Chrome's sandbox needs).

## Security

- **No internal address.** `outboundRefusal` (ADR 0117) and `assertPublicHttpsUrl` run before any Firecrawl is asked,
  Local or hosted; an origin allowed by `MCP_PRIVATE_SERVERS` is read by the server's own GET only. A crawl's page that
  ended at an address the guard refuses is left out. Local itself refuses private addresses at every connection,
  redirects and its Chrome's included (it is never started with `--allow-private`), which also covers a name that
  changes between the check and the connection.
- **Nothing of the server's.** Its environment is `PATH`, a `HOME` under `/tmp`, `TMPDIR`, `FIRECRAWL_CLOUD` and
  `FIRECRAWL_CHROME_PATH`: no key, no database address. The hosted service's key is sent by this server to that
  service alone.
- **Nothing leaves by itself.** `FIRECRAWL_LOCAL_CLOUD` is `off` by default: Local passes nothing on to Firecrawl's
  cloud.
- **A read-only root.** It writes only under `/tmp`.
- **What it reads is outside text**: `web_map` and `web_crawl` are `external` and lower a run's trust like `web_fetch`
  (`OUTSIDE_TOOLS`, `readsPublicWeb`).

## License

`firecrawl-local` is AGPL-3.0, as this project is. It is a separate program, unmodified, spoken to over HTTP; its source
is the crate the Dockerfile names (https://github.com/firecrawl/firecrawl).

## Consequences

- Most pages arrive as clean Markdown, PDFs and JavaScript pages included, at no credits and with no third party.
- It uses the server's memory and CPU: the program, and one Chrome once a page needs JavaScript.
- `web_map` and `web_crawl` leave from the server's address, never from a lent computer or a fixed IP.
- The image takes a few minutes longer to build the first time; the stage is cached after that.
- With Local off and only a Firecrawl key, the two tools work through it at its price, while the general words agents
  read still name Firecrawl Local; each tool's own description says which one it uses.

## Addendum 2026-12-10: on in every Docker install

The compose file sets `FIRECRAWL_LOCAL=on` (`.env` wins, `off` turns it off), so a self-hosted server reads pages as
DougBot's own servers do, at no credits. The schema's default stays `off`: a server started without the image, which
has no program, starts nothing. Measured on dougbot.app, the program takes about 20 MB while it waits; Chrome starts
only for a page that needs JavaScript.
