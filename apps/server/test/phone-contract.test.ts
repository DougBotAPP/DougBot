import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createHttpApi } from "@dougbot/client/api/http-client";
import { type Browser, browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

/**
 * The phone app's own requests for "Nova sessão" and for asking the Doug to call, against the server's routes: the
 * phone calls them through `@dougbot/client`'s `api.sessions` and `api.phoneCalls` (the web's client), and this runs
 * those exact calls on `createApp`. The routes come with the web's change (docs/adr/doug-0056-conversation-sessions.md,
 * `routes/app/sessions-calls.ts`); on a tree without them there is nothing to check yet, and the phone takes its
 * older-server way (doug-0057 §6).
 */
const routes = existsSync(join(import.meta.dir, "../src/routes/app/sessions-calls.ts"));

let t: TestServer | undefined;
afterEach(() => t?.close());

/** The shared client, every request going into the test server with the signed-in person's cookie. */
function phoneApi(b: Browser) {
  return createHttpApi({
    fetch: async (url, init) => {
      const at = new URL(String(url), "http://phone.test");
      const headers = Object.fromEntries(
        new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).entries(),
      );
      return b(`${at.pathname}${at.search}`, {
        method: init?.method ?? "GET",
        headers,
        ...(init?.body !== undefined && init?.body !== null ? { body: init.body as RequestInit["body"] } : {}),
      });
    },
  });
}

test.skipIf(!routes)("the phone's session calls: list, the pencil, read and reopen the first", async () => {
  t = await createTestServer();
  const b = browser(t);
  await signUp(b, "ana@acme.test");
  const { orgId, agentId } = await seedOrg(b);
  const api = phoneApi(b);
  const { channelId } = await api.dms.open(orgId, { agentId });
  if (!api.sessions) throw new Error("the shared client has no sessions");
  expect((await api.sessions.list(orgId, channelId)).sessions).toEqual([]);
  await api.chat.post(orgId, channelId, { body: "Primeira conversa", clientId: "c-1" });
  await new Promise((r) => setTimeout(r, 15));
  const started = await api.sessions.start(orgId, channelId);
  expect(started.session?.current).toBe(true);
  const { sessions } = await api.sessions.list(orgId, channelId);
  expect(sessions.map((s) => [s.id === null, s.current])).toEqual([
    [false, true],
    [true, false],
  ]);
  const first = await api.sessions.messages(orgId, channelId, "first");
  expect(first.messages.map((m) => m.body)).toEqual(["Primeira conversa"]);
  expect((await api.sessions.reopen(orgId, channelId, "first")).session?.current).toBe(true);
});

test.skipIf(!routes)(
  "the phone's call requests: readiness, my number, and the server's refusal as a code",
  async () => {
    t = await createTestServer();
    const b = browser(t);
    await signUp(b, "ana@acme.test");
    const { orgId } = await seedOrg(b);
    const api = phoneApi(b);
    if (!api.phoneCalls) throw new Error("the shared client has no phone calls");
    expect(await api.phoneCalls.ready(orgId)).toEqual({ state: "no_line", canSetUp: true, myNumber: null });
    expect(await api.phoneCalls.saveMyNumber("+55 11 99999-0101")).toEqual({ number: "+5511999990101" });
    expect(await api.phoneCalls.myNumber()).toEqual({ number: "+5511999990101" });
    // The sheet's "Me ligue" with no line: the server's own code, which the phone says in lay words.
    const refused = await api.phoneCalls.request(orgId, { target: "me", to: null, about: null }).catch((e) => e);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as { code?: string }).code).toBe("phone.no_line");
  },
);
