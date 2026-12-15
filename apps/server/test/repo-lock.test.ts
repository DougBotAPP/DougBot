import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RunnerError } from "../runner/errors";
import { CheckoutLockPool, findGitCheckoutRoot, isWriteCapableTurn } from "../runner/repo-lock";

const temps: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("CheckoutLockPool (ADR doug-0196)", () => {
  test("isWriteCapableTurn treats chat and plan as read-only and work/default as write-capable", () => {
    expect(isWriteCapableTurn({ mode: "chat" })).toBe(false);
    expect(isWriteCapableTurn({ mode: "plan" })).toBe(false);
    expect(isWriteCapableTurn({ mode: "work" })).toBe(true);
    expect(isWriteCapableTurn(undefined)).toBe(true);
  });

  test("serializes concurrent write-capable turns inside the same Git checkout (including nested subdirectories)", async () => {
    const root = await makeTempDir("doug-repo-lock-");
    const repo = path.join(root, "project-a");
    const subA = path.join(repo, "packages", "api");
    const subB = path.join(repo, "packages", "web");
    await mkdir(path.join(repo, ".git"), { recursive: true });
    await mkdir(subA, { recursive: true });
    await mkdir(subB, { recursive: true });

    expect(await findGitCheckoutRoot(subA)).toBe(await findGitCheckoutRoot(subB));

    const pool = new CheckoutLockPool();
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let letFirstFinish!: () => void;
    const firstGate = new Promise<void>((r) => {
      letFirstFinish = r;
    });

    const p1 = pool.withCheckoutLock(subA, { writeCapable: true }, async () => {
      events.push("start:1");
      releaseFirst();
      await firstGate;
      events.push("end:1");
      return "one";
    });

    await firstEntered;

    const p2 = pool.withCheckoutLock(subB, { writeCapable: true }, async () => {
      events.push("start:2");
      events.push("end:2");
      return "two";
    });

    // Give p2 a tick to prove it is blocked behind p1.
    await Bun.sleep(20);
    expect(events).toEqual(["start:1"]);

    letFirstFinish();
    expect(await Promise.all([p1, p2])).toEqual(["one", "two"]);
    expect(events).toEqual(["start:1", "end:1", "start:2", "end:2"]);
    expect(pool.size).toBe(0);
  });

  test("runs write-capable turns in different repositories and different Git worktrees concurrently", async () => {
    const root = await makeTempDir("doug-repo-parallel-");
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    const wt1 = path.join(root, "wt-1");
    const wt2 = path.join(root, "wt-2");
    await mkdir(path.join(repoA, ".git"), { recursive: true });
    await mkdir(path.join(repoB, ".git"), { recursive: true });
    await mkdir(wt1, { recursive: true });
    await mkdir(wt2, { recursive: true });
    // Linked git worktrees store a `.git` file pointing at the common gitdir.
    await writeFile(path.join(wt1, ".git"), "gitdir: ../repo-a/.git/worktrees/wt-1\n");
    await writeFile(path.join(wt2, ".git"), "gitdir: ../repo-a/.git/worktrees/wt-2\n");

    const pool = new CheckoutLockPool();
    let active = 0;
    let maxActive = 0;

    const runIn = (dir: string) =>
      pool.withCheckoutLock(dir, { writeCapable: true }, async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Bun.sleep(30);
        active--;
      });

    await Promise.all([runIn(repoA), runIn(repoB), runIn(wt1), runIn(wt2)]);
    expect(maxActive).toBe(4);
    expect(pool.size).toBe(0);
  });

  test("read-only turns do not block on a held checkout lock, and errors or aborts never wedge the queue", async () => {
    const root = await makeTempDir("doug-repo-recover-");
    const repo = path.join(root, "repo");
    await mkdir(path.join(repo, ".git"), { recursive: true });

    const pool = new CheckoutLockPool();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const p1 = pool
      .withCheckoutLock(repo, { writeCapable: true }, async () => {
        await firstGate;
        throw new Error("boom");
      })
      .catch((err: unknown) => (err as Error).message);

    // Wait briefly so p1 holds the lock.
    await Bun.sleep(10);

    // Read-only turn completes immediately while p1 holds the write lock.
    const readDone = await pool.withCheckoutLock(repo, { writeCapable: false }, async () => "read-ok");
    expect(readDone).toBe("read-ok");

    // Aborted waiter rejects promptly without blocking a third waiter.
    const ac = new AbortController();
    const pAborted = pool.withCheckoutLock(repo, { writeCapable: true, signal: ac.signal }, async () => "never");
    const p3 = pool.withCheckoutLock(repo, { writeCapable: true }, async () => "recovered");

    ac.abort();
    await expect(pAborted).rejects.toBeInstanceOf(RunnerError);

    releaseFirst();
    expect(await p1).toBe("boom");
    expect(await p3).toBe("recovered");
    expect(pool.size).toBe(0);
  });
});
