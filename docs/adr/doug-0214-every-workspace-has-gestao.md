# doug-0214: every workspace has its own Gestão

Status: accepted, 2026-12-19. This instance's own. Replaces ADR [9001](9001-approval-portal.md) §18 and
[doug-0031](doug-0031-embedded-approval-portal.md) §3, where the portal was one workspace's per server.
Code: `packages/engine/src/approval-portal-source.ts`, `ApprovalPortals` in `packages/adapters/src/approval-portal.ts`,
`approvalPortalAdapters` in `apps/server/src/start.ts`.

## Context

A server kept a single approval portal and gave it to one workspace: the one that already had its tasks, else the first
one made. In every other workspace Gestão de projetos said "Em breve", its agents had no portal tool, and Home and "Go
to" lost what reads the board. Nobody chose that: it depended on which workspace of the server came first, and it was
the same on DougBot's site, on a self-hosted server and on the server inside the desktop app.

The reason for the rule was isolation: one business's clients, cards and posts must never be another's. The portal's
own tables already carry `org_id`, so that isolation doesn't need a single portal.

## Decision

1. **Every workspace has a portal**, with its own clients, links, cards, posts, tasks and agents' tools, on every
   server. There is nothing to turn on. An administrator may still take Gestão out of the sidebar (`hidden_tools`).
2. **The portal is asked for by workspace.** `Adapters.approvalPortal` is an `ApprovalPortals`: `forOrg(orgId)` answers
   that workspace's portal, and `portalOf` is the one way a route, a tool, a job or a delivery reaches it. The embedded
   portal is made for one `orgId` and every query of it names that workspace, so an id of another's card or list finds
   nothing.
3. **A bridge is still one workspace's.** The service behind `APPROVAL_PORTAL_URL` holds one operation's clients and
   knows nothing of workspaces, so it serves the workspace that has its tasks (else the first one), written down once
   in `instance_portal_bridge`. The others use the portal kept here. The row has no foreign key: when its workspace is
   deleted, the bridge goes to nobody, never to the next workspace.
4. **The apps read it per workspace.** `GET /me` says `portal` and `portalEmbedded` (the clients and their links are
   managed here) for each one; `portalHere` and `portalEmbeddedHere` (`packages/client/src/lib/sidebar-items.ts`) are the
   checks. "Em breve" stays only for an app talking to a server from before this, or to one with no portal at all (an
   address with no token, doug-0031 §2).
5. **The worker's pass goes workspace by workspace**, only over those with a client, a card or a portal task, plus the
   bridge's. One that fails never keeps the others from their tasks.

## Consequences

- A module that brings a single `ApprovalPortal` keeps working: it is one workspace's, as before (`portalWorkspace`).
- Deliveries, design reviews and a task's attachments resolve the portal by the workspace of the work, so none of them
  can reach another workspace's clients.
- No data moves: what each workspace had stays where it was.
