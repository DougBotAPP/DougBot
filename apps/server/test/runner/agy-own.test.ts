import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AGY_SIGN_IN_FILE } from "../../runner/agy-home";
import { AGY_KEYCHAIN, agySignInFromKeychain, ownAgySignIn, placeOwnAgySignIn } from "../../runner/agy-own";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

const auth = (expiry: string, email = "p@x.dev") => ({
  token: { access_token: "a", token_type: "Bearer", refresh_token: "r", expiry, expires_in: 3599 },
  auth_method: "consumer",
  id_token_email: email,
});
/** As go-keyring keeps it in the macOS keychain. */
const keychained = (v: unknown) => `go-keyring-base64:${Buffer.from(JSON.stringify(v)).toString("base64")}`;

test("the keychain's Gemini sign-in reads as the CLI's sign-in file; an Enterprise seat or junk is none", () => {
  const a = auth("2026-12-07T13:00:00Z");
  expect(agySignInFromKeychain(keychained(a))).toEqual({ auth: a, type: "oauth-personal" });
  expect(agySignInFromKeychain(JSON.stringify(a))).toEqual({ auth: a, type: "oauth-personal" });
  expect(agySignInFromKeychain(keychained({ ...a, auth_method: "enterprise" }))).toBeNull();
  expect(agySignInFromKeychain(keychained({ ...a, token: { access_token: "a" } }))).toBeNull();
  expect(agySignInFromKeychain("go-keyring-base64:%%%")).toBeNull();
  expect(agySignInFromKeychain(null)).toBeNull();
});

test("own sign-in: the keychain item on macOS, the CLI's file on Linux, none on Windows", async () => {
  const a = auth("2026-12-07T13:00:00Z");
  const asked: string[][] = [];
  const readKeychain = async (service: string, account: string) => {
    asked.push([service, account]);
    return keychained(a);
  };
  expect(await ownAgySignIn({ platform: "darwin", readKeychain })).toMatchObject({ auth: a });
  expect(asked).toEqual([[AGY_KEYCHAIN.service, AGY_KEYCHAIN.account]]);
  const home = tempDir("agy-own-");
  dirs.push(home);
  expect(await ownAgySignIn({ platform: "linux", home })).toBeNull();
  mkdirSync(path.dirname(path.join(home, AGY_SIGN_IN_FILE)), { recursive: true });
  writeFileSync(path.join(home, AGY_SIGN_IN_FILE), JSON.stringify(a));
  expect(await ownAgySignIn({ platform: "linux", home })).toMatchObject({ auth: a });
  expect(await ownAgySignIn({ platform: "win32", home, readKeychain })).toBeNull();
});

test("the copy refreshed by its own CLI stays; an older one, or another Google account's, is replaced", () => {
  const home = tempDir("agy-own-");
  dirs.push(home);
  const file = path.join(home, AGY_SIGN_IN_FILE);
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  placeOwnAgySignIn(home, { auth: auth("2026-12-07T13:00:00Z"), type: "oauth-personal" });
  expect(read().token.expiry).toBe("2026-12-07T13:00:00Z");
  // The copy refreshed itself to 14:00; the computer's still says 13:00.
  writeFileSync(file, JSON.stringify(auth("2026-12-07T14:00:00Z")));
  placeOwnAgySignIn(home, { auth: auth("2026-12-07T13:00:00Z"), type: "oauth-personal" });
  expect(read().token.expiry).toBe("2026-12-07T14:00:00Z");
  placeOwnAgySignIn(home, { auth: auth("2026-12-07T15:00:00Z"), type: "oauth-personal" });
  expect(read().token.expiry).toBe("2026-12-07T15:00:00Z");
  placeOwnAgySignIn(home, { auth: auth("2026-12-07T12:00:00Z", "other@x.dev"), type: "oauth-personal" });
  expect(read().id_token_email).toBe("other@x.dev");
});
