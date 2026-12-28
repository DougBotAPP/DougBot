import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Event } from "@sentry/core";
import {
  createErrorReporter,
  createFakeErrorReporter,
  hermesStackFrame,
  hermesStackLineParser,
  noErrorReports,
  sendSignal,
} from "../src/error-reports";
import { pathPattern, REPORT_OPTIONS, scrubBreadcrumb, scrubEvent, scrubText, urlPattern } from "../src/error-scrub";
import { cutAtWord, errorLineOf, redactCommon, saysDiskFull, withoutTokens } from "../src/redact";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

type PackageManifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

function readManifest(relativePath: string): PackageManifest {
  return JSON.parse(readFileSync(join(REPO_ROOT, relativePath), "utf8")) as PackageManifest;
}

function allDeps(pkg: PackageManifest): Set<string> {
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ]);
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name)) out.push(full);
  }
  return out;
}

const SERVER_STACK_PACKAGES = [
  "@dougbot/adapters",
  "@dougbot/db",
  "@dougbot/config",
  "@1password/sdk",
  "@electric-sql/pglite",
  "@electric-sql/pglite-pgvector",
  "@electric-sql/pglite-tools",
  "drizzle-orm",
  "postgres",
  "imapflow",
  "mailparser",
  "nodemailer",
  "tldts",
];

describe("error scrubbing and redaction in @dougbot/tokens (ADR 0104)", () => {
  test("scrubText, pathPattern, urlPattern and scrubEvent mask sensitive data without server dependencies", () => {
    const orgId = "0b0e5b55-7e6c-4b51-9c3c-2f1d8f5a7c01";
    const secret = "sk-ant-api03-notarealkeynotarealkey";
    expect(scrubText(`Error for ana@example.com with ${secret} from 203.0.113.9`)).toBe(
      "Error for [email] with sk-*** from [ip]",
    );
    expect(pathPattern(`/org/${orgId}/wiki/private-page`)).toBe("/org/:id/wiki/:id");
    expect(urlPattern(`https://user:pass@app.example.com/org/${orgId}/chat/42?q=secret`)).toBe(
      "https://app.example.com/org/:id/chat/:id",
    );
    expect(scrubBreadcrumb({ category: "console", message: "never sent" })).toBeNull();
    const event: Event = {
      message: "failed for ana@example.com",
      user: { id: "user-1", email: "ana@example.com" },
      extra: { body: "private" },
      tags: { org_id: orgId, detail: "ana@example.com" },
    };
    const cleaned = scrubEvent(event);
    expect(cleaned.message).toBe("failed for [email]");
    expect(cleaned.user).toEqual({ id: "user-1" });
    expect(cleaned.extra).toBeUndefined();
    expect(cleaned.tags).toEqual({ org_id: orgId, detail: "[email]" });
    expect(REPORT_OPTIONS.sendDefaultPii).toBe(false);
    expect(REPORT_OPTIONS.tracesSampleRate).toBe(0);
    expect(REPORT_OPTIONS.beforeSend).toBe(scrubEvent);
    expect(REPORT_OPTIONS.beforeBreadcrumb).toBe(scrubBreadcrumb);
  });

  test("redact helpers strip credentials, stack frames and disk-full markers", () => {
    expect(redactCommon("Authorization: Bearer supersecrettoken1234")).toBe("Authorization: Bearer ***");
    expect(withoutTokens({ id: 1, access_token: "secret", nested: { page_access_token: "x", ok: true } })).toEqual({
      id: 1,
      nested: { ok: true },
    });
    expect(errorLineOf("TypeError: bad\n    at run (/app/index.ts:1:2)\nNode.js v24.0.0")).toBe("TypeError: bad");
    expect(saysDiskFull("ENOSPC: no space left on device")).toBe(true);
    expect(cutAtWord("one two three four", 10)).toBe("one two…");
  });

  test("error-reports stays lazy when DSN is omitted and parses Hermes stack frames", async () => {
    let loaded = false;
    const reporter = await createErrorReporter(
      { environment: "test", release: "1.0.0", runtime: { name: "bun" } },
      async () => {
        loaded = true;
        return import("@sentry/core");
      },
    );
    expect(reporter).toBe(noErrorReports);
    expect(loaded).toBe(false);

    const fake = createFakeErrorReporter();
    expect(fake.capture(new Error("boom"), { route: "/chat/:id" })).toBe("report-1");
    expect(fake.reports).toHaveLength(1);
    expect(await fake.flush(100)).toBe(true);

    expect(hermesStackFrame("    at doWork (address at index.ios.bundle:1:23456)")).toEqual({
      filename: "index.ios.bundle",
      function: "doWork",
      lineno: 1,
      colno: 23456,
    });
    expect(hermesStackLineParser[0]).toBe(10);

    const { signal, done } = sendSignal(500);
    expect(signal).toBeInstanceOf(AbortSignal);
    done();
  });
});

describe("client dependency isolation from server adapter stack", () => {
  test("tokens redact and error-scrub stay free of runtime external imports", () => {
    const redactSrc = readFileSync(join(REPO_ROOT, "packages/tokens/src/redact.ts"), "utf8");
    const scrubSrc = readFileSync(join(REPO_ROOT, "packages/tokens/src/error-scrub.ts"), "utf8");
    expect(redactSrc).not.toMatch(/^\s*import\s/m);
    const runtimeImports = scrubSrc
      .split("\n")
      .filter((line) => /^\s*import\s+(?!type\s)/.test(line) && !line.includes('"./redact"'));
    expect(runtimeImports).toEqual([]);
  });

  test("packages/tokens never depends on server, DB, or adapter packages", () => {
    const deps = allDeps(readManifest("packages/tokens/package.json"));
    for (const forbidden of SERVER_STACK_PACKAGES) expect(deps.has(forbidden)).toBe(false);
  });

  test("apps/web and apps/mobile do not depend on @dougbot/adapters or @dougbot/db", () => {
    for (const manifestPath of ["apps/web/package.json", "apps/mobile/package.json"]) {
      const deps = allDeps(readManifest(manifestPath));
      expect(deps.has("@dougbot/adapters")).toBe(false);
      expect(deps.has("@dougbot/db")).toBe(false);
    }
  });

  test("apps/web/src and apps/mobile/src never import @dougbot/adapters", () => {
    const offenders: string[] = [];
    for (const dir of ["apps/web/src", "apps/mobile/src"]) {
      for (const file of listSourceFiles(join(REPO_ROOT, dir))) {
        const text = readFileSync(file, "utf8");
        if (text.includes("@dougbot/adapters")) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("pruned unused and test-only dependencies stay clean", () => {
    expect(allDeps(readManifest("packages/db/package.json")).has("@dougbot/config")).toBe(false);
    expect(allDeps(readManifest("apps/web/package.json")).has("@fontsource-variable/source-sans-3")).toBe(false);
    const serverProdDeps = new Set(Object.keys(readManifest("apps/server/package.json").dependencies ?? {}));
    for (const testOnly of ["lib0", "y-protocols", "yjs"]) expect(serverProdDeps.has(testOnly)).toBe(false);
  });
});
