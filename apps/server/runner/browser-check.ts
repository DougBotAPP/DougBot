import type { MachineReplies, SiteCheck } from "@dougbot/adapters/machine-protocol";
import type { StreamSocket } from "./browser";

/**
 * A site's check (CAPTCHA) on the agent's page: what it is and the form it guards, and an answer put back in that same
 * check (docs/adr/doug-0221-captcha-on-chosen-sites.md). Read and written from a world of its own, whose functions the
 * page can't replace; only the site's own callback is called in the page's. Nothing is clicked, submitted or disguised,
 * and no field's value is ever read but whether the check already has its answer.
 */

/** What both kinds' answers are made of (as `CAPTCHA_TOKEN` in the adapters). */
const TOKEN = /^[\w.-]{1,8192}$/;
const CALL_MS = 5_000;

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** One tab's DevTools socket, for a few calls. */
export interface CheckPage {
  call(method: string, params?: Json): Promise<Json | null>;
  close(): void;
}

/** Null when the tab couldn't be reached. */
export function openCheckPage(url: string, connect: (url: string) => StreamSocket): Promise<CheckPage | null> {
  return new Promise((resolve) => {
    const waiting = new Map<number, (answer: Json | null) => void>();
    let nextId = 1;
    let socket: StreamSocket;
    const end = () => {
      clearTimeout(timer);
      for (const done of [...waiting.values()]) done(null);
      resolve(null);
    };
    const timer = setTimeout(() => {
      end();
      socket?.close();
    }, CALL_MS);
    try {
      socket = connect(url);
    } catch {
      return end();
    }
    socket.onerror = end;
    socket.onclose = end;
    socket.onmessage = ({ data }) => {
      try {
        const msg: unknown = JSON.parse(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString());
        if (isRecord(msg) && typeof msg.id === "number")
          waiting.get(msg.id)?.(isRecord(msg.result) ? msg.result : null);
      } catch {
        // not an answer
      }
    };
    socket.onopen = () => {
      clearTimeout(timer);
      resolve({
        call: (method, params = {}) =>
          new Promise((done) => {
            const id = nextId++;
            const late = setTimeout(() => finish(null), CALL_MS);
            const finish = (answer: Json | null) => {
              clearTimeout(late);
              waiting.delete(id);
              done(answer);
            };
            waiting.set(id, finish);
            try {
              socket.send(JSON.stringify({ id, method, params }));
            } catch {
              finish(null);
            }
          }),
        close: () => socket.close(),
      });
    };
  });
}

/** Runs `expression` in a world of our own on the page's main frame; undefined when it couldn't. */
async function apart(page: CheckPage, expression: string): Promise<unknown> {
  const tree = await page.call("Page.getFrameTree");
  const frame = isRecord(tree?.frameTree) && isRecord(tree.frameTree.frame) ? tree.frameTree.frame.id : undefined;
  if (typeof frame !== "string") return undefined;
  const world = await page.call("Page.createIsolatedWorld", { frameId: frame, worldName: "dougbot-check" });
  if (typeof world?.executionContextId !== "number") return undefined;
  const answer = await page.call("Runtime.evaluate", {
    expression,
    contextId: world.executionContextId,
    returnByValue: true,
  });
  return answer && answer.exceptionDetails === undefined && isRecord(answer.result) ? answer.result.value : undefined;
}

/** Finds the page's checks. Shared by both scripts, so an answer goes to exactly what was read. */
const FIND = `
  const RESPONSES = '[name="cf-turnstile-response"],[name="g-recaptcha-response"],[name="h-captcha-response"]';
  const text = (v, n) => String(v ?? "").replace(/\\s+/g, " ").trim().slice(0, n);
  const checks = [];
  for (const el of document.querySelectorAll(".cf-turnstile,.g-recaptcha,.h-captcha,[data-sitekey]")) {
    if (checks.some((c) => c.el.contains(el))) continue;
    const kind = el.matches(".cf-turnstile") || el.querySelector('[name="cf-turnstile-response"]') ? "turnstile"
      : el.matches(".h-captcha") || el.querySelector('[name="h-captcha-response"]') ? "hcaptcha"
      : el.matches(".g-recaptcha") || el.querySelector('[name="g-recaptcha-response"]') ? "recaptcha_v2" : "other";
    checks.push({ el, kind });
  }
  // One drawn by a script, with nothing on the page that says its key: seen, never read.
  for (const field of document.querySelectorAll(RESPONSES))
    if (!checks.some((c) => c.el.contains(field) || (c.el.form ?? c.el.closest("form")) === field.form && field.form))
      checks.push({ el: field, kind: "other" });
  const scripts = [...document.scripts].map((s) => s.src);
  const google = scripts.filter((s) => /\\/recaptcha\\/(api|enterprise)\\.js/.test(s));
  const scored = google.some((s) => /enterprise\\.js/.test(s) || /[?&]render=(?!explicit|onload)/.test(s));
  for (const c of checks) if (c.kind === "recaptcha_v2" && scored) c.kind = "other";
  const fieldOf = (c) => {
    const name = c.kind === "turnstile" ? "cf-turnstile-response" : "g-recaptcha-response";
    const form = c.el.closest("form");
    const all = [...(form ?? document).querySelectorAll('[name="' + name + '"]')];
    return c.el.querySelector('[name="' + name + '"]') ?? (all.length === 1 ? all[0] : null);
  };
`;

