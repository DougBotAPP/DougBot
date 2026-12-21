import { run } from "./run";

// The launcher starts this in the program's own folder and says where the person is (`install.ts`).
const cwd = process.env.DOUG_CWD || process.cwd();
delete process.env.DOUG_CWD;
// The desktop app's program runs this as a Bun: what it starts (git, the runner) isn't one.
delete process.env.BUN_BE_BUN;
try {
  process.chdir(cwd);
} catch {}

// A reader that left (`doug diff | head`) ends it quietly.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
});

process.exitCode = await run({
  argv: process.argv.slice(2),
  env: process.env,
  cwd,
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  fetch: (url, init) => fetch(url, init),
});
// A keyboard once read keeps the process waiting.
process.stdin.unref?.();
