import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { defaultExec } from "../runner/mac-automation";
import { type FetchFn, PairingError, pollDeviceToken, redeemIssuedCode } from "../runner/pairing";
import { AcCaffeinate, type AcCaffeinateChild, type AcPowerWatcher, parsePowerSourceLine } from "../runner/power";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const RUNNER_DIR = path.join(REPO_ROOT, "apps/server/runner");

function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`function ${name} not found`);
  const braceStart = source.indexOf("{", start);
  if (braceStart === -1) throw new Error(`opening brace for ${name} not found`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`closing brace for ${name} not found`);
}

describe("power.ts event-driven pmset watcher", () => {
  test("parsePowerSourceLine only acts on 'Now drawing from' lines and ignores battery details", () => {
    expect(parsePowerSourceLine("Now drawing from 'AC Power'")).toBe(true);
    expect(parsePowerSourceLine("Now drawing from 'Battery Power'")).toBe(false);
    expect(parsePowerSourceLine("Now drawing from 'UPS Power'")).toBe(false);
    expect(parsePowerSourceLine("Logging IORegisterForSystemPower signals...")).toBeNull();
    expect(parsePowerSourceLine("2026-12-27 12:00:00 -0300 IOPSNotificationCreateRunLoopSource")).toBeNull();
    expect(parsePowerSourceLine(" -InternalBattery-0 (id=123) 98%; discharging; 5:12 remaining")).toBeNull();
    expect(parsePowerSourceLine(" -InternalBattery-0 (id=123) 100%; charged; AC attached")).toBeNull();
  });

  test("uses single watcher with 0 polling reads when watchPower is active, and kills watcher cleanly on stop", () => {
    let readPowerCalls = 0;
    let watcherStarts = 0;
    let watcherKilled = 0;
    let emitChange: ((onAc: boolean) => void) | null = null;
    let emitExit: (() => void) | null = null;
    const spawned: { killed: boolean }[] = [];

    const ac = new AcCaffeinate({
      platform: "darwin",
      allowed: true,
      readPower: async () => {
        readPowerCalls++;
        return true;
      },
      watchPower: (onChange, onExit) => {
        watcherStarts++;
        emitChange = onChange;
        emitExit = onExit;
        const watcher: AcPowerWatcher = {
          kill() {
            watcherKilled++;
            // Simulate re-entrant exit event after explicit kill; must not trigger fallback polling.
            emitExit?.();
            return true;
          },
        };
        return watcher;
      },
      spawn: () => {
        const entry = { killed: false };
        spawned.push(entry);
        const child: AcCaffeinateChild = {
          get killed() {
            return entry.killed;
          },
          kill() {
            entry.killed = true;
            return true;
          },
        };
        return child;
      },
      pollMs: 60_000,
      watchReadyMs: 60_000,
    });

    ac.setEnabled(true);
    expect(watcherStarts).toBe(1);
    expect(readPowerCalls).toBe(0);
    expect(ac.active).toBe(false);
    const notify = emitChange as ((onAc: boolean) => void) | null;
    if (!notify) throw new Error("expected watcher callback");

    // Transition to AC power spawns caffeinate immediately with 0 polls.
    notify(true);
    expect(ac.active).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(readPowerCalls).toBe(0);

    // Duplicate AC event is idempotent.
    notify(true);
    expect(spawned).toHaveLength(1);

    // Unplugging immediately releases caffeinate.
    notify(false);
    expect(ac.active).toBe(false);
    expect(spawned[0]?.killed).toBe(true);

    // Plugging back in spawns again, and stop() kills both watcher and caffeinate with 0 fallback polls.
    notify(true);
    expect(ac.active).toBe(true);
    expect(spawned).toHaveLength(2);

    ac.stop();
    expect(ac.active).toBe(false);
    expect(spawned[1]?.killed).toBe(true);
    expect(watcherKilled).toBe(1);
    expect(readPowerCalls).toBe(0);
  });

  test("falls back to readPower polling when watcher exits unexpectedly or returns null", async () => {
    let readPowerCalls = 0;
    let emitExit: (() => void) | null = null;
    let caffeinateSpawns = 0;

    const ac = new AcCaffeinate({
      platform: "darwin",
      allowed: true,
      readPower: async () => {
        readPowerCalls++;
        return true;
      },
      watchPower: (_onChange, onExit) => {
        emitExit = onExit;
        return { kill: () => true };
      },
      spawn: () => {
        caffeinateSpawns++;
        return { kill: () => true };
      },
      pollMs: 60_000,
      watchReadyMs: 60_000,
    });

    ac.setEnabled(true);
    expect(readPowerCalls).toBe(0);

    // Unexpected watcher exit triggers immediate fallback poll.
    const triggerExit = emitExit as (() => void) | null;
    if (!triggerExit) throw new Error("expected exit callback");
    triggerExit();
    await ac.checkNow();
    expect(readPowerCalls).toBeGreaterThanOrEqual(1);
    expect(caffeinateSpawns).toBe(1);
    expect(ac.active).toBe(true);
    ac.stop();

    // Null watcher also falls back immediately.
    let fallbackReads = 0;
    const acNull = new AcCaffeinate({
      platform: "darwin",
      allowed: true,
      readPower: async () => {
        fallbackReads++;
        return false;
      },
      watchPower: () => null,
      spawn: () => ({ kill: () => true }),
      pollMs: 60_000,
    });
    acNull.setEnabled(true);
    await acNull.checkNow();
    expect(fallbackReads).toBeGreaterThanOrEqual(1);
    acNull.stop();
  });

  test("falls back to polling if silent watcher emits no initial power source before watchReadyMs", async () => {
    let readPowerCalls = 0;
    let watcherKilled = 0;

    const ac = new AcCaffeinate({
      platform: "darwin",
      allowed: true,
      readPower: async () => {
        readPowerCalls++;
        return true;
      },
      watchPower: () => ({
        kill() {
          watcherKilled++;
          return true;
        },
      }),
      spawn: () => ({ kill: () => true }),
      pollMs: 60_000,
      watchReadyMs: 25,
    });

    ac.setEnabled(true);
    await Bun.sleep(60);
    expect(watcherKilled).toBe(1);
    expect(readPowerCalls).toBeGreaterThanOrEqual(1);
    expect(ac.active).toBe(true);
    ac.stop();
  });
});

