# doug-0121. The setup joins Tailscale with a sign-in link

## Context

The default way in (ADR 0060) asked for an auth key: three pages of the Tailscale admin console before the install could go on, which people with a server and no domain did not finish. The image's entrypoint can't offer the link itself: without a key it runs `tailscale up` with 60 seconds to be answered, then restarts with another link.

## Decision

- On a terminal, an empty answer to the key question signs in with a link. A key or an OAuth client secret is accepted as before, and without a terminal one is still required.
- The setup runs `tailscaled` in a container of its own, from the compose file's `tailscale` service and on its state volume, runs `tailscale up` there with what the entrypoint would pass, and shows `AuthURL` from `tailscale status --json` with its QR code. Once the node is in (or waits for approval) that container goes, and the service starts from the state it left, with no key.
- MagicDNS and HTTPS off are said with their page and waited for, at least 15 minutes on a terminal.
- A refused key offers a new one or the link.

Public HTTP without TLS is still never a default.
