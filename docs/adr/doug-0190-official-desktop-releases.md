# doug-0190: One official desktop release channel

Accepted 2026-12-14. Supersedes the build location of doug-0113 and the two-repository timer in doug-0104.

The website, Electron feed and desktop builds follow `DougBotAPP/DougBot`. The timer compares the healthy
deployment with `main` and dispatches `auto` with that exact SHA. It never pushes code between repositories.
The workflow rejects a moved ref before tagging. The release tag identifies the actual build, including the
version-only commit. A release stays a draft until GitHub's asset digests match all local files.

The Mac job uses the `desktop-release` environment restricted to `main`. Distribution requires Developer ID,
notarization and stapling. Test builds use a separate environment. Signing checks must pass before publishing.

With `DESKTOP_RELEASES_PUBLIC=true`, one short-lived anonymous catalog serves the website, desktop updater and
Electron manifests. It sorts stable versions numerically, not by upload time: restoring the archived 0.8.19 for
old Macs and upgrade tests must not offer a downgrade. Only assets listed by GitHub are eligible. Downloads use
public file URLs, so byte-range requests do not spend the anonymous API quota. Private mode and native server
packages keep their existing token requirements.
