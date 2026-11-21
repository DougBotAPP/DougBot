# The screen harness

The real phone app (`app/`, every screen and its navigation) on the web, against a fixture server, so a screen can be
looked at and photographed without a phone or a simulator. It is how the redesign is checked against its mockups
(docs/adr/doug-0056-redesign-vidro-celular.md): same width, same frame, same sample workspace.

```sh
apps/mobile/harness/up.sh             # fixture server on :8098, the app on http://localhost:8099
apps/mobile/harness/up.sh server      # restart only the fixture server (after editing fixtures)
node apps/mobile/harness/shoot.mjs --out shots --theme dark home=http://localhost:8099/ dm=http://localhost:8099/chat/<id>
```

- **Not in the app.** Only `DOUGBOT_HARNESS=1` on the web turns it on (`metro.config.js`): expo-router's
  `renderRootComponent` becomes `entry.tsx`, which loads Skia's CanvasKit before any screen module runs and draws the
  phone's status bar and home bar; the native-only modules become the stand-ins in `web/` (SecureStore over
  `localStorage`, the browser's WebRTC, the iPhone's safe-area insets). A build never sets it.
- **The data** is `fixtures.ts`: the mockups' fictional studio (Estúdio Farol, Ana, Doug, Rosa, Sony, Kiara, Junin,
  Café Aurora, Vento Sul, Ipê). `server.ts` answers every route `@dougbot/client` calls: what `fixtures.ts` names,
  completed from the client's own types (`shapes.ts`), and every other route with an empty answer of the right shape
  (`defaults.ts`), so a screen nobody filled draws as an empty workspace, never as an error. Unknown routes are logged
  as `MISSING`.
- **No file watching**: Metro runs in CI mode (a busy machine runs out of inotify instances). Run `up.sh` again after
  editing the app; its transform cache keeps that to seconds.
- **The frame**: 390×844 at 3×, insets of the mockups' frame (52 on top, 34 at the bottom; `?top=47` for an iPhone
  14's), `?chrome=0` without the status bar. Light or dark follows the browser's `prefers-color-scheme`
  (`shoot.mjs --theme`).
- Real blur is the browser's `backdrop-filter`, where the phone uses `BlurView`; Skia draws with CanvasKit. Fonts are
  the app's own (expo-font).
