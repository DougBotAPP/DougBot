import { describe, expect, test } from "bun:test";
import { googleDocPollMs } from "../src/api/feature-queries";
import { googleEditorUrl, googleFileLinkOf, googleFileLinksIn, googlePlaceOf } from "../src/lib/google-docs-links";

const ID = "1xLuOK6gYet_tXSHrHRO8fqnsjNessIkq2G-2k4fLVAA";

const G = "https://docs.google.com";

describe("a Google Docs, Sheets or Slides link (doug-0219)", () => {
  test("the sheet or slide a link points to; a document's, or none named: null", () => {
    expect(googlePlaceOf(`${G}/spreadsheets/d/${ID}/edit?gid=12#gid=12`)).toBe("gid=12");
    expect(googlePlaceOf(`${G}/presentation/d/${ID}/edit#slide=id.p`)).toBe("slide=id.p");
    expect(googlePlaceOf(`${G}/spreadsheets/d/${ID}/edit`)).toBeNull();
    expect(googlePlaceOf(`${G}/document/d/${ID}/edit#heading=h.abc`)).toBeNull();
    expect(googlePlaceOf(null)).toBeNull();
  });

  test("every shape of a file's address, its kind, tab and account kept", () => {
    for (const kind of ["document", "spreadsheets", "presentation"] as const)
      for (const end of ["", "/", "/edit", "/view?usp=sharing", "/preview", "/edit#gid=0"]) {
        const url = `${G}/${kind}/d/${ID}${end}`;
        expect(googleFileLinkOf(url)).toEqual({ kind, documentId: ID, tabId: null, account: null, url });
      }
    expect(googleFileLinkOf(`${G}/document/d/${ID}/edit?tab=t.0`)?.tabId).toBe("t.0");
    expect(googleFileLinkOf(`${G}/document/u/1/d/${ID}/edit?usp=sharing#heading=h.1`)?.account).toBe(1);
    expect(googleFileLinkOf(`${G}/spreadsheets/d/${ID}/edit?authuser=2`)?.account).toBe(2);
    // An address instead of a number names no place in the list.
    expect(googleFileLinkOf(`${G}/spreadsheets/d/${ID}/edit?authuser=ana%40acme.com`)?.account).toBeNull();
    expect(googleFileLinkOf(`${G}/a/acme.com/document/d/${ID}/edit`)?.documentId).toBe(ID);
  });

  test("its editor: always /edit, as the account asked for, at the same place and nothing else", () => {
    const edit = (path: string, account = 0) => googleEditorUrl(`${G}${path}`, account)?.slice(G.length);
    const doc = `/document/d/${ID}/edit`;
    expect(edit(`/document/d/${ID}/preview?usp=sharing&ouid=1`)).toBe(`${doc}?authuser=0`);
    expect(edit(`/document/u/3/d/${ID}/edit?tab=t.0#heading=h.abc`, 1)).toBe(`${doc}?tab=t.0&authuser=1#heading=h.abc`);
    expect(edit(`/document/d/${ID}/edit?resourcekey=0-x&authuser=4`, 1)).toBe(`${doc}?resourcekey=0-x&authuser=1`);
    const sheet = `/spreadsheets/d/${ID}/edit`;
    expect(edit(`${sheet}?gid=12#gid=12&range=A1:B2`)).toBe(`${sheet}?authuser=0#gid=12&range=A1:B2`);
    expect(edit(`${sheet}?gid=7`)).toBe(`${sheet}?authuser=0#gid=7`);
    expect(edit(`/presentation/d/${ID}/edit?slide=id.p2`)).toBe(`/presentation/d/${ID}/edit?authuser=0#slide=id.p2`);
    expect(edit(`/forms/d/${ID}/edit`)).toBeUndefined();
  });

  test("anything else isn't one", () => {
    for (const url of [
      `https://docs.google.com/forms/d/${ID}/edit`,
      `https://drive.google.com/file/d/${ID}/view`,
      `https://ana@docs.google.com/document/d/${ID}/edit`,
      `https://docs.google.com:8443/document/d/${ID}/edit`,
      `https://docs.google.com/document/d/e/2PACX-1vQabcdefghij/pub`,
      `https://docs.google.com.evil.com/document/d/${ID}/edit`,
      `http://docs.google.com/document/d/${ID}/edit`,
      "https://docs.google.com/document/create",
      "nada",
    ])
      expect(googleFileLinkOf(url)).toBeNull();
  });

  test("in a message: each once, in order, at most three, never inside code", () => {
    const link = (n: number) => `https://docs.google.com/document/d/documento-${n}-aaaaaa/edit`;
    const ids = (body: string) => googleFileLinksIn(body).map((l) => l.documentId);
    expect(ids(`Veja [a proposta](${link(1)}), **${link(2)}** e ${link(1)}.`)).toEqual([
      "documento-1-aaaaaa",
      "documento-2-aaaaaa",
    ]);
    expect(ids([1, 2, 3, 4].map(link).join(" "))).toHaveLength(3);
    expect(ids(`\`${link(1)}\` e \`\`\`\n${link(2)}\n\`\`\``)).toEqual([]);
    expect(ids("sem link")).toEqual([]);
    const mixed = `${G}/spreadsheets/d/${ID}/edit#gid=0 e ${G}/forms/d/${ID}x/edit e ${G}/presentation/d/${ID}y/edit`;
    expect(googleFileLinksIn(mixed).map((l) => l.kind)).toEqual(["spreadsheets", "presentation"]);
  });
});

test("a document open beside the conversation is read often while it changes, less while it doesn't", () => {
  const min = 60_000;
  expect(googleDocPollMs(0, false)).toBe(4000);
  expect(googleDocPollMs(3 * min, false)).toBe(10_000);
  expect(googleDocPollMs(45 * min, false)).toBe(30_000);
  expect(googleDocPollMs(0, true)).toBe(min);
});
