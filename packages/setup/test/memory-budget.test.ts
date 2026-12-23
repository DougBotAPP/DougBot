import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { memoryEntries } from "../src/lib";

// the services' memory limits are ceilings the kernel enforces per container. When their sum is above the
// machine's memory, none of them fires before the machine itself runs out, and the kernel's OOM killer then picks
// among every process (Postgres included) instead of Docker restarting one container.

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

type Service = {
  profiles?: string[];
  restart?: string;
  mem_limit?: string | number;
};
const compose = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../../docker-compose.yml"), "utf8")) as {
  services: Record<string, Service>;
};

/** A size as Compose reads it ("512m", "2g", "1gb", bytes), in MiB. */
function mebibytes(value: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec(value.trim());
  if (!m) throw new Error(`not a size: ${value}`);
  const unit = (m[2] ?? "").toLowerCase();
  const n = Number(m[1]);
  return unit === "g" ? n * 1024 : unit === "m" ? n : unit === "k" ? n / 1024 : n / MiB;
}

/** `${VAR:-default}` as Compose interpolates it with `env` as the .env. */
function interpolate(value: string, env: Record<string, string>): string {
  return value.replace(/\$\{(\w+):-([^}]*)\}/g, (_, key: string, fallback: string) => env[key] || fallback);
}

/** The services that run all the time in an install with these profiles: not one-shot jobs. */
function running(profiles: string[]) {
  return Object.entries(compose.services).filter(
    ([, s]) => s.restart !== "no" && (!s.profiles || s.profiles.some((p) => profiles.includes(p))),
  );
}

/** Each running service's memory limit in MiB, null where it has none, with the .env the setup writes. */
function limits(env: Record<string, string>) {
  const profiles = (env.COMPOSE_PROFILES ?? "").split(",").filter(Boolean);
  return running(profiles).map(([name, s]) => ({
    name,
    mib: s.mem_limit === undefined ? null : mebibytes(interpolate(String(s.mem_limit), env)),
  }));
}

/** What the setup leaves to the system, Docker and the small services without a limit of their own. */
const headroom = (machineMiB: number) => Math.max(512, Math.floor(machineMiB * 0.1));

describe("memory limits fit the machine", () => {
  // Proxies of the way in (Caddy, Tailscale) take a few tens of megabytes and are left to the headroom. The backup's
  // service is off by default and only runs a pg_dump a day, so it comes out of the headroom too.
  const unlimitedOk = new Set(["caddy", "tailscale", "backup"]);

  test("every long-running service but the proxies has a memory limit, Postgres included", () => {
    const missing = limits({ COMPOSE_PROFILES: "tailscale,https,backup,speech,embeddings,embeddings-fast" })
      .filter((l) => l.mib === null && !unlimitedOk.has(l.name))
      .map((l) => l.name);
    expect(missing).toEqual([]);
  });

  for (const gib of [4, 8, 12, 16]) {
    test(`${gib} GiB: the limits the setup writes add up to less than the machine, with room for the system`, () => {
      const machine = gib * 1024;
      const env = memoryEntries(null, gib * GiB);
      const each = limits(env);
      const sum = each.reduce((total, l) => total + (l.mib ?? 0), 0);
      expect({ gib, sum, fits: sum <= machine - headroom(machine), each }).toMatchObject({ gib, fits: true });
      // The app keeps at least 1 GiB, and never more than Compose's 8g.
      const app = each.find((l) => l.name === "dougbot")?.mib ?? 0;
      expect(app).toBeGreaterThanOrEqual(1024);
      expect(app).toBeLessThanOrEqual(8192);
    });
  }

  test("12 GiB (a small ARM server): the app gets what the others leave, with at least 1 GiB spare", () => {
    const env = memoryEntries(null, 12 * GiB);
    const sum = limits(env).reduce((total, l) => total + (l.mib ?? 0), 0);
    expect(12 * 1024 - sum).toBeGreaterThanOrEqual(1024);
  });

  test("12 GiB with voice messages on this machine: the speech server's 4g comes off the app's share", () => {
    const env = { COMPOSE_PROFILES: "speech", ...memoryEntries("COMPOSE_PROFILES=speech\n", 12 * GiB) };
    const sum = limits(env).reduce((total, l) => total + (l.mib ?? 0), 0);
    expect(sum).toBeLessThanOrEqual(12 * 1024 - headroom(12 * 1024));
  });

  for (const profile of ["embeddings", "embeddings-fast"]) {
    test(`12 GiB with the ${profile} profile: its memory comes off the app's share`, () => {
      const env = { COMPOSE_PROFILES: profile, ...memoryEntries(`COMPOSE_PROFILES=${profile}\n`, 12 * GiB) };
      const each = limits(env);
      expect(each.map((l) => l.name)).toContain(profile);
      const sum = each.reduce((total, l) => total + (l.mib ?? 0), 0);
      expect(sum).toBeLessThanOrEqual(12 * 1024 - headroom(12 * 1024));
    });
  }

  test("a limit the .env sets is never replaced, and still counts against the others", () => {
    const env = memoryEntries("DOUGBOT_MEMORY=6g\n", 12 * GiB);
    expect(env).not.toHaveProperty("DOUGBOT_MEMORY");
    const sum = limits({ DOUGBOT_MEMORY: "6g", ...env }).reduce((total, l) => total + (l.mib ?? 0), 0);
    expect(sum).toBeLessThanOrEqual(12 * 1024 - headroom(12 * 1024));
  });
});