describe("pairing.ts immediate first poll for issued codes", () => {
  const SERVER = "https://agentes.test";
  const GRANT = { token: "agm_1", machineId: "m1", name: "Box", org: { id: "o1", name: "Acme" } };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  test("redeemIssuedCode skips initial 2000ms sleep but still sleeps on transient retry", async () => {
    let attempt = 0;
    const sleeps: number[] = [];
    const fetch: FetchFn = async () => {
      attempt++;
      if (attempt === 1) return json(503, {});
      return json(200, GRANT);
    };

    const grant = await redeemIssuedCode(SERVER, "issued_code_0123456789abcdef", {
      fetch,
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(grant).toEqual(GRANT);
    expect(attempt).toBe(2);
    // Attempt 1 had 0 sleep; retry before attempt 2 slept 2000ms.
    expect(sleeps).toEqual([2000]);
  });

  test("pollDeviceToken preserves default sleep-before-poll for OAuth device flow", async () => {
    const sleeps: number[] = [];
    const grant = await pollDeviceToken(
      SERVER,
      { deviceCode: "dc", userCode: "ABC123", verificationUrl: "https://x.test", expiresIn: 600, interval: 3 },
      {
        fetch: async () => json(200, GRANT),
        sleep: async (ms) => void sleeps.push(ms),
      },
    );
    expect(grant).toEqual(GRANT);
    expect(sleeps).toEqual([3000]);
  });

  test("redeemIssuedCode honors already-aborted signal before making any fetch", async () => {
    const ac = new AbortController();
    ac.abort();
    let fetchCalls = 0;
    await expect(
      redeemIssuedCode(SERVER, "issued_code_0123456789abcdef", {
        signal: ac.signal,
        fetch: async () => {
          fetchCalls++;
          return json(200, GRANT);
        },
      }),
    ).rejects.toThrow(PairingError);
    expect(fetchCalls).toBe(0);
  });
});

describe("start.js.txt hoisted formatters and hidden-tab pause", () => {
  const startJs = readFileSync(path.join(RUNNER_DIR, "assets/start/start.js.txt"), "utf8");

  function runStartPage(initialHidden: boolean) {
    const writes: Record<string, number> = {};
    const elements: Record<string, { textContent: string; hidden: boolean; src: string }> = {};
    const makeEl = (id: string) => {
      let text =
        id === "data"
          ? JSON.stringify({
              name: "Ada",
              locale: "en",
              words: { title: "New Tab", eyebrow: "AGENT", exitIp: "Exit IP", hint: "Visible IP", tip: "Type URL" },
              egress: { ip: "1.2.3.4" },
              flag: "data:image/svg+xml,<svg/>",
            })
          : "";
      let hidden = false;
      let src = "";
      return {
        get textContent() {
          return text;
        },
        set textContent(v: string) {
          writes[`${id}.textContent`] = (writes[`${id}.textContent`] ?? 0) + 1;
          text = v;
        },
        get hidden() {
          return hidden;
        },
        set hidden(v: boolean) {
          writes[`${id}.hidden`] = (writes[`${id}.hidden`] ?? 0) + 1;
          hidden = v;
        },
        get src() {
          return src;
        },
        set src(v: string) {
          writes[`${id}.src`] = (writes[`${id}.src`] ?? 0) + 1;
          src = v;
        },
      };
    };
    for (const id of [
      "data",
      "eyebrow",
      "name",
      "clock",
      "date",
      "egress",
      "address",
      "hint",
      "flag",
      "globe",
      "tip",
    ]) {
      elements[id] = makeEl(id);
    }

    let hidden = initialHidden;
    let reloads = 0;
    const listeners: Record<string, (() => void)[]> = {};
    const document = {
      documentElement: { lang: "" },
      title: "",
      get hidden() {
        return hidden;
      },
      getElementById: (id: string) => elements[id],
      addEventListener: (event: string, fn: () => void) => {
        const list = listeners[event] ?? [];
        list.push(fn);
        listeners[event] = list;
      },
    };
    const location = { reload: () => void reloads++ };

    let nextTimerId = 1;
    const activeTimers = new Map<number, () => void>();
    let scheduledCount = 0;
    const setTimeoutMock = (fn: () => void, _ms: number) => {
      scheduledCount++;
      const id = nextTimerId++;
      activeTimers.set(id, fn);
      return id;
    };
    const clearTimeoutMock = (id: number) => {
      activeTimers.delete(id);
    };

    let dtfConstructs = 0;
    const RealDTF = Intl.DateTimeFormat;
    const TrackedDTF = new Proxy(RealDTF, {
      construct(target, args, newTarget) {
        dtfConstructs++;
        return Reflect.construct(target, args, newTarget);
      },
      apply(target, thisArg, args) {
        dtfConstructs++;
        return Reflect.apply(target, thisArg, args);
      },
    });
    const IntlMock = { DateTimeFormat: TrackedDTF };

    const runner = new Function("document", "location", "setTimeout", "clearTimeout", "Intl", startJs);
    runner(document, location, setTimeoutMock, clearTimeoutMock, IntlMock);

    return {
      writes,
      elements,
      get scheduledCount() {
        return scheduledCount;
      },
      get activeTimerCount() {
        return activeTimers.size;
      },
      get dtfConstructs() {
        return dtfConstructs;
      },
      get reloads() {
        return reloads;
      },
      fireNextTimer() {
        const entry = activeTimers.entries().next().value;
        if (!entry) return false;
        activeTimers.delete(entry[0]);
        entry[1]();
        return true;
      },
      setHidden(next: boolean) {
        hidden = next;
        for (const fn of listeners.visibilitychange ?? []) fn();
      },
    };
  }

  test("hoists Intl.DateTimeFormat and static DOM writes out of tick()", () => {
    const h = runStartPage(false);
    const bootConstructs = h.dtfConstructs;
    expect(bootConstructs).toBeGreaterThanOrEqual(2);
    expect(h.writes["name.textContent"]).toBe(1);
    expect(h.writes["address.textContent"]).toBe(1);
    expect(h.writes["clock.textContent"]).toBe(1);
    expect(h.writes["date.textContent"]).toBe(1);
    expect(h.activeTimerCount).toBe(1);

    // Run 10 ticks while visible: 0 new Intl.DateTimeFormat allocations, 0 static DOM writes.
    for (let i = 0; i < 10; i++) expect(h.fireNextTimer()).toBe(true);
    expect(h.dtfConstructs).toBe(bootConstructs);
    expect(h.writes["name.textContent"]).toBe(1);
    expect(h.writes["address.textContent"]).toBe(1);
    expect(h.writes["flag.src"]).toBe(1);
    expect(h.writes["clock.textContent"]).toBe(11);
    expect(h.writes["date.textContent"]).toBe(11);

    // Transition to hidden cancels active timer; becoming visible triggers reload.
    h.setHidden(true);
    expect(h.activeTimerCount).toBe(0);
    expect(h.fireNextTimer()).toBe(false);
    h.setHidden(false);
    expect(h.reloads).toBe(1);
  });

  test("schedules 0 timers when booted in a hidden background tab", () => {
    const h = runStartPage(true);
    expect(h.writes["clock.textContent"]).toBe(1);
    expect(h.scheduledCount).toBe(0);
    expect(h.activeTimerCount).toBe(0);
  });
});

describe("mac-automation.ts defaultExec abort, SIGKILL escalation and chunk decode", () => {
  test("short-circuits immediately when signal is already aborted without spawning", async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await defaultExec("/nonexistent/binary-that-must-not-be-spawned", [], {
      timeoutMs: 5_000,
      signal: ac.signal,
    });
    expect(res).toEqual({ exitCode: 1, stdout: "", stderr: "Aborted", timedOut: false });
  });

  test("decodes single-chunk stdout cleanly and escalates SIGTERM to SIGKILL on wedged child", async () => {
    const ok = await defaultExec("/bin/sh", ["-c", "printf hello"], { timeoutMs: 5_000 });
    expect(ok).toEqual({ exitCode: 0, stdout: "hello", stderr: "", timedOut: false });

    const hung = await defaultExec("/bin/sh", ["-c", 'trap "" TERM; while true; do sleep 1; done'], {
      timeoutMs: 60,
      sigkillGraceMs: 60,
    });
    expect(hung.timedOut).toBe(true);
    expect(hung.exitCode).toBe(124);
  });
});

describe("calibrate/ minified JSONs, batched painel.html and nucleo.c", () => {
  const calDir = path.join(RUNNER_DIR, "calibrate");

  test("calibrate/dados/*.json are minified valid JSON with expected keys", () => {
    for (const file of ["areas.json", "calibracao.json", "referencias.json"]) {
      const raw = readFileSync(path.join(calDir, "dados", file), "utf8");
      expect(raw.includes("\n")).toBe(false);
      expect(() => JSON.parse(raw)).not.toThrow();
    }
    const areas = JSON.parse(readFileSync(path.join(calDir, "dados/areas.json"), "utf8")) as {
      areas: { id: string }[];
    };
    expect(areas.areas.map((a) => a.id)).toEqual([
      "video",
      "design",
      "audio",
      "texto",
      "codigo",
      "ia_local",
      "pesquisa",
    ]);
  });

  test("painel.html batches rotular() into 1 layout reflow and caches mostrarDica on repeated pointermove", () => {
    const html = readFileSync(path.join(calDir, "modelo/painel.html"), "utf8");
    expect(html).toContain("__MODO__");
    expect(html).toContain("__DADOS__");

    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    const script = scriptMatch?.[1];
    if (!script) throw new Error("expected inline script in painel.html");
    expect(() => new Function(script)).not.toThrow();

    // Extract rotular() body and verify Write-all -> Read-all -> Write-hides produces 1 reflow for 5 segments.
    const rotularFn = extractFunction(script, "rotular");
    let dirty = false;
    let reflows = 0;
    const makeSeg = (v: number, scrollW: number, clientW: number) => {
      let text = "";
      const rotuloLast = { textContent: "" };
      return {
        _parte: { v, nome: `P${v}`, rotulo: { lastChild: rotuloLast } },
        get textContent() {
          return text;
        },
        set textContent(val: string) {
          text = val;
          dirty = true;
        },
        get scrollWidth() {
          if (dirty) {
            reflows++;
            dirty = false;
          }
          return scrollW;
        },
        get clientWidth() {
          if (dirty) {
            reflows++;
            dirty = false;
          }
          return clientW;
        },
      };
    };
    const barra = {
      children: [makeSeg(10, 20, 80), makeSeg(5, 45, 40), makeSeg(3, 25, 25), makeSeg(8, 22, 60), makeSeg(2, 30, 18)],
    };
    const runRotular = new Function("barra", "num", `${rotularFn}; rotular();`);
    runRotular(barra, (v: number) => String(v));
    expect(reflows).toBe(1);
    expect(barra.children[0]?.textContent).toBe("10");
    expect(barra.children[1]?.textContent).toBe("");
    expect(barra.children[1]?._parte.rotulo.lastChild.textContent).toBe("P5 5 GiB");
    expect(barra.children[3]?.textContent).toBe("8");

    // Extract mostrarDica/esconderDica and verify DOM rebuild + size reads happen once across 20 pointermoves.
    const dicaVarIdx = script.indexOf("var dicaAlvo");
    const mostrarFn = extractFunction(script, "mostrarDica");
    const esconderFn = extractFunction(script, "esconderDica");
    const dicaDecl = script.slice(dicaVarIdx, script.indexOf("\n", dicaVarIdx));
    let domRebuilds = 0;
    let sizeReads = 0;
    let rectReads = 0;
    const dica = {
      style: { display: "none", left: "", top: "" },
      set textContent(_v: string) {
        domRebuilds++;
      },
      appendChild() {},
      get offsetWidth() {
        sizeReads++;
        return 120;
      },
      get offsetHeight() {
        sizeReads++;
        return 40;
      },
    };
    const alvoA = {
      getBoundingClientRect() {
        rectReads++;
        return { left: 10, top: 10, width: 100, bottom: 30 };
      },
    };
    const alvoB = {
      getBoundingClientRect() {
        rectReads++;
        return { left: 50, top: 50, width: 100, bottom: 70 };
      },
    };
    const win = { innerWidth: 1000, innerHeight: 800 };
    const elStub = (tag: string, props?: Record<string, unknown>) => ({ tag, props });
    const fns = new Function(
      "dica",
      "el",
      "window",
      `${dicaDecl}\n${mostrarFn}\n${esconderFn}\nreturn { mostrarDica, esconderDica };`,
    )(dica, elStub, win) as {
      mostrarDica: (alvo: unknown, titulo: string, linhas: string[], ev?: { clientX: number; clientY: number }) => void;
      esconderDica: () => void;
    };

    for (let i = 0; i < 20; i++) {
      fns.mostrarDica(alvoA, "4.2 GiB", ["Programas"], { clientX: 100 + i, clientY: 100 + i });
    }
    expect(domRebuilds).toBe(1);
    expect(sizeReads).toBe(2); // 1x offsetWidth + 1x offsetHeight
    expect(rectReads).toBe(0);
    expect(dica.style.left).toBe("133px");

    // Changing title or hiding invalidates cache.
    fns.mostrarDica(alvoA, "8.0 GiB", ["Sistema"], { clientX: 200, clientY: 200 });
    expect(domRebuilds).toBe(2);
    fns.esconderDica();
    fns.mostrarDica(alvoB, "8.0 GiB", ["Sistema"], { clientX: 220, clientY: 220 });
    expect(domRebuilds).toBe(3);
  });

  test("nucleo.c uses atomic ready barrier + cpu yield + reused sustained thread pool", () => {
    const c = readFileSync(path.join(calDir, "scripts/nucleo.c"), "utf8");
    expect(c).toContain("esperar_prontos");
    expect(c).toContain("__builtin_arm_yield()");
    expect(c).toContain("sched_yield()");
    expect(c).toContain("fio_sustentado");
    expect(c).not.toContain("dormir(0.02)");
  });
});

describe("deploy container, Caddy and systemd wins", () => {
  test("deploy/apps-domain/Caddyfile.example enables zstd+gzip compression", () => {
    const caddy = readFileSync(path.join(REPO_ROOT, "deploy/apps-domain/Caddyfile.example"), "utf8");
    expect(caddy).toMatch(/\*\.example\.net \{[\s\S]*encode zstd gzip[\s\S]*reverse_proxy/);
  });

  test("deploy/backup/Dockerfile is a client-only 2-stage Alpine image preserving pinned PG 18.6", () => {
    const df = readFileSync(path.join(REPO_ROOT, "deploy/backup/Dockerfile"), "utf8");
    expect(df).toContain(
      "FROM postgres:18.6-alpine3.24@sha256:77f585114c32fbca283dc835b0596f4e52b51b4c6662d7810b2f4084f60a1873 AS pg",
    );
    expect(df).toContain("FROM alpine:3.24");
    expect(df).toContain(
      "COPY --from=pg /usr/local/bin/pg_dump /usr/local/bin/pg_restore /usr/local/bin/psql /usr/local/bin/",
    );
    expect(df).toContain("COPY --from=pg /usr/local/lib/libpq.so* /usr/local/lib/");
    expect(df).toContain("COPY --chmod=755 backup.sh restore.sh /usr/local/bin/");
    expect(df).toContain("USER postgres");
    expect(df).toContain('ENTRYPOINT ["/usr/local/bin/backup.sh"]');
  });

  test("deploy/meeting-egress pins oven/bun:1.4.4-alpine, pre-bundles with --smol, and handles SIGINT/SIGTERM", () => {
    const df = readFileSync(path.join(REPO_ROOT, "deploy/meeting-egress/Dockerfile"), "utf8");
    expect(df).toContain("FROM --platform=$BUILDPLATFORM oven/bun:1.4.4-alpine AS build");
    expect(df).toContain("FROM oven/bun:1.4.4-alpine");
    expect(df).toContain("bun build server.ts --target=bun --minify --outfile server.js");
    expect(df).toContain('CMD ["bun", "--smol", "server.js"]');

    const server = readFileSync(path.join(REPO_ROOT, "deploy/meeting-egress/server.ts"), "utf8");
    expect(server).toContain('process.on("SIGTERM", shutdown)');
    expect(server).toContain('process.on("SIGINT", shutdown)');
  });

  test("deploy/swas/caddy/compose.yml enforces log rotation, GOMEMLIMIT and memory cap", () => {
    const parsed = Bun.YAML.parse(readFileSync(path.join(REPO_ROOT, "deploy/swas/caddy/compose.yml"), "utf8")) as {
      services: {
        caddy: {
          environment?: Record<string, string>;
          mem_limit?: string;
          memswap_limit?: string;
          logging?: { driver?: string; options?: Record<string, string> };
        };
      };
    };
    const caddy = parsed.services.caddy;
    expect(caddy.environment?.GOMEMLIMIT).toBe("192MiB");
    expect(caddy.mem_limit).toBe("256m");
    expect(caddy.memswap_limit).toBe("256m");
    expect(caddy.logging).toEqual({
      driver: "json-file",
      options: { "max-size": "10m", "max-file": "3" },
    });
  });

  test("deploy/swas/systemd/doug-atualizar-clientes.service throttles disk I/O priority", () => {
    const unit = readFileSync(path.join(REPO_ROOT, "deploy/swas/systemd/doug-atualizar-clientes.service"), "utf8");
    expect(unit).toContain("Nice=10");
    expect(unit).toContain("IOSchedulingClass=best-effort");
    expect(unit).toContain("IOSchedulingPriority=7");
  });
});
