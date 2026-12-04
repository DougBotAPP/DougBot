# doug-0133: MCP Apps show inline, in the same sandbox with no network, and can only propose

Status: accepted (2026-12-04). This instance's own; amends ADR 0016, 0019, 0113 and 0117.

## Context

MCP servers may ship an interactive view of a tool's result (MCP Apps, SEP-1865): the tool names a `ui://` resource
of type `text/html;profile=mcp-app`, and a host runs that page in a frame and talks to it in JSON-RPC over
`postMessage`. DougBot showed only the result's words. The page is third-party code, and what it shows comes from
third-party data, so it must get no more than a live block gets.

## Decision

### Capture (`connectors/mcp.ts`, `connectors/mcp-apps.ts`)

- Every session advertises `capabilities.extensions["io.modelcontextprotocol/ui"] = {mimeTypes:
  ["text/html;profile=mcp-app"]}`.
- A listed tool keeps `_meta.ui.resourceUri` (or the older `_meta["ui/resourceUri"]`), only as a `ui://` address of
  at most 2048 characters. A tool whose `_meta.ui.visibility` leaves out `model` is for its view alone and is offered
  to no model.
- After a call answers without an error, its view is the `ui://` resource of that MIME type embedded in the result,
  else the tool's own resource read with `resources/read` on the same session (5 s). Any other MIME type, another
  address, an empty page or one over 512 KiB is left out. A view never fails a call, never sends it again, and the
  call's words stand. An embedded page is never part of what the model reads.
- The view is kept with the call's arguments (64 KiB), the answer's text (64 KiB) and `structuredContent`
  (256 KiB, 32 levels, 20,000 values), past which each is cut or left out. Header values the session was opened with
  are masked in all of it. No header, token or signed statement is ever part of it.
- A view from a person's own connection (ADR 0099) is kept only in a direct message whose one person is its owner: a
  card shows the whole answer, which the agent's words may not.
- At most 8 views a run. A background run keeps none.

### Storage

No migration. Each call's view is a new conversation block (ADR 0113): an artifact of kind `block`, `in_drive` false,
`untrusted`, whose content is `{kind: "block", html, subtitle, app}` and whose visibility is its conversation's. Only
the server makes one (`createMcpAppArtifact`); `updateArtifact` refuses to replace one, so every card keeps its own
call. It goes on the run's reply through `meta.artifacts` with `app: true`, an approved call's included. It is not
counted as a file the run saved, nor sent to WhatsApp. An agent that opens it reads the call and its answer, never
the page. People may keep it in the Drive, as any block.

### Running (`packages/client/src/lib/mcp-apps.ts`)

The page runs only inside `isolatedPage()`: `sandbox="allow-scripts allow-forms"` with no `allow-same-origin`, and
the policy with `default-src 'none'`, `form-action 'none'`, `webrtc 'block'` and no DNS prefetch. A page that loads
anything from the network doesn't get it. Resource `_meta.ui.csp`, `permissions` and `domain` are ignored. Unlike a
block that is the agent's own page (ADR 0113), it runs as soon as it shows: its code is the connected server's, not
written by an agent that may have been led astray, and it has no way out of its frame but the bridge below.

The bridge speaks a subset of SEP-1865:

| From the page | What happens |
|---|---|
| `ui/initialize` | Host info `DougBot`, protocol `2026-01-26`, theme, locale, `inline`, size, then at once `ui/notifications/tool-input` and `tool-result` |
| `ui/notifications/initialized` | Nothing more to send |
| `ui/notifications/size-changed` | The frame's height, 24 to 8000 px. A shim measures pages that report none. A page growing by the same step over and over (sized from its own frame) stops growing |
| `ui/message` | A proposal: plain text, at most 4000 characters, control and reordering characters removed. After the person's own click inside the frame it goes into the conversation's message box, after what it holds. Otherwise it waits under the frame with a button. Where nothing can be written, it can be copied. It is never sent |
| `ui/open-link` | Only `http` and `https`, with no name or password. The whole address shows under the frame and opens on the person's click, with `noopener,noreferrer` |
| `ui/request-display-mode` | `inline` |
| `ping` | Answered |
| `tools/call`, `resources/*`, `ui/update-model-context`, sampling and anything else | `-32601 Method not found` |

The theme goes to a running page as `ui/notifications/host-context-changed`.

The specification asks a host to wait for `ui/notifications/initialized` before sending anything. We send the call's
data right after the `ui/initialize` answer, in order, so a page that never says it still gets it; a page receives
the answer first either way.

The phone app doesn't run the page: it shows the card with the answer as text and says to open it on the web.

## Consequences

- No view can call a tool, so approvals and the Tool Gateway are never bypassed. Views that depend on calling back
  into their server show only what the call gave them.
- Views that load libraries, fonts or pictures from the network show broken. A server must inline them.
- Not covered: views from Composio sessions and our own native connectors, and `ui/download-file`.
