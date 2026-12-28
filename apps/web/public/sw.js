// DougBot service worker: notifications in this browser (Web Push, ADR 0071), the app's own built files, and the page a
// workspace opens with (docs/adr/doug-0224-reopen-from-this-computer.md). Never an answer of the API: what the app shows
// before the server answers is the app's own snapshot. Registered by apps/web/src/lib/page-worker.ts and web-push.ts.

/** What a click on a notification asks of a tab already open (`PUSH_OPEN_MESSAGE` in web-push.ts). */
const OPEN_MESSAGE = "agentes.push.open";
const ICON = "/email/doug-mark-2.png";
const BADGE = "/push-badge.png";
const ASSETS_CACHE = "dougbot-assets-v1";
const PAGE_CACHE = "dougbot-page-v1";
/** One page for every address of a workspace: the server sends the same file to each. */
const PAGE = "/index.html";
/** The build's own list of its files (apps/web/vite-app-files.ts). */
const FILES = "/app-files.json";
const FETCHES_AT_ONCE = 4;
/** What the page is told when the server has a newer build than the one it opened with (`PAGE_MESSAGE`, page-worker.ts). */
const NEW_BUILD_MESSAGE = "dougbot.page.new";
/** A build's files not asked again for this long are from versions nobody opens any more. */
const ASSET_KEPT_MS = 30 * 24 * 60 * 60 * 1000;
const IMMUTABLE_ASSET = /^\/assets\/.+-[A-Za-z0-9_-]{6,}\.(js|css|woff2|woff|svg|png|webp|wasm|gz|mp3)$/;

// A new version takes over at once and clears superseded asset caches.
self.addEventListener("install", () => {
  self.skipWaiting();
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k.startsWith("dougbot-assets-") && k !== ASSETS_CACHE).map((k) => caches.delete(k)),
        ),
      )
      .catch(() => {})
      .then(() => self.clients.claim()),
  );
});

