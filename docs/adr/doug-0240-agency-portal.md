# 0240. Agency identity and reports on the client's approval portal

Accepted 2026-12-26. Extends doug-0031, doug-0105 and doug-0214.

## Identity and permissions

The built-in portal keeps one identity per workspace in `organization_settings.portal_brand`. In Configurações › Clientes do portal, people with `configure` can set the agency name, a small raster logo, two colours and one approved host. Changes leave a `portal.brand_updated` audit entry. The workspace name and the app's colours remain the defaults. The logo travels inline with the page to keep third-party requests out of approval sessions. The client keeps its own name, account and preview picture. The source offer stays visible.

The existing `assign_work` permission controls who sees client links. A link ending in `#resultados` opens the report with the same access to the whole client portal. Treat it as an approval link. Rotating or revoking the link applies to both views. The workspace served by an external bridge keeps its own setup there.

## Connecting an agency domain

Hosts are delegated by the installation operator. A workspace cannot name a new destination for bearer tokens. For each host the operator should follow these steps.

1. Confirm the agency controls the domain and belongs to the intended workspace. Create a DNS CNAME for a dedicated subdomain such as `portal.example.com` pointing to the installation's reverse proxy, or point A/AAAA records to that proxy.
2. Install a TLS certificate for the exact hostname and configure renewal. Route `/p/*`, including `/p/api/*`, and the web build's static assets to the same installation. Keep the URL on this host. Allow uploads, range requests and all portal methods. Exclude the app's sign-in and private API, strip cookies, avoid caching private responses and redact token paths from access logs. Check with an invalid token before enabling real links.
3. Add `APPROVAL_PORTAL_DOMAINS=0194e195-3b4e-7ed4-a398-3909a7516c12=portal.example.com` to the server environment, substituting the workspace UUID and lowercase hostname. Separate additional pairs with commas. Restart the server and workers. In Personalizar portal, select the domain and save.
4. Before relinquishing a domain, remove the pair, restart every instance, drain previously queued emails, rotate exposed links and retire the proxy and DNS records. Newly generated links fall back to `PUBLIC_URL` whenever the saved host is absent from the workspace's allowlist. Changing the host alone preserves existing tokens.

## Results

Each page read compares the last 30 days with the preceding 30. A visible post counts once per period for each recorded milestone of initial delivery, a requested adjustment and approval. Published posts use their actual recorded publication date, even if the team marked them published later. The same token-scoped query excludes archived work and other clients. The report describes work delivered through the portal. Social audience and engagement figures would require a separate data source.
