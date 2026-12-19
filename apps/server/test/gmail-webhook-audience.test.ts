import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { gmailWebhookAudience, resetGoogleJwksCache, verifyGooglePubSubJwt } from "../src/routes/webhooks";
import { createTestServer, type TestServer } from "./harness";

// With no CONNECTOR_GOOGLE_WEBHOOK_AUDIENCE, the Gmail push took any ID token Google signs, whatever its `aud`.
let t: TestServer | undefined;
beforeEach(() => resetGoogleJwksCache());
afterEach(async () => {
  resetGoogleJwksCache();
  await t?.close();
  t = undefined;
});

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = {
  ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
  kid: "k1",
  alg: "RS256",
  use: "sig",
};
const signJwt = (payload: Record<string, unknown>) => {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.${sign("RSA-SHA256", Buffer.from(`${header}.${body}`), privateKey).toString("base64url")}`;
};
const http = (async (url: string | URL) =>
  String(url) === "https://www.googleapis.com/oauth2/v3/certs"
    ? Response.json({ keys: [jwk] })
    : new Response("no", { status: 404 })) as unknown as typeof fetch;
const now = () => Math.floor(Date.now() / 1000);

describe("Gmail push audience", () => {
  test("the audience defaults to the push endpoint's own address", () => {
    expect(gmailWebhookAudience({ PUBLIC_URL: "https://bot.example.com/" })).toBe(
      "https://bot.example.com/api/webhooks/google/gmail",
    );
    expect(
      gmailWebhookAudience({ PUBLIC_URL: "https://bot.example.com", CONNECTOR_GOOGLE_WEBHOOK_AUDIENCE: "x" }),
    ).toBe("x");
  });

  test("a token is refused when no audience is given to check it against", async () => {
    const token = signJwt({ iss: "https://accounts.google.com", aud: "https://evil.example", exp: now() + 300 });
    expect(await verifyGooglePubSubJwt(`Bearer ${token}`, { http })).toBeNull();
  });

  test("with no audience configured, a Google token for another audience gets 401, not a mailbox poll", async () => {
    const server = await createTestServer({ http, env: { CONNECTOR_GOOGLE_PUBSUB_TOPIC: "projects/p/topics/gmail" } });
    t = server;
    const body = JSON.stringify({
      message: { data: Buffer.from(JSON.stringify({ emailAddress: "alvo@empresa.com" })).toString("base64") },
    });
    const post = (aud: string) =>
      server.app.request("/api/webhooks/google/gmail", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signJwt({ iss: "https://accounts.google.com", aud, exp: now() + 300 })}`,
        },
        body,
      });
    expect((await post("https://evil.example")).status).toBe(401);
    // Pub/Sub's own default audience, the endpoint's address, still gets in.
    expect((await post(gmailWebhookAudience(server.config))).status).toBe(202);
  });
});
