import { afterEach, expect, test } from "bun:test";
import { DOUGBOT_STORE_EXTENSION_ID } from "@dougbot/config";
import { eq, schema } from "@dougbot/db";
import { VOICE_MAX_BYTES } from "@dougbot/engine";
import { type Browser, browser, createTestServer, signUp, type TestServer } from "./harness";

/** Voice messages over HTTP (ADR 0100): sending, playing, expiry, the switch and the owner's provider. */

let t: TestServer | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** A fake Groq: the words of any recording. */
const groq = (async () => Response.json({ text: "Ada, oi" })) as unknown as typeof fetch;

async function start(env: Record<string, string> = { GROQ_API_KEY: "groq-key-1234" }, speechFetch = groq) {
  const server = await createTestServer({
    env: { ALLOW_SIGNUP: "true", ...env },
    speechFetch,
    signedBlobs: false,
  });
  t = server;
  const owner = browser(server);
  await signUp(owner, "owner@example.com");
  const other = browser(server);
  await signUp(other, "other@example.com");
  const created = (await (await owner("/api/app/organizations", { json: { name: "Acme" } })).json()) as {
    organization: { id: string };
    generalChannelId: string;
  };
  return { server, owner, other, orgId: created.organization.id, channelId: created.generalChannelId };
}

function send(b: Browser, orgId: string, channelId: string, over: Record<string, string> = {}, name = "voice.m4a") {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(32)], name));
  form.set("durationMs", "2000");
  form.set("peaks", "[0.2,0.4]");
  form.set("clientId", crypto.randomUUID());
  for (const [key, value] of Object.entries(over)) form.set(key, value);
  return b(`/api/app/organizations/${orgId}/channels/${channelId}/voice`, { method: "POST", body: form });
}

const errorCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

test("a recording is stored and played back, with ranges", async () => {
  const { owner, orgId, channelId } = await start();
  const res = await send(owner, orgId, channelId);
  expect(res.status).toBe(202);
  const { clipId } = (await res.json()) as { clipId: string };
  const audio = await owner(`/api/app/organizations/${orgId}/voice/${clipId}/audio`);
  expect(audio.status).toBe(200);
  expect(audio.headers.get("content-type")).toBe("audio/x-m4a");
  expect(audio.headers.get("x-content-type-options")).toBe("nosniff");
  const part = await owner(`/api/app/organizations/${orgId}/voice/${clipId}/audio`, {
    headers: { range: "bytes=0-9" },
  });
  expect(part.status).toBe(206);
  expect(part.headers.get("content-range")).toBe("bytes 0-9/32");
});

test("a browser's .webm recording arrives as video and is kept as audio", async () => {
  const { owner, orgId, channelId } = await start();
  const res = await send(owner, orgId, channelId, {}, "voice.webm");
  expect(res.status).toBe(202);
  const { clipId } = (await res.json()) as { clipId: string };
  const audio = await owner(`/api/app/organizations/${orgId}/voice/${clipId}/audio`);
  expect(audio.headers.get("content-type")).toBe("audio/webm");
});

test("what isn't audio is refused, and an outsider can't play one", async () => {
  const { owner, other, orgId, channelId } = await start();
  const refused = await send(owner, orgId, channelId, {}, "page.html");
  expect(refused.status).toBe(400);
  expect(await errorCode(refused)).toBe("voice.bad_type");
  const { clipId } = (await (await send(owner, orgId, channelId)).json()) as { clipId: string };
  const res = await other(`/api/app/organizations/${orgId}/voice/${clipId}/audio`);
  expect([403, 404]).toContain(res.status);
});

test("a swept recording answers 410", async () => {
  const { server, owner, orgId, channelId } = await start();
  const { clipId } = (await (await send(owner, orgId, channelId)).json()) as { clipId: string };
  await server.db
    .update(schema.voiceClips)
    .set({ audioDeletedAt: new Date(), status: "sent" })
    .where(eq(schema.voiceClips.id, clipId));
  const res = await owner(`/api/app/organizations/${orgId}/voice/${clipId}/audio`);
  expect(res.status).toBe(410);
  expect(await errorCode(res)).toBe("voice.expired");
});

