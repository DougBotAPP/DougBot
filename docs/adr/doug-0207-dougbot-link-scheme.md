# doug-0207: DougBot's app links are `dougbot://`

Status: accepted, 2026-12-18. This instance's own. Continues [doug-0206](doug-0206-own-folders.md) (DougBot's own
folders): the same separation from agentes.chat, for the scheme that opens the apps. Amends ADR 0035 (the phone's
OAuth return), ADR 0036 (the desktop's connector return) and the export bundle's `source` (ADR 0055).

## Context

`agenteschat://` is agentes.chat's scheme. DougBot inherited it: the desktop app registered it with the system (macOS
`CFBundleURLTypes`, the Windows `HKCU\Software\Classes\agenteschat` key, Linux's `x-scheme-handler/agenteschat`), the
server sent the phone back to `agenteschat://connectors/oauth` after a connector's sign-in, the pairing link a
computer shows was `agenteschat://connect?…`, and an export's `source.ref` read `agenteschat:<orgId>`. On a computer
with both desktop apps, whichever registered last took every link of the other: a connector's sign-in started in
DougBot came back to agentes.chat, or the other way round. On a phone with both apps the system picks one (iOS by no
rule we control, Android with a chooser).

DougBot's own scheme, `dougbot://`, has existed beside it since 2026-11-12 on the phone (`app.config.ts`), the
desktop and the servers' trusted origins (2026-11-26); the phone's scanner has read `dougbot://connect` since
2026-11-29.

## Decision

1. **Everything DougBot emits is `dougbot://`.** The phone's OAuth return (`APP_OAUTH_RETURN = "app:dougbot"`,
   `APP_OAUTH_REDIRECT = "dougbot://connectors/oauth"` in `packages/engine/src/connectors/oauth-return.ts`), the
   GitHub App's return, the better-auth Expo origin the phone sends (`SCHEME` in `apps/mobile/src/config.ts`), the
   pairing link (`connectLink` in `packages/client/src/lib/server.ts`), the desktop's own links and an export's
   `source` (`{ app: "dougbot", ref: "dougbot:<orgId>" }`).
2. **The phone and the server agree on the return.** iOS's web authentication session catches only the scheme it
   waits on, so a phone build waiting on `agenteschat://` never sees `dougbot://`. The server says it speaks the new
   return in `GET /api/instance` (`appScheme: "dougbot"`); a phone that reads it asks with `returnTo: "app:dougbot"`
   and waits on `dougbot://connectors/oauth` (`appReturnFor` in `apps/mobile/src/features/connectors/logic.ts`), and
   against an older server it keeps `"app:connectors"` and `agenteschat://`. The server answers each marker with its
   own link (`appOAuthRedirect(returnTo, …)`): `LEGACY_APP_OAUTH_RETURN = "app:connectors"` is still read, for phone
   builds already installed, and gets `LEGACY_APP_OAUTH_REDIRECT`.
3. **Servers keep accepting `agenteschat://`.** `APP_SCHEMES` in `apps/server/src/auth.ts` trusts
   `LEGACY_APP_SCHEME` beside `dougbot://`, so a phone build sending the old Expo origin still signs in; the server
   never sends it.
4. **The phone keeps registering `agenteschat`, for now.** Older servers in the field still send it, pairing links
   printed or shown by them still carry it, Android returns an older server's OAuth only through the OS
   registration, and a registration change reaches a phone only with a new native build. The collision with
   agentes.chat's phone app is real, but only where both apps are installed and something still sends the old
   scheme; DougBot's servers no longer do. It goes in the first native build after the servers in the field have
   updated (no DougBot server sending `agenteschat://` for a release cycle).
5. **The desktop stops registering `agenteschat`, now.** That is the clash that sent links to the wrong app:
   `electron-builder.yml` claims only `dougbot` (protocols and the Linux mime type), `registerLinkHandler`
   (`apps/desktop/electron/main/protocol-client.ts`) registers only `dougbot`, and it gives back an older build's
   claim: on macOS and Windows `releaseLegacyScheme` calls `removeAsDefaultProtocolClient` only when this app is the
   default (Electron removes the Windows key only when its command is this very executable), and on Linux
   `releaseLegacyLinux` drops only our launchers from `x-scheme-handler/agenteschat` in `mimeapps.list`. It still
   parses an `agenteschat:` link that reaches it (`isLinkArg` in `deep-link.ts`), and opens one outside as
   `dougbot:` (`withOwnScheme`).
6. **The Windows installer removes only our own stale key.** `customInstall` writes only `dougbot` and deletes
   `HKCU\Software\Classes\agenteschat` only when its command is `"<this exe>" "%1"` (`dougbotLegacySchemeOff` in
   `apps/desktop/build/installer/installer.nsh`), the same for an older Tauri install's executable; agentes.chat's
   key, pointing at its own executable, is never touched. `scripts/bridge-windows-check.ps1` plants agentes.chat's
   key and checks it survives the update.
7. **Imports read both refs.** New exports write `dougbot:<orgId>`; the import flow still reads `agenteschat:` refs.
   An import of our export finds what the same workspace's older export brought (`ownExportTwin` in
   `packages/engine/src/imports.ts`), and applying it renames those rows' `source_ref` to the new ref
   (`renameLegacyExportRows`: a rename, never over a row the new ref already has), so the same agents are updated
   rather than made twice.

## Left as they are

- The phone's SecureStore prefix (`STORAGE_PREFIX = "agenteschat"`): it names stored keys, not a link, and changing
  it would sign every phone out; a rename needs its own storage migration.
- The bundle's `format` (`agenteschat.bundle`, rewritten by the route) and the import source id `agenteschat`, which
  name the file format and the agentes.chat source a person can import from.
- agentes.chat's own names (`chat.agentes.desktop`), and names of other kinds (an MCP server's, a Postgres channel's),
  which other changes of this series cover.

## Consequences

- On a computer with both desktop apps, each app's links open that app. A DougBot desktop updated from an older build
  gives the old scheme back on its first start; agentes.chat's registration is left alone.
- Phones with older JavaScript (before 2026-11-29) can't read a `dougbot://connect` code from the in-app scanner;
  the camera app still opens it through the registration, and every phone build since reads it.
- When the phone drops `agenteschat` (§4), a link an older server sends no longer opens DougBot.
