import { afterEach, describe, expect, test } from "bun:test";
import {
  type AgentMailRelayCredentials,
  type AgentMailRelayIdentity,
  type AgentMailRelayInfo,
  createAgentMailRelayClient,
  createAgentMailRelaySender,
  MailError,
  splitFromLine,
} from "../src";
import { type RelaySim, startRelaySim } from "./agent-mail-relay-sim";

/**
 * The mail relay's client against a relay on a local port (`startRelaySim`): what a 401 does to this installation's
 * identity at the relay.
 */

/** The `instance_agent_mail_relay` row as one store several processes share, with what was done to it. */
function memoryCredentials() {
  let row: (AgentMailRelayIdentity & { info: AgentMailRelayInfo | null }) | null = null;
  const calls: string[] = [];
  const store: AgentMailRelayCredentials & { calls: string[]; row: () => typeof row } = {
    calls,
    row: () => row,
    async get() {
      return row ? { ...row } : null;
    },
    async save(identity) {
      calls.push(`save ${identity.instanceId}`);
      row = { ...identity, info: null };
    },
    async saveInfo(info) {
      if (row) row = { ...row, info };
    },
    async clear() {
      calls.push("clear");
      row = null;
    },
  };
  return store;
}

let sim: RelaySim | null = null;
afterEach(() => {
  sim?.stop();
  sim = null;
});

function clientOf(relay: RelaySim, credentials: AgentMailRelayCredentials, seen: string[] = []) {
  return createAgentMailRelayClient({
    url: relay.url,
    credentials,
    publicUrl: "http://127.0.0.1:3000",
    version: "test",
    timeoutMs: 2_000,
    onRegistered: (identity, previous) => seen.push(`${previous?.instanceId ?? "-"} -> ${identity.instanceId}`),
  });
}

describe("a 401 from the relay", () => {
  test("one that doesn't come back keeps the identity the addresses are held under", async () => {
    sim = startRelaySim();
    const credentials = memoryCredentials();
    const client = clientOf(sim, credentials);
    await client.info();
    const first = credentials.row()?.instanceId;
    expect(sim.registrations).toHaveLength(1);

    sim.failAuth = 1;
    expect(await client.info()).toEqual({ domain: sim.domain, sends: true });
    expect(sim.registrations).toHaveLength(1);
    expect(credentials.row()?.instanceId).toBe(first ?? "?");
    expect(credentials.calls).not.toContain("clear");
  });

  test("one the relay repeats registers again, saying the old id, and the old identity stays until the new is saved", async () => {
    sim = startRelaySim();
    const credentials = memoryCredentials();
    const seen: string[] = [];
    const client = clientOf(sim, credentials, seen);
    await client.info();
    const old = credentials.row()?.instanceId ?? "";

    // The relay forgot this installation: every call with the old identity is a 401.
    sim.installations.delete(old);
    expect(await client.info()).toEqual({ domain: sim.domain, sends: true });
    expect(sim.registrations).toHaveLength(2);
    expect(sim.registrations[1]).toMatchObject({ previousInstanceId: old });
    const now = credentials.row()?.instanceId ?? "";
    expect(now).not.toBe(old);
    // Never cleared: the store went straight from the old identity to the new one.
    expect(credentials.calls).toEqual([`save ${old}`, `save ${now}`]);
    expect(seen).toEqual([`${old} -> ${now}`]);
    // The refused identity was asked twice before registering, then the new one once.
    expect(sim.log.filter((l) => l.startsWith("GET /info"))).toEqual([
      "GET /info",
      "GET /info 401",
      "GET /info 401",
      "GET /info",
    ]);
  });

  test("a registration that fails leaves the old identity in the store", async () => {
    sim = startRelaySim();
    const credentials = memoryCredentials();
    const client = clientOf(sim, credentials);
    await client.info();
    const old = credentials.row()?.instanceId ?? "";
    sim.installations.delete(old);
    const url = sim.url;
    // The relay refuses twice, then is gone before the new registration.
    let calls = 0;
    const flaky = createAgentMailRelayClient({
      url,
      credentials,
      publicUrl: "http://127.0.0.1:3000",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        calls++;
        if (String(input).endsWith("/instances")) throw new TypeError("fetch failed");
        return fetch(input, init);
      }) as typeof fetch,
    });
    expect(await flaky.info().catch((e: Error) => e.name)).toBe("AgentMailRelayUnreachableError");
    expect(calls).toBe(3);
    expect(credentials.row()?.instanceId).toBe(old);
    expect(credentials.calls).not.toContain("clear");
  });

  test("another process that registered again: its identity is read from the store, no third one is made", async () => {
    sim = startRelaySim();
    const credentials = memoryCredentials();
    const server = clientOf(sim, credentials);
    const worker = clientOf(sim, credentials);
    await server.info();
    await worker.info();
    expect(sim.registrations).toHaveLength(1);
    const old = credentials.row()?.instanceId ?? "";

    // The worker finds the identity refused and registers again; the server's process still holds the old one.
    sim.installations.delete(old);
    await worker.info();
    expect(sim.registrations).toHaveLength(2);
    const now = credentials.row()?.instanceId ?? "";

    await server.info();
    expect(sim.registrations).toHaveLength(2);
    expect(credentials.row()?.instanceId).toBe(now);

    // The identity just read from the store has its own second chance too: one 401 on it makes no third one.
    sim.installations.delete(now);
    await worker.info();
    expect(sim.registrations).toHaveLength(3);
    const latest = credentials.row()?.instanceId ?? "";
    sim.failAuth = 2;
    await server.info();
    expect(sim.registrations).toHaveLength(3);
    expect(credentials.row()?.instanceId).toBe(latest);
  });
});

