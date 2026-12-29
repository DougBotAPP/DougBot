import { type ComposioAccount, type ComposioClient, OutboundAddressError, readCapped } from "@dougbot/adapters";
import { imageSize } from "../image-size";
import { publicHttpsFetch } from "../net-guard";
import { imageTypeOf } from "../office/package";
import type { DocsPictures } from "./native/google/docs";
import { NativeError, type NativeFile } from "./native/types";

/**
 * A Drive picture on its way into a Google Doc (docs/adr/doug-0233-google-docs-edits.md). Google takes no bytes: it
 * fetches the picture once from an address, keeps its own copy, and never asks for it again. So the address only has
 * to live for minutes, and is never the file made public:
 *
 * - on a server the internet reaches, this server's own signed link (`connectorMediaLinks`), good for `LINK_SECONDS`;
 * - on any other (a computer at home), the signed link Composio makes for a picture it stores, good for an hour
 *   (`composioImageLink`).
 */

/** What Google's Docs API takes (`InsertInlineImageRequest`). */
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_PIXELS = 25_000_000;
const MAX_LINK = 2048;
const TYPES = new Set(["image/png", "image/jpeg", "image/gif"]);
/** Long enough for Google to fetch it while the edit is applied, retries included. */
export const LINK_SECONDS = 600;

const CREATE_ACTION = "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN";
/** The document Composio leaves, named so whoever finds it in their Google Drive knows it can go. */
export const helperTitle = (locale?: string | null) =>
  locale?.toLowerCase().startsWith("pt")
    ? "DougBot: imagem temporária (pode apagar)"
    : "DougBot: temporary picture (can be deleted)";

type Picture = Omit<NativeFile, "version">;

const refused = (message: string) => new NativeError("connector.refused", `${message} Nothing was changed.`);

/** The picture's real type and size, read from its bytes: refused before any card when Google wouldn't take it. */
export function checkDocsImage(file: Picture): { contentType: string; width: number; height: number } {
  const contentType = imageTypeOf(file.bytes);
  if (!contentType || !TYPES.has(contentType)) {
    throw refused(`Google Docs takes PNG, JPEG or GIF pictures, and ${file.name} isn't one.`);
  }
  if (file.bytes.byteLength >= MAX_BYTES) throw refused(`${file.name} has 50 MB or more, too large for Google Docs.`);
  const size = imageSize(file.bytes);
  if (!size) throw refused(`${file.name} can't be read as a picture.`);
  if (size.width * size.height > MAX_PIXELS) {
    throw refused(`${file.name} is ${size.width}×${size.height}, over the 25 megapixels Google Docs takes.`);
  }
  return { contentType, ...size };
}

/** An address Google can take, or null: https and short enough. */
const usable = (url: unknown) =>
  typeof url === "string" && url.length <= MAX_LINK && /^https:\/\//i.test(url) ? url : null;

/** Biggest picture fetched from the web for a document, and how long and how many redirects it may take. */
const WEB_MAX_BYTES = 20 * 1024 * 1024;
const WEB_TIMEOUT_MS = 20_000;
const WEB_REDIRECTS = 3;

/** A web picture's bytes and name: public https addresses only, each redirect checked again, its size capped. */
export async function downloadWebPicture(
  given: string,
  fetcher: typeof fetch = publicHttpsFetch(),
): Promise<{ name: string; bytes: Uint8Array; contentType: string }> {
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    throw refused(`"${given.slice(0, 80)}" isn't a web address.`);
  }
  if (url.protocol !== "https:") throw refused("Only pictures at an https:// address can be put in.");
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(WEB_TIMEOUT_MS) });
    } catch (error) {
      if (error instanceof OutboundAddressError) throw refused(`The picture's address ${url.host} isn't a public one.`);
      throw new NativeError(
        "connector.failed",
        `The picture couldn't be downloaded from ${url.host}. Nothing was changed.`,
      );
    }
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!next || hop >= WEB_REDIRECTS) throw refused(`The picture's address ${url.host} keeps sending elsewhere.`);
      url = new URL(next, url);
      if (url.protocol !== "https:") throw refused("The picture's address sends to one that isn't https.");
      continue;
    }
    if (!res.ok) throw refused(`${url.host} answered ${res.status} for the picture.`);
    const bytes = await readCapped(res, WEB_MAX_BYTES);
    if (!bytes) throw refused("The picture is over 20 MB.");
    const contentType = imageTypeOf(bytes);
    if (!contentType || !TYPES.has(contentType)) {
      throw refused(`What ${url.host} gave isn't a PNG, JPEG or GIF picture.`);
    }
    const ext = contentType === "image/jpeg" ? "jpg" : contentType.slice("image/".length);
    const last = decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) ?? "")
      .replace(/\.[a-z0-9]{2,5}$/i, "")
      .replace(/[^\p{L}\p{N} _-]+/gu, " ")
      .trim()
      .slice(0, 60);
    return { name: `${last || "imagem"} (${url.host}).${ext}`, bytes, contentType };
  }
}

