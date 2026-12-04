# 0268. First-screen workspace bundle in one read, incremental catch-up, and gzip compression

- Status: Accepted
- Code: engine `packages/engine/src/messages.ts` (`after`), `approvals.ts` (`ids`), `blocks.ts` (`messageCards`); server `apps/server/src/routes/app/boot.ts` (`BOOT_PARTS`, `bootRoutes`), `http/compress.ts` (`compressJson`), `routes/app/chat.ts` (`after`, `include=cards`), `client-vitals.ts`, `routes/app/telemetry.ts` (`POST /client-vitals`); client `packages/client/src/api/queries.ts` (`BOOT_SEEDS`, `useBoot`, `readBoot`, `seedBoot`, `unlessBooting`, `catchUpWorkspace`, `keptLive`, `withNewer`, `messagesQuery`, `seedCards`, `conversationKept`, `notifyOncePerFrame`), `api/snapshot.ts` (`readSnapshot`, `restoreSaved`, `revalidateRestored`, incremental serialization), `lib/vitals.ts`, `realtime/connection.ts`, `realtime/machines.ts` (`markFileDeleted`); web `apps/web/src/lib/vitals.ts`, `main.tsx`, `routes/org.$orgId.tsx`, `routes/__root.tsx`, `realtime/context.tsx`; mobile `apps/mobile/app/(app)/_layout.tsx`, `providers/query.ts`, `providers/realtime.tsx`.

## Context

Opening or returning to a workspace triggered a fan-out of parallel requests: 13 shared first-screen endpoints (`channels`, `dms`, `agents`, `formerAgents`, `members`, `roles`, `agentStatus`, `working`, `approvals`, `notificationCount`, `unreadThreads`, `machineOutages`, `sidebarView`), followed by full 100-message channel reads and per-card/per-file/per-approval waterfalls. Snapshot hydration older than 30 s caused child components to immediately refetch all 13 endpoints on mount, and socket reconnects eagerly invalidated every cached query in the workspace. JSON responses under `/api/app/*` were also sent uncompressed.

## Decision

1. **Single-read workspace boot (`GET /api/app/organizations/{orgId}/boot`)**:
   - Executes each requested part (`?parts=` filter optional; defaults to all 13 parts in `BOOT_PARTS`) in-process through `app.request(...)` so per-route authorization and response payloads stay identical to individual routes.
   - Shares the single outer database session lookup across all internal sub-requests via `shareRequestSession(from, to)` without persisting cross-request session caches.
   - `useBoot(orgId)` initiates `readBoot` during the workspace layout render so stale snapshot queries using `refetchOnMount: unlessBooting` wait for the single boot response instead of firing parallel duplicate GETs. Older servers returning 404 fall back cleanly to individual query invalidations.

2. **Gzip compression for `/api/app/*` JSON responses (`compressJson`)**:
   - Compresses JSON responses of at least `COMPRESS_MIN_BYTES = 1024` bytes when `Accept-Encoding` accepts `gzip` (synchronous gzip level 5 up to 256 KiB; `CompressionStream("gzip")` streaming above 256 KiB).
   - Weakens strong `ETag` headers, sets `Vary: Accept-Encoding`, and skips HEAD/101/204/206/304, non-JSON payloads, streams, already encoded responses, and `Cache-Control: no-transform`.

3. **Incremental `after` reads for live conversations & selective reconnect catch-up (`catchUpWorkspace`)**:
   - `listMessages` supports `after?: Date` on top-level timelines (ascending order) and `messagesQuery` tracks continuous live sessions (`openConversation`, `keptLive`). When a live conversation stays open and clean since its last full-page read, refetches request only messages `after` the newest cached message minus `NEWER_READ_MARGIN_MS` (60 s), falling back to a full page if `limit` messages return.
   - On reconnect, `catchUpWorkspace` marks cached queries stale (`refetchType: "none"`), asks `me` and the open conversations first, re-runs `GET …/boot` once (falling back to active boot queries if unavailable), and refetches every other query on screen. Only what isn't shown waits, as does the message page of a conversation no screen has open: nothing sent while the socket was down reached the app, so a thread's header, who is online or a plan's limits left unread would stay old until the screen was opened again.

4. **Inline card/file/approval hydration (`?include=cards`) & startup telemetry (`POST /api/app/client-vitals`)**:
   - `messageCards` collects card artifacts, poll/choice/block states, the newest 40 attached `file` artifact details, and the newest 40 approvals referenced by `meta.approvalId`, seeded directly into query caches by `seedCards`. Deleting an artifact updates loaded channel lists in place via `markFileDeleted`.
   - `notifyOncePerFrame` coalesces TanStack Query notifications once per frame (alongside `notifyManager.batch` in `RealtimeConnection.socket.onmessage`), snapshots serialize incrementally and support `readSnapshot` / `restoreSaved` / `revalidateRestored`, and `POST /api/app/client-vitals` aggregates startup phases and JS lag into 1-minute server summary logs.

## Consequences

- First-screen workspace load collapses 13 HTTP requests into 1 compressed payload, eliminating snapshot mount storms.
- Socket reconnects and channel updates transfer only delta messages and the views on screen, with the first-screen lists in one read, instead of re-downloading each list and the file metadata waterfalls.
