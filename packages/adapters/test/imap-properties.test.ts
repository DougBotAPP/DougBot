import { expect, test } from "bun:test";
import type { MessageStructureObject } from "imapflow";
import { findTextPart, listAttachments, pickNewest, summaryFromMeta } from "../src/imap-parse";

test("d414c18673: inline files without a Content-ID belong to attachments, never to the snippet", () => {
  for (const type of ["text/plain", "text/html", "application/pdf", "image/jpeg"])
    for (const name of [{ parameters: { name: "file" } }, { dispositionParameters: { filename: "file" } }])
      for (const disposition of ["inline", "INLINE", "attachment", undefined])
        for (const id of ["<cid>", undefined]) {
          const leaf = { part: "2.1", type, disposition, id, ...name };
          const attached = !id || disposition?.toLowerCase() !== "inline";
          for (const body of [[], [{ type: "text/html", part: "1" }]]) {
            const bodyStructure: MessageStructureObject = {
              type: "multipart/mixed",
              childNodes: [...body, { type: "multipart/related", childNodes: [leaf] }],
            };
            expect(listAttachments(bodyStructure).map((f) => f.id)).toEqual(attached ? ["2.1"] : []);
            expect(summaryFromMeta({ uid: 1, flags: [], bodyStructure }, "INBOX", 1, "").hasAttachments).toBe(attached);
            if (attached) expect(findTextPart(bodyStructure)?.part).toBe(body[0]?.part);
          }
        }
});

test("forwarded messages stay opaque, summary stops at the first file, list keeps wire order", () => {
  const inner = { type: "message/rfc822", part: "2", childNodes: [{ type: "text/plain", part: "2.1" }] };
  let reads = 0;
  const bodyStructure = {
    type: "multipart/mixed",
    childNodes: [
      { type: "text/html", part: "1" },
      inner,
      {
        get type() {
          reads++;
          return "image/png";
        },
        part: "3",
        disposition: "attachment",
      },
    ],
  };
  expect(summaryFromMeta({ uid: 1, flags: [], bodyStructure }, "INBOX", 1, "").hasAttachments).toBe(true);
  expect(reads).toBe(0);
  expect(findTextPart(bodyStructure)?.part).toBe("1");
  expect(listAttachments(bodyStructure).map((f) => f.id)).toEqual(["2", "3"]);
});

test("newest UIDs match a descending distinct sort for all short lists and interleaved pages", () => {
  const check = (uids: number[]) => {
    const snapshot = uids.slice();
    const sorted = [...new Set(uids)].sort((a, b) => b - a);
    for (const k of [-1, 0, 1, 2, 3, 20, 50, 51, 1.5]) expect(pickNewest(uids, k)).toEqual(sorted.slice(0, k));
    expect(uids).toEqual(snapshot);
  };
  function visit(uids: number[]) {
    check(uids);
    if (uids.length < 6) for (const id of [1, 9, 4294967295]) visit([...uids, id]);
  }
  visit([]);
  for (let n = 1; n < 80; n++) {
    const uids = Array.from({ length: 320 }, (_, i) => ((i * n) % 257) + 1);
    check(uids);
    check(uids.reverse());
  }
});
