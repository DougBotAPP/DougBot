import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestServer, ORIGIN, type TestServer } from "./harness";

/** The source of this server's commit, offered only with `SOURCE_ARCHIVE=on` (docs/adr/doug-0125-source-offer.md). */

const commit = "a".repeat(40);
const file = `dougbot-source-${commit.slice(0, 12)}.tar.gz`;
const body = Buffer.from("the archive's bytes");
const sha256 = createHash("sha256").update(body).digest("hex");

const dir = mkdtempSync(join(tmpdir(), "dougbot-offer-"));
writeFileSync(join(dir, file), body);
writeFileSync(join(dir, "source-offer.json"), JSON.stringify({ commit, file, sha256, bytes: body.length }));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

let t: TestServer;
afterEach(async () => {
  const current = t;
  t = undefined as unknown as TestServer;
  await current?.close();
});

const sourceUrl = async () =>
  ((await (await t.app.request("/api/instance")).json()) as { sourceUrl: string }).sourceUrl;

const addresses = [`/source/${file}`, `/source/${file}.sha256`, "/source/", "/source/source-offer.json"];

describe("the source offer", () => {
  test("off, the default: nothing under /source/, and sourceUrl as always", async () => {
    t = await createTestServer({ env: { DOUG_COMMIT: commit, SOURCE_ARCHIVE_DIR: dir } });
    for (const path of addresses) expect((await t.app.request(path)).status).toBe(404);
    expect(await sourceUrl()).toBe("https://github.com/DougBotAPP/dougbot");
  });

  test("on: serves the archive and its SHA-256 to anyone, and sourceUrl points at it", async () => {
    t = await createTestServer({
      env: {
        SOURCE_ARCHIVE: "on",
        SOURCE_ARCHIVE_DIR: dir,
        DOUG_COMMIT: commit,
        SOURCE_URL: "https://git.example.com/x",
      },
    });
    expect(await sourceUrl()).toBe(`${ORIGIN}/source/${file}`);
    const res = await t.app.request(`/source/${file}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="${file}"`);
    expect(res.headers.get("content-length")).toBe(String(body.length));
    expect(res.headers.get("x-source-commit")).toBe(commit);
    expect(res.headers.get("x-checksum-sha256")).toBe(sha256);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await res.arrayBuffer()).equals(body)).toBe(true);
    expect((await t.app.request(`/source/${file}`, { method: "HEAD" })).status).toBe(200);
    expect((await t.app.request(`/source/${file}`, { headers: { "if-none-match": `"${sha256}"` } })).status).toBe(304);
    expect(await (await t.app.request(`/source/${file}.sha256`)).text()).toBe(`${sha256}  ${file}\n`);
    // Only the two addresses fixed at boot: no path a person writes reaches the disk.
    for (const path of ["/source/source-offer.json", "/source/..%2f..%2fetc%2fpasswd", `/source/x/${file}`, "/source/"])
      expect((await t.app.request(path)).status).toBe(404);
  });

  test("on without an archive of this commit: behaves as off", async () => {
    t = await createTestServer({ env: { SOURCE_ARCHIVE: "on", SOURCE_ARCHIVE_DIR: dir, DOUG_COMMIT: "b".repeat(40) } });
    expect((await t.app.request(`/source/${file}`)).status).toBe(404);
    expect(await sourceUrl()).toBe("https://github.com/DougBotAPP/dougbot");
  });
});
