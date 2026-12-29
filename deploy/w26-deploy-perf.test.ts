import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const read = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

function parseDockerfileHealthcheck(): string[] {
  const dockerfile = read("Dockerfile");
  const match = /HEALTHCHECK[^\n]*\n\s*CMD\s+([^\n]+)/.exec(dockerfile);
  expect(match?.[1]).toBeTruthy();
  return JSON.parse(match?.[1] ?? "[]") as string[];
}

async function runCmd(cmd: string[], env: Record<string, string | undefined>): Promise<number> {
  const proc = Bun.spawn(cmd, { env, stdout: "ignore", stderr: "ignore" });
  return proc.exited;
}

describe("Wave 26 deploy performance & healthcheck contracts", () => {
  test("Dockerfile HEALTHCHECK runs via /bin/sh + curl + awk, validates live routes/assets, skips <noscript>, and fails on missing assets", async () => {
    const cmd = parseDockerfileHealthcheck();
    expect(cmd[0]).toBe("/bin/sh");
    expect(cmd[1]).toBe("-ec");

    let healthy = true;
    let serveJs = true;
    let serveCss = true;
    let html =
      "<!doctype html><html><head>" +
      '<noscript><link rel="stylesheet" href="/assets/noscript-missing.css"></noscript>' +
      '<link crossorigin href="/assets/app-main.css" rel="stylesheet">' +
      '<script crossorigin src="/assets/entry-main.js" type="module"></script>' +
      '</head><body><div id="root"></div></body></html>';
    const methods: string[] = [];

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url);
        methods.push(`${req.method} ${pathname}`);
        if (pathname === "/api/health") return new Response(healthy ? "ok" : "down", { status: healthy ? 200 : 503 });
        if (pathname === "/" || pathname === "/index.html") return new Response(html, { status: 200 });
        if (pathname === "/assets/entry-main.js")
          return new Response(serveJs ? "export {};" : "", { status: serveJs ? 200 : 404 });
        if (pathname === "/assets/app-main.css")
          return new Response(serveCss ? "body{}" : "", { status: serveCss ? 200 : 404 });
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const env = { ...process.env, PORT: String(server.port) };

      // 1. Healthy app with reversed attribute order and a dead <noscript> stylesheet passes and uses HEAD for assets.
      expect(await runCmd(cmd, env)).toBe(0);
      expect(methods).toContain("GET /");
      expect(methods).toContain("HEAD /assets/entry-main.js");
      expect(methods).toContain("HEAD /assets/app-main.css");
      expect(methods).not.toContain("HEAD /assets/noscript-missing.css");

      // 2. Missing entry JS fails healthcheck.
      serveJs = false;
      expect(await runCmd(cmd, env)).not.toBe(0);
      serveJs = true;

      // 3. Missing entry CSS fails healthcheck.
      serveCss = false;
      expect(await runCmd(cmd, env)).not.toBe(0);
      serveCss = true;

      // 4. Unhealthy /api/health fails healthcheck.
      healthy = false;
      expect(await runCmd(cmd, env)).not.toBe(0);
      healthy = true;

      // 5. Asset inside <noscript> alone does not satisfy stylesheet check.
      html =
        "<!doctype html><html><head>" +
        '<noscript><link rel="stylesheet" href="/assets/app-main.css"></noscript>' +
        '<script type="module" src="/assets/entry-main.js"></script>' +
        "</head><body></body></html>";
      expect(await runCmd(cmd, env)).not.toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("Dockerfile precompresses runner and installer bundles into .zst, .br, and .gz", () => {
    const dockerfile = read("Dockerfile");
    for (const bundle of [
      "apps/web/dist/runner/agentes-runner.mjs",
      "apps/web/dist/runner/dougbot-runner.mjs",
      "apps/web/dist/install/setup.js",
      "apps/web/dist/install/doug.js",
    ]) {
      expect(dockerfile).toContain(bundle);
    }
    expect(dockerfile).toContain("zstdCompressSync");
    expect(dockerfile).toContain("brotliCompressSync");
    expect(dockerfile).toContain("gzipSync");
  });

  test("Caddy configs enable zstd+gzip compression and Postgres healthchecks use 30s steady interval with 2s start_interval", () => {
    const rootCompose = Bun.YAML.parse(read("docker-compose.yml")) as {
      services: { postgres: { healthcheck: Record<string, unknown> } };
      configs: { caddyfile: { content: string } };
    };
    expect(rootCompose.configs.caddyfile.content).toContain("encode zstd gzip");
    expect(rootCompose.services.postgres.healthcheck).toMatchObject({
      interval: "30s",
      start_period: "30s",
      start_interval: "2s",
    });

    const swasCliente = read("deploy/swas/doug-cliente");
    expect(swasCliente).toContain("\tencode zstd gzip\n");

    for (const file of ["deploy/swas/compose.cliente.yml", "deploy/coolify/docker-compose.yaml"]) {
      const parsed = Bun.YAML.parse(read(file)) as {
        services: { postgres: { healthcheck: Record<string, unknown> } };
      };
      expect(parsed.services.postgres.healthcheck).toMatchObject({
        interval: "30s",
        start_period: "30s",
        start_interval: "2s",
      });
    }
  });
});