test("the workspace's switch and the server's engine decide the microphone", async () => {
  const { owner, orgId, channelId } = await start();
  const settings = async () =>
    (await (await owner(`/api/app/organizations/${orgId}/settings`)).json()) as {
      voiceMessages: boolean;
      voiceAvailable: boolean;
    };
  expect(await settings()).toMatchObject({ voiceMessages: true, voiceAvailable: true });
  await owner(`/api/app/organizations/${orgId}/settings`, { method: "PATCH", json: { voiceMessages: false } });
  expect((await settings()).voiceMessages).toBe(false);
  const refused = await send(owner, orgId, channelId);
  expect(refused.status).toBe(409);
  expect(await errorCode(refused)).toBe("voice.unavailable");
  const allowed = await owner(`/api/app/organizations/${orgId}/voice/allowed`);
  expect(await allowed.json()).toEqual({ allowed: false });
});

test("a server of one's own that asked for it hears when someone is about to record, with the workspace", async () => {
  const calls: { url: string; method?: string; headers?: RequestInit["headers"] }[] = [];
  const own = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method, headers: init?.headers });
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;
  const { owner, orgId } = await start(
    {
      SPEECH_ENGINES: "local",
      LOCAL_SPEECH_URL: "http://speech.test/v1",
      LOCAL_SPEECH_API_KEY: "own-server-key",
      LOCAL_SPEECH_WARM: "on",
    },
    own,
  );
  const allowed = await owner(`/api/app/organizations/${orgId}/voice/allowed`);
  expect(await allowed.json()).toEqual({ allowed: true });
  await Bun.sleep(5);
  expect(calls.filter((call) => call.url.endsWith("/warm"))).toEqual([
    {
      url: "http://speech.test/v1/warm",
      method: "POST",
      headers: { authorization: "Bearer own-server-key", "x-dougbot-org": orgId, "x-agentes-org": orgId },
    },
  ]);
});

test("installing the local dictation server alone does not opt Pointer audio in", async () => {
  t = await createTestServer({
    env: { LOCAL_SPEECH_URL: "http://speech.test/v1", LOCAL_SPEECH_POINTER_URL: "http://pointer.test/v1" },
  });
  expect(t.engine.liveVoice.recognizePoint).toBeUndefined();
});

test("the Pointer opt-in uses the installation's dedicated recognizer for the calling workspace", async () => {
  const calls: string[] = [];
  const speechFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push(String(url));
    expect(headers.get("x-agentes-org")).toBe("test-org");
    expect(headers.get("authorization")).toBe("Bearer own-server-key");
    return Response.json({ text: "Aponte para Salvar." });
  }) as unknown as typeof fetch;
  t = await createTestServer({
    env: {
      LOCAL_SPEECH_URL: "http://speech.test/v1",
      LOCAL_SPEECH_POINTER: "on",
      LOCAL_SPEECH_API_KEY: "own-server-key",
    },
    speechFetch,
  });
  const result = await t.engine.liveVoice.recognizePoint?.(
    "test-org",
    new Uint8Array(960),
    new AbortController().signal,
  );
  expect(result).toBe("Aponte para Salvar.");
  expect(calls).toEqual(["http://speech.test/v1/audio/point"]);
});

for (const dedicatedKey of [undefined, "pointer-secret"]) {
  test(`Pointer isolates the dictation pool and its credentials (dedicated key: ${!!dedicatedKey})`, async () => {
    const calls: [string, string | null][] = [];
    t = await createTestServer({
      env: {
        LOCAL_SPEECH_URL: "http://speech.test/v1",
        LOCAL_SPEECH_API_KEY: "dictation-secret",
        LOCAL_SPEECH_POINTER: "on",
        LOCAL_SPEECH_POINTER_URL: "http://pointer.test/v1",
        ...(dedicatedKey ? { LOCAL_SPEECH_POINTER_API_KEY: dedicatedKey } : {}),
      },
      speechFetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push([String(url), new Headers(init?.headers).get("authorization")]);
        return new Response(null, { status: 503 });
      }) as unknown as typeof fetch,
    });
    expect(await t.engine.liveVoice.recognizePoint?.("org", new Uint8Array(960), new AbortController().signal)).toBe(
      "",
    );
    expect(calls).toEqual([["http://pointer.test/v1/audio/point", dedicatedKey ? "Bearer pointer-secret" : null]]);
  });
}

