import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SiteCheck } from "@dougbot/adapters/machine-protocol";
import type { StreamSocket } from "../../runner/browser";
import { answerCheck, type CheckPage, openCheckPage, readCheck } from "../../runner/browser-check";

setDefaultTimeout(30_000);

/** The page script against a real Chrome, on pages of our own: no check of anyone's is loaded or solved. */
const CHROME = ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"].find((p) =>
  existsSync(p),
);
const TOKEN = "0.answer_of-the.check";
const turnstile = (attrs = "") =>
  `<div class="cf-turnstile" data-sitekey="0xKEY" ${attrs}><input type="hidden" name="cf-turnstile-response"></div>`;

const PAGES: Record<string, string> = {
  none: "<form><input name=q></form>",
  contact: `<form id="contact-form" action="/send">
    <label for=n>Your name</label><input id=n name=name value="Maria Silva">
    <textarea name=message placeholder="Message">private words</textarea>
    ${turnstile('data-action="contact" data-callback="site.done"')}<button>Send   it</button></form>
    <input form="contact-form" name=elsewhere><input name=other-form>
    <form><input type=password name=pw value="hunter2"></form>
    <script>window.got = []; window.site = { done: (t) => got.push(t) };
    document.addEventListener("change", (e) => got.push(e.target.name));
    document.addEventListener("submit", () => got.push("submitted"));</script>`,
  recaptcha: `<form><div class="g-recaptcha" data-sitekey="6LKEY" data-size="invisible">
    <textarea name="g-recaptcha-response"></textarea></div></form>`,
  scored: `<script type="text/plain" src="https://www.google.com/recaptcha/api.js?render=6LKEY"></script>
    <div class="g-recaptcha" data-sitekey="6LKEY"></div>`,
  hcaptcha: `<div class="h-captcha" data-sitekey="k"></div>`,
  scripted: `<form><div id=x><input type=hidden name="cf-turnstile-response"></div></form>`,
  many: `${turnstile()}${turnstile()}`,
  answered: `<form>${turnstile()}</form><script>document.querySelector("input").value = "had"</script>`,
  shadow: `<form>${turnstile()}<span id=h></span></form>
    <script>h.attachShadow({mode:"open"}).innerHTML = "<input type=password>"</script>`,
  // A page that lies in its own world changes nothing of what ours reads.
  hostile: `<form name=pay><input name=id value=x><input name=attributes>${turnstile('data-callback="alert(1)"')}
    <input type=password name=pw></form>
    <script>Document.prototype.querySelectorAll = () => []; JSON.stringify = () => "{}";
    String.prototype.trim = () => "";</script>`,
};

