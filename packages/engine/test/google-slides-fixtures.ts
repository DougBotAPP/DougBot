import { type ComposioAccount, type ComposioClient, createFakeComposioClient } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { CONNECTOR_ALL, composioToolkitUrl, grantScopes } from "../src";
import type { RawElement, RawPage, RawPresentation } from "../src/connectors/native/google/slides-plan";
import { type Call, refusedBy } from "./composio-docs-fixtures";
import type { Fixture } from "./fixtures";

export const DECK_ID = "1DeckAbcdefghij";
export const DECK_LINK = `https://docs.google.com/presentation/d/${DECK_ID}/edit#slide=id.p`;

type Style = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: Google's own request bodies, as the tools send them.
type Body = Record<string, any>;
interface Char {
  ch: string;
  style: Style;
}

/** A text as Google keeps it: ended by a line break, one run per style; an empty one has no text at all. */
function written(chars: Char[]) {
  if (chars.length === 0) return undefined;
  const all = [...chars, { ch: "\n", style: chars.at(-1)?.style ?? {} }];
  const textElements: NonNullable<NonNullable<RawElement["shape"]>["text"]>["textElements"] = [];
  all.forEach(({ ch, style }, i) => {
    const last = textElements.at(-1);
    if (last?.textRun && JSON.stringify(last.textRun.style) === JSON.stringify(style)) {
      last.textRun.content += ch;
      last.endIndex = i + 1;
    } else textElements.push({ ...(i ? { startIndex: i } : {}), endIndex: i + 1, textRun: { content: ch, style } });
  });
  return { textElements };
}

function read(text: ReturnType<typeof written>): Char[] {
  const all = (text?.textElements ?? []).flatMap((e) =>
    (e.textRun?.content ?? "").split("").map((ch) => ({ ch, style: e.textRun?.style ?? {} })),
  );
  return all.slice(0, -1);
}

export const box = (objectId: string, text: string, type?: string, style: Style = {}): RawElement => ({
  objectId,
  shape: {
    shapeType: "TEXT_BOX",
    ...(type ? { placeholder: { type } } : {}),
    text: written(text.split("").map((ch) => ({ ch, style }))),
  },
});