const READ = `(() => {${FIND}
  if (checks.length === 0) return { found: false, why: "none" };
  if (checks.length > 1) return { found: false, why: "many" };
  const c = checks[0];
  // With no form around it, everything on the page counts.
  const root = c.el.closest("form") ?? document;
  const label = (f) => text([...(f.labels ?? [])].map((l) => l.textContent).join(" ") || f.getAttribute("aria-label") || f.getAttribute("placeholder"), 120);
  const inputs = new Set([...root.querySelectorAll("input,select,textarea"), ...document.querySelectorAll('input[type="password"]')]);
  // The ones of this form drawn elsewhere on the page.
  if (root !== document) for (const f of document.querySelectorAll("input[form],select[form],textarea[form]")) if (f.form === root) inputs.add(f);
  // Fields kept in a component of their own can't be told from here.
  for (const el of document.querySelectorAll("*")) if (el.shadowRoot?.querySelector("input,select,textarea,button")) return { found: false, why: "unreadable" };
  const buttons = [...root.querySelectorAll('button,input[type="submit"],input[type="button"],input[type="image"],[role="button"]')];
  const fields = [...inputs].filter((f) => !f.matches(RESPONSES) && !["submit", "button", "image", "reset"].includes(f.type));
  if (fields.length > 60 || buttons.length > 60) return { found: false, why: "unreadable" };
  const attr = (n) => c.el.getAttribute(n) || undefined;
  return {
    found: true,
    url: location.href,
    kind: c.kind,
    siteKey: attr("data-sitekey") ?? "",
    action: attr("data-action"),
    data: attr("data-cdata"),
    invisible: attr("data-size") === "invisible",
    answered: Boolean(fieldOf(c)?.value),
    fields: fields.map((f) => ({
      type: text(f.type, 30),
      name: text((f.getAttribute("name") ?? "") + " " + f.id, 120),
      autocomplete: text(f.getAttribute("autocomplete"), 80),
      label: label(f),
    })),
    buttons: [
      ...buttons.map((b) => text(b.textContent || b.getAttribute("value") || b.getAttribute("aria-label"), 120)),
      ...(root === document ? [] : [text(["name", "id", "action"].map((n) => root.getAttribute(n)).join(" "), 300)]),
    ].filter(Boolean),
  };
})()`;

/** The check on the page, or why there is none to read. */
export async function readCheck(page: CheckPage): Promise<SiteCheck> {
  const raw = await apart(page, READ);
  if (!isRecord(raw)) return { found: false, why: "unreadable" };
  if (raw.found !== true)
    return { found: false, why: raw.why === "none" || raw.why === "many" ? raw.why : "unreadable" };
  // Our own script's answer, from a world the page can't reach: its shape is known.
  return raw as unknown as SiteCheck;
}

/** Whether a check read again is the one read before. */
export const sameCheck = (a: SiteCheck, b: SiteCheck) =>
  a.found && b.found && a.url === b.url && a.kind === b.kind && a.siteKey === b.siteKey && a.action === b.action;

/** Puts `token` in the check `held`, if the page still has that very one with no answer. */
export async function answerCheck(
  page: CheckPage,
  held: SiteCheck,
  token: string,
): Promise<Extract<MachineReplies["browser.check"], { applied: boolean }>> {
  if (!TOKEN.test(token)) return { applied: false, why: "token" };
  const now = await readCheck(page);
  if (!sameCheck(held, now)) return { applied: false, why: "changed" };
  if (now.found && now.answered) return { applied: false, why: "answered" };
  const put = await apart(
    page,
    `(() => {${FIND}
      const c = checks.length === 1 ? checks[0] : null;
      const field = c && fieldOf(c);
      if (field) {
        field.value = ${JSON.stringify(token)};
        for (const type of ["input", "change"]) field.dispatchEvent(new Event(type, { bubbles: true }));
      }
      return { field: Boolean(field), callback: c?.el.getAttribute("data-callback") ?? "" };
    })()`,
  );
  if (!isRecord(put)) return { applied: false, why: "changed" };
  const name = typeof put.callback === "string" && /^[\w$]+(\.[\w$]+){0,5}$/.test(put.callback) ? put.callback : null;
  let called = false;
  if (name) {
    // The page's own function, in the page's own world. It may leave the page, so no answer isn't a failure.
    const answer = await page.call("Runtime.evaluate", {
      expression: `(() => {
        const f = ${JSON.stringify(name)}.split(".").reduce((o, k) => o?.[k], window);
        if (typeof f !== "function") return false;
        setTimeout(() => f(${JSON.stringify(token)}), 0);
        return true;
      })()`,
      returnByValue: true,
    });
    called = isRecord(answer?.result) && answer.result.value === true;
  }
  return put.field === true || called ? { applied: true } : { applied: false, why: "no_field" };
}