/** An address inside a workspace. Everything else (sign-in, the landing, a client's page) always comes from the server. */
const isWorkspace = (url) => /^\/org\/[^/]+(\/|$)/.test(url.pathname);
/** The app's module script a page names (`entryOf` in apps/web/src/lib/app-version.ts); null when it isn't the app's page. */
const entryOf = (html) => /<script\b[^>]*\bsrc="(\/assets\/[^"]+\.js)"/.exec(html)?.[1] ?? null;
/** A built file's name without its version (`chat-qpz8KK-5.js` → `chat.js`). */
const plainName = (path) => path.replace(/^.*\//, "").replace(/-[A-Za-z0-9_-]{8}(\.\w+)$/, "$1");

/** Puts here the files that aren't yet, a few at a time so the conversation on screen has the connection. */
async function fetchAssets(files) {
  const cache = await caches.open(ASSETS_CACHE);
  const queue = [...new Set(files)];
  const next = async () => {
    for (let file = queue.pop(); file; file = queue.pop()) {
      if (await cache.match(file)) continue;
      const response = await fetch(file);
      // The server is already on another build: this page would open to files it no longer has.
      if (!response.ok) throw new Error(`${file}: ${response.status}`);
      await cache.put(file, response);
    }
  };
  await Promise.all(Array.from({ length: FETCHES_AT_ONCE }, next));
}

/**
 * The new build's copies of the files this browser had used of the ones before.
 *
 * Multiple distinct chunks can share the same hash-stripped `plainName` (e.g. several `queries-*.js` or
 * `org._orgId-*.css` route sheets). Match exact unchanged paths first, match 1-to-1 unambiguous basenames, and only
 * prefetch from a colliding basename group when exactly one new candidate replaces a superseded cached file — never
 * download every unrelated chunk in a collision group.
 */
async function sameFilesOf(entry) {
  const cachedPaths = new Set((await (await caches.open(ASSETS_CACHE)).keys()).map((r) => new URL(r.url).pathname));
  const raw = await (await fetch(FILES, { cache: "no-store" })).json();
  const names = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : [];
  const list = names.filter((name) => typeof name === "string").map((name) => `/assets/${name}`);
  if (!list.includes(entry)) throw new Error("the list is another build's");
  const listSet = new Set(list);
  const usedByPlain = new Map();
  for (const path of cachedPaths) {
    const key = plainName(path);
    const group = usedByPlain.get(key);
    if (group) group.push(path);
    else usedByPlain.set(key, [path]);
  }
  const byPlain = new Map();
  for (const file of list) {
    const key = plainName(file);
    const group = byPlain.get(key);
    if (group) group.push(file);
    else byPlain.set(key, [file]);
  }
  const next = [];
  for (const [key, candidates] of byPlain) {
    const usedPaths = usedByPlain.get(key);
    if (!usedPaths) continue;
    const missing = candidates.filter((file) => !cachedPaths.has(file));
    if (missing.length === 0) continue;
    if (candidates.length === 1) {
      next.push(missing[0]);
      continue;
    }
    // Colliding basename group: only prefetch when a single missing candidate unambiguously replaces a stale cached file.
    if (missing.length === 1 && usedPaths.some((path) => !listSet.has(path))) {
      next.push(missing[0]);
    }
  }
  return next;
}

/** Built files of versions long gone leave, so the cache doesn't grow with every deploy. */
async function dropOldAssets() {
  const cache = await caches.open(ASSETS_CACHE);
  const oldest = Date.now() - ASSET_KEPT_MS;
  for (const request of await cache.keys()) {
    const kept = await cache.match(request);
    if (Date.parse(kept?.headers.get("date") ?? "") < oldest) await cache.delete(request);
  }
}

const keptPage = async () => (await caches.open(PAGE_CACHE)).match(PAGE, { ignoreVary: true });

/**
 * The page the server sends now becomes the one kept, once the files it needs are here. Whatever goes wrong, the older
 * one leaves: after the server was asked, what is kept is what it answered or nothing. Answers the page's entry.
 */
async function keepPage(response) {
  try {
    // A server that sends to a sign-in of its own (a gateway in front of it) must be seen: nothing kept hides it.
    if (!response.ok || response.redirected || response.type !== "basic") throw new Error("not the app's page");
    const page = response.clone();
    const html = await response.text();
    const entry = entryOf(html);
    if (!entry) throw new Error("not the app's page");
    const before = await keptPage();
    const was = before && entryOf(await before.text());
    if (was !== entry) {
      const named = [...html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
      await fetchAssets([...named, ...(await sameFilesOf(entry))]);
    }
    await (await caches.open(PAGE_CACHE)).put(PAGE, page);
    if (was && was !== entry) await dropOldAssets();
    return entry;
  } catch {
    await caches.delete(PAGE_CACHE);
    return null;
  }
}

/** One renewal at a time: two tabs opened together don't fetch a build twice. */
let renewing = Promise.resolve(null);
const renew = (response) => {
  renewing = renewing.then(() => keepPage(response));
  return renewing;
};

/** After a page from here was shown: asks the server for its own, and tells that tab when it is a newer build. */
async function renewAfter(shown, clientId) {
  const response = await fetch(PAGE, { cache: "no-store", redirect: "manual" }).catch(() => null);
  // Offline, or the server restarting: what is kept stays.
  if (!response || response.status >= 500) return;
  const entry = await renew(response);
  if (!entry || entry === shown) return;
  const client = clientId ? await self.clients.get(clientId) : null;
  client?.postMessage({ type: NEW_BUILD_MESSAGE });
}

/** The page from this computer at once; from the server on a reload, and while nothing is kept. */
async function openPage(event) {
  const { request } = event;
  // A reload is how the app moves to a new version, and how a person mends a page: it always asks the server.
  const reload = request.isReloadNavigation || request.cache === "reload" || request.cache === "no-cache";
  const kept = reload ? undefined : await keptPage().catch(() => undefined);
  if (kept) {
    const shown = entryOf(await kept.clone().text());
    event.waitUntil(renewAfter(shown, event.resultingClientId).catch(() => {}));
    return kept;
  }
  const response = await fetch(request);
  if (response.type === "basic" && response.ok) event.waitUntil(renew(response.clone()));
  return response;
}

/** The app asking which build the server has (`fetchIndexHtml`): the answer waits until that page is the one kept. */
async function askedPage(event) {
  const response = await fetch(event.request);
  if (response.status < 500) await renew(response.clone());
  return response;
}

// From here first: only a workspace's page and the immutable content-hashed files of the build. The API and every other
// address bypass cleanly.
self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    if (request.destination === "document" && isWorkspace(url)) event.respondWith(openPage(event));
    return;
  }
  if (url.pathname === PAGE) {
    event.respondWith(askedPage(event));
    return;
  }
  if (!IMMUTABLE_ASSET.test(url.pathname)) return;
  event.respondWith(
    caches.open(ASSETS_CACHE).then(async (cache) => {
      const hit = await cache.match(request);
      if (hit) return hit;
      const response = await fetch(request);
      if (response?.ok && response.type === "basic") {
        void cache.put(request, response.clone()).catch(() => {});
      }
      return response;
    }),
  );
});

