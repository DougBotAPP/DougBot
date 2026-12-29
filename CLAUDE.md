# DougBot

Workspace for people and agents. For setup, contributions or hosting, consult the relevant section of `README.md`, `CONTRIBUTING.md` or `SELF_HOSTING.md`. Search [.github/code-map.md](.github/code-map.md) for the feature or symbol you need. Architecture decisions live in `docs/adr/`.

## Start on the current version (every session, every model)

There is one version of the app: `origin/main`, what production runs. A session that edits an older checkout rebuilds an old UI and breaks the app.

1. Before the first edit or screenshot: `git fetch origin && git rev-list --count HEAD..origin/main`. It must print 0 for new work.
2. Never work in the main checkout of the repository: it only follows `main`. Each task has its own worktree and branch: `git fetch origin && git worktree add <folder> -b <branch> origin/main`. Two sessions never share one.
3. Work already under way is brought up to date (`git merge origin/main`) before its next change, its screenshots and its push. In a UI conflict, `main` wins.
4. Screenshots and previews come from that worktree, never from a server another checkout started.
5. The same holds for the subagents and delegates a session starts: give them its worktree.

## Product and architecture

- DougBot, packages under `@dougbot/*`. Reuse our buttons, inputs and icons from `docs/design`. UI changes follow `.claude/skills/ui-polish`, break-ui on worst-case data and Impeccable audit (report only, shared ignores in `.impeccable/config.json`).
- PostgreSQL is the only required dependency. Use the outbox and in-process workers for jobs (ADR 0005). Keep external services optional via adapters.
- Public code is AGPL-3.0-only except MIT `packages/setup`. Outside contributions require the same license and CLA. No `ee/` or cloud imports. Server modules must remain AGPL. Use env switches or separate services for Cloud (ADRs 0002, 0180).
- Tenant tables have `org_id`. Keep keys server-side, encrypted per organization. Route model and MCP calls through the backend. Model calls use `packages/engine/src/gateway.ts` for budget enforcement and usage by org and agent (ADR 0007). The router never grants permissions.
- Define env vars in `packages/config/src/schema.ts`, then `bun run docs:env`. Never edit committed migrations. Use `bun run db:generate <name>`.
- Write an ADR for architecture changes. All branches, commits, PRs, files and comments are public: use descriptive branch prefixes (`feat/`, `fix/`, `perf/`, `chore/`), cite ADRs or explain the reason directly, and omit internal tool/project names, planning IDs and prototypes.

## Verification

- Use local DATABASE_URL only. Credentials belong in `.env` for dev/start. Unit tests use in-memory PGlite and fakes from `@dougbot/providers/testing`, without Docker, Postgres, network or .env. Close workspaces in afterEach. Each live DB takes about 450 MB (see `packages/db/test/memory-guard.ts`).
- Run `bun test path/to/file.test.ts` for changed behavior, `bun run lint`, `bun run typecheck` and `bun run check:boundaries`. CI runs the full suite. Local equivalent except image boot is `bun run ci:local`.
- For performance work, measure the same workload before and after, including a large or degraded case. Report the scope, median, resource cost and risk. Turn recurring failures into regression tests. Challenge findings against entry points and real usage. Keep cleanup proposals separate and get approval before removing tests or code, closing issues or PRs, changing billing, auth, migrations or deleting data.