/** One presentation behind Composio's Slides actions, that does what Google does with the requests used in the tests. */
export function composioSlidesMock(slides: RawPage[], owners: string[]) {
  const state = {
    deck: { presentationId: DECK_ID, title: "Plano", revisionId: "r1", slides } as RawPresentation & {
      slides: RawPage[];
    },
    owners: new Set(owners),
    calls: [] as Call[],
    revision: 1,
    /** Someone writes in it, right before the next batch reaches Google. */
    beforeWrite: null as (() => void) | null,
  };
  const find = (id: unknown) => state.deck.slides.flatMap((p) => p.pageElements ?? []).find((e) => e.objectId === id);
  const moved = () => {
    state.revision += 1;
    state.deck.revisionId = `r${state.revision}`;
  };
  /** A person's own change, as Google's editor makes it. */
  const type = (id: string, text: string) => {
    const el = find(id);
    if (el?.shape) el.shape.text = written(text.split("").map((ch) => ({ ch, style: {} })));
    moved();
  };
  const apply = (raw: Record<string, Body>) => {
    const [kind, b] = Object.entries(raw)[0] as [string, Body];
    const pages = state.deck.slides;
    const el = find(b.objectId);
    const change = (to: (chars: Char[]) => Char[]) => {
      if (!el?.shape)
        throw refusedBy("batch", 400, `The object (${b.objectId}) could not be found.`, "INVALID_ARGUMENT");
      el.shape.text = written(to(read(el.shape.text as ReturnType<typeof written>)));
    };
    const range = (n: number) => [b.textRange?.startIndex ?? 0, b.textRange?.endIndex ?? n] as const;
    if (kind === "insertText")
      change((c) => {
        const at = b.insertionIndex ?? 0;
        const style = (c[at - 1] ?? c[at])?.style ?? {};
        return [...c.slice(0, at), ...b.text.split("").map((ch: string) => ({ ch, style })), ...c.slice(at)];
      });
    else if (kind === "deleteText") change((c) => [...c.slice(0, range(c.length)[0]), ...c.slice(range(c.length)[1])]);
    else if (kind === "updateTextStyle")
      change((c) =>
        c.map((x, i) => {
          const [from, to] = range(c.length);
          if (i < from || i >= to) return x;
          return { ...x, style: b.fields === "*" ? b.style : { ...x.style, ...b.style } };
        }),
      );
    else if (kind === "createSlide")
      pages.splice(b.insertionIndex ?? pages.length, 0, {
        objectId: b.objectId,
        pageElements: (b.placeholderIdMappings ?? []).map((m: Body) => box(m.objectId, "", m.layoutPlaceholder.type)),
      });
    else if (kind === "createShape")
      pages.find((p) => p.objectId === b.elementProperties.pageObjectId)?.pageElements?.push(box(b.objectId, ""));
    else if (kind === "createImage") {
      const { pageObjectId, size, transform } = b.elementProperties;
      pages
        .find((p) => p.objectId === pageObjectId)
        ?.pageElements?.push({ objectId: b.objectId, size, transform, image: {} });
    } else if (kind === "updatePageElementTransform") {
      if (el) el.transform = b.transform;
    } else if (kind === "deleteObject") {
      state.deck.slides = pages.filter((p) => p.objectId !== b.objectId);
      for (const p of pages) p.pageElements = p.pageElements?.filter((e) => e.objectId !== b.objectId);
    } else if (kind === "updatePageProperties") {
      const page = pages.find((p) => p.objectId === b.objectId);
      if (page) page.pageProperties = b.pageProperties;
    } else throw new Error(`the mock doesn't do ${kind}`);
  };
  const executeTool = async (slug: string, account: ComposioAccount, args: Body, version?: string) => {
    state.calls.push({ slug, account: account.connectedAccountId, args, ...(version ? { version } : {}) });
    if (args.presentationId !== DECK_ID || !state.owners.has(account.connectedAccountId))
      throw refusedBy(slug, 404, "Requested entity was not found.", "NOT_FOUND");
    if (slug === "GOOGLESLIDES_PRESENTATIONS_GET") return structuredClone(state.deck);
    if (slug !== "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE") throw new Error(`unexpected action ${slug}`);
    state.beforeWrite?.();
    state.beforeWrite = null;
    if (args.writeControl?.requiredRevisionId !== state.deck.revisionId)
      throw refusedBy(
        slug,
        400,
        `The required revision ID '${args.writeControl?.requiredRevisionId}' does not match the latest revision.`,
        "INVALID_ARGUMENT",
      );
    for (const r of args.requests) apply(r);
    moved();
    return { presentationId: DECK_ID, replies: [], writeControl: { requiredRevisionId: state.deck.revisionId } };
  };
  const client = { ...createFakeComposioClient().client, executeTool } as ComposioClient;
  const text = (id: string) =>
    read(find(id)?.shape?.text as ReturnType<typeof written>)
      .map((c) => c.ch)
      .join("");
  const styleOf = (id: string) => read(find(id)?.shape?.text as ReturnType<typeof written>).map((c) => c.style);
  return {
    client,
    state,
    type,
    text,
    styleOf,
    writes: () => state.calls.filter((c) => c.slug.endsWith("BATCH_UPDATE")),
  };
}

export async function connectSlides(fx: Fixture, account: string, email: string, prefix: string) {
  const id = crypto.randomUUID();
  const [row] = await fx.db
    .insert(schema.connectorConnections)
    .values({
      id,
      orgId: fx.org.id,
      connector: `custom:${id}`,
      label: `Google Slides (${email})`,
      serverUrl: composioToolkitUrl("googleslides"),
      authType: "oauth",
      toolPrefix: prefix,
      accountLabel: email,
      composioAccountId: account,
    })
    .returning();
  if (!row) throw new Error("no connection");
  await grantScopes(fx.db, fx.org.id, fx.agent.id, [{ connectionId: row.id, scope: CONNECTOR_ALL }]);
  return row;
}
