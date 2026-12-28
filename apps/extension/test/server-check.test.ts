import { afterEach, describe, expect, test } from "bun:test";
import { accessFor, checkServer, findServer, type ServerCheck } from "../src/server-check";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function answer(status: number, body: unknown) {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

describe("is it a DougBot server", () => {
  test("a DougBot server answers with its name, today's or the project's old one", async () => {
    answer(200, { name: "dougbot", version: "x" });
    expect(await checkServer("http://192.168.0.10:3000")).toEqual({ origin: "http://192.168.0.10:3000" });
    answer(200, { name: "agentes.chat" });
    expect(await checkServer("http://192.168.0.10:3000")).toEqual({ origin: "http://192.168.0.10:3000" });
  });
  test("a redirect is saved where it ended, and https never falls to http on a public host", async () => {
    const endsAt = (url: string) => {
      globalThis.fetch = (async () => {
        const res = new Response(JSON.stringify({ name: "dougbot" }));
        Object.defineProperty(res, "url", { value: url });
        return res;
      }) as unknown as typeof fetch;
    };
    endsAt("https://doug.empresa.com/api/instance");
    expect(await checkServer("http://doug.empresa.com")).toEqual({ origin: "https://doug.empresa.com" });
    endsAt("http://doug.empresa.com/api/instance");
    expect(await checkServer("https://doug.empresa.com")).toBe("unreachable");
    endsAt("http://192.168.0.10:3000/api/instance");
    expect(await checkServer("https://192.168.0.10")).toEqual({ origin: "http://192.168.0.10:3000" });
  });
  test("access is asked for the https an http address may send to", () => {
    expect(accessFor(["http://doug.empresa.com"])).toEqual(["http://doug.empresa.com/*", "https://doug.empresa.com/*"]);
  });
  test("another site, a page or an error is not DougBot", async () => {
    answer(200, { name: "something" });
    expect(await checkServer("https://example.com")).toBe("not-dougbot");
    globalThis.fetch = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    expect(await checkServer("https://example.com")).toBe("not-dougbot");
    answer(404, { name: "dougbot" });
    expect(await checkServer("https://example.com")).toBe("not-dougbot");
  });
  test("nobody answering is unreachable", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    expect(await checkServer("http://192.168.0.99:3000")).toBe("unreachable");
  });
});

describe("the typed address's candidates", () => {
  const checks = (map: Record<string, ServerCheck>) => async (origin: string) => map[origin] ?? "unreachable";
  test("the first that answers as DougBot wins: http on the network, https when that is how it runs", async () => {
    const found = await findServer(
      ["http://192.168.0.10:3000", "https://192.168.0.10:3000"],
      checks({ "https://192.168.0.10:3000": { origin: "https://192.168.0.10:3000" } }),
    );
    expect(found).toEqual({ ok: true, origin: "https://192.168.0.10:3000" });
  });
  test("none: says the likeliest host, and that a site answered when one did", async () => {
    expect(await findServer(["http://10.0.0.5", "https://10.0.0.5"], checks({}))).toEqual({
      ok: false,
      why: "unreachable",
      host: "10.0.0.5",
    });
    expect(
      await findServer(["https://example.com", "http://example.com"], checks({ "http://example.com": "not-dougbot" })),
    ).toEqual({ ok: false, why: "not-dougbot", host: "example.com" });
  });

  test("probes candidates concurrently, resolving immediately on a fast winner and aborting hanging probes", async () => {
    const signals = new Map<string, AbortSignal | undefined>();
    const started = performance.now();
    const found = await findServer(
      ["http://10.0.0.9:3000", "https://10.0.0.9:3000"],
      async (origin, signal): Promise<ServerCheck> => {
        signals.set(origin, signal);
        if (origin.startsWith("http:")) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 4000);
            signal?.addEventListener("abort", () => {
              clearTimeout(t);
              resolve();
            });
          });
          return "unreachable";
        }
        await new Promise((r) => setTimeout(r, 10));
        return { origin };
      },
    );
    const elapsed = performance.now() - started;
    expect(found).toEqual({ ok: true, origin: "https://10.0.0.9:3000" });
    expect(elapsed).toBeLessThan(500);
    expect(signals.get("http://10.0.0.9:3000")?.aborted).toBe(true);
  });
});
