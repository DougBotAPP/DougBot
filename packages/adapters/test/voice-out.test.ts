import { expect, setSystemTime, test } from "bun:test";
import {
  createElevenLabsVoiceOut,
  DEFAULT_VOICE_OUT,
  DEFAULT_VOICE_OUT_FEMALE,
  PREMADE_VOICE_OUT,
  RECOMMENDED_VOICES,
  VOICE_OUT_NANO_USD_PER_CHAR,
  VoiceOutError,
} from "../src/voice-out";

/** ElevenLabs as the agents' voice: what we ask it, and what we take from its answers. */

const VOICE = "pNInz6obpgDQGcFmaJgB";

function elevenLabs(previewUrl: string) {
  const asked: { url: string; method: string; key: string | null; body: unknown }[] = [];
  const http = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    asked.push({
      url,
      method: init?.method ?? "GET",
      key: new Headers(init?.headers).get("xi-api-key"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.endsWith("/v1/voices")) {
      return Response.json({
        voices: [
          { voice_id: VOICE, name: "Adam", labels: { gender: "male", accent: "american" }, preview_url: previewUrl },
          { voice_id: "../etc", name: "Bad" },
        ],
      });
    }
    if (url.includes("/v1/text-to-speech/")) return new Response(new Uint8Array([9, 9, 9]));
    if (url === previewUrl) return new Response(new Uint8Array([1, 2]));
    return new Response("no", { status: 404 });
  }) as typeof fetch;
  return { asked, voiceOut: createElevenLabsVoiceOut("key-1", { fetch: http }) };
}

test("voices are the account's, each with its labels; one that isn't an id is left out", async () => {
  const { voiceOut, asked } = elevenLabs("https://storage.googleapis.com/x/adam.mp3");
  expect(await voiceOut.voices()).toEqual([
    { id: VOICE, name: "Adam", labels: ["male", "american"], group: "other", gender: "male" },
  ]);
  expect(asked[0]).toMatchObject({ url: "https://api.elevenlabs.io/v1/voices", key: "key-1" });
});

test("speaking asks for an MP3 on the most natural model; a voice that isn't one is refused before any call", async () => {
  const { voiceOut, asked } = elevenLabs("https://storage.googleapis.com/x/adam.mp3");
  const audio = await voiceOut.speak({ voice: VOICE, text: "Oi! Tudo bem?" });
  expect([...audio.bytes]).toEqual([9, 9, 9]);
  expect(asked[0]).toMatchObject({
    url: `https://api.elevenlabs.io/v1/text-to-speech/${VOICE}?output_format=mp3_44100_128`,
    method: "POST",
    body: { text: "Oi! Tudo bem?", model_id: "eleven_v4" },
  });
  expect(await voiceOut.speak({ voice: "../x", text: "oi" }).catch((e) => e)).toBeInstanceOf(VoiceOutError);
  expect(asked).toHaveLength(1);
});

test("a sample comes only from the provider's own storage", async () => {
  const good = elevenLabs("https://storage.googleapis.com/x/adam.mp3");
  expect([...((await good.voiceOut.preview(VOICE))?.bytes ?? [])]).toEqual([1, 2]);
  const bad = elevenLabs("https://evil.example/adam.mp3");
  expect(await bad.voiceOut.preview(VOICE)).toBeNull();
  expect(bad.asked.some((a) => a.url.startsWith("https://evil.example"))).toBe(false);
});

/** An account with these voices, whose speech answers `status` to the models in `refuses`. */
function account(voices: unknown[] | null, refuses: string[] = [], status = 400) {
  const models: string[] = [];
  const http = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/v1/voices")) {
      return voices ? Response.json({ voices }) : new Response("no", { status: 500 });
    }
    const model = (JSON.parse(String(init?.body)) as { model_id: string }).model_id;
    models.push(model);
    return refuses.includes(model) ? new Response("no", { status }) : new Response(new Uint8Array([7]));
  }) as typeof fetch;
  return { models, voiceOut: createElevenLabsVoiceOut("key-1", { fetch: http }) };
}
const listed = (id: string, more: object = {}) => ({ voice_id: id, name: id, labels: {}, ...more });

test("the voice nobody picked is a Brazilian one of the agent's gender, and never a person's cloned voice", async () => {
  const all = account(RECOMMENDED_VOICES.map((v) => listed(v.id)));
  expect(await all.voiceOut.defaultVoice("male")).toBe(DEFAULT_VOICE_OUT);
  expect(await all.voiceOut.defaultVoice("female")).toBe(DEFAULT_VOICE_OUT_FEMALE);
  const pt = (gender: string) => ({ labels: { language: "pt", gender } });
  const some = account([
    listed("CLONED00000000000000", { category: "cloned", ...pt("female") }),
    listed("DEAR0000000000000000", { ...pt("female"), sharing: { rate: 3 } }),
    listed("PLAIN000000000000000", { ...pt("female"), sharing: { rate: 1 } }),
  ]);
  expect(await some.voiceOut.defaultVoice("female")).toBe("PLAIN000000000000000");
  expect(await some.voiceOut.defaultVoice("male")).toBe(PREMADE_VOICE_OUT.male);
  expect(await account(null).voiceOut.defaultVoice("male")).toBe(DEFAULT_VOICE_OUT);
});

