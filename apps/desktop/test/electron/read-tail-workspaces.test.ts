import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowDetails } from "../../electron/main/cover";
import { readTail, readTailLines } from "../../electron/main/read-tail";
import { ask } from "../../electron/main/workspaces";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempFile(name: string, content: string | Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), "doug-read-tail-"));
  dirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, content);
  return file;
}

describe("readTail and readTailLines", () => {
  test("matches readFileSync.subarray byte-for-byte on empty, small, exact, and large files", () => {
    for (const [name, content, max] of [
      ["empty.log", "", 16 * 1024],
      ["small.log", "hello world\n", 16 * 1024],
      ["exact.log", "a".repeat(1024), 1024],
      ["over.log", `${"x".repeat(50_000)}TAIL_MARKER_12345\n`, 16 * 1024],
    ] as const) {
      const file = tempFile(name, content);
      const bytes = readFileSync(file);
      const expected = bytes.subarray(Math.max(0, bytes.length - max)).toString("utf8");
      expect(readTail(file, max)).toBe(expected);
    }
  });

  test("readTailLines + windowDetails matches full readFileSync on large logs, UTF-8, and long lines", () => {
    const manyLines =
      Array.from({ length: 1000 }, (_, i) => `1760000${i} 1.0.0 ação-número-${i} café 🚀`).join("\n") + "\n";
    const f1 = tempFile("many.log", manyLines);
    expect(windowDetails("app", "https://dougbot.app", readTailLines(f1, 40))).toBe(
      windowDetails("app", "https://dougbot.app", readFileSync(f1, "utf8")),
    );

    // Long lines (> 2 KB each) require doubling past initial 32 KB window and still match exactly.
    const longLines = Array.from({ length: 60 }, (_, i) => `line-${i} ${"z".repeat(2500)}`).join("\n");
    const f2 = tempFile("long.log", longLines);
    expect(windowDetails("app", "https://dougbot.app", readTailLines(f2, 40))).toBe(
      windowDetails("app", "https://dougbot.app", readFileSync(f2, "utf8")),
    );

    // Fewer than 40 lines total.
    const fewLines = "one\ntwo\nthree\n";
    const f3 = tempFile("few.log", fewLines);
    expect(windowDetails("app", "https://dougbot.app", readTailLines(f3, 40))).toBe(
      windowDetails("app", "https://dougbot.app", readFileSync(f3, "utf8")),
    );
  });
});

describe("workspaces.ask parallel org logo fetches", () => {
  test("fetches unread, accounts, and unique org logos concurrently while preserving org order", async () => {
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const hits = new Map<string, number>();
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        hits.set(u.pathname, (hits.get(u.pathname) ?? 0) + 1);
        await Bun.sleep(50);
        if (u.pathname === "/api/app/me") {
          return Response.json({
            organizations: [
              ...Array.from({ length: 6 }, (_, i) => ({
                id: `o-${i}`,
                name: `Org ${i}`,
                logo: `/api/app/org-logos/o-${i}.png`,
                permissions: ["post"],
              })),
              // Duplicate logo URL to verify deduplication without double-fetching.
              { id: "o-dup", name: "Org Dup", logo: "/api/app/org-logos/o-0.png", permissions: ["post"] },
              { id: "o-none", name: "Org None", logo: null, permissions: ["post"] },
            ],
          });
        }
        if (u.pathname === "/api/app/me/unread") {
          return Response.json({
            organizations: [{ orgId: "o-2", unread: 5, waiting: 1 }],
          });
        }
        if (u.pathname === "/api/app/device-accounts") {
          return Response.json({ accounts: [] });
        }
        if (u.pathname.startsWith("/api/app/org-logos/")) {
          return new Response(pngBytes, { headers: { "content-type": "image/png" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const origin = `http://127.0.0.1:${srv.port}`;
      const cache = new Map<string, string | null>();
      const t0 = performance.now();
      const res = await ask(origin, "session=ok", cache);
      const elapsed = performance.now() - t0;

      expect(res).not.toBeNull();
      expect(res!.signedIn).toBe(true);
      expect(res!.orgs.map((o) => o.id)).toEqual(["o-0", "o-1", "o-2", "o-3", "o-4", "o-5", "o-dup", "o-none"]);
      expect(res!.orgs[2]?.unread).toBe(5);
      expect(res!.orgs[2]?.waiting).toBe(1);
      expect(res!.orgs[0]?.logo).toStartWith("data:image/png;base64,");
      expect(res!.orgs[6]?.logo).toBe(res!.orgs[0]?.logo);
      expect(res!.orgs[7]?.logo).toBeNull();
      // Deduplicated: shared logo fetched only once.
      expect(hits.get("/api/app/org-logos/o-0.png")).toBe(1);
      // Sequential would take 9 * 50ms = 450ms; concurrent takes ~2 * 50ms = ~100ms.
      expect(elapsed).toBeLessThan(320);
    } finally {
      await srv.stop(true);
    }
  });
});
