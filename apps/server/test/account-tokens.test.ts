/**
 * The tokens Google, Apple and GitHub give at sign-in are sealed in `accounts` (ADR 0007). A real Better Auth with the
 * app's own fields, over the app's own table; rows written in plain text before that keep reading.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { ACCOUNT_TOKEN_FIELDS, appleSignInTokens, openAccountToken, sealAccountToken } from "@dougbot/engine";
import { createTestServer, type TestServer } from "./harness";

const TOKENS = { accessToken: "ya29.access", refreshToken: "1//refresh", idToken: "eyJh.eyJz.sig" };

let t: TestServer;
let userId: string;
let secret: string;
beforeEach(async () => {
  t = await createTestServer();
  secret = t.config.AGENTES_SECRET;
  userId = crypto.randomUUID();
  await t.db.insert(schema.users).values({ id: userId, name: "Bia", email: "bia@example.com" });
});
afterEach(() => t.close());

const adapter = async () => (await t.auth.$context).internalAdapter;
const rowOf = async (accountId: string) => {
  const [row] = await t.db.select().from(schema.accounts).where(eq(schema.accounts.accountId, accountId));
  if (!row) throw new Error("no account row");
  return row;
};
const plainRow = (providerId: string, tokens: Partial<typeof TOKENS>) =>
  t.db
    .insert(schema.accounts)
    .values({ id: `row-${providerId}`, accountId: `sub-${providerId}`, providerId, userId, ...tokens });

describe("sign-in tokens at rest", () => {
  test("written sealed, every one of them, and read back as the provider gave them", async () => {
    const auth = await adapter();
    await auth.createAccount({ userId, providerId: "google", accountId: "g1", ...TOKENS });
    const row = await rowOf("g1");
    for (const field of ACCOUNT_TOKEN_FIELDS) {
      expect(row[field]).toStartWith("sealed:v1.");
      expect(row[field]).not.toContain(TOKENS[field]);
    }
    expect(await auth.findAccountByKey({ accountId: "g1", providerId: "google" })).toMatchObject(TOKENS);
    expect((await auth.findAccounts(userId))[0]).toMatchObject(TOKENS);
  });

  test("a row in plain text reads as it is, and is sealed when the person signs in again", async () => {
    await plainRow("github", { accessToken: "v1.legacy-github-token", refreshToken: TOKENS.refreshToken });
    const auth = await adapter();
    expect(await auth.findAccountByKey({ accountId: "sub-github", providerId: "github" })).toMatchObject({
      accessToken: "v1.legacy-github-token",
      refreshToken: TOKENS.refreshToken,
    });
    await auth.updateAccount("row-github", { accessToken: "new-access" });
    const row = await rowOf("sub-github");
    expect(row.accessToken).toStartWith("sealed:");
    expect(row.refreshToken).toBe(TOKENS.refreshToken);
    expect(await auth.findAccountByKey({ accountId: "sub-github", providerId: "github" })).toMatchObject({
      accessToken: "new-access",
    });
  });

  test("a provider that gave no token leaves none", async () => {
    const auth = await adapter();
    await auth.createAccount({ userId, providerId: "google", accountId: "g2", accessToken: "a" });
    const row = await rowOf("g2");
    expect([row.refreshToken, row.idToken]).toEqual([null, null]);
  });

  test("sealed under another AGENTES_SECRET: the token is gone, the account still reads", async () => {
    await plainRow("google", { accessToken: sealAccountToken("another".repeat(8), "accessToken", "a") });
    expect(await (await adapter()).findAccountByKey({ accountId: "sub-google", providerId: "google" })).toMatchObject({
      accountId: "sub-google",
      accessToken: null,
    });
  });

  test("a sealed token opens only in its own column, and is never sealed twice", () => {
    const sealed = sealAccountToken(secret, "refreshToken", "r");
    expect(sealAccountToken(secret, "refreshToken", sealed)).toBe(sealed);
    expect(openAccountToken(secret, "refreshToken", sealed)).toBe("r");
    expect(openAccountToken(secret, "accessToken", sealed)).toBeNull();
  });

  test("an account's Apple sign-in is revoked with the token itself, sealed or not", async () => {
    await (await adapter()).createAccount({ userId, providerId: "apple", accountId: "a1", ...TOKENS });
    expect(await appleSignInTokens(t.db, userId, secret)).toEqual([
      { value: TOKENS.refreshToken, hint: "refresh_token" },
    ]);
    await t.db.delete(schema.accounts).where(eq(schema.accounts.userId, userId));
    await plainRow("apple", { accessToken: "plain" });
    expect(await appleSignInTokens(t.db, userId, secret)).toEqual([{ value: "plain", hint: "access_token" }]);
  });
});
