import { afterEach, expect, test } from "bun:test";
import { createTestServer } from "./harness";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

// docs/adr/doug-0154-start-here.md: the apps say that agents stop while the computer sleeps only where it is true.
test("the instance says whether this server runs inside a person's computer", async () => {
  const native = await createTestServer({ personalComputer: true });
  cleanup.push(() => native.close());
  expect(await (await native.app.request("/api/instance")).json()).toMatchObject({ personalComputer: true });
  const server = await createTestServer();
  cleanup.push(() => server.close());
  expect(await (await server.app.request("/api/instance")).json()).toMatchObject({ personalComputer: false });
}, 30_000);

test("native mode is a person's computer: the boot passes what answers only its own loopback names", async () => {
  const start = await Bun.file(new URL("../src/start.ts", import.meta.url).pathname).text();
  expect(start).toContain("personalComputer: ownHostsOnly,");
  const native = await Bun.file(new URL("../src/native.ts", import.meta.url).pathname).text();
  expect(native).toContain("ownHostsOnly: true");
});
