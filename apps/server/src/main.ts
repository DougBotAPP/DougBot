/**
 * The image's entrypoint. `main.ts migrate` (`docker compose run --rm agentes migrate`)
 * only prepares the database the way boot does, then exits: an upgrade can
 * migrate while the previous version still serves. `main.ts setup` is the
 * self-host setup (`npx @agenteschat/setup`) for servers without Node, run in
 * the directory mounted as the working directory. `main.ts telemetry`
 * (`docker compose run --rm agentes telemetry`) prints the next usage report
 * and sends nothing.
 */
import { loadConfig } from "@dougbot/config";
import { createDatabase } from "@dougbot/db";
import { bugInviteUrl, bugReportDesk, createBugInvites, passwordLinkByEmail, revokeBugInvites } from "@dougbot/engine";
import { createLogger } from "./logger";
import { prepareDatabase, startServer } from "./start";
import { printTelemetry } from "./telemetry";

if (process.argv[2] === "setup") {
  const { main } = await import("@dougbot/setup/src/cli");
  const code = await main(process.argv.slice(3), { image: true });
  // Once stdout has drained: a piped `--json` result arrives whole.
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(code);
}

if (process.argv[2] === "migrate") {
  const config = loadConfig();
  const database = createDatabase({ url: config.DATABASE_URL, poolMax: config.DATABASE_POOL_MAX });
  await prepareDatabase(database, createLogger(config.LOG_LEVEL, undefined, config.LOG_FORMAT));
  await database.close();
  process.exit(0);
}

// `main.ts password-link <email>` (`docker compose run --rm agentes password-link ana@example.com`, ADR 0158): a
// new-password link for that account, for a server that sends no email.
if (process.argv[2] === "password-link") {
  const email = process.argv[3] ?? "";
  const config = loadConfig();
  const database = createDatabase({ url: config.DATABASE_URL, poolMax: 1 });
  const link = await passwordLinkByEmail(database.db, config.PUBLIC_URL, email);
  await database.close();
  if (!link) {
    process.stderr.write(`No account here uses ${email}.\n`);
    process.exit(1);
  }
  process.stdout.write(`${link.url}\n`);
  process.stderr.write(`Works once, until ${link.expiresAt.toLocaleString()}.\n`);
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(0);
}

// `main.ts bug-invites <n> [--revoke] [label…]` (`docker compose exec agentes bun src/main.ts bug-invites 5 --revoke`,
// docs/adr/doug-0064-report-a-bug.md, addendum "by invitation"): n links to `/reportabug`, one person each, printed
// once (only their hashes are kept); `--revoke` first ends every link not used yet.
if (process.argv[2] === "bug-invites") {
  const args = process.argv.slice(3);
  const count = Math.min(50, Math.max(0, Number(args.find((a) => /^\d+$/.test(a)) ?? "0")));
  const labels = args.filter((a) => !/^\d+$/.test(a) && a !== "--revoke");
  const config = loadConfig();
  const desk = bugReportDesk(config);
  if (!desk) {
    process.stderr.write("This server takes no bug reports (BUG_REPORTS_ORG_ID, BUG_REPORTS_AGENT_ID).\n");
    process.exit(1);
  }
  const database = createDatabase({ url: config.DATABASE_URL, poolMax: 1 });
  await prepareDatabase(database, createLogger(config.LOG_LEVEL, undefined, config.LOG_FORMAT));
  if (args.includes("--revoke")) {
    process.stderr.write(`Revoked ${await revokeBugInvites(database.db, desk)} unused invitations.\n`);
  }
  const made = await createBugInvites(
    database.db,
    desk,
    Array.from({ length: count }, (_, i) => labels[i] ?? null),
  );
  await database.close();
  for (const m of made)
    process.stdout.write(`${bugInviteUrl(config.PUBLIC_URL, m.token)}${m.label ? `  ${m.label}` : ""}\n`);
  if (made.length > 0) process.stderr.write("Each works once, for one person, until revoked.\n");
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(0);
}

if (process.argv[2] === "telemetry") {
  const config = loadConfig();
  const database = createDatabase({ url: config.DATABASE_URL, poolMax: 1 });
  await printTelemetry(database.db, config);
  await database.close();
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(0);
}

await startServer({ edition: "selfhost" });
