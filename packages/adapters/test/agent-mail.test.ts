import { expect, test } from "bun:test";
import {
  AGENT_MAIL_HEADERS,
  AgentMailSignatureError,
  inboundAttachment,
  inboundAttachments,
  parseInboundMail,
  signAgentMail,
  verifyAgentMail,
} from "../src/agent-mail";

const SECRET = "s".repeat(40);
const enc = (s: string) => new TextEncoder().encode(s);

function signed(body: Uint8Array, to = "doug@agents.example.com", at = new Date(), secret = SECRET) {
  const timestamp = String(Math.floor(at.getTime() / 1000));
  return new Headers({
    [AGENT_MAIL_HEADERS.timestamp]: timestamp,
    [AGENT_MAIL_HEADERS.delivery]: "0b7f1d2e-delivery",
    [AGENT_MAIL_HEADERS.to]: to,
    [AGENT_MAIL_HEADERS.from]: "Ana@Example.com",
    [AGENT_MAIL_HEADERS.signature]: signAgentMail(secret, timestamp, "0b7f1d2e-delivery", to, body),
  });
}

test("a signed message verifies and says its delivery, recipient and sender", () => {
  const body = enc("Subject: hi\r\n\r\nhello");
  expect(verifyAgentMail(SECRET, signed(body), body)).toEqual({
    delivery: "0b7f1d2e-delivery",
    to: "doug@agents.example.com",
    from: "ana@example.com",
  });
});

test("another secret, another body, another recipient or an old time is refused", () => {
  const body = enc("Subject: hi\r\n\r\nhello");
  expect(() => verifyAgentMail(SECRET, signed(body, undefined, undefined, "x".repeat(40)), body)).toThrow(
    AgentMailSignatureError,
  );
  expect(() => verifyAgentMail(SECRET, signed(body), enc("Subject: hi\r\n\r\nchanged"))).toThrow(
    AgentMailSignatureError,
  );
  const headers = signed(body);
  headers.set(AGENT_MAIL_HEADERS.to, "other@agents.example.com");
  expect(() => verifyAgentMail(SECRET, headers, body)).toThrow(AgentMailSignatureError);
  expect(() => verifyAgentMail(SECRET, signed(body, undefined, new Date(Date.now() - 10 * 60_000)), body)).toThrow(
    AgentMailSignatureError,
  );
});

const MIME = [
  'From: "Ana Souza" <Ana@Example.com>',
  "To: doug@agents.example.com",
  "Cc: team@example.com",
  "Subject: =?UTF-8?Q?Or=C3=A7amento?=",
  "Date: Thu, 03 Dec 2026 10:00:00 -0300",
  "Message-ID: <m1@example.com>",
  "References: <m0@example.com>",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="b"',
  "",
  "--b",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<p>Ol&aacute;, segue o <b>or&ccedil;amento</b>.</p>",
  "--b",
  'Content-Type: application/pdf; name="orcamento.pdf"',
  'Content-Disposition: attachment; filename="orcamento.pdf"',
  "Content-Transfer-Encoding: base64",
  "",
  Buffer.from("%PDF-1.4 fake").toString("base64"),
  "--b--",
  "",
].join("\r\n");

test("a raw message is read into its people, subject, text, thread and attachments", async () => {
  const mail = await parseInboundMail(enc(MIME));
  expect(mail.from).toEqual({ name: "Ana Souza", address: "ana@example.com" });
  expect(mail.to).toEqual([{ address: "doug@agents.example.com" }]);
  expect(mail.cc).toEqual([{ address: "team@example.com" }]);
  expect(mail.subject).toBe("Orçamento");
  expect(mail.date).toBe("2026-12-03T13:00:00.000Z");
  expect(mail.text).toContain("Olá, segue o orçamento.");
  expect(mail.messageIdHeader).toBe("<m1@example.com>");
  expect(mail.references).toEqual(["<m0@example.com>"]);
  expect(mail.attachments).toEqual([{ index: 0, filename: "orcamento.pdf", contentType: "application/pdf", size: 13 }]);
  const file = await inboundAttachment(enc(MIME), 0);
  expect(new TextDecoder().decode(file?.data)).toBe("%PDF-1.4 fake");
  expect(await inboundAttachment(enc(MIME), 1)).toBeNull();
});

test("a message with no date or subject still reads", async () => {
  const at = new Date("2026-12-04T12:00:00Z");
  const mail = await parseInboundMail(enc("From: a@b.com\r\n\r\njust text"), at);
  expect(mail.subject).toBe("");
  expect(mail.date).toBe(at.toISOString());
  expect(mail.text).toBe("just text");
  expect(mail.attachments).toEqual([]);
});

test("inboundAttachments reads several attachments in one pass in the requested order", async () => {
  const multi = [
    "From: a@b.com",
    "To: doug@agents.example.com",
    "Subject: Files",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="x"',
    "",
    "--x",
    'Content-Type: text/plain; name="first.txt"',
    'Content-Disposition: attachment; filename="first.txt"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("one").toString("base64"),
    "--x",
    'Content-Type: text/plain; name="second.txt"',
    'Content-Disposition: attachment; filename="second.txt"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("two").toString("base64"),
    "--x--",
    "",
  ].join("\r\n");
  expect(await inboundAttachments(enc(multi), [])).toEqual([]);
  const files = await inboundAttachments(enc(multi), [1, 5, 0]);
  expect(files.map((f) => [f.filename, new TextDecoder().decode(f.data)])).toEqual([
    ["second.txt", "two"],
    ["first.txt", "one"],
  ]);
});
