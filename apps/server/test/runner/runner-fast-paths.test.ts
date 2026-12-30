import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { AccountManager } from "../../runner/accounts";
import { ActivityLog } from "../../runner/activity";
import { GONE_FOLDER_MS, goneServers, listProcesses } from "../../runner/leftovers";
import { localProjects } from "../../runner/local-projects";
import { findSkillFolders, readSkillFolder } from "../../runner/skill-folders";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs.splice(0)));

const mk = (prefix: string) => {
  const dir = realpathSync(tempDir(prefix));
  dirs.push(dir);
  return dir;
};

describe("ActivityLog.page backwards 64 KB chunk reader", () => {
  test("exact parity across >200 KB log, UTF-8 boundary crossings, rotation, and missing trailing newline", () => {
    const dir = mk("act-fast-");
    const log = new ActivityLog(dir, { maxBytes: 150_000, keep: 3 });
    const t0 = Date.parse("2026-11-01T00:00:00Z");
    const expected: string[] = [];
    // Multi-byte UTF-8 emojis and accented characters ensure chunk cuts land mid-character and mid-line.
    for (let i = 0; i < 1200; i++) {
      const summary = `step ${i} café ação 🚀 ${"x".repeat(120)}`;
      log.append({
        at: new Date(t0 + i * 1000).toISOString(),
        agent: { id: i % 3 === 0 ? "a1" : "a2", name: "Bot" },
        kind: "command",
        summary,
        result: "ok",
      });
      expected.push(summary);
    }
    const page1 = log.page({ limit: 50 });
    expect(page1.more).toBe(true);
    expect(page1.entries.map((e) => e.summary)).toEqual(expected.slice(-50).reverse());

    const page2 = log.page({ limit: 50, before: page1.entries.at(-1)?.at });
    expect(page2.more).toBe(true);
    expect(page2.entries.map((e) => e.summary)).toEqual(expected.slice(-100, -50).reverse());

    const filtered = log.page({ limit: 20, agentId: "a1" });
    expect(filtered.entries).toHaveLength(20);
    expect(filtered.entries.every((e) => e.agent?.id === "a1")).toBe(true);
    expect(filtered.entries[0]?.summary).toStartWith("step 1197 ");

    // File without a trailing newline must still yield the final line.
    const noNlDir = mk("act-nonl-");
    const line1 = JSON.stringify({ at: "2026-11-01T00:00:01.000Z", kind: "command", summary: "first" });
    const line2 = JSON.stringify({ at: "2026-11-01T00:00:02.000Z", kind: "command", summary: "second" });
    writeFileSync(path.join(noNlDir, "activity.jsonl"), `${line1}\n${line2}`);
    const noNlLog = new ActivityLog(noNlDir);
    expect(noNlLog.page({ limit: 10 }).entries.map((e) => e.summary)).toEqual(["second", "first"]);
  });
});

