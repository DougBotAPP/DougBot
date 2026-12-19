import { describe, expect, test } from "bun:test";
import type { MessageStructureObject } from "imapflow";
import { listAttachments } from "../src/imap-parse";

// Apple Mail, iOS Mail and some business clients send a named PDF or photo as `inline`.
describe("inline parts with a filename", () => {
  test("a PDF sent inline with a filename is an attachment", () => {
    const structure: MessageStructureObject = {
      type: "multipart/mixed",
      childNodes: [
        { part: "1", type: "text/plain" },
        {
          part: "2",
          type: "application/pdf",
          disposition: "inline",
          dispositionParameters: { filename: "Contrato.pdf" },
          encoding: "base64",
          size: 400,
        },
      ],
    };
    expect(listAttachments(structure)).toEqual([
      { id: "2", filename: "Contrato.pdf", contentType: "application/pdf", size: 300 },
    ]);
  });

  test("a photo sent inline with a name and no Content-ID is an attachment", () => {
    const structure: MessageStructureObject = {
      type: "multipart/mixed",
      childNodes: [
        { part: "1", type: "text/html" },
        { part: "2", type: "image/jpeg", disposition: "inline", parameters: { name: "IMG_0042.jpg" }, size: 8 },
      ],
    };
    expect(listAttachments(structure).map((a) => a.filename)).toEqual(["IMG_0042.jpg"]);
  });

  test("an inline image the HTML body points at (Content-ID) stays out", () => {
    const structure: MessageStructureObject = {
      type: "multipart/related",
      childNodes: [
        { part: "1", type: "text/html" },
        { part: "2", type: "image/png", disposition: "inline", parameters: { name: "logo.png" }, id: "<logo>" },
      ],
    };
    expect(listAttachments(structure)).toEqual([]);
  });
});
