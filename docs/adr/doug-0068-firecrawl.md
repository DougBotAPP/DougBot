# doug-0068: Firecrawl for pages a plain read can't open

Status: accepted (2026-11-27) · This instance's own · Builds on ADR 0109 (web reading for every agent)

## Context

`web_fetch` (ADR 0109 §2) is one GET from this server, HTML turned into text. Many pages people ask about don't
survive it: stores and booking sites answer a server's address with 403 or a bot check, and single-page apps send an
empty shell that only JavaScript fills. The agent is then told to try its browser, which only agents with a computer
have, and which is slow.

## Decision

1. **Firecrawl as an optional adapter of `web_fetch`**, on with `FIRECRAWL_API_KEY` (the hosted service) or
   `FIRECRAWL_URL` (the operator's own, with the key if it asks for one). Without either, nothing changes.
2. **The GET first, Firecrawl second.** Firecrawl is asked (`POST /v2/scrape`, Markdown, main content only) only when
   the GET was blocked (401, 403, 429, 503, a captcha), failed (another error, unreachable) or answered a page with
   almost no text or only "enable JavaScript" (`thinPage`). A page the GET read is never sent to Firecrawl: no credit
   spent, nothing of it leaves for a third party.
3. **Never past the guard.** An address the public-URL guard refuses (private, loopback, internal, a redirect to one)
   is never handed to Firecrawl, which would open it from its own network. The outbound check of the run
   (`outboundRefusal`) runs before both.
4. **When Firecrawl can't read it either**, the agent gets the GET's error with Firecrawl's reason after it, and the
   same advice as before (another source, a search, its browser).
5. **Usage.** Each scrape Firecrawl ran is a usage row, provider `web`, model `firecrawl`, at
   `FIRECRAWL_SCRAPE_NANO_USD` (one credit at about the Standard plan's price; an estimate, the bill is Firecrawl's).
   Like every `web` row it is never the agent's budget (ADR 0109).

## Consequences

- Blocked and JavaScript-only pages become readable for every agent, a routine's included, without a computer.
- A self-hosted Firecrawl opens what agents ask for from wherever it runs: the operator puts it where it can't reach
  internal services (said in `FIRECRAWL_URL`'s description). The server's own guard still refuses private addresses
  before asking it.
- Search stays as it was (Brave, SearXNG, the browser, DuckDuckGo); Firecrawl's search is not used.