describe("localProjects direct .git reader", () => {
  const canGit = process.platform !== "win32" && spawnSync("git", ["--version"]).status === 0;
  const runGit = (cwd: string, ...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=T", ...args], { cwd, encoding: "utf8" });

  test.skipIf(!canGit)(
    "handles branches with slashes, detached HEAD, [include], and multiple URLs identically to git",
    async () => {
      const base = mk("local-proj-fast-");
      const grant = path.join(base, "grant");
      mkdirSync(grant, { recursive: true });

      const r1 = path.join(grant, "alpha");
      mkdirSync(r1);
      runGit(r1, "init", "-q", "-b", "feat/nested-branch");
      runGit(r1, "remote", "add", "origin", "https://github.com/acme/alpha.git");

      const r2 = path.join(grant, "beta");
      mkdirSync(r2);
      runGit(r2, "init", "-q", "-b", "main");
      writeFileSync(path.join(r2, "f.txt"), "1");
      runGit(r2, "add", ".");
      runGit(r2, "commit", "-qm", "init");
      runGit(r2, "checkout", "-q", "--detach");

      const r3 = path.join(grant, "gamma");
      mkdirSync(r3);
      runGit(r3, "init", "-q", "-b", "main");
      const inc = path.join(base, "inc.cfg");
      writeFileSync(inc, '[remote "origin"]\n\turl = git@github.com:acme/from-include.git\n');
      appendFileSync(path.join(r3, ".git", "config"), `\n[include]\n\tpath = ${inc}\n`);

      const found = await localProjects([grant]);
      expect(found).toEqual([
        { path: r1, name: "alpha", branch: "feat/nested-branch", repo: "acme/alpha" },
        { path: r2, name: "beta", branch: "", repo: null },
        { path: r3, name: "gamma", branch: "main", repo: "acme/from-include" },
      ]);
    },
  );
});

describe("leftovers /proc UID prefilter and lazy ppid walk", () => {
  test.skipIf(process.platform === "win32")(
    "skips unrelated UIDs, walks ancestor ppids lazily across UIDs, and catches detached processes",
    () => {
      const fakeProc = mk("fake-proc-");
      const myUid = process.getuid?.() ?? 1000;
      const makeProc = (pid: number, ppid: number, state: string, cwd: string | null) => {
        const dir = path.join(fakeProc, String(pid));
        mkdirSync(dir);
        // 20 fields after ') ': state(0) ppid(1) ... starttime(19)
        const rest = [state, String(ppid), ...Array(17).fill("0"), `start${pid}`].join(" ");
        writeFileSync(path.join(dir, "stat"), `${pid} (proc name) ${rest}\n`);
        if (cwd !== null) symlinkSync(cwd, path.join(dir, "cwd"));
      };

      makeProc(50, 1, "S", "/runner"); // self
      makeProc(60, 50, "S", "/runner"); // child of self
      makeProc(61, 60, "S", "/work/app (deleted)"); // grandchild of self -> ours, must NOT kill
      makeProc(70, 1, "S", "/work/app (deleted)"); // detached under /work -> MUST kill
      makeProc(71, 1, "Z", "/work/app (deleted)"); // zombie -> skip
      makeProc(72, 1, "S", "/work/app"); // not deleted -> skip

      // UID filter that excludes myUid returns empty immediately.
      expect(listProcesses(fakeProc, new Set([myUid + 999]))).toEqual([]);
      expect(listProcesses(fakeProc, new Set([myUid])).length).toBe(5); // excludes zombie 71

      let now = 0;
      const killed: Array<[number, string]> = [];
      const look = goneServers({
        proc: fakeProc,
        roots: () => ["/work"],
        uids: () => new Set([myUid]),
        log: () => {},
        kill: (pid, sig) => killed.push([pid, sig]),
        now: () => now,
        self: 50,
        killAfterMs: 60_000,
      });
      expect(look()).toBe(0);
      now = GONE_FOLDER_MS;
      expect(look()).toBe(1);
      expect(killed).toEqual([[70, "SIGTERM"]]);
    },
  );
});

describe("skill-folders bounded-concurrency traversal", () => {
  test("preserves exact deterministic DFS sorted order including directory vs hyphenated sibling names", async () => {
    const home = mk("skills-order-");
    const skill = path.join(home, ".claude", "skills", "ordered");
    mkdirSync(path.join(skill, "a", "nested"), { recursive: true });
    mkdirSync(path.join(skill, "z"), { recursive: true });
    writeFileSync(path.join(skill, "SKILL.md"), "# ordered\n");
    writeFileSync(path.join(skill, "a", "nested", "1.txt"), "one");
    writeFileSync(path.join(skill, "a", "2.txt"), "two");
    // In DFS directory order, entry "a" < "a-file.txt" even though "a/2.txt" > "a-file.txt" by flat string sort.
    writeFileSync(path.join(skill, "a-file.txt"), "sibling");
    writeFileSync(path.join(skill, "z", "last.txt"), "last");

    const found = await findSkillFolders(home);
    expect(found.skills).toHaveLength(1);
    expect(found.skills[0]?.files).toBe(5);

    const read = await readSkillFolder(".claude/skills/ordered", home);
    expect(read.files.map((f) => f.path)).toEqual([
      "SKILL.md",
      "a/2.txt",
      "a/nested/1.txt",
      "a-file.txt",
      "z/last.txt",
    ]);
  });
});

describe("accounts chownTree concurrency and security order invariants", () => {
  test.skipIf(process.platform === "win32")(
    "enforces strict bottom-up to agent and strict top-down back to root with concurrent children",
    async () => {
      const root = mk("acc-chown-");
      const id = "0193aaaa-bbbb-7ccc-8ddd-eeeeffff0099";
      const dir = path.join(root, "claude_code", id);
      mkdirSync(path.join(dir, "sub1", "deep"), { recursive: true });
      mkdirSync(path.join(dir, "sub2"), { recursive: true });
      writeFileSync(path.join(dir, "signed-in"), "");
      for (let i = 0; i < 40; i++) {
        writeFileSync(path.join(dir, "sub1", "deep", `f${i}.txt`), String(i));
        writeFileSync(path.join(dir, "sub2", `g${i}.txt`), String(i));
      }
      const outside = path.join(root, "outside.txt");
      writeFileSync(outside, "keep");
      linkSync(outside, path.join(dir, "hardlink"));
      symlinkSync(outside, path.join(dir, "symlink"));

      const calls: Array<[string, number, number]> = [];
      const mgr = new AccountManager({
        root,
        lending: {
          chown: async (file, uid, gid) => {
            calls.push([file, uid, gid]);
          },
        },
      });

      expect(await mgr.lendTo("claude_code", id, 21001)).toBe(true);
      const idx = (p: string) => calls.findIndex((c) => c[0] === p);
      // Strict bottom-up: every file before its directory, deep before sub1, sub1 & sub2 before root dir.
      expect(calls.at(-1)).toEqual([dir, 21001, -1]);
      expect(idx(path.join(dir, "sub1", "deep", "f0.txt"))).toBeLessThan(idx(path.join(dir, "sub1", "deep")));
      expect(idx(path.join(dir, "sub1", "deep"))).toBeLessThan(idx(path.join(dir, "sub1")));
      expect(idx(path.join(dir, "sub2", "g0.txt"))).toBeLessThan(idx(path.join(dir, "sub2")));
      expect(existsSync(path.join(dir, "hardlink"))).toBe(false);
      expect(readFileSync(outside, "utf8")).toBe("keep");

      // Reclaim back to root: strict top-down (every directory chowned to root BEFORE any child inside it).
      calls.length = 0;
      await mgr.keepLent(new Map());
      expect(calls[0]).toEqual([dir, 0, 0]);
      expect(idx(path.join(dir, "sub1"))).toBeLessThan(idx(path.join(dir, "sub1", "deep")));
      expect(idx(path.join(dir, "sub1", "deep"))).toBeLessThan(idx(path.join(dir, "sub1", "deep", "f0.txt")));
      expect(calls.every((c) => c[1] === 0 && c[2] === 0)).toBe(true);
    },
  );
});
