import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The bot's own Google account (docs/adr/doug-0126-meeting-bot.md, addendum 2026-12-15, "A Google account for the bot"):
 * a sign-in a person made once in `sign-in.ts`, kept as that Chrome's cookies and nothing else. With none, a guest.
 */
export const ACCOUNT_FILE = process.env.MEETING_ACCOUNT_FILE || "/account/google";

/**
 * What every Chrome that holds the account is opened with, the sign-in's and the meetings'.
 * - One way of keeping cookies wherever it runs, so a sign-in made in one container opens in the next.
 * - The browser itself never signs in: a Chromium has no Google API keys, so it takes an account it finds in its cookies
 *   for a broken one and, opened again, signs it out at Google, which ends the sign-in for good (2026-12-15).
 */
export const ACCOUNT_CHROME_FLAGS = ["--password-store=basic", "--allow-browser-signin=false"];

/** Where Chromium on Linux keeps a profile's cookies. */
export const cookiesOf = (userDataDir: string) => join(userDataDir, "Default", "Cookies");

/** Whether a cookie file holds a Google sign-in that hasn't expired. Read from a copy: Chrome may have it open. */
export function holdsSignIn(file: string, nowMs = Date.now()): boolean {
  if (!existsSync(file)) return false;
  const dir = mkdtempSync(join(tmpdir(), "dougbot-account-"));
  const copy = join(dir, "cookies");
  try {
    copyFileSync(file, copy);
    const db = new Database(copy);
    try {
      // Chrome counts microseconds since 1601.
      const now = (nowMs + 11_644_473_600_000) * 1000;
      return Boolean(
        db
          .query(
            "SELECT 1 FROM cookies WHERE host_key = '.google.com' AND name = 'SID' AND CAST(expires_utc AS REAL) > ? LIMIT 1",
          )
          .get(now),
      );
    } finally {
      db.close();
    }
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Puts the saved sign-in into a profile about to open. False with none: the bot goes as a guest. */
export function lendAccount(userDataDir: string, accountFile = ACCOUNT_FILE): boolean {
  if (!holdsSignIn(accountFile)) return false;
  const cookies = cookiesOf(userDataDir);
  mkdirSync(dirname(cookies), { recursive: true });
  copyFileSync(accountFile, cookies);
  chmodSync(cookies, 0o600);
  return true;
}

/**
 * Keeps a closed profile's sign-in. Google renews its cookies as they are used, so each call's go back; a profile that
 * ended signed out never replaces a sign-in that was good.
 */
export function keepAccount(userDataDir: string, accountFile = ACCOUNT_FILE): boolean {
  const cookies = cookiesOf(userDataDir);
  if (!existsSync(cookies)) return false;
  mkdirSync(dirname(accountFile), { recursive: true });
  const next = `${accountFile}.new`;
  copyFileSync(cookies, next);
  // The copy is what is kept, so the copy is what is checked.
  if (!holdsSignIn(next)) {
    rmSync(next, { force: true });
    return false;
  }
  chmodSync(next, 0o600);
  renameSync(next, accountFile);
  return true;
}

export function forgetAccount(accountFile = ACCOUNT_FILE) {
  rmSync(accountFile, { force: true });
}
