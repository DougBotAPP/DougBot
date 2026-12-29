import { type AppFrameSource, appRoute, createAppHost } from "@dougbot/client/lib/local-app-host";
import { HOSTED_APP_FRAME_SANDBOX, hostedAppFrameHash } from "@dougbot/client/lib/local-app-page";
import { APP_SHELL_CONFIG_ID, type AppShellConfig } from "@dougbot/client/lib/local-app-shell";
import { el } from "./dom";
import { type AppDownload, appDownload } from "./files";
import { createAppState } from "./state";
import "./shell.css";

/**
 * A published app's outer page (docs/adr/doug-0191-published-apps.md): the bar, the ways in, and the app in a frame
 * that shares nothing with it. Plain TypeScript with nothing of the workspace's: people with no account open it, on
 * any phone, and it stands between them and a page an agent wrote.
 */

type Answer = { ok: true; body: Record<string, unknown> } | { ok: false; code: string; message: string };
export type Post = (path: string, body: unknown) => Promise<Answer>;
type Rpc = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

/** A frame with two megabytes of library to read is still opening. */
const OPENS_WITHIN_MS = 20_000;

function start(config: AppShellConfig, root: HTMLElement) {
  const { base, words, app, principal } = config;
  const refused = (code: string, message: string): Rpc => ({ ok: false, error: { code, message } });

  const post: Post = async (path, body) => {
    try {
      const res = await fetch(`${base}/_doug/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const said = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      if (res.ok) return { ok: true, body: said as Record<string, unknown> };
      return {
        ok: false,
        code: said.error?.code ?? "generic",
        message: said.error?.message ?? words.errors.generic ?? "",
      };
    } catch {
      return { ok: false, code: navigator.onLine ? "generic" : "offline", message: words.errors.offline ?? "" };
    }
  };
  const call = async (path: string, body: unknown): Promise<Rpc> => {
    const answer = await post(path, body);
    return answer.ok ? { ok: true, result: answer.body.result ?? null } : refused(answer.code, answer.message);
  };

  // What the address says for us, not for the app: read once and taken out of it.
  const marks = new URLSearchParams(location.hash.slice(1));
  const invite = marks.get("invite");
  const signInFailed = marks.get("signin") === "failed";
  if (invite || signInFailed) history.replaceState(null, "", location.pathname + location.search);
  const here = () => {
    const rest = location.pathname.startsWith(base) ? location.pathname.slice(base.length) : location.pathname;
    return appRoute((rest || "/") + location.search + location.hash) ?? "/";
  };
  /** Signed in or out: the page is asked for again, so what it may show is decided anew. */
  const again = () => location.reload();

  const gate = (title: string, text: string, card: HTMLElement) => {
    const failed = signInFailed ? el("p", { class: "sh-error", role: "alert" }, words.errors["app.sso_invalid"]) : null;
    root.replaceChildren(
      el(
        "main",
        { class: "sh-gate" },
        el("h1", {}, title),
        text ? el("p", { class: "sh-soft" }, text) : null,
        failed,
        card,
      ),
    );
  };
  if (invite && !principal && config.signIn.invite) {
    void import("./sign-in").then(({ inviteCard }) =>
      gate(words.inviteTitle, words.inviteText, inviteCard(config, post, invite, again)),
    );
    return;
  }
  if (!app) {
    const guests = config.signIn.email || config.signIn.invite;
    void import("./sign-in").then(({ signInCard }) =>
      gate(words.gateTitle, guests ? words.gateGuests : words.gateTeam, signInCard(config, post, here, again)),
    );
    return;
  }

  // ── A window over the app ──────────────────────────────────────────────────

  const dialog = (title: string, closed: () => void, ...content: Node[]) => {
    const heading = el("h2", { id: "sh-dialog-title" }, title);
    const box = el(
      "dialog",
      { class: "sh-dialog", "aria-labelledby": "sh-dialog-title" },
      el(
        "div",
        { class: "sh-dialog__head" },
        heading,
        el("button", { class: "sh-close", type: "button", "aria-label": words.close, onclick: () => box.close() }, "×"),
      ),
      ...content,
    );
    box.addEventListener("close", () => {
      box.remove();
      closed();
    });
    document.body.append(box);
    box.showModal();
    // The browser opens it on its first button, the ×: a field is what the person came for.
    box.querySelector<HTMLElement>("input, textarea")?.focus();
    return box;
  };

  let asking: Promise<Rpc> | null = null;
  const signIn = (said?: string) => {
    asking ??= import("./sign-in")
      .then(
        ({ signInCard }) =>
          new Promise<Rpc>((resolve) => {
            dialog(
              words.signIn,
              () => {
                asking = null;
                resolve(refused("cancelled", words.cancel));
              },
              ...(said ? [el("p", { class: "sh-error", role: "alert" }, said)] : []),
              signInCard(config, post, here, again),
            );
          }),
      )
      .catch(() => {
        asking = null;
        return refused("offline", words.errors.offline ?? "");
      });
    return asking;
  };
  const signOut = async (): Promise<Rpc> => {
    const answer = await post("auth/logout", {});
    if (!answer.ok) return refused(answer.code, answer.message);
    again();
    return { ok: true, result: null };
  };

  /** The app's words for the Doug: the person reads and changes them, and carries them over. Never sent from here. */
  const ask = (text: string) =>
    new Promise<Rpc>((resolve) => {
      const url = config.workspaceUrl;
      if (!url) return resolve(refused("forbidden", words.errors["app.no_access"] ?? ""));
      let done: Rpc = refused("cancelled", words.cancel);
      const field = el("textarea", { id: "sh-ask", class: "sh-input", rows: 6, maxlength: 2000 });
      field.value = text;
      const note = el("p", { class: "sh-soft", role: "status" }, words.askText);
      const open = el("button", { class: "sh-btn sh-btn--main", type: "button" }, words.askOpen);
      open.addEventListener("click", () => {
        const write = navigator.clipboard?.writeText(field.value);
        if (!write) {
          note.textContent = words.askCopyFailed;
          field.select();
          return;
        }
        void write.then(
          () => {
            done = { ok: true, result: { opened: true } };
            window.open(url, "_blank", "noopener");
            box.close();
          },
          () => {
            note.textContent = words.askCopyFailed;
            field.select();
          },
        );
      });
      const box = dialog(
        words.askDoug,
        () => resolve(done),
        note,
        el("label", { for: "sh-ask" }, words.askMessage),
        field,
        el(
          "div",
          { class: "sh-acts sh-acts--end" },
          el("button", { class: "sh-btn", type: "button", onclick: () => box.close() }, words.cancel),
          open,
        ),
      );
      field.focus();
    });

  // ── A file the app made ────────────────────────────────────────────────────

  const tray = el("div", { class: "sh-tray", role: "status" });
  let drop: (() => void) | null = null;
  const offer = (file: AppDownload) =>
    new Promise<Rpc>((resolve) => {
      drop?.();
      const end = (answer: Rpc) => {
        drop = null;
        tray.replaceChildren();
        resolve(answer);
      };
      drop = () => end(refused("cancelled", words.cancel));
      const save = () => {
        const url = URL.createObjectURL(file.blob);
        const link = el("a", { href: url, download: file.filename });
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        end({ ok: true, result: { saved: true } });
      };
      tray.replaceChildren(
        el(
          "div",
          { class: "sh-save" },
          el(
            "p",
            {},
            words.downloadTitle.replace("{file}", () => file.filename),
          ),
          el(
            "div",
            { class: "sh-acts" },
            el("button", { class: "sh-btn", type: "button", onclick: () => drop?.() }, words.cancel),
            el("button", { class: "sh-btn sh-btn--main", type: "button", onclick: save }, words.download),
          ),
        ),
      );
    });

  // ── The app ────────────────────────────────────────────────────────────────

  const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), (n) => n.toString(16).padStart(2, "0")).join("");
  const darkMedia = matchMedia("(prefers-color-scheme: dark)");
  const theme = () => (darkMedia.matches ? "dark" : "light");
  const frame = el("iframe", {
    class: "sh-frame",
    title: app.title,
    sandbox: HOSTED_APP_FRAME_SANDBOX,
    allow: "fullscreen *; autoplay *; gamepad *",
    referrerpolicy: "no-referrer",
    src: `${base}/_doug/frame/${app.releaseN}#${hostedAppFrameHash({ token, theme: theme(), locale: config.locale, route: here() })}`,
  });
  const waiting = el("div", { class: "sh-waiting", role: "status" }, el("p", { class: "sh-soft" }, words.loading));
  const late = setTimeout(() => {
    waiting.replaceChildren(
      el("p", {}, words.failed),
      el("button", { class: "sh-btn", type: "button", onclick: again }, words.retry),
    );
  }, OPENS_WITHIN_MS);

  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    // A browser set to keep nothing.
  }
  const state = createAppState(storage, `doug-app:${config.slug}:${principal?.id ?? "guest"}`);

  let feed: EventSource | null = null;
  let followed: readonly string[] = [];
  const changed = (collection: string, rev: number) =>
    host.emit({ orgId: "", appId: app.appId, env: "live", collection, rev });
  const follow = (collections: readonly string[]) => {
    followed = collections;
    if (collections.length === 0) {
      feed?.close();
      feed = null;
      return;
    }
    if (feed && feed.readyState !== EventSource.CLOSED) return;
    feed = new EventSource(`${base}/_doug/db/changes`);
    let opened = false;
    feed.addEventListener("open", () => {
      // Back after a gap: what changed meanwhile wasn't said.
      if (opened) for (const collection of followed) changed(collection, 0);
      opened = true;
    });
    feed.addEventListener("message", (event) => {
      try {
        const { collection, rev } = JSON.parse(event.data) as { collection?: unknown; rev?: unknown };
        if (typeof collection === "string" && typeof rev === "number") changed(collection, rev);
      } catch {
        // Not a line of ours.
      }
    });
  };

  const rpc = async ({ method, params = {} }: { method: string; params?: Record<string, unknown> }): Promise<Rpc> => {
    if (/^doug\/db\/(?:list|get|create|update|delete|aggregate)$/.test(method)) return call(method.slice(5), params);
    if (method.startsWith("doug/state/")) return state(method, params);
    switch (method) {
      case "doug/auth/me":
        return { ok: true, result: principal };
      case "doug/auth/signIn":
        return principal ? { ok: true, result: principal } : signIn();
      case "doug/auth/signOut":
        return principal ? signOut() : { ok: true, result: null };
      case "doug/download": {
        const file = appDownload(params);
        return file ? offer(file) : refused("invalid_request", "This file can't be saved.");
      }
      case "doug/agent/trigger":
        return call("agent/trigger", { action: params.action });
      case "doug/agent/propose":
        return ask(typeof params.text === "string" ? params.text.slice(0, 2000) : "");
      case "doug/error":
        return call("errors", { message: params.message, stack: params.stack ?? null });
      case "doug/connectors/list":
        return { ok: true, result: { connectors: [] } };
      case "doug/connectors/call":
        return refused("forbidden", "Connectors work only inside the workspace.");
      default:
        return refused("unknown_method", "This isn't something an app can ask.");
    }
  };
  const host = createAppHost((() => frame) as AppFrameSource, {
    appId: app.appId,
    token,
    env: "live",
    theme: theme(),
    locale: config.locale,
    rpc,
    onReady: () => {
      clearTimeout(late);
      waiting.remove();
    },
    onRoute: (path, mode) => {
      const url = base + path;
      if (mode === "push") history.pushState(null, "", url);
      else history.replaceState(null, "", url);
    },
    onSubscriptions: follow,
  });
  host.setRoute(here());
  window.addEventListener("popstate", () => host.setRoute(here()));
  darkMedia.addEventListener("change", () => host.setTheme(theme()));
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) {
      feed?.close();
      feed = null;
      host.dispose();
    }
  });

  // ── The bar ────────────────────────────────────────────────────────────────

  const who = principal && (principal.name || principal.email || words.visibility.invited);
  const account = who
    ? el(
        "div",
        { id: "sh-account", class: "sh-account", popover: "auto" },
        el("p", {}, who),
        principal?.name && principal.email ? el("p", { class: "sh-soft" }, principal.email) : null,
        el("button", { class: "sh-btn sh-btn--wide", type: "button", onclick: () => void signOut() }, words.signOut),
      )
    : null;
  root.replaceChildren(
    el(
      "header",
      { class: "sh-bar" },
      el(
        "div",
        { class: "sh-name" },
        el("h1", {}, app.title),
        el("span", { class: "sh-badge" }, words.visibility[app.visibility]),
      ),
      el(
        "div",
        { class: "sh-acts" },
        config.workspaceUrl &&
          el("button", { class: "sh-btn", type: "button", onclick: () => void ask("") }, words.askDoug),
        who
          ? el("button", { class: "sh-btn sh-who", type: "button", popovertarget: "sh-account" }, who)
          : el("button", { class: "sh-btn", type: "button", onclick: () => void signIn() }, words.signIn),
      ),
    ),
    el("main", { class: "sh-app" }, frame, waiting, tray),
  );
  if (account) root.append(account);
  if (signInFailed && !principal) void signIn(words.errors["app.sso_invalid"]);
}

const root = document.getElementById("shell");
const written = document.getElementById(APP_SHELL_CONFIG_ID)?.textContent;
if (root && written) start(JSON.parse(written) as AppShellConfig, root);
