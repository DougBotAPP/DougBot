# doug-0247. The phone app updates over the air

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Every fix to the phone app, even a word, needed a new build and, for the App Store, a review. Most changes touch only the JavaScript, which Apple and Google let an app download as long as it doesn't change what the app is for.

## Decision

1. **EAS Update with `expo-updates`** (MIT). The app looks for an update as it opens (never waiting for it) and again when it comes back to the front, at most every 30 minutes (`src/features/updates/live-update.ts`). What was downloaded is used the next time the app starts, or at once from Você › Sobre. The app never restarts by itself: it could cut a call, a recording or a message being written.
2. **One channel per kind of build**, in `eas.json`: `production` (App Store and Google Play), `apk` (the direct download), `preview`. A fork's builds ask its own EAS project, by `EAS_PROJECT_ID`.
3. **The runtime version is the native side's fingerprint**, not the store's version, which let new JavaScript reach an old build of the same number without the native code it needs. `fingerprint.config.js` adds what Expo doesn't see (the widgets' Swift, our plugins' files, the patches at the root) and leaves out what only the building machine has (the Apple team, Firebase's file), so the publisher and the build come to the same number.
4. **One way to publish**, `bun run update` (`scripts/publish-update.ts`): it takes the build's variables from `eas.json`, runs the build gate, and refuses work that isn't in `main` and native changes no build has. Publishing is by hand, as builds are.

## Consequences

- Only builds made from this change on take updates; the ones before stay as they are.
- The JavaScript in the field may be newer than the build's number: error reports carry `update_id`.
- An update that breaks as it opens is dropped by the phone, which goes back to the last one that worked.
- EAS counts each phone that downloads an update in a month; past the plan's number it charges per phone.
- Updates aren't signed with a key of our own: EAS offers it only on a higher plan. Whoever holds the Expo account can publish one.
