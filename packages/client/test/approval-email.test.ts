import { describe, expect, test } from "bun:test";
import type { ApprovalEmail } from "../src/api/types";
import { emailFileNote, emailFiles, fromMailbox, missesFile } from "../src/lib/approval-email";

const email = (over: Partial<ApprovalEmail> = {}): ApprovalEmail => ({
  verb: "send",
  mailbox: "acme",
  provider: "Acme Mail",
  from: "billing@acme.com",
  to: ["ana@example.com"],
  cc: [],
  bcc: [],
  subject: "Invoice 7",
  body: "Hello.",
  original: null,
  ...over,
});
const pdf = { name: "invoice.pdf", contentType: "application/pdf", bytes: 93_184, artifactId: null };

describe("an email's files on its request", () => {
  test("words that speak of an attachment with none on it are told, in any of the app's languages", () => {
    for (const body of ["Segue a fatura em anexo.", "The invoice is attached.", "Adjunto la factura.", "Im Anhang."])
      expect(missesFile(email({ body }))).toBe(true);
    for (const body of ["Segue o link da fatura.", "Two attachés will join us.", "A anexação do terreno."])
      expect(missesFile(email({ body }))).toBe(false);
  });

  test("never with a file on it, on a forward, nor for a quoted message's words", () => {
    const body = "Segue a fatura em anexo.";
    expect(missesFile(email({ body, files: [pdf] }))).toBe(false);
    expect(missesFile(email({ body, attachments: ["invoice.pdf"] }))).toBe(false);
    expect(missesFile(email({ body, verb: "forward" }))).toBe(false);
    expect(missesFile(email({ body: `Obrigado!\n> ${body}` }))).toBe(false);
  });

  test("an older server's names still show, and a tile says the type and the size it knows", () => {
    expect(emailFiles(email({ attachments: ["a.pdf"] }))).toEqual([
      { name: "a.pdf", contentType: null, bytes: null, artifactId: null },
    ]);
    expect(emailFileNote("pt-BR", pdf)).toMatch(/^PDF · 9[13]\s?kB$/i);
    expect(emailFileNote("pt-BR", { ...pdf, name: "", bytes: null })).toBe("PDF");
    expect(emailFileNote("pt-BR", { ...pdf, name: "", contentType: null, bytes: null })).toBe("");
  });

  test("a connected app's email keeps the app's own mark, a mailbox's has the envelope", () => {
    expect(fromMailbox({ email: email(), connector: "custom:1" })).toBe(false);
    expect(fromMailbox({ email: email(), connector: "email" })).toBe(true);
    expect(fromMailbox({ email: null, connector: null })).toBe(false);
  });
});
