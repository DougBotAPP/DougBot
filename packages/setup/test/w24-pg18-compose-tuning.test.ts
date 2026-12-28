import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMPOSE_POSTGRES_TUNING, memoryEntries, postgresTuningEntries } from "../src/lib";

const ROOT = join(import.meta.dir, "../../..");
const GiB = 1024 ** 3;
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

type Compose = {
  services: Record<string, { image?: string; command?: string[] | string; mem_limit?: string }>;
};

/** Parse `-c key=value` flags from a Postgres service command array, asserting zero duplicates. */
function parsePostgresFlags(command: string[] | string | undefined): Map<string, string> {
  expect(Array.isArray(command)).toBe(true);
  const args = command as string[];
  expect(args[0]).toBe("postgres");
  const flags = new Map<string, string>();
  for (let i = 1; i < args.length; i++) {
    if (args[i] !== "-c") continue;
    const raw = args[++i] ?? "";
    const eq = raw.indexOf("=");
    expect(eq).toBeGreaterThan(0);
    const key = raw.slice(0, eq);
    const value = raw.slice(eq + 1);
    expect(flags.has(key)).toBe(false);
    flags.set(key, value);
  }
  return flags;
}

const parseMb = (value: string) => {
  const m = /^(\d+)MB$/i.exec(value);
  if (!m) throw new Error(`expected MB size, got ${value}`);
  return Number(m[1]);
};

const composeVar = (name: string, fallback: string) => `\${${name}:-${fallback}}`;

describe("PostgreSQL 18 OLTP tuning across Compose files", () => {
  const composeFiles = [
    "docker-compose.yml",
    "deploy/coolify/docker-compose.yaml",
    "deploy/swas/compose.cliente.yml",
  ] as const;

  for (const file of composeFiles) {
    test(`${file}: configures PG18 LZ4 TOAST/WAL compression and OLTP flags without duplicates`, () => {
      const parsed = Bun.YAML.parse(read(file)) as Compose;
      const postgres = parsed.services.postgres;
      expect(postgres?.image).toMatch(/^pgvector\/pgvector:.*-pg18@sha256:/);
      const flags = parsePostgresFlags(postgres?.command);
      expect(Object.fromEntries(flags)).toEqual({
        default_toast_compression: "lz4",
        shared_buffers: composeVar("POSTGRES_SHARED_BUFFERS", "256MB"),
        effective_cache_size: composeVar("POSTGRES_EFFECTIVE_CACHE_SIZE", "768MB"),
        work_mem: composeVar("POSTGRES_WORK_MEM", "8MB"),
        maintenance_work_mem: composeVar("POSTGRES_MAINTENANCE_WORK_MEM", "128MB"),
        wal_compression: "lz4",
        random_page_cost: "1.1",
        jit: "off",
        max_wal_size: "2GB",
        checkpoint_completion_target: "0.9",
      });
    });
  }

  test("arm64-2c-12g profile aligns POSTGRES_EFFECTIVE_CACHE_SIZE with its 1.5 GB Postgres limit", () => {
    const env = read("deploy/profiles/arm64-2c-12g.env");
    expect(env).toContain("POSTGRES_SHARED_BUFFERS=384MB");
    expect(env).toContain("POSTGRES_EFFECTIVE_CACHE_SIZE=1152MB");
    expect(env).toContain("POSTGRES_WORK_MEM=8MB");
    expect(env).toContain("POSTGRES_MAINTENANCE_WORK_MEM=128MB");
  });
});

