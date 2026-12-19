import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configurePaths,
  LEGACY_SERVER_FOLDER,
  legacyServerFolder,
  SERVER_FOLDER,
  serverFolder,
} from "../../electron/main/paths";
import { type NotHeld, notHeldCheckNow, setNotHeldCheck } from "../../electron/main/server-folder";
import { folderPlan, settleServerFolder } from "../../electron/main/server-folder-move";

// With the agentes.chat app on the same Mac, both apps kept their server in `~/.agentes`: each ran and migrated the
// other's database, and then neither opened (docs/adr/doug-0206-own-folders.md).

let home = "";
let notes: string[] = [];
let check: NotHeld = () => {};
const note = (line: string) => notes.push(line);
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dougbot-server-folder-"));
  notes = [];
  check = notHeldCheckNow();
  setNotHeldCheck(() => {});
  configurePaths({ home, platform: "darwin", env: {}, resources: null });
});
afterEach(() => {
  configurePaths(null);
  setNotHeldCheck(check);
  rmSync(home, { recursive: true, force: true });
});

/** A server folder as the app makes it (`owner-key`), or as a terminal install leaves it (`.env` only). */
const serverIn = (dir: string, kind: "app" | "terminal") => {
  mkdirSync(join(dir, "db"), { recursive: true });
  writeFileSync(join(dir, ".env"), "PORT=4310\n");
  writeFileSync(join(dir, "db", "PG_VERSION"), "17\n");
  if (kind === "app") writeFileSync(join(dir, "owner-key"), "key");
};

describe("the server here's own folder", () => {
  test("DougBot's is ~/.dougbot, never the agentes.chat app's ~/.agentes", () => {
    expect(SERVER_FOLDER).toBe(".dougbot");
    expect(LEGACY_SERVER_FOLDER).toBe(".agentes");
    expect(serverFolder()).toBe(join(home, ".dougbot"));
    expect(legacyServerFolder()).toBe(join(home, ".agentes"));
  });

  test("only the app's own server in ~/.agentes moves, and only into an empty place", () => {
    expect(folderPlan({ ownTaken: false, legacy: "app", madeByApp: true })).toBe("move");
    // The agentes.chat app's own (the app's record says it set none up here), a terminal install, nothing at all.
    expect(folderPlan({ ownTaken: false, legacy: "app", madeByApp: false })).toBe("own");
    expect(folderPlan({ ownTaken: false, legacy: "terminal", madeByApp: true })).toBe("own");
    expect(folderPlan({ ownTaken: false, legacy: "none", madeByApp: true })).toBe("own");
    // Already moved, or set up there: ~/.dougbot wins.
    expect(folderPlan({ ownTaken: true, legacy: "app", madeByApp: true })).toBe("own");
  });

  test("the app's server moves whole, by a rename, and ~/.agentes is left for the agentes.chat app", () => {
    serverIn(legacyServerFolder(), "app");
    expect(settleServerFolder(serverFolder(), legacyServerFolder(), true, note)).toBe(serverFolder());
    expect(existsSync(legacyServerFolder())).toBe(false);
    expect(readFileSync(join(serverFolder(), "owner-key"), "utf8")).toBe("key");
    expect(readFileSync(join(serverFolder(), "db", "PG_VERSION"), "utf8")).toBe("17\n");
    expect(notes.join("\n")).toContain("moved");
    // The next start finds it in its place and moves nothing.
    expect(settleServerFolder(serverFolder(), legacyServerFolder(), true, note)).toBe(serverFolder());
  });

  test("an empty ~/.dougbot made by hand gives way", () => {
    serverIn(legacyServerFolder(), "app");
    mkdirSync(serverFolder());
    expect(settleServerFolder(serverFolder(), legacyServerFolder(), true, note)).toBe(serverFolder());
    expect(existsSync(join(serverFolder(), "owner-key"))).toBe(true);
  });

  test("what isn't the app's stays in ~/.agentes, and the app uses ~/.dougbot", () => {
    serverIn(legacyServerFolder(), "app");
    expect(settleServerFolder(serverFolder(), legacyServerFolder(), false, note)).toBe(serverFolder());
    expect(existsSync(join(legacyServerFolder(), "owner-key"))).toBe(true);
    rmSync(legacyServerFolder(), { recursive: true });
    serverIn(legacyServerFolder(), "terminal");
    expect(settleServerFolder(serverFolder(), legacyServerFolder(), true, note)).toBe(serverFolder());
    expect(existsSync(join(legacyServerFolder(), ".env"))).toBe(true);
    expect(existsSync(serverFolder())).toBe(false);
  });

  test("a stale app record never takes a server that identifies itself as the other app", () => {
    serverIn(legacyServerFolder(), "app");
    writeFileSync(
      join(legacyServerFolder(), ".env"),
      "# agentes.chat on this computer, run by the agentes.chat app. Help:\n",
    );
    expect(settleServerFolder(serverFolder(), legacyServerFolder(), true, note)).toBe(serverFolder());
    expect(existsSync(join(legacyServerFolder(), "owner-key"))).toBe(true);
    expect(existsSync(serverFolder())).toBe(false);
  });

  test("a ~/.dougbot with something in it is never moved over", () => {
    serverIn(legacyServerFolder(), "app");
    serverIn(serverFolder(), "app");
    writeFileSync(join(serverFolder(), "owner-key"), "mine");
    expect(settleServerFolder(serverFolder(), legacyServerFolder(), true, note)).toBe(serverFolder());
    expect(readFileSync(join(serverFolder(), "owner-key"), "utf8")).toBe("mine");
    expect(existsSync(join(legacyServerFolder(), "owner-key"))).toBe(true);
  });

  test("a folder a live server holds stays this time and moves at a later start", () => {
    serverIn(legacyServerFolder(), "app");
    setNotHeldCheck(() => {
      throw new Error("another agentes-server (pid 4242) uses it");
    });
    expect(settleServerFolder(serverFolder(), legacyServerFolder(), true, note)).toBe(legacyServerFolder());
    expect(existsSync(join(legacyServerFolder(), "owner-key"))).toBe(true);
    expect(notes.join("\n")).toContain("pid 4242");
    setNotHeldCheck(() => {});
    expect(settleServerFolder(serverFolder(), legacyServerFolder(), true, note)).toBe(serverFolder());
  });
});
