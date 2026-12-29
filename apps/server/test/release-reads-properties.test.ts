import { expect, test } from "bun:test";
import { testConfig } from "@dougbot/config";
import {
  createDesktopReleases,
  createDesktopSource,
  createDownloadMirror,
  createElectronFeed,
  desktopAssets,
  ELECTRON_MANIFESTS,
  latestDownloadPath,
  DESKTOP_TAG_PREFIX as prefix,
} from "../src/routes/desktop";

const repo = "fixture/desktop";
const fixture = "fixture";
const asset = (name: string) => ({ name, size: 10, url: `https://files.example.org/${name}` });
const release = (version: string, files: readonly string[]) => ({
  tag_name: prefix + version,
  assets: files.map(asset),
});
const fake = (fn: (url: string, init?: RequestInit) => Response | Promise<Response>) =>
  ((input: string | URL | Request, init?: RequestInit) => Promise.resolve(fn(String(input), init))) as typeof fetch;

// c840ea9f63. A differential update reads independent ranges of a single version.
test("pending tag reads are shared within a version, download streams remain independent", async () => {
  for (const n of [1, 2, 17, 222]) {
    let reads = 0;
    const versions = ["1.2.3", "1.2.4"] as const;
    const files = ["one.zip", "two.zip"] as const;
    const reader = createDesktopReleases({
      repo,
      token: fixture,
      fetch: fake((url, init) => {
        if (url.includes("/tags/")) {
          reads++;
          const version = versions.find((v) => url.endsWith(prefix + v));
          if (!version) throw Error("unexpected tag");
          return Response.json(release(version, files));
        }
        if (url.startsWith("https://files.example.org/"))
          return Response.redirect(url.replace("files.example.org", "cdn.example.org"));
        return new Response(`${url.split("/").at(-1)} ${new Headers(init?.headers).get("range")}`, { status: 206 });
      }),
    });
    const requests = Array.from({ length: n }, (_, i) => ({
      version: versions[i % 2 ? 1 : 0],
      file: files[i & 2 ? 1 : 0],
      range: `bytes=${i}-${i}`,
    }));
    const responses = await Promise.all(
      requests.map(({ version, file, range }) => reader.download(version, file, range)),
    );
    expect(await Promise.all(responses.map((r) => r?.response.text()))).toEqual(
      requests.map(({ file, range }) => `${file} ${range}`),
    );
    expect(reads).toBe(Math.min(n, 2));
    expect(await reader.asset("1.2.3", "other.zip")).toBeNull();
    expect(reads).toBe(Math.min(n, 2) + 1);
  }
});

test("tag failures, missing tags and unpublished releases never poison the next batch", async () => {
  for (const status of [404, 503, "draft", "wrong"] as const) {
    let reads = 0;
    const reader = createDesktopReleases({
      repo,
      token: fixture,
      fetch: fake(() => {
        if (++reads === 1) {
          if (typeof status === "number") return new Response(null, { status });
          return Response.json({
            ...release(status === "wrong" ? "2.0.0" : "1.0.0", ["app.exe"]),
            draft: status === "draft",
          });
        }
        return Response.json(release("1.0.0", ["app.exe"]));
      }),
    });
    const batch = () =>
      Promise.all(Array.from({ length: 16 }, () => reader.asset("1.0.0", "app.exe").catch(() => "failed")));
    expect(await batch()).toEqual(Array(16).fill(status === 503 ? "failed" : null));
    expect(await batch()).toEqual(Array(16).fill({ tag: `${prefix}1.0.0`, name: "app.exe", size: 10 }));
    expect(reads).toBe(2);
  }
});

test("simultaneous manifest requests share only their release list and retry after a refused read", async () => {
  let reads = 0;
  let time = 0;
  const feed = createElectronFeed({
    repo,
    token: fixture,
    now: () => time,
    fetch: fake((url) => {
      if (url.endsWith("?per_page=30")) {
        if (++reads === 1) return new Response(null, { status: 503 });
        return Response.json([release("1.0.0", [...ELECTRON_MANIFESTS])]);
      }
      return new Response(url.split("/").at(-1));
    }),
  });
  const all = () => Promise.all(ELECTRON_MANIFESTS.map((name) => feed.latest(name, { fresh: true }).catch(() => null)));
  expect(await all()).toEqual(ELECTRON_MANIFESTS.map(() => null));
  const answer = ELECTRON_MANIFESTS.map((yaml) => ({ version: "1.0.0", yaml }));
  for (const t of [0, 299999, 300000, 300001]) {
    time = t;
    expect(await all()).toEqual(answer);
    expect(reads).toBe(time < 300000 ? 2 : 3);
  }
});

