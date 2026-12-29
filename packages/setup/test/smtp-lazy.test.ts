import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { checkSmtp } from "../src/smtp";

test("smtp.ts dynamically imports nodemailer so cold setup boot skips loading it until checkSmtp runs", () => {
  const src = readFileSync(join(import.meta.dir, "..", "src", "smtp.ts"), "utf8");
  expect(src).not.toMatch(/^import\s+.*from\s+["']nodemailer["']/m);
  expect(src).toContain('await import("nodemailer")');
});

test("checkSmtp lazily loads nodemailer and maps connection refusal to email.smtp.connect", async () => {
  // Reserve an ephemeral free port, then immediately close it so connection is reliably refused.
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));

  const problem = await checkSmtp(`smtp://user:pass@127.0.0.1:${port}`, 3_000);
  expect(problem).not.toBeNull();
  expect(problem?.check).toBe("email.smtp.connect");
});
