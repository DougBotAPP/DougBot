# DougBot (phone app)

This is DougBot's phone app (AGPL-3.0; NOTICE says where it comes from), with the DougBot identity
(`identidade/dougbot-identidade`: IDENTIDADE.md, tokens.css, dougbot-avatar.js).

- **Brand**: name DougBot, bundle id / package `app.dougbot` (`.preview`, `.development`), scheme `dougbot` (plus
  agentes.chat's `agenteschat`, which servers from before docs/adr/doug-0207-dougbot-link-scheme.md and their QR codes
  still send), default server
  `https://dougbot.app` (`EXPO_PUBLIC_API_URL` in eas.json, fallback in app.config.ts and `src/config.ts`).
  The EAS project is not set: `eas init` creates the owner's own and writes its id into `DOUGBOT_EAS_PROJECT_ID`
  (app.config.ts), or the build's `EAS_PROJECT_ID` gives it. Step by step for TestFlight: `TESTFLIGHT.md` beside the
  repo (`doug-mobile`).
- **Tokens**: `src/brand/tokens.ts` (`--db-*` in TS, dark and light); `src/ui/palette.ts` maps them onto the app's
  colors. Green (#9CFA05) only on the Doug and the screen's main action (Button primary, the composer's send);
  a choice uses the soft green; on light, green words and edges take #3E6B00 (AA). Radii 8/12/16/22/34, no pills.
  Theme: Escuro / Claro / Sistema (Você › Aparência), the system by default.
- **Type**: Manrope (titles, names, the signature), Inter (interface, conversation), JetBrains Mono (code), embedded
  from `@expo-google-fonts/*` (`src/providers/fonts.ts`); `Text`/`systemText` pick the family per weight.
- **Bots are code, never images**: `src/brand/dougbot-avatar.js` (the identity's drawer) drawn as SVG by
  `AgentAvatar` (`react-native-svg`'s `SvgXml`); `src/brand/bots.ts` says which bot each agent is (the same rules as
  the web) and maps the agent's mode to the five states. An agent may have a real photo (`agent.photo`, PUT/DELETE
  `…/orgs/{orgId}/agents/{agentId}/photo`); without one, or if it fails, the drawn bot. The signature is live text
  (`src/ui/Assinatura.tsx`). The only bitmaps are the store's (icon, adaptive icon, splash, notification glyph),
  rendered from the avatar's code by `bun scripts/brand-assets.ts`.
- **Groups**: channels are "Grupos" in pt-BR and "Groups" in en; a group shows its photo and display name
  (`channels.icon`, `channels.display_name`). Agents hidden from AGENTES on the web stay hidden in the app's lists;
  search still finds them.

### Prancha (visual board in a browser)

`DOUGBOT_PRANCHA=1 bunx expo start --web` (or `expo export --platform web`) serves `prancha/` instead of `app/`: the
app's own components with sample data (`prancha-src/telas.tsx`), one screen per address (`/inicio`, `/dm`, `/grupo`,
`/composer`, `/execucao`, `/busca`, `/configuracoes`, `/aparencia`, `/sobre`, `/agente`, `/time`, `/login`,
`/servidor`, `/abas`). On the web, Skia needs `canvaskit.wasm` at the root (copy it from `canvaskit-wasm/bin/full`).
It is not the app (no server, no navigation) and never goes into a build.

# agentes (phone app)

Expo + React Native app for DougBot (ADR 0035).

Code is checked in CI (`.github/workflows/ci.yml`: lint, typecheck,
unit tests of the pure logic in `apps/mobile/test`). Android builds on the **Android build** workflow
(`.github/workflows/android.yml`) and iOS on **iOS build** (`.github/workflows/ios.yml`); EAS
(`.github/workflows/mobile.yml`) still works for either platform.
The native projects (`ios/`, `android/`) are made from `app.config.ts` and `plugins/` by `expo prebuild` and never
committed. **Credentials never go in the repo** (it is public): the upload key, Firebase's files and store accounts
live in GitHub's secrets or the stores.

Every EAS build but the development client first runs `scripts/build-gate.sh` (the `eas-build-post-install` hook):
the app's unit tests, its typecheck and `expo install --check`. A red check stops the build before it compiles, so
it never reaches TestFlight; it doesn't depend on GitHub's CI being up. By hand: `bun run mobile:check`, and
`bun run mobile:check --bundle` also makes the iOS bundle and compiles it to Hermes bytecode.
`react-native-keyboard-controller` is pinned past the SDK's version on purpose (`expo.install.exclude`).

## Updates over the air

A change with no native code reaches the installed apps with no new build or store review (EAS Update,
docs/adr/doug-0247-updates-over-the-air.md). From `apps/mobile`, on an up-to-date `main`, with `EXPO_TOKEN` set:

    bun run update --profile production --platform ios --message "What changed"
    bun run update --profile apk --platform android --message "What changed"

