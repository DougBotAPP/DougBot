import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { envVars, testConfig } from "../packages/config/src";

// the profile for a small ARM server (arm64, 2 CPUs, 12 GB), deploy/profiles/arm64-2c-12g.*. Its limits,
// with the compose file's own, must fit the machine with room for the system, and its CPUs add up to 2 at most.

const read = (file: string) => readFileSync(resolve(import.meta.dir, file), "utf8");
type Service = {
  profiles?: string[];
  restart?: string;
  mem_limit?: string | number;
  cpus?: string | number;
  command?: string[];
};
const base = Bun.YAML.parse(read("../docker-compose.yml")) as { services: Record<string, Service> };
const override = Bun.YAML.parse(read("profiles/arm64-2c-12g.override.yml")) as { services: Record<string, Service> };
/** The profile's .env lines. */
const profile = Object.fromEntries(
  read("profiles/arm64-2c-12g.env")
    .split("\n")
    .filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
) as Record<string, string>;

const MACHINE_MIB = 12 * 1024;
const CPUS = 2;

/** `${VAR:-default}` as Compose interpolates it. */
const interpolate = (value: string, env: Record<string, string>) =>
  value.replace(/\$\{(\w+):-([^}]*)\}/g, (_, key: string, fallback: string) => env[key] || fallback);
/** A size as Compose reads it, in MiB. */
function mebibytes(value: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec(value.trim());
  if (!m) throw new Error(`not a size: ${value}`);
  const n = Number(m[1]);
  const unit = (m[2] ?? "").toLowerCase();
  return unit === "g" ? n * 1024 : unit === "m" ? n : unit === "k" ? n / 1024 : n / 1024 ** 2;
}

/** The services running with these profiles, the override's keys over the compose file's, each with its limits. */
function running(profiles: string[]) {
  const env = { ...profile, COMPOSE_PROFILES: profiles.join(",") };
  return Object.entries(base.services)
    .filter(([, s]) => s.restart !== "no" && (!s.profiles || s.profiles.some((p) => profiles.includes(p))))
    .map(([name, s]) => {
      const merged = { ...s, ...(override.services[name] ?? {}) };
      return {
        name,
        mib: merged.mem_limit === undefined ? null : mebibytes(interpolate(String(merged.mem_limit), env)),
        cpus: merged.cpus === undefined ? null : Number(interpolate(String(merged.cpus), env)),
      };
    });
}

// One way in, as the setup writes it (Tailscale, Caddy or neither), with backups on.
const WAYS = [["tailscale", "backup"], ["https", "backup"], ["backup"]];

describe("the ARM64 profile: 2 CPUs and 12 GB", () => {
  for (const profiles of WAYS) {
    test(`${profiles.join(",")}: every running service has a memory and a CPU limit`, () => {
      const each = running(profiles);
      expect(each.filter((s) => s.mib === null || s.cpus === null).map((s) => s.name)).toEqual([]);
    });

    test(`${profiles.join(",")}: the memory limits fit 12 GB with at least 1.2 GB for the system`, () => {
      const sum = running(profiles).reduce((total, s) => total + (s.mib ?? 0), 0);
      expect({ sum, fits: sum <= MACHINE_MIB - Math.max(1024, MACHINE_MIB * 0.1) }).toMatchObject({ fits: true });
    });

    test(`${profiles.join(",")}: the CPUs add up to 2 at most`, () => {
      const sum = running(profiles).reduce((total, s) => total + (s.cpus ?? CPUS), 0);
      expect(Math.round(sum * 100) / 100).toBeLessThanOrEqual(CPUS);
    });
  }

  test("backups are on: the profile says so and sets their schedule", () => {
    expect(read("profiles/arm64-2c-12g.env")).toMatch(/COMPOSE_PROFILES=\S*backup/);
    expect(Number(profile.BACKUP_INTERVAL_HOURS)).toBeGreaterThan(0);
    expect(Number(profile.BACKUP_RETENTION_DAYS)).toBeGreaterThan(0);
  });

  test("Postgres's buffers and sorts stay inside its limit", () => {
    const limit = mebibytes(profile.POSTGRES_MEMORY ?? "");
    const shared = mebibytes((profile.POSTGRES_SHARED_BUFFERS ?? "").replace(/B$/, ""));
    const work = mebibytes((profile.POSTGRES_WORK_MEM ?? "").replace(/B$/, ""));
    expect(shared).toBeLessThanOrEqual(limit / 4);
    // Every connection of the app sorting at once, with the WhatsApp gateway's and the backup's on top.
    expect(shared + work * (Number(profile.DATABASE_POOL_MAX) + 20)).toBeLessThan(limit);
    // The compose file passes them on to the server.
    const command = (base.services.postgres?.command ?? []).join(" ");
    for (const key of ["POSTGRES_SHARED_BUFFERS", "POSTGRES_WORK_MEM", "POSTGRES_MAINTENANCE_WORK_MEM"])
      expect(command).toContain(`\${${key}:-`);
  });

  test("every setting is one the server or the compose file reads, and the server takes the app's values", () => {
    const compose = read("../docker-compose.yml");
    const unknown = Object.keys(profile).filter((key) => !(key in envVars) && !compose.includes(`\${${key}`));
    expect(unknown).toEqual([]);
    const app = Object.fromEntries(Object.entries(profile).filter(([key]) => key in envVars));
    const config = testConfig(app);
    expect(config.OUTBOX_MAX_IN_FLIGHT).toBe(24);
    expect(config.OUTBOX_QUICK_SLOTS).toBeLessThan(config.OUTBOX_MAX_IN_FLIGHT);
    expect(config.OUTBOX_MAX_IN_FLIGHT_CEILING ?? 0).toBeGreaterThanOrEqual(config.OUTBOX_MAX_IN_FLIGHT);
    expect(config.DATABASE_POOL_MAX).toBe(12);
  });

  test("no profile without an arm64 image: embeddings (amd64 only) and speech stay off", () => {
    const active = read("profiles/arm64-2c-12g.env")
      .split("\n")
      .filter((line) => line.startsWith("COMPOSE_PROFILES="));
    expect(active).toEqual([]);
    expect(read("profiles/arm64-2c-12g.env")).toContain("leave both out of\n# COMPOSE_PROFILES");
  });
});