describe("a send the relay refuses or doesn't confirm", () => {
  const message = {
    from: '"Dev" <dev.acme@relay.test>',
    to: ["ana@client.example"],
    subject: "Hello",
    text: "Hi",
    html: "<p>Hi</p>",
    idempotencyKey: "k1",
  };
  async function senderOf(relay: RelaySim) {
    const client = clientOf(relay, memoryCredentials());
    await client.claimAddress({ orgId: "o1", address: "dev.acme@relay.test" });
    return createAgentMailRelaySender(client, () => true);
  }
  const refusalOf = (sent: Promise<unknown>) => sent.then(() => null).catch((e: unknown) => e as MailError);

  test("an installation cut off reads as that, not as a wrong address", async () => {
    sim = startRelaySim();
    const sender = await senderOf(sim);
    sim.blocked = true;
    const cut = await refusalOf(sender.send(message));
    expect(cut).toBeInstanceOf(MailError);
    expect(cut?.message).toContain("This installation is cut off from DougBot's mail relay");
    expect(cut?.retryable).toBe(false);

    sim.blocked = false;
    const other = await refusalOf(sender.send({ ...message, from: "someone.else@relay.test" }));
    expect(other?.message).toContain("this address isn't this server's");
    expect(other?.retryable).toBe(false);
  });

  test("a 200 without an id is never told as sent, and the retry with the same key is one email", async () => {
    sim = startRelaySim();
    const sender = await senderOf(sim);
    for (const answer of [{}, { id: "" }, { id: 7 }, "<html>"]) {
      sim.sendAnswer = answer;
      const unsure = await refusalOf(sender.send(message));
      expect(unsure).toBeInstanceOf(MailError);
      expect(unsure?.message).toContain("didn't confirm the email");
      expect(unsure?.retryable).toBe(true);
    }
    sim.sendAnswer = undefined;
    expect((await sender.send(message)).id).not.toBe(message.idempotencyKey);
    expect(sim.delivered).toHaveLength(1);
  });
});

describe("the From line of an agent's mailbox, as the relay takes it", () => {
  test("the address is the last <…>, and the name keeps nothing the relay refuses", () => {
    expect(splitFromLine('"Dev" <dev.acme@relay.test>')).toEqual({ address: "dev.acme@relay.test", name: "Dev" });
    expect(splitFromLine("dev.acme@relay.test")).toEqual({ address: "dev.acme@relay.test" });
    expect(splitFromLine('"Suporte <Loja>" <suporte.acme@relay.test>')).toEqual({
      address: "suporte.acme@relay.test",
      name: "Suporte Loja",
    });
    expect(splitFromLine("Ana > Bob <ab.acme@relay.test>")).toEqual({
      address: "ab.acme@relay.test",
      name: "Ana  Bob",
    });
    expect(splitFromLine(`"${"x".repeat(150)}" <x.acme@relay.test>`).name).toHaveLength(120);
  });
});