describe("Setup PostgreSQL 18 auto-tuning from host RAM profile", () => {
  test("sizes shared_buffers, effective_cache_size, work_mem and maintenance_work_mem safely per host RAM", () => {
    // 4 GiB host -> 512m Postgres limit -> conservative 128MB shared_buffers, 384MB cache, 4MB work_mem, 64MB maint.
    expect(postgresTuningEntries(null, 4 * GiB)).toEqual({
      POSTGRES_SHARED_BUFFERS: "128MB",
      POSTGRES_EFFECTIVE_CACHE_SIZE: "384MB",
      POSTGRES_WORK_MEM: "4MB",
      POSTGRES_MAINTENANCE_WORK_MEM: "64MB",
    });

    // 8 GiB host -> 1024m Postgres limit -> matches Compose defaults exactly, so no overrides are emitted.
    expect(postgresTuningEntries(null, 8 * GiB)).toEqual({});

    // 12 GiB host -> 1536m Postgres limit -> 384MB shared_buffers, 1152MB effective_cache_size, 192MB maintenance_work_mem (work_mem matches default 8MB).
    expect(postgresTuningEntries(null, 12 * GiB)).toEqual({
      POSTGRES_SHARED_BUFFERS: "384MB",
      POSTGRES_EFFECTIVE_CACHE_SIZE: "1152MB",
      POSTGRES_MAINTENANCE_WORK_MEM: "192MB",
    });

    // 16+ GiB host -> 2048m Postgres limit -> scales up to 512MB shared_buffers, 1536MB cache, 16MB work_mem, 256MB maint.
    expect(postgresTuningEntries(null, 16 * GiB)).toEqual({
      POSTGRES_SHARED_BUFFERS: "512MB",
      POSTGRES_EFFECTIVE_CACHE_SIZE: "1536MB",
      POSTGRES_WORK_MEM: "16MB",
      POSTGRES_MAINTENANCE_WORK_MEM: "256MB",
    });
  });

  test("respects explicit POSTGRES_MEMORY and never overwrites user-defined POSTGRES_* tuning keys", () => {
    expect(postgresTuningEntries("POSTGRES_MEMORY=4g\n", 8 * GiB)).toEqual({
      POSTGRES_SHARED_BUFFERS: "1024MB",
      POSTGRES_EFFECTIVE_CACHE_SIZE: "3072MB",
      POSTGRES_WORK_MEM: "16MB",
      POSTGRES_MAINTENANCE_WORK_MEM: "512MB",
    });

    const partial = postgresTuningEntries("POSTGRES_SHARED_BUFFERS=512MB\nPOSTGRES_WORK_MEM=12MB\n", 16 * GiB);
    expect(partial).not.toHaveProperty("POSTGRES_SHARED_BUFFERS");
    expect(partial).not.toHaveProperty("POSTGRES_WORK_MEM");
    expect(partial).toEqual({
      POSTGRES_EFFECTIVE_CACHE_SIZE: "1536MB",
      POSTGRES_MAINTENANCE_WORK_MEM: "256MB",
    });
  });

  test("keeps memory bounds safe across 2..64 GiB hosts without disturbing memoryEntries", () => {
    for (const gib of [2, 4, 7, 8, 12, 16, 32, 64]) {
      const mem = memoryEntries(null, gib * GiB);
      const tuning = { ...COMPOSE_POSTGRES_TUNING, ...postgresTuningEntries(null, gib * GiB) };
      const pgLimitMb = mem.POSTGRES_MEMORY ? Number(mem.POSTGRES_MEMORY.replace(/m$/i, "")) : 2048;
      const shared = parseMb(tuning.POSTGRES_SHARED_BUFFERS);
      const effective = parseMb(tuning.POSTGRES_EFFECTIVE_CACHE_SIZE);
      const work = parseMb(tuning.POSTGRES_WORK_MEM);
      const maint = parseMb(tuning.POSTGRES_MAINTENANCE_WORK_MEM);

      expect(shared).toBeLessThanOrEqual(pgLimitMb / 4);
      expect(effective).toBeLessThanOrEqual(pgLimitMb);
      expect(shared + work * 32).toBeLessThan(pgLimitMb);
      expect(maint).toBeLessThanOrEqual(pgLimitMb / 8);
    }
  });
});

describe("Production Dockerfile runtime staging and setup compile cache", () => {
  test("Dockerfile strips firecrawl-local, stages clean /runtime into /app, and uses --smol for HEALTHCHECK", () => {
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toContain("ENV CARGO_PROFILE_RELEASE_STRIP=true");
    expect(dockerfile).toContain("bun build apps/server/src/main.ts apps/server/src/freeze-watch-worker.ts");
    expect(dockerfile).toContain("--outdir /runtime/apps/server/dist");
    expect(dockerfile).toContain("rm -rf /app \\\n && mv /runtime /app");
    expect(dockerfile).toContain("COPY --from=build /app /app");
    expect(dockerfile).toContain('CMD ["bun", "--smol", "-e",');
    expect(dockerfile).toContain('ENTRYPOINT ["bun", "/app/apps/server/dist/main.js"]');
  });

  test("docker-compose.yml runs meeting-bot-sign-in with --smol", () => {
    const compose = Bun.YAML.parse(read("docker-compose.yml")) as Compose;
    expect(compose.services["meeting-bot-sign-in"]?.command).toEqual(["bun", "--smol", "sign-in.ts"]);
  });

  test("setup entrypoint guards enableCompileCache in try/catch and runs --help cleanly", () => {
    const indexSrc = read("packages/setup/src/index.ts");
    expect(indexSrc).toContain("enableCompileCache");
    expect(indexSrc).toMatch(/try\s*\{[\s\S]*enableCompileCache\?\.\(\)[\s\S]*\}\s*catch/);
    const run = Bun.spawnSync(["bun", join(ROOT, "packages/setup/src/index.ts"), "--help"], {
      env: { ...process.env, LANG: "en_US.UTF-8", NO_COLOR: "1" },
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toContain("DougBot");
  });
});