test("the recommended voices come first, in their order, then the account's own, then the rest", async () => {
  const { voiceOut } = account([
    listed("OTHER000000000000000"),
    listed("MINE0000000000000000", { category: "generated" }),
    ...[...RECOMMENDED_VOICES].reverse().map((v) => listed(v.id, { name: "Long name - as the library has it" })),
  ]);
  const voices = await voiceOut.voices();
  expect(voices.map((v) => v.id)).toEqual([
    ...RECOMMENDED_VOICES.map((v) => v.id),
    "MINE0000000000000000",
    "OTHER000000000000000",
  ]);
  expect(voices[0]).toMatchObject({ name: "Bruno", group: "recommended", gender: "male", tone: "natural" });
  expect(voices.at(-2)?.group).toBe("own");
});

test("a model the account or the voice doesn't take gives way to the one before it, at the same price", async () => {
  const older = account([], ["eleven_v4"]);
  expect([...(await older.voiceOut.speak({ voice: VOICE, text: "oi" })).bytes]).toEqual([7]);
  expect(older.models).toEqual(["eleven_v4", "eleven_multilingual_v2"]);
  expect(VOICE_OUT_NANO_USD_PER_CHAR.eleven_v4).toBe(VOICE_OUT_NANO_USD_PER_CHAR.eleven_multilingual_v2);
  // A bad key, a limit or a missing voice is no matter of the model: said at once.
  for (const status of [401, 404, 429]) {
    const refused = account([], ["eleven_v4"], status);
    expect(await refused.voiceOut.speak({ voice: VOICE, text: "oi" }).catch((e) => e.status)).toBe(status);
    expect(refused.models).toEqual(["eleven_v4"]);
  }
});

test("a list the provider fails to give again is the last one it gave", async () => {
  let up = true;
  const http = (async () =>
    up
      ? Response.json({ voices: [{ voice_id: VOICE, name: "Adam" }] })
      : new Response("busy", { status: 503 })) as unknown as typeof fetch;
  const voiceOut = createElevenLabsVoiceOut("key-1", { fetch: http });
  const before = await voiceOut.voices();
  up = false;
  const now = Date.now();
  setSystemTime(new Date(now + 11 * 60_000));
  try {
    expect(await voiceOut.voices()).toEqual(before);
  } finally {
    setSystemTime();
  }
  // With none given yet, whoever asked is told.
  const never = createElevenLabsVoiceOut("key-1", { fetch: http });
  expect(await never.voices().catch((e) => e)).toBeInstanceOf(VoiceOutError);
});

test("preview caches samples with singleflight, 24h TTL expiry, and bounded LRU eviction", async () => {
  const voiceIds = Array.from({ length: 34 }, (_, i) => `VOICEID${String(i).padStart(13, "0")}`);
  let listCalls = 0;
  const previewFetches = new Map<string, number>();
  const gate = Promise.withResolvers<void>();
  let holdFirst = true;
  const http = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/v1/voices")) {
      listCalls++;
      return Response.json({
        voices: voiceIds.map((id) => ({
          voice_id: id,
          name: id,
          preview_url: `https://storage.googleapis.com/x/${id}.mp3`,
        })),
      });
    }
    const id =
      url
        .split("/")
        .pop()
        ?.replace(/\.mp3$/, "") ?? "";
    previewFetches.set(id, (previewFetches.get(id) ?? 0) + 1);
    if (id === voiceIds[0] && holdFirst) {
      holdFirst = false;
      await gate.promise;
    }
    return new Response(new Uint8Array([1, 2, 3, 4]));
  }) as typeof fetch;

  const voiceOut = createElevenLabsVoiceOut("key-1", { fetch: http });
  const firstId = voiceIds[0] as string;
  // 10 concurrent cold callers share one /v1/voices call and one GCS fetch.
  const concurrent = Promise.all(Array.from({ length: 10 }, () => voiceOut.preview(firstId)));
  await Bun.sleep(5);
  gate.resolve();
  const samples = await concurrent;
  expect(samples.every((s) => s?.bytes.byteLength === 4)).toBe(true);
  expect(listCalls).toBe(1);
  expect(previewFetches.get(firstId)).toBe(1);

  // Warm hit avoids upstream fetch.
  expect((await voiceOut.preview(firstId))?.bytes.byteLength).toBe(4);
  expect(previewFetches.get(firstId)).toBe(1);

  // 24h TTL expiry triggers a fresh fetch.
  const baseTime = Date.now();
  setSystemTime(new Date(baseTime + 25 * 60 * 60_000));
  try {
    expect((await voiceOut.preview(firstId))?.bytes.byteLength).toBe(4);
    expect(previewFetches.get(firstId)).toBe(2);
    // Filling past 32 entries evicts the oldest (firstId).
    for (let i = 1; i <= 32; i++) {
      await voiceOut.preview(voiceIds[i] as string);
    }
    expect(previewFetches.get(firstId)).toBe(2);
    await voiceOut.preview(firstId);
    expect(previewFetches.get(firstId)).toBe(3);
  } finally {
    setSystemTime();
  }
});
