/**
 * This instance's name, in one place. The fork follows the project it comes from every day, and each merge brings
 * new text that names that project: instead of editing every string (and resolving the same conflict every day),
 * the text is renamed where it leaves for a person: the apps' strings, the help pages, the emails, the pushes.
 *
 * What is never renamed: an address (`https://agentes.chat/install`, `ping@agentes.chat`, `app.agentes.chat`,
 * `/Applications/agentes.chat.app`), and the legal attribution (NOTICE, TRADEMARKS, the terms), which must keep
 * naming the project and its company. Those never go through `brandText`, or go through and stay as written.
 */
export const BRAND_NAME = "DougBot";

/** The name of the project this instance is based on, as its own text writes it. */
export const UPSTREAM_NAME = "agentes.chat";

/**
 * The name this server's client gives the product (`clients/<code>/config.json`, ADR doug-0032), set once by each app
 * when it learns it (the web before its strings load). Null: the build's own name. Module state on purpose: every
 * string and every signature goes through `brandText`/`brandName`, and passing the name through every call would leave
 * the one the app doesn't know about still saying the build's name.
 */
let clientProductName: string | null = null;

/** The product's name here: the client's, else this build's. */
export const brandName = (): string => clientProductName ?? BRAND_NAME;

/** Everything told when the name changes: a component that shows it asks again (`subscribeBrand`). */
const listeners = new Set<() => void>();

/**
 * Sets the client's name for everything drawn from now on (`brandName`, and the strings `brandTree` builds after it).
 * Called by an app once it read `GET /me` or `GET /api/instance`; a server with no client leaves it as it is. A name
 * equal to the build's, or blank, clears it. Sets nothing when the name is already that one, so a component that
 * re-reads it (a render, a second screen) never loops.
 */
export function setClientProductName(name: string | null | undefined): void {
  const next = name?.trim() || null;
  const value = next === BRAND_NAME ? null : next;
  if (value === clientProductName) return;
  clientProductName = value;
  for (const heard of listeners) heard();
}

/**
 * Calls `heard` whenever the product's name changes, and stops when the returned function is called: what
 * `useSyncExternalStore` takes, so a signature (`Logo`) redraws on its own once the client's name arrives, wherever
 * it is on the screen and without a prop carrying it down.
 */
export function subscribeBrand(heard: () => void): () => void {
  listeners.add(heard);
  return () => {
    listeners.delete(heard);
  };
}

/**
 * The upstream name as a word: not after a letter, digit or one of `@ . / : -` (an email, a subdomain, a path, a
 * scheme) and not before a letter, digit, `/` or a dot that goes on (`agentes.chat.app`, `agentes.chat/x`). A dot
 * that ends the sentence is fine, and so is a hyphen that glues a noun on (`agentes.chat-Server`, `agentes.chat-mu`):
 * those are words a person reads, not an address, since a host can't follow its name with a hyphen and a letter. The
 * character before is captured, not looked behind, for old engines.
 */
const PRODUCT_WORD = /(^|[^\w@./:-])(?:agentes\.chat(?![\w/]|\.\w)|(?:agentes-chat|DougBot)(?![\w/-]|\.\w))/g;

/** Keep the Cloud offering's own name and the attribution required by NOTICE on every client. */
export const KEPT_KEYS: ReadonlySet<string> = new Set(["hosting.cloud.name", "settings.about.basedOn"]);

/** Catalog keys can be nested, dotted or prefixed by their language. Match whole segments only. */
function keptKey(path: readonly string[]): boolean {
  const full = `.${path.join(".")}`;
  for (const key of KEPT_KEYS) if (full.endsWith(`.${key}`)) return true;
  return false;
}

/**
 * The vendor's own phrases inside a sentence, held out of the rename: "DougBot Cloud", "DougBot plan". They name what
 * the vendor sells, not the product the client runs, so a client's name never stands in them — "Padaria Aurora Cloud"
 * would name another company's cloud. The languages put the noun first or the article between ("plano do DougBot"), so
 * the phrase is matched up to the name's end and the article before it is read as part of the words that follow.
 */
const VENDOR_PHRASES = /\bDougBot\s+(?:Cloud|plan)\b|\bplan(?:o|os)?\s+d[oa]s?\s+DougBot\b/gi;

/** Replace only original words, leaving existing client names, vendor phrases and literal dollar signs intact. */
export function brandText(text: string): string {
  if (!text.includes("agentes") && (!clientProductName || !text.includes(BRAND_NAME))) return text;
  const name = brandName();
  const vendor = clientProductName ? text.matchAll(VENDOR_PHRASES) : undefined;
  // Matches arrive in order, so neither search needs to revisit an earlier phrase.
  let phrase = vendor?.next().value;
  let at = clientProductName && (name.includes(BRAND_NAME) || name.includes("agentes")) ? text.indexOf(name) : -1;
  return text.replace(PRODUCT_WORD, (match, before: string, offset: number) => {
    const start = offset + before.length;
    const end = offset + match.length;
    while (phrase && phrase.index + phrase[0].length < end) phrase = vendor?.next().value;
    if (phrase && phrase.index <= start) return match;
    while (at >= 0 && at + name.length < end) at = text.indexOf(name, at + 1);
    if (at >= 0 && at <= start) return match;
    return before + name;
  });
}

export function brandLeaf(text: string, path: readonly string[]): string {
  const renamed = brandText(text);
  return renamed !== text && keptKey(path) ? text : renamed;
}

/**
 * Every string of a tree of words (objects, arrays) through `brandText`. A branch with nothing to rename comes back
 * as the same object, so a tree that never names the product is returned untouched. Functions and other values stay.
 * A key in `KEPT_KEYS` names the vendor, not the product, and its string stays as written.
 */
export function brandTree<T>(tree: T, path: readonly string[] = [], index?: WeakMap<object, string[]>): T {
  const stack = [...path];
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return brandLeaf(node, stack);
    if (node && typeof node === "object") {
      let out: object | undefined;
      const record = node as Record<string, unknown>;
      // Immutable catalogs opt in. Keep candidate keys, never rendered words or a path-dependent decision.
      const keys = index?.get(node);
      const candidates = index && !keys ? ([] as string[]) : undefined;
      for (const key of keys ?? Object.keys(record)) {
        const value = record[key];
        if (candidates && typeof value === "string" && !value.includes(BRAND_NAME) && !value.includes("agentes"))
          continue;
        stack.push(key);
        const next = walk(value);
        stack.pop();
        if (
          candidates &&
          (typeof value === "string" || (value && typeof value === "object" && index?.get(value)?.length))
        )
          candidates.push(key);
        if (next === value) continue;
        out ??= Array.isArray(node) ? node.slice() : { ...record };
        (out as Record<string, unknown>)[key] = next;
      }
      if (candidates) index?.set(node, candidates);
      return out ?? node;
    }
    return node;
  };
  return walk(tree) as T;
}
