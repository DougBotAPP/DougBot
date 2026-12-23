# ADR doug-0224: The app opens again from this computer

- Status: accepted
- Date: 2026-12-23

## Context

Opening the app again took 1.4 s at 200 ms from the server, and grew with the distance: 2.9 s at 500 ms. The last
conversations were already on the computer (the snapshot, `packages/client/src/api/snapshot.ts`) and so were the app's
files, but the page itself (`index.html`) was asked for each time: a new connection and an answer, three trips, before
anything could be drawn. The page is the same file for every address of a workspace and says nothing of the person.

## Decision

1. **The service worker keeps the workspace's page.** A navigation to `/org/...` is answered from this computer, and the
   server is asked for its page beside it, for the next opening. Sign-in, the landing, a client's page, frames and the
   API are never touched (`apps/web/public/sw.js`).
2. **A page is kept only with its files.** After a deploy the server no longer has the older build's files, so the new
   page is kept once the new copies of the files this browser had used are here too, found by name in the build's own
   list (`app-files.json`, `apps/web/vite-app-files.ts`). If any is missing, nothing is kept and the next opening asks the
   server.
3. **After asking the server, what is kept is what it answered, or nothing.** A gateway that sends to its own sign-in is
   seen on the next opening. A server restarting (5xx) and no network change nothing.
4. **A reload always asks the server.** It is how the app moves to a new build and how a person mends a page.
5. **One opening may be a build behind.** The worker tells that tab, which loads the new build on its next page change,
   as a tab open across a deploy already did (`app-version.ts`), with no notice: there is nothing for the person to do.
6. **Every browser gets the worker**, after the first screen, not only the desktop app and those with notifications on
   (`apps/web/src/lib/page-worker.ts`). It asks nothing of the person. Files not renewed in 30 days leave the cache.

## Consequences

Measured in Chrome closed and opened again with the same profile, on a conversation, medians of 7,
`main` against this:

| Distance to the server | Before | After |
|---|---|---|
| 200 ms | 1,431 ms | 490 ms |
| 500 ms | 2,883 ms | 427 ms |

What is left is the browser starting the app, not the network. The first visit of a browser is as before. With a real
browser across two deploys, the older build's files gone from the server, every opening drew the conversation with no
failed request and no error.

`apps/web/test/page-worker.test.ts` holds the rules above against the worker's own source.