test("with no engine there is no voice", async () => {
  const { owner, orgId } = await start({});
  const settings = await (await owner(`/api/app/organizations/${orgId}/settings`)).json();
  expect(settings).toMatchObject({ voiceAvailable: false, voiceNeedsCredits: false });
});

test("the provider is only for the installation's owner", async () => {
  const { owner, other } = await start();
  expect((await owner("/api/app/speech-key")).status).toBe(200);
  expect((await other("/api/app/speech-key")).status).toBe(404);
  const saved = await owner("/api/app/speech-key", {
    method: "PUT",
    json: { provider: "groq", apiKey: "good-key-5678" },
  });
  expect(saved.status).toBe(200);
  const view = await saved.json();
  expect(view).toMatchObject({ provider: "groq", hint: "5678", state: "ok" });
  expect(JSON.stringify(view)).not.toContain("good-key");
});

test("on agentes.chat the provider can't be chosen", async () => {
  const origin = "https://app.agentes.chat";
  const server = await createTestServer({ env: { ALLOW_SIGNUP: "true", PUBLIC_URL: origin }, speechFetch: groq });
  t = server;
  const owner = browser(server);
  await owner("/api/auth/sign-up/email", {
    json: { email: "owner@example.com", password: "correct horse battery", name: "Owner" },
    origin,
  });
  expect((await owner("/api/app/speech-key", { origin })).status).toBe(404);
});

