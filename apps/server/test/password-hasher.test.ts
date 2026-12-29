import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryRateLimiter } from "@dougbot/adapters";
import { testConfig } from "@dougbot/config";
import { eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { hashPassword as defaultHashPassword, verifyPassword as defaultVerifyPassword } from "better-auth/crypto";
import { createAuth } from "../src/auth";
import { createLogger } from "../src/logger";
import { browser, createTestServer, signUp, TEST_PASSWORD_HASHER } from "./harness";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const close = cleanups.pop();
    if (close) await close();
  }
});

describe("test fast password hasher", () => {
  test("uses unique random 16-byte salts with HMAC-SHA256 and verifies safely", async () => {
    const first = await TEST_PASSWORD_HASHER.hash("correct horse battery");
    const second = await TEST_PASSWORD_HASHER.hash("correct horse battery");

    expect(first).not.toBe(second);
    expect(first).toMatch(/^[0-9a-f]{32}:[0-9a-f]{64}$/);
    expect(second).toMatch(/^[0-9a-f]{32}:[0-9a-f]{64}$/);
    expect(first).not.toContain("correct horse battery");

    expect(await TEST_PASSWORD_HASHER.verify({ hash: first, password: "correct horse battery" })).toBe(true);
    expect(await TEST_PASSWORD_HASHER.verify({ hash: second, password: "correct horse battery" })).toBe(true);
    expect(await TEST_PASSWORD_HASHER.verify({ hash: first, password: "wrong password" })).toBe(false);

    // NFKC normalization matches Better Auth's default scrypt behavior.
    const composed = await TEST_PASSWORD_HASHER.hash("caf\u00e9-pass");
    expect(await TEST_PASSWORD_HASHER.verify({ hash: composed, password: "cafe\u0301-pass" })).toBe(true);

    // Malformed hashes fail closed without throwing.
    for (const malformed of ["", "nocolon", ":onlydigest", "onlysalt:", "a:b:c", `${first}00`, first.slice(0, -2)]) {
      expect(await TEST_PASSWORD_HASHER.verify({ hash: malformed, password: "correct horse battery" })).toBe(false);
    }
  });

  test("createTestServer uses TEST_PASSWORD_HASHER by default and allows opting back into default scrypt", async () => {
    const fast = await createTestServer();
    cleanups.push(() => fast.close());

    const fastContext = await fast.auth.$context;
    expect(fastContext.password.hash).toBe(TEST_PASSWORD_HASHER.hash);
    expect(fastContext.password.verify).toBe(TEST_PASSWORD_HASHER.verify);

    const b = browser(fast);
    await signUp(b, "ana@example.com");
    const [fastAccount] = await fast.db
      .select({ password: schema.accounts.password })
      .from(schema.accounts)
      .where(eq(schema.accounts.providerId, "credential"));
    expect(fastAccount?.password).toMatch(/^[0-9a-f]{32}:[0-9a-f]{64}$/);

    const ok = await browser(fast)("/api/auth/sign-in/email", {
      json: { email: "ana@example.com", password: "correct horse battery" },
    });
    expect(ok.status).toBe(200);
    const bad = await browser(fast)("/api/auth/sign-in/email", {
      json: { email: "ana@example.com", password: "not the password" },
    });
    expect(bad.status).toBe(401);

    const scryptServer = await createTestServer({ password: null });
    cleanups.push(() => scryptServer.close());
    const scryptContext = await scryptServer.auth.$context;
    expect(scryptContext.password.hash).toBe(defaultHashPassword);
    expect(scryptContext.password.verify).toBe(defaultVerifyPassword);
  });

  test("production createAuth without password option leaves Better Auth default scrypt untouched", async () => {
    const { db, close } = await createTestDatabase();
    cleanups.push(close);

    const auth = createAuth({
      db,
      config: testConfig(),
      log: createLogger("error"),
      rateLimiter: createMemoryRateLimiter(),
    });
    const context = await auth.$context;

    expect(context.password.hash).toBe(defaultHashPassword);
    expect(context.password.verify).toBe(defaultVerifyPassword);
    expect(context.options.emailAndPassword?.password).toBeUndefined();

    const hash = await context.password.hash("correct horse battery");
    // Better Auth scrypt uses a 16-byte salt (32 hex) and 64-byte dkLen (128 hex).
    expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(await defaultVerifyPassword({ hash, password: "correct horse battery" })).toBe(true);
    expect(await defaultVerifyPassword({ hash, password: "wrong password" })).toBe(false);
  });
});
