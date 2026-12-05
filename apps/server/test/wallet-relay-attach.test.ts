import { afterEach, expect, test } from "bun:test";
import { createRelayVoiceClient, type RelayVoice } from "@dougbot/engine";
import { WALLET_RELAY_BASE, walletRelayVoiceSockets } from "../src/routes/wallet-relay/voice";
import { createWalletRelayPair, type WalletRelayPair } from "./wallet-relay-harness";

// GPT-Live's sideband at the wallet relay runs only on the replica that created the session
// (docs/adr/doug-0135-doug-wallet.md §8.3): an attach that lands on another replica, or after a restart, is answered
// `no_sideband`, and the installation goes on without it (its call is never ended by a refused attach).

let pair: WalletRelayPair | null = null;
afterEach(async () => {
  await pair?.close();
  pair = null;
});

const ORG = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";

test("an attach for a session this replica doesn't hold is no_sideband, never an upgrade", async () => {
  pair = await createWalletRelayPair();
  const { relay, installation } = pair;
  // This replica holds no GPT-Live session at all (another one created it).
  const voice = { gptLiveAttachable: () => false } as unknown as RelayVoice;
  const sockets = walletRelayVoiceSockets({
    db: relay.db,
    config: relay.config,
    charges: relay.charges,
    media: relay.media,
    wallet: relay.wallet,
    rateLimiter: relay.rateLimiter,
    services: { voice },
  });
  const where = await installation.client.socket("voice/gpt-live/sessions/sess_elsewhere/attach", { org: ORG });
  const path = `${WALLET_RELAY_BASE}/voice/gpt-live/sessions/sess_elsewhere/attach`;
  expect(sockets.matches(path)).toBe(true);
  let upgraded = false;
  const server = {
    upgrade: () => {
      upgraded = true;
      return true;
    },
  } as unknown as Bun.Server<never>;
  const res = await sockets.upgrade(new Request(`https://relay.example${path}`, { headers: where.headers }), server);
  expect(upgraded).toBe(false);
  if (!res) throw new Error("upgraded");
  expect(res.status).toBe(404);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe("no_sideband");
});

test("the installation reads a refused attach as no sideband: it closes, nothing throws", async () => {
  pair = await createWalletRelayPair();
  const voices = createRelayVoiceClient(pair.installation.client, (_url, _headers, on) => {
    // The relay refused the upgrade: the socket closes without ever opening.
    queueMicrotask(() => on.close());
    return { send() {}, close() {} };
  });
  let closed = false;
  const socket = voices.attachGptLive(ORG, "sess_elsewhere", {
    message() {},
    close() {
      closed = true;
    },
  });
  // Frames sent meanwhile go nowhere and throw nothing.
  socket.send(JSON.stringify({ type: "session.close" }));
  for (let i = 0; i < 20 && !closed; i++) await Bun.sleep(5);
  expect(closed).toBe(true);
});
