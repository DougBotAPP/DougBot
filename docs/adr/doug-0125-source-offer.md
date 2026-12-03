# doug-0125: The server offers its own source

Status: accepted, off by default. 2026-12-03.

## Context

AGPL-3.0 section 13 asks whoever runs a modified version for users over a network to offer them its source. `SOURCE_URL`
names the official repository, which is by invitation (doug-0044): someone outside it follows the link and gets nothing.

## Decision

1. The image can carry `dougbot-source-<commit>.tar.gz`, the source of the commit it was built from, with its SHA-256.
2. `SOURCE_ARCHIVE=on` (default `off`) serves it at `/source/<name>` and `/source/<name>.sha256`, without an account,
   and `sourceUrl` in `GET /api/instance` (the About screens) points at it. `SOURCE_URL` keeps its other uses
   (update notes). Off, or without an archive of exactly `DOUG_COMMIT`, nothing changes and `/source/*` is a 404.
3. The content comes from git, not from the build's context. The context has no `.git` (`.dockerignore`), lacks
   `docs/` and `deploy/`, and holds whatever sits untracked in a checkout. So `git archive --format=tar HEAD` goes into
   `.source-offer/commit.tar` before the build (`deploy/publish-image.sh` does it, only from a clean checkout), and a
   stage of the Dockerfile (`scripts/source-offer.ts`) checks that it names `DOUG_COMMIT`, filters it and packs it.
   Putting `.git` in the context was refused: gigabytes of history, one careless `COPY` from the published image.
4. What goes in is a list of top-level entries; CI's notes, coding agents' notes, design boards, env files, keys,
   certificates, caches and other customers' `clients/` folders stay out. A new top-level entry must join a list.
5. The packer refuses (and so fails the build) on a key in a maker's format, unless it is a made-up test key listed by
   its hash, and on a text of the house team (doug-0063). A test runs the same search over the repository in CI.
6. Only the two addresses fixed at boot are served; a request's path is compared, never joined to a folder.

## Consequences

An image built with the export grows by about the archive's size, on or off. A server running a private `clients/`
folder (doug-0032) does not offer that folder: whether that satisfies the license is a legal question. The phone and
desktop apps and the browser extension are not offered by this route.