test("mirror probes agree per size, expire at the matching deadline, and retry transport failures", async () => {
  for (const n of [1, 2, 32, 222]) {
    let time = 0,
      probes = 0;
    const mirror = createDownloadMirror({
      repo,
      now: () => time,
      fetch: fake(async () => {
        probes++;
        if (time === 0) throw Error("offline");
        return new Response(null, { headers: { "content-length": "10" } });
      }),
    });
    const ask = (size: number) => Promise.all(Array.from({ length: n }, () => mirror.url("tag", "one.zip", size)));
    const found = Array(n).fill(`https://github.com/${repo}/releases/download/tag/one.zip`);
    const missing = Array(n).fill(null);
    expect(await ask(10)).toEqual(missing);
    expect(probes).toBe(1);
    time = 1;
    expect(await ask(10)).toEqual(found);
    expect(await ask(11)).toEqual(missing);
    for (const now of [300000, 300001, 3600000, 3600001]) {
      time = now;
      const before = probes;
      expect(await ask(10)).toEqual(found);
      expect(await ask(11)).toEqual(missing);
      expect(probes - before).toBe(now === 300000 ? 0 : 1);
    }
  }
});

// 25db2745e7, bb368bf085 and 4724484bf9. Pinned Tauri builds remain separate from
// the current Electron feed. A link opened later resolves the fresh public build.
test("public catalog selects the right installer independent of listing order and rechecks at expiry", async () => {
  for (const target of ["windows", "linux", "darwin"] as const)
    for (const reverse of [false, true]) {
      let time = 0,
        reads = 0;
      const config = testConfig({ DESKTOP_RELEASES_PUBLIC: "yes", DESKTOP_RELEASES_REPO: repo });
      const manifest =
        target === "windows" ? "latest.yml" : target === "darwin" ? "latest-mac.yml" : "latest-linux.yml";
      const source = createDesktopSource({
        repo: config.DESKTOP_RELEASES_REPO,
        token: fixture,
        publicReleases: config.DESKTOP_RELEASES_PUBLIC,
        now: () => time,
        fetch: fake((url) => {
          if (url.endsWith("?per_page=30")) {
            reads++;
            const versions = ["0.8.19", "0.8.40", time < 300000 ? "1.0.0" : "2.0.0"];
            const rows = versions.map((v, i) => {
              const { download, updater } = desktopAssets(target, v);
              return release(v, [
                download,
                `${download}.sha256`,
                updater,
                `${updater}.sig`,
                ...(i === 2 ? [manifest] : []),
              ]);
            });
            return Response.json(reverse ? rows.reverse() : rows);
          }
          if (url.endsWith(".sha256")) return new Response("a".repeat(64));
          if (url.endsWith(".sig")) return new Response("test-signature");
          return new Response(manifest);
        }),
      });
      expect(source.token).toBeUndefined();
      const reader = createDesktopReleases(source),
        feed = createElectronFeed(source);
      const path = latestDownloadPath(target, undefined);
      for (const t of [0, 299999, 300000]) {
        time = t;
        const current = t < 300000 ? "1.0.0" : "2.0.0";
        const [desktop, tauri, electron] = await Promise.all([
          reader.latest(target, { fresh: true }),
          reader.tauriLatest(target, { fresh: true }),
          feed.latest(manifest, { fresh: true }),
        ]);
        expect([desktop?.version, tauri?.version, tauri?.updater?.signature, electron?.version]).toEqual([
          current,
          "0.8.40",
          "test-signature",
          current,
        ]);
        expect(path).toBe(`/api/desktop/download/latest?target=${target}`);
        expect(reads).toBe(t < 300000 ? 1 : 2);
      }
    }
});