`production` with `android` is Google Play's. `--dry-run` only says which builds it would reach; `--rollout 10` starts
with 10% of the phones (`eas update:edit` raises it). When something native changed, the command stops and says a new
build is needed. To undo one: `eas update:rollback`. Only builds made by EAS have a channel, so those from GitHub,
Xcode Cloud or a Mac by hand take no updates.

## CarPlay

`DOUGBOT_CARPLAY=1` before `expo prebuild` adds the app in the car (docs/adr/doug-0130-carplay-voice.md). Apple gave
`app.dougbot` the entitlement (`com.apple.developer.carplay-voice-based-conversation`) and the App ID has the
capability, so a signed build takes it in its profile. Off by default: the iOS workflow's `carplay` input and the EAS
profile `carplay` (`production` with it on) turn it on. A build sent to the App Store with it on shows the icon in
everyone's car, so it goes to TestFlight first. A simulator build works without the entitlement.

## Android releases and Firebase

For the direct-download APK (EAS profile `apk`) and the Play bundle (`production`), set `GOOGLE_SERVICES_JSON` as a
**file** variable in the EAS `production` environment. Use the Android client `google-services.json` for `app.dougbot`
from the Firebase project that sends the pushes, never a service account. For `eas build --local`, supply the path
locally. GitHub's separate Android workflow takes the same file in base64 as described below.

Expo adds the Google Services plugin at prebuild. The release Gradle tasks check the final APK or AAB against the
file with `aapt2` before upload. To recheck a file, run `node scripts/android-firebase.js path/to/app.apk` in
`apps/mobile` with `GOOGLE_SERVICES_JSON` set and `aapt2` on `PATH` (an AAB also needs the JDK's `jar`). Development,
preview and local self-builds using the standard `assembleRelease` or `bundleRelease` tasks can omit Firebase and
run without Android push.

## Android on GitHub Actions

Run **Android build** (Actions → Run workflow) with `preview` (an arm64 APK to install directly, kept as the run's
artifact) or `production` (an app bundle for arm64 and 32-bit ARM phones; with `PLAY_SERVICE_ACCOUNT_JSON` set it also
goes to the Play Store's internal track as a draft). It runs `expo prebuild --platform android --clean` and Gradle on
GitHub's standard runner (or `CI_RUNNER_XLARGE`), with extra swap and two Gradle workers so it fits in 16 GB;
`plugins/with-android-release-signing.js` signs the release with the upload key from the environment. Nothing goes
through EAS.

One time, in GitHub → Settings → Secrets and variables → Actions:
1. The upload key: make one once (`keytool -genkeypair -v -storetype PKCS12 -keystore upload.keystore -alias upload
   -keyalg RSA -keysize 2048 -validity 10000`) and keep it and its password somewhere safe; every update on the Play
   Store is signed with it (Play App Signing lets Google reset a lost one). Add `ANDROID_KEYSTORE_BASE64`
   (`base64 -i upload.keystore`), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`upload`) and
   `ANDROID_KEY_PASSWORD` (a PKCS12 keystore uses the same password for both). Without them the workflow stops at
   its first step.
2. `GOOGLE_SERVICES_JSON_BASE64`: Firebase's `google-services.json` in base64, required for `production`.
   A preview without a matching `app.dougbot.preview` client builds without push (ADR 0152).
3. The variable `ANDROID_VERSION_CODE_BASE` (Variables tab, not Secrets), added to the run number: the last version
   code on Play, or `0` before the first upload. A production build stops at once without it.
4. Optional: `PLAY_SERVICE_ACCOUNT_JSON` (a Play Console service account allowed to release; Play takes API uploads
   only after the app's first bundle was uploaded by hand).

A preview APK installs over an earlier one only when both were signed with the same key.

## iOS on Xcode Cloud

This project's iOS checks and builds run on Xcode Cloud (Apple's, with the developer account), not on GitHub
Actions. The native project isn't committed, so `ios/ci_scripts/ci_post_clone.sh` (the one committed file under
`ios/`) makes it after the clone: bun and node, the dependencies, `expo prebuild` and CocoaPods. Xcode Cloud then
works on `apps/mobile/ios/DougBot.xcworkspace`, scheme `DougBot`.

Because `ios/` exists in every checkout, a plain `expo prebuild` (or `expo run:ios`) on a fresh one reuses it and
makes no Xcode project. Prebuild iOS with `sh scripts/prebuild-ios.sh` (it keeps `ci_scripts/` aside meanwhile), or
with `--clean` and then `git checkout ios/ci_scripts`. EAS drops the folder before it installs
(`eas-build-pre-install` in `package.json`), so its own prebuild starts from nothing.

