import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  createMetaCloudGateway,
  type MetaCloudCredentials,
  parseMetaCloudToken,
  parseMetaWebhookEvents,
  serializeMetaCloudToken,
  verifyMetaWebhookSignature,
  WhatsAppGatewayError,
  whatsappFileMessage,
  whatsappMediaOf,
} from "../src";

/** Unit tests for the Meta WhatsApp Cloud API adapter, webhook signature check, and webhook event parser. */

const CREDS: MetaCloudCredentials = {
  phoneNumberId: "109876543210",
  accessToken: "EAAG-test-token",
  appSecret: "super-secret-app-key",
  verifyToken: "verify-me-123",
};
const TOKEN = serializeMetaCloudToken(CREDS);

interface RecordedRequest {
  method: string;
  url: string;
  auth: string | null;
  json?: unknown;
  form?: {
    messagingProduct: string | File | null;
    mediaType: string | File | null;
    fileName: string | null;
    fileType: string | null;
    size: number;
  };
}

function fakeMeta(
  handler: (req: RecordedRequest, rawInit?: RequestInit) => Response | Promise<Response>,
  options?: { apiVersion?: string; baseUrl?: string },
) {
  const requests: RecordedRequest[] = [];
  const http = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("Authorization");
    const entry: RecordedRequest = { method, url, auth };
    if (init?.body instanceof FormData) {
      const file = init.body.get("file");
      entry.form = {
        messagingProduct: init.body.get("messaging_product"),
        mediaType: init.body.get("type"),
        fileName: file instanceof File ? file.name : null,
        fileType: file instanceof File ? file.type : null,
        size: file instanceof Blob ? file.size : 0,
      };
    } else if (typeof init?.body === "string") {
      entry.json = JSON.parse(init.body);
    }
    requests.push(entry);
    return handler(entry, init);
  }) as typeof fetch;

  const gateway = createMetaCloudGateway({
    fetch: http,
    apiVersion: options?.apiVersion,
    baseUrl: options?.baseUrl,
  });
  return { requests, gateway };
}

function webhookPayload(value: Record<string, unknown>, field = "messages") {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "waba-1", changes: [{ field, value }] }],
  };
}

