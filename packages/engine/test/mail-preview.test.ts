import { expect, test } from "bun:test";
import { approvalEmail, mailDetail, parseMailDetail, withoutReplyPrefix } from "../src";
import { sendCard } from "../src/mail/card";

test("a mail approval's detail reads back as the email it writes", () => {
  const preview = {
    from: "support@acme.com",
    to: ["ana@acme.com", "bia@acme.com"],
    cc: ["boss@acme.com"],
    bcc: [],
    subject: "Re: Question: a long one",
    body: "Hi Ana,\n\nThanks!\n\nSupport",
    original: { subject: "Question: a long one", from: "ana@acme.com" },
  };
  expect(parseMailDetail(mailDetail(preview))).toEqual(preview);
  expect(parseMailDetail(mailDetail({ ...preview, cc: [], original: null }))).toEqual({
    ...preview,
    cc: [],
    original: null,
  });
  // A sender nobody read stays unknown.
  expect(parseMailDetail(mailDetail({ ...preview, original: { subject: "Question", from: null } }))?.original).toEqual({
    subject: "Question",
    from: null,
  });
});

test("other details aren't read as an email", () => {
  expect(parseMailDetail('{"body":"Hi","subject":"Hello"}')).toBeNull();
  expect(parseMailDetail("Moves the message to the trash of support@acme.com.")).toBeNull();
  expect(parseMailDetail("")).toBeNull();
});

test("the answered subject drops its reply prefixes", () => {
  expect(withoutReplyPrefix("Re: RE: Question")).toBe("Question");
  expect(withoutReplyPrefix("Fwd: Res: Pedido")).toBe("Pedido");
  expect(withoutReplyPrefix("Rental")).toBe("Rental");
});

test("the files an email carries come back by name", () => {
  const preview = {
    from: "a@acme.com",
    to: ["b@acme.com"],
    cc: [],
    bcc: [],
    subject: "Docs",
    body: "Hi",
    attachments: ["one, two.pdf", "b.csv"],
    original: null,
  };
  expect(parseMailDetail(mailDetail(preview))).toEqual(preview);
});

test("a long email's approval shows its whole text, not the detail's start", () => {
  const body = Array.from({ length: 40 }, (_, i) => `${i + 1}. Um ponto da resposta, explicado com calma.`).join("\n");
  const preview = {
    from: "a@acme.com",
    to: ["b@acme.com"],
    cc: [],
    bcc: [],
    subject: "Re: Pendências",
    body,
    original: null,
  };
  const { detail } = sendCard("send", preview);
  // The stored detail keeps only the start…
  expect(parseMailDetail(detail)?.body.length).toBeLessThan(body.length);
  const mailbox = { address: "a@acme.com", provider: "imap", preset: null };
  // …and the card reads the call's own text, whole.
  expect(
    approvalEmail(
      { tool: "mail_send", detail, params: { to: ["b@acme.com"], subject: "Re: Pendências", body } },
      mailbox,
    )?.body,
  ).toBe(body);
  // With no text in the call, the detail's.
  expect(approvalEmail({ tool: "mail_send", detail, params: {} }, mailbox)?.body).toBe(parseMailDetail(detail)?.body);
});
