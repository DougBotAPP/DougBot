import { describe, expect, test } from "bun:test";
import { simpleParser } from "mailparser";
import { badActorReason, heldPush, isSecretRead } from "../src/command-policy";
import { createComposioMailConnector } from "../src/composio";
import { createGoogleMailAdapter } from "../src/google-mail";
import { decodePartText } from "../src/imap-parse";
import { redactSecrets } from "../src/secret-box";
import { toBase64, toHex } from "../src/vault/bitwarden-crypto";

describe("command-policy linear-time parity", () => {
  test("globMatches handles pathological patterns in linear time and matches exact glob semantics", async () => {
    const cases: Array<[string, string, boolean]> = [
      ["", "", true],
      ["", "a", false],
      ["*", "", true],
      ["*", "main", true],
      ["main", "main", true],
      ["main", "main2", false],
      ["release/*", "release/1.0", true],
      ["release/*", "release", false],
      ["a*a", "a", false],
      ["a*a", "aa", true],
      ["a*a", "abca", true],
      ["*a*", "xyzaz", true],
      ["*a*", "xyz", false],
      ["a**b", "ab", true],
      ["a*b*c", "abbc", true],
      ["a*b*c", "ac", false],
      [`${"*a".repeat(20)}*b`, `${"a".repeat(40)}c`, false],
      [`${"*a".repeat(20)}*b`, `${"a".repeat(40)}b`, true],
    ];
    const t0 = performance.now();
    for (const [pattern, branch, expected] of cases) {
      const held = await heldPush(
        {
          dir: "/tmp/repo",
          remote: "origin",
          refs: [{ branch, force: false, delete: false }],
          mirror: false,
          every: false,
          prune: false,
        },
        {
          current: async () => branch,
          pushTarget: async () => null,
          defaultBranch: async () => "__other__",
          protectedBranches: async () => [pattern],
          viaProxy: async () => false,
        },
        [],
      );
      expect(held !== null).toBe(expected);
    }
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("SECRET_PATH avoids quadratic backtracking on deep paths and preserves .pem/.key matching", () => {
    const t0 = performance.now();
    expect(isSecretRead(`${"/a".repeat(2500)}/normal.txt`)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);
    expect(isSecretRead("server.pem")).toBe(true);
    expect(isSecretRead("/etc/certs/server.PEM")).toBe(true);
    expect(isSecretRead("/a/b/private.key")).toBe(true);
    expect(isSecretRead("/a/b/cert.pem.bak")).toBe(false);
    expect(isSecretRead("/a/b/my.keychain")).toBe(false);
  });

  test("ENCODED_RUN matches original policy identically in linear time", () => {
    const scope = { cwd: "/tmp/work", home: "/tmp/home", folders: [] };
    const blocked = [
      "echo aWQ= | base64 -d | sh",
      "echo aWQ= | base64 --decode | /usr/bin/bash -e",
      "echo aWQ= | base64 -D | tr -d '\\r' | python3 -u",
      "echo 6964 | xxd -r | zsh",
      "openssl base64 -d -in x | perl",
      "openssl enc -d -aes-256-cbc -in x | node",
      'eval "$(echo aWQ= | base64 -d)"',
      "bash -c $(xxd -r < payload)",
      "echo $(base64 -d < f | sh) done",
      "python3 -c \"import base64; exec(base64.b64decode('aQ=='))\"",
    ];
    for (const cmd of blocked) {
      expect(badActorReason("Bash", { command: cmd }, scope)).toContain("hides by encoding");
    }
    const allowed = [
      "echo aWQ= | base64 -d | python3 -m json.tool",
      "echo aWQ= | base64 -d | cat",
      "echo aWQ= | base64 -d; echo ok",
      "echo aWQ= | base64 | echo -d | sh",
      `echo ${"base64 -d ".repeat(400)} | grep foo | cat`,
    ];
    const t0 = performance.now();
    for (const cmd of allowed) {
      expect(badActorReason("Bash", { command: cmd }, scope)).toBeNull();
    }
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe("imap-parse decodePartText fast-path parity", () => {
  async function referenceDecode(
    raw: Uint8Array,
    node: { type: string; encoding?: string; parameters?: Record<string, string> },
  ) {
    const params = Object.entries(node.parameters ?? {})
      .filter(([key]) => ["charset", "format", "delsp"].includes(key.toLowerCase()))
      .map(([key, value]) => `; ${key}="${value.replace(/["\r\n]/g, "")}"`)
      .join("");
    const type = node.type.toLowerCase() === "text/html" ? "text/html" : "text/plain";
    const encoding = (node.encoding ?? "7bit").replace(/[^a-z0-9-]/gi, "");
    const head = `Content-Type: ${type}${params}\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n`;
    const parsed = await simpleParser(Buffer.concat([Buffer.from(head, "latin1"), Buffer.from(raw)]));
    return parsed.text ?? "";
  }

  test("matches mailparser byte-for-byte across charsets and transfer encodings", async () => {
    const cases: Array<[Uint8Array, { type: string; encoding?: string; parameters?: Record<string, string> }]> = [
      [Buffer.from("hello\r\nworld\r\n"), { type: "text/plain", encoding: "7bit", parameters: { charset: "utf-8" } }],
      [Buffer.from("olá\r\nmundo"), { type: "text/plain", encoding: "8bit", parameters: { charset: "UTF-8" } }],
      [Buffer.from("plain\nno charset"), { type: "text/plain", encoding: "8bit" }],
      [
        Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x80, 0x93, 0x94, 0x0d, 0x0a]),
        { type: "text/plain", encoding: "8bit", parameters: { charset: "iso-8859-1" } },
      ],
      [Buffer.from("hi\r\nthere"), { type: "text/plain", encoding: "7bit", parameters: { charset: "us-ascii" } }],
      [
        Buffer.from(Buffer.from("olá\r\nmundo\r\n").toString("base64")),
        { type: "text/plain", encoding: "base64", parameters: { charset: "utf-8" } },
      ],
      [Buffer.from("b2zD\r\noQ==\r\n"), { type: "text/plain", encoding: "base64", parameters: { charset: "utf-8" } }],
      [
        Buffer.from(Buffer.from("olá mundo teste").toString("base64").slice(0, 11)),
        { type: "text/plain", encoding: "base64", parameters: { charset: "utf-8" } },
      ],
      [
        Buffer.from("ol=C3=A1 =\r\nmundo=20\r\n=C3=A7=21"),
        { type: "text/plain", encoding: "quoted-printable", parameters: { charset: "utf-8" } },
      ],
      [
        Buffer.from("hello=  \r\nworld=\n!"),
        { type: "text/plain", encoding: "quoted-printable", parameters: { charset: "utf-8" } },
      ],
      [Buffer.from("a=ZZb=C3"), { type: "text/plain", encoding: "quoted-printable", parameters: { charset: "utf-8" } }],
      [Buffer.from("ol=c3=a1"), { type: "text/plain", encoding: "quoted-printable", parameters: { charset: "utf-8" } }],
      [Buffer.from(""), { type: "text/plain", encoding: "7bit", parameters: { charset: "utf-8" } }],
      [
        Buffer.from("line 1 \r\nline 2"),
        { type: "text/plain", encoding: "7bit", parameters: { charset: "utf-8", format: "flowed" } },
      ],
    ];
    for (const [raw, node] of cases) {
      expect(await decodePartText(raw, node)).toBe(await referenceDecode(raw, node));
    }
  });
});

describe("bitwarden-crypto Buffer fast paths", () => {
  test("toBase64 and toHex match reference encoding including non-zero byteOffset subarrays", () => {
    const full = new Uint8Array(512);
    for (let i = 0; i < full.length; i++) full[i] = (i * 37 + 13) & 0xff;
    for (const slice of [new Uint8Array(0), full.subarray(0, 1), full.subarray(7, 39), full.subarray(100, 355)]) {
      let binary = "";
      for (const b of slice) binary += String.fromCharCode(b);
      expect(toBase64(slice)).toBe(btoa(binary));
      expect(toHex(slice)).toBe(Array.from(slice, (b) => b.toString(16).padStart(2, "0")).join(""));
    }
  });
});

describe("mail attachment bounded concurrency", () => {
  test("google-mail forward fetches concurrently (<= 6), preserves order, and enforces byte cap", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const s = String(url);
      if (s.includes("/attachments/")) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const idx = Number(s.split("att-")[1]);
        await Bun.sleep((10 - idx) * 2);
        inFlight--;
        return Response.json({ data: Buffer.from(`payload-${idx}`).toString("base64url") });
      }
      if (s.includes("/messages/orig-1")) {
        return Response.json({
          id: "orig-1",
          payload: {
            mimeType: "multipart/mixed",
            headers: [
              { name: "From", value: "a@b.com" },
              { name: "To", value: "c@d.com" },
              { name: "Subject", value: "hi" },
            ],
            parts: Array.from({ length: 10 }, (_, i) => ({
              mimeType: "text/plain",
              filename: `file-${i}.txt`,
              body: { attachmentId: `att-${i}`, size: 10 },
            })),
          },
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { message?: { raw?: string } };
      const mime = Buffer.from(body.message?.raw ?? "", "base64url").toString("utf8");
      const positions = Array.from({ length: 10 }, (_, i) => mime.indexOf(`filename="file-${i}.txt"`));
      for (let i = 0; i < positions.length; i++) {
        expect(positions[i]).toBeGreaterThan(0);
        if (i > 0) expect(positions[i] as number).toBeGreaterThan(positions[i - 1] as number);
      }
      return Response.json({ id: "d1", message: { id: "m1" } });
    }) as unknown as typeof fetch;

    const { connector } = createGoogleMailAdapter({ fetch: mockFetch });
    const provider = await connector.open({ id: "g1", via: "google", provider: "gmail", accessToken: "t" } as never);
    await provider.createDraft({ to: ["x@y.com"], cc: [], bcc: [], subject: "Fwd", text: "body", forwardOf: "orig-1" });
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(6);
  });

  test("composio Outlook draftFrom uploads attachments with bounded concurrency (<= 6)", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const uploaded: string[] = [];
    const client = {
      async executeTool(slug: string, _acc: unknown, args: Record<string, unknown>) {
        if (slug === "OUTLOOK_CREATE_DRAFT_REPLY") return { id: "draft-1" };
        if (slug === "OUTLOOK_ADD_MAIL_ATTACHMENT") {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Bun.sleep(10);
          uploaded.push(String(args.name));
          inFlight--;
        }
        return { ok: true };
      },
      async uploadFile() {
        return "s3-k";
      },
    };
    const connector = createComposioMailConnector(client as never);
    const provider = await connector.open({
      id: "acc",
      via: "composio",
      provider: "outlook",
      externalAccountId: "ca1",
      externalUserId: "u1",
    } as never);
    const attachments = Array.from({ length: 10 }, (_, i) => ({
      filename: `att-${i}.txt`,
      contentType: "text/plain",
      data: new Uint8Array([65]),
    }));
    await provider.createDraft({
      to: ["a@b.com"],
      cc: [],
      bcc: [],
      subject: "Re: hi",
      text: "hello",
      inReplyTo: "orig-1",
      attachments,
    });
    expect(uploaded.length).toBe(10);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(6);
  });
});

describe("secret-box redactSecrets single-pass parity", () => {
  test("matches longest-first redaction with regex metacharacters, duplicates, and <4 char exclusion", () => {
    const secrets = [
      { name: "SHORT", value: "abc" },
      { name: "PREFIX", value: "tok_1234" },
      { name: "FULL", value: "tok_1234_long" },
      { name: "DUP_FIRST", value: "same_secret" },
      { name: "DUP_SECOND", value: "same_secret" },
      { name: "META", value: "a+b*(c)[d]$^|?\\." },
    ];
    const input = "abc tok_1234_long and tok_1234 and same_secret and a+b*(c)[d]$^|?\\.";
    expect(redactSecrets(input, secrets)).toBe(
      "abc [secret:FULL] and [secret:PREFIX] and [secret:DUP_FIRST] and [secret:META]",
    );
    expect(redactSecrets("plain text", [])).toBe("plain text");
    expect(redactSecrets("only one secret_value here", [{ name: "ONE", value: "secret_value" }])).toBe(
      "only one [secret:ONE] here",
    );
  });
});