/** Only this site's own pages, never the API; anything else opens the inbox's home. */
function inAppUrl(url) {
  try {
    const parsed = new URL(typeof url === "string" && url ? url : "/", self.location.origin);
    if (parsed.origin !== self.location.origin || parsed.pathname.startsWith("/api/")) return "/";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

/** An id that goes in a path as it is (`ID` in apps/web/src/lib/push-open.ts). */
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const isId = (value) => typeof value === "string" && ID.test(value);
const PLACE_KEYS = ["channelId", "threadId", "approvalId", "missionId", "handoffId", "accountId", "chatId"];

/** The push's `data` (which notification, in which workspace), checked; `null` without one to open. */
function readOpenData(raw) {
  if (!raw || typeof raw !== "object" || !isId(raw.orgId) || !isId(raw.notificationId)) return null;
  const data = { orgId: raw.orgId, notificationId: raw.notificationId };
  if (typeof raw.kind === "string" && /^[a-z_]{1,40}$/.test(raw.kind)) data.kind = raw.kind;
  for (const key of PLACE_KEYS) if (isId(raw[key])) data[key] = raw[key];
  // Whose it is: a browser signed in with several accounts opens it as theirs (`?as=`, apps/web/src/lib/accounts.ts).
  if (isId(raw.user)) data.user = raw.user;
  return data;
}

/** The address a new tab opens for a click: as the account the push is for, when it names one. */
function asAccount(url, open) {
  if (!open?.user) return url;
  return `${url}${url.includes("?") ? "&" : "?"}as=${encodeURIComponent(open.user)}`;
}

/**
 * Where a click goes: the notification itself (the inbox opens it on load and steps aside, `pushOpenPath` in
 * apps/web/src/lib/push-open.ts), else the push's own address.
 */
function openUrl(url, open) {
  if (open) return inAppUrl(`/org/${open.orgId}/notifications?open=${encodeURIComponent(open.notificationId)}`);
  return inAppUrl(url);
}

function readPayload(event) {
  if (!event.data) return null;
  try {
    const data = event.data.json();
    if (!data || typeof data !== "object") return null;
    const open = readOpenData(data.data);
    return {
      title: typeof data.title === "string" && data.title ? data.title : "DougBot",
      body: typeof data.body === "string" ? data.body : "",
      tag: typeof data.tag === "string" && data.tag ? data.tag : undefined,
      url: openUrl(data.url, open),
      open,
    };
  } catch {
    return null;
  }
}

/** A tab of the app the person is looking at right now (visible and focused). */
async function lookingAtApp() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.some((client) => client.visibilityState === "visible" && client.focused);
}

self.addEventListener("push", (event) => {
  const payload = readPayload(event);
  if (!payload) return;
  event.waitUntil(
    (async () => {
      const options = {
        body: payload.body,
        icon: ICON,
        badge: BADGE,
        data: { url: payload.url, open: payload.open },
        renotify: false,
      };
      if (payload.tag) options.tag = payload.tag;
      // A WhatsApp conversation left unread rings again as it goes on (the server spaces the rings), in its one notice.
      if (payload.tag && payload.open?.kind === "whatsapp_message") options.renotify = true;
      if (await lookingAtApp()) {
        // The person is in the app, which already shows this (the inbox, the badge, the chat). Browsers want
        // a notification for every push (`userVisibleOnly`): Safari ends a subscription after a few pushes
        // without one, and Chrome may show its own "updated in the background" note. So the safe way is to
        // show it silently and close it at once, instead of skipping it. Its tag (its own when the push has
        // none) closes just this one, never the others still waiting in the system's list.
        const tag = payload.tag ?? `dougbot-quiet-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        await self.registration.showNotification(payload.title, { ...options, tag, silent: true });
        const shown = await self.registration.getNotifications({ tag });
        for (const notification of shown) notification.close();
        return;
      }
      await self.registration.showNotification(payload.title, options);
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const open = readOpenData(event.notification.data?.open);
  const url = openUrl(event.notification.data?.url, open);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const same = windows.filter((client) => new URL(client.url).origin === self.location.origin);
      const client = same.find((c) => c.focused) ?? same.find((c) => c.visibilityState === "visible") ?? same[0];
      if (client) {
        // The app opens the notification without loading the page again (`listenForPushOpens`): the same
        // place a click in its inbox goes, marked read the same way.
        await client.focus().catch(() => {});
        client.postMessage({ type: OPEN_MESSAGE, url, data: open });
        return;
      }
      // No tab to ask: the browser moves to the account the notification is for (ADR 0183), then the tab opens. The
      // address names it only so the tab starts clean; a link alone never moves the account.
      if (open?.user) {
        await fetch("/api/app/device-accounts/switch", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ userId: open.user }),
        }).catch(() => {});
      }
      await self.clients.openWindow(asAccount(url, open));
    })(),
  );
});

// Clear on read (ADR 0071): an open page closes what the person already read, finished or snoozed elsewhere.
// The server never pushes a "clear" to browsers (a push that shows nothing ends Safari's subscription and makes
// Chrome show its own notice), so the page asks here: "push-shown" answers the tags shown now (each one a
// notification's id), "push-clear" closes the ones with these tags (`PUSH_CLEAR_MESSAGE` in web-push.ts).
self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "push-clear") {
    const tags = Array.isArray(data.tags) ? data.tags.filter((tag) => typeof tag === "string" && tag) : [];
    event.waitUntil(
      Promise.all(
        tags.slice(0, 500).map(async (tag) => {
          for (const notification of await self.registration.getNotifications({ tag })) notification.close();
        }),
      ).catch(() => {}),
    );
    return;
  }
  if (data.type === "push-shown") {
    const port = event.ports?.[0];
    event.waitUntil(
      self.registration
        .getNotifications()
        .then((shown) => {
          const reply = { type: "push-shown", tags: [...new Set(shown.map((n) => n.tag).filter(Boolean))] };
          if (port) port.postMessage(reply);
          else event.source?.postMessage(reply);
        })
        .catch(() => {}),
    );
  }
});

async function serverKey() {
  const res = await fetch("/api/app/push/web", {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return typeof data?.publicKey === "string" ? data.publicKey : null;
}

function keyBytes(base64url) {
  const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(`${base64}${"=".repeat((4 - (base64.length % 4)) % 4)}`);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

// The browser replaced the subscription (expired, or keys rotated): subscribe again with the server's key (the
// old one when it can't be asked) and tell the server, best effort. The locale is the browser's: a service
// worker can't read the app's choice.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      let subscription = event.newSubscription ?? null;
      if (!subscription) {
        const current = await serverKey()
          .then((k) => (k ? keyBytes(k) : null))
          .catch(() => null);
        const key = current ?? event.oldSubscription?.options?.applicationServerKey ?? null;
        if (!key) return;
        subscription = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: key,
        });
      }
      const json = subscription.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return;
      await fetch("/api/app/push/devices", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          platform: "web",
          endpoint: json.endpoint,
          keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
          locale: self.navigator.language || "pt-BR",
        }),
      });
      const before = event.oldSubscription?.endpoint;
      if (before && before !== json.endpoint) {
        // In the body: an endpoint's encoded slashes in a path don't survive every proxy.
        await fetch("/api/app/push/devices/forget", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ token: before }),
        });
      }
    })().catch(() => {}),
  );
});