describe("Meta Cloud token serialization", () => {
  test("round-trips required and optional credentials", () => {
    const minimal = serializeMetaCloudToken({ phoneNumberId: "12345", accessToken: "tok-abc" });
    expect(parseMetaCloudToken(minimal)).toEqual({ phoneNumberId: "12345", accessToken: "tok-abc" });

    const full = serializeMetaCloudToken(CREDS);
    expect(parseMetaCloudToken(full)).toEqual(CREDS);
  });

  test("rejects malformed JSON, non-object payloads, and missing required fields with 400", () => {
    for (const bad of [
      "",
      "not-json",
      "[]",
      '"just-a-string"',
      JSON.stringify({ phoneNumberId: "123" }),
      JSON.stringify({ accessToken: "tok" }),
      JSON.stringify({ phoneNumberId: "   ", accessToken: "tok" }),
    ]) {
      let caught: unknown;
      try {
        parseMetaCloudToken(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WhatsAppGatewayError);
      expect((caught as WhatsAppGatewayError).status).toBe(400);
    }
  });
});

describe("createMetaCloudGateway", () => {
  test("exposes meta-cloud name, no-op lifecycle hooks, null profilePhoto, and 400 on unsupported ops", async () => {
    const { gateway, requests } = fakeMeta(() => new Response("{}"));
    expect(gateway.name).toBe("meta-cloud");

    await gateway.connect(TOKEN, { webhookUrl: "https://example.com/hook" });
    await gateway.logout(TOKEN);
    await gateway.deleteInstance("inst-1");
    await gateway.setTyping(TOKEN, { chat: "5511999990000@s.whatsapp.net", typing: true });
    expect(await gateway.profilePhoto(TOKEN, { jid: "5511999990000@s.whatsapp.net" })).toBeNull();
    expect(requests).toEqual([]);

    for (const call of [
      () => gateway.createInstance({ name: "n", token: TOKEN }),
      () => gateway.sendSticker(TOKEN, { to: "5511999990000@s.whatsapp.net", url: "https://example.com/s.webp" }),
      () => gateway.revoke(TOKEN, { chat: "5511999990000@s.whatsapp.net", id: "wamid.1" }),
      () =>
        gateway.requestHistory(TOKEN, {
          chat: "5511999990000@s.whatsapp.net",
          before: { id: "wamid.1", fromMe: false, at: new Date() },
          count: 20,
        }),
    ]) {
      const error = await call().catch((err) => err);
      expect(error).toBeInstanceOf(WhatsAppGatewayError);
      expect(error.status).toBe(400);
    }
  });

  test("status reports connected on 200, disconnected on 401/error, and throws status 0 on network failure", async () => {
    const ok = fakeMeta(() =>
      Response.json({ id: CREDS.phoneNumberId, display_phone_number: "+55 11 99999-0000", verified_name: "Doug" }),
    );
    expect(await ok.gateway.status(TOKEN)).toEqual({ connected: true, loggedIn: true });
    expect(ok.requests[0]).toEqual({
      method: "GET",
      url: `https://graph.facebook.com/v21.0/${CREDS.phoneNumberId}?fields=id,display_phone_number,verified_name`,
      auth: `Bearer ${CREDS.accessToken}`,
    });

    const unauthorized = fakeMeta(() =>
      Response.json({ error: { message: "Invalid OAuth access token" } }, { status: 401 }),
    );
    expect(await unauthorized.gateway.status(TOKEN)).toEqual({ connected: false, loggedIn: false });

    const down = createMetaCloudGateway({
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    const netErr = await down.status(TOKEN).catch((err) => err);
    expect(netErr).toBeInstanceOf(WhatsAppGatewayError);
    expect(netErr.status).toBe(0);
  });

  test("sendText strips non-digits, includes optional replyTo context, and returns WhatsApp message id", async () => {
    const { gateway, requests } = fakeMeta(
      () => Response.json({ messaging_product: "whatsapp", messages: [{ id: "wamid.TEXT1" }] }),
      { apiVersion: "v22.0", baseUrl: "https://graph.test/" },
    );

    const sent = await gateway.sendText(TOKEN, {
      to: "5511999990000:4@s.whatsapp.net",
      text: "Olá mundo",
      replyTo: { id: "wamid.ORIG1", sender: "5511999990000@s.whatsapp.net", text: "" },
    });

    expect(sent.id).toBe("wamid.TEXT1");
    expect(sent.at).toBeInstanceOf(Date);
    expect(requests[0]).toEqual({
      method: "POST",
      url: `https://graph.test/v22.0/${CREDS.phoneNumberId}/messages`,
      auth: `Bearer ${CREDS.accessToken}`,
      json: {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: "5511999990000",
        type: "text",
        text: { preview_url: false, body: "Olá mundo" },
        context: { message_id: "wamid.ORIG1" },
      },
    });
  });

  test("sendFile performs 2-step media upload then message send for image, document, and audio", async () => {
    const { gateway, requests } = fakeMeta((req) => {
      if (req.url.endsWith("/media")) {
        return Response.json({ id: "meta-media-99" });
      }
      return Response.json({ messages: [{ id: "wamid.FILE1" }] });
    });

    const imageResult = await gateway.sendFile(TOKEN, {
      to: "+55 (11) 98888-7777",
      kind: "image",
      bytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: "image/jpeg",
      fileName: "photo.jpg",
      caption: "Veja isso",
      replyTo: { id: "wamid.PREV", sender: "5511999990000@s.whatsapp.net", text: "" },
    });

    expect(imageResult.id).toBe("wamid.FILE1");
    expect(imageResult.message).toEqual({
      metaMediaId: "meta-media-99",
      kind: "image",
      mimeType: "image/jpeg",
      fileName: "photo.jpg",
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual({
      method: "POST",
      url: `https://graph.facebook.com/v21.0/${CREDS.phoneNumberId}/media`,
      auth: `Bearer ${CREDS.accessToken}`,
      form: {
        messagingProduct: "whatsapp",
        mediaType: "image/jpeg",
        fileName: "photo.jpg",
        fileType: "image/jpeg",
        size: 4,
      },
    });
    expect(requests[1]?.json).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5511988887777",
      type: "image",
      image: { id: "meta-media-99", caption: "Veja isso" },
      context: { message_id: "wamid.PREV" },
    });

    // Document includes filename; audio omits caption per Cloud API rules.
    await gateway.sendFile(TOKEN, {
      to: "5511988887777@s.whatsapp.net",
      kind: "document",
      bytes: new Blob(["pdf-bytes"], { type: "application/pdf" }),
      mimeType: "application/pdf",
      fileName: "report.pdf",
      caption: "Relatório",
    });
    expect(requests[3]?.json).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5511988887777",
      type: "document",
      document: { id: "meta-media-99", caption: "Relatório", filename: "report.pdf" },
    });

    await gateway.sendFile(TOKEN, {
      to: "5511988887777@s.whatsapp.net",
      kind: "audio",
      bytes: new Uint8Array([9, 8]),
      mimeType: "audio/ogg",
      fileName: "voice.ogg",
      caption: "ignored caption",
    });
    expect(requests[5]?.json).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5511988887777",
      type: "audio",
      audio: { id: "meta-media-99" },
    });
  });

  test("sendFile strips MIME parameters and marks Ogg voice notes as voice: true on Meta", async () => {
    const { gateway, requests } = fakeMeta((req) =>
      req.url.endsWith("/media")
        ? Response.json({ id: "meta-voice-1" })
        : Response.json({ messages: [{ id: "wamid.VOICE1" }] }),
    );

    const ogg = await gateway.sendFile(TOKEN, {
      to: "5511988887777@s.whatsapp.net",
      kind: "audio",
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "audio/ogg; codecs=opus",
      fileName: "voice.ogg",
      voice: true,
    });
    expect(requests[0]?.form).toEqual({
      messagingProduct: "whatsapp",
      mediaType: "audio/ogg",
      fileName: "voice.ogg",
      fileType: "audio/ogg",
      size: 3,
    });
    expect(requests[1]?.json).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5511988887777",
      type: "audio",
      audio: { id: "meta-voice-1", voice: true },
    });
    expect(ogg.message).toEqual({
      metaMediaId: "meta-voice-1",
      kind: "audio",
      mimeType: "audio/ogg",
      fileName: "voice.ogg",
      voice: true,
    });

    const mp3 = await gateway.sendFile(TOKEN, {
      to: "5511988887777@s.whatsapp.net",
      kind: "audio",
      bytes: new Uint8Array([4, 5]),
      mimeType: "audio/mpeg",
      fileName: "song.mp3",
      voice: true,
    });
    expect(requests[2]?.form?.mediaType).toBe("audio/mpeg");
    expect(requests[3]?.json).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5511988887777",
      type: "audio",
      audio: { id: "meta-voice-1" },
    });
    expect(mp3.message).toEqual({
      metaMediaId: "meta-voice-1",
      kind: "audio",
      mimeType: "audio/mpeg",
      fileName: "song.mp3",
    });
  });

  test("markRead sends the latest message id and skips when ids is empty", async () => {
    const { gateway, requests } = fakeMeta(() => Response.json({ success: true }));

    await gateway.markRead(TOKEN, { chat: "5511999990000@s.whatsapp.net", ids: [] });
    expect(requests).toEqual([]);

    await gateway.markRead(TOKEN, {
      chat: "5511999990000@s.whatsapp.net",
      ids: ["wamid.FIRST", "wamid.LATEST"],
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.json).toEqual({
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid.LATEST",
    });
  });

  test("setTyping sends Meta typing_indicator when messageId is provided and skips paused", async () => {
    const { gateway, requests } = fakeMeta(() => Response.json({ success: true }));

    await gateway.setTyping(TOKEN, {
      chat: "5511999990000@s.whatsapp.net",
      typing: true,
      messageId: "wamid.INBOUND",
    });
    await gateway.setTyping(TOKEN, {
      chat: "5511999990000@s.whatsapp.net",
      typing: false,
      messageId: "wamid.INBOUND",
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`https://graph.facebook.com/v21.0/${CREDS.phoneNumberId}/messages`);
    expect(requests[0]?.json).toEqual({
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid.INBOUND",
      typing_indicator: { type: "text" },
    });
  });

  test("react sends reaction payload with target message id and emoji", async () => {
    const { gateway, requests } = fakeMeta(() => Response.json({ messages: [{ id: "wamid.REACT" }] }));

    await gateway.react(TOKEN, {
      chat: "5511999990000@s.whatsapp.net",
      id: "wamid.TARGET",
      fromMe: false,
      emoji: "🔥",
    });

    expect(requests[0]?.json).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5511999990000",
      type: "reaction",
      reaction: { message_id: "wamid.TARGET", emoji: "🔥" },
    });
  });

  test("downloadMedia resolves Graph metadata then fetches binary bytes across supported message shapes", async () => {
    const { gateway, requests } = fakeMeta((req) => {
      if (req.url.startsWith("https://lookaside.fbsbx.com/")) {
        return new Response(new Uint8Array([10, 20, 30]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      return Response.json({
        url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1",
        mime_type: "image/jpeg",
      });
    });

    for (const message of [
      { metaMediaId: "media-from-send" },
      { imageMessage: { id: "media-from-image" } },
      { audioMessage: { id: "media-from-audio" } },
      { documentMessage: { id: "media-from-doc" } },
      { id: "media-from-id" },
    ]) {
      const file = await gateway.downloadMedia(TOKEN, { message });
      expect(file.mimeType).toBe("image/jpeg");
      expect([...file.bytes]).toEqual([10, 20, 30]);
    }

    expect(requests[0]).toEqual({
      method: "GET",
      url: "https://graph.facebook.com/v21.0/media-from-send",
      auth: `Bearer ${CREDS.accessToken}`,
    });
    expect(requests[1]).toEqual({
      method: "GET",
      url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1",
      auth: `Bearer ${CREDS.accessToken}`,
    });
    expect(requests[2]?.url).toBe("https://graph.facebook.com/v21.0/media-from-image");
    expect(requests[4]?.url).toBe("https://graph.facebook.com/v21.0/media-from-audio");
    expect(requests[6]?.url).toBe("https://graph.facebook.com/v21.0/media-from-doc");
    expect(requests[8]?.url).toBe("https://graph.facebook.com/v21.0/media-from-id");

    const missing = await gateway.downloadMedia(TOKEN, { message: {} }).catch((err) => err);
    expect(missing).toBeInstanceOf(WhatsAppGatewayError);
    expect(missing.status).toBe(400);
  });

  test("surfaces HTTP 4xx and 5xx Graph API errors with status and message", async () => {
    const badReq = fakeMeta(() =>
      Response.json(
        { error: { message: "(#131030) Recipient phone number not in allowed list", code: 131030 } },
        { status: 400 },
      ),
    );
    const err400 = await badReq.gateway
      .sendText(TOKEN, { to: "5511999990000@s.whatsapp.net", text: "hi" })
      .catch((err) => err);
    expect(err400).toBeInstanceOf(WhatsAppGatewayError);
    expect([err400.status, err400.message]).toEqual([400, "(#131030) Recipient phone number not in allowed list"]);

    const serverErr = fakeMeta(() => new Response("<html>Bad Gateway</html>", { status: 502 }));
    const err502 = await serverErr.gateway
      .sendFile(TOKEN, {
        to: "5511999990000@s.whatsapp.net",
        kind: "image",
        bytes: new Uint8Array([1]),
        mimeType: "image/jpeg",
        fileName: "a.jpg",
      })
      .catch((err) => err);
    expect(err502).toBeInstanceOf(WhatsAppGatewayError);
    expect([err502.status, err502.message]).toEqual([502, "HTTP 502"]);
  });
});

describe("verifyMetaWebhookSignature", () => {
  const secret = "meta-webhook-secret";
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
  const digest = createHmac("sha256", secret).update(body).digest("hex");
  const validHeader = `sha256=${digest}`;

  test("accepts valid signatures for string and Uint8Array bodies", () => {
    expect(verifyMetaWebhookSignature(body, validHeader, secret)).toBe(true);
    expect(verifyMetaWebhookSignature(new TextEncoder().encode(body), validHeader, secret)).toBe(true);
  });

  test("rejects tampered bodies, missing headers, wrong prefixes, and invalid digests", () => {
    expect(verifyMetaWebhookSignature(`${body} `, validHeader, secret)).toBe(false);
    expect(verifyMetaWebhookSignature(body, undefined, secret)).toBe(false);
    expect(verifyMetaWebhookSignature(body, "", secret)).toBe(false);
    expect(verifyMetaWebhookSignature(body, `sha1=${digest}`, secret)).toBe(false);
    expect(verifyMetaWebhookSignature(body, digest, secret)).toBe(false);
    expect(verifyMetaWebhookSignature(body, "sha256=not-hex", secret)).toBe(false);
    expect(verifyMetaWebhookSignature(body, validHeader, "wrong-secret")).toBe(false);
  });
});

describe("parseMetaWebhookEvents", () => {
  const contacts = [{ wa_id: "5511999990000", profile: { name: "Ana Silva" } }];

  test("parses text, quick-reply button, and interactive replies with contact name and context", () => {
    const events = parseMetaWebhookEvents(
      webhookPayload({
        contacts,
        messages: [
          {
            id: "wamid.TXT1",
            from: "5511999990000",
            timestamp: "1700000000",
            type: "text",
            text: { body: "Bom dia!" },
            context: { id: "wamid.PREV1" },
          },
          {
            id: "wamid.BTN1",
            from: "5511999990000",
            timestamp: "1700000010",
            type: "button",
            button: { payload: "CONFIRM_YES", text: "Sim, confirmar" },
            context: { id: "wamid.TPL1" },
          },
          {
            id: "wamid.INT1",
            from: "5511999990000",
            timestamp: "1700000020",
            type: "interactive",
            interactive: {
              type: "button_reply",
              button_reply: { id: "opt-yes", title: "Aprovar" },
            },
            context: { id: "wamid.ASK1", forwarded: true },
          },
          {
            id: "wamid.INT2",
            from: "5511999990000",
            timestamp: "1700000030",
            type: "interactive",
            interactive: {
              type: "list_reply",
              list_reply: { id: "plan-pro", title: "Plano Pro", description: "Mensal" },
            },
          },
        ],
      }),
      "inst-meta-1",
    );

    expect(events).toHaveLength(4);
    expect(events[0]).toEqual({
      kind: "message",
      instanceId: "inst-meta-1",
      message: {
        id: "wamid.TXT1",
        chat: "5511999990000@s.whatsapp.net",
        chatLid: null,
        sender: "5511999990000@s.whatsapp.net",
        senderName: "Ana Silva",
        fromMe: false,
        group: false,
        groupName: "",
        at: new Date(1_700_000_000_000),
        kind: "text",
        text: "Bom dia!",
        replyTo: "wamid.PREV1",
        media: null,
        raw: null,
      },
    });
    expect(events[1]?.kind === "message" && [events[1].message.text, events[1].message.replyTo]).toEqual([
      "Sim, confirmar",
      "wamid.TPL1",
    ]);
    if (events[2]?.kind !== "message") throw new Error("expected interactive button message");
    expect([events[2].message.kind, events[2].message.text, events[2].message.replyTo]).toEqual([
      "text",
      "Aprovar",
      "wamid.ASK1",
    ]);
    expect(events[2].message.raw).toMatchObject({
      extendedTextMessage: { contextInfo: { isForwarded: true, forwardingScore: 1, stanzaID: "wamid.ASK1" } },
    });
    expect(events[3]?.kind === "message" && events[3].message.text).toBe("Plano Pro");
  });

  test("parses image, audio (ptt), document, location, and contacts with whatsapp.ts helper compatibility", async () => {
    const events = parseMetaWebhookEvents(
      webhookPayload({
        contacts,
        messages: [
          {
            id: "wamid.IMG1",
            from: "5511999990000",
            timestamp: "1700000100",
            type: "image",
            image: { id: "media-img-1", mime_type: "image/jpeg", sha256: "abc==", caption: "Foto" },
          },
          {
            id: "wamid.AUD1",
            from: "5511999990000",
            timestamp: "1700000110",
            type: "audio",
            audio: { id: "media-aud-1", mime_type: "audio/ogg; codecs=opus", voice: true },
          },
          {
            id: "wamid.DOC1",
            from: "5511999990000",
            timestamp: "1700000120",
            type: "document",
            document: {
              id: "media-doc-1",
              mime_type: "application/pdf",
              filename: "contrato.pdf",
              caption: "Segue anexo",
            },
          },
          {
            id: "wamid.LOC1",
            from: "5511999990000",
            timestamp: "1700000130",
            type: "location",
            location: { latitude: -23.55, longitude: -46.63, name: "Escritório", address: "Av. Paulista, 100" },
          },
          {
            id: "wamid.CON1",
            from: "5511999990000",
            timestamp: "1700000140",
            type: "contacts",
            contacts: [
              {
                name: { formatted_name: "Bia Souza" },
                phones: [{ phone: "+55 11 98888-7777", wa_id: "5511988887777" }],
              },
            ],
          },
        ],
      }),
      "inst-meta-1",
    );

    expect(events).toHaveLength(5);

    // Image: compatible with whatsappFileMessage, whatsappMediaOf, and gateway.downloadMedia
    const img = events[0];
    if (img?.kind !== "message") throw new Error("expected image");
    expect([img.message.kind, img.message.text]).toEqual(["image", "Foto"]);
    expect(img.message.media).toEqual({ mimeType: "image/jpeg", fileName: null, seconds: null });
    expect(whatsappMediaOf(img.message.raw)).toEqual({ mimeType: "image/jpeg", fileName: null, seconds: null });
    const fileMsg = whatsappFileMessage(img.message.raw);
    if (!fileMsg) throw new Error("expected file message");
    expect(fileMsg).toMatchObject({ imageMessage: { id: "media-img-1", mimetype: "image/jpeg", caption: "Foto" } });

    const { gateway } = fakeMeta((req) =>
      req.url.includes("media-img-1")
        ? Response.json({ url: "https://cdn.test/img.jpg", mime_type: "image/jpeg" })
        : new Response(new Uint8Array([7, 8, 9]), { status: 200 }),
    );
    const downloaded = await gateway.downloadMedia(TOKEN, { message: fileMsg });
    expect([downloaded.mimeType, [...downloaded.bytes]]).toEqual(["image/jpeg", [7, 8, 9]]);

    // Audio voice note: ptt flag preserved in raw payload
    const aud = events[1];
    if (aud?.kind !== "message") throw new Error("expected audio");
    expect([aud.message.kind, aud.message.media?.mimeType]).toEqual(["audio", "audio/ogg; codecs=opus"]);
    expect(whatsappFileMessage(aud.message.raw)).toMatchObject({ audioMessage: { id: "media-aud-1", ptt: true } });

    // Document: filename and caption preserved
    const doc = events[2];
    if (doc?.kind !== "message") throw new Error("expected document");
    expect([doc.message.kind, doc.message.text]).toEqual(["document", "Segue anexo"]);
    expect(doc.message.media).toEqual({ mimeType: "application/pdf", fileName: "contrato.pdf", seconds: null });
    expect(whatsappFileMessage(doc.message.raw)).toMatchObject({
      documentMessage: { id: "media-doc-1", fileName: "contrato.pdf" },
    });

    // Location: raw shape preserved
    const loc = events[3];
    if (loc?.kind !== "message") throw new Error("expected location");
    expect([loc.message.kind, loc.message.text]).toEqual(["location", "Escritório — Av. Paulista, 100"]);
    expect(loc.message.raw).toMatchObject({
      locationMessage: {
        degreesLatitude: -23.55,
        degreesLongitude: -46.63,
        name: "Escritório",
        address: "Av. Paulista, 100",
      },
    });

    // Contact: vCard preserved
    const con = events[4];
    if (con?.kind !== "message") throw new Error("expected contact");
    expect([con.message.kind, con.message.text]).toEqual(["contact", "Bia Souza"]);
    expect(con.message.raw).toMatchObject({
      contactMessage: { displayName: "Bia Souza", vcard: expect.stringContaining("+55 11 98888-7777") },
    });
  });

  test("a message written from an ad keeps the ad's identifiers, whatever its kind", () => {
    const from = { from: "5511999990000", timestamp: "1700000100" };
    const referral = {
      source_url: "https://fb.me/abc",
      source_type: "ad",
      source_id: "120210000000000001",
      headline: "Oferta",
      body: "Fale com a gente",
      media_type: "image",
      image_url: "https://example.com/a.jpg",
      ctwa_clid: "ARAkLkA8rmlFeiCktEJQ",
    };
    const messages = [
      { ...from, id: "wamid.AD1", type: "text", text: { body: "oi" }, referral },
      { ...from, id: "wamid.AD2", type: "image", image: { id: "m1", mime_type: "image/jpeg" }, referral },
      { ...from, id: "wamid.AD3", type: "text", text: { body: "oi" }, referral: { ...referral, campaign_id: "77" } },
      { ...from, id: "wamid.T1", type: "text", text: { body: "oi" } },
    ];
    const events = parseMetaWebhookEvents(
      { entry: [{ changes: [{ field: "messages", value: { messages } }] }] },
      "inst-meta-1",
    );
    const origin = { sourceType: "ad", sourceId: "120210000000000001", ctwaClid: "ARAkLkA8rmlFeiCktEJQ" };
    expect(events.map((e) => (e.kind === "message" ? e.message.adOrigin : e.kind))).toEqual([
      { ...origin, campaignId: null },
      { ...origin, campaignId: null },
      { ...origin, campaignId: "77" },
      undefined,
    ]);
  });

  test("parses reactions and delivery, read and failure receipts while ignoring `sent`", () => {
    const events = parseMetaWebhookEvents(
      webhookPayload({
        contacts,
        messages: [
          {
            id: "wamid.REACT1",
            from: "5511999990000",
            timestamp: "1700000200",
            type: "reaction",
            reaction: { message_id: "wamid.ORIG9", emoji: "👍" },
          },
        ],
        statuses: [
          { id: "wamid.OUT1", status: "sent", timestamp: "1700000201", recipient_id: "5511999990000" },
          { id: "wamid.OUT1", status: "delivered", timestamp: "1700000202", recipient_id: "5511999990000" },
          { id: "wamid.OUT1", status: "read", timestamp: "1700000203", recipient_id: "5511999990000" },
          { id: "wamid.OUT2", status: "failed", timestamp: "1700000204", recipient_id: "5511999990000" },
        ],
      }),
      "inst-meta-1",
    );

    expect(events).toEqual([
      {
        kind: "message",
        instanceId: "inst-meta-1",
        message: {
          id: "wamid.REACT1",
          chat: "5511999990000@s.whatsapp.net",
          chatLid: null,
          sender: "5511999990000@s.whatsapp.net",
          senderName: "Ana Silva",
          fromMe: false,
          group: false,
          groupName: "",
          at: new Date(1_700_000_200_000),
          kind: "reaction",
          text: "👍",
          replyTo: "wamid.ORIG9",
          media: null,
          raw: null,
        },
      },
      {
        kind: "receipt",
        instanceId: "inst-meta-1",
        chat: "5511999990000@s.whatsapp.net",
        ids: ["wamid.OUT1"],
        state: "delivered",
      },
      {
        kind: "receipt",
        instanceId: "inst-meta-1",
        chat: "5511999990000@s.whatsapp.net",
        ids: ["wamid.OUT1"],
        state: "read",
      },
      {
        kind: "receipt",
        instanceId: "inst-meta-1",
        chat: "5511999990000@s.whatsapp.net",
        ids: ["wamid.OUT2"],
        state: "failed",
        error: "",
      },
    ]);
  });

  test("says why Meta didn't deliver a message: its words and code, else its title or details", () => {
    const failed = (errors: unknown) => {
      const [event] = parseMetaWebhookEvents(
        webhookPayload({
          statuses: [{ id: "wamid.OUT3", status: "failed", recipient_id: "5511999990000", errors }],
        }),
        "inst-meta-1",
      );
      return event?.kind === "receipt" ? event.error : undefined;
    };
    expect(failed([{ code: 131047, title: "Re-engagement message", message: "More than 24 hours" }])).toBe(
      "More than 24 hours (131047)",
    );
    expect(failed([{ code: "131026", title: "Message undeliverable" }])).toBe("Message undeliverable (131026)");
    expect(failed([{ error_data: { details: "x".repeat(900) } }])).toHaveLength(500);
    expect(failed("nonsense")).toBe("");
  });
});
