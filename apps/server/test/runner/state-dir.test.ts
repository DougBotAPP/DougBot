import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { agentWorkspace } from "../../runner/paths";
import { adoptStateDir, adoptStateDirsOn, forgetLookedFolders } from "../../runner/state-dir";

// An agent's own state is `.dougbot` in its folder; what older runners kept in `.agentes` moves there (doug-0206).

let root = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "dougbot-state-dir-"));
  forgetLookedFolders();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const legacy = (parent: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(parent, ".agentes", file)), { recursive: true });
  writeFileSync(path.join(parent, ".agentes", file), text);
};

test("the older folder moves whole, logins included, and only once", () => {
  legacy(root, "browser/Default/Cookies", "session");
  adoptStateDir(root);
  expect(existsSync(path.join(root, ".agentes"))).toBe(false);
  expect(readFileSync(path.join(root, ".dougbot/browser/Default/Cookies"), "utf8")).toBe("session");
});

test("a .dougbot already there is never replaced, and a link is never moved", () => {
  legacy(root, "notes.md", "old");
  mkdirSync(path.join(root, ".dougbot"));
  writeFileSync(path.join(root, ".dougbot/notes.md"), "new");
  adoptStateDir(root);
  expect(readFileSync(path.join(root, ".dougbot/notes.md"), "utf8")).toBe("new");
  expect(existsSync(path.join(root, ".agentes/notes.md"))).toBe(true);

  const other = path.join(root, "worktree");
  mkdirSync(other);
  symlinkSync(path.join(root, ".agentes"), path.join(other, ".agentes"), "dir");
  adoptStateDir(other);
  expect(existsSync(path.join(other, ".dougbot"))).toBe(false);
});

test("a mission's repository moves when its files are read or written, never outside the folder", () => {
  legacy(path.join(root, "repo"), "notes.md", "what I learned");
  adoptStateDirsOn(root, "repo/.dougbot/notes.md");
  expect(readFileSync(path.join(root, "repo/.dougbot/notes.md"), "utf8")).toBe("what I learned");

  const outside = mkdtempSync(path.join(tmpdir(), "dougbot-state-outside-"));
  try {
    legacy(outside, "notes.md", "x");
    adoptStateDirsOn(root, `${path.relative(root, outside)}/.dougbot/notes.md`);
    expect(existsSync(path.join(outside, ".agentes/notes.md"))).toBe(true);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("an agent's folder gets its state moved when the runner first meets it", async () => {
  const folder = path.join(root, "ada-0192a6b0");
  legacy(folder, "phone/flow.yaml", "steps");
  const real = await agentWorkspace(root, { id: "0192a6b0-0000-7000-8000-000000000001", handle: "ada" });
  expect(readFileSync(path.join(real, ".dougbot/phone/flow.yaml"), "utf8")).toBe("steps");
  expect(existsSync(path.join(real, ".agentes"))).toBe(false);
});
