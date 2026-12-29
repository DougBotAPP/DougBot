import { describe, expect, test } from "bun:test";
import { dockerFreeMb, probeApp, probeAppViaHttp, publishedLoopbackUrl, resolveAppProbeTarget } from "../src/cli";

describe("setup wizard fast paths", () => {
  test("dockerFreeMb on Linux reads DockerRootDir via statfsSync in <10ms without running docker:cli", async () => {
    const calls: string[][] = [];
    const fakeExec = async (_cmd: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "info") return { code: 0, stdout: "/var/lib/docker\n", stderr: "" };
      throw new Error(`unexpected docker command: ${args.join(" ")}`);
    };
    const fakeStatfs = (target: string) => {
      expect(target).toBe("/var/lib/docker");
      return { bavail: 4096 * 1024, bsize: 4096 }; // 16384 MiB
    };

    const t0 = performance.now();
    const free = await dockerFreeMb(["docker:27-cli"], {
      platform: "linux",
      exec: fakeExec,
      statfs: fakeStatfs,
    });
    const elapsedMs = performance.now() - t0;

    expect(free).toBe(16384);
    expect(elapsedMs).toBeLessThan(10);
    expect(calls).toEqual([["info", "--format", "{{.DockerRootDir}}"]]);
    expect(calls.some((c) => c[0] === "run")).toBe(false);
  });

  test("dockerFreeMb falls back to /var/lib/docker on info failure, and to docker:cli on statfs error or macOS", async () => {
    // 1. docker info fails -> falls back to /var/lib/docker via statfsSync
    let statfsPath = "";
    const fromDefault = await dockerFreeMb(["docker:27-cli"], {
      platform: "linux",
      exec: async () => ({ code: 1, stdout: "", stderr: "cannot inspect" }),
      statfs: (p: string) => {
        statfsPath = p;
        return { bavail: 2048 * 1024, bsize: 4096 }; // 8192 MiB
      },
    });
    expect(statfsPath).toBe("/var/lib/docker");
    expect(fromDefault).toBe(8192);

    // 2. statfsSync throws EACCES on Linux -> falls back to docker:cli container df
    const fallbackCalls: string[][] = [];
    const dfOutput =
      "Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 10485760 1048576 9437184 10% /\n";
    const fromContainer = await dockerFreeMb(["docker:27-cli"], {
      platform: "linux",
      exec: async (_cmd, args) => {
        fallbackCalls.push(args);
        if (args[0] === "info") return { code: 0, stdout: "/var/lib/docker\n", stderr: "" };
        return { code: 0, stdout: dfOutput, stderr: "" };
      },
      statfs: () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
    });
    expect(fromContainer).toBe(Math.floor(9437184 / 1024));
    expect(fallbackCalls.some((c) => c[0] === "run" && c.includes("docker:27-cli"))).toBe(true);

    // 3. macOS skips statfsSync and uses docker:cli container df directly
    let statfsCalled = false;
    const macCalls: string[][] = [];
    const onMac = await dockerFreeMb(["docker:27-cli"], {
      platform: "darwin",
      exec: async (_cmd, args) => {
        macCalls.push(args);
        return { code: 0, stdout: dfOutput, stderr: "" };
      },
      statfs: () => {
        statfsCalled = true;
        return { bavail: 0, bsize: 4096 };
      },
    });
    expect(statfsCalled).toBe(false);
    expect(onMac).toBe(Math.floor(9437184 / 1024));
    expect(macCalls.map((c) => c[0])).toEqual(["run"]);
  });

  test("publishedLoopbackUrl parses published loopback bindings and ignores unpublished or external bindings", () => {
    expect(publishedLoopbackUrl("127.0.0.1:3000\n")).toBe("http://127.0.0.1:3000");
    expect(publishedLoopbackUrl("0.0.0.0:3022\n[::]:3022\n")).toBe("http://127.0.0.1:3022");
    expect(publishedLoopbackUrl("[::1]:3080\n")).toBe("http://127.0.0.1:3080");
    expect(publishedLoopbackUrl("10.0.0.5:3000\n")).toBeNull();
    expect(publishedLoopbackUrl("")).toBeNull();
  });

  test("resolveAppProbeTarget + probeApp uses direct loopback fetch (0 docker execs) or cached docker exec (0 compose parses)", async () => {
    // Case A: published loopback port -> 0 docker spawns during polling
    const resolveCalls: string[][] = [];
    const targetWithPort = await resolveAppProbeTarget(
      async (_cmd, args) => {
        resolveCalls.push(args);
        if (args[0] === "compose" && args[1] === "ps") return { code: 0, stdout: "cid-app-1\n", stderr: "" };
        if (args[0] === "port") return { code: 0, stdout: "127.0.0.1:3022\n", stderr: "" };
        return { code: 1, stdout: "", stderr: "" };
      },
      "dougbot",
      "",
    );
    expect(targetWithPort).toEqual({ containerId: "cid-app-1", httpUrl: "http://127.0.0.1:3022" });
    expect(resolveCalls).toHaveLength(2);

    const fetched: string[] = [];
    let pollDockerCalls = 0;
    const fakeFetch = async (url: string | URL | Request) => {
      const s = String(url);
      fetched.push(s);
      if (s.endsWith("/api/health")) return new Response(JSON.stringify({ status: "ok", version: "2.0.0" }));
      if (s.endsWith("/api/app/auth-config")) return new Response(JSON.stringify({ firstRun: false }));
      if (s.endsWith("/api/instance")) {
        return new Response(
          JSON.stringify({
            ownerClaim: true,
            url: "https://team.example.net",
            publicTunnel: { status: "ready" },
            houseTexts: { state: "ready" },
          }),
        );
      }
      return new Response("{}", { status: 404 });
    };

    for (let i = 0; i < 5; i++) {
      const app = await probeApp(targetWithPort, {
        exec: async () => {
          pollDockerCalls++;
          return { code: 1, stdout: "", stderr: "" };
        },
        fetch: fakeFetch,
      });
      expect(app).toEqual({
        health: { status: "ok", version: "2.0.0" },
        firstRun: true,
        ownerClaim: true,
        url: "https://team.example.net",
        publicTunnel: { status: "ready" },
        dougTeam: undefined,
        house: "ready",
      });
    }
    expect(pollDockerCalls).toBe(0);
    expect(fetched).toHaveLength(15);

    // Case B: no published host port -> cached containerId uses `docker exec <cid>` (0 `docker compose` YAML parses)
    const targetNoPort = await resolveAppProbeTarget(
      async (_cmd, args) => {
        if (args[0] === "compose" && args[1] === "ps") return { code: 0, stdout: "cid-app-2\n", stderr: "" };
        return { code: 1, stdout: "", stderr: "" };
      },
      "dougbot",
      "",
    );
    expect(targetNoPort).toEqual({ containerId: "cid-app-2", httpUrl: null });

    const execCalls: string[][] = [];
    for (let i = 0; i < 5; i++) {
      const app = await probeApp(targetNoPort, {
        exec: async (_cmd, args) => {
          execCalls.push(args);
          return { code: 0, stdout: JSON.stringify({ health: { status: "ok" }, firstRun: false }), stderr: "" };
        },
      });
      expect(app?.health.status).toBe("ok");
    }
    expect(execCalls).toHaveLength(5);
    expect(execCalls.every((c) => c[0] === "exec" && c[1] === "cid-app-2")).toBe(true);
    expect(execCalls.some((c) => c[0] === "compose")).toBe(false);

    // probeAppViaHttp returns null on invalid health payload (such as bare "{}" responses).
    expect(await probeAppViaHttp("http://127.0.0.1:3022", async () => new Response("{}"))).toBeNull();
  });
});