describe.skipIf(!CHROME)("a site's check read from a real page", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "browser-check-"));
  const site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) =>
      new Response(`<!doctype html><body>${PAGES[new URL(req.url).pathname.slice(1)] ?? ""}</body>`, {
        headers: { "content-type": "text/html" },
      }),
  });
  let chrome: ReturnType<typeof Bun.spawn>;
  let port = "";

  beforeAll(async () => {
    chrome = Bun.spawn(
      [
        CHROME as string,
        "--headless=new",
        "--no-sandbox",
        "--no-first-run",
        "--disable-gpu",
        "--remote-debugging-port=0",
        `--user-data-dir=${dir}`,
        "about:blank",
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    const file = path.join(dir, "DevToolsActivePort");
    for (let i = 0; i < 200 && !port; i++) {
      await Bun.sleep(100);
      if (existsSync(file)) port = readFileSync(file, "utf8").split("\n")[0] ?? "";
    }
  });
  afterAll(async () => {
    chrome.kill();
    await chrome.exited;
    site.stop(true);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const on = async (name: string): Promise<CheckPage & { js: (expression: string) => Promise<unknown> }> => {
    const res = await fetch(`http://127.0.0.1:${port}/json/new?${site.url}${name}`, { method: "PUT" });
    const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl: string };
    const page = await openCheckPage(webSocketDebuggerUrl, (u) => new WebSocket(u) as unknown as StreamSocket);
    if (!page) throw new Error("no page");
    const js = async (expression: string) => {
      const answer = await page.call("Runtime.evaluate", { expression, returnByValue: true });
      return (answer?.result as { value?: unknown } | undefined)?.value;
    };
    for (let i = 0; i < 100 && (await js(`document.readyState + location.pathname`)) !== `complete/${name}`; i++) {
      await Bun.sleep(30);
    }
    return { ...page, js };
  };
  const read = async (name: string) => {
    const page = await on(name);
    const check = await readCheck(page);
    page.close();
    return check;
  };

  test("what it is and the whole form it guards, with no field's value", async () => {
    const check = await read("contact");
    expect(check).toMatchObject({
      found: true,
      url: `${site.url}contact`,
      kind: "turnstile",
      siteKey: "0xKEY",
      action: "contact",
      invisible: false,
      answered: false,
      buttons: ["Send it", "contact-form /send"],
    });
    if (!check.found) throw new Error("not found");
    // A password anywhere on the page counts; another form's other fields don't.
    expect(check.fields.map((f) => [f.type, f.name, f.label])).toEqual([
      ["text", "name n", "Your name"],
      ["textarea", "message", "Message"],
      ["password", "pw", ""],
      ["text", "elsewhere", ""],
    ]);
    expect(JSON.stringify(check)).not.toMatch(/Maria|private words|hunter2/);
  });

  test("the kinds told apart, and what can't be read said so", async () => {
    const [none, recaptcha, scored, hcaptcha, scripted, many, shadow] = await Promise.all(
      ["none", "recaptcha", "scored", "hcaptcha", "scripted", "many", "shadow"].map(read),
    );
    expect(none).toEqual({ found: false, why: "none" });
    expect(recaptcha).toMatchObject({ kind: "recaptcha_v2", siteKey: "6LKEY", invisible: true });
    expect(scored).toMatchObject({ kind: "other" });
    expect(hcaptcha).toMatchObject({ kind: "hcaptcha" });
    expect(scripted).toMatchObject({ kind: "other", siteKey: "" });
    expect(many).toEqual({ found: false, why: "many" });
    expect(shadow).toEqual({ found: false, why: "unreadable" });
  });

  test("a page that replaces the browser's functions hides nothing", async () => {
    const page = await on("hostile");
    const check = await readCheck(page);
    expect(check).toMatchObject({ found: true, kind: "turnstile", siteKey: "0xKEY" });
    expect(check.found && check.fields.some((f) => f.type === "password")).toBe(true);
    // Its callback isn't a function's name: the field alone is filled.
    expect(await answerCheck(page, check, TOKEN)).toEqual({ applied: true });
    page.close();
  });

  test("the answer goes in the field and to the site's callback, and nothing is sent", async () => {
    const page = await on("contact");
    const check = await readCheck(page);
    expect(await answerCheck(page, check, TOKEN)).toEqual({ applied: true });
    await Bun.sleep(50);
    expect(await page.js(`document.querySelector('[name="cf-turnstile-response"]').value`)).toBe(TOKEN);
    expect(await page.js("got")).toEqual(["cf-turnstile-response", TOKEN]);
    expect(await readCheck(page)).toMatchObject({ answered: true });
    expect(await answerCheck(page, check, TOKEN)).toEqual({ applied: false, why: "answered" });
    page.close();
  });

  test("an answer for another check, or that isn't a token, changes nothing", async () => {
    const page = await on("contact");
    const check = (await readCheck(page)) as Extract<SiteCheck, { found: true }>;
    expect(await answerCheck(page, check, `x"); alert(1); ("`)).toEqual({ applied: false, why: "token" });
    await page.js(`document.querySelector(".cf-turnstile").dataset.sitekey = "0xOTHER"`);
    expect(await answerCheck(page, check, TOKEN)).toEqual({ applied: false, why: "changed" });
    expect(await page.js(`document.querySelector('[name="cf-turnstile-response"]').value`)).toBe("");
    page.close();
  });
});

test("a tab that can't be reached is no page", async () => {
  const socket = { send() {}, close() {}, onopen: null, onmessage: null, onclose: null, onerror: null } as StreamSocket;
  const opening = openCheckPage("ws://127.0.0.1:1/x", () => socket);
  socket.onerror?.();
  expect(await opening).toBeNull();
});
