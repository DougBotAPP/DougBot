# DougBot desktop: release notes

What the app shows under "What's new in <version>" (Preferences › Updates) and the GitHub Release's notes. The
Desktop workflow (`.github/workflows/desktop.yml`) reads them when it cuts a release, in this order:

1. The run's `notes` input, if typed (one note per line; in the web form, `\n` between notes).
2. This file's section for the version being released: the lines under `## <version>` until the next heading.
3. The commit subjects since the last release.

Write the section before starting the workflow with `release = current`, in the words a person reads in the app:
one short line per change, starting with `- `. A `min-version: x.y.z` line makes older versions update first
(`apps/server/src/routes/desktop.ts`).

## 0.8.17

- Preferences, the menu bar popover and the first run look like the site: plain sheets, a quieter page.
- About DougBot is a small note at the end of Updates.
