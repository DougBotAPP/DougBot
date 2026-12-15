import { describe, expect, test } from "bun:test";
import type { AuthClient } from "../src/auth/client";
import { lazyAuthClient } from "../src/auth/lazy";
import { withComposerDraftsSignOut } from "../src/lib/composer-draft-signout";

const ok = { ok: true } as const;

function fakeClient(calls: string[]): AuthClient {
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push(`${name}:${JSON.stringify(args)}`);
      return ok;
    };
  return {
    signIn: record("signIn"),
    signUp: record("signUp"),
    updateName: record("updateName"),
    sendVerificationEmail: record("sendVerificationEmail"),
    signInSocial: record("signInSocial"),
    requestPasswordReset: record("requestPasswordReset"),
    resetPassword: record("resetPassword"),
    signOut: async () => {
      calls.push("signOut");
    },
    desktopOpen: async () => null,
    desktopRequestCode: async () => null,
    desktopHandoff: record("desktopHandoff"),
    desktopRedeem: async () => true,
    signInOneTime: record("signInOneTime"),
    ownerClaim: record("ownerClaim"),
    ownerGoogle: record("ownerGoogle"),
  } as AuthClient;
}

describe("lazyAuthClient", () => {
  test("loads nothing until its first call, then loads once", async () => {
    const calls: string[] = [];
    let loads = 0;
    const client = lazyAuthClient(async () => {
      loads++;
      return fakeClient(calls);
    });
    expect(loads).toBe(0);
    await client.signIn({ email: "a@b.c", password: "x" }, "pass");
    await client.signInSocial("google", "/");
    expect(loads).toBe(1);
    expect(calls).toEqual(['signIn:[{"email":"a@b.c","password":"x"},"pass"]', 'signInSocial:["google","/"]']);
  });

  // The login page broke when the wrappers' spread copied nothing from a Proxy: signIn was "not a function".
  test("keeps every method through the wrappers that spread it", async () => {
    const calls: string[] = [];
    const lazy = lazyAuthClient(async () => fakeClient(calls));
    const wrapped = withComposerDraftsSignOut({ ...lazy, signOut: () => lazy.signOut() });
    for (const name of Object.keys(fakeClient([])) as (keyof AuthClient)[]) {
      expect(typeof wrapped[name]).toBe("function");
    }
    expect(await wrapped.signIn({ email: "a@b.c", password: "x" })).toEqual(ok);
    await wrapped.signOut();
    expect(calls).toContain("signOut");
  });

  test("is no thenable: awaiting the client itself doesn't hang", async () => {
    const client = lazyAuthClient(async () => fakeClient([]));
    expect(await Promise.resolve(client)).toBe(client);
  });
});
