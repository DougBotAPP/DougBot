import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { postPersonMessage, toTurns } from "../src";
import { cleanGoogleFileRef, openGoogleFileLine } from "../src/connectors/google-doc-ref";
import { type Fixture, setup } from "./fixtures";

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

describe("open Google file beside the conversation (meta.googleFile)", () => {
  test("validates Google Docs/Sheets/Slides URLs, sanitizes titles, and rejects non-Google links", () => {
    const slides = cleanGoogleFileRef({
      url: "https://docs.google.com/presentation/d/1DeckAbcdefghij/edit#slide=id.p1",
      title: "Plano\n2027\tfinal",
    });
    expect(slides).toEqual({
      url: "https://docs.google.com/presentation/d/1DeckAbcdefghij/edit#slide=id.p1",
      kind: "presentation",
      documentId: "1DeckAbcdefghij",
      title: "Plano 2027 final",
    });
    expect(openGoogleFileLine({ googleFile: slides })).toContain(
      'open beside the conversation: Google Slides presentation (title: "Plano 2027 final"), url: https://docs.google.com/presentation/d/1DeckAbcdefghij/edit#slide=id.p1',
    );
    expect(() => cleanGoogleFileRef({ url: "https://evil.example/presentation/d/1DeckAbcdefghij/edit" })).toThrow();
    expect(() => cleanGoogleFileRef({ url: "https://docs.google.com/forms/d/1FormAbcdefghij/edit" })).toThrow();
    expect(() => cleanGoogleFileRef({ url: "https://docs.google.com/document/d/e/2PACX-pub/pub" })).toThrow();
  });

  test("postPersonMessage stores meta.googleFile and toTurns hands the active file URL to the agent", async () => {
    const f = await setup();
    fixture = f;
    const url = "https://docs.google.com/spreadsheets/d/1SheetAbcdefghij/edit";
    const posted = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Soma a coluna B",
      googleFile: { url, title: "Planilha de Custos" },
    });
    const [row] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, posted.id));
    expect(row?.meta).toMatchObject({
      googleFile: {
        url,
        kind: "spreadsheets",
        documentId: "1SheetAbcdefghij",
        title: "Planilha de Custos",
      },
    });
    if (!row) throw new Error("missing message");
    const turns = JSON.stringify(toTurns([row], f.agent.id, new Map(), row.id));
    expect(turns).toContain("Google Sheets spreadsheet");
    expect(turns).toContain("Planilha de Custos");
    expect(turns).toContain(url);
  });
});