test("a recording past the size is refused even when the request states no length", async () => {
  const { owner, orgId, channelId } = await start();
  const chunk = new Uint8Array(1024 * 1024);
  let left = VOICE_MAX_BYTES / chunk.length + 2;
  const res = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/voice`, {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=x" },
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        if (left-- > 0) controller.enqueue(chunk);
        else controller.close();
      },
    }),
  });
  expect(res.status).toBe(413);
  expect(await errorCode(res)).toBe("voice.too_large");
});

/** A file uploaded to a workspace's Drive, as the composer uploads one before sending. */
async function uploadFile(b: Browser, orgId: string, name: string) {
  const form = new FormData();
  form.set("file", new File([new TextEncoder().encode("x")], name, { type: "text/plain" }));
  form.set("title", name);
  const res = await b(`/api/app/organizations/${orgId}/artifacts/files`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

test("typed text and files go with the take, in one message", async () => {
  const { server, owner, orgId, channelId } = await start();
  const fileId = await uploadFile(owner, orgId, "notas.txt");
  const res = await send(owner, orgId, channelId, { text: "Olha o arquivo", attachments: JSON.stringify([fileId]) });
  expect(res.status).toBe(202);
  await server.drain();
  const posted = await server.db.select().from(schema.messages).where(eq(schema.messages.channelId, channelId));
  const voice = posted.filter((m) => m.meta.voice);
  expect(voice).toHaveLength(1);
  expect(voice[0]?.body).toBe("Olha o arquivo\n\nAda, oi");
  expect(voice[0]?.meta.artifacts).toMatchObject([{ id: fileId, title: "notas.txt" }]);
});

test("what an older extension's panel says or types comes from the person's browser, the site's doesn't", async () => {
  // Builds of the extension before 0.3.10 sent a take with no `tabLink`: the agent then opened the page in a
  // browser of its own, out of the person's sight (docs/adr/doug-0079-person-browser.md, addendum 2026-12-18).
  const { server, owner, orgId, channelId } = await start();
  const panel = `chrome-extension://${DOUGBOT_STORE_EXTENSION_ID}`;
  const form = new FormData();
  form.set("file", new File([new Uint8Array(32)], "voz.webm"));
  form.set("durationMs", "2000");
  form.set("clientId", crypto.randomUUID());
  const said = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/voice`, {
    method: "POST",
    body: form,
    origin: panel,
  });
  expect(said.status).toBe(202);
  expect((await send(owner, orgId, channelId)).status).toBe(202);
  const typed = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
    json: { body: "Abre o console", clientId: crypto.randomUUID() },
    origin: panel,
  });
  expect(typed.status).toBe(201);
  expect(((await typed.json()) as { meta: Record<string, unknown> }).meta.fromBrowser).toBe(true);
  await server.drain();
  const voices = (await server.db.select().from(schema.messages).where(eq(schema.messages.channelId, channelId)))
    .filter((m) => m.meta.voice)
    .map((m) => m.meta.fromBrowser === true);
  expect(voices.sort()).toEqual([false, true]);
});

test("the typed text and the files are refused as a typed message's would be, and nothing is stored", async () => {
  const { server, owner, other, orgId, channelId } = await start();
  const tooLong = await send(owner, orgId, channelId, { text: "x".repeat(100_001) });
  expect(tooLong.status).toBe(400);
  expect(await errorCode(tooLong)).toBe("message.too_long");
  const elsewhere = (await (await other("/api/app/organizations", { json: { name: "Atlas" } })).json()) as {
    organization: { id: string };
  };
  const theirs = await uploadFile(other, elsewhere.organization.id, "deles.txt");
  const foreign = await send(owner, orgId, channelId, { attachments: JSON.stringify([theirs]) });
  expect(foreign.status).toBe(400);
  expect(await errorCode(foreign)).toBe("message.attachment_not_found");
  const garbled = await send(owner, orgId, channelId, { attachments: "not json" });
  expect(garbled.status).toBe(400);
  const notIds = await send(owner, orgId, channelId, { attachments: JSON.stringify(["../x"]) });
  expect(notIds.status).toBe(400);
  const eleven = await Promise.all(Array.from({ length: 11 }, (_, i) => uploadFile(owner, orgId, `f${i}.txt`)));
  const tooMany = await send(owner, orgId, channelId, { attachments: JSON.stringify(eleven) });
  expect(tooMany.status).toBe(400);
  expect(await errorCode(tooMany)).toBe("message.too_many_attachments");
  expect(await server.db.select().from(schema.voiceClips)).toHaveLength(0);
});

function dictate(b: Browser, orgId: string, channelId: string, name = "voice.m4a") {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(32)], name));
  form.set("durationMs", "2000");
  form.set("language", "pt");
  return b(`/api/app/organizations/${orgId}/channels/${channelId}/voice/dictate`, { method: "POST", body: form });
}

test("a local dictation refusal hands the draft to its own backup without forwarding credentials", async () => {
  const calls: { url: string; key: string | null; model: unknown; org: string | null }[] = [];
  let refuse = true;
  const speech = (async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const body = init.body as FormData;
    calls.push({ url, key: headers.get("authorization"), model: body.get("model"), org: headers.get("x-agentes-org") });
    if (refuse && url.startsWith("http://primary.test/"))
      return Response.json({ error: { code: "unsupported_language" } }, { status: 422 });
    return Response.json({ text: "Clique em Aplicar. Espera, não clique." });
  }) as unknown as typeof fetch;
  const { owner, other, server, orgId, channelId } = await start(
    {
      SPEECH_ENGINES: "local",
      LOCAL_SPEECH_URL: "http://primary.test/v1",
      LOCAL_SPEECH_MODEL: "parakeet",
      LOCAL_SPEECH_API_KEY: "first-only",
      LOCAL_DICTATION_FALLBACK_URL: "http://backup.test/v1",
      LOCAL_DICTATION_FALLBACK_MODEL: "medium",
      LOCAL_DICTATION_FALLBACK_API_KEY: "second-only",
    },
    speech,
  );
  expect([403, 404]).toContain((await dictate(other, orgId, channelId)).status);
  expect(calls).toHaveLength(0);
  const before = await server.db.select().from(schema.messages);
  const result = await dictate(owner, orgId, channelId);
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ text: "Clique em Aplicar. Espera, não clique." });
  expect(calls).toEqual([
    { url: "http://primary.test/v1/audio/transcriptions", key: "Bearer first-only", model: "parakeet", org: orgId },
    { url: "http://backup.test/v1/audio/transcriptions", key: "Bearer second-only", model: "medium", org: orgId },
  ]);
  expect(await server.db.select().from(schema.messages)).toHaveLength(before.length);
  expect(await server.db.select().from(schema.approvals)).toHaveLength(0);
  expect(server.engine.voice.engines().some((engine) => engine.model === "medium")).toBe(false);
  refuse = false;
  expect((await dictate(owner, orgId, channelId)).status).toBe(200);
  expect(calls).toHaveLength(3);
  expect(calls[2]).toEqual(calls[0]);
});

test("the dictation backup cannot activate voice alone", async () => {
  const { owner, orgId, channelId } = await start({ LOCAL_DICTATION_FALLBACK_URL: "http://backup.test/v1" });
  const response = await dictate(owner, orgId, channelId);
  expect(response.status).toBe(409);
  expect(await errorCode(response)).toBe("voice.unavailable");
});

test("the dictation backup cannot follow a replacement local server", async () => {
  const calls: string[] = [];
  const speech = (async (url: string) => {
    calls.push(url);
    return calls.length === 1 ? Response.json({ text: "" }) : Response.json({}, { status: 422 });
  }) as unknown as typeof fetch;
  const fallback = { LOCAL_DICTATION_FALLBACK_URL: "http://backup.test/v1" };
  const { owner, orgId, channelId } = await start(
    { ...fallback, SPEECH_ENGINES: "local", LOCAL_SPEECH_URL: "http://primary.test/v1" },
    speech,
  );
  const saved = await owner("/api/app/speech-key", {
    method: "PUT",
    json: { provider: "local", baseUrl: "https://replacement.test/v1" },
  });
  expect(saved.status).toBe(200);
  const result = await dictate(owner, orgId, channelId);
  expect(await errorCode(result)).toBe("voice.no_engine");
  expect(calls).toEqual(Array(2).fill("https://replacement.test/v1/audio/transcriptions"));
});

test("dictation hands the words back as text; an outsider gets nothing", async () => {
  const { owner, other, orgId, channelId } = await start();
  const res = await dictate(owner, orgId, channelId);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ text: "Ada, oi" });
  expect([403, 404]).toContain((await dictate(other, orgId, channelId)).status);
  const refused = await dictate(owner, orgId, channelId, "page.html");
  expect(refused.status).toBe(400);
  expect(await errorCode(refused)).toBe("voice.bad_type");
});

test("the voice eraser: words read back and corrected become the message; anything else is refused", async () => {
  const { server, owner, orgId, channelId } = await start();
  const said = "Paga R$ 50 amanhã";
  const review = { said, fixes: [{ kind: "price", start: 5, end: 10, from: "R$ 50", to: "R$ 500" }] };
  const res = await send(owner, orgId, channelId, { review: JSON.stringify(review) });
  expect(res.status).toBe(202);
  const posted = await server.db.select().from(schema.messages).where(eq(schema.messages.channelId, channelId));
  const voice = posted.filter((m) => m.meta.voice);
  expect(voice.map((m) => m.body)).toEqual(["Paga R$ 500 amanhã"]);
  const garbled = await send(owner, orgId, channelId, { review: "{not json" });
  expect(garbled.status).toBe(400);
  expect(await errorCode(garbled)).toBe("voice.bad_review");
  const rewrite = { said, fixes: [{ kind: "date", start: 0, end: 4, from: "Paga", to: "Cancela" }] };
  const refused = await send(owner, orgId, channelId, { review: JSON.stringify(rewrite) });
  expect(refused.status).toBe(400);
  expect(await errorCode(refused)).toBe("voice.bad_review");
});
