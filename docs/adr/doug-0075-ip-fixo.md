# doug-0075: A fixed Brazilian IP for the agents' web traffic

Status: accepted (2026-11-27) · This instance's own · Builds on ADR 0237 and docs/adr/doug-0073-internet-emprestada.md

## Context

Some sites answer only visitors from Brazil, or treat a datacenter address as a robot. ADR 0237 lets a person's own
computer lend its internet, but that needs someone's computer online. A workspace whose people are away, or a Cloud
workspace with nobody's computer paired, still leaves from the server's or the VPS's own address.

The Zim Mídia service (ADR doug-0011) already holds each workspace's credit wallet. It now also rents residential
proxies in Brazil, one address per workspace, charged monthly from the same wallet (1,990 credits, R$ 19.90 as of 2026-12-20). The wallet quotes the price even before activation. Clients send the displayed monthly credits back on activation, and a stale price requires a refresh.

## Decision

1. **An add-on, only where the wallet is.** The fixed IP exists when `ZIM_MEDIA_URL` and `ZIM_MEDIA_SECRET` are set,
   on Cloud and self-hosted servers alike. No new environment variable. Owners and administrators (`configure`) turn
   it on in Configurações › Uso and on the phone's Uso screen. Turning it on charges the first month (the service
   answers 402 `no_credit` or 409 `none_available`, shown on the card with "Comprar créditos" and "Tentar de novo").
   Each change is audited (`fixed_ip.changed`, its `on` and `status` only).

2. **The service's contract.** HMAC-signed like every Zim Mídia call, on the workspace's wallet
   (`/v1/wallets/<orgId>`): `GET /proxy`, `PUT /proxy` (on, idempotent), `DELETE /proxy` (off) and
   `POST /proxy/replace` (`{ reason: "blocked" | "unreachable" }`, another address at no charge). The adapter is
   `ZimMedia.proxy` (`packages/adapters/src/zim-media.ts`), its fake `createFakeZimMediaProxy`.

3. **Credentials stay on the server side.** `organization_settings.fixed_ip`, `fixed_ip_status`, `fixed_ip_proxy`
   (sealed with `sealSecret`, AAD `fixed-ip:<orgId>`) and `fixed_ip_renews_at`, through `EXTRA_COLUMNS`. No route
   answers the proxy's address or credentials. They reach a computer only on its socket: `welcome.egressUpstream`, and
   the op `egress.upstream`, whose `upstream` the hub fills in just before sending (`callLocal` in `machine-hub.ts`),
   so a call through another replica never stores them in `machine_rpc`. The runner keeps them in memory only (root's
   daemon in system mode, never a worker), never in an agent's environment: agents reach the proxy only through the
   runner's loopback proxy. Protocol 72 (`EGRESS_UPSTREAM_PROTOCOL`).

4. **The way out, in order.** A connector (unchanged), then a person's lent internet (ADR 0237), then the fixed IP,
   then the server's or computer's own address. Wired where ADR 0237 is:
   - a borrowing computer's loopback proxy (`startEgressProxy`): with a fixed IP it runs even when nothing is lent, and
     a connection nothing lent carries chains to the proxy (HTTP `CONNECT` with Basic credentials, or SOCKS5 with
     username and password, `dialUpstream` in `packages/adapters/src/upstream-proxy.ts`);
   - the workspace computer's relay socket (`startEgressRelay`): nothing lent, the fixed IP before "go your own way";
   - the server's own reads (`createEgressFetch`: `wayOut` = lent, then `fixedFetch`), so `web_fetch` and DuckDuckGo;
   - the server's browser (docs/adr/doug-0062): each workspace's sessions use their own proxy user (`urlFor`), whose
     pages on ports 80 and 443 chain to that workspace's fixed IP. A person's lent internet is not wired there, as before.

   Which computers chain to it: the workspace's own (`usesFixedIp`: managed, this server's host, one marked the
   workspace's that doesn't lend). A person's own computer keeps its own internet.

5. **Same rules as a lent connection.** Ports 80 and 443 only, public addresses only (the name is checked here, then
   resolved by the proxy so sites see Brazil's answers), and the same `NO_PROXY` list: this server, the AI CLIs'
   services and the private ranges.

6. **A failing address is swapped.** A connection the fixed IP fails goes out the own way at once. Three in a row
   (`upstreamFailures`), the runner says `egress.upstream_failed` (the server's own reads and browser count theirs the
   same way), and the server asks `replace` with `unreachable` at most every 30 minutes per workspace, then tells the
   computers the new address.

7. **Off changes nothing.** With the fixed IP off, no frame carries it and every way out is what it was.

## Consequences

- A runner from this version (protocol 72) is needed for a computer to chain to it; older ones keep their usual way.
- The month's renewal lives in the Zim Mídia service; the card reads its status when opened, so a month it couldn't
  renew shows "Sem créditos" and the computers stop chaining to it.
- The service may hand out an HTTP or a SOCKS5 proxy; both are supported.