Set up once, from a Mac with Xcode signed in to the team:

1. `bun install`, then in `apps/mobile`: `APP_VARIANT=production sh scripts/prebuild-ios.sh`, so the workspace
   exists locally.
2. Open `apps/mobile/ios/DougBot.xcworkspace` in Xcode, then Integrate › Create Workflow, and give Xcode Cloud access
   to `zimcontent/dougbot` on GitHub.
3. Workflows (App Store Connect › Xcode Cloud):
   - **Simulators**, on a push to `qa/**` or by hand: Test action on the iPhones to check, or Build for simulators.
   - **TestFlight**, by hand: Archive (iOS, App Store Connect), then TestFlight internal testing.
4. Environment, per workflow: `APPLE_TEAM_ID`, and `IOS_BUILD_NUMBER_BASE` above the last build sent from EAS
   (Xcode Cloud's own number is added to it).

## iOS on GitHub Actions

Run **iOS build** (Actions → Run workflow): production only, sent to TestFlight (or, with "Send to TestFlight" off,
an `.ipa` kept as the run's artifact). It runs `expo prebuild --platform ios --clean`, `pod install`, then
`xcodebuild archive` and `-exportArchive` on a macOS runner. Signing is automatic: with the App Store Connect API
key, Xcode asks Apple for the certificate and the profiles of the app and its share extension
(`app.dougbot.share-extension`, app group `group.app.dougbot`), so no certificate or profile is stored
anywhere. Nothing goes through EAS.

One time:
1. In App Store Connect: the app exists for `app.dougbot` (an upload is refused before that), and an API key
   with the **Admin** role (Users and Access → Integrations → App Store Connect API); automatic signing takes no
   lesser role.
2. In GitHub → Settings → Secrets and variables → Actions: `APPLE_TEAM_ID` (the team's id), `ASC_API_KEY_ID` (the
   key's id), `ASC_API_ISSUER_ID` (the issuer id) and `ASC_API_KEY_P8` (the text of the `.p8` file). Without them
   the workflow stops at its first step.
3. Optional: the variable `IOS_BUILD_NUMBER_BASE` (added to the run number) above the last build number in App
   Store Connect, if any.

A build made by your own team needs your own bundle id: Apple gives `app.dougbot` to one team only.

## Get a build on a phone with EAS

1. One time, on expo.dev: create an access token (Account settings → Access tokens). The EAS project
   already exists; its ID is in `app.config.ts` (`EAS_PROJECT_ID` overrides it).
2. In GitHub → Settings → Secrets and variables → Actions: secret `EXPO_TOKEN` = the access token.
3. Run the workflow **Mobile build (EAS)** (Actions → Run workflow), profile `preview`, platform `all`.
   Builds run only by hand, so the EAS quota is spent on purpose. The button appears once this workflow is on `main`.
4. Open the build on expo.dev from the phone:
   - Android: the `preview` profile makes an APK; install it from the link.
   - iOS: `preview` is an internal (ad hoc) build. Register the iPhone once on expo.dev
     (Devices → Register, a link to open on the phone), then build again. iOS builds need an Apple
     Developer account connected to EAS (credentials are managed by EAS on the first build).
5. `development` builds include the dev client; `production` builds go to the stores (`eas submit`).

## Environment

Set in the build's environment: the Android workflow, or per profile in `eas.json` (`build.<profile>.env`) /
on expo.dev (EAS environment variables) for EAS:

| Variable | What | Default |
| --- | --- | --- |
| `EXPO_PUBLIC_API_URL` | The default server. **Must be the server's `PUBLIC_URL` host** (see below). | `https://dougbot.app` |
| `EAS_PROJECT_ID` | EAS project, for those who build with EAS. | ours (`8514d5b3-…`) |
| `GOOGLE_SERVICES_JSON` | Path to Firebase's `google-services.json` (the Android workflow writes it from a secret): push on Android (FCM). | none |
| `ANDROID_VERSION_CODE` | The build's version code (the Android workflow's run). | from the config |
| `APPLE_TEAM_ID` | The Apple team that signs the iOS app and its share extension (the iOS workflow's secret). | none |
| `IOS_BUILD_NUMBER` | The build's number on iOS (the iOS workflow's run). | from the config |
| `APP_VARIANT` | `development` / `preview` / `production`: name and bundle id suffix, so all three install side by side. | `production` |

Why the API URL must equal the public URL: React Native's WebSocket adds an `Origin` derived from the URL
(`wss://host` → `https://host`). The server accepts a request without `Origin` that carries
`X-DougBot-Client: mobile` (the app also sends it as `X-Agentes-Client`, the only name servers older than
docs/adr/doug-0209-dougbot-wire-names.md read), and refuses a foreign `Origin` even with the header. So the app's host must be the
one the server considers its own.

People can point the app at their own server ("Servidor: DougBot · Trocar" on sign-in, a QR code from the web
app's "Abrir no celular", or a `dougbot://connect?server=…` link). The app checks `GET /api/instance` first and,
for the same reason, uses the address the server gives there (its `PUBLIC_URL`); when that address doesn't answer from
the phone, the server is refused with that host in the message. Switching signs out of the previous server. Pushes from
a self-hosted server reach the app from the stores, on Android and on the iPhone, through DougBot's push relay
(`PUSH_SENDER`, ADR 0152, ADR 0178).

Push on the iPhone comes straight from Apple (APNs), with no Expo service in between: the app registers the system's
own device token, its bundle id and whether the build gets its pushes from Apple's sandbox, read from the profile
that signs it (`src/lib/push.ts`). The server sends with an APNs auth key of the team that signs the app (`APNS_KEY`,
`APNS_KEY_ID`, `APNS_TEAM_ID`, and the bundle ids in `APNS_APP_IDS`); the bundle id needs the Push Notifications
capability, and a build made by your own team is pushed by your own server's key.

Server side (not in this folder): Better Auth's Expo plugin trusts `dougbot://` (and `agenteschat://` for older
builds); Sign in with Apple needs
`APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, and the native iOS button sends an ID
token whose audience is the bundle id `app.dougbot` (the server's Apple provider must accept it).

## How it fits together

- `app/_layout.tsx`: providers + the session gate (signed out → `app/(auth)`, signed in with an organization →
  `app/(app)`). `app/(auth)`: sign in and sign up (forgot password in place), your server and the QR scanner.
  `app/connect.tsx`: the `dougbot://connect` confirmation, in either state. The current server: `src/lib/server.ts`.
- `src/providers`: theme, i18n (`@dougbot/i18n` + `src/i18n/keys.*.ts` under `mobile.*`), React Query, API
  (`useApi()` from `@dougbot/client`), session (`useSession`), organization (`useOrg`), realtime
  (`useRealtime` → `{ connection, status }`), push (`usePush().ask()`), fonts.
- `src/lib`: auth client (session cookie in SecureStore), API client, WebSocket factory, push registration.
- `src/ui`: the design system for React Native (`import { … } from "@/ui"`).
- `src/features`: the screens and their pure logic (`logic.ts`, tested in `test/features`). Everything comes from the
  API through `@dougbot/client` hooks, with no workarounds: unread counts and last lines from `GET …/channels` (and
  `useMarkChannelRead` on open), "Trabalhando agora" from `GET …/active-runs` (everyone, not only admins), "Seguir" in a
  thread (`useFollowThread`, live via the `thread.follow` person event), "Fixar" and "Fixadas" (`usePinMessage`,
  `usePins`, live via `message.pinned`/`message.unpinned`), "Lembrar" (`useReminderAction`, time with the device's
  offset and time zone) and "Copiar" (`expo-clipboard`).
- `src/agent`: agents drawn by the single engine (`@dougbot/ui/agent/engine`) through a recorder + Skia
  replay (`recorder.ts`, `skia-ctx.ts`); one shared ~25 fps clock.
- `src/sky`: sky, fuse, spend bar and plan track as Skia shaders; `math.ts` mirrors the shader and is tested
  against the web's math (`@dougbot/ui/sky/math`).

## Fonts

`assets/fonts` holds static instances from Google Fonts (all SIL Open Font License, texts in `OFL-*.txt`):
Funnel Display Light (large titles) and Doto at ROND 100, weight 600 (every count). Body and UI text use the
system font (SF Pro / Roboto) at the platform's sizes and follow the person's text size setting: the scale is
`src/ui/type-scale.ts` (HIG text styles on iOS, Material 3 on Android), used through `Text` variants and
`systemText` in `src/ui/Text.tsx`.
React Native has no variable-font axes, so each is a separate file; the family names are the keys in
`src/ui/theme.tsx` (`fonts`). To refresh them, request the same instances from
`https://fonts.googleapis.com/css2?family=Funnel+Display:wght@300&family=Doto:ROND,wght@100,600`
without a browser user agent (it then serves `.ttf`).

## Images

`assets/images/*.png` are placeholders generated from the agent engine's shape and dither (icon 1024, Android
adaptive foreground 1024, splash 512, notification 96 white silhouette). Replace them with the final art at the
same sizes.

## React versions in the workspace

React Native's renderer needs the exact React it was built with (SDK 58: `react@19.3.0`), while the web may
resolve a newer patch at the root. `metro.config.js` resolves `react` and `react-native` from this folder for
every package, so the app bundle has a single React. Hierarchical lookup stays on (Bun's hoisted layout nests
conflicting versions under the packages that need them).