/**
 * A link for a picture through Composio, for a server the internet can't reach. Composio only makes one while it
 * creates a document from Markdown with the picture in it, and says it back in the requests it sent: `helperId` is
 * that document, left in the account's Google Drive (Composio's Docs actions delete no file).
 */
export async function composioImageLink(
  client: Pick<ComposioClient, "executeTool" | "uploadFile">,
  account: ComposioAccount,
  file: Picture,
  opts: { version?: string; locale?: string | null } = {},
): Promise<{ url: string; helperId: string | null }> {
  const { contentType } = checkDocsImage(file);
  const name = `picture.${contentType === "image/jpeg" ? "jpg" : contentType.slice("image/".length)}`;
  const s3key = await client.uploadFile(
    { toolkit: account.toolkit, slug: CREATE_ACTION, filename: name, contentType },
    file.bytes,
  );
  const made = (await client.executeTool(
    CREATE_ACTION,
    account,
    {
      title: helperTitle(opts.locale),
      markdown_text: `![picture](attachment://${name})`,
      image_assets: [{ name, file: { name, mimetype: contentType, s3key } }],
    },
    opts.version,
  )) as { documentId?: unknown; request_data?: unknown } | null;
  const requests = Array.isArray(made?.request_data) ? made.request_data : [];
  const url = requests.map((r) => usable(r?.insertInlineImage?.uri)).find((u) => u !== null);
  if (!url) throw new NativeError("connector.failed", "Composio gave no link for the picture. Nothing was changed.");
  return { url, helperId: typeof made?.documentId === "string" ? made.documentId : null };
}

/**
 * The address Google fetches a picture from: ours when the internet reaches this server; `fallback`'s only when it
 * doesn't (`own` answers null), as that one leaves a document in the person's Google Drive.
 */
export async function docsImageLink(
  own: ((seconds: number) => Promise<string | null>) | null,
  fallback: (() => Promise<{ url: string; helperId: string | null }>) | null,
): Promise<{ url: string; helperId: string | null }> {
  const link = await own?.(LINK_SECONDS);
  if (link) {
    const url = usable(link);
    if (!url) throw refused("This server's link for the picture isn't one Google takes.");
    return { url, helperId: null };
  }
  if (fallback) return fallback();
  throw refused("Google can't fetch a picture from this server, because the internet doesn't reach it.");
}

/**
 * The Drive pictures one call of `docs_edit` may put in a document: read as the agent, at one version, and their link
 * made once however many times the write is tried again. `fallback`: another way to a link through the account that
 * writes, for a server the internet doesn't reach; none: such a server refuses the picture before any card.
 */
export function docsPictures(deps: {
  file(id: string, version?: number): Promise<NativeFile>;
  own(id: string, options: { seconds: number; version: number }): Promise<string | null>;
  fallback?(file: NativeFile, connectionId: string): Promise<{ url: string; helperId: string | null }>;
  /** Saves a picture downloaded from the web as the agent's file: its id. None: web pictures are refused. */
  save?(file: { name: string; bytes: Uint8Array; contentType: string; source: string }): Promise<string>;
  /** How the web is reached (tests). */
  fetcher?: typeof fetch;
}): DocsPictures {
  const saved = new Map<string, Promise<string>>();
  const files = new Map<string, Promise<NativeFile>>();
  const links = new Map<string, Promise<string>>();
  const ownLinks = new Map<string, Promise<string>>();
  const read = (id: string, version?: number) => {
    const key = `${id}:${version ?? ""}`;
    const existing = files.get(key);
    if (existing) return existing;
    const file = deps.file(id, version);
    file.catch(() => files.delete(key));
    files.set(key, file);
    return file;
  };
  const own = (id: string, version: number) => (seconds: number) => deps.own(id, { seconds, version });
  const ownLink = (id: string, version: number) => {
    const key = `${id}:${version}`;
    const existing = ownLinks.get(key);
    if (existing) return existing;
    const made = docsImageLink(own(id, version), null).then((res) => res.url);
    made.catch(() => ownLinks.delete(key));
    ownLinks.set(key, made);
    return made;
  };
  const { save } = deps;
  return {
    ...(save
      ? {
          fromWeb(url: string) {
            const known = saved.get(url);
            if (known) return known;
            const made = downloadWebPicture(url, deps.fetcher).then((file) => save({ ...file, source: url }));
            made.catch(() => saved.delete(url));
            saved.set(url, made);
            return made;
          },
        }
      : {}),
    async read(id, version) {
      const file = await read(id, version);
      const { width, height } = checkDocsImage(file);
      if (!deps.fallback) await ownLink(id, file.version);
      return { artifactId: id, version: file.version, name: file.name, pixels: { width, height } };
    },
    link(via, id, version) {
      if (!deps.fallback) return ownLink(id, version);
      const key = `${via.connectionId}:${id}:${version}`;
      const existing = links.get(key);
      if (existing) return existing;
      const { fallback } = deps;
      const link = docsImageLink(own(id, version), async () =>
        fallback(await read(id, version), via.connectionId),
      ).then((made) => made.url);
      link.catch(() => links.delete(key));
      links.set(key, link);
      return link;
    },
  };
}
