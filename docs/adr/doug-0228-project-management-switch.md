# 0228. Gestão de projetos can be off for a workspace

Status accepted, 2026-12-23. Amends doug-0214, which gave every workspace its Gestão.

One self-hosted server holds workspaces of different businesses. An agency lives in Gestão de projetos. A law firm on the same server has no pieces to approve, and its agents offer portal cards nobody will use. The switch in "Tools in the sidebar" only hides the icon, so the agents, the jobs and the clients' page went on.

## Decision

`organization_settings.project_management` says whether a workspace uses Gestão. It is on by default and stays on in every existing workspace. Whoever holds `configure` changes it in Settings › General on the web and the phone, and the change is audited as `organization.project_management_changed`. `DOUG_PROJECT_MANAGEMENT=off` makes it start off in workspaces created from then on, and changes none that exists.

The server decides, in one predicate: `projectManagementOn` in `packages/engine/src/project-management.ts`. `portalOf`, the one way to reach a portal, reads it first and answers that there is none. The routes, the agents' tools, the passes that step the portals and the bridge's workspace all go through there. What reads the portal's tables directly asks the predicate itself: the prompt blocks, the notices, the digest, the sector card, the ronda, WhatsApp's client work and the client's page. A run already under way has its listed portal tools refused at the call.

`GET /me` sends `projectManagement`, and `portal: false` with it, so an app that doesn't know the switch shows the workspace as one with no portal. A current app takes the place out of its menus, and the address says Gestão is off, with the way to Settings for who may turn it on and who can for who may not.

The client's link stays valid. While Gestão is off every route under `/p/api/<token>` answers 404 with `portal.paused`, and the page says it isn't available right now and names no reason. No decision, mark or file is accepted.

Off is a pause. Clients, cards, posts, links and lists stay as they are, and nothing reconciles cards and tasks meanwhile, so no pass can take an unanswered board for an emptied one. Turning it on wakes the notices that waited and the passes go on from what they kept.

## What stays

- Revisão (videos) and Quadros work with no Gestão, so they stay. Each has its own switch in "Tools in the sidebar".
- Tasks made from cards stay as ordinary tasks, with no link to the board.
- A video approved in Revisão while Gestão is off isn't put on a card afterwards: its queued delivery ends as failed, with the reason.
- The bridge (ADR 9001) keeps its one workspace. Turning Gestão off there doesn't hand the bridge to another one.
