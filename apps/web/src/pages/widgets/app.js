import { widgetIcons } from "@dougbot/ui/home-widgets/icons";

// One controller per mounted tab. The shadow root isolates the declarative widget markup
// from workspace styles and keeps input, focus and scrolling inside the tab.
export function mountWidgets(root, { orgId, userId, locale, logo, onView }) {
  const life = new AbortController();
  const { signal } = life;
  const panel = root.querySelector(".widget-space");
  const listeners = [];
  function listen(target, event, fn) {
    target.addEventListener(event, fn);
    listeners.push(() => target.removeEventListener(event, fn));
  }
  const glyphs = new Map();
  function icon(name, cls) {
    if (!Object.hasOwn(widgetIcons, name)) name = "widgets";
    if (!glyphs.has(name)) {
      glyphs.set(
        name,
        widgetIcons[name]
          .map(([tag, attrs]) => {
            const props = Object.entries(attrs)
              .map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${esc(v)}"`)
              .join(" ");
            return `<${tag} ${props}/>`;
          })
          .join(""),
      );
    }
    return (
      '<svg class="ic' +
      (cls ? ` ${esc(cls)}` : "") +
      '" viewBox="0 0 20 20" aria-hidden="true" focusable="false">' +
      glyphs.get(name) +
      "</svg>"
    );
  }

  function logoMark(size) {
    return (
      '<img class="logo__mark" src="' +
      esc(logo) +
      '" width="' +
      size +
      '" height="' +
      size +
      '" alt="" aria-hidden="true" draggable="false">'
    );
  }
  // ---------- utilidades ----------
  function esc(s) {
    return String(s == null ? "" : s).replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );
  }
  function deep(o) {
    return JSON.parse(JSON.stringify(o));
  }
  function $(s, el) {
    return (el || root).querySelector(s);
  }
  function $$(s, el) {
    return Array.prototype.slice.call((el || root).querySelectorAll(s));
  }
  function isMobile() {
    return (panel.clientWidth || window.innerWidth) < 800;
  }
  function norm(s) {
    return String(s == null ? "" : s)
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  }

  function selOf(el) {
    if (!el) return "";
    if (el.id) return `#${el.id}`;
    const d = el.dataset || {};
    if (el.tagName === "A" && el.getAttribute("href")) return `a[href="${el.getAttribute("href")}"]`;
    if (d.act) {
      let s = `[data-act="${d.act}"]`;
      if (d.id) s += `[data-id="${d.id}"]`;
      else if (d.href) s += `[data-href="${d.href}"]`;
      else if (d.tpl) s += `[data-tpl="${d.tpl}"]`;
      else if (d.v) s += `[data-v="${d.v}"]`;
      else if (d.flow) s += `[data-flow="${d.flow}"]`;
      else if (d.w) s += `[data-w="${d.w}"]`;
      return s;
    }
    return "";
  }
  function focusSelector(sel) {
    if (!sel) return false;
    let list;
    try {
      list = $$(sel);
    } catch (_e) {
      return false;
    }
    for (let i = 0; i < list.length; i++) {
      const r = list[i].getBoundingClientRect();
      if (list[i].getClientRects().length && r.width > 0 && r.height > 0) {
        list[i].focus({ preventScroll: true });
        return true;
      }
    }
    return false;
  }

  const COUNTDOWN_TARGET = "2027-01-15T12:00:00-03:00";
  function daysLeft() {
    const ms = new Date(COUNTDOWN_TARGET).getTime() - Date.now();
    return Math.max(0, Math.ceil(ms / 86400000));
  }

  function parseHash() {
    const h = (location.hash || "#/widgets").replace(/^#/, "");
    const parts = h.split("?");
    const q = Object.fromEntries(new URLSearchParams(parts[1] || ""));
    return { path: parts[0] || "/", q: q, raw: h };
  }
  function showToast(msg) {
    if (signal.aborted) return;
    const t = $("#toast");
    if (!t) return;
    t.textContent = currentLocale() === "pt-BR" ? msg : localized(msg);
    t.classList.add("is-on");
    clearTimeout(store.toastTimer);
    store.toastTimer = setTimeout(() => {
      t.classList.remove("is-on");
    }, 4200);
  }

  // ---------- servidor, cache, fila offline e mapeamento de dados ----------
  const HW = {
    orgId,
    userId,
    user: null,
    locale,
    templates: {},
    offline: typeof navigator !== "undefined" ? !navigator.onLine : false,
    sessionExpired: false,
    flagOff: false,
    booted: false,
    syncing: false,
    retryTimer: null,
    cacheTimer: null,
    cacheDirty: false,
    retryAttempts: 0,
    cacheCorrupt: false,
    pollTimer: null,
    bootError: "",
    desktop: false,
    desktopWidgets: {},
    desktopBusy: {},
  };
  function hwBase() {
    return `/api/app/organizations/${encodeURIComponent(HW.orgId || "")}/home-widgets`;
  }
  function orgBase() {
    return `/api/app/organizations/${encodeURIComponent(HW.orgId || "")}`;
  }
  function hwKey(suffix) {
    return `douggy:${HW.orgId || ""}:${HW.userId || ""}:${suffix}`;
  }
  function desktopBridge() {
    return (
      typeof window !== "undefined" &&
      !!(
        window.__agentesDesktop &&
        window.__agentesDesktop.homeWidgets === true &&
        window.__TAURI_INTERNALS__ &&
        typeof window.__TAURI_INTERNALS__.invoke === "function"
      )
    );
  }
  function desktopInvoke(kind, args) {
    if (!desktopBridge()) return Promise.reject(new Error("DougBot desktop indisponível"));
    return window.__TAURI_INTERNALS__.invoke("this_mac", { request: Object.assign({ kind: kind }, args || {}) });
  }
  function desktopWidgetFor(id) {
    return HW.desktopWidgets?.[id] || null;
  }
  function refreshDesktopWidgets(forceRender) {
    if (!desktopBridge() || !HW.orgId) {
      HW.desktopWidgets = {};
      return Promise.resolve();
    }
    return desktopInvoke("homeWidgetList", { orgId: HW.orgId })
      .then((res) => {
        const list = res?.widgets || [];
        const map = {};
        list.forEach((item) => {
          if (item?.widgetId) map[item.widgetId] = item;
        });
        const changed = JSON.stringify(map) !== JSON.stringify(HW.desktopWidgets);
        HW.desktopWidgets = map;
        if (changed && HW.booted) render();
        else if (changed && forceRender) render();
      })
      .catch(() => {});
  }
  function notifyDesktopWidget(widgetId) {
    if (!desktopBridge() || !HW.orgId || !widgetId) return;
    try {
      desktopInvoke("homeWidgetNotifyChange", { orgId: HW.orgId, widgetId: widgetId }).catch(() => {});
    } catch (_e) {}
  }
  function forgetDesktopWidget(widgetId) {
    if (!desktopBridge() || !HW.orgId || !widgetId) return;
    try {
      desktopInvoke("homeWidgetForget", { orgId: HW.orgId, widgetId: widgetId }).catch(() => {});
    } catch (_e) {}
  }
  function appearanceControls(dw, busy) {
    const choices = (field, label, options) => {
      const buttons = options
        .map(
          ([value, name]) =>
            `<button type="button" class="seg__btn" aria-pressed="${dw[field] === value}" data-act="dw-appearance" data-id="${esc(dw.widgetId)}" data-field="${field}" data-value="${value}" ${busy ? "disabled" : ""}>${name}</button>`,
        )
        .join("");
      return `<div class="ed-toolbar__group"><span class="toolbar-label">${label}</span><div class="seg" role="group" aria-label="${label}">${buttons}</div></div>`;
    };
    return `<div class="ed-toolbar">${choices("size", "Tamanho", [
      ["p", "P"],
      ["m", "M"],
      ["g", "G"],
      ["xl", "XL"],
    ])}${choices("theme", "Tema", [
      ["light", "Claro"],
      ["dark", "Escuro"],
    ])}</div>`;
  }
  function desktopManageHTML(w) {
    if (!desktopBridge()) return "";
    const dw = desktopWidgetFor(w.id);
    const busy = !!HW.desktopBusy[w.id];
    let body;
    if (dw) {
      body =
        appearanceControls(dw, busy) +
        '<div class="added">' +
        '<button type="button" class="dw-btn dw-btn--outline" data-act="dw-toggle" data-id="' +
        esc(w.id) +
        '" data-active="' +
        (dw.active ? "1" : "0") +
        '"' +
        (busy ? " disabled" : "") +
        ">" +
        icon(dw.active ? "pause" : "play") +
        (dw.active ? "Desativar" : "Ativar") +
        "</button>" +
        '<button type="button" class="dw-btn dw-btn--outline" data-act="dw-focus" data-id="' +
        esc(w.id) +
        '" data-active="' +
        (dw.active ? "1" : "0") +
        '"' +
        (busy ? " disabled" : "") +
        ">" +
        icon("monitor") +
        "Abrir no desktop</button>" +
        '<button type="button" class="dw-btn dw-btn--outline" data-act="dw-remove" data-id="' +
        esc(w.id) +
        '"' +
        (busy ? " disabled" : "") +
        ">" +
        icon("x") +
        "Remover da área de trabalho</button>" +
        '</div><details class="fold"><summary>Como funciona a sincronização?</summary><div class="fold__body">A rotina pausa quando você desativa ou remove a última instalação ativa.</div></details>';
    } else {
      body =
        '<p class="addbox__note">' +
        icon("monitor") +
        "<span>Use este widget numa janela própria do DougBot no desktop, com estado sincronizado.</span></p>" +
        '<div class="added"><button type="button" class="dw-btn dw-btn--primary" data-act="dw-add" data-id="' +
        esc(w.id) +
        '"' +
        (busy ? " disabled" : "") +
        ">" +
        icon("monitor") +
        (busy ? "Adicionando…" : "Adicionar à área de trabalho") +
        "</button></div>";
    }
    return (
      '<section class="homecard desktopcard" aria-label="Área de trabalho do computador">' +
      '<div class="homecard__head"><span class="homecard__ico">' +
      icon("monitor") +
      '</span><div><h3 class="homecard__title">Área de trabalho do computador</h3><p class="homecard__sub">App DougBot no desktop · ' +
      (dw ? (dw.active ? "ativo" : "desativado") : "não adicionado") +
      '</p></div><span class="scope-tag">Desktop</span></div>' +
      body +
      "</section>"
    );
  }
  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch (_e) {
      try {
        localStorage.removeItem(key);
      } catch (_e2) {}
      return null;
    }
  }
  function writeJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_e) {}
  }
  function isServerId(id) {
    return /^[0-9a-f-]{36}$/i.test(String(id || ""));
  }
  function num(v, d) {
    const n = Number(v);
    return Number.isFinite(n) ? n : d || 0;
  }
  function fmtTime(value) {
    if (!value) return "";
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return (
      d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" }) +
      ", " +
      d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })
    );
  }
  function mkOpId() {
    return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function api(path, opts) {
    opts = opts || {};
    const method = opts.method || (opts.body !== undefined ? "POST" : "GET");
    const init = {
      signal,
      method: method,
      credentials: "same-origin",
      headers: { accept: "application/json", ...opts.headers },
    };
    if (opts.body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    return fetch(path, init)
      .catch((error) => {
        if (signal.aborted) throw error;
        const err = new Error("Sem internet");
        err.network = true;
        throw err;
      })
      .then((res) => {
        if (res.status === 401) {
          onSessionExpired();
          const uerr = new Error("Sessão expirada");
          uerr.unauthorized = true;
          throw uerr;
        }
        return res.text().then((raw) => {
          let data = null;
          try {
            data = raw ? JSON.parse(raw) : null;
          } catch (_e) {}
          if (!res.ok) {
            const er = data?.error || {};
            const err = new Error(er.message || `Falha (${res.status})`);
            err.status = res.status;
            err.code = er.code || "error";
            err.params = er.params || {};
            throw err;
          }
          return data;
        });
      });
  }

  function clearLocalData() {
    try {
      const prefix = hwKey("");
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf(prefix) === 0) keys.push(k);
      }
      keys.forEach((k) => {
        localStorage.removeItem(k);
      });
    } catch (_e) {}
  }
  function onSessionExpired() {
    if (signal.aborted || HW.sessionExpired) return;
    HW.sessionExpired = true;
    clearLocalData();
    store.queue = [];
    const app = root.getElementById("app");
    if (app) {
      const back = `/login?redirect=${encodeURIComponent(`/org/${encodeURIComponent(HW.orgId)}/widgets`)}`;
      app.innerHTML =
        '<div class="app"><div class="maincol"><main class="main" tabindex="-1"><div class="page"><div class="chat-empty"><span class="chat-empty__mark" aria-hidden="true">' +
        logoMark(40) +
        '</span><h1 class="chat-empty__title">Sessão expirada</h1><p class="chat-empty__sub">Entre de novo no DougBot para sincronizar seus widgets.</p><a class="dw-btn dw-btn--primary" href="' +
        back +
        '">Entrar novamente</a></div></div></main></div></div>';
    }
  }
  function showBootError(message) {
    HW.bootError = message || "Falha ao carregar";
    const app = root.getElementById("app");
    if (app) {
      app.innerHTML =
        '<div class="app"><div class="maincol"><main class="main" tabindex="-1"><div class="page"><div class="chat-empty"><span class="chat-empty__mark" aria-hidden="true">' +
        logoMark(40) +
        '</span><h1 class="chat-empty__title">Não foi possível carregar</h1><p class="chat-empty__sub">' +
        esc(HW.bootError) +
        '</p><button type="button" class="dw-btn dw-btn--primary" data-act="retry-load">Tentar de novo</button></div></div></main></div></div>';
    }
  }

  function queueList() {
    const q = readJSON(hwKey("queue"), []);
    return Array.isArray(q) ? q : [];
  }
  function saveQueue(q) {
    writeJSON(hwKey("queue"), q);
  }
  function queueCount(widgetId) {
    return queueList()
      .filter((it) => it.widgetId === widgetId)
      .reduce((n, it) => n + (it.ops?.length || 1), 0);
  }
  function queueTotal() {
    return queueList().reduce((n, it) => n + (it.ops?.length || 1), 0);
  }

  function scheduleLabel(s) {
    return { quarter: "15 min", half: "30 min", hour: "1 h", day: "1 dia", week: "1 sem", manual: null }[s] || null;
  }
  function normalizeConnector(c, title) {
    if (!c) return null;
    const out = Object.assign({}, c);
    out.widget = title || out.widget || "Widget";
    out.scope = c.scope === "read_write" || c.scope === "Ler e alterar" ? "Ler e alterar" : "Ler";
    if (!out.hosts && out.host) out.hosts = [out.host];
    if (!out.hosts) out.hosts = [];
    out.id = c.id || "conector";
    return out;
  }
  function schemaFor(w) {
    const schema = deep(w.spec?.stateSchema || {});
    const fields = w.stateFields || [];
    fields.forEach((f) => {
      const key = f.key;
      if (!key) return;
      const existing = schema[key] || {};
      if (f.kind === "counter" || f.type === "counter") {
        schema[key] = Object.assign(
          {
            type: "counter",
            min: 0,
            max: 999,
            initial: num(w.state?.[key], existing.initial != null ? existing.initial : 0),
          },
          existing,
          {
            type: "counter",
            min: f.min != null ? f.min : existing.min != null ? existing.min : 0,
            max: f.max != null ? f.max : existing.max != null ? existing.max : 999,
          },
        );
      } else if (f.kind === "bool" || f.type === "bool") {
        schema[key] = Object.assign({ type: "bool", initial: false }, existing, {
          type: "bool",
          initial: existing.initial != null ? existing.initial : false,
        });
      } else if (f.kind === "text" || f.type === "text") {
        schema[key] = Object.assign({ type: "text", initial: "", maxLength: 200 }, existing, {
          type: "text",
          maxLength: f.maxLength != null ? f.maxLength : existing.maxLength != null ? existing.maxLength : 200,
        });
      } else if (f.kind === "list" || f.type === "list") {
        schema[key] = Object.assign({ type: "list", initial: [], maxItems: 12 }, existing, {
          type: "list",
          maxItems: f.maxItems != null ? f.maxItems : existing.maxItems != null ? existing.maxItems : 12,
        });
      }
    });
    function field(key, def) {
      if (!schema[key]) schema[key] = def;
    }
    const st = w.state || {};
    if (w.tpl === "placar") {
      field("wins", { type: "counter", initial: num(w.wins, 0), min: 0, max: 99, label: "Nosso time" });
      field("losses", { type: "counter", initial: num(w.losses, 0), min: 0, max: 99, label: "Outro time" });
      field("p_hist", {
        type: "list",
        initial: Array.isArray(w.p_hist) ? w.p_hist.slice(-20) : [],
        maxItems: 20,
        maxLength: 8,
      });
    } else if (w.tpl === "agua") {
      field("agua", {
        type: "counter",
        initial: num(w.value != null ? w.value : st.agua, 0),
        min: 0,
        max: 20,
        label: "Copos hoje",
      });
      field("goal", {
        type: "counter",
        initial: num(w.goal != null ? w.goal : st.goal, 8),
        min: 1,
        max: 16,
        label: "Meta",
      });
      field("habits", { type: "list", initial: deep(w.habits || []), maxItems: 12, maxLength: 120 });
    } else if (w.tpl === "habitos") {
      field("habits", { type: "list", initial: deep(w.habits || st.habits || []), maxItems: 12, maxLength: 120 });
    } else if (w.tpl === "mercado") {
      field("items", { type: "list", initial: deep(w.items || []), maxItems: 50, maxLength: 120 });
      field("pao", { type: "bool", initial: false, label: "Pão" });
    } else if (w.tpl === "contagem") {
      field("marcos", { type: "list", initial: deep(w.marcos || []), maxItems: 20, maxLength: 120 });
    }
    return schema;
  }
  function stateOf(w) {
    const st = deep(w.state || {});
    if (w.tpl === "placar") {
      st.wins = num(w.wins, num(st.wins, 0));
      st.losses = num(w.losses, num(st.losses, 0));
      st.p_hist = Array.isArray(w.p_hist) ? w.p_hist.slice(-20) : Array.isArray(st.p_hist) ? st.p_hist : [];
    } else if (w.tpl === "agua") {
      st.agua = num(w.value != null ? w.value : st.agua, 0);
      st.goal = num(w.goal != null ? w.goal : st.goal, 8);
      st.habits = deep(w.habits || st.habits || []);
    } else if (w.tpl === "habitos") {
      st.habits = deep(w.habits || st.habits || []);
    } else if (w.tpl === "mercado") {
      st.items = deep(w.items || st.items || []);
      if (typeof st.pao !== "boolean") st.pao = false;
    } else if (w.tpl === "contagem") {
      st.marcos = deep(w.marcos || st.marcos || []);
    }
    const schema = schemaFor(w);
    Object.keys(schema).forEach((k) => {
      if (st[k] === undefined) {
        const d = schema[k];
        st[k] =
          d.type === "counter"
            ? d.initial != null
              ? d.initial
              : 0
            : d.type === "bool"
              ? !!d.initial
              : d.type === "list"
                ? []
                : d.initial != null
                  ? d.initial
                  : "";
      }
    });
    return st;
  }
  function hydrateTemplate(w) {
    const st = deep(w.state || {});
    const schema = w.spec?.stateSchema || schemaFor(w);
    Object.keys(schema).forEach((k) => {
      if (st[k] === undefined) {
        const d = schema[k];
        st[k] =
          d.type === "counter"
            ? d.initial != null
              ? d.initial
              : 0
            : d.type === "bool"
              ? !!d.initial
              : d.type === "list"
                ? []
                : d.initial != null
                  ? d.initial
                  : "";
      }
    });
    w.state = st;
    w.stateSchema = schema;
    if (w.tpl === "placar") {
      w.wins = num(st.wins, 0);
      w.losses = num(st.losses, 0);
      w.p_hist = Array.isArray(st.p_hist) ? st.p_hist.slice(-20) : [];
      if (!Array.isArray(w.undos)) w.undos = [];
    } else if (w.tpl === "agua") {
      w.value = num(st.agua, 0);
      w.goal = num(st.goal, 8);
      w.habits = Array.isArray(st.habits) ? deep(st.habits) : [];
      w.w_hist7 = w.data?.hist7 || w.w_hist7 || [5, 7, 8, 6, 8, 5, 4];
    } else if (w.tpl === "habitos") {
      w.habits = Array.isArray(st.habits) ? deep(st.habits) : [];
    } else if (w.tpl === "mercado") {
      w.items = Array.isArray(st.items) ? deep(st.items) : [];
    } else if (w.tpl === "contagem") {
      w.marcos = Array.isArray(st.marcos) ? deep(st.marcos) : [];
    } else if (w.tpl === "pedidos") {
      w.p_items = deep(w.data?.p_items || w.p_items || []);
    }
    return w;
  }
  function mapView(view) {
    const spec = view.spec || {};
    const title = view.title || spec.title || "Widget";
    const connector = normalizeConnector(spec.connector, title);
    if (connector) {
      CONNECTORS[connector.id] = Object.assign({}, CONNECTORS[connector.id] || {}, connector);
    }
    const w = {
      id: view.id,
      name: title,
      tpl: spec.template || "custom",
      icon: view.icon || spec.icon || "widgets",
      kind: spec.kind || "local",
      rev: view.specRev || 1,
      schedule: scheduleLabel(view.schedule),
      status: view.status || "ok",
      failureCode: view.failureCode || "",
      failureDetail: view.failureDetail || "",
      summary: view.summary || "",
      connector: connector,
      skin: spec.skin || "paper",
      accent: spec.accent || "lime",
      permission: view.permission || (connector ? "pending" : "none"),
      permissionRev: view.permissionRev || 0,
      permissionRequired: !!view.permissionRequired,
      pending: view.pending || null,
      stateFields: Object.keys(spec.stateSchema || {}).map((k) => {
        const d = spec.stateSchema[k];
        return Object.assign(
          {
            key: k,
            kind: d.type === "counter" ? "counter" : d.type === "bool" ? "bool" : d.type === "text" ? "text" : "list",
          },
          d,
        );
      }),
      state: deep(view.state || {}),
      data: deep(view.data || {}),
      blocks: deep(spec.blocks || []),
      history: (view.history || []).map((h) => ({ rev: h.rev, at: fmtTime(h.at || h.createdAt), note: h.note || "" })),
      questionCount: view.questionCount || 0,
      questionLimit: view.questionLimit || 30,
      answerText: view.answer ? view.answer.text : "",
      example: view.example === true,
      prompt: view.prompt || "",
      routine: view.routine || null,
      installations: view.installations || [],
      spec: deep(spec),
      stateSchema: deep(spec.stateSchema || {}),
      actions: deep(spec.actions || {}),
      manifest: view.manifest || null,
      _serverState: deep(view.state || {}),
      stateRev: view.stateRev || 0,
      askOpen: false,
      askLoading: false,
    };
    hydrateTemplate(w);
    if (w.example && w.tpl === "agua" && w.spec && Array.isArray(w.spec.blocks)) {
      w.spec.blocks = w.spec.blocks.map((b) =>
        b && b.type === "progress" && typeof b.max === "number" && b.max > 8 ? Object.assign({}, b, { max: 8 }) : b,
      );
      w.blocks = deep(w.spec.blocks);
    }
    store.perm[connector ? connector.id : w.id] = w.permission;
    store.questions[w.id] = w.questionCount;
    return w;
  }
  function applyViewToExisting(w, view) {
    const mapped = mapView(view);
    const extras = { undos: w.undos, androidAdded: w.androidAdded, androidSize: w.androidSize, wallpaper: w.wallpaper };
    Object.keys(w).forEach((k) => {
      if (!(k in mapped) && !(k in extras)) delete w[k];
    });
    Object.keys(mapped).forEach((k) => {
      w[k] = mapped[k];
    });
    if (extras.undos) w.undos = extras.undos;
    if (extras.androidAdded != null) w.androidAdded = extras.androidAdded;
    if (extras.androidSize) w.androidSize = extras.androidSize;
    if (extras.wallpaper != null) w.wallpaper = extras.wallpaper;
    return w;
  }
  function currentPerm(w) {
    if (!w?.connector && !w?.permissionRequired) return "granted";
    return w.permission || store.perm[w.connector?.id] || "pending";
  }
  function widgetForConnector(cid) {
    return store.widgets.filter((w) => w.connector && w.connector.id === cid)[0] || null;
  }
  function activePermitWidget() {
    if (store.permitWidgetId) return widgetById(store.permitWidgetId);
    return widgetForConnector(store.permitW) || null;
  }
  function permitTargetFromEl(el, acid) {
    const wid = el?.dataset ? el.dataset.wId || el.dataset.widgetId || "" : "";
    if (wid) return widgetById(wid);
    if (store.permitWidgetId) {
      const sw = widgetById(store.permitWidgetId);
      if (sw) return sw;
    }
    if (el?.dataset?.id) {
      const pw = widgetById(el.dataset.id);
      if (pw) return pw;
    }
    return widgetForConnector(acid) || null;
  }

  function specOf(w) {
    const schema = schemaFor(w);
    const actions = deep(w.spec?.actions || w.actions || {});
    if (w.tpl === "placar" && !actions.reset) actions.reset = { kind: "reset", label: "Zerar placar" };
    if (w.tpl === "agua") {
      if (!actions.drink)
        actions.drink = { kind: "state", label: "Somar um copo", ops: [{ op: "inc", path: "agua", by: 1 }] };
      if (!actions.undrink)
        actions.undrink = { kind: "state", label: "Subtrair um copo", ops: [{ op: "dec", path: "agua", by: 1 }] };
    }
    if (w.tpl === "habitos") {
      if (!actions.reset) actions.reset = { kind: "reset", label: "Limpar checks de hoje" };
      delete actions.drink;
      delete actions.undrink;
    }
    const spec = {
      ...w.spec,
      version: 1,
      title: w.name || "Widget",
      icon: w.icon || "widgets",
      accent: w.accent || "lime",
      platforms: w.spec?.platforms || ["ios", "android", "web", "desktop"],
      kind: w.kind || "local",
      template: w.tpl || "custom",
      skin: w.skin || "paper",
      example: w.example === true,
      connector: w.connector
        ? (() => {
            const out = {};
            [
              "id",
              "app",
              "scope",
              "hosts",
              "what",
              "cta",
              "allowTitle",
              "lead",
              "bgTitle",
              "bgConnector",
              "bgService",
              "bgWarn",
            ].forEach((k) => {
              if (w.connector[k] !== undefined) out[k] = w.connector[k];
            });
            out.scope = out.scope === "Ler e alterar" || out.scope === "read_write" ? "read_write" : "read";
            out.hosts = Array.isArray(out.hosts) ? out.hosts.map((host) => String(host).toLowerCase()) : [];
            return out;
          })()
        : null,
      stateSchema: schema,
      actions: actions,
      blocks: deep(w.blocks || []),
    };
    if (w.spec?.dataSchema) spec.dataSchema = deep(w.spec.dataSchema);
    return spec;
  }

  function updateQueuedBadges() {
    const _off = !navigator.onLine || HW.offline;
    $$("[data-sync-badge]").forEach((el) => {
      const wid = el.dataset.syncWidget || "";
      el.outerHTML = syncBadgeHTML(wid ? widgetById(wid) : null);
    });
    applyLocale();
  }
  function syncBadgeHTML(w) {
    if (HW.sessionExpired) return "";
    const q = w ? queueCount(w.id) : queueTotal();
    const attr = ` data-sync-badge${w ? ` data-sync-widget="${esc(w.id)}"` : ""}`;
    if (!navigator.onLine || HW.offline) {
      return (
        '<span class="w-sync w-sync--off"' +
        attr +
        '><span class="w-sync__txt">' +
        icon("wifioff") +
        "Offline · último salvo</span>" +
        (q > 0 ? `<span class="w-queue">${q} na fila</span>` : "") +
        "</span>"
      );
    }
    if (q > 0) {
      return (
        '<div class="w-sync w-sync--off"' +
        attr +
        '><span class="w-sync__txt">' +
        icon("spin", "spin") +
        "Sincronizando " +
        q +
        '…</span><span class="w-queue">' +
        q +
        " na fila</span></div>"
      );
    }
    return `<div class="w-sync"${attr}><span class="w-sync__txt">${icon("check")}Sincronizado</span></div>`;
  }
  function failureInfo(w) {
    if (!w || (w.status !== "failed" && w.status !== "needs_ai")) return null;
    const code = String(w.failureCode || (w.status === "needs_ai" ? "needs_ai" : "failed")).toLowerCase();
    if (/permission|needs_ai/.test(code)) {
      return {
        tone: "warn",
        icon: "lock",
        title: "Permissão necessária",
        reason: "Permita o acesso para atualizar este widget.",
        action: "permission",
      };
    }
    if (/budget|orcamento/.test(code)) {
      return {
        tone: "err",
        icon: "alert",
        title: "Sem orçamento para atualizar",
        reason: "Os dados mostrados são os últimos salvos. Ajuste o orçamento para retomar.",
        action: "refresh",
      };
    }
    if (/computer|computador/.test(code)) {
      return {
        tone: "err",
        icon: "alert",
        title: "Computador indisponível",
        reason: "O computador do DougBot não respondeu. Os dados mostrados são os últimos salvos.",
        action: "refresh",
      };
    }
    if (/connector|conector|token|reconnect/.test(code)) {
      return {
        tone: "err",
        icon: "unlink",
        title: "Conector desconectado",
        reason: "Reconecte o app conectado para atualizar. Os dados mostrados estão desatualizados.",
        action: "permission",
      };
    }
    if (/plan|plano|quota/.test(code)) {
      return {
        tone: "err",
        icon: "alert",
        title: "Limite do plano atingido",
        reason: "Os dados mostrados são os últimos salvos. Ajuste o plano para retomar a atualização.",
        action: "refresh",
      };
    }
    if (/provider|model|timeout|ia/.test(code)) {
      return {
        tone: "err",
        icon: "alert",
        title: "Não foi possível atualizar",
        reason: "O provedor de IA não respondeu. Mostrando o último salvo.",
        action: "refresh",
      };
    }
    if (w.status === "failed") {
      return {
        tone: "err",
        icon: "alert",
        title: "A atualização falhou",
        reason: w.failureDetail || "Não foi possível atualizar, mostrando o último salvo.",
        action: "refresh",
      };
    }
    return {
      tone: "warn",
      icon: "alert",
      title: "Precisa de atenção",
      reason: w.failureDetail || "Não foi possível atualizar, mostrando o último salvo.",
      action: "refresh",
    };
  }
  function widgetStatusBannerHTML(w) {
    const info = failureInfo(w);
    if (!info) return "";
    const paused = !!w.routine?.pausedReason;
    let actions =
      '<button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="resolve-widget" data-id="' +
      esc(w.id) +
      '">' +
      icon("refresh") +
      "Resolver</button>";
    if (w.routine) {
      actions +=
        '<button type="button" class="dw-btn dw-btn--ghost dw-btn--sm" data-act="routine-toggle" data-id="' +
        esc(w.id) +
        '">' +
        icon(paused ? "refresh" : "pause") +
        (paused ? "Retomar rotina" : "Pausar rotina") +
        "</button>";
    }
    return (
      '<div class="w-alert w-alert--' +
      info.tone +
      '" role="status" data-w-status="' +
      esc(w.id) +
      '" data-status="' +
      esc(w.status) +
      '">' +
      '<span class="w-alert__ico">' +
      icon(info.icon) +
      "</span>" +
      '<div class="w-alert__txt"><b>' +
      esc(info.title) +
      "</b><span>" +
      esc(info.reason) +
      "</span>" +
      '<div class="w-alert__chips"><span class="chip chip--warn">' +
      icon("alert") +
      "Desatualizado</span>" +
      (paused ? `<span class="chip chip--ghost">${icon("pause")}Rotina pausada</span>` : "") +
      "</div></div>" +
      '<div class="w-alert__actions">' +
      actions +
      "</div>" +
      "</div>"
    );
  }
  const CACHE_DEBOUNCE_MS = 250;
  let lastCachedActive = "";
  function flushCacheState() {
    if (HW.cacheTimer) {
      clearTimeout(HW.cacheTimer);
      HW.cacheTimer = null;
    }
    if (!HW.cacheDirty || !HW.booted || HW.sessionExpired || !HW.orgId || !HW.userId) return;
    HW.cacheDirty = false;
    try {
      const active = store.chat.active || "novo";
      writeJSON(hwKey("cache"), {
        at: Date.now(),
        widgets: store.widgets,
        convs: store.chat.convs,
        active,
      });
      writeJSON(hwKey("activeConv"), active);
      // Drop legacy duplicate `convs` key once consolidated into `cache` so reloads read fresh state and save ~50% storage.
      localStorage.removeItem(hwKey("convs"));
      lastCachedActive = active;
    } catch (_e) {}
  }
  function cacheState() {
    if (signal.aborted || !HW.booted || HW.sessionExpired || !HW.orgId || !HW.userId) return;
    HW.cacheDirty = true;
    if (!HW.cacheTimer) {
      HW.cacheTimer = setTimeout(flushCacheState, CACHE_DEBOUNCE_MS);
    }
  }

  function queueOps(w, ops) {
    if (!w || !Array.isArray(ops) || ops.length === 0) return;
    const normalized = ops.map((op) => {
      const copy = Object.assign({ at: new Date().toISOString() }, op);
      if (!copy.opId) copy.opId = mkOpId();
      return copy;
    });
    const q = queueList();
    q.push({ widgetId: w.id, ops: normalized });
    saveQueue(q);
    cacheState();
    updateQueuedBadges();
    if (navigator.onLine) flushQueue();
  }
  function applyCanonicalState(w, state, stateRev) {
    w.state = deep(state || {});
    if (typeof stateRev === "number") w.stateRev = stateRev;
    w._serverState = deep(w.state);
    hydrateTemplate(w);
    store.questions[w.id] = w.questionCount;
    cacheState();
    notifyDesktopWidget(w.id);
    refreshWidgets();
    updateQueuedBadges();
    if (parseHash().path === "/widgets" || parseHash().path === "/widget") render();
  }
  let flushing = null;
  function flushQueue() {
    if (flushing) return flushing;
    if (signal.aborted || HW.syncing || HW.sessionExpired || !HW.booted) return Promise.resolve();
    if (!navigator.onLine) {
      HW.offline = true;
      updateQueuedBadges();
      return Promise.resolve();
    }
    const q = queueList();
    if (q.length === 0) {
      updateQueuedBadges();
      return Promise.resolve();
    }
    if (HW.retryTimer) {
      clearTimeout(HW.retryTimer);
      HW.retryTimer = null;
    }
    HW.syncing = true;
    updateQueuedBadges();
    const byWidget = {};
    const order = [];
    q.forEach((item) => {
      if (!item?.widgetId || !Array.isArray(item.ops)) return;
      if (!byWidget[item.widgetId]) {
        byWidget[item.widgetId] = [];
        order.push(item.widgetId);
      }
      byWidget[item.widgetId] = byWidget[item.widgetId].concat(item.ops);
    });
    let failed = [];
    let firstError = null;
    let retryable = false;
    flushing = (async () => {
      for (let i = 0; i < order.length; i++) {
        const wid = order[i];
        const w = widgetById(wid);
        if (!w) {
          continue;
        }
        try {
          const res = await api(`${hwBase()}/${wid}/state`, { method: "POST", body: { ops: byWidget[wid] } });
          if (signal.aborted) return;
          applyCanonicalState(w, res.state, res.stateRev);
        } catch (e) {
          if (signal.aborted) return;
          if (e?.unauthorized) {
            failed = [];
            break;
          }
          if (e?.network) {
            failed.push({ widgetId: wid, ops: byWidget[wid] });
            retryable = true;
          } else if (e && e.status === 404) {
            /* widget deleted elsewhere: drop */
          } else if (e && e.status === 422) {
            firstError = e; /* invalid op: drop so the queue cannot jam */
          } else if (e && e.status >= 500) {
            failed.push({ widgetId: wid, ops: byWidget[wid] });
            retryable = true;
          } else {
            firstError = firstError || e;
            failed.push({ widgetId: wid, ops: byWidget[wid] });
          }
        }
      }
      if (HW.sessionExpired) {
        try {
          localStorage.removeItem(hwKey("queue"));
        } catch (_e) {}
        HW.syncing = false;
        flushing = null;
        return;
      }
      const current = queueList();
      // Anything appended while the flush was in flight stays; failed batches are kept once.
      const sent = new Set(q.flatMap((item) => item.ops.map((op) => op.opId)));
      const appended = current.flatMap((item) => {
        const ops = item.ops.filter((op) => !sent.has(op.opId));
        return ops.length ? [{ widgetId: item.widgetId, ops }] : [];
      });
      saveQueue(failed.concat(appended));
      HW.syncing = false;
      flushing = null;
      cacheState();
      updateQueuedBadges();
      if (navigator.onLine && !HW.sessionExpired && retryable) {
        HW.retryAttempts = (HW.retryAttempts || 0) + 1;
        const delay = Math.min(30000, 1500 * 2 ** Math.min(HW.retryAttempts - 1, 4));
        if (HW.retryTimer) clearTimeout(HW.retryTimer);
        HW.retryTimer = setTimeout(() => {
          HW.retryTimer = null;
          if (navigator.onLine && !HW.sessionExpired && queueTotal() > 0) flushQueue();
        }, delay);
        showToast("Não foi possível atualizar, mostrando o último salvo.");
      } else if (!firstError && failed.length === 0 && !retryable) {
        resetSyncRetry();
      }
      if (navigator.onLine && queueTotal() > 0 && !firstError && failed.length === 0 && !retryable)
        HW.flushTimer = setTimeout(flushQueue, 200);
      if (firstError) showToast(firstError.message || "Não foi possível sincronizar");
    })();
    return flushing;
  }
  function resetSyncRetry() {
    HW.retryAttempts = 0;
    if (HW.retryTimer) {
      clearTimeout(HW.retryTimer);
      HW.retryTimer = null;
    }
  }
  function stateDiffOps(w) {
    const next = stateOf(w);
    const prev = w._serverState || {};
    const schema = schemaFor(w);
    const ops = [];
    Object.keys(schema).forEach((key) => {
      const a = JSON.stringify(prev[key]);
      const b = JSON.stringify(next[key]);
      if (a !== b) ops.push({ opId: mkOpId(), path: key, op: "set", value: next[key], at: new Date().toISOString() });
    });
    return ops;
  }

  async function persistSpec(w, note) {
    const spec = specOf(w);
    const body = {
      spec: spec,
      title: w.name,
      prompt: w.prompt || "",
      note: note || "Editado",
      schedule: w.kind === "live" ? undefined : "manual",
    };
    let res;
    if (isServerId(w.id)) {
      res = await api(`${hwBase()}/${w.id}/spec`, { method: "PUT", body: body });
    } else {
      body.schedule = w.schedule || (w.kind === "live" ? "hour" : "manual");
      res = await api(hwBase(), { method: "POST", body: body });
    }
    if (!res?.widget) throw new Error("Resposta inválida do servidor");
    return res.widget;
  }
  async function persistWidgetEdit(w, note) {
    try {
      const localState = stateOf(w);
      const pendingOps = stateDiffOps(w);
      const view = await persistSpec(w, note);
      applyViewToExisting(w, view);
      if (pendingOps.length) {
        w.state = deep(localState);
        hydrateTemplate(w);
        w._serverState = deep(view.state || {});
        queueOps(w, pendingOps);
      }
      cacheState();
      notifyDesktopWidget(w.id);
      if (view.pending) showToast("Mudança amplia permissões · aguardando você permitir");
      return view;
    } catch (e) {
      if (e?.unauthorized) return null;
      showToast(e?.network ? "Sem internet: mudança não sincronizada" : e.message || "Não foi possível salvar");
      return null;
    }
  }
  async function apiCreateTemplate(tpl, opts) {
    opts = opts || {};
    const body = {
      template: tpl,
      platform: opts.platform || "web",
      note: opts.note || `Criado do modelo ${HW.templates[tpl]?.name || tpl}`,
    };
    const res = await api(hwBase(), { method: "POST", body: body });
    return mapView(res.widget);
  }
  async function setPermissionForWidget(w, action, _options) {
    if (!w) {
      showToast("Widget não encontrado");
      return null;
    }
    try {
      const res = await api(`${hwBase()}/${w.id}/permission`, { method: "POST", body: { action: action } });
      applyViewToExisting(w, res.widget);
      store.perm[w.connector ? w.connector.id : w.id] = w.permission;
      notifyDesktopWidget(w.id);
      // refresh data after grant
      try {
        const list = await api(hwBase());
        const fresh = (list.widgets || []).filter((v) => v.id === w.id)[0];
        if (fresh) applyViewToExisting(w, fresh);
      } catch (_e) {}
      await reconcileFromServer(true);
      return res.widget;
    } catch (e) {
      if (e?.unauthorized) return null;
      showToast(
        e?.network ? "Sem internet: permissão não alterada" : e.message || "Não foi possível alterar a permissão",
      );
      return null;
    }
  }
  async function askWidget(w) {
    if (!w || w.askLoading) return;
    if (!navigator.onLine) {
      showToast("Perguntar precisa de internet");
      return;
    }
    const q =
      w.tpl === "pedidos"
        ? "O que vendeu mais hoje?"
        : w.tpl === "reuniao"
          ? "Quando é a próxima reunião?"
          : w.tpl === "agua"
            ? "Quantos copos de água hoje?"
            : w.tpl === "habitos"
              ? "Quantos hábitos eu já marquei hoje?"
              : w.tpl === "placar"
                ? "Como está o placar?"
                : w.tpl === "mercado"
                  ? "O que falta comprar?"
                  : "Resuma este widget.";
    w.askLoading = true;
    refreshWidgets();
    try {
      const res = await api(`${hwBase()}/${w.id}/ask`, { method: "POST", body: { question: q } });
      w.answerText = res.answer;
      w.questionCount = res.used;
      store.questions[w.id] = res.used;
      w.askOpen = true;
      w.askLoading = false;
      cacheState();
      notifyDesktopWidget(w.id);
      render();
      showToast(`Pergunta respondida · ${res.used} de ${res.limit} hoje`);
    } catch (e) {
      w.askLoading = false;
      if (e?.unauthorized) return;
      if (e && e.code === "home_widget.question_limit") {
        w.questionCount = 30;
        store.questions[w.id] = 30;
        showToast("Limite de 30 perguntas por dia atingido. Renova amanhã às 00:00.");
        render();
        return;
      }
      if (e && e.code === "home_widget.permission_required") {
        showToast("Permita o acesso ao widget antes de perguntar.");
        render();
        return;
      }
      showToast(e?.network ? "Perguntar precisa de internet" : e.message || "Não foi possível perguntar");
      render();
    }
  }
  async function runWidgetAction(w, actionKey, confirm) {
    if (!navigator.onLine) {
      showToast("Esta ação precisa de internet");
      return null;
    }
    try {
      const res = await api(`${hwBase()}/${w.id}/actions/${encodeURIComponent(actionKey)}`, {
        method: "POST",
        body: { confirm: confirm === true },
      });
      if (res && res.status === "pending_confirmation") {
        store.modal = {
          type: "confirm_action",
          id: w.id,
          actionKey: actionKey,
          message: res.message || "Confirmar ação?",
          focusReturn: store.lastActSel || "",
        };
        render();
        return res;
      }
      if (res?.dataPatch) {
        w.data = deep(res.dataPatch);
        hydrateTemplate(w);
      }
      if (res?.state && typeof res.stateRev === "number") applyCanonicalState(w, res.state, res.stateRev);
      notifyDesktopWidget(w.id);
      showToast(res?.message ? res.message : "Ação concluída");
      await reconcileFromServer(true);
      render();
      return res;
    } catch (e) {
      if (e?.unauthorized) return null;
      if (e && e.code === "home_widget.permission_required") {
        showToast("Permissão necessária para esta ação.");
        go(
          "#/permitir?w=" +
            (w.connector ? w.connector.id : "") +
            (w.connector && w.connector.id === "pedidos" ? "&bg=1" : "") +
            "&wid=" +
            encodeURIComponent(w.id),
        );
        return null;
      }
      showToast(e?.network ? "Esta ação precisa de internet" : e.message || "Ação recusada");
      return null;
    }
  }

  function normalizeConvs(convs, widgets) {
    const byTpl = {};
    widgets.forEach((w) => {
      if (w.tpl && !byTpl[w.tpl]) byTpl[w.tpl] = w.id;
    });
    Object.keys(convs).forEach((k) => {
      const c = convs[k];
      if (!c || !Array.isArray(c.msgs)) return;
      // Guardada enquanto o agente trabalhava: ninguém mais espera por ele nesta página.
      if (c.agentBusy) {
        c.agentBusy = false;
        c.msgs.push({ role: "bot", type: "text", text: AGENT_STILL_WORKING });
      }
      if (c.widgetId && !widgetById(c.widgetId)) c.widgetId = byTpl[c.widgetId] || null;
      c.msgs.forEach((m) => {
        if (!m) return;
        if (m.widgetId && !widgetById(m.widgetId)) m.widgetId = byTpl[m.widgetId] || null;
        if (m.type === "perm" && m.connector) {
          const mw = m.widgetId ? widgetById(m.widgetId) : null;
          if (mw?.connector && CONNECTORS[mw.connector.id]) m.connector = mw.connector.id;
        }
      });
    });
  }
  function startPolling() {
    if (signal.aborted) return;
    if (HW.pollTimer) clearInterval(HW.pollTimer);
    HW.pollTimer = setInterval(() => {
      if (document.hidden || HW.sessionExpired || HW.flagOff || !navigator.onLine || HW.syncing || queueTotal() > 0)
        return;
      if (parseHash().path.indexOf("/editor/") === 0) return;
      reconcileFromServer();
      if (desktopBridge()) refreshDesktopWidgets();
    }, 5000);
  }
  async function reconcileFromServer(force) {
    if (signal.aborted || !HW.booted || HW.sessionExpired || HW.flagOff || !navigator.onLine) return;
    if (!force && HW.syncing) return;
    try {
      const data = await api(hwBase());
      const list = data?.widgets || [];
      let changed = false;
      const seen = {};
      list.forEach((view) => {
        seen[view.id] = true;
        const local = widgetById(view.id);
        if (local && queueCount(view.id) > 0 && !force) return;
        if (local) {
          const before = JSON.stringify([
            local.rev,
            local.stateRev,
            local.permission,
            local.pending,
            local.name,
            local.data,
            local.state,
            local.questionCount,
          ]);
          applyViewToExisting(local, view);
          const after = JSON.stringify([
            local.rev,
            local.stateRev,
            local.permission,
            local.pending,
            local.name,
            local.data,
            local.state,
            local.questionCount,
          ]);
          if (before !== after) changed = true;
        } else {
          store.widgets.push(mapView(view));
          changed = true;
        }
      });
      store.widgets = store.widgets.filter((w) => {
        if (!isServerId(w.id)) return true;
        if (!seen[w.id]) {
          StoreCleanupConversation(w.id);
          changed = true;
          return false;
        }
        return true;
      });
      if (changed) {
        cacheState();
        if (parseHash().path.indexOf("/editor/") !== 0) {
          render();
        } else {
          refreshWidgets();
        }
      }
    } catch (e) {
      if (e?.network) {
        HW.offline = true;
        updateQueuedBadges();
      }
    }
  }
  function StoreCleanupConversation(widgetId) {
    Object.keys(store.chat.convs).forEach((k) => {
      const c = store.chat.convs[k];
      if (c.widgetId === widgetId) c.widgetId = null;
      (c.msgs || []).forEach((m) => {
        if (m && m.widgetId === widgetId) m.widgetId = null;
      });
    });
  }

  function loadCachedOffline() {
    const cached = readJSON(`douggy:${HW.orgId}:${HW.userId}:cache`, null);
    if (!cached || !Array.isArray(cached.widgets)) return false;
    store.widgets = cached.widgets.map((w) => {
      w.connector = normalizeConnector(w.connector, w.name);
      if (w.connector) CONNECTORS[w.connector.id] = Object.assign({}, CONNECTORS[w.connector.id] || {}, w.connector);
      if (!w._serverState) w._serverState = deep(w.state || {});
      hydrateTemplate(w);
      return w;
    });
    let storedConvs = cached.convs && typeof cached.convs === "object" ? cached.convs : null;
    if (!storedConvs) storedConvs = readJSON(`douggy:${HW.orgId}:${HW.userId}:convs`, null);
    const convs = storedConvs && typeof storedConvs === "object" ? storedConvs : seedConvs();
    if (!convs.novo)
      convs.novo = {
        id: "novo",
        title: "Nova conversa",
        msgs: [],
        widgetId: null,
        pending: null,
        building: null,
        skill: null,
      };
    normalizeConvs(convs, store.widgets);
    store.chat.convs = convs;
    const savedActiveOff = readJSON(`douggy:${HW.orgId}:${HW.userId}:activeConv`, cached.active || "novo");
    store.chat.active = convs[savedActiveOff] ? savedActiveOff : "novo";
    lastCachedActive = store.chat.active;
    HW.booted = true;

    store.lastHash = location.hash;
    render();
    refreshDesktopWidgets();
    return true;
  }

  // ---------- i18n: 14 idiomas do DougBot, com fallback por string ----------
  const UI_LOCALES = ["en", "pt-BR", "es", "fr", "de", "it", "nl", "ja", "ko", "zh-Hans", "id", "tr", "pl", "ru"];
  function normLocale(raw) {
    const tag = String(raw || "")
      .trim()
      .replace(/_/g, "-")
      .toLowerCase();
    if (!tag) return "en";
    if (tag.indexOf("pt") === 0) return "pt-BR";
    if (tag.indexOf("zh") === 0) return "zh-Hans";
    if (tag === "in") return "id";
    const base = tag.split("-")[0];
    const hit = UI_LOCALES.filter((c) => c.toLowerCase().split("-")[0] === base)[0];
    return hit || "en";
  }
  const UI = {
    en: {
      "Nova conversa": "New chat",
      "CONVERSAS DE EXEMPLO": "EXAMPLE CHATS",
      Widgets: "Widgets",
      "Ajustes · Widgets": "Settings · Widgets",
      "Estados e erros": "States and errors",
      "Atalhos Android": "Android shortcuts",
      "Peça um widget…": "Ask for a widget…",
      "No que posso ajudar?": "How can I help?",
      "Widgets para a Tela de Início": "Home screen widgets",
      "Criar um widget para a Tela de Início": "Create a home screen widget",
      "Ver meus widgets": "See my widgets",
      "Contador de água": "Water counter",
      "Pedidos da planilha": "Spreadsheet orders",
      "Placar do jogo": "Game score",
      "Próxima reunião": "Next meeting",
      "Mercado por corredor": "Market by aisle",
      "Contagem regressiva": "Countdown",
      "Widget · Só você": "Widget · Only you",
      "Editar visualmente": "Edit visually",
      "Diga ao DougBot o que mudar": "Tell DougBot what to change",
      "Adicionar à Tela de Início": "Add to Home Screen",
      "Permitir acesso?": "Allow access?",
      Permitir: "Allow",
      Negar: "Deny",
      "Agora não": "Not now",
      "Ver detalhes": "See details",
      Recusar: "Decline",
      "Criar pelo chat": "Create by chat",
      "Criar do zero": "Start blank",
      "Usar modelo": "Use template",
      "Salvar nova versão": "Save new version",
      Salvar: "Save",
      "Apagar widget": "Delete widget",
      Cancelar: "Cancel",
      Exemplo: "Example",
      "Estado local": "Local state",
      "Perguntar ao DougBot": "Ask DougBot",
      Perguntar: "Ask",
      "Perguntar aos pedidos": "Ask the orders",
      "Limite de 5 widgets": "5-widget limit",
      "Você chegou ao limite de 5 widgets": "You reached the 5-widget limit",
      "Apague um widget para abrir espaço: estado, versões e rotina do apagado somem da conta. Nada é criado pela metade.":
        "Delete a widget to make room: its state, versions and routine leave the account. Nothing is saved half-way.",
      Sincronizado: "Synced",
      "Offline · último salvo": "Offline · last saved",
      "Sessão expirada": "Session expired",
      "Entre de novo no DougBot para sincronizar seus widgets.": "Sign in to DougBot again to sync your widgets.",
      "Entrar novamente": "Sign in again",
      "Pular para o conteúdo": "Skip to content",
      "Abrir menu": "Open menu",
      Enviar: "Send",
      Pequeno: "Small",
      Médio: "Medium",
      Grande: "Large",
      "Extra grande (iOS 27+)": "Extra large (iOS 27+)",
      "Só você vê · exemplo": "Only you see it · example",
      "Voltar ao DougBot": "Back to DougBot",
      "Fechar painel do widget": "Close widget panel",
      "Voltar para a conversa": "Back to chat",
      "Opções do widget": "Widget options",
      Permissões: "Permissions",
      "Permissão concedida": "Permission granted",
      "Permissão necessária": "Permission needed",
      "Revogar permissão": "Revoke permission",
      "Ver permissão": "See permission",
      "Perguntar à IA": "Ask AI",
      "Adicionado à Tela de Início": "Added to Home Screen",
      "Remover do exemplo": "Remove from example",
      "Criar primeiro widget pelo chat": "Create your first widget by chat",
      "Ver modelos em Ajustes › Widgets": "See templates in Settings › Widgets",
      "Criar do zero no editor": "Start blank in the editor",
      "Seus widgets": "Your widgets",
      "Estado vazio": "Empty state",
      "Nome do widget": "Widget name",
      Blocos: "Blocks",
      Propriedades: "Properties",
      Versões: "Versions",
      "Editor visual": "Visual editor",
      "Modelos prontos": "Ready-made templates",
      "Voltar ao chat": "Back to chat",
      "Perguntar sobre este widget": "Ask about this widget",
      "Fechar resposta": "Close answer",
      "Resposta do DougBot": "DougBot answer",
      "RESPOSTA DO DOUGBOT": "DOUGBOT ANSWER",
      Hoje: "Today",
      "Falta 1": "1 left",
      Faltam: "Left",
      itens: "items",
      item: "item",
      "Perguntar precisa de internet": "Asking needs internet",
      "Sem internet: criar um widget precisa de conexão.": "No internet: creating a widget needs a connection.",
      "Sem internet: apagar o widget precisa de conexão.": "No internet: deleting the widget needs a connection.",
      "Limite de 30 perguntas por dia atingido. Renova amanhã às 00:00.":
        "Daily limit of 30 questions reached. Renews tomorrow at 00:00.",
      "Permita o acesso ao widget antes de perguntar.": "Allow the widget before asking.",
      "Apagar precisa de internet": "Deleting needs internet",
      "Esta ação precisa de internet": "This action needs internet",
      "Confirmar ação": "Confirm action",
      Confirmar: "Confirm",
      Fechar: "Close",
      "Tentar de novo": "Try again",
      Atualizar: "Refresh",
      "Recomeçar do passo 1": "Restart from step 1",
      Anterior: "Previous",
      "Próximo passo": "Next step",
      "Voltar ao widget": "Back to widget",
      Escolher: "Choose",
      "Segurar Tela de Início": "Hold Home Screen",
      Editar: "Edit",
      "Adicionar Widget": "Add Widget",
      "Deslizar → Widgets": "Swipe → Widgets",
    },
    es: {
      "Nova conversa": "Nueva conversación",
      "CONVERSAS DE EXEMPLO": "CONVERSACIONES DE EJEMPLO",
      Widgets: "Widgets",
      "Ajustes · Widgets": "Ajustes · Widgets",
      "Estados e erros": "Estados y errores",
      "Atalhos Android": "Atajos Android",
      "Peça um widget…": "Pregunta o pide un widget…",
      "No que posso ajudar?": "¿En qué puedo ayudar?",
      "Widgets para a Tela de Início": "Widgets para la pantalla de inicio",
      "Criar um widget para a Tela de Início": "Crear un widget para la pantalla de inicio",
      "Ver meus widgets": "Ver mis widgets",
      "Contador de água": "Contador de agua",
      "Pedidos da planilha": "Pedidos de la hoja",
      "Placar do jogo": "Marcador del juego",
      "Próxima reunião": "Próxima reunión",
      "Mercado por corredor": "Mercado por pasillo",
      "Contagem regressiva": "Cuenta regresiva",
      "Widget · Só você": "Widget · Solo tú",
      "Editar visualmente": "Editar visualmente",
      "Diga ao DougBot o que mudar": "Dile a DougBot qué cambiar",
      "Adicionar à Tela de Início": "Añadir a la pantalla de inicio",
      "Permitir acesso?": "¿Permitir acceso?",
      Permitir: "Permitir",
      Negar: "Denegar",
      "Agora não": "Ahora no",
      "Ver detalhes": "Ver detalles",
      Recusar: "Rechazar",
      "Voltar ao chat": "Volver al chat",
      "Criar pelo chat": "Crear por chat",
      "Criar do zero": "Empezar en blanco",
      "Usar modelo": "Usar plantilla",
      "Salvar nova versão": "Guardar nueva versión",
      Salvar: "Guardar",
      "Apagar widget": "Eliminar widget",
      Cancelar: "Cancelar",
      Exemplo: "Ejemplo",
      "Estado local": "Estado local",
      "Perguntar ao DougBot": "Preguntar a DougBot",
      Perguntar: "Preguntar",
      "Perguntar aos pedidos": "Preguntar a los pedidos",
      "Limite de 5 widgets": "Límite de 5 widgets",
      "Você chegou ao limite de 5 widgets": "Llegaste al límite de 5 widgets",
      Sincronizado: "Sincronizado",
      "Offline · último salvo": "Sin conexión · último guardado",
      "Sessão expirada": "Sesión expirada",
      "Entre de novo no DougBot para sincronizar seus widgets.":
        "Inicia sesión de nuevo en DougBot para sincronizar tus widgets.",
      "Entrar novamente": "Iniciar sesión de nuevo",
      "Pular para o conteúdo": "Saltar al contenido",
      "Abrir menu": "Abrir menú",
      Enviar: "Enviar",
      Pequeno: "Pequeño",
      Médio: "Mediano",
      Grande: "Grande",
      "Extra grande (iOS 27+)": "Extra grande (iOS 27+)",
      "Só você vê · exemplo": "Solo tú lo ves · ejemplo",
      "Tentar de novo": "Intentar de nuevo",
      "Voltar ao DougBot": "Volver a DougBot",
    },
    fr: {
      "Nova conversa": "Nouvelle conversation",
      "CONVERSAS DE EXEMPLO": "CONVERSATIONS D’EXEMPLE",
      Widgets: "Widgets",
      "Ajustes · Widgets": "Réglages · Widgets",
      "Estados e erros": "États et erreurs",
      "Atalhos Android": "Raccourcis Android",
      "Peça um widget…": "Posez une question ou demandez un widget…",
      "No que posso ajudar?": "Comment puis-je aider ?",
      "Widgets para a Tela de Início": "Widgets pour l’écran d’accueil",
      "Criar um widget para a Tela de Início": "Créer un widget pour l’écran d’accueil",
      "Ver meus widgets": "Voir mes widgets",
      "Contador de água": "Compteur d’eau",
      "Pedidos da planilha": "Commandes du tableur",
      "Placar do jogo": "Tableau de score",
      "Próxima reunião": "Prochaine réunion",
      "Mercado por corredor": "Marché par rayon",
      "Contagem regressiva": "Compte à rebours",
      "Widget · Só você": "Widget · Vous seul",
      "Editar visualmente": "Modifier visuellement",
      "Diga ao DougBot o que mudar": "Dites à DougBot quoi changer",
      "Adicionar à Tela de Início": "Ajouter à l’écran d’accueil",
      "Permitir acesso?": "Autoriser l’accès ?",
      Permitir: "Autoriser",
      Negar: "Refuser",
      "Agora não": "Pas maintenant",
      "Ver detalhes": "Voir les détails",
      Recusar: "Refuser",
      "Voltar ao chat": "Retour au chat",
      "Criar pelo chat": "Créer par chat",
      "Criar do zero": "Partir de zéro",
      "Usar modelo": "Utiliser un modèle",
      "Salvar nova versão": "Enregistrer la version",
      Salvar: "Enregistrer",
      "Apagar widget": "Supprimer le widget",
      Cancelar: "Annuler",
      Exemplo: "Exemple",
      "Estado local": "État local",
      "Perguntar ao DougBot": "Demander à DougBot",
      Perguntar: "Demander",
      "Perguntar aos pedidos": "Demander aux commandes",
      "Limite de 5 widgets": "Limite de 5 widgets",
      "Você chegou ao limite de 5 widgets": "Vous avez atteint la limite de 5 widgets",
      Sincronizado: "Synchronisé",
      "Offline · último salvo": "Hors ligne · dernier enregistré",
      "Sessão expirada": "Session expirée",
      "Entre de novo no DougBot para sincronizar seus widgets.":
        "Reconnectez-vous à DougBot pour synchroniser vos widgets.",
      "Entrar novamente": "Se reconnecter",
      "Pular para o conteúdo": "Aller au contenu",
      "Abrir menu": "Ouvrir le menu",
      Enviar: "Envoyer",
      Pequeno: "Petit",
      Médio: "Moyen",
      Grande: "Grand",
      "Extra grande (iOS 27+)": "Très grand (iOS 27+)",
      "Só você vê · exemplo": "Vous seul le voyez · exemple",
      "Tentar de novo": "Réessayer",
      "Voltar ao DougBot": "Retour à DougBot",
    },
    de: {
      "Nova conversa": "Neuer Chat",
      "CONVERSAS DE EXEMPLO": "BEISPIELGESPRÄCHE",
      Widgets: "Widgets",
      "Ajustes · Widgets": "Einstellungen · Widgets",
      "Estados e erros": "Zustände und Fehler",
      "Atalhos Android": "Android-Verknüpfungen",
      "Peça um widget…": "Frage oder beschreibe ein Widget…",
      "No que posso ajudar?": "Wie kann ich helfen?",
      "Widgets para a Tela de Início": "Widgets für den Startbildschirm",
      "Criar um widget para a Tela de Início": "Startbildschirm-Widget erstellen",
      "Ver meus widgets": "Meine Widgets ansehen",
      "Contador de água": "Wasserzähler",
      "Pedidos da planilha": "Tabellenbestellungen",
      "Placar do jogo": "Spielstand",
      "Próxima reunião": "Nächstes Meeting",
      "Mercado por corredor": "Markt nach Gang",
      "Contagem regressiva": "Countdown",
      "Widget · Só você": "Widget · Nur für dich",
      "Editar visualmente": "Visuell bearbeiten",
      "Diga ao DougBot o que mudar": "Sag DougBot, was sich ändern soll",
      "Adicionar à Tela de Início": "Zum Startbildschirm hinzufügen",
      "Permitir acesso?": "Zugriff erlauben?",
      Permitir: "Erlauben",
      Negar: "Ablehnen",
      "Agora não": "Jetzt nicht",
      "Ver detalhes": "Details ansehen",
      Recusar: "Ablehnen",
      "Voltar ao chat": "Zurück zum Chat",
      "Criar pelo chat": "Per Chat erstellen",
      "Criar do zero": "Leer starten",
      "Usar modelo": "Vorlage verwenden",
      "Salvar nova versão": "Neue Version speichern",
      Salvar: "Speichern",
      "Apagar widget": "Widget löschen",
      Cancelar: "Abbrechen",
      Exemplo: "Beispiel",
      "Estado local": "Lokaler Zustand",
      "Perguntar ao DougBot": "DougBot fragen",
      Perguntar: "Fragen",
      "Perguntar aos pedidos": "Bestellungen fragen",
      "Limite de 5 widgets": "Limit von 5 Widgets",
      "Você chegou ao limite de 5 widgets": "Du hast das Limit von 5 Widgets erreicht",
      Sincronizado: "Synchronisiert",
      "Offline · último salvo": "Offline · zuletzt gespeichert",
      "Sessão expirada": "Sitzung abgelaufen",
      "Entre de novo no DougBot para sincronizar seus widgets.":
        "Melde dich erneut bei DougBot an, um deine Widgets zu synchronisieren.",
      "Entrar novamente": "Erneut anmelden",
      "Pular para o conteúdo": "Zum Inhalt springen",
      "Abrir menu": "Menü öffnen",
      Enviar: "Senden",
      Pequeno: "Klein",
      Médio: "Mittel",
      Grande: "Groß",
      "Extra grande (iOS 27+)": "Extra groß (iOS 27+)",
      "Só você vê · exemplo": "Nur du siehst es · Beispiel",
      "Tentar de novo": "Erneut versuchen",
      "Voltar ao DougBot": "Zurück zu DougBot",
    },
    it: {
      "Nova conversa": "Nuova chat",
      "CONVERSAS DE EXEMPLO": "CHAT DI ESEMPIO",
      Widgets: "Widget",
      "Ajustes · Widgets": "Impostazioni · Widget",
      "Estados e erros": "Stati ed errori",
      "Atalhos Android": "Scorciatoie Android",
      "Peça um widget…": "Chiedi o descrivi un widget…",
      "No que posso ajudar?": "Come posso aiutare?",
      "Widgets para a Tela de Início": "Widget per la schermata iniziale",
      "Criar um widget para a Tela de Início": "Crea un widget per la schermata iniziale",
      "Ver meus widgets": "Vedi i miei widget",
      "Contador de água": "Contatore d’acqua",
      "Pedidos da planilha": "Ordini dal foglio",
      "Placar do jogo": "Punteggio partita",
      "Próxima reunião": "Prossima riunione",
      "Mercado por corredor": "Mercato per corsia",
      "Contagem regressiva": "Conto alla rovescia",
      "Widget · Só você": "Widget · Solo tuo",
      "Editar visualmente": "Modifica visivamente",
      "Diga ao DougBot o que mudar": "Di’ a DougBot cosa cambiare",
      "Adicionar à Tela de Início": "Aggiungi alla schermata iniziale",
      "Permitir acesso?": "Consentire l’accesso?",
      Permitir: "Consenti",
      Negar: "Nega",
      "Agora não": "Non ora",
      "Ver detalhes": "Vedi dettagli",
      Recusar: "Rifiuta",
      "Voltar ao chat": "Torna alla chat",
      "Criar pelo chat": "Crea via chat",
      "Criar do zero": "Inizia da zero",
      "Usar modelo": "Usa modello",
      "Salvar nova versão": "Salva nuova versione",
      Salvar: "Salva",
      "Apagar widget": "Elimina widget",
      Cancelar: "Annulla",
      Exemplo: "Esempio",
      "Estado local": "Stato locale",
      "Perguntar ao DougBot": "Chiedi a DougBot",
      Perguntar: "Chiedi",
      "Perguntar aos pedidos": "Chiedi agli ordini",
      "Limite de 5 widgets": "Limite di 5 widget",
      "Você chegou ao limite de 5 widgets": "Hai raggiunto il limite di 5 widget",
      Sincronizado: "Sincronizzato",
      "Offline · último salvo": "Offline · ultimo salvataggio",
      "Sessão expirada": "Sessione scaduta",
      "Entre de novo no DougBot para sincronizar seus widgets.":
        "Accedi di nuovo a DougBot per sincronizzare i widget.",
      "Entrar novamente": "Accedi di nuovo",
      "Pular para o conteúdo": "Vai al contenuto",
      "Abrir menu": "Apri menu",
      Enviar: "Invia",
      Pequeno: "Piccolo",
      Médio: "Medio",
      Grande: "Grande",
      "Extra grande (iOS 27+)": "Extra grande (iOS 27+)",
      "Só você vê · exemplo": "Solo tu lo vedi · esempio",
      "Tentar de novo": "Riprova",
      "Voltar ao DougBot": "Torna a DougBot",
    },
    nl: {
      "Nova conversa": "Nieuw gesprek",
      "CONVERSAS DE EXEMPLO": "VOORBEELDGESPREKKEN",
      Widgets: "Widgets",
      "Ajustes · Widgets": "Instellingen · Widgets",
      "Estados e erros": "Statussen en fouten",
      "Atalhos Android": "Android-snelkoppelingen",
      "Peça um widget…": "Vraag of beschrijf een widget…",
      "No que posso ajudar?": "Waarmee kan ik helpen?",
      "Widgets para a Tela de Início": "Widgets voor het startscherm",
      "Criar um widget para a Tela de Início": "Maak een widget voor het startscherm",
      "Ver meus widgets": "Mijn widgets bekijken",
      "Contador de água": "Waterteller",
      "Pedidos da planilha": "Bestellingen uit spreadsheet",
      "Placar do jogo": "Spelstand",
      "Próxima reunião": "Volgende vergadering",
      "Mercado por corredor": "Boodschappen per gang",
      "Contagem regressiva": "Aftellen",
      "Widget · Só você": "Widget · Alleen jij",
      "Editar visualmente": "Visueel bewerken",
      "Diga ao DougBot o que mudar": "Zeg DougBot wat er moet veranderen",
      "Adicionar à Tela de Início": "Toevoegen aan startscherm",
      "Permitir acesso?": "Toegang toestaan?",
      Permitir: "Toestaan",
      Negar: "Weigeren",
      "Agora não": "Niet nu",
      "Ver detalhes": "Details bekijken",
      Recusar: "Afwijzen",
      "Voltar ao chat": "Terug naar chat",
      "Criar pelo chat": "Maken via chat",
      "Criar do zero": "Leeg beginnen",
      "Usar modelo": "Sjabloon gebruiken",
      "Salvar nova versão": "Nieuwe versie opslaan",
      Salvar: "Opslaan",
      "Apagar widget": "Widget verwijderen",
      Cancelar: "Annuleren",
      Exemplo: "Voorbeeld",
      "Estado local": "Lokale staat",
      "Perguntar ao DougBot": "Vraag DougBot",
      Perguntar: "Vragen",
      "Perguntar aos pedidos": "Vraag de bestellingen",
      "Limite de 5 widgets": "Limiet van 5 widgets",
      "Você chegou ao limite de 5 widgets": "Je hebt de limiet van 5 widgets bereikt",
      Sincronizado: "Gesynchroniseerd",
      "Offline · último salvo": "Offline · laatst opgeslagen",
      "Sessão expirada": "Sessie verlopen",
      "Entre de novo no DougBot para sincronizar seus widgets.":
        "Meld je opnieuw aan bij DougBot om je widgets te synchroniseren.",
      "Entrar novamente": "Opnieuw inloggen",
      "Pular para o conteúdo": "Naar inhoud",
      "Abrir menu": "Menu openen",
      Enviar: "Verzenden",
      Pequeno: "Klein",
      Médio: "Gemiddeld",
      Grande: "Groot",
      "Extra grande (iOS 27+)": "Extra groot (iOS 27+)",
      "Só você vê · exemplo": "Alleen jij ziet het · voorbeeld",
      "Tentar de novo": "Opnieuw proberen",
      "Voltar ao DougBot": "Terug naar DougBot",
    },
    ja: {
      "Nova conversa": "新しいチャット",
      "CONVERSAS DE EXEMPLO": "サンプル会話",
      Widgets: "ウィジェット",
      "Ajustes · Widgets": "設定 · ウィジェット",
      "Estados e erros": "状態とエラー",
      "Atalhos Android": "Android ショートカット",
      "Peça um widget…": "質問するか、ウィジェットを頼む…",
      "No que posso ajudar?": "何をお手伝いしましょうか？",
      "Widgets para a Tela de Início": "ホーム画面ウィジェット",
      "Criar um widget para a Tela de Início": "ホーム画面ウィジェットを作成",
      "Ver meus widgets": "マイウィジェットを見る",
      "Contador de água": "水分カウンター",
      "Pedidos da planilha": "スプレッドシートの注文",
      "Placar do jogo": "試合スコア",
      "Próxima reunião": "次の会議",
      "Mercado por corredor": "売り場別リスト",
      "Contagem regressiva": "カウントダウン",
      "Widget · Só você": "ウィジェット · 自分のみ",
      "Editar visualmente": "見た目を編集",
      "Diga ao DougBot o que mudar": "DougBot に変更内容を伝える",
      "Adicionar à Tela de Início": "ホーム画面に追加",
      "Permitir acesso?": "アクセスを許可しますか？",
      Permitir: "許可",
      Negar: "拒否",
      "Agora não": "今はしない",
      "Ver detalhes": "詳細を見る",
      Recusar: "断る",
      "Voltar ao chat": "チャットに戻る",
      "Criar pelo chat": "チャットで作成",
      "Criar do zero": "白紙から作成",
      "Usar modelo": "テンプレートを使う",
      "Salvar nova versão": "新しいバージョンを保存",
      Salvar: "保存",
      "Apagar widget": "ウィジェットを削除",
      Cancelar: "キャンセル",
      Exemplo: "サンプル",
      "Estado local": "ローカル状態",
      "Perguntar ao DougBot": "DougBot に質問",
      Perguntar: "質問",
      "Perguntar aos pedidos": "注文に質問",
      "Limite de 5 widgets": "ウィジェット5個の上限",
      "Você chegou ao limite de 5 widgets": "ウィジェットの上限5個に達しました",
      Sincronizado: "同期済み",
      "Offline · último salvo": "オフライン · 最後の保存",
      "Sessão expirada": "セッション切れ",
      "Entre de novo no DougBot para sincronizar seus widgets.":
        "DougBot に再ログインしてウィジェットを同期してください。",
      "Entrar novamente": "再ログイン",
      "Pular para o conteúdo": "本文へ",
      "Abrir menu": "メニューを開く",
      Enviar: "送信",
      Pequeno: "小",
      Médio: "中",
      Grande: "大",
      "Extra grande (iOS 27+)": "特大（iOS 27+）",
      "Só você vê · exemplo": "自分のみ表示 · サンプル",
      "Tentar de novo": "再試行",
      "Voltar ao DougBot": "DougBot に戻る",
    },
    ko: {
      "Nova conversa": "새 대화",
      "CONVERSAS DE EXEMPLO": "예시 대화",
      Widgets: "위젯",
      "Ajustes · Widgets": "설정 · 위젯",
      "Estados e erros": "상태 및 오류",
      "Atalhos Android": "Android 단축키",
      "Peça um widget…": "질문하거나 위젯을 요청하세요…",
      "No que posso ajudar?": "무엇을 도와드릴까요?",
      "Widgets para a Tela de Início": "홈 화면 위젯",
      "Criar um widget para a Tela de Início": "홈 화면 위젯 만들기",
      "Ver meus widgets": "내 위젯 보기",
      "Contador de água": "물 섭취 카운터",
      "Pedidos da planilha": "스프레드시트 주문",
      "Placar do jogo": "경기 점수",
      "Próxima reunião": "다음 회의",
      "Mercado por corredor": "진열대별 장보기",
      "Contagem regressiva": "카운트다운",
      "Widget · Só você": "위젯 · 나만 보기",
      "Editar visualmente": "시각적으로 편집",
      "Diga ao DougBot o que mudar": "DougBot에게 변경할 내용 말하기",
      "Adicionar à Tela de Início": "홈 화면에 추가",
      "Permitir acesso?": "접근을 허용할까요?",
      Permitir: "허용",
      Negar: "거부",
      "Agora não": "나중에",
      "Ver detalhes": "세부 정보",
      Recusar: "거절",
      "Voltar ao chat": "채팅으로 돌아가기",
      "Criar pelo chat": "채팅으로 만들기",
      "Criar do zero": "빈 위젯 시작",
      "Usar modelo": "템플릿 사용",
      "Salvar nova versão": "새 버전 저장",
      Salvar: "저장",
      "Apagar widget": "위젯 삭제",
      Cancelar: "취소",
      Exemplo: "예시",
      "Estado local": "로컬 상태",
      "Perguntar ao DougBot": "DougBot에게 질문",
      Perguntar: "질문",
      "Perguntar aos pedidos": "주문에 질문",
      "Limite de 5 widgets": "위젯 5개 제한",
      "Você chegou ao limite de 5 widgets": "위젯 5개 제한에 도달했습니다",
      Sincronizado: "동기화됨",
      "Offline · último salvo": "오프라인 · 마지막 저장",
      "Sessão expirada": "세션 만료",
      "Entre de novo no DougBot para sincronizar seus widgets.": "DougBot에 다시 로그인해 위젯을 동기화하세요.",
      "Entrar novamente": "다시 로그인",
      "Pular para o conteúdo": "본문으로 건너뛰기",
      "Abrir menu": "메뉴 열기",
      Enviar: "보내기",
      Pequeno: "작게",
      Médio: "중간",
      Grande: "크게",
      "Extra grande (iOS 27+)": "특대형(iOS 27+)",
      "Só você vê · exemplo": "나만 보기 · 예시",
      "Tentar de novo": "다시 시도",
      "Voltar ao DougBot": "DougBot으로 돌아가기",
    },
    "zh-Hans": {
      "Nova conversa": "新对话",
      "CONVERSAS DE EXEMPLO": "示例对话",
      Widgets: "小组件",
      "Ajustes · Widgets": "设置 · 小组件",
      "Estados e erros": "状态与错误",
      "Atalhos Android": "Android 快捷方式",
      "Peça um widget…": "提问或描述一个小组件…",
      "No que posso ajudar?": "我能帮你什么？",
      "Widgets para a Tela de Início": "主屏幕小组件",
      "Criar um widget para a Tela de Início": "创建主屏幕小组件",
      "Ver meus widgets": "查看我的小组件",
      "Contador de água": "喝水计数",
      "Pedidos da planilha": "表格订单",
      "Placar do jogo": "比赛记分牌",
      "Próxima reunião": "下一个会议",
      "Mercado por corredor": "按货架购物",
      "Contagem regressiva": "倒计时",
      "Widget · Só você": "小组件 · 仅自己可见",
      "Editar visualmente": "可视化编辑",
      "Diga ao DougBot o que mudar": "告诉 DougBot 要改什么",
      "Adicionar à Tela de Início": "添加到主屏幕",
      "Permitir acesso?": "允许访问？",
      Permitir: "允许",
      Negar: "拒绝",
      "Agora não": "暂不",
      "Ver detalhes": "查看详情",
      Recusar: "拒绝",
      "Voltar ao chat": "返回聊天",
      "Criar pelo chat": "通过聊天创建",
      "Criar do zero": "从空白开始",
      "Usar modelo": "使用模板",
      "Salvar nova versão": "保存新版本",
      Salvar: "保存",
      "Apagar widget": "删除小组件",
      Cancelar: "取消",
      Exemplo: "示例",
      "Estado local": "本地状态",
      "Perguntar ao DougBot": "问 DougBot",
      Perguntar: "提问",
      "Perguntar aos pedidos": "询问订单",
      "Limite de 5 widgets": "5 个小组件上限",
      "Você chegou ao limite de 5 widgets": "已达到 5 个小组件上限",
      Sincronizado: "已同步",
      "Offline · último salvo": "离线 · 上次保存",
      "Sessão expirada": "会话已过期",
      "Entre de novo no DougBot para sincronizar seus widgets.": "请重新登录 DougBot 以同步小组件。",
      "Entrar novamente": "重新登录",
      "Pular para o conteúdo": "跳到内容",
      "Abrir menu": "打开菜单",
      Enviar: "发送",
      Pequeno: "小",
      Médio: "中",
      Grande: "大",
      "Extra grande (iOS 27+)": "超大（iOS 27+）",
      "Só você vê · exemplo": "仅自己可见 · 示例",
      "Tentar de novo": "重试",
      "Voltar ao DougBot": "返回 DougBot",
    },
    id: {
      "Nova conversa": "Percakapan baru",
      "CONVERSAS DE EXEMPLO": "CONTOH PERCAKAPAN",
      Widgets: "Widget",
      "Ajustes · Widgets": "Pengaturan · Widget",
      "Estados e erros": "Status dan galat",
      "Atalhos Android": "Pintasan Android",
      "Peça um widget…": "Tanya atau minta widget…",
      "No que posso ajudar?": "Ada yang bisa dibantu?",
      "Widgets para a Tela de Início": "Widget layar utama",
      "Criar um widget para a Tela de Início": "Buat widget layar utama",
      "Ver meus widgets": "Lihat widget saya",
      "Contador de água": "Penghitung air",
      "Pedidos da planilha": "Pesanan spreadsheet",
      "Placar do jogo": "Skor permainan",
      "Próxima reunião": "Rapat berikutnya",
      "Mercado por corredor": "Belanja per lorong",
      "Contagem regressiva": "Hitungan mundur",
      "Widget · Só você": "Widget · Hanya Anda",
      "Editar visualmente": "Edit visual",
      "Diga ao DougBot o que mudar": "Beri tahu DougBot apa yang diubah",
      "Adicionar à Tela de Início": "Tambahkan ke layar utama",
      "Permitir acesso?": "Izinkan akses?",
      Permitir: "Izinkan",
      Negar: "Tolak",
      "Agora não": "Nanti saja",
      "Ver detalhes": "Lihat detail",
      Recusar: "Tolak",
      "Voltar ao chat": "Kembali ke obrolan",
      "Criar pelo chat": "Buat lewat obrolan",
      "Criar do zero": "Mulai kosong",
      "Usar modelo": "Pakai templat",
      "Salvar nova versão": "Simpan versi baru",
      Salvar: "Simpan",
      "Apagar widget": "Hapus widget",
      Cancelar: "Batal",
      Exemplo: "Contoh",
      "Estado local": "Status lokal",
      "Perguntar ao DougBot": "Tanya DougBot",
      Perguntar: "Tanya",
      "Perguntar aos pedidos": "Tanya pesanan",
      "Limite de 5 widgets": "Batas 5 widget",
      "Você chegou ao limite de 5 widgets": "Anda mencapai batas 5 widget",
      Sincronizado: "Tersinkron",
      "Offline · último salvo": "Luring · terakhir disimpan",
      "Sessão expirada": "Sesi berakhir",
      "Entre de novo no DougBot para sincronizar seus widgets.":
        "Masuk lagi ke DougBot untuk menyinkronkan widget Anda.",
      "Entrar novamente": "Masuk lagi",
      "Pular para o conteúdo": "Lewati ke konten",
      "Abrir menu": "Buka menu",
      Enviar: "Kirim",
      Pequeno: "Kecil",
      Médio: "Sedang",
      Grande: "Besar",
      "Extra grande (iOS 27+)": "Ekstra besar (iOS 27+)",
      "Só você vê · exemplo": "Hanya Anda yang lihat · contoh",
      "Tentar de novo": "Coba lagi",
      "Voltar ao DougBot": "Kembali ke DougBot",
    },
    tr: {
      "Nova conversa": "Yeni sohbet",
      "CONVERSAS DE EXEMPLO": "ÖRNEK SOHBETLER",
      Widgets: "Widget’lar",
      "Ajustes · Widgets": "Ayarlar · Widget’lar",
      "Estados e erros": "Durumlar ve hatalar",
      "Atalhos Android": "Android kısayolları",
      "Peça um widget…": "Sor veya bir widget iste…",
      "No que posso ajudar?": "Nasıl yardımcı olabilirim?",
      "Widgets para a Tela de Início": "Ana ekran widget’ları",
      "Criar um widget para a Tela de Início": "Ana ekran widget’ı oluştur",
      "Ver meus widgets": "Widget’larımı gör",
      "Contador de água": "Su sayacı",
      "Pedidos da planilha": "Tablo siparişleri",
      "Placar do jogo": "Oyun skoru",
      "Próxima reunião": "Sonraki toplantı",
      "Mercado por corredor": "Reyona göre market",
      "Contagem regressiva": "Geri sayım",
      "Widget · Só você": "Widget · Yalnızca sen",
      "Editar visualmente": "Görsel olarak düzenle",
      "Diga ao DougBot o que mudar": "DougBot’a neyin değişeceğini söyle",
      "Adicionar à Tela de Início": "Ana ekrana ekle",
      "Permitir acesso?": "Erişime izin verilsin mi?",
      Permitir: "İzin ver",
      Negar: "Reddet",
      "Agora não": "Şimdi değil",
      "Ver detalhes": "Ayrıntıları gör",
      Recusar: "Vazgeç",
      "Voltar ao chat": "Sohbete dön",
      "Criar pelo chat": "Sohbetle oluştur",
      "Criar do zero": "Boş başla",
      "Usar modelo": "Şablon kullan",
      "Salvar nova versão": "Yeni sürümü kaydet",
      Salvar: "Kaydet",
      "Apagar widget": "Widget’ı sil",
      Cancelar: "İptal",
      Exemplo: "Örnek",
      "Estado local": "Yerel durum",
      "Perguntar ao DougBot": "DougBot’a sor",
      Perguntar: "Sor",
      "Perguntar aos pedidos": "Siparişlere sor",
      "Limite de 5 widgets": "5 widget sınırı",
      "Você chegou ao limite de 5 widgets": "5 widget sınırına ulaştın",
      Sincronizado: "Eşitlendi",
      "Offline · último salvo": "Çevrimdışı · son kayıt",
      "Sessão expirada": "Oturum süresi doldu",
      "Entre de novo no DougBot para sincronizar seus widgets.":
        "Widget’larını eşitlemek için DougBot’a tekrar giriş yap.",
      "Entrar novamente": "Tekrar giriş yap",
      "Pular para o conteúdo": "İçeriğe geç",
      "Abrir menu": "Menüyü aç",
      Enviar: "Gönder",
      Pequeno: "Küçük",
      Médio: "Orta",
      Grande: "Büyük",
      "Extra grande (iOS 27+)": "Ekstra büyük (iOS 27+)",
      "Só você vê · exemplo": "Yalnızca sen görürsün · örnek",
      "Tentar de novo": "Tekrar dene",
      "Voltar ao DougBot": "DougBot’a dön",
    },
    pl: {
      "Nova conversa": "Nowa rozmowa",
      "CONVERSAS DE EXEMPLO": "PRZYKŁADOWE ROZMOWY",
      Widgets: "Widgety",
      "Ajustes · Widgets": "Ustawienia · Widgety",
      "Estados e erros": "Stany i błędy",
      "Atalhos Android": "Skróty Android",
      "Peça um widget…": "Zapytaj lub opisz widget…",
      "No que posso ajudar?": "W czym mogę pomóc?",
      "Widgets para a Tela de Início": "Widgety na ekran główny",
      "Criar um widget para a Tela de Início": "Utwórz widget na ekran główny",
      "Ver meus widgets": "Zobacz moje widgety",
      "Contador de água": "Licznik wody",
      "Pedidos da planilha": "Zamówienia z arkusza",
      "Placar do jogo": "Wynik gry",
      "Próxima reunião": "Następne spotkanie",
      "Mercado por corredor": "Zakupy według alejki",
      "Contagem regressiva": "Odliczanie",
      "Widget · Só você": "Widget · Tylko dla Ciebie",
      "Editar visualmente": "Edytuj wizualnie",
      "Diga ao DougBot o que mudar": "Powiedz DougBotowi, co zmienić",
      "Adicionar à Tela de Início": "Dodaj do ekranu głównego",
      "Permitir acesso?": "Zezwolić na dostęp?",
      Permitir: "Zezwól",
      Negar: "Odmów",
      "Agora não": "Nie teraz",
      "Ver detalhes": "Zobacz szczegóły",
      Recusar: "Odrzuć",
      "Voltar ao chat": "Wróć do czatu",
      "Criar pelo chat": "Utwórz przez czat",
      "Criar do zero": "Zacznij od pustego",
      "Usar modelo": "Użyj szablonu",
      "Salvar nova versão": "Zapisz nową wersję",
      Salvar: "Zapisz",
      "Apagar widget": "Usuń widget",
      Cancelar: "Anuluj",
      Exemplo: "Przykład",
      "Estado local": "Stan lokalny",
      "Perguntar ao DougBot": "Zapytaj DougBota",
      Perguntar: "Zapytaj",
      "Perguntar aos pedidos": "Zapytaj o zamówienia",
      "Limite de 5 widgets": "Limit 5 widgetów",
      "Você chegou ao limite de 5 widgets": "Osiągnięto limit 5 widgetów",
      Sincronizado: "Zsynchronizowano",
      "Offline · último salvo": "Offline · ostatnio zapisane",
      "Sessão expirada": "Sesja wygasła",
      "Entre de novo no DougBot para sincronizar seus widgets.":
        "Zaloguj się ponownie do DougBota, aby zsynchronizować widgety.",
      "Entrar novamente": "Zaloguj ponownie",
      "Pular para o conteúdo": "Przejdź do treści",
      "Abrir menu": "Otwórz menu",
      Enviar: "Wyślij",
      Pequeno: "Mały",
      Médio: "Średni",
      Grande: "Duży",
      "Extra grande (iOS 27+)": "Bardzo duży (iOS 27+)",
      "Só você vê · exemplo": "Tylko Ty widzisz · przykład",
      "Tentar de novo": "Spróbuj ponownie",
      "Voltar ao DougBot": "Wróć do DougBota",
    },
    ru: {
      "Nova conversa": "Новый чат",
      "CONVERSAS DE EXEMPLO": "ПРИМЕРЫ ЧАТОВ",
      Widgets: "Виджеты",
      "Ajustes · Widgets": "Настройки · Виджеты",
      "Estados e erros": "Состояния и ошибки",
      "Atalhos Android": "Ярлыки Android",
      "Peça um widget…": "Спросите или опишите виджет…",
      "No que posso ajudar?": "Чем помочь?",
      "Widgets para a Tela de Início": "Виджеты для главного экрана",
      "Criar um widget para a Tela de Início": "Создать виджет для главного экрана",
      "Ver meus widgets": "Мои виджеты",
      "Contador de água": "Счётчик воды",
      "Pedidos da planilha": "Заказы из таблицы",
      "Placar do jogo": "Счёт игры",
      "Próxima reunião": "Следующая встреча",
      "Mercado por corredor": "Покупки по рядам",
      "Contagem regressiva": "Обратный отсчёт",
      "Widget · Só você": "Виджет · Только вы",
      "Editar visualmente": "Изменить визуально",
      "Diga ao DougBot o que mudar": "Скажите DougBot, что изменить",
      "Adicionar à Tela de Início": "Добавить на главный экран",
      "Permitir acesso?": "Разрешить доступ?",
      Permitir: "Разрешить",
      Negar: "Запретить",
      "Agora não": "Не сейчас",
      "Ver detalhes": "Подробнее",
      Recusar: "Отклонить",
      "Voltar ao chat": "Вернуться в чат",
      "Criar pelo chat": "Создать в чате",
      "Criar do zero": "С нуля",
      "Usar modelo": "Использовать шаблон",
      "Salvar nova versão": "Сохранить версию",
      Salvar: "Сохранить",
      "Apagar widget": "Удалить виджет",
      Cancelar: "Отмена",
      Exemplo: "Пример",
      "Estado local": "Локальное состояние",
      "Perguntar ao DougBot": "Спросить DougBot",
      Perguntar: "Спросить",
      "Perguntar aos pedidos": "Спросить о заказах",
      "Limite de 5 widgets": "Лимит 5 виджетов",
      "Você chegou ao limite de 5 widgets": "Достигнут лимит 5 виджетов",
      Sincronizado: "Синхронизировано",
      "Offline · último salvo": "Офлайн · последнее сохранение",
      "Sessão expirada": "Сессия истекла",
      "Entre de novo no DougBot para sincronizar seus widgets.":
        "Войдите в DougBot снова, чтобы синхронизировать виджеты.",
      "Entrar novamente": "Войти снова",
      "Pular para o conteúdo": "К содержанию",
      "Abrir menu": "Открыть меню",
      Enviar: "Отправить",
      Pequeno: "Маленький",
      Médio: "Средний",
      Grande: "Большой",
      "Extra grande (iOS 27+)": "Очень большой (iOS 27+)",
      "Só você vê · exemplo": "Видно только вам · пример",
      "Tentar de novo": "Повторить",
      "Voltar ao DougBot": "Назад в DougBot",
    },
  };
  Object.assign(UI.en, {
    "Criar widget": "Create widget",
    "Crie um widget para a Tela de Início.": "Create a home screen widget.",
    "O agente está trabalhando…": "The agent is working…",
    "Nenhum agente com IA disponível neste workspace. Conecte uma IA a um agente e tente de novo.":
      "No agent with AI is available in this workspace. Connect an AI to an agent and try again.",
    "Nenhum agente com IA disponível": "No agent with AI available",
    "Widget criado pelo agente": "Widget created by the agent",
    "Widget atualizado pelo agente": "Widget updated by the agent",
    "Não foi possível falar com o agente": "Could not talk to the agent",
    "Só um instante: o agente está respondendo.": "One moment: the agent is responding.",
    "Sem internet: criar um widget precisa de conexão.": "No internet: creating a widget needs a connection.",
    "O agente ainda está trabalhando. Abra a conversa no DougBot ou envie outra mensagem para tentar de novo.":
      "The agent is still working. Open the conversation in DougBot or send another message to try again.",
    "+ Derrota": "+ Loss",
    "+ Vitória": "+ Win",
    "0 de 30 hoje": "0 of 30 today",
    "1 h · 2º plano": "1 h · background",
    "1. Ícone + rótulo": "1. Icon + label",
    "2. Título curto": "2. Short title",
    "2º plano · 1 h": "Background · 1 h",
    "3 de 8": "3 of 8",
    "3 para enviar": "3 to send",
    "3. Ação e saída": "3. Action and way out",
    "30 de 30": "30 of 30",
    "30 perguntas por dia": "30 questions per day",
    "5 itens para pegar": "5 items to get",
    "6ª bloqueada": "6th blocked",
    "8 passos": "8 steps",
    "A lista rola dentro do widget, sem mover a Tela de Início.":
      "The list scrolls inside the widget without moving the Home Screen.",
    "A primeira versão é a v1.": "The first version is v1.",
    "Abra o cartão": "Open the card",
    "Abrir editor visual": "Open visual editor",
    "Abrir folha de digitação": "Open typing sheet",
    "Abrir widget": "Open widget",
    "Todas as versões, os dados salvos e a rotina deste widget serão apagados. Essa ação é permanente.":
      "All versions, saved data and the schedule for this widget will be permanently deleted.",
    "Funciona sem internet": "Works offline",
    "Alterações não salvas": "Unsaved changes",
    "Sites que ele acessa": "Sites it can access",
    "Como funciona a sincronização?": "How does syncing work?",
    "A rotina pausa quando você desativa ou remove a última instalação ativa.":
      "The routine pauses when you disable or remove the last active installation.",
    "Adicionar ao iPhone": "Add to iPhone",
    "Adicionar à Tela de Início": "Add to Home Screen",
    "Adicione 'Widgets' do DougBot à Tela de Início e escolha este widget.":
      "Add DougBot 'Widgets' to the Home Screen and choose this widget.",
    "Adicione um bloco da paleta.": "Add a block from the palette.",
    "Agenda do trabalho": "Work calendar",
    "Agenda revogada": "Calendar revoked",
    "Agora não": "Not now",
    "Aguardando permissão": "Waiting for permission",
    Ajustes: "Settings",
    "Ajustes · Widgets": "Settings · Widgets",
    "Ajustes › Widgets": "Settings › Widgets",
    "Alongar 5 min": "Stretch 5 min",
    "Alteração aberta": "Change kept open",
    Alças: "Handles",
    "Android 12+ · precisa do app": "Android 12+ · needs the app",
    "Android na hora · iPhone 7 dias": "Android right away · iPhone 7 days",
    "Android · exemplo": "Android · example",
    "Android · referência do app (débito)": "Android · app reference (debt)",
    "Android · referência do caminho do app": "Android · app path reference",
    Anterior: "Previous",
    "Ao vivo": "Live",
    "Ao vivo · 1 h": "Live · 1 h",
    "Apague um": "Delete one",
    "Aparece na lista e na Tela de Início.": "Shows in the list and on the Home Screen.",
    "App · exemplo": "App · example",
    "App · referência": "App · reference",
    "App · referência (débito)": "App · reference (debt)",
    "Escolha um modelo para usar dados de um app conectado.":
      "Connected apps come from a template or chat. Not built in this prototype.",
    "Arraste ou use as setas": "Drag or use the arrows",
    Arroz: "Rice",
    "Atalhos Android": "Android shortcuts",
    "Atalhos na Tela de Início": "Home Screen shortcuts",
    "Atualizando dados…": "Updating data…",
    Atualizar: "Refresh",
    "Atualizar refaz": "Refresh rebuilds it",
    "Atualização falhou": "Update failed",
    "Até 20 versões. Salvar não muda o estado.": "Up to 20 versions. Saving does not change state.",
    Azul: "Blue",
    "Ação ao toque": "Tap action",
    "Barra de preenchimento": "Fill bar",
    "Beber 8 copos de água": "Drink 8 glasses of water",
    Blocos: "Blocks",
    "Blocos de contador, check e progresso criam campos automaticamente.":
      "Counter, check and progress blocks create fields automatically.",
    "Blocos do widget": "Widget blocks",
    Botão: "Button",
    Café: "Coffee",
    "Caminhar 20 min": "Walk 20 min",
    "Campo destacado": "Field highlighted",
    "Campos de estado": "State fields",
    "Carregando com limite": "Loading with a limit",
    "Cenário da conta": "Account scenario",
    Claro: "Light",
    "Combinar com o papel de parede": "Match wallpaper",
    "Como rola": "How it scrolls",
    "Conector desconectado": "Connector disconnected",
    "Configuração inválida": "Invalid configuration",
    "Configurações ou Tentar de novo, sem gravação.": "Settings or Try again, without saving.",
    Contador: "Counter",
    "Contador de água": "Water counter",
    "Contadores, checks e textos são privados do dono.": "Counters, checks and texts are private to the owner.",
    "Contagem regressiva": "Countdown",
    Conversa: "Chat",
    Conversas: "Conversations",
    "Que widget vamos criar?": "What widget shall we create?",
    "Descreva o que quer acompanhar ou escolha um modelo.": "Describe what you want to track or choose a template.",
    "Ver todos os modelos": "Browse all templates",
    "Meus widgets": "My widgets",
    "Web e desktop": "Web and desktop",
    "Onde você quer usar o widget?": "Where would you like to use the widget?",
    "Escolha um modelo e personalize na conversa.": "Pick a template and customize it in the chat.",
    "Copos hoje": "Glasses today",
    "Cor junto": "Color match",
    Corpo: "Body",
    "Criado · 15/12, 06:12": "Created · 15/12, 06:12",
    "Criar do zero": "Start blank",
    "Criar pelo chat": "Create by chat",
    "Criar um widget para a Tela de Início": "Create a home screen widget",
    "Crie um widget com a minha próxima reunião, o que eu preciso saber e um botão para entrar.":
      "Create a widget with my next meeting, what I need to know and a button to join.",
    "Crie um widget com os pedidos da minha planilha e me deixe perguntar coisas sobre eles.":
      "Create a widget with my spreadsheet orders and let me ask about them.",
    "Crie um widget de Tela de Início que conta os copos de água que eu bebo, com meta de 8.":
      "Create a home screen widget that counts the glasses of water I drink, with a goal of 8.",
    "Criei seu widget": "I created your widget",
    Câmera: "Camera",
    "Câmera do aparelho": "Device camera",
    "Câmera negada:": "Camera denied:",
    "Câmera:": "Camera:",
    "Dados desatualizados": "Outdated data",
    "Dados do aparelho": "Device data",
    "Dados guardados": "Saved data",
    "Dados guardados ilegíveis": "Saved data unreadable",
    "Deixar este widget usar o conector em segundo plano, sem perguntar a cada vez?":
      "Let this widget use the connector in the background without asking every time?",
    "Depois: último salvo": "Then: last saved",
    Derrotas: "Losses",
    Desatualizado: "Outdated",
    "Deslize até Widgets no tamanho desejado": "Swipe to Widgets in the desired size",
    "Digitar por folha": "Type via sheet",
    Disponível: "Available",
    "Ditado por voz": "Voice dictation",
    "Dormir 8 h": "Sleep 8 h",
    "DougBot · Atalhos": "DougBot · Shortcuts",
    "Editar visualmente": "Edit visually",
    "Editor visual": "Visual editor",
    Em: "In",
    "Em 25:21": "In 25:21",
    Entrar: "Join",
    "Erro ao salvar": "Save error",
    "Erro de reconhecimento": "Recognition error",
    "Erro no servidor": "Server error",
    "Escolha este widget na folha": "Choose this widget on the sheet",
    "Escolha o DougBot": "Choose DougBot",
    "Escolha um tamanho": "Choose a size",
    Escuro: "Dark",
    "Estado guardado": "State kept",
    "Estado local": "Local state",
    "Estado local mantido": "Local state kept",
    "Estado local · funciona offline": "Local state · works offline",
    "Estado mantido": "State kept",
    "Estado vazio": "Empty state",
    "Estados e erros": "States and errors",
    "Estados tristes e offline": "Sad and offline states",
    Estilo: "Style",
    Exemplo: "Example",
    "Extra grande (iOS 27+)": "Extra large (iOS 27+)",
    Feira: "Produce",
    "Fixo, separado dos widgets personalizados · não conta no limite de 5":
      "Fixed, separate from custom widgets · does not count toward the 5 limit",
    "Fora da Tela de Início": "Off the Home Screen",
    "Funciona (texto reconhecido)": "Works (recognized text)",
    Grande: "Large",
    Hábitos: "Habits",
    "Hábitos de hoje": "Today's habits",
    Latic: "Dairy",
    Laticínios: "Dairy",
    Leite: "Milk",
    Ler: "Read",
    "Ler e alterar em Pedidos da planilha": "Read and change in Spreadsheet orders",
    "Ler eventos do calendário e mostrar o próximo compromisso.": "Read calendar events and show the next appointment.",
    "Limite 10 s": "10 s limit",
    "Limite atingido": "Limit reached",
    "Limite de 5 widgets": "5-widget limit",
    "Limite de perguntas": "Question limit",
    "Limite de uso atingido": "Usage limit reached",
    "Limite de widgets": "Widget limit",
    "Linhas curtas": "Short lines",
    Lista: "List",
    "Lista rolável": "Scrollable list",
    "Lê os pedidos e atualiza sozinho no horário combinado.": "Reads orders and updates alone at the scheduled time.",
    "Marca e desmarca": "Checks and unchecks",
    Maçãs: "Apples",
    Mercado: "Market",
    "Mercado por corredor": "Market by aisle",
    "Mercado por corredor · Android": "Market by aisle · Android",
    Merce: "Groc.",
    Mercearia: "Groceries",
    Meta: "Goal",
    "Meta 8": "Goal 8",
    "Meta de hoje": "Today's goal",
    "Modelos prontos. Cada um cria um widget de exemplo e abre a conversa.":
      "Ready-made templates. Each one creates an example widget and opens the chat.",
    "Modo avião": "Airplane mode",
    "Mostrar alças": "Show handles",
    Médio: "Medium",
    "Nada gravado": "Nothing saved",
    Negada: "Denied",
    Negar: "Deny",
    "No que posso ajudar?": "How can I help?",
    "Nome do widget": "Widget name",
    "Nova conversa": "New chat",
    "Nova conversa:": "New chat:",
    "Novo widget": "New widget",
    "Não construído: câmera, microfone, widget nativo": "Not built: camera, microphone, native widget",
    "Não foi possível salvar": "Could not save",
    Número: "Number",
    "Número · Copos hoje": "Number · Glasses today",
    "O que acontece quando algo falha": "What happens when something fails",
    "O que fica no app": "What stays in the app",
    "O que houve": "What happened",
    "O que houve e a saída, em ícone e uma linha.": "What happened and the way out, as an icon and one line.",
    "O que o simulador cobre": "What the simulator covers",
    "O que vem do chat": "What comes from chat",
    "O que você digita no widget fica guardado na sua conta DougBot e sincroniza entre aparelhos.":
      "What you type in the widget is saved in your DougBot account and syncs across devices.",
    "Offline · erro · limite": "Offline · error · limit",
    "Offline · fila": "Offline · queue",
    Padar: "Bakery",
    Padaria: "Bakery",
    Papel: "Paper",
    "Papel de parede": "Wallpaper",
    "Passo 1 de 8": "Step 1 of 8",
    "Pausar rotina": "Pause routine",
    Pedidos: "Orders",
    "Pedidos da planilha": "Spreadsheet orders",
    "Pedidos hoje": "Orders today",
    Pequeno: "Small",
    "Perguntar dentro do widget": "Ask inside the widget",
    "Perguntar à IA": "Ask AI",
    "Perguntas off": "Questions off",
    "Permissão de câmera": "Camera permission",
    "Permissão de microfone": "Microphone permission",
    "Permissão do widget": "Widget permission",
    "Permissão em segundo plano": "Background permission",
    "Permissão necessária": "Permission needed",
    "Permissão necessária · Agenda do trabalho (ler)": "Permission needed · Work calendar (read)",
    "Permissão necessária · Planilha de pedidos (ler e alterar)":
      "Permission needed · Orders spreadsheet (read and change)",
    "Permissão revogada": "Permission revoked",
    Permissões: "Permissions",
    "Permita o acesso para atualizar este widget.": "Allow access to update this widget.",
    "Permita só se confiar neste widget. Ele pode rodar mesmo com o DougBot fechado.":
      "Allow only if you trust this widget. It can run even when DougBot is closed.",
    Permitida: "Granted",
    Permitir: "Allow",
    "Permitir acesso?": "Allow access?",
    "Permitir de novo": "Allow again",
    "Permitir leitura": "Allow reading",
    "Permitir leitura da Agenda do trabalho?": "Allow reading the Work calendar?",
    "Placar do jogo": "Game score",
    "Planilha de pedidos": "Orders spreadsheet",
    "Planilha de pedidos · só leitura": "Orders spreadsheet · read only",
    "Planilha desconectada": "Spreadsheet disconnected",
    "Primeiro uso (explica e pede)": "First use (explains and asks)",
    Progresso: "Progress",
    "Progresso · Meta de hoje": "Progress · Today's goal",
    "Pronto na web e no desktop.": "Ready on web and desktop.",
    Propriedades: "Properties",
    "Prévia ao vivo · M · tema claro": "Live preview · M · light theme",
    "Prévia web": "Web preview",
    "Próxima reunião": "Next meeting",
    "Próxima tela": "Next screen",
    "Próximo passo": "Next step",
    "Pular para o conteúdo": "Skip to content",
    "Pão de forma": "Sliced bread",
    Queijo: "Cheese",
    "Quero um widget de lista de mercado que separe o que eu digitar por corredor.":
      "I want a grocery list widget that sorts what I type by aisle.",
    "R$ 1.640 em vendas": "R$ 1,640 in sales",
    Rascunho: "Draft",
    "Recomeçar do passo 1": "Restart from step 1",
    Reconectar: "Reconnect",
    Recusar: "Decline",
    Redimensionar: "Resize",
    "Reenvia a mesma": "Resend the same",
    "Referência do app": "App reference",
    "Regras dos atalhos Android": "Android shortcut rules",
    "Reiniciar para o primeiro uso": "Restart to first use",
    "Renova 00:00": "Renews 00:00",
    "Requer Android 8.0 Oreo+ (ou o mínimo do app). O limite de 30 perguntas por dia é só do bloco “Perguntar ao widget”.":
      "Requires Android 8.0 Oreo+ (or the app minimum). The 30 questions per day limit is only for the “Ask the widget” block.",
    Resolver: "Resolve",
    "Respostas sobre a agenda: até 30 por dia, neste aparelho e widget.":
      "Answers about the calendar: up to 30 per day, on this device and widget.",
    Reunião: "Meeting",
    "Revisão de orçamento": "Budget review",
    Revogada: "Revoked",
    Revogável: "Revocable",
    "Rolar a lista": "Scroll the list",
    "Rolar dentro do widget": "Scroll inside the widget",
    "Rotina pausada": "Routine paused",
    Salvar: "Save",
    "Salvar nova versão": "Save new version",
    Secundário: "Secondary",
    "Segurar Tela de Início": "Hold Home Screen",
    "Segure a Tela de Início": "Hold the Home Screen",
    "Segure uma área vazia da Tela de Início até os widgets tremerem.":
      "Hold an empty area of the Home Screen until the widgets wiggle.",
    "Sem fala": "No speech",
    "Sem internet": "No internet",
    "Sem internet · último salvo": "No internet · last saved",
    "Sem permissão, sem leitura. Outro escopo:": "No permission, no reading. Other scope:",
    "Separado dos widgets personalizados: sem definição, estado ou conector, e fora do limite de 5.":
      "Separate from custom widgets: no definition, state or connector, and outside the 5 limit.",
    "Serviços externos: planilha.exemplo.com": "External services: sheets.example.com",
    "Sessão expirada": "Session expired",
    "Sessão expirada ou limite:": "Session expired or limit:",
    Setas: "Arrows",
    "Seus widgets": "Your widgets",
    "Seus widgets. O jeito principal de criar e mudar é pelo chat.":
      "Your widgets. The main way to create and change them is by chat.",
    "Simulador de estados": "States simulator",
    Sincronizado: "Synced",

    "Soma e subtrai": "Adds and subtracts",
    "Só este endereço aprovado.": "Only this approved address.",
    "Só leitura": "Read only",
    "Só você vê": "Only you see it",
    "Só você vê · exemplo": "Only you see it · example",
    Tamanho: "Size",
    "Tamanho 4×2 · não adicionado": "Size 4×2 · not added",
    "Teclado simulado": "Simulated keyboard",
    "Tela de Início Android": "Android Home Screen",
    "Tela de Início Android · toque em Nova conversa, Câmera ou Voz":
      "Android Home Screen · tap New chat, Camera or Voice",
    "Tema da prévia": "Preview theme",
    "Tenta de novo": "Tries again",
    "Tentar de novo": "Try again",
    "Tentar · permitir · voltar": "Try · allow · go back",
    Texto: "Text",
    "Texto selecionado": "Selected text",
    "Texto · título · “Contador de água”": "Text · title · “Water counter”",
    Tinta: "Ink",
    "Toda conversa iniciada por um atalho é uma conversa normal do DougBot: conta nos limites normais de uso e no orçamento do workspace.":
      "Every chat started from a shortcut is a normal DougBot chat: it counts toward normal usage limits and the workspace budget.",
    "Toque em + a cada copo": "Tap + for each glass",
    "Toque em + para digitar um item. No Android, o texto fica na sua conta DougBot.":
      "Tap + to type an item. On Android, the text stays in your DougBot account.",
    "Toque em Adicionar Widget": "Tap Add Widget",
    "Toque em Editar": "Tap Edit",
    "Toque em um atalho para abrir o fluxo · exemplo": "Tap a shortcut to open the flow · example",
    "Toque para adicionar": "Tap to add",
    "Tudo certo": "All good",
    "Tudo simulado e marcado como exemplo: nada de câmera, microfone ou dados reais.":
      "Everything simulated and marked as example: no real camera, microphone or data.",
    Título: "Title",
    "Título ou frase": "Title or phrase",
    "Usar modelo": "Use template",
    "Uso de IA": "AI use",
    "Validação do editor": "Editor validation",
    "Valor em destaque": "Highlighted value",
    "Ver carregamento": "See loading",
    "Ver detalhes": "See details",
    "Ver detalhes completos": "See full details",
    "Ver meus widgets": "See my widgets",
    "Ver os passos no iPhone": "See steps on iPhone",
    "Ver widget": "View widget",
    "Ver widgets": "See widgets",
    Verde: "Green",
    "Verificando a versão mais recente…": "Checking the latest version…",
    Versões: "Versions",
    Vitórias: "Wins",
    "Você pode revogar quando quiser.": "You can revoke it anytime.",
    "Voltar ao chat": "Back to chat",
    "Voltar ao widget": "Back to widget",
    Voz: "Voice",
    "Voz negada ou erro:": "Voice denied or error:",
    "Voz:": "Voice:",
    "Widget colocado na Tela de Início": "Widget placed on Home Screen",
    "Widget fixo do DougBot com Nova conversa, Câmera e Voz, fora do limite de 5. Exemplo simulado.":
      "DougBot fixed widget with New chat, Camera and Voice, outside the 5 limit. Simulated example.",
    "Widget nativo, redimensionar e digitar por folha ficam com o time dos apps.":
      "Native widget, resizing and sheet typing stay with the apps team.",
    "Widget pausado": "Widget paused",
    "Widget · Só você": "Widget · Only you",
    "Widgets para a Tela de Início": "Home screen widgets",
    agua: "water",
    "caminho para Configurações; sem câmera, botão desabilitado com motivo.":
      "path to Settings; without camera, button disabled with reason.",
    "cartão de erro com saída, sem criar conversa.": "error card with a way out, without creating a chat.",
    "chat novo com campo focado; voltar não cria conversa vazia.":
      "new chat with focused field; going back does not create an empty chat.",
    contador: "counter",
    "copos hoje · meta 8": "glasses today · goal 8",
    "dias · 15 jan": "days · Jan 15",
    e: "and",
    exemplo: "example",
    "explicação → permissão → câmera → foto anexada → análise de exemplo.":
      "explanation → permission → camera → photo attached → example analysis.",
    "explicação → permissão → ouvindo → texto no campo para revisar e enviar.":
      "explanation → permission → listening → text in the field to review and send.",
    "iPhone · exemplo": "iPhone · example",
    "iPhone · referência do app (débito)": "iPhone · app reference (debt)",
    "itens para pegar": "items to get",
    lista: "list",
    "média 6,4 copos": "avg 6.4 glasses",
    pedidos: "orders",
    "v1 atual": "v1 current",
    "· hosts, uso de IA e privacidade.": "· hosts, AI use and privacy.",
    "Último salvo · 14:00": "Last saved · 14:00",
    "Últimos 7 dias": "Last 7 days",
    "3 de 8 copos": "3 of 8 glasses",
    "Adicionar item ao mercado": "Add item to market",
    "Android de exemplo com o widget de atalhos": "Example Android with shortcuts widget",
    "Arraste para reordenar": "Drag to reorder",
    "Chave técnica": "Technical key",
    "Conversa com o DougBot": "Chat with DougBot",
    "Câmera — atalho do DougBot": "Camera — DougBot shortcut",
    "Diga ao DougBot o que mudar": "Tell DougBot what to change",
    "O que quer mudar?": "What would you change?",
    "Ditar mensagem (exemplo)": "Dictate message (example)",
    "Ditar mudança para o DougBot (exemplo)": "Dictate change to DougBot (example)",
    Enviar: "Send",
    "Enviar mudança": "Send change",
    "Ex.: Placar do jogo": "E.g.: Game score",
    "Fechar menu": "Close menu",
    "Fechar painel do widget": "Close widget panel",
    "Mais opções": "More options",
    "Mais seções": "More sections",
    "Mensagem para o DougBot": "Message to DougBot",
    "Navegação do DougBot": "DougBot navigation",
    "Nova conversa — atalho do DougBot": "New chat — DougBot shortcut",
    "Opções do widget": "Widget options",
    "Padrão visual de erro": "Error visual pattern",
    "Papel de parede de exemplo": "Example wallpaper",
    "Peça um widget…": "Ask for a widget…",
    "Prévia do widget": "Widget preview",
    "Segurar a Tela de Início": "Hold the Home Screen",
    "Somar um copo de água": "Add a glass of water",
    "Somar uma derrota": "Add a loss",
    "Somar uma vitória": "Add a win",
    "Subtrair um copo de água": "Remove a glass of water",
    Sugestões: "Suggestions",
    "Tamanho Extra grande (iOS 27+)": "Extra large size (iOS 27+)",
    "Tamanho Grande": "Large size",
    "Tamanho Médio": "Medium size",
    "Tamanho Pequeno": "Small size",
    "Tamanho do widget no Android": "Widget size on Android",
    "Tamanho no Android": "Size on Android",
    "Tela de Início Android ampliada": "Android Home Screen enlarged",
    "Tem widget": "Has widget",
    "Tema claro": "Light theme",
    "Usar tema claro": "Use light theme",
    "Voz — atalho do DougBot": "Voice — DougBot shortcut",
    "Widget fixo de atalhos do DougBot (exemplo)": "DougBot fixed shortcuts widget (example)",
    "Widget sem nome · exemplo": "Unnamed widget · example",
    "iPhone de exemplo": "Example iPhone",
    "Últimos 7 dias: 5, 7, 8, 6, 8, 5 e 4 copos": "Last 7 days: 5, 7, 8, 6, 8, 5 and 4 glasses",
    "Os dados mostrados são os últimos salvos. Ajuste o orçamento para retomar.":
      "The data shown is the last saved. Adjust the budget to resume.",
    "Sem orçamento para atualizar": "No budget to update",
    "Computador indisponível": "Computer unavailable",
    "O computador do DougBot não respondeu. Os dados mostrados são os últimos salvos.":
      "The DougBot computer did not respond. The data shown is the last saved.",
    "Reconecte o app conectado para atualizar. Os dados mostrados estão desatualizados.":
      "Reconnect the connected app to update. The data shown is outdated.",
    "Limite do plano atingido": "Plan limit reached",
    "Os dados mostrados são os últimos salvos. Ajuste o plano para retomar a atualização.":
      "The data shown is the last saved. Adjust the plan to resume updating.",
    "Não foi possível atualizar": "Could not update",
    "O provedor de IA não respondeu. Mostrando o último salvo.":
      "The AI provider did not respond. Showing the last saved.",
    "Não foi possível atualizar, mostrando o último salvo.": "Could not update, showing the last saved.",
    "Precisa de atenção": "Needs attention",
    "Retomar rotina": "Resume routine",
    "Widget atualizado": "Widget updated",
    "Atualização solicitada": "Update requested",
    "Resolver precisa de internet": "Resolve needs internet",
    "Não foi possível resolver agora": "Could not resolve now",
    "Mudar a rotina precisa de internet": "Changing the routine needs internet",
    "Rotina retomada": "Routine resumed",
    "Não foi possível alterar a rotina": "Could not change the routine",
    "Permissão concedida para ": "Permission granted for ",
    "Permissão recusada · o widget fica sem os dados de ": "Permission declined · the widget keeps no data from ",
    "Permissão revogada · o widget para de acessar ": "Permission revoked · the widget stops accessing ",
    "Widget não encontrado": "Widget not found",
    "Não foi possível sincronizar": "Could not sync",
    "Placar retrô com vitórias, derrotas, % e histórico de 20 partidas.":
      "Retro scoreboard with wins, losses, % and 20-match history.",
    "Próximo compromisso com contagem, o que levar e botão de entrar.":
      "Next appointment with countdown, what to bring and join button.",
    "Copos de água com barras e meta ajustável por conversa.": "Water glasses with bars and a goal adjustable by chat.",
    "Pedidos, vendas, mini-gráfico da semana e perguntas no widget.":
      "Orders, sales, weekly mini-chart and questions in the widget.",
    "Lista separada por corredor, com checks e digitação por folha.":
      "List grouped by aisle, with checks and sheet typing.",
    "Dias até uma data com marcos de exemplo. Funciona offline.":
      "Days until a date with example milestones. Works offline.",
    "Checks por dia, estado local e funciona offline.": "Daily checks, local state and works offline.",
    "Limpar checks de hoje": "Clear today's checks",
    "Modelo de dados ao vivo": "Live data template",
    "Criado pelo chat": "Created by chat",
    "Criado no editor": "Created in the editor",
    Editado: "Edited",
    "Editado no editor visual": "Edited in the visual editor",
    "Mudado pelo chat": "Changed by chat",
    "planilha.exemplo.com": "sheets.example.com",
    "agenda.exemplo.com": "calendar.example.com",
    "agenda.exemplo.com · api.exemplo.com": "calendar.example.com · api.example.com",
    "api.exemplo.com": "api.example.com",
  });
  let lastLocaleRaw;
  let lastLocaleNorm = "en";
  function currentLocale() {
    if (HW.locale !== lastLocaleRaw) {
      lastLocaleRaw = HW.locale;
      lastLocaleNorm = normLocale(HW.locale);
    }
    return lastLocaleNorm;
  }
  const RE_VER_NOW = /^Versão (\d+) · atualizada agora$/;
  const RE_VER_NUM = /^Versão (\d+)$/;
  const RE_VER_SAVED = /^Versão (\d+) salva$/;
  const RE_WINS = /^Vitórias: (\d+)$/;
  const RE_NUM_OF_NUM = /^(\d+) de (\d+)$/;
  const RE_NUM_OF_5 = /^(\d+) de 5$/;
  const RE_NUM_OF_5W = /^(\d+) de 5 widgets$/;
  const RE_NUM_OF_30Q = /^(\d+) de 30 perguntas hoje$/;
  const RE_NUM_OF_30T = /^(\d+) de 30 hoje$/;
  const RE_NUM_QUEUE = /^(\d+) na fila$/;
  const RE_NUM_SEND = /^(\d+) para enviar$/;
  const RE_NUM_ITEMS = /^(\d+) (itens|item) para pegar$/;
  const RE_NUM_GLASSES = /^(\d+) de (\d+) copos$/;
  const RE_IN_TIME = /^Em (\d+:\d+)$/;
  const RE_STEP_OF = /^Passo (\d+) de (\d+)$/;
  const RE_LOSSES = /^Derrotas: (\d+)$/;
  const RE_SYNCING = /^Sincronizando (\d+)…$/;
  const RE_DELETE = /^Apagar (.+)$/;
  const RE_WIDGET_PAGE = /^Página do widget (.+)$/;
  const RE_WIDGET_EX = /^Widget (.+) · exemplo$/;
  const RE_WIDGET_DEL = /^Widget “(.+)” apagado · estado e versões removidos$/;
  const RE_MOVE_UP = /^Mover (.+) para cima$/;
  const RE_MOVE_DOWN = /^Mover (.+) para baixo$/;
  const RE_MODEL_EX = /^Modelo de exemplo · (.+)$/;
  const RE_MODEL_OF = /^Modelo de (.+) · (.+)$/;
  const RE_REMOVE = /^Remover (.+)$/;
  const RE_SIZE = /^Tamanho (.+)$/;
  const RE_PREVIEW = /^Prévia ao vivo · ([PMG]) · tema (claro|escuro)$/;
  const RE_PERM_GRANTED = /^Permissão concedida para (.+)$/;
  const RE_PERM_DENIED = /^Permissão recusada · o widget fica sem os dados de (.+)$/;
  const RE_PERM_REVOKED = /^Permissão revogada · o widget para de acessar (.+)$/;
  const RE_V_CURRENT = /^v(\d+) atual$/;

  const LOCALIZED_CACHE_MAX = 2048;
  let localizedCacheLocale = "";
  const localizedCache = new Map();

  function lookupIn(dict, fb, k) {
    const v = dict[k] != null ? dict[k] : fb[k];
    return v != null ? v : null;
  }

  function matchDynamic(key, loc, dict, fb) {
    const code = key.charCodeAt(0);
    // Digit-leading patterns: '0'..'9'
    if (code >= 48 && code <= 57) {
      let m = key.match(RE_NUM_OF_NUM);
      if (m) return `${m[1]} of ${m[2]}`;
      m = key.match(RE_NUM_OF_5);
      if (m) return m[1] + (loc === "en" ? " of 5" : " / 5");
      m = key.match(RE_NUM_OF_5W);
      if (m) return m[1] + (loc === "en" ? " of 5 widgets" : " / 5 widgets");
      m = key.match(RE_NUM_OF_30Q);
      if (m) return m[1] + (loc === "en" ? " of 30 questions today" : " / 30");
      m = key.match(RE_NUM_OF_30T);
      if (m) return m[1] + (loc === "en" ? " of 30 today" : " / 30");
      m = key.match(RE_NUM_QUEUE);
      if (m) return m[1] + (loc === "en" ? " queued" : "");
      m = key.match(RE_NUM_SEND);
      if (m) return m[1] + (loc === "en" ? " to send" : "");
      m = key.match(RE_NUM_ITEMS);
      if (m) return `${m[1]} ${m[1] === "1" ? "item" : "items"} to get`;
      m = key.match(RE_NUM_GLASSES);
      if (m) return `${m[1]} of ${m[2]} glasses`;
      return null;
    }
    let m;
    switch (code) {
      case 86: // 'V'
        m = key.match(RE_VER_NOW);
        if (m) return lookupIn(dict, fb, "Versão") || "Version";
        m = key.match(RE_WINS);
        if (m) return `Wins: ${m[1]}`;
        m = key.match(RE_VER_NUM);
        if (m) return `Version ${m[1]}`;
        m = key.match(RE_VER_SAVED);
        if (m) return `Version ${m[1]} saved`;
        return null;
      case 69: // 'E'
        m = key.match(RE_IN_TIME);
        return m ? `In ${m[1]}` : null;
      case 80: // 'P'
        m = key.match(RE_STEP_OF);
        if (m) return `Step ${m[1]} of ${m[2]}`;
        m = key.match(RE_WIDGET_PAGE);
        if (m) return `Widget page ${lookupIn(dict, fb, m[1]) || m[1]}`;
        m = key.match(RE_PREVIEW);
        if (m) return `Live preview · ${m[1]} · ${m[2] === "claro" ? "light" : "dark"} theme`;
        m = key.match(RE_PERM_GRANTED);
        if (m)
          return (
            (lookupIn(dict, fb, "Permissão concedida para ") || "Permission granted for ") +
            (lookupIn(dict, fb, m[1]) || m[1])
          );
        m = key.match(RE_PERM_DENIED);
        if (m)
          return (
            (lookupIn(dict, fb, "Permissão recusada · o widget fica sem os dados de ") ||
              "Permission declined · the widget keeps no data from ") + (lookupIn(dict, fb, m[1]) || m[1])
          );
        m = key.match(RE_PERM_REVOKED);
        if (m)
          return (
            (lookupIn(dict, fb, "Permissão revogada · o widget para de acessar ") ||
              "Permission revoked · the widget stops accessing ") + (lookupIn(dict, fb, m[1]) || m[1])
          );
        return null;
      case 68: // 'D'
        m = key.match(RE_LOSSES);
        return m ? `Losses: ${m[1]}` : null;
      case 83: // 'S'
        m = key.match(RE_SYNCING);
        return m ? `${(loc === "en" ? "Syncing " : "") + m[1]}…` : null;
      case 65: // 'A'
        m = key.match(RE_DELETE);
        return m ? `Delete ${lookupIn(dict, fb, m[1]) || m[1]}` : null;
      case 87: // 'W'
        m = key.match(RE_WIDGET_EX);
        if (m) return `Widget ${lookupIn(dict, fb, m[1]) || m[1]} · example`;
        m = key.match(RE_WIDGET_DEL);
        if (m) return `Widget “${m[1]}” deleted · state and versions removed`;
        return null;
      case 77: // 'M'
        m = key.match(RE_MOVE_UP);
        if (m) return `Move ${lookupIn(dict, fb, m[1]) || m[1]} up`;
        m = key.match(RE_MOVE_DOWN);
        if (m) return `Move ${lookupIn(dict, fb, m[1]) || m[1]} down`;
        m = key.match(RE_MODEL_EX);
        if (m) return `Example template · ${m[1]}`;
        m = key.match(RE_MODEL_OF);
        if (m) return `${lookupIn(dict, fb, m[1]) || m[1]} template · ${m[2]}`;
        return null;
      case 82: // 'R'
        m = key.match(RE_REMOVE);
        return m ? `Remove ${lookupIn(dict, fb, m[1]) || m[1]}` : null;
      case 84: // 'T'
        m = key.match(RE_SIZE);
        return m ? `Size ${lookupIn(dict, fb, m[1]) || m[1]}` : null;
      case 118: // 'v'
        m = key.match(RE_V_CURRENT);
        return m ? `v${m[1]} current` : null;
      default:
        return null;
    }
  }

  function localized(raw) {
    const loc = currentLocale();
    if (loc === "pt-BR" || !raw) return raw;
    if (localizedCacheLocale !== loc) {
      localizedCacheLocale = loc;
      localizedCache.clear();
    }
    const cached = localizedCache.get(raw);
    if (cached !== undefined) return cached;
    const dict = UI[loc] || {};
    const fb = UI.en;
    const key = String(raw).trim();
    let result = raw;
    if (key) {
      const direct = lookupIn(dict, fb, key);
      if (direct != null) {
        result = raw.replace(key, direct);
      } else {
        const dyn = matchDynamic(key, loc, dict, fb);
        if (dyn != null) result = raw.replace(key, dyn);
      }
    }
    if (localizedCache.size >= LOCALIZED_CACHE_MAX) localizedCache.clear();
    localizedCache.set(raw, result);
    return result;
  }
  const LOCALIZE_ATTR_SELECTOR = "[placeholder],[aria-label],[title]";
  const LOCALIZE_ATTRS = ["placeholder", "aria-label", "title"];
  function localizeDom(root) {
    if (!root || currentLocale() === "pt-BR") return;
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const v = node.nodeValue;
        if (!v || !v.trim()) continue;
        const tr = localized(v);
        if (tr !== v) node.nodeValue = tr;
      }
      const els = root.querySelectorAll(LOCALIZE_ATTR_SELECTOR);
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        for (let j = 0; j < LOCALIZE_ATTRS.length; j++) {
          const a = LOCALIZE_ATTRS[j];
          const val = el.getAttribute(a);
          if (val) {
            const tr = localized(val);
            if (tr !== val) el.setAttribute(a, tr);
          }
        }
      }
    } catch (_e) {}
  }
  function applyLocale() {
    panel.dataset.locale = currentLocale();
    localizeDom(root.getElementById("app"));
  }

  async function bootFromServer() {
    const app = root.getElementById("app");
    if (app)
      app.innerHTML =
        '<div class="app"><div class="maincol"><main class="main" tabindex="-1"><div class="page"><p class="lede">Carregando widgets…</p></div></main></div></div>';
    if (!navigator.onLine) {
      if (loadCachedOffline()) {
        startPolling();
        return;
      }
    }
    try {
      let cacheRaw = null;
      try {
        cacheRaw = localStorage.getItem(hwKey("cache"));
      } catch (_e) {}
      if (cacheRaw) {
        const cached = readJSON(hwKey("cache"), null);
        if (!cached || !Array.isArray(cached.widgets)) {
          HW.cacheCorrupt = true;
        } else if (navigator.onLine) {
          store.widgets = cached.widgets.map((cw) => {
            cw.connector = normalizeConnector(cw.connector, cw.name);
            if (cw.connector)
              CONNECTORS[cw.connector.id] = Object.assign({}, CONNECTORS[cw.connector.id] || {}, cw.connector);
            if (!cw._serverState) cw._serverState = deep(cw.state || {});
            hydrateTemplate(cw);
            return cw;
          });
        }
      }
      try {
        const tp = await api(`${hwBase()}/templates`);
        (tp.templates || []).forEach((t) => {
          HW.templates[t.id] = t;
        });
      } catch (e) {
        if (e?.unauthorized) throw e;
      }
      let data = null;
      try {
        data = await api(hwBase());
      } catch (e) {
        if (e?.unauthorized) throw e;
        if (e?.network && store.widgets.length > 0) {
          HW.offline = true;
          data = { widgets: [] };
        } else throw e;
      }
      if (!HW.offline) {
        store.widgets = (data.widgets || []).map(mapView);
      }
      const cachedBoot = readJSON(hwKey("cache"), null);
      let storedConvs = cachedBoot?.convs && typeof cachedBoot.convs === "object" ? cachedBoot.convs : null;
      if (!storedConvs) storedConvs = readJSON(hwKey("convs"), null);
      const convs = storedConvs && typeof storedConvs === "object" ? storedConvs : seedConvs();
      if (!convs.novo)
        convs.novo = {
          id: "novo",
          title: "Nova conversa",
          msgs: [],
          widgetId: null,
          pending: null,
          building: null,
          skill: null,
        };
      normalizeConvs(convs, store.widgets);
      store.chat.convs = convs;
      const savedActive = readJSON(hwKey("activeConv"), cachedBoot?.active || "novo");
      store.chat.active = convs[savedActive] ? savedActive : "novo";
      const pendingQ = queueList();
      if (HW.cacheCorrupt) showToast("Cache local estava corrompido; recarregado do servidor.");
      if (signal.aborted) return;
      HW.booted = true;
      cacheState();
      store.lastHash = location.hash;
      if (navigator.onLine && pendingQ.length > 0) flushQueue();
      render();
      startPolling();
      HW.desktop = desktopBridge();
      refreshDesktopWidgets();
    } catch (e) {
      if (e?.unauthorized) return;
      if (signal.aborted) return;
      if (e?.network && loadCachedOffline()) {
        startPolling();
        return;
      }
      showBootError(e?.message ? e.message : "");
    }
  }

  listen(window, "online", () => {
    HW.offline = false;
    updateQueuedBadges();
    if (HW.booted) {
      flushQueue();
      reconcileFromServer(true);
    }
  });
  listen(window, "offline", () => {
    HW.offline = true;
    updateQueuedBadges();
    if (HW.booted && parseHash().path.indexOf("/editor/") !== 0) render();
  });
  listen(window, "pagehide", flushCacheState);
  listen(window, "beforeunload", flushCacheState);
  listen(document, "visibilitychange", () => {
    if (document.hidden) flushCacheState();
    else if (HW.booted && navigator.onLine) {
      flushQueue();
      reconcileFromServer(true);
    }
  });

  // ---------- conectores (exemplo) ----------
  const CONNECTORS = {
    reuniao: {
      id: "reuniao",
      widget: "Próxima reunião",
      app: "Agenda do trabalho",
      scope: "Ler",
      hosts: ["agenda.exemplo.com", "api.exemplo.com"],
      what: "Ler eventos do calendário e mostrar o próximo compromisso.",
      cta: "Permitir leitura",
      allowTitle: "Permitir leitura da Agenda do trabalho?",
      lead: "O widget Próxima reunião quer ler sua agenda para mostrar o próximo compromisso e o botão de entrar na chamada.",
    },
    pedidos: {
      id: "pedidos",
      widget: "Pedidos da planilha",
      app: "Planilha de pedidos",
      scope: "Ler e alterar",
      hosts: ["planilha.exemplo.com"],
      what: "Ler pedidos e marcar um como enviado, com confirmação no app.",
      cta: "Permitir leitura e alteração",
      allowTitle: "Permitir leitura e alteração da Planilha de pedidos?",
      lead: "O widget Pedidos da planilha quer ler seus pedidos e marcar um pedido como enviado quando você confirmar no app.",
      bgTitle: "Deixar este widget usar o conector em segundo plano, sem perguntar a cada vez?",
      bgConnector: "Planilha de pedidos · só leitura",
      bgService: "planilha.exemplo.com",
      bgWarn: "Permita só se confiar neste widget. Ele pode rodar mesmo com o DougBot fechado.",
    },
  };

  // ---------- modelos prontos (Ajustes > Widgets) ----------
  const TEMPLATES = [
    {
      id: "placar",
      name: "Placar do jogo",
      icon: "trophy",
      desc: "Placar retrô com vitórias, derrotas, % e histórico de 20 partidas.",
    },
    {
      id: "reuniao",
      name: "Próxima reunião",
      icon: "calendar",
      desc: "Próximo compromisso com contagem, o que levar e botão de entrar.",
    },
    {
      id: "agua",
      name: "Contador de água",
      icon: "counter",
      desc: "Copos de água com barras e meta ajustável por conversa.",
    },
    {
      id: "pedidos",
      name: "Pedidos da planilha",
      icon: "table",
      desc: "Pedidos, vendas, mini-gráfico da semana e perguntas no widget.",
    },
    {
      id: "mercado",
      name: "Mercado por corredor",
      icon: "checkbox",
      desc: "Lista separada por corredor, com checks e digitação por folha.",
    },
    {
      id: "contagem",
      name: "Contagem regressiva",
      icon: "clock",
      desc: "Dias até uma data com marcos de exemplo. Funciona offline.",
    },
    { id: "habitos", name: "Hábitos", icon: "checkbox", desc: "Checks por dia, estado local e funciona offline." },
  ];

  // ---------- construtores dos widgets expressivos ----------
  function seedReuniao() {
    return {
      id: "reuniao",
      name: "Próxima reunião",
      tpl: "reuniao",
      icon: "calendar",
      kind: "live",
      rev: 3,
      schedule: "1 h",
      status: "ok",
      connector: CONNECTORS.reuniao,
      skin: "paper",
      askOpen: false,
      stateFields: [],
      state: {},
      data: { eventTitle: "Revisão de orçamento", when: "Hoje · 15:00–15:30", updatedAt: "14:00" },
      blocks: [
        { id: "r1", type: "text", style: "title", text: "Próxima reunião" },
        { id: "r2", type: "text", style: "body", text: "Revisão de orçamento", bindText: "eventTitle" },
        { id: "r3", type: "text", style: "meta", text: "Hoje · 15:00–15:30", bindText: "when" },
        { id: "r4", type: "button", label: "Entrar na chamada", action: "open_url" },
        { id: "r5", type: "button", label: "Perguntar à IA", action: "ask" },
      ],
      history: [
        { rev: 3, at: "hoje, 09:10", note: "Modelo de dados ao vivo" },
        { rev: 2, at: "ontem, 18:20", note: "Botão de entrar ajustado" },
        { rev: 1, at: "12/12, 10:00", note: "Criado pelo chat" },
      ],
    };
  }
  function seedPlacar() {
    return {
      id: "placar",
      name: "Placar do jogo",
      tpl: "placar",
      icon: "trophy",
      kind: "local",
      rev: 1,
      schedule: null,
      status: "ok",
      connector: null,
      skin: "ink",
      wins: 4,
      losses: 2,
      p_hist: ["W", "W", "L", "W", "L", "W"],
      undos: [],
      stateFields: [
        { key: "wins", kind: "counter", min: 0, max: 99 },
        { key: "losses", kind: "counter", min: 0, max: 99 },
      ],
      state: { wins: 4, losses: 2 },
      data: null,
      blocks: [
        { id: "p1", type: "text", style: "title", text: "Placar do jogo" },
        { id: "p2", type: "counter", label: "Nosso time", key: "wins" },
        { id: "p3", type: "counter", label: "Outro time", key: "losses" },
        { id: "p4", type: "button", label: "Zerar placar", action: "reset" },
      ],
      history: [{ rev: 1, at: "hoje, 15:40", note: "Criado pelo chat" }],
    };
  }
  function seedAgua() {
    return {
      id: "agua",
      name: "Contador de água",
      tpl: "agua",
      icon: "counter",
      kind: "local",
      rev: 2,
      schedule: null,
      status: "ok",
      connector: null,
      skin: "paper",
      value: 3,
      goal: 8,
      w_hist7: [5, 7, 8, 6, 8, 5, 4],
      habits: [
        { t: "Alongar 5 min", done: true },
        { t: "Caminhar 20 min", done: false },
        { t: "Dormir 8 h", done: false },
      ],
      stateFields: [{ key: "agua", kind: "counter" }],
      state: { agua: 3 },
      data: null,
      blocks: [
        { id: "a1", type: "text", style: "title", text: "Contador de água" },
        { id: "a2", type: "number", label: "Copos hoje", bind: "agua" },
        { id: "a3", type: "progress", label: "Meta de hoje", key: "agua", max: 8 },
      ],
      history: [
        { rev: 2, at: "hoje, 10:05", note: "Meta ajustada para 8 copos" },
        { rev: 1, at: "13/12, 08:30", note: "Criado pelo chat" },
      ],
    };
  }
  function seedPedidos() {
    return {
      id: "pedidos",
      name: "Pedidos da planilha",
      tpl: "pedidos",
      icon: "table",
      kind: "live",
      rev: 2,
      schedule: "1 h",
      status: "ok",
      connector: CONNECTORS.pedidos,
      skin: "warn",
      askOpen: false,
      stateFields: [],
      state: {},
      data: {
        updatedAt: "14:00",
        items: [
          { t: "#1042 · Ana P. · R$ 178,20", s: "Enviado", tone: "ok" },
          { t: "#1043 · Bruno L. · R$ 254,88", s: "A separar", tone: "warn" },
          { t: "#1044 · Carla M. · R$ 169,56", s: "A separar", tone: "warn" },
          { t: "#1045 · Diego S. · R$ 135,00", s: "Enviado", tone: "ok" },
          { t: "#1046 · Eva R. · R$ 96,40", s: "A separar", tone: "warn" },
        ],
      },
      p_items: [
        {
          id: "o1",
          t: "Toalhas de algodão, jogo de banho",
          meta: "#1042 · Vancouver · Enviado",
          valor: "R$ 178,20",
          status: "Enviado",
          tone: "ok",
        },
        {
          id: "o2",
          t: "Tapete de juta x2, jogo de sala",
          meta: "#1043 · San Diego · A separar",
          valor: "R$ 254,88",
          status: "A separar",
          tone: "warn",
        },
        {
          id: "o3",
          t: "Jogo de cama, manta de linho",
          meta: "#1044 · Leeds · A separar",
          valor: "R$ 169,56",
          status: "A separar",
          tone: "warn",
        },
        {
          id: "o4",
          t: "Manta de linho, caneca de cerâmica",
          meta: "#1045 · Montreal · Enviado",
          valor: "R$ 135,00",
          status: "Enviado",
          tone: "ok",
        },
        {
          id: "o5",
          t: "Cesto de palha, copos de vidro",
          meta: "#1046 · Lisboa · A separar",
          valor: "R$ 96,40",
          status: "A separar",
          tone: "warn",
        },
      ],
      blocks: [
        { id: "d1", type: "text", style: "title", text: "Pedidos da planilha" },
        { id: "d2", type: "list", label: "Últimos pedidos", bindItems: "items" },
        { id: "d3", type: "button", label: "Perguntar aos pedidos", action: "ask" },
        { id: "d4", type: "button", label: "Marcar #1043 como enviado", action: "write" },
      ],
      history: [
        { rev: 2, at: "hoje, 08:40", note: "Lista com 5 pedidos" },
        { rev: 1, at: "12/12, 16:00", note: "Criado pelo chat" },
      ],
    };
  }
  function seedMercado() {
    return {
      id: "mercado",
      name: "Mercado por corredor",
      tpl: "mercado",
      icon: "checkbox",
      kind: "local",
      rev: 1,
      schedule: null,
      status: "ok",
      connector: null,
      skin: "ok",
      items: [
        { id: "m1", t: "Bananas", aisle: "Feira", done: false },
        { id: "m2", t: "Maçãs", aisle: "Feira", done: true },
        { id: "m3", t: "Pão de forma", aisle: "Padaria", done: false },
        { id: "m4", t: "Leite", aisle: "Laticínios", done: false },
        { id: "m5", t: "Queijo", aisle: "Laticínios", done: true },
        { id: "m6", t: "Arroz", aisle: "Mercearia", done: false },
        { id: "m7", t: "Café", aisle: "Mercearia", done: false },
      ],
      data: {
        items: [
          { t: "Bananas · Feira", s: "" },
          { t: "Pão de forma · Padaria", s: "" },
          { t: "Leite · Laticínios", s: "" },
          { t: "Arroz · Mercearia", s: "" },
        ],
      },
      stateFields: [{ key: "pao", kind: "bool" }],
      state: { pao: false },
      blocks: [
        { id: "g1", type: "text", style: "title", text: "Mercado por corredor" },
        { id: "g2", type: "list", label: "Lista", bindItems: "items" },
        { id: "g3", type: "check", label: "Pão", key: "pao" },
        { id: "g4", type: "button", label: "Adicionar item", action: "state" },
      ],
      history: [{ rev: 1, at: "hoje, 10:20", note: "Criado pelo chat" }],
    };
  }
  function seedContagem() {
    return {
      id: "contagem",
      name: "Contagem regressiva",
      tpl: "contagem",
      icon: "clock",
      kind: "local",
      rev: 1,
      schedule: null,
      status: "ok",
      connector: null,
      skin: "ink",
      marcos: [
        { t: "Reservar hospedagem", done: true },
        { t: "Comprar passagem", done: false },
        { t: "Fazer as malas", done: false },
      ],
      stateFields: [],
      state: {},
      data: null,
      blocks: [
        { id: "c1", type: "text", style: "title", text: "Lançamento do app" },
        { id: "c2", type: "number", label: "Faltam (dias)", compute: "countdown" },
        { id: "c3", type: "text", style: "meta", text: "15 de janeiro de 2027 · exemplo" },
      ],
      history: [{ rev: 1, at: "13/12, 11:30", note: "Modelo de contagem regressiva" }],
    };
  }
  function seedHabitos() {
    return {
      id: "habitos",
      name: "Hábitos",
      tpl: "habitos",
      icon: "checkbox",
      kind: "local",
      rev: 1,
      schedule: null,
      status: "ok",
      connector: null,
      skin: "paper",
      accent: "green",
      habits: [
        { t: "Beber 8 copos de água", done: false },
        { t: "Alongar 5 min", done: false },
        { t: "Caminhar 20 min", done: false },
        { t: "Dormir 8 h", done: false },
      ],
      stateFields: [{ key: "habits", kind: "list" }],
      state: {
        habits: [
          { t: "Beber 8 copos de água", done: false },
          { t: "Alongar 5 min", done: false },
          { t: "Caminhar 20 min", done: false },
          { t: "Dormir 8 h", done: false },
        ],
      },
      data: null,
      blocks: [
        { id: "h1", type: "text", style: "title", text: "Hábitos de hoje" },
        {
          id: "h2",
          type: "list",
          label: "Hábitos",
          items: [
            { t: "Beber 8 copos de água", s: "", tone: "" },
            { t: "Alongar 5 min", s: "", tone: "" },
            { t: "Caminhar 20 min", s: "", tone: "" },
            { t: "Dormir 8 h", s: "", tone: "" },
          ],
        },
        { id: "h3", type: "button", label: "Limpar checks de hoje", action: "reset" },
      ],
      history: [{ rev: 1, at: "hoje, 11:00", note: "Modelo de hábitos" }],
    };
  }
  const BUILDERS = {
    placar: seedPlacar,
    reuniao: seedReuniao,
    agua: seedAgua,
    pedidos: seedPedidos,
    mercado: seedMercado,
    contagem: seedContagem,
    habitos: seedHabitos,
  };

  // ---------- estado da aplicação ----------
  function initialTheme() {
    return document.documentElement.dataset.theme === "light" ? "light" : "dark";
  }
  const store = {
    widgets: [],
    seq: 20,
    perm: { reuniao: "pending", pedidos: "pending" },
    questions: {},
    chat: { convs: {}, active: "novo", draft: "", skill: null, openWidget: null },
    panelOpen: true,
    suppressPanelOpen: false,
    pageChange: "",
    scrollChat: false,
    plusOpen: false,
    menuOpen: false,
    buildTimer1: null,
    buildTimer2: null,
    typingWidget: null,
    android: { handles: false, sheetOpen: false, sheetText: "" },
    ios: { step: 0 },
    pageTimer: null,
    editor: {
      id: null,
      draft: null,
      sel: null,
      size: "m",
      ptheme: initialTheme(),
      dirty: false,
      saving: false,
      error: "",
      seq: 0,
    },
    focusAfterRender: null,
    lastActSel: "",
    returnModal: null,
    permitReturn: null,
    permitW: "reuniao",
    permitWidgetId: "",
    permitTrigger: "",
    lastHash: "",
    modal: null,
    toastTimer: null,
  };

  function seedConvs() {
    return {
      novo: {
        id: "novo",
        title: "Nova conversa",
        msgs: [],
        widgetId: null,
        pending: null,
        building: null,
        skill: null,
      },
    };
  }
  function nextConversationId() {
    let id;
    do {
      id = `c${store.seq++}`;
    } while (Object.hasOwn(store.chat.convs, id));
    return id;
  }

  function widgetById(id) {
    return store.widgets.filter((w) => w.id === id)[0] || null;
  }
  function convForWidget(id) {
    let convs = store.chat.convs,
      found = null;
    Object.keys(convs).some((k) => {
      if (convs[k].widgetId === id) {
        found = convs[k];
        return true;
      }
      return false;
    });
    return found;
  }
  function detectWidgetRequest(t) {
    if (/placar|pickleball|vitoria|derrota|pontuacao/.test(t)) return "placar";
    if (/reuniao|agenda|compromisso|chamada/.test(t)) return "reuniao";
    if (/pedido|planilha|vendas|loja/.test(t)) return "pedidos";
    if (/mercado|compras|corredor|feira|lista de compras/.test(t)) return "mercado";
    if (/agua|hidrat|copo/.test(t)) return "agua";
    if (/habito/.test(t)) return "habitos";
    if (/contagem|contar os dias|dias que faltam|regressiva/.test(t)) return "contagem";
    return null;
  }

  // ---------- renderizador de blocos do editor visual (reaproveitado do r3) ----------

  const PALETTE = [
    { type: "text", name: "Texto", sub: "Título ou frase", icon: "type" },
    { type: "number", name: "Número", sub: "Valor em destaque", icon: "hash" },
    { type: "list", name: "Lista", sub: "Linhas curtas", icon: "list" },
    { type: "button", name: "Botão", sub: "Ação ao toque", icon: "button" },
    { type: "counter", name: "Contador", sub: "Soma e subtrai", icon: "counter" },
    { type: "check", name: "Check", sub: "Marca e desmarca", icon: "check" },
    { type: "progress", name: "Progresso", sub: "Barra de preenchimento", icon: "progress" },
  ];

  // ---------- renderizador de widget (preview no editor, cartões e Tela de Início) ----------
  function blocksForSize(w, size) {
    const b = w.blocks || [];
    if (size === "g") return b;
    if (size === "m") return b.slice(0, 4);
    let title = null;
    b.forEach((x) => {
      if (x.type === "text" && x.style === "title" && !title) title = x;
    });
    let meta = null;
    b.forEach((x) => {
      if (x.type === "text" && x.style === "meta" && x !== title && !meta) meta = x;
    });
    let content = null;
    b.forEach((x) => {
      if (!content && ["counter", "number", "check", "list", "progress"].indexOf(x.type) >= 0) content = x;
    });
    let second = content || meta;
    if (!second) {
      b.forEach((x) => {
        if (!second && x !== title) second = x;
      });
    }
    const out = [];
    if (title) out.push(title);
    if (second) out.push(second);
    return out.length ? out : b.slice(0, 2);
  }

  function resolveText(b, w) {
    if (b.bindText) return w.data?.[b.bindText] || b.text || "";
    return b.text || "";
  }

  function syncRow(w, opts) {
    const off = !!opts.offline;
    const q = opts.queue || 0;
    if (opts.syncing) {
      return (
        '<div class="w-sync"><span class="w-sync__txt">' +
        icon("spin", "spin") +
        "Sincronizando " +
        q +
        "…</span></div>"
      );
    }
    if (off) {
      return (
        '<div class="w-sync w-sync--off"><span class="w-sync__txt">' +
        icon("wifioff") +
        "Offline · último salvo" +
        (w.kind === "live" ? " às 14:00" : "") +
        "</span>" +
        (q > 0 ? `<span class="w-queue">${q} na fila</span>` : "") +
        "</div>"
      );
    }
    if (q > 0) {
      return (
        '<div class="w-sync w-sync--off"><span class="w-sync__txt">' +
        icon("spin", "spin") +
        "Sincronizando " +
        q +
        '…</span><span class="w-queue">' +
        q +
        " na fila</span></div>"
      );
    }
    return `<div class="w-sync"><span class="w-sync__txt">${icon("check")}Sincronizado</span></div>`;
  }

  function blockHTML(b, w, size, inter, opts) {
    const off = !!opts.offline;
    if (b.type === "text") {
      return `<div class="w-block w-text w-text--${b.style || "body"}">${esc(resolveText(b, w))}</div>`;
    }
    if (b.type === "number") {
      let val;
      if (b.compute === "countdown") val = daysLeft();
      else if (b.bind) val = w.state?.[b.bind] != null ? w.state[b.bind] : w.data?.[b.bind] || 0;
      else val = b.value != null ? b.value : 0;
      return (
        '<div class="w-block w-number"><span class="w-label">' +
        esc(b.label || "") +
        '</span><span class="w-num">' +
        esc(String(val)) +
        "</span></div>"
      );
    }
    if (b.type === "list") {
      let items = b.bindItems ? w.data?.[b.bindItems] || [] : b.items || [];
      if (size === "p") items = items.slice(0, 2);
      else if (size === "m") items = items.slice(0, 3);
      else items = items.slice(0, 4);
      if (!items.length) items = [{ t: "Sem itens por enquanto", s: "", tone: "" }];
      return (
        '<div class="w-block w-list">' +
        (b.label ? `<span class="w-label">${esc(b.label)}</span>` : "") +
        "<ul>" +
        items
          .map(
            (it) =>
              '<li class="w-list__row"><span class="w-list__t">' +
              esc(it.t) +
              "</span>" +
              (it.s ? `<span class="w-tag${it.tone ? ` w-tag--${it.tone}` : ""}">${esc(it.s)}</span>` : "") +
              "</li>",
          )
          .join("") +
        "</ul></div>"
      );
    }
    if (b.type === "button") {
      const server = b.action === "ask" || b.action === "write" || b.action === "open_url";
      let disabled = (server && off) || (b.action === "write" && !!opts.written);
      let label = b.label || "Ação";
      if (b.action === "write" && opts.written) label = "Pedido #1043 marcado como enviado";
      const wact = b.action === "ask" || b.action === "write" || b.action === "open_url" ? "action" : b.action;
      const cls = `w-btn ${b.action === "open_url" || b.action === "write" ? "w-btn--primary" : "w-btn--ghost"}`;
      let note = "";
      if (server && off) note = '<span class="w-note">Precisa de internet</span>';
      if (b.action === "ask" && !off && (opts.questions || 0) >= 30) {
        disabled = true;
        note = '<span class="w-note">Limite de 30 perguntas hoje</span>';
      }
      if (inter) {
        return (
          '<div class="w-block w-btnwrap"><button type="button" class="' +
          cls +
          '" data-w-act="' +
          wact +
          '" data-w-id="' +
          w.id +
          '" data-block="' +
          b.id +
          '"' +
          (disabled ? " disabled" : "") +
          ">" +
          esc(label) +
          "</button>" +
          note +
          "</div>"
        );
      }
      return (
        '<div class="w-block w-btnwrap"><span class="' +
        cls +
        ' w-btn--static">' +
        esc(label) +
        "</span>" +
        note +
        "</div>"
      );
    }
    if (b.type === "counter") {
      const cv = w.state?.[b.key] || 0;
      if (inter) {
        return (
          '<div class="w-block w-counter"><span class="w-label">' +
          esc(b.label || "") +
          '</span><div class="w-counter__row">' +
          '<button type="button" class="w-step" data-w-act="dec" data-w-id="' +
          w.id +
          '" data-key="' +
          esc(b.key) +
          '" aria-label="Diminuir ' +
          esc(b.label || b.key) +
          '">−</button>' +
          '<span class="w-num w-num--sm">' +
          esc(String(cv)) +
          "</span>" +
          '<button type="button" class="w-step" data-w-act="inc" data-w-id="' +
          w.id +
          '" data-key="' +
          esc(b.key) +
          '" aria-label="Aumentar ' +
          esc(b.label || b.key) +
          '">+</button></div></div>'
        );
      }
      return (
        '<div class="w-block w-counter"><span class="w-label">' +
        esc(b.label || "") +
        '</span><div class="w-counter__row"><span class="w-step w-step--static" aria-hidden="true">−</span><span class="w-num w-num--sm">' +
        esc(String(cv)) +
        '</span><span class="w-step w-step--static" aria-hidden="true">+</span></div></div>'
      );
    }
    if (b.type === "check") {
      const on = !!w.state?.[b.key];
      if (inter) {
        return (
          '<div class="w-block"><button type="button" class="w-check' +
          (on ? " is-on" : "") +
          '" role="checkbox" aria-checked="' +
          on +
          '" data-w-act="toggle" data-w-id="' +
          w.id +
          '" data-key="' +
          esc(b.key) +
          '"><span class="w-check__box">' +
          (on ? icon("check") : "") +
          "</span><span>" +
          esc(b.label || b.key) +
          "</span></button></div>"
        );
      }
      return (
        '<div class="w-block"><span class="w-check' +
        (on ? " is-on" : "") +
        '"><span class="w-check__box">' +
        (on ? icon("check") : "") +
        "</span><span>" +
        esc(b.label || b.key) +
        "</span></span></div>"
      );
    }
    if (b.type === "progress") {
      let pv = 0,
        pm = 3,
        plabel = b.label || "Progresso";
      if (b.bindChecks?.length) {
        pm = b.bindChecks.length;
        pv = b.bindChecks.filter((k) => !!w.state?.[k]).length;
      } else {
        pm = b.max || 5;
        pv = Math.max(0, Math.min(pm, w.state?.[b.key] || 0));
      }
      const pct = pm ? Math.round((100 * pv) / pm) : 0;
      return (
        '<div class="w-block w-progress"><div class="w-progress__head"><span class="w-label">' +
        esc(plabel) +
        '</span><span class="w-progress__val">' +
        pv +
        " de " +
        pm +
        "</span></div>" +
        '<div class="w-bar" role="progressbar" aria-label="' +
        esc(plabel) +
        '" aria-valuemin="0" aria-valuemax="' +
        pm +
        '" aria-valuenow="' +
        pv +
        '"><span style="width:' +
        pct +
        '%"></span></div></div>'
      );
    }
    return "";
  }

  function renderWidget(w, opts) {
    opts = opts || {};
    const size = opts.size || "m";
    const theme = opts.theme || "light";
    const inter = !!opts.interactive;
    const cls = `w w--${size}${opts.className ? ` ${opts.className}` : ""}`;
    const aria =
      (inter ? 'role="group"' : 'role="img"') +
      ' aria-label="' +
      esc(`Widget ${w.name || "sem nome"}${w.example ? " · exemplo" : ""}`) +
      '"';
    let titleBlock = null;
    (w.blocks || []).forEach((b) => {
      if (!titleBlock && b.type === "text" && b.style === "title") titleBlock = b;
    });
    const titleText = titleBlock ? resolveText(titleBlock, w) : w.name || "Widget";

    if (w.kind === "live" && opts.needPerm) {
      return (
        '<div class="' +
        cls +
        '" data-theme="' +
        theme +
        '" ' +
        aria +
        ">" +
        '<div class="w-block w-text w-text--title">' +
        esc(titleText) +
        "</div>" +
        '<div class="w-perm">' +
        icon("lock") +
        "<p>Permissão necessária · <b>" +
        esc(w.connector?.app || "app conectado") +
        "</b></p></div>" +
        (inter
          ? '<div class="w-block w-btnwrap"><button type="button" class="w-btn w-btn--primary" data-w-act="permit" data-w-id="' +
            w.id +
            '">' +
            esc(`Permitir ${(w.connector?.scope || "acesso").toLowerCase()}`) +
            "</button></div>"
          : "") +
        "</div>"
      );
    }

    const blocks = blocksForSize(w, size);
    const body = blocks.map((b) => blockHTML(b, w, size, inter, opts)).join("");
    const hasAsk = blocks.some((b) => b.type === "button" && b.action === "ask");
    const answer =
      inter && hasAsk && opts.answered
        ? '<div class="w-answer"><span class="w-answer__tag">' +
          icon("sparkle") +
          "IA</span><span>" +
          esc(opts.answered) +
          "</span></div>"
        : "";
    const sync = opts.sync ? syncRow(w, opts) : "";
    return `<div class="${cls}" data-theme="${theme}" ${aria}>${body}${answer}${sync}</div>`;
  }

  // ---------- nomes de blocos e propriedades ----------
  function blockName(b) {
    const p = PALETTE.filter((x) => x.type === b.type)[0];
    return p ? p.name : "Bloco";
  }
  function blockIcon(b) {
    const p = PALETTE.filter((x) => x.type === b.type)[0];
    return p ? p.icon : "widgets";
  }
  function styleLabel(s) {
    return s === "title" ? "título" : s === "meta" ? "meta" : "corpo";
  }
  function actionLabel(a) {
    return (
      {
        ask: "Perguntar à IA",
        open_url: "Abrir link aprovado",
        write: "Alterar dados do app conectado",
        state: "Alterar estado local",
        reset: "Zerar contadores",
      }[a] || "Ação"
    );
  }
  function kindLabel(k) {
    return { counter: "contador", bool: "check", text: "texto", list: "lista" }[k] || k;
  }
  function blockSummary(b, d) {
    if (b.type === "text") return `Texto · ${styleLabel(b.style)} · “${String(resolveText(b, d) || "").slice(0, 30)}”`;
    if (b.type === "number")
      return `Número · ${b.compute === "countdown" ? "contagem regressiva" : b.label || "valor"}`;
    if (b.type === "list") return `Lista · ${b.label || (b.bindItems ? "dados ao vivo" : "itens")}`;
    if (b.type === "button") return `Botão · ${actionLabel(b.action)}`;
    if (b.type === "counter") return `Contador · ${b.label || b.key}`;
    if (b.type === "check") return `Check · ${b.label || b.key}`;
    if (b.type === "progress") return `Progresso · ${b.bindChecks ? "checks marcados" : b.label || "barra"}`;
    return "";
  }

  // ---------- visual dos widgets ----------
  const REUNIAO_TARGET = Date.now() + (25 * 60 + 25) * 1000;
  function mmss() {
    const s = Math.max(0, Math.round((REUNIAO_TARGET - Date.now()) / 1000));
    const m = Math.floor(s / 60),
      r = s % 60;
    return `${m}:${r < 10 ? "0" : ""}${r}`;
  }
  function plural(n, one, many) {
    return n === 1 ? one : many;
  }

  function wb(inter, act, w, k, label, content, cls, attrs) {
    if (!inter) return `<span class="wz-btn ${cls || ""} wz-btn--static" aria-hidden="true">${content}</span>`;
    return (
      '<button type="button" class="wz-btn ' +
      (cls || "") +
      '" data-w-act="' +
      act +
      '" data-w-id="' +
      esc(w.id) +
      '"' +
      (k != null && k !== "" ? ` data-k="${esc(k)}"` : "") +
      (attrs || "") +
      ' aria-label="' +
      esc(label) +
      '">' +
      content +
      "</button>"
    );
  }
  function wzHead(w, right) {
    return (
      '<div class="wz-head"><span class="wz-name">' +
      esc(w.name) +
      "</span>" +
      (right || (w.example ? '<span class="wz-tag">exemplo</span>' : "")) +
      "</div>"
    );
  }

  function renderW(w, opts) {
    opts = opts || {};
    const size = opts.size || "m";
    const inter = opts.interactive !== false;
    const skin = esc(w.skin || "paper");
    const permOk = currentPerm(w) === "granted";
    const cls = `wz wz--${size} wz--skin-${skin} wz--tpl-${esc(w.tpl)}`;
    const aria = ` role="group" aria-label="${esc(`Widget ${w.name}${w.example ? " · exemplo" : ""}`)}"`;
    let body;
    if (!permOk) body = wzLocked(w);
    else if (w.tpl === "placar") body = wzPlacar(w, size, inter);
    else if (w.tpl === "reuniao") body = wzReuniao(w, size, inter);
    else if (w.tpl === "agua") body = wzAgua(w, size, inter);
    else if (w.tpl === "habitos") body = wzHabitos(w, size, inter);
    else if (w.tpl === "pedidos") body = wzPedidos(w, size, inter);
    else if (w.tpl === "mercado") body = wzMercado(w, size, inter);
    else if (w.tpl === "contagem") body = wzContagem(w, size, inter);
    else if (w.blocks?.length)
      body =
        '<div class="w">' +
        w.blocks
          .map((b) =>
            blockHTML(b, w, size === "p" ? "s" : size === "m" ? "m" : "g", inter, {
              offline: !navigator.onLine || HW.offline,
            }),
          )
          .join("") +
        "</div>";
    else body = `<div class="wz-head"><span class="wz-name">${esc(w.name)}</span></div>`;
    return `<div class="${cls}" data-widget-id="${esc(w.id)}"${aria}>${body}</div>`;
  }

  function wSlot(w, size, opts) {
    opts = opts || {};
    const inter = opts.interactive !== false;
    return (
      '<div class="wslot" data-w-slot data-w-id="' +
      esc(w.id) +
      '" data-w-size="' +
      size +
      '" data-w-inter="' +
      (inter ? "1" : "0") +
      '">' +
      renderW(w, { size: size, interactive: inter }) +
      "</div>"
    );
  }

  function refreshWidgets(origin) {
    let finfo = null;
    if (origin?.dataset?.wAct) {
      const oslot = origin.closest("[data-w-slot]");
      const slots0 = $$("[data-w-slot]");
      finfo = {
        slotIdx: oslot ? slots0.indexOf(oslot) : -1,
        act: origin.dataset.wAct,
        key: origin.dataset.k || "",
        id: origin.dataset.wId || "",
      };
      if (finfo.act === "ask-close") finfo.act = "ask";
      if (finfo.act === "ask" && origin.classList.contains("is-open")) finfo.act = "ask-close";
    }
    $$("[data-w-slot]").forEach((slot) => {
      const w = widgetById(slot.dataset.wId);
      if (!w) return;
      slot.innerHTML = renderW(w, { size: slot.dataset.wSize, interactive: slot.dataset.wInter === "1" });
      localizeDom(slot);
    });
    if (finfo && finfo.slotIdx >= 0) {
      const slots = $$("[data-w-slot]");
      const sl = slots[finfo.slotIdx];
      if (sl) {
        const sel =
          finfo.act === "ask-close"
            ? '[data-w-act="ask-close"]'
            : `[data-w-act="${finfo.act}"]${finfo.key ? `[data-k="${finfo.key}"]` : ""}`;
        const b = sl.querySelector(sel) || sl.querySelector('[data-w-act="ask"]');
        if (b && !b.disabled) b.focus({ preventScroll: true });
      }
    }
  }

  function wzLocked(w) {
    const c = w.connector || {};
    const st = currentPerm(w);
    const msg =
      st === "refused" ? "Permissão não concedida" : st === "revoked" ? "Permissão revogada" : "Permissão necessária";
    return (
      '<div class="wz-lock"><span class="wz-lock__ico">' +
      icon("lock") +
      "</span>" +
      '<b class="wz-lock__name">' +
      esc(w.name) +
      "</b>" +
      '<span class="wz-lock__msg">' +
      msg +
      " · " +
      esc(c.app || "app conectado") +
      (c.scope ? ` (${esc(c.scope.toLowerCase())})` : "") +
      "</span></div>"
    );
  }

  // ----- 1. Placar do jogo (dígitos flip, vitórias/derrotas, histórico) -----
  function placarStats(w) {
    const wins = w.wins || 0,
      losses = w.losses || 0,
      total = wins + losses;
    const hist = w.p_hist || [];
    let cur = 0;
    for (let i = hist.length - 1; i >= 0 && hist[i] === "W"; i--) cur++;
    let best = 0,
      run = 0;
    hist.forEach((r) => {
      if (r === "W") {
        run++;
        if (run > best) best = run;
      } else run = 0;
    });
    return {
      wins: wins,
      losses: losses,
      total: total,
      pct: total ? Math.round((100 * wins) / total) : 0,
      cur: cur,
      best: best,
      hist: hist,
    };
  }
  function flip(n, label) {
    return (
      '<span class="wz-flip" role="img" aria-label="' +
      esc(`${label}: ${n}`) +
      '"><span class="wz-flip__n" aria-hidden="true">' +
      n +
      "</span></span>"
    );
  }
  function wzPlacar(w, size, inter) {
    const s = placarStats(w);
    const hasUndo = (w.undos || []).length > 0;
    if (size === "p") {
      return (
        '<div class="wz-head"><span class="wz-name">Placar do jogo</span></div>' +
        '<div class="wz-cols">' +
        '<div class="wz-col"><span class="wz-lbl">Vitórias</span>' +
        flip(s.wins, "Vitórias") +
        "</div>" +
        '<div class="wz-col"><span class="wz-lbl">Derrotas</span>' +
        flip(s.losses, "Derrotas") +
        "</div>" +
        "</div>" +
        '<div class="wz-row wz-row--fill">' +
        wb(inter, "p-inc", w, "wins", "Somar uma vitória", "+ Vitória", "wz-btn--cta wz-btn--sm") +
        wb(inter, "p-inc", w, "losses", "Somar uma derrota", "+ Derrota", "wz-btn--sm") +
        "</div>"
      );
    }
    const cols =
      '<div class="wz-pcols">' +
      '<div class="wz-pcol"><span class="wz-lbl">Vitórias</span>' +
      flip(s.wins, "Vitórias") +
      '<div class="wz-row">' +
      wb(inter, "p-dec", w, "wins", "Subtrair uma vitória", "−", "wz-btn--icon") +
      wb(inter, "p-inc", w, "wins", "Somar uma vitória", "+", "wz-btn--icon wz-btn--cta") +
      "</div></div>" +
      '<div class="wz-pcol"><span class="wz-lbl">Derrotas</span>' +
      flip(s.losses, "Derrotas") +
      '<div class="wz-row">' +
      wb(inter, "p-dec", w, "losses", "Subtrair uma derrota", "−", "wz-btn--icon") +
      wb(inter, "p-inc", w, "losses", "Somar uma derrota", "+", "wz-btn--icon wz-btn--cta") +
      "</div></div>" +
      "</div>";
    const side =
      '<div class="wz-pside">' +
      '<div class="wz-pct"><b>' +
      (s.total ? `${s.pct}%` : "—") +
      "</b><span>de vitórias</span></div>" +
      '<span class="wz-sub">' +
      s.total +
      " " +
      plural(s.total, "jogo", "jogos") +
      " · " +
      s.wins +
      "V · " +
      s.losses +
      "D</span>" +
      '<div class="wz-row wz-row--stack">' +
      wb(inter, "p-reset", w, "", "Zerar placar", "Zerar", "wz-btn--sm") +
      wb(inter, "p-undo", w, "", "Desfazer última alteração", "Desfazer", "wz-btn--sm", hasUndo ? "" : " disabled") +
      "</div>" +
      "</div>";
    let out = `${wzHead(w)}<div class="wz-pmain">${cols}${side}</div>`;
    if (size === "g" || size === "xl") {
      let dots = "";
      for (let i = 0; i < 20; i++) {
        const idx = i - (20 - s.hist.length);
        const r = idx >= 0 ? s.hist[idx] : "";
        dots += `<span class="wz-dot${r === "W" ? " is-w" : r === "L" ? " is-l" : ""}"></span>`;
      }
      out +=
        '<div class="wz-hist">' +
        '<div class="wz-hist__head"><span>Histórico · 20 partidas</span><span>' +
        s.total +
        " " +
        plural(s.total, "registro", "registros") +
        "</span></div>" +
        '<div class="wz-dots" role="img" aria-label="' +
        esc(`${s.total} partidas registradas: ${s.wins} vitórias e ${s.losses} derrotas`) +
        '">' +
        dots +
        "</div>" +
        '<div class="wz-streaks"><span>Sequência atual <b>' +
        s.cur +
        "</b></span><span>Melhor sequência <b>" +
        s.best +
        "</b></span></div>" +
        "</div>";
    }
    if (size === "xl") {
      let rows = "";
      const last = s.hist.slice(-4).reverse();
      if (!last.length) rows = '<li class="wz-sub">Sem partidas ainda. Toque em + para registrar a primeira.</li>';
      else
        last.forEach((r, i) => {
          const won = r === "W";
          const score = won ? `11–${6 + (i % 4)}` : `${7 + (i % 3)}–11`;
          const opp = ["com Ana", "com Bruno", "com Carla", "com Davi"][i % 4];
          rows +=
            '<li class="wz-match"><span class="wz-chip' +
            (won ? " wz-chip--good" : "") +
            '">' +
            (won ? "Vitória" : "Derrota") +
            "</span><b>" +
            score +
            '</b><span class="wz-sub">' +
            opp +
            "</span></li>";
        });
      out += `<div class="wz-matches"><span class="wz-lbl">Últimas partidas</span><ul>${rows}</ul></div>`;
    }
    return out;
  }

  // ----- 2. Próxima reunião -----
  function wzReuniao(w, size, inter) {
    const askLimit = (store.questions[w.id] || 0) >= 30;
    const answer = w.askOpen
      ? '<div class="wz-answer">' +
        '<button type="button" class="wz-x" data-w-act="ask-close" data-w-id="' +
        esc(w.id) +
        '" aria-label="Fechar resposta">' +
        icon("x") +
        "</button>" +
        '<span class="wz-answer__tag">' +
        icon("sparkle") +
        "Resposta do DougBot</span>" +
        "<p>" +
        esc(
          w.answerText ||
            "É hoje às 15:00, na chamada da Agenda do trabalho. Leve os números do 1º trimestre e a proposta do offsite.",
        ) +
        "</p></div>"
      : "";
    const askBtn = inter
      ? '<button type="button" class="wz-btn wz-btn--sm wz-btn--pill' +
        (w.askOpen ? " is-open" : "") +
        '" data-w-act="ask" data-w-id="' +
        esc(w.id) +
        '" aria-expanded="' +
        !!w.askOpen +
        '"' +
        (askLimit && !w.askOpen ? " disabled" : "") +
        ">" +
        icon("sparkle") +
        (askLimit && !w.askOpen ? "Limite de 30 hoje" : "Perguntar ao DougBot") +
        "</button>"
      : '<span class="wz-btn wz-btn--sm wz-btn--pill wz-btn--static">' +
        icon("sparkle") +
        "Perguntar ao DougBot</span>";
    if (size === "p") {
      return (
        '<div class="wz-reuniao-p"><span class="wz-time">Em ' +
        mmss() +
        '</span><b class="wz-rtitle">Revisão de orçamento</b>' +
        wb(inter, "r-join", w, "", "Entrar na chamada", `${icon("camera")}Entrar`, "wz-btn--cta wz-btn--block") +
        "</div>"
      );
    }
    const bullets =
      '<ul class="wz-bullets"><li>Levar os números do 1º trimestre</li><li>Decidir sobre o offsite do time</li></ul>' +
      '<p class="wz-loc">' +
      icon("camera") +
      "<span>Cedar + vídeo</span></p>";
    const left =
      '<div class="wz-rleft"><span class="wz-chip wz-chip--time">Em ' +
      mmss() +
      '</span><b class="wz-rtitle">Revisão de orçamento</b>' +
      wb(inter, "r-join", w, "", "Entrar na chamada", `${icon("camera")}Entrar`, "wz-btn--cta wz-btn--block") +
      "</div>";
    let out = `<div class="wz-rgrid">${left}<div class="wz-rright">${bullets}</div></div>`;
    if (size !== "p") {
      out +=
        '<div class="wz-rfoot">' +
        askBtn +
        '<span class="wz-sub">' +
        (store.questions[w.id] || 0) +
        " de 30 perguntas hoje</span></div>" +
        answer;
    }
    if (size === "xl") {
      out +=
        '<div class="wz-next"><span class="wz-lbl">Depois desta</span>' +
        '<div class="wz-next__row"><b>16:30</b><span>Alinhamento de sexta</span></div>' +
        '<div class="wz-next__row"><b>Amanhã 09:00</b><span>Planejamento semanal</span></div></div>';
    }
    return out;
  }

  // ----- 3. Contador de água (+ hábitos) -----
  function wzAgua(w, size, inter) {
    const goal = Math.max(1, Math.min(16, w.goal || 8));
    const val = w.value || 0;
    const filled = Math.min(val, goal);
    let bars = "";
    for (let i = 0; i < goal; i++) bars += `<span class="wz-bar${i < filled ? " is-on" : ""}"></span>`;
    const reached = val >= goal;
    const round = wb(
      inter,
      "a-inc",
      w,
      "",
      "Somar um copo de água",
      icon("plus"),
      "wz-btn--icon wz-btn--cta wz-btn--round",
    );
    const minus = wb(inter, "a-dec", w, "", "Subtrair um copo de água", icon("minus"), "wz-btn--icon");
    if (size === "p") {
      return (
        '<div class="wz-head"><span class="wz-name">Contador de água</span></div>' +
        '<div class="wz-agua-top"><b class="wz-cups">' +
        val +
        "<span> / " +
        goal +
        "</span></b>" +
        (reached ? '<span class="wz-chip wz-chip--good">Meta</span>' : "") +
        "</div>" +
        '<div class="wz-bars wz-bars--p" role="img" aria-label="' +
        esc(`${val} de ${goal} copos`) +
        '">' +
        bars +
        "</div>" +
        '<div class="wz-agua-foot"><span class="wz-sub">Meta ' +
        goal +
        "</span>" +
        round +
        "</div>"
      );
    }
    let out =
      wzHead(w) +
      '<div class="wz-agua-top"><b class="wz-cups">' +
      val +
      "<span> / " +
      goal +
      "</span></b>" +
      '<span class="wz-cups__lbl">copos hoje · meta ' +
      goal +
      "</span>" +
      (reached ? '<span class="wz-chip wz-chip--good">Meta batida</span>' : "") +
      "</div>" +
      '<div class="wz-bars" role="img" aria-label="' +
      esc(`${val} de ${goal} copos`) +
      '">' +
      bars +
      "</div>" +
      '<div class="wz-agua-foot"><span class="wz-sub">Toque em + a cada copo</span>' +
      (inter ? `<div class="wz-row">${minus}${round}</div>` : "") +
      "</div>";
    if (size === "g" || size === "xl") {
      const wk = w.w_hist7 || [5, 7, 8, 6, 8, 5, 4];
      const days = ["S", "T", "Q", "Q", "S", "S", "D"];
      const wbars = wk
        .map(
          (v, i) =>
            '<span class="wz-wkcol"><span class="wz-wkbar' +
            (v >= goal ? " is-full" : "") +
            '"><span style="height:' +
            Math.max(12, Math.min(100, Math.round((100 * v) / 10))) +
            '%"></span></span><span class="wz-wklbl">' +
            days[i] +
            "</span></span>",
        )
        .join("");
      out +=
        '<div class="wz-week"><div class="wz-week__head"><span class="wz-lbl">Últimos 7 dias</span><span class="wz-sub">média 6,4 copos</span></div><div class="wz-wkbars" role="img" aria-label="Últimos 7 dias: 5, 7, 8, 6, 8, 5 e 4 copos">' +
        wbars +
        "</div></div>";
    }
    if (size === "xl") {
      const hab = (w.habits || [])
        .map((h, i) => {
          if (inter)
            return (
              '<button type="button" class="wz-check' +
              (h.done ? " is-on" : "") +
              '" role="checkbox" aria-checked="' +
              h.done +
              '" data-w-act="a-check" data-w-id="' +
              esc(w.id) +
              '" data-k="' +
              i +
              '"><span class="wz-check__box">' +
              (h.done ? icon("check") : "") +
              "</span><span>" +
              esc(h.t) +
              "</span></button>"
            );
          return (
            '<span class="wz-check' +
            (h.done ? " is-on" : "") +
            '"><span class="wz-check__box">' +
            (h.done ? icon("check") : "") +
            "</span><span>" +
            esc(h.t) +
            "</span></span>"
          );
        })
        .join("");
      out += `<div class="wz-habits"><span class="wz-lbl">Hábitos de hoje</span>${hab}</div>`;
    }
    return out;
  }

  // ----- 3b. Hábitos (checks por dia, estado local) -----
  function wzHabitos(w, size, inter) {
    const list = Array.isArray(w.habits) ? w.habits : [];
    const done = list.filter((h) => h?.done).length;
    const max = size === "p" ? 1 : list.length;
    const checks = list
      .slice(0, max)
      .map((h, i) => {
        const box = `<span class="wz-check__box">${h.done ? icon("check") : ""}</span><span>${esc(h.t)}</span>`;
        if (inter)
          return (
            '<button type="button" class="wz-check' +
            (h.done ? " is-on" : "") +
            '" role="checkbox" aria-checked="' +
            !!h.done +
            '" data-w-act="a-check" data-w-id="' +
            esc(w.id) +
            '" data-k="' +
            i +
            '">' +
            box +
            "</button>"
          );
        return `<span class="wz-check${h.done ? " is-on" : ""}">${box}</span>`;
      })
      .join("");
    if (size === "p") {
      return (
        '<div class="wz-head"><span class="wz-name">Hábitos</span></div>' +
        '<div class="wz-agua-top"><b class="wz-cups">' +
        done +
        "<span> / " +
        list.length +
        "</span></b>" +
        (done === list.length && list.length ? '<span class="wz-chip wz-chip--good">Feito</span>' : "") +
        "</div>" +
        '<div class="wz-habits wz-habits--p">' +
        checks +
        "</div>"
      );
    }
    const pct = list.length ? Math.round((100 * done) / list.length) : 0;
    let out =
      wzHead(w) +
      '<div class="wz-agua-top"><b class="wz-cups">' +
      done +
      "<span> / " +
      list.length +
      "</span></b>" +
      '<span class="wz-cups__lbl">hábitos feitos hoje</span>' +
      (done === list.length && list.length ? '<span class="wz-chip wz-chip--good">Tudo feito</span>' : "") +
      "</div>" +
      '<div class="wz-progress" role="progressbar" aria-label="Hábitos feitos hoje" aria-valuemin="0" aria-valuemax="' +
      list.length +
      '" aria-valuenow="' +
      done +
      '"><span style="width:' +
      pct +
      '%"></span></div>' +
      '<div class="wz-habits"><span class="wz-lbl">Hábitos de hoje</span>' +
      checks +
      "</div>";
    if (size === "xl")
      out += `<p class="wz-foot">${icon("check")}<span>Check por dia · estado local · funciona offline</span></p>`;
    return out;
  }

  // ----- 4. Pedidos da planilha -----
  function weekBars() {
    const vals = [5, 7, 6, 8, 9, 7, 4];
    const days = ["T", "Q", "Q", "S", "S", "D", "S"];
    const max = 9;
    return (
      '<div class="wz-minibars" role="img" aria-label="Vendas da semana em barras: terça a domingo, com destaque no sábado">' +
      vals
        .map(
          (v, i) =>
            '<span class="wz-mbcol"><span class="wz-mbbar' +
            (i === 5 ? " is-hi" : "") +
            '" style="height:' +
            Math.round(18 + (82 * v) / max) +
            '%"></span><span class="wz-mblbl">' +
            days[i] +
            "</span></span>",
        )
        .join("") +
      "</div>"
    );
  }
  function pedidoRows(w, max) {
    return (w.p_items || [])
      .slice(0, max || 99)
      .map(
        (it) =>
          '<li class="wz-order"><span class="wz-val">' +
          esc(it.valor) +
          '</span><span class="wz-ord"><b>' +
          esc(it.t) +
          "</b><small>" +
          esc(it.meta) +
          " · " +
          esc(it.status) +
          "</small></span></li>",
      )
      .join("");
  }
  function wzPedidos(w, size, inter) {
    const askLimit = (store.questions[w.id] || 0) >= 30;
    const askBtn =
      '<button type="button" class="wz-btn wz-btn--sm wz-btn--pill' +
      (w.askOpen ? " is-open" : "") +
      '" data-w-act="ask" data-w-id="' +
      esc(w.id) +
      '" aria-expanded="' +
      !!w.askOpen +
      '"' +
      (askLimit && !w.askOpen ? " disabled" : "") +
      ">" +
      icon("sparkle") +
      (askLimit && !w.askOpen ? "Limite de 30 hoje" : "Perguntar") +
      "</button>";
    const answer = w.askOpen
      ? '<div class="wz-answer">' +
        '<button type="button" class="wz-x" data-w-act="ask-close" data-w-id="' +
        esc(w.id) +
        '" aria-label="Fechar resposta">' +
        icon("x") +
        "</button>" +
        '<span class="wz-answer__tag">' +
        icon("sparkle") +
        "Resposta do DougBot</span>" +
        "<p>" +
        esc(
          w.answerText ||
            "O item que mais vendeu hoje foi Manta de linho, com 7 unidades; depois Jogo de cama e Caneca de cerâmica, com 4 cada.",
        ) +
        "</p></div>"
      : "";
    if (size === "p") {
      return (
        '<div class="wz-head"><span class="wz-name">Pedidos hoje</span></div>' +
        '<div class="wz-pbig"><b>12</b><span class="wz-sub">pedidos<br>3 para enviar</span></div>' +
        '<span class="wz-chip">R$ 1.640 em vendas</span>'
      );
    }
    const head =
      '<div class="wz-head"><span class="wz-name">Pedidos hoje</span>' +
      (size !== "p"
        ? inter
          ? askBtn
          : `<span class="wz-btn wz-btn--sm wz-btn--pill wz-btn--static">${icon("sparkle")}Perguntar</span>`
        : '<span class="wz-tag">exemplo</span>') +
      "</div>";
    const top =
      '<div class="wz-pbig"><b>12</b><span class="wz-sub">pedidos hoje<br>R$ 1.640 em vendas · 3 para enviar</span></div>';
    let out = head + top + weekBars() + answer;
    if (size === "m") {
      out += `<ul class="wz-orders">${pedidoRows(w, 2)}</ul>`;
    } else {
      out += `<ul class="wz-orders wz-scroll" data-aw-scroll>${pedidoRows(w, 99)}</ul>`;
    }
    if (size === "xl")
      out +=
        '<p class="wz-foot">' +
        icon("table") +
        "<span>Planilha de pedidos · planilha.exemplo.com · atualiza a cada 1 h</span></p>";
    if ((size === "g" || size === "xl") && askLimit)
      out += '<p class="wz-sub">Limite de 30 perguntas hoje · renova amanhã às 00:00</p>';
    if (size === "xl" && inter)
      out +=
        '<div class="wz-row" style="margin-top:8px"><button type="button" class="wz-btn wz-btn--sm wz-btn--primary" data-w-act="write" data-w-id="' +
        esc(w.id) +
        '" data-k="mark_sent">' +
        icon("check") +
        "Marcar #1043 como enviado</button></div>";
    return out;
  }

  // ----- 5. Mercado por corredor -----
  const AISLES = ["Feira", "Padaria", "Laticínios", "Mercearia"];
  function aisleCounts(w) {
    const c = {};
    AISLES.forEach((a) => {
      c[a] = 0;
    });
    (w.items || []).forEach((it) => {
      if (!it.done) c[it.aisle] = (c[it.aisle] || 0) + 1;
    });
    return c;
  }
  function addBtn(w, inter) {
    return wb(
      inter,
      "m-add",
      w,
      "",
      "Adicionar item ao mercado",
      icon("plus"),
      "wz-btn--icon wz-btn--cta wz-btn--round",
    );
  }
  function aisleChips(w, _mini) {
    const c = aisleCounts(w);
    return (
      '<div class="wz-aisles">' +
      AISLES.map(
        (a) =>
          '<span class="wz-aisle' +
          (c[a] ? "" : " is-zero") +
          '"><span>' +
          a +
          "</span><b>" +
          (c[a] || "–") +
          "</b></span>",
      ).join("") +
      "</div>"
    );
  }
  function mercadoRows(w, inter, max) {
    const items = (w.items || []).slice(0, max || 99);
    return items
      .map((it) => {
        const box = `<span class="wz-check__box">${it.done ? icon("check") : ""}</span><span>${esc(it.t)}</span>`;
        if (inter)
          return (
            '<button type="button" class="wz-check' +
            (it.done ? " is-on" : "") +
            '" role="checkbox" aria-checked="' +
            it.done +
            '" data-w-act="m-check" data-w-id="' +
            esc(w.id) +
            '" data-k="' +
            esc(it.id) +
            '">' +
            box +
            "</button>"
          );
        return `<span class="wz-check${it.done ? " is-on" : ""}">${box}</span>`;
      })
      .join("");
  }
  function wzMercado(w, size, inter) {
    const toGet = (w.items || []).filter((it) => !it.done).length;
    if (size === "p") {
      return (
        '<div class="wz-head"><span class="wz-name">Mercado</span></div>' +
        '<div class="wz-mtop"><b>' +
        toGet +
        '</b><span class="wz-sub">' +
        plural(toGet, "item para pegar", "itens para pegar") +
        "</span></div>" +
        '<div class="wz-aisles wz-aisles--p">' +
        AISLES.slice(0, 4)
          .map((a) => {
            const c = aisleCounts(w);
            return (
              '<span class="wz-aisle' +
              (c[a] ? "" : " is-zero") +
              '"><span>' +
              a.slice(0, 5) +
              "</span><b>" +
              (c[a] || "–") +
              "</b></span>"
            );
          })
          .join("") +
        "</div>"
      );
    }
    const head =
      '<div class="wz-head"><span class="wz-titlewrap"><span class="wz-name">Mercado por corredor</span><span class="wz-sub">' +
      toGet +
      " " +
      plural(toGet, "item para pegar", "itens para pegar") +
      "</span></span>" +
      addBtn(w, inter) +
      "</div>";
    let out = head + aisleChips(w);
    if (size === "m") {
      out += `<div class="wz-orders">${mercadoRows(w, inter, 3)}</div>`;
    } else {
      let groups = "";
      AISLES.forEach((a) => {
        const items = (w.items || []).filter((it) => it.aisle === a);
        if (!items.length) return;
        groups +=
          '<div class="wz-group"><span class="wz-lbl">' +
          a +
          "</span>" +
          items
            .map((it) => {
              const box =
                '<span class="wz-check__box">' +
                (it.done ? icon("check") : "") +
                "</span><span>" +
                esc(it.t) +
                "</span>";
              if (inter)
                return (
                  '<button type="button" class="wz-check' +
                  (it.done ? " is-on" : "") +
                  '" role="checkbox" aria-checked="' +
                  it.done +
                  '" data-w-act="m-check" data-w-id="' +
                  esc(w.id) +
                  '" data-k="' +
                  esc(it.id) +
                  '">' +
                  box +
                  "</button>"
                );
              return `<span class="wz-check${it.done ? " is-on" : ""}">${box}</span>`;
            })
            .join("") +
          "</div>";
      });
      out += `<div class="wz-scroll wz-groups" data-aw-scroll>${groups}</div>`;
    }
    if (size === "xl")
      out +=
        '<p class="wz-foot">' +
        icon("pencil") +
        "<span>Toque em + para digitar um item. No Android, o texto fica na sua conta DougBot.</span></p>";
    return out;
  }

  // ----- 6. Contagem regressiva -----
  function wzContagem(w, size, inter) {
    const d = daysLeft();
    const pct = Math.max(0, Math.min(100, Math.round(100 * (1 - d / 120))));
    if (size === "p") {
      return (
        '<div class="wz-head"><span class="wz-name">Contagem regressiva</span></div>' +
        '<div class="wz-count"><b>' +
        d +
        "</b><span>dias · 15 jan</span></div>"
      );
    }
    let out =
      wzHead(w) +
      '<div class="wz-count wz-count--m"><b>' +
      d +
      "</b><span>dias<br>para 15 de janeiro de 2027</span></div>" +
      '<div class="wz-progress" role="progressbar" aria-label="Progresso até a data" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' +
      pct +
      '"><span style="width:' +
      pct +
      '%"></span></div>';
    if (size === "g" || size === "xl") {
      const ms = (w.marcos || [])
        .map((m, i) => {
          const box = `<span class="wz-check__box">${m.done ? icon("check") : ""}</span><span>${esc(m.t)}</span>`;
          if (inter)
            return (
              '<button type="button" class="wz-check' +
              (m.done ? " is-on" : "") +
              '" role="checkbox" aria-checked="' +
              m.done +
              '" data-w-act="c-check" data-w-id="' +
              esc(w.id) +
              '" data-k="' +
              i +
              '">' +
              box +
              "</button>"
            );
          return `<span class="wz-check${m.done ? " is-on" : ""}">${box}</span>`;
        })
        .join("");
      out += `<div class="wz-habits"><span class="wz-lbl">Marcos</span>${ms}</div>`;
    }
    if (size === "xl")
      out +=
        '<p class="wz-foot">' +
        icon("clock") +
        "<span>Faltam " +
        Math.ceil(d / 7) +
        " semanas. Contagem nativa do sistema: calculada sozinha, sem gastar atualização.</span></p>";
    return out;
  }

  // ----- ações dos widgets -----
  function pushUndo(w) {
    w.undos = w.undos || [];
    w.undos.push({ wins: w.wins, losses: w.losses, hist: (w.p_hist || []).slice() });
    if (w.undos.length > 20) w.undos.shift();
  }
  function addMarketItems(w, raw) {
    const parts = String(raw || "")
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const added = [];
    parts.forEach((name) => {
      let n = norm(name),
        aisle = "Mercearia";
      if (/banana|maca|fruta|alface|tomate|legume|verdura|feira|cenoura|batata/.test(n)) aisle = "Feira";
      else if (/pao|bolo|padaria|rosquinha|broa/.test(n)) aisle = "Padaria";
      else if (/leite|queijo|iogurte|manteiga|ovo|laticinio/.test(n)) aisle = "Laticínios";
      const it = { id: `mi${store.seq++}`, t: name.slice(0, 32), aisle: aisle, done: false };
      w.items.push(it);
      added.push(it);
    });
    if (added.length) {
      w.rev = (w.rev || 1) + 1;
      w.history = (w.history || [])
        .concat([{ rev: w.rev, at: "agora", note: `Itens adicionados: ${added.map((a) => a.t).join(", ")}` }])
        .slice(-20);
      w.data = w.data || {};
      w.data.items = w.items.slice(0, 6).map((it) => ({ t: `${it.t} · ${it.aisle}`, s: "" }));
    }
    return added;
  }
  function openTyping(w) {
    if (!w) return;
    store.modal = { type: "typing", id: w.id, focusReturn: store.lastActSel || '[data-w-act="m-add"]' };
    render();
    const inp = $("#typing-input");
    if (inp) inp.focus({ preventScroll: true });
  }
  function handleWAct(el) {
    const act = el.dataset.wAct;
    const w = widgetById(el.dataset.wId);
    if (!w) return;
    const k = el.dataset.k || "";
    const key = el.dataset.key || k;
    if (act === "p-inc" || act === "p-dec") {
      pushUndo(w);
      const up = act === "p-inc";
      const field = k === "losses" ? "losses" : "wins";
      if (field === "wins") w.wins = Math.max(0, Math.min(99, (w.wins || 0) + (up ? 1 : -1)));
      else w.losses = Math.max(0, Math.min(99, (w.losses || 0) + (up ? 1 : -1)));
      if (up) w.p_hist.push(field === "wins" ? "W" : "L");
      else w.p_hist.pop();
      w.p_hist = w.p_hist.slice(-20);
      syncFromTop(w);
      queueOps(w, [
        { path: field, op: up ? "inc" : "dec", by: 1 },
        { path: "p_hist", op: "set", value: w.p_hist.slice(-20) },
      ]);
      refreshWidgets(el);
      cacheState();
      return;
    }
    if (act === "p-reset") {
      pushUndo(w);
      w.wins = 0;
      w.losses = 0;
      w.p_hist = [];
      syncFromTop(w);
      queueOps(w, [
        { path: "wins", op: "set", value: 0 },
        { path: "losses", op: "set", value: 0 },
        { path: "p_hist", op: "set", value: [] },
      ]);
      refreshWidgets(el);
      cacheState();
      showToast("Placar zerado · use Desfazer para voltar");
      return;
    }
    if (act === "p-undo") {
      if (w.undos?.length) {
        const snap = w.undos.pop();
        w.wins = snap.wins;
        w.losses = snap.losses;
        w.p_hist = snap.hist.slice();
        syncFromTop(w);
        queueOps(w, [
          { path: "wins", op: "set", value: w.wins },
          { path: "losses", op: "set", value: w.losses },
          { path: "p_hist", op: "set", value: w.p_hist.slice() },
        ]);
        refreshWidgets(el);
        cacheState();
        showToast("Alteração desfeita");
      }
      return;
    }
    if (act === "a-inc") {
      w.value = Math.min(20, (w.value || 0) + 1);
      syncFromTop(w);
      queueOps(w, [{ path: "agua", op: "inc", by: 1 }]);
      refreshWidgets(el);
      cacheState();
      return;
    }
    if (act === "a-dec") {
      w.value = Math.max(0, (w.value || 0) - 1);
      syncFromTop(w);
      queueOps(w, [{ path: "agua", op: "dec", by: 1 }]);
      refreshWidgets(el);
      cacheState();
      return;
    }
    if (act === "a-check") {
      const hi = (w.habits || []).map((h) => Object.assign({}, h));
      const h = hi[+k];
      if (h) {
        h.done = !h.done;
        w.habits = hi;
        syncFromTop(w);
        queueOps(w, [{ path: "habits", op: "set", value: hi }]);
        refreshWidgets(el);
        cacheState();
      }
      return;
    }
    if (act === "write") {
      runWidgetAction(w, k || "mark_sent", false);
      return;
    }
    if (act === "ask") {
      if (w.askLoading) return;
      if (w.askOpen) {
        w.askOpen = false;
        refreshWidgets(el);
        return;
      }
      const q = store.questions[w.id] || 0;
      if (!navigator.onLine || HW.offline) {
        showToast("Perguntar precisa de internet");
        return;
      }
      if (q >= 30) {
        showToast("Limite de 30 perguntas por dia atingido. Renova amanhã às 00:00.");
        refreshWidgets(el);
        return;
      }
      askWidget(w);
      return;
    }
    if (act === "ask-close") {
      w.askOpen = false;
      refreshWidgets(el);
      return;
    }
    if (act === "r-join") {
      const url = w.data?.joinUrl || "https://agenda.exemplo.com/chamada/123";
      if (!navigator.onLine) {
        showToast("Entrar na chamada precisa de internet");
        return;
      }
      window.open(url, "_blank", "noopener");
      showToast("Abrindo a chamada de exemplo");
      return;
    }
    if (act === "m-check") {
      const mi = (w.items || []).map((it) => Object.assign({}, it));
      const it = mi.filter((x) => x.id === k)[0];
      if (it) {
        it.done = !it.done;
        w.items = mi;
        syncFromTop(w);
        queueOps(w, [{ path: "items", op: "set", value: mi }]);
        refreshWidgets(el);
        cacheState();
      }
      return;
    }
    if (act === "m-add") {
      if (parseHash().path.indexOf("/android/") === 0) {
        store.android.sheetOpen = true;
        store.android.sheetText = "";
        render();
        const si = $("#a-sheet-input");
        if (si) {
          si.focus({ preventScroll: true });
          si.scrollIntoView({ block: "center" });
        }
      } else openTyping(w);
      return;
    }
    if (act === "c-check") {
      const cm = (w.marcos || []).map((m) => Object.assign({}, m));
      const ci = cm[+k];
      if (ci) {
        ci.done = !ci.done;
        w.marcos = cm;
        syncFromTop(w);
        queueOps(w, [{ path: "marcos", op: "set", value: cm }]);
        refreshWidgets(el);
        cacheState();
      }
      return;
    }
    if (act === "inc" || act === "dec") {
      const schema = schemaFor(w);
      const def = schema[key] || { type: "counter", min: 0, max: 999 };
      const cur = num(w.state?.[key], 0);
      const next = Math.max(
        def.min != null ? def.min : 0,
        Math.min(def.max != null ? def.max : 999, cur + (act === "inc" ? 1 : -1)),
      );
      w.state = w.state || {};
      w.state[key] = next;
      syncFromTop(w);
      queueOps(w, [{ path: key, op: act, by: 1 }]);
      refreshWidgets(el);
      cacheState();
      return;
    }
    if (act === "toggle") {
      w.state = w.state || {};
      w.state[key] = !w.state[key];
      syncFromTop(w);
      queueOps(w, [{ path: key, op: "toggle" }]);
      refreshWidgets(el);
      cacheState();
      return;
    }
    if (act === "action") {
      const bid = el.dataset.block || "";
      const block = (w.blocks || []).filter((b) => b.id === bid)[0];
      const actionName = block ? block.actionKey || block.action || "" : "";
      const action = w.actions?.[actionName] || w.actions?.[actionName === "state" ? "incrementar" : ""];
      if (block && block.action === "ask") {
        askWidget(w);
        return;
      }
      if (block && block.action === "write") {
        runWidgetAction(w, actionName || "mark_sent", false);
        return;
      }
      if (block && block.action === "open_url") {
        const link = block.url || action?.url || "";
        if (link && /^https:\/\//i.test(link)) window.open(link, "_blank", "noopener");
        else showToast("Link aprovado indisponível");
        return;
      }
      if (action && action.kind === "state" && Array.isArray(action.ops)) {
        let ops = action.ops.map((o) => {
          if (o.op === "inc" || o.op === "dec") return { path: o.path, op: o.op, by: o.by || 1 };
          if (o.op === "toggle") return { path: o.path, op: "toggle" };
          return { path: o.path, op: "set", value: o.value };
        });
        if (!action.ops.length) {
          const firstCounter = Object.keys(schemaFor(w)).filter((k2) => schemaFor(w)[k2].type === "counter")[0];
          if (firstCounter) ops = [{ path: firstCounter, op: "inc", by: 1 }];
        }
        queueOps(w, ops);
        clearTimeout(HW.refreshTimer);
        HW.refreshTimer = setTimeout(() => {
          if (navigator.onLine) reconcileFromServer(true);
        }, 250);
        return;
      }
      if (block && (block.action === "reset" || (action && action.kind === "reset"))) {
        const sch = schemaFor(w);
        const resetValue = {};
        const ops2 = [];
        Object.keys(sch).forEach((k2) => {
          const d = sch[k2];
          const v = d.type === "counter" ? d.min || 0 : d.type === "bool" ? false : d.type === "list" ? [] : "";
          resetValue[k2] = v;
          ops2.push({ path: k2, op: "set", value: v });
        });
        w.state = resetValue;
        hydrateTemplate(w);
        queueOps(w, ops2);
        refreshWidgets(el);
        cacheState();
        showToast("Widget zerado");
        return;
      }
    }
  }
  function syncFromTop(w) {
    const st = stateOf(w);
    w.state = st;
    const schema = schemaFor(w);
    w.stateSchema = schema;
  }

  // ---------- edição por conversa (linguagem natural) ----------
  function addHistory(w, note) {
    w.rev = (w.rev || 1) + 1;
    w.history = (w.history || []).concat([{ rev: w.rev, at: "agora", note: note }]).slice(-20);
  }
  const SKIN_COLORS = {
    azul: ["agent", "azul"],
    verde: ["ok", "verde"],
    vermelho: ["danger", "vermelho"],
    laranja: ["warn", "laranja"],
    amarelo: ["warn", "laranja"],
    papel: ["paper", "claro"],
    branco: ["paper", "claro"],
    claro: ["paper", "claro"],
    preto: ["ink", "escuro"],
    escuro: ["ink", "escuro"],
    retro: ["ink", "retrô"],
    tinta: ["ink", "escuro"],
  };
  function applyEdit(w, raw) {
    const res = { changed: false, reply: "" };
    if (!w) {
      res.reply = "Não encontrei esse widget para mudar.";
      return res;
    }
    const t = norm(raw);
    const mm = t.match(/(?:meta|objetivo)\D{0,14}(\d{1,2})/);
    if (mm && w.tpl === "agua") {
      const n = Math.max(1, Math.min(16, parseInt(mm[1], 10)));
      w.goal = n;
      addHistory(w, `Meta alterada para ${n} pelo chat`);
      res.changed = true;
      res.reply = `Feito — meta agora é ${n} copos.`;
      return res;
    }
    if (/papel de parede/.test(t)) {
      const cycle = ["agent", "ink", "ok", "danger"];
      const ci = cycle.indexOf(w.skin);
      w.skin = cycle[(ci + 1) % cycle.length];
      w.wallpaper = ((w.wallpaper || 0) + 1) % 4;
      addHistory(w, "Combinado com o papel de parede");
      res.changed = true;
      res.reply = "Feito — combinei o widget com o papel de parede.";
      return res;
    }
    let colorHit = null;
    Object.keys(SKIN_COLORS).some((name) => {
      if (new RegExp(`\\b${name}\\b`).test(t)) {
        colorHit = SKIN_COLORS[name];
        return true;
      }
      return false;
    });
    if (
      colorHit &&
      /(deixe|deixa|cor|fique|pinte|azul|verde|vermelho|papel|branco|claro|preto|escuro|retro|tinta|laranja|amarelo)/.test(
        t,
      )
    ) {
      w.skin = colorHit[0];
      addHistory(w, `Cor ${colorHit[1]} pelo chat`);
      res.changed = true;
      res.reply = `Feito — o widget agora está ${colorHit[1]}.`;
      return res;
    }
    if (/(zerar|zere|limpar|limpe)/.test(t)) {
      if (w.tpl === "placar") {
        pushUndo(w);
        w.wins = 0;
        w.losses = 0;
        w.p_hist = [];
      } else if (w.tpl === "agua") w.value = 0;
      else if (w.tpl === "habitos")
        (w.habits || []).forEach((h) => {
          h.done = false;
        });
      else if (w.tpl === "mercado")
        (w.items || []).forEach((it) => {
          it.done = false;
        });
      else if (w.tpl === "contagem")
        (w.marcos || []).forEach((m) => {
          m.done = false;
        });
      addHistory(w, "Zerado pelo chat");
      res.changed = true;
      res.reply = w.tpl === "placar" ? "Feito — placar zerado." : "Feito — widget zerado.";
      return res;
    }
    if (/desfaz|desfazer/.test(t)) {
      if (w.tpl === "placar" && w.undos && w.undos.length) {
        const s = w.undos.pop();
        w.wins = s.wins;
        w.losses = s.losses;
        w.p_hist = s.hist.slice();
        addHistory(w, "Desfeito pelo chat");
        res.changed = true;
        res.reply =
          "Feito — alteração desfeita. Placar em " +
          w.wins +
          " " +
          plural(w.wins, "vitória", "vitórias") +
          " e " +
          w.losses +
          " " +
          plural(w.losses, "derrota", "derrotas") +
          ".";
        return res;
      }
      res.reply = "Não há alteração para desfazer agora.";
      return res;
    }
    const rawMatch = String(raw || "").match(
      /(?:chame de|chamar de|título para|titulo para|nome para|mude o (?:título|titulo|nome) para)\s*["“]?([^"”]+?)["”]?\s*$/i,
    );
    if (rawMatch) {
      const newName = rawMatch[1].trim().slice(0, 40);
      if (newName) {
        const oldName = w.name;
        w.name = newName;
        const cv = convForWidget(w.id);
        if (cv && cv.title === oldName) cv.title = newName;
        addHistory(w, `Nome alterado para ${newName}`);
        res.changed = true;
        res.reply = `Feito — agora o widget se chama “${newName}”.`;
        return res;
      }
    }
    if (w.tpl === "agua" && /(mais um copo|bebi|registrar copo)/.test(t)) {
      w.value = Math.min(20, (w.value || 0) + 1);
      addHistory(w, "Copo registrado pelo chat");
      res.changed = true;
      res.reply = `Feito — mais um copo registrado: ${w.value} de ${w.goal}.`;
      return res;
    }
    if (w.tpl === "mercado" && /(adicione|adiciona|coloque|acrescente)/.test(t)) {
      const rawItems = String(raw || "")
        .replace(/^.*?(?:adicione|adiciona|coloque|acrescente)\s+/i, "")
        .replace(/[.]$/, "");
      const added = addMarketItems(w, rawItems);
      if (added.length) {
        addHistory(w, "Itens adicionados pelo chat");
        res.changed = true;
        res.reply = `Feito — adicionei ${added.map((a) => `${a.t} (${a.aisle})`).join(", ")}.`;
        return res;
      }
    }
    res.reply = "Ainda não sei mudar isso. Tente “Mude a meta para 10.”, “Deixe o widget azul.” ou “Zere o placar.”";
    return res;
  }

  function tabContent(content, opts) {
    return (
      '<div class="app"><div id="main" class="main" tabindex="-1">' +
      content +
      "</div>" +
      (opts.overlay || "") +
      '<div id="modal-root">' +
      modalHTML() +
      "</div></div>"
    );
  }

  function conversations() {
    return Object.entries(store.chat.convs)
      .flatMap(([id, c]) => {
        if (!c?.msgs?.length && !c?.widgetId) return [];
        const w = widgetById(c.widgetId);
        const label = w?.name || (c.title === "Nova conversa" && c.msgs[0]?.text) || c.title;
        return [{ id, label }];
      })
      .reverse();
  }
  function chatWorkspaceHTML(conv, opts) {
    opts = opts || {};
    const w = conv.widgetId ? widgetById(conv.widgetId) : null;
    const showPanel = !!w && !isMobile() && opts.withPanel !== false && (opts.forcePanel || store.panelOpen !== false);
    return (
      '<div class="workspace' +
      (showPanel ? " has-panel" : "") +
      '">' +
      '<section class="chatpane" aria-label="Conversa com o DougBot">' +
      chatInnerHTML(conv) +
      "</section>" +
      (showPanel
        ? '<aside class="artpane" aria-label="' +
          esc(`Página do widget ${w.name}`) +
          '">' +
          widgetPageInnerHTML(w, conv, { full: false }) +
          "</aside>"
        : "") +
      "</div>"
    );
  }

  function chatInnerHTML(conv) {
    const empty = !conv.msgs.length && !conv.building && !conv.pending && !conv.agentBusy;
    let inner;
    if (empty) inner = chatEmptyHTML();
    else {
      const msgs = conv.msgs.map((m) => messageHTML(m, conv)).join("");
      inner =
        '<div class="msgs">' +
        msgs +
        (conv.pending ? pendingHTML(conv) : "") +
        (conv.building ? buildingHTML(conv) : "") +
        (conv.agentBusy ? agentWorkingHTML(conv) : "") +
        "</div>";
    }
    return `<div class="chatbody" id="chatbody">${inner}</div>${chatComposerHTML(conv)}`;
  }

  function chatEmptyHTML() {
    const suggestions = ["agua", "habitos", "contagem"]
      .map((id) => {
        const model = BUILDERS[id]();
        return (
          '<article class="suggestion">' +
          '<div class="suggestion__preview" aria-hidden="true" inert>' +
          renderW(model, { size: "p", interactive: false }) +
          "</div>" +
          '<button type="button" class="suggestion__add" data-act="use-template" data-tpl="' +
          id +
          '" aria-label="' +
          esc(`Usar modelo ${model.name}`) +
          '">' +
          icon("plus") +
          "Usar modelo</button>" +
          "</article>"
        );
      })
      .join("");
    return (
      '<div class="chat-empty">' +
      '<span class="chat-empty__mark" aria-hidden="true">' +
      logoMark(64) +
      "</span>" +
      '<h1 class="chat-empty__title">Que widget vamos criar?</h1>' +
      '<p class="chat-empty__sub">Descreva o que quer acompanhar ou escolha um modelo.</p>' +
      '<button type="button" class="sug sug--main" data-act="create-widget">' +
      icon("sparkle") +
      "Criar um widget para a Tela de Início</button>" +
      '<div class="suggestions">' +
      suggestions +
      "</div>" +
      '<a class="all-models" href="#/ajustes">Ver todos os modelos' +
      icon("right") +
      "</a>" +
      "</div>"
    );
  }

  function botAvatar() {
    return `<span class="msg__av" aria-hidden="true">${logoMark(22)}</span>`;
  }
  function messageHTML(m, _conv) {
    if (m.role === "user") {
      return `<div class="msg msg--user"><div class="bubble bubble--user">${esc(m.text)}</div></div>`;
    }
    if (m.type === "result") {
      return (
        '<div class="msg msg--bot">' +
        botAvatar() +
        '<div class="msg__body msg__body--wide">' +
        resultHTML(m) +
        "</div></div>"
      );
    }
    if (m.type === "perm") {
      return (
        '<div class="msg msg--bot">' +
        botAvatar() +
        '<div class="msg__body msg__body--wide">' +
        permInlineHTML(m) +
        "</div></div>"
      );
    }
    if (m.type === "limit") {
      const full = store.widgets.length >= 5;
      let card;
      if (full) {
        card =
          '<div class="limitcard" role="group" aria-label="Limite de 5 widgets">' +
          '<div class="limitcard__head"><span class="limitcard__ico">' +
          icon("layers") +
          '</span><h3 class="limitcard__title">Você chegou ao limite de 5 widgets</h3></div>' +
          '<p class="limitcard__body">Apague um widget para abrir espaço: estado, versões e rotina do apagado somem da conta. Nada é criado pela metade.</p>' +
          '<div class="limitcard__actions"><button type="button" class="dw-btn dw-btn--primary" data-act="open-limit-modal">' +
          icon("trash") +
          'Escolher qual apagar</button><a class="dw-btn dw-btn--outline" href="#/widgets">' +
          icon("widgets") +
          "Ver widgets</a></div>" +
          "</div>";
      } else {
        card =
          '<div class="limitcard limitcard--ok" role="status">' +
          '<div class="limitcard__head"><span class="limitcard__ico">' +
          icon("check") +
          '</span><h3 class="limitcard__title">Espaço livre agora</h3></div>' +
          '<p class="limitcard__body">Você tem ' +
          store.widgets.length +
          " de 5 widgets. Envie o pedido de novo para criar.</p>" +
          "</div>";
      }
      return `<div class="msg msg--bot">${botAvatar()}<div class="msg__body msg__body--wide">${card}</div></div>`;
    }
    return (
      '<div class="msg msg--bot">' +
      botAvatar() +
      '<div class="msg__body"><p class="msg__text">' +
      esc(m.text) +
      "</p></div></div>"
    );
  }

  function resultHTML(m) {
    const w = widgetById(m.widgetId);
    if (!w) return "";
    const plat = m.platform || "web";
    let out =
      '<div class="result">' +
      '<div class="chat-widget">' +
      wSlot(w, "m", { interactive: true }) +
      "</div>" +
      widgetStatusBannerHTML(w) +
      '<button type="button" class="artifact" data-act="open-artifact" data-id="' +
      esc(w.id) +
      '">' +
      '<span class="artifact__ico">' +
      icon(w.icon || "widgets") +
      "</span>" +
      '<span class="artifact__txt"><b>' +
      esc(w.name) +
      "</b><span>Widget · Só você</span></span>" +
      icon("right") +
      "</button>" +
      (m.instructions === false ? "" : `<p class="result__line">Criei seu widget <b>${esc(w.name)}</b>.</p>`);
    const pendPerm = w.connector && currentPerm(w) !== "granted";
    if (m.instructions !== false && !pendPerm) {
      if (plat === "android") {
        out += androidAddHTML(w);
      } else if (plat === "iphone") {
        out +=
          '<div class="ios-card"><div class="ios-card__txt"><b>Adicionar ao iPhone</b><span>Adicione \'Widgets\' do DougBot à Tela de Início e escolha este widget.</span></div><a class="dw-btn dw-btn--outline dw-btn--sm" href="#/ios/' +
          esc(w.id) +
          '">' +
          icon("phone") +
          "Ver os passos no iPhone</a></div>" +
          '<span class="scope-tag">App · referência</span>';
      }
    }
    if (desktopBridge()) {
      const dwRes = desktopWidgetFor(w.id);
      out +=
        '<div class="ios-card desktop-result"><div class="ios-card__txt"><b>' +
        (dwRes ? "Na área de trabalho" : "Área de trabalho do computador") +
        "</b><span>" +
        (dwRes
          ? dwRes.active
            ? "Ativo neste computador"
            : "Desativado neste computador"
          : "Use o widget numa janela própria do DougBot.") +
        '</span></div><button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="' +
        (dwRes ? "dw-focus" : "dw-add") +
        '" data-id="' +
        esc(w.id) +
        '" data-active="' +
        (dwRes?.active ? "1" : "0") +
        '"' +
        (HW.desktopBusy[w.id] ? " disabled" : "") +
        ">" +
        icon("monitor") +
        (dwRes ? (dwRes.active ? "Abrir no desktop" : "Ativar no desktop") : "Adicionar à área de trabalho") +
        "</button></div>";
    }
    return `${out}</div>`;
  }

  function permInlineHTML(m) {
    const iw = m?.widgetId ? widgetById(m.widgetId) : null;
    const c = iw?.connector ?? CONNECTORS[m.connector];
    if (!c) return "";
    const st = iw ? currentPerm(iw) : m?.widgetId ? "pending" : store.perm[c.id] || "pending";
    const wattr = iw ? ` data-w-id="${esc(iw.id)}"` : "";
    const iattr = iw ? ` data-id="${esc(iw.id)}"` : "";
    if (st === "granted") {
      return (
        '<div class="permcard permcard--ok" role="status"><span class="permcard__ico">' +
        icon("check") +
        '</span><div class="permcard__txt"><b>Acesso permitido</b><span>' +
        esc(c.app) +
        " · " +
        esc(c.scope.toLowerCase()) +
        (c.id === "pedidos" ? " · em segundo plano" : "") +
        (iw?.example ? " · exemplo" : "") +
        '</span></div><button type="button" class="link-btn" data-act="open-perms" data-w="' +
        c.id +
        '"' +
        iattr +
        ' data-bg="0">Ver permissão</button></div>'
      );
    }
    const refused = st === "refused" || st === "revoked";
    let title = m.mode === "bg" ? "Permissão em segundo plano" : "Permitir acesso?";
    if (refused) title = st === "revoked" ? "Permissão revogada" : "Permissão não concedida";
    let body;
    if (refused)
      body =
        '<span class="chip chip--wrap">' +
        icon("lock") +
        "Dados ocultos · " +
        esc(c.app) +
        '</span><span class="chip chip--ghost">' +
        icon("eye") +
        "Sem acesso</span>";
    else if (m.mode === "bg")
      body =
        '<span class="chip chip--wrap">' +
        icon("table") +
        'Planilha de pedidos · só leitura</span><span class="chip chip--ghost">' +
        icon("clock") +
        "2º plano · 1 h</span>";
    else
      body =
        '<span class="chip chip--wrap">' +
        icon("link") +
        esc(c.app) +
        '</span><span class="chip chip--ghost">' +
        icon("eye") +
        esc(c.scope) +
        "</span>";
    let actions;
    if (refused)
      actions =
        '<button type="button" class="dw-btn dw-btn--primary" data-act="perm-allow" data-c="' +
        c.id +
        '"' +
        wattr +
        ' data-mode="' +
        (m.mode === "bg" ? "bg" : "inline") +
        '">' +
        icon("shield") +
        "Permitir de novo</button>";
    else if (m.mode === "bg")
      actions =
        '<button type="button" class="dw-btn dw-btn--outline" data-act="perm-deny" data-c="' +
        c.id +
        '"' +
        wattr +
        '>Recusar</button><button type="button" class="dw-btn dw-btn--primary" data-act="perm-allow" data-c="' +
        c.id +
        '"' +
        wattr +
        ' data-mode="bg">' +
        icon("shield") +
        "Permitir</button>";
    else
      actions =
        '<button type="button" class="dw-btn dw-btn--outline" data-act="perm-deny" data-c="' +
        c.id +
        '"' +
        wattr +
        '>Negar</button><button type="button" class="dw-btn dw-btn--primary" data-act="perm-allow" data-c="' +
        c.id +
        '"' +
        wattr +
        ' data-mode="inline">' +
        icon("shield") +
        "Permitir</button>";
    return (
      '<div class="permcard' +
      (refused ? " permcard--warn" : "") +
      '" role="group" aria-label="' +
      esc(title) +
      '">' +
      '<div class="permcard__head"><span class="permcard__ico">' +
      icon(refused ? "lock" : "shield") +
      '</span><h3 class="permcard__title">' +
      esc(title) +
      "</h3></div>" +
      '<div class="permcard__body permcard__chips">' +
      body +
      "</div>" +
      '<div class="permcard__actions">' +
      actions +
      "</div>" +
      '<div class="permcard__foot"><button type="button" class="link-btn" data-act="open-perms" data-w="' +
      c.id +
      '"' +
      iattr +
      ' data-bg="0">' +
      icon("info") +
      'Ver detalhes</button><span class="micro">' +
      icon("shield") +
      (m.mode === "bg" && !refused ? "Próxima tela" : "Revogável") +
      "</span></div>" +
      "</div>"
    );
  }

  function pendingHTML(conv) {
    const p = conv.pending;
    if (p?.type !== "phone") return "";
    return (
      '<div class="msg msg--bot">' +
      botAvatar() +
      '<div class="msg__body"><p class="msg__text">Onde você quer usar o widget?</p>' +
      '<div class="quicks" role="group" aria-label="Escolher onde usar o widget">' +
      '<button type="button" class="quick" data-act="quick-phone" data-v="iphone">' +
      icon("phone") +
      "iPhone</button>" +
      '<button type="button" class="quick" data-act="quick-phone" data-v="android">' +
      icon("phone") +
      "Android</button>" +
      '<button type="button" class="quick quick--ghost" data-act="quick-phone" data-v="web">' +
      icon("eye") +
      "Web e desktop</button>" +
      "</div></div></div>"
    );
  }

  function buildingHTML(conv) {
    const b = conv.building;
    const s1 = b.step >= 1;
    return (
      '<div class="msg msg--bot">' +
      botAvatar() +
      '<div class="msg__body"><div class="progress" role="status" aria-live="polite">' +
      '<p class="progress__line' +
      (s1 ? " is-done" : "") +
      '">' +
      (s1 ? icon("check") : icon("spin", "spin")) +
      "<span>Preparando o layout do widget…</span></p>" +
      (s1
        ? '<p class="progress__line"><span class="progress__ico">' +
          icon("spin", "spin") +
          "</span><span>Revisando os tamanhos…</span></p>"
        : "") +
      "</div></div></div>"
    );
  }

  function chatComposerHTML(_conv) {
    const draft = store.chat.draft || "";
    return (
      '<form class="composer" data-chat-form autocomplete="off">' +
      (store.plusOpen
        ? '<div class="plusmenu" role="menu" aria-label="Mais opções">' +
          '<button type="button" class="plusmenu__item" role="menuitem" data-act="create-widget">' +
          icon("sparkle") +
          "Criar widget</button>" +
          '<button type="button" class="plusmenu__item" role="menuitem" data-act="go" data-href="#/widgets">' +
          icon("widgets") +
          "Ver meus widgets</button>" +
          '<button type="button" class="plusmenu__item" role="menuitem" data-act="go" data-href="#/ajustes">' +
          icon("layers") +
          "Modelos prontos</button>" +
          "</div>"
        : "") +
      (store.chat.skill === "create_widget"
        ? '<div class="composer__skill" role="status"><span class="composer__skilltag">' +
          icon("sparkle") +
          "Criar widget</span></div>"
        : "") +
      '<div class="composer__box">' +
      '<button type="button" class="iconbtn composer__plus" data-act="composer-plus" aria-label="Mais opções" aria-haspopup="menu" aria-expanded="' +
      (store.plusOpen ? "true" : "false") +
      '">' +
      icon("plus") +
      "</button>" +
      '<textarea id="chat-input" class="composer__input" rows="1" placeholder="Peça um widget…" aria-label="Mensagem para o DougBot" data-chat-input>' +
      esc(draft) +
      "</textarea>" +
      '<button type="submit" class="sendbtn" data-chat-send aria-label="Enviar"' +
      (draft.trim() ? "" : " disabled") +
      ">" +
      icon("arrowup") +
      "</button>" +
      "</div>" +
      "</form>"
    );
  }

  // ---------- página do widget (painel desktop e tela cheia no 390) ----------
  function widgetPageInnerHTML(w, _conv, opts) {
    opts = opts || {};
    const full = !!opts.full;
    const menu = store.menuOpen
      ? '<div class="pmenu" role="menu" aria-label="Opções do widget">' +
        '<button type="button" class="pmenu__item" role="menuitem" data-act="edit-visual" data-id="' +
        esc(w.id) +
        '">' +
        icon("pencil") +
        "Editar visualmente</button>" +
        '<button type="button" class="pmenu__item" role="menuitem" data-act="open-perms" data-id="' +
        esc(w.id) +
        '">' +
        icon("shield") +
        "Permissões</button>" +
        '<button type="button" class="pmenu__item pmenu__item--danger" role="menuitem" data-act="ask-delete" data-id="' +
        esc(w.id) +
        '">' +
        icon("trash") +
        "Apagar widget</button>" +
        "</div>"
      : "";
    const head =
      '<header class="wp-head">' +
      (full
        ? '<button type="button" class="iconbtn" data-act="close-page" aria-label="Voltar para a conversa">' +
          icon("x") +
          "</button>"
        : "") +
      '<div class="wp-title"><h2 class="wp-name">' +
      esc(w.name) +
      '</h2><span class="wp-badge">Widget · Só você</span></div>' +
      '<div class="wp-actions"><button type="button" class="iconbtn" data-act="toggle-menu" aria-label="Opções do widget" aria-haspopup="menu" aria-expanded="' +
      (store.menuOpen ? "true" : "false") +
      '">' +
      icon("more") +
      "</button>" +
      (!full
        ? '<button type="button" class="iconbtn" data-act="close-panel" aria-label="Fechar painel do widget">' +
          icon("x") +
          "</button>"
        : "") +
      "</div>" +
      menu +
      "</header>";
    const status = `<div class="wp-status"><span>Versão ${w.rev}</span>${syncBadgeHTML(w)}</div>${widgetStatusBannerHTML(w)}`;
    const sizes = [
      ["p", "Pequeno"],
      ["m", "Médio"],
      ["g", "Grande"],
      ["xl", "Extra grande (iOS 27+)"],
    ]
      .map(
        (s) =>
          '<section class="wsize" aria-label="Tamanho ' +
          s[1] +
          '"><h3 class="wsize__label">' +
          s[1] +
          '</h3><div class="wsize__wrap">' +
          wSlot(w, s[0], { interactive: true }) +
          "</div></section>",
      )
      .join("");
    const homesec =
      '<section class="homesec" aria-labelledby="home-h-' +
      esc(w.id) +
      '"><div class="homesec__head"><h3 class="h3" id="home-h-' +
      esc(w.id) +
      '">Adicionar à Tela de Início</h3><span class="chip chip--ghost">App · referência</span></div>' +
      androidCardHTML(w) +
      iosCardHTML(w) +
      "</section>";
    const desktopSec = desktopManageHTML(w);
    const body = `<div class="wp-body">${status}${desktopSec}<div class="wp-sizes">${sizes}</div>${homesec}</div>`;
    const d = store.pageChange || "";
    const foot =
      '<div class="wp-foot">' +
      '<button type="button" class="dw-btn dw-btn--outline dw-btn--block" aria-label="Editar visualmente" data-act="edit-visual" data-id="' +
      esc(w.id) +
      '">' +
      icon("pencil") +
      "<span>Editar visualmente</span></button>" +
      '<form class="chg" data-page-form autocomplete="off">' +
      '<input id="page-change" class="chg__input" type="text" placeholder="O que quer mudar?" aria-label="Diga ao DougBot o que mudar" data-page-input value="' +
      esc(d) +
      '">' +
      '<button type="submit" class="sendbtn" data-page-send aria-label="Enviar mudança"' +
      (d.trim() ? "" : " disabled") +
      ">" +
      icon("arrowup") +
      "</button>" +
      "</form>" +
      "</div>";
    return full ? `<div class="wp-scroll">${head}${body}</div>${foot}` : head + body + foot;
  }

  function widgetFullHTML(w, conv) {
    return `<div class="artpane artpane--full">${widgetPageInnerHTML(w, conv, { full: true })}</div>`;
  }

  // ---------- ações do chat ----------
  function scrollChatToBottom() {
    const b = $("#chatbody");
    if (b) b.scrollTop = b.scrollHeight;
  }
  const AGENT_STILL_WORKING =
    "O agente ainda está trabalhando. Abra a conversa no DougBot ou envie outra mensagem para tentar de novo.";
  const CREATE_WIDGET_PROMPT = "Crie um widget para a Tela de Início.";
  function freshChat() {
    if (!HW.booted) return false;
    const convs = store.chat.convs,
      n = convs.novo;
    if (n && (n.msgs.length || n.widgetId || n.pending || n.building)) {
      // A própria conversa muda de lugar, nunca uma cópia: quem espera o agente continua escrevendo nela.
      n.id = nextConversationId();
      convs[n.id] = n;
      convs.novo = {
        id: "novo",
        title: "Nova conversa",
        msgs: [],
        widgetId: null,
        pending: null,
        building: null,
        skill: null,
      };
    }
    clearTimeout(store.buildTimer1);
    clearTimeout(store.buildTimer2);
    if (convs.novo) convs.novo.skill = null;
    store.chat.active = "novo";
    store.chat.draft = "";
    store.chat.skill = null;
    store.plusOpen = false;
    store.menuOpen = false;
    store.panelOpen = true;
    store.suppressPanelOpen = false;
    return true;
  }
  function newChat() {
    if (!freshChat()) return;
    store.focusAfterRender = "[data-chat-input]";
    if (location.hash === "#/chat") render();
    else go("#/chat");
  }
  function createWidgetChat() {
    if (!freshChat()) return;
    const conv = store.chat.convs.novo;
    if (conv) conv.skill = "create_widget";
    store.chat.draft = CREATE_WIDGET_PROMPT;
    store.chat.skill = "create_widget";
    store.focusAfterRender = "[data-chat-input]";
    if (location.hash === "#/chat") render();
    else go("#/chat");
  }

  function startCreation(conv, reqType) {
    conv.pending = { type: "phone", reqType: reqType };
    cacheState();
    store.scrollChat = true;
    store.focusAfterRender = '[data-act="quick-phone"]';
    render();
    scrollChatToBottom();
  }

  function choosePhone(conv, platform) {
    if (!conv.pending || conv.building) return;
    const reqType = conv.pending.reqType;
    conv.msgs.push({
      role: "user",
      text: platform === "android" ? "Android" : platform === "iphone" ? "iPhone" : "Web e desktop",
    });
    conv.pending = null;
    conv.building = { reqType: reqType, platform: platform, step: 0 };
    cacheState();
    store.scrollChat = true;
    render();
    scrollChatToBottom();
    clearTimeout(store.buildTimer1);
    clearTimeout(store.buildTimer2);
    store.buildTimer1 = setTimeout(() => {
      if (!conv.building) return;
      conv.building.step = 1;
      cacheState();
      render();
      scrollChatToBottom();
      store.buildTimer2 = setTimeout(() => {
        finalizeCreation(conv);
      }, 850);
    }, 750);
  }

  async function finalizeCreation(conv) {
    const b = conv.building;
    if (!b) return;
    conv.building = null;
    if (store.widgets.length >= 5) {
      conv.msgs.push({ role: "bot", type: "limit", reqType: b.reqType });
      cacheState();
      store.scrollChat = true;
      render();
      scrollChatToBottom();
      return;
    }
    if (!navigator.onLine || HW.offline) {
      conv.msgs.push({ role: "bot", type: "text", text: "Sem internet: criar um widget precisa de conexão." });
      cacheState();
      store.scrollChat = true;
      render();
      scrollChatToBottom();
      return;
    }
    cacheState();
    store.scrollChat = true;
    render();
    scrollChatToBottom();
    try {
      const w = await apiCreateTemplate(b.reqType, { platform: b.platform, note: "Criado pelo chat" });
      if (b.platform === "android") w.androidSize = "4x2";
      store.widgets.push(w);
      conv.widgetId = w.id;
      conv.title = w.name;
      conv.msgs.push({ role: "bot", type: "result", widgetId: w.id, platform: b.platform });
      if (w.connector && currentPerm(w) !== "granted") {
        conv.msgs.push({
          role: "bot",
          type: "perm",
          connector: w.connector.id,
          widgetId: w.id,
          mode: w.connector.id === "pedidos" ? "bg" : "inline",
        });
      }
      store.panelOpen = true;
      cacheState();
      store.scrollChat = true;
      render();
      scrollChatToBottom();
    } catch (e) {
      if (e?.unauthorized) return;
      if (e && e.status === 409) conv.msgs.push({ role: "bot", type: "limit", reqType: b.reqType });
      else
        conv.msgs.push({
          role: "bot",
          type: "text",
          text: e?.network
            ? "Sem internet: criar um widget precisa de conexão."
            : `Não foi possível criar o widget: ${e.message || "erro"}`,
        });
      cacheState();
      store.scrollChat = true;
      render();
      scrollChatToBottom();
    }
  }

  const AGENT_POLL_MS = 900;
  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  function newClientId() {
    try {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    } catch (_e) {}
    return "c-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
  }
  // O que o agente muda num widget: a versão, o nome e a mudança que espera a pessoa permitir. Dados, situação e
  // data mudam sozinhos quando a rotina de qualquer widget atualiza, e não são trabalho dele.
  function widgetSignature(v) {
    return JSON.stringify([v?.specRev, v?.title ?? v?.name, v?.pending ?? null]);
  }
  function agentWorkingHTML() {
    return (
      '<div class="msg msg--bot">' +
      botAvatar() +
      '<div class="msg__body"><div class="progress" role="status" aria-live="polite">' +
      '<p class="progress__line"><span class="progress__ico">' +
      icon("spin", "spin") +
      "</span><span>O agente está trabalhando…</span></p>" +
      "</div></div></div>"
    );
  }
  async function resolveWidgetAgent() {
    let st = null;
    try {
      st = await api(`${orgBase()}/ai-status`);
    } catch (e) {
      if (e?.unauthorized) throw e;
    }
    const ready = {};
    if (st && Array.isArray(st.agents)) {
      st.agents.forEach((a) => {
        if (a && a.state === "ready") ready[a.agentId] = true;
      });
    }
    const list = await api(`${orgBase()}/agents`);
    const agents = (list && list.agents) || [];
    const candidates = agents.filter((a) => {
      if (!a || a.canTalk === false) return false;
      return st && Array.isArray(st.agents) ? ready[a.id] === true : true;
    });
    if (!candidates.length) return null;
    const rh = candidates.filter((a) => a.builtin === "right_hand" && a.listed !== false)[0];
    return rh || candidates.filter((a) => a.listed !== false)[0] || candidates[0];
  }
  async function openWidgetAgentDm(agentId) {
    const res = await api(`${orgBase()}/dms`, { method: "POST", body: { agentId: agentId } });
    if (!res || !res.channelId) throw new Error("Não foi possível abrir a conversa com o agente");
    return res.channelId;
  }
  async function postAgentChat(channelId, body) {
    return api(`${orgBase()}/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      body: { body: body, clientId: newClientId() },
    });
  }
  async function listAgentChat(channelId, limit) {
    const data = await api(`${orgBase()}/channels/${encodeURIComponent(channelId)}/messages?limit=${limit || 30}`);
    return (data && data.messages) || [];
  }
  async function fetchWidgetViews() {
    const data = await api(hwBase());
    return (data && data.widgets) || [];
  }
  async function sendAgentChat(conv, text) {
    // Todas as conversas falam com o agente na mesma DM: uma espera por vez, ou a resposta de uma cairia na outra.
    if (Object.values(store.chat.convs).some((c) => c?.agentBusy)) {
      showToast("Só um instante: o agente está respondendo.");
      return;
    }
    conv.msgs.push({ role: "user", text: text });
    store.scrollChat = true;
    if (!navigator.onLine || HW.offline) {
      conv.msgs.push({ role: "bot", type: "text", text: "Sem internet: criar um widget precisa de conexão." });
      cacheState();
      render();
      scrollChatToBottom();
      return;
    }
    conv.agentBusy = true;
    cacheState();
    render();
    scrollChatToBottom();
    try {
      let channelId = conv.channelId;
      if (!channelId) {
        const ag = await resolveWidgetAgent();
        if (!ag) {
          conv.agentBusy = false;
          conv.msgs.push({
            role: "bot",
            type: "text",
            text: "Nenhum agente com IA disponível neste workspace. Conecte uma IA a um agente e tente de novo.",
          });
          cacheState();
          showToast("Nenhum agente com IA disponível");
          render();
          scrollChatToBottom();
          return;
        }
        channelId = await openWidgetAgentDm(ag.id);
        conv.channelId = channelId;
        conv.agentId = ag.id;
        conv.agentName = ag.name || "Agente";
        cacheState();
      }
      if (!conv._agentSeenMsgs) conv._agentSeenMsgs = {};
      if (!conv._agentSeenWidgets) conv._agentSeenWidgets = {};
      if (!conv._agentInitialized) {
        try {
          (await listAgentChat(channelId, 50)).forEach((m) => {
            if (m && m.id) conv._agentSeenMsgs[m.id] = true;
          });
        } catch (e) {
          if (e?.unauthorized) throw e;
        }
        conv._agentInitialized = true;
      }
      // A cada pedido: o que mudou desde o anterior não é resposta a este.
      try {
        (await fetchWidgetViews()).forEach((v) => {
          if (v && v.id) conv._agentSeenWidgets[v.id] = widgetSignature(v);
        });
      } catch (e) {
        if (e?.unauthorized) throw e;
      }
      const posted = await postAgentChat(channelId, text);
      if (posted && posted.id) conv._agentSeenMsgs[posted.id] = true;
      const deadline = Date.now() + 120000;
      let changedView = null;
      let gotReply = false;
      let replyAt = 0;
      for (;;) {
        try {
          const views = await fetchWidgetViews();
          for (const v of views) {
            if (!v || !v.id) continue;
            const sig = widgetSignature(v);
            const before = conv._agentSeenWidgets[v.id];
            if (before !== sig) {
              conv._agentSeenWidgets[v.id] = sig;
              // O widget novo vem antes de um que só mudou.
              if (!changedView || !before) changedView = v;
            }
          }
        } catch (e) {
          if (e?.unauthorized) throw e;
        }
        try {
          const msgs = await listAgentChat(channelId, 30);
          msgs.forEach((m) => {
            if (!m || !m.id || conv._agentSeenMsgs[m.id]) return;
            conv._agentSeenMsgs[m.id] = true;
            if (m.author && m.author.type === "agent" && m.body && m.body.trim()) {
              conv.msgs.push({ role: "bot", type: "text", text: m.body });
              if (!gotReply) replyAt = Date.now();
              gotReply = true;
            }
          });
          if (gotReply) {
            cacheState();
            render();
            scrollChatToBottom();
          }
        } catch (e) {
          if (e?.unauthorized) throw e;
        }
        if (changedView) break;
        if (gotReply && Date.now() - replyAt > 3000) break;
        if (Date.now() >= deadline) break;
        await sleepMs(AGENT_POLL_MS);
      }
      conv.agentBusy = false;
      if (changedView) {
        const existing = widgetById(changedView.id);
        const isNew = !existing;
        if (existing) applyViewToExisting(existing, changedView);
        else store.widgets.push(mapView(changedView));
        cacheState();
        const cw = widgetById(changedView.id);
        if (cw) {
          if (isNew) {
            conv.widgetId = cw.id;
            conv.msgs.push({ role: "bot", type: "result", widgetId: cw.id, platform: "web" });
            if (cw.connector && currentPerm(cw) !== "granted") {
              conv.msgs.push({
                role: "bot",
                type: "perm",
                connector: cw.connector.id,
                widgetId: cw.id,
                mode: cw.connector.id === "pedidos" ? "bg" : "inline",
              });
            }
            if (store.chat.convs[store.chat.active] === conv) store.panelOpen = true;
            showToast("Widget criado pelo agente");
          } else {
            showToast("Widget atualizado pelo agente");
          }
          notifyDesktopWidget(cw.id);
        }
      } else if (!gotReply) {
        conv.msgs.push({
          role: "bot",
          type: "text",
          text: AGENT_STILL_WORKING,
        });
      }
      cacheState();
      store.scrollChat = true;
      render();
      scrollChatToBottom();
    } catch (e) {
      conv.agentBusy = false;
      if (e?.unauthorized) return;
      conv.msgs.push({
        role: "bot",
        type: "text",
        text: e?.network
          ? "Sem internet: criar um widget precisa de conexão."
          : `Não foi possível falar com o agente: ${e?.message ? e.message : "erro"}`,
      });
      cacheState();
      showToast(e?.network ? "Sem internet" : "Não foi possível falar com o agente");
      store.scrollChat = true;
      render();
      scrollChatToBottom();
    }
  }

  async function deleteWidgetFromChat(w, conv, text) {
    conv.msgs.push({ role: "user", text: text });
    if (!navigator.onLine) {
      conv.msgs.push({ role: "bot", type: "text", text: "Sem internet: apagar o widget precisa de conexão." });
      cacheState();
      store.scrollChat = true;
      render();
      scrollChatToBottom();
      return;
    }
    try {
      await api(`${hwBase()}/${w.id}`, { method: "DELETE" });
    } catch (e) {
      if (e?.unauthorized) return;
      if (!(e && e.status === 404)) {
        conv.msgs.push({ role: "bot", type: "text", text: `Não foi possível apagar: ${e.message || "erro"}` });
        cacheState();
        store.scrollChat = true;
        render();
        scrollChatToBottom();
        return;
      }
    }
    try {
      saveQueue(queueList().filter((it) => it.widgetId !== w.id));
    } catch (_e2) {}
    forgetDesktopWidget(w.id);
    store.widgets = store.widgets.filter((x) => x.id !== w.id);
    if (store.editor.id === w.id) {
      store.editor.id = null;
      store.editor.draft = null;
    }
    conv.widgetId = null;
    conv.msgs.push({
      role: "bot",
      type: "text",
      text: `Widget “${w.name}” apagado · estado, versões e rotina removidos.`,
    });
    cacheState();
    showToast(`Widget “${w.name}” apagado · estado e versões removidos`);
    store.scrollChat = true;
    render();
    scrollChatToBottom();
  }

  function sendChat(convId, raw) {
    const conv = store.chat.convs[convId];
    if (!conv) return;
    const text = String(raw || "").trim();
    if (!text) return;
    if (conv.building) {
      showToast("Só um instante: o widget está sendo preparado.");
      return;
    }
    store.chat.draft = "";
    store.chat.skill = null;
    store.plusOpen = false;
    if (conv.skill === "create_widget") {
      sendAgentChat(conv, text);
      return;
    }
    const t = norm(text);
    if (conv.pending && conv.pending.type === "phone") {
      conv.msgs.push({ role: "user", text: text });
      if (/android/.test(t)) choosePhone(conv, "android");
      else if (/iphone|ios/.test(t)) choosePhone(conv, "iphone");
      else if (/\bweb\b|desktop|computador|so quero ver/.test(t)) choosePhone(conv, "web");
      else {
        conv.msgs.push({
          role: "bot",
          type: "text",
          text: "Toque em uma opção acima: iPhone, Android ou Web e desktop.",
        });
        cacheState();
        store.scrollChat = true;
        render();
        scrollChatToBottom();
      }
      return;
    }
    const reqType = detectWidgetRequest(t);
    const wantsCreate = reqType && /(crie|criar|quero um widget|novo widget|faca|monte|widget de|widget com)/.test(t);
    if (wantsCreate) {
      if (!conv.widgetId) {
        conv.msgs.push({ role: "user", text: text });
        startCreation(conv, reqType);
        return;
      }
      const convs = store.chat.convs,
        nid = nextConversationId();
      convs[nid] = {
        id: nid,
        title: "Nova conversa",
        msgs: [{ role: "user", text: text }],
        widgetId: null,
        pending: { type: "phone", reqType: reqType },
        building: null,
      };
      store.chat.active = nid;
      cacheState();
      store.panelOpen = true;
      store.menuOpen = false;
      store.plusOpen = false;
      go(`#/chat?c=${nid}`);
      return;
    }
    const wantsDelete =
      /\b(apague|apagar|exclua|excluir|delete|remova|remover)\b/.test(t) &&
      /\b(widget|placar)\b/.test(t) &&
      !/\b(item|itens|tarefa|ficha)\b/.test(t);
    if (conv.widgetId && wantsDelete) {
      const dwid = widgetById(conv.widgetId);
      if (dwid) {
        deleteWidgetFromChat(dwid, conv, text);
        return;
      }
    }
    conv.msgs.push({ role: "user", text: text });
    if (conv.widgetId) {
      const w = widgetById(conv.widgetId);
      if (w) {
        const res = applyEdit(w, text);
        conv.msgs.push({ role: "bot", type: "text", text: res.reply });
        cacheState();
        if (res.changed) {
          w.askOpen = false;
          persistWidgetEdit(w, "Mudado pelo chat").then(() => {
            cacheState();
            if (parseHash().path.indexOf("/editor/") !== 0) render();
          });
        }
        store.scrollChat = true;
        render();
        scrollChatToBottom();
        return;
      }
    }
    conv.msgs.push({
      role: "bot",
      type: "text",
      text: "Por aqui eu crio widgets de Tela de Início. Peça, por exemplo: “Crie um widget com placar retrô para contar minhas vitórias e derrotas no pickleball.”",
    });
    cacheState();
    store.scrollChat = true;
    render();
    scrollChatToBottom();
  }

  function submitPageChange(w, raw) {
    const text = String(raw || "").trim();
    if (!text || !w) return;
    const conv = convForWidget(w.id) || store.chat.convs[store.chat.active] || store.chat.convs.novo;
    const nt = norm(text);
    const wantsDelete =
      /\b(apague|apagar|exclua|excluir|delete|remova|remover)\b/.test(nt) &&
      /\b(widget|placar)\b/.test(nt) &&
      !/\b(item|itens|tarefa|ficha)\b/.test(nt);
    if (wantsDelete) {
      store.pageChange = "";
      deleteWidgetFromChat(w, conv, text);
      return;
    }
    conv.msgs.push({ role: "user", text: text });
    const res = applyEdit(w, text);
    conv.msgs.push({ role: "bot", type: "text", text: res.reply });
    cacheState();
    if (res.changed) {
      w.askOpen = false;
      persistWidgetEdit(w, "Mudado pelo chat").then(() => {
        cacheState();
        if (parseHash().path.indexOf("/editor/") !== 0) render();
      });
    }
    store.pageChange = "";
    store.scrollChat = true;
    render();
    scrollChatToBottom();
    showToast(res.reply);
  }

  function openArtifact(id) {
    const w = widgetById(id);
    if (!w) return;
    const c = convForWidget(id);
    if (c) store.chat.active = c.id;
    store.panelOpen = true;
    store.suppressPanelOpen = false;
    store.menuOpen = false;
    go(`#/widget/${id}`);
  }

  // ---------- adicionar à Tela de Início (referência do app, débito) ----------
  function androidAddHTML(w) {
    const sel = w.androidSize || "4x2";
    const added = !!w.androidAdded;
    function opt(v, label, sub) {
      return (
        '<button type="button" class="asize' +
        (sel === v ? " is-sel" : "") +
        '" role="radio" aria-checked="' +
        (sel === v) +
        '" data-act="android-size" data-id="' +
        esc(w.id) +
        '" data-v="' +
        v +
        '"><b>' +
        label +
        "</b><span>" +
        sub +
        "</span></button>"
      );
    }
    let out =
      '<div class="addbox" data-addbox="' +
      esc(w.id) +
      '">' +
      '<div class="addbox__head"><h4 class="addbox__title">Escolha um tamanho</h4><span class="chip chip--ghost">' +
      icon("phone") +
      "Android · exemplo</span></div>" +
      '<div class="asizes" role="radiogroup" aria-label="Tamanho no Android">' +
      opt("2x2", "2×2", "Pequeno") +
      opt("4x2", "4×2", "Médio") +
      opt("4x4", "4×4", "Grande") +
      "</div>" +
      (added
        ? '<div class="added" role="status"><span class="added__btn">' +
          icon("check") +
          'Adicionado à Tela de Início</span><button type="button" class="link-btn" data-act="android-unadd" data-id="' +
          esc(w.id) +
          '">Remover do exemplo</button></div>'
        : '<button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="android-add" data-id="' +
          esc(w.id) +
          '">' +
          icon("home") +
          "Adicionar à Tela de Início</button>") +
      '<p class="addbox__note">' +
      icon("info") +
      '<span>Android 12+ · precisa do app</span><span class="chip chip--ghost">App · referência</span></p>';
    if (added) {
      out +=
        '<div class="ahome-mini">' +
        androidHomeMock(w, sel, { mini: true }) +
        '<div class="ahome-mini__side"><b>Tela de Início · exemplo</b><span>Widget ' +
        sel.replace("x", "×") +
        ' com o rótulo DougBot.</span><a class="dw-btn dw-btn--outline dw-btn--sm" href="#/android/' +
        esc(w.id) +
        '">' +
        icon("phone") +
        "Ver no Android</a></div></div>";
    }
    return `${out}</div>`;
  }

  function phoneStatusHTML() {
    return `<div class="phone__status" aria-hidden="true"><span>09:41</span><span class="phone__statusr">${icon("signal")}${icon("wifi")}${icon("battery")}</span></div>`;
  }

  function androidHomeMock(w, size, opts) {
    opts = opts || {};
    const map = { "2x2": "p", "4x2": "m", "4x4": "g" };
    const wsz = map[size] || "m";
    const wp = w.wallpaper || 0;
    let tiles = "";
    for (let i = 0; i < 4; i++) tiles += '<span class="apptile" aria-hidden="true"></span>';
    const widgetHtml = opts.mini
      ? renderW(w, { size: "p", interactive: false })
      : wSlot(w, wsz, { interactive: opts.interactive !== false });
    return (
      '<div class="phone phone--android ahome' +
      (opts.mini ? " ahome--mini" : "") +
      (opts.sheet ? " has-sheet" : "") +
      '">' +
      '<div class="phone__screen wp-' +
      wp +
      '">' +
      phoneStatusHTML() +
      '<div class="ahome__grid">' +
      '<div class="ahome__widget asize-wrap asize-' +
      size +
      (opts.handles && !opts.mini ? " is-resize" : "") +
      '" data-android-widget>' +
      (opts.handles && !opts.mini
        ? '<span class="handle handle--tl" aria-hidden="true"></span><span class="handle handle--tr" aria-hidden="true"></span><span class="handle handle--bl" aria-hidden="true"></span><span class="handle handle--br" aria-hidden="true"></span>'
        : "") +
      widgetHtml +
      "</div>" +
      '<p class="ahome__cap" aria-hidden="true">DougBot · Widgets</p>' +
      '<div class="a-tiles" aria-hidden="true">' +
      tiles +
      '<span class="apptile"></span><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span></div>' +
      "</div>" +
      '<div class="dock" aria-hidden="true"><span class="dock__tile dock__tile--logo">' +
      logoMark(22) +
      '</span><span class="dock__tile"></span><span class="dock__tile"></span><span class="dock__tile"></span></div>' +
      (opts.sheet ? androidSheetHTML(w) : "") +
      "</div>" +
      "</div>"
    );
  }

  function androidSheetHTML(_w) {
    const rows = ["QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"];
    return (
      '<div class="asheet" role="group" aria-label="Folha de digitação do widget Mercado por corredor">' +
      '<div class="asheet__bar"><button type="button" class="iconbtn" data-act="android-sheet-close" aria-label="Fechar digitação">' +
      icon("x") +
      '</button><b class="asheet__title">Mercado por corredor</b><span class="asheet__sp"></span></div>' +
      '<form class="asheet__form" data-android-sheet autocomplete="off">' +
      '<input id="a-sheet-input" class="inp asheet__input" type="text" placeholder="Ex.: Tomate, queijo, pão" aria-label="Itens para adicionar ao mercado" value="' +
      esc(store.android.sheetText || "") +
      '" data-android-input>' +
      '<p class="asheet__note">' +
      icon("lock") +
      "<span>Só você vê este texto; ele fica na sua conta DougBot.</span></p>" +
      '<button type="submit" class="dw-btn dw-btn--primary dw-btn--block">Enviar</button>' +
      "</form>" +
      '<div class="akbd" aria-hidden="true">' +
      rows
        .map(
          (row) =>
            '<div class="akbd__row">' +
            row
              .split("")
              .map((ch) => `<span class="akbd__key">${ch}</span>`)
              .join("") +
            "</div>",
        )
        .join("") +
      "</div>" +
      "</div>"
    );
  }

  function androidCardHTML(w) {
    return (
      '<section class="homecard" aria-labelledby="ac-h-' +
      esc(w.id) +
      '">' +
      '<div class="homecard__head"><span class="homecard__ico">' +
      icon("phone") +
      '</span><h4 class="homecard__title" id="ac-h-' +
      esc(w.id) +
      '">Android</h4></div>' +
      androidAddHTML(w) +
      "</section>"
    );
  }
  function iosCardHTML(w) {
    return (
      '<section class="homecard" aria-labelledby="ic-h-' +
      esc(w.id) +
      '">' +
      '<div class="homecard__head"><span class="homecard__ico">' +
      icon("phone") +
      '</span><div><h4 class="homecard__title" id="ic-h-' +
      esc(w.id) +
      '">iPhone</h4><p class="homecard__sub">Adicione \'Widgets\' do DougBot à Tela de Início e escolha este widget.</p></div></div>' +
      '<div class="iosmini">' +
      '<div class="phone phone--ios iosmini__phone"><div class="phone__screen wp-1">' +
      phoneStatusHTML() +
      '<div class="homescreen"><div class="iosmini__w">' +
      renderW(w, { size: "p", interactive: false }) +
      '</div><p class="ahome__cap" aria-hidden="true">DougBot</p>' +
      '<div class="appgrid" aria-hidden="true"><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span></div></div>' +
      '<div class="dock" aria-hidden="true"><span class="dock__tile dock__tile--logo">' +
      logoMark(22) +
      '</span><span class="dock__tile"></span><span class="dock__tile"></span><span class="dock__tile"></span></div>' +
      "</div></div>" +
      '<div class="iosmini__side"><a class="dw-btn dw-btn--outline dw-btn--sm" href="#/ios/' +
      esc(w.id) +
      '">' +
      icon("phone") +
      'Ver os passos no iPhone</a><span class="scope-tag">App · referência</span></div>' +
      "</div>" +
      "</section>"
    );
  }

  function viewAndroid(id) {
    const w = widgetById(id);
    if (!w) return null;
    const size = w.androidSize || "4x2";
    const hasAsk = w.tpl === "pedidos" || w.tpl === "reuniao";
    const hasScroll = w.tpl === "pedidos" || w.tpl === "mercado";
    const askCount = store.questions[w.id] || 0;
    const sheet = store.android.sheetOpen && w.tpl === "mercado";
    function sizeBtn(v, label, sub) {
      return (
        '<button type="button" class="asize' +
        (size === v ? " is-sel" : "") +
        '" role="radio" aria-checked="' +
        (size === v) +
        '" data-act="android-size" data-id="' +
        esc(w.id) +
        '" data-v="' +
        v +
        '"><b>' +
        label +
        "</b><span>" +
        sub +
        "</span></button>"
      );
    }
    const askChips = hasAsk
      ? (w.tpl === "pedidos" && size !== "4x4"
          ? `<span class="chip chip--warn">${icon("alert")}4×4 mostra o botão</span>`
          : "") +
        '<span class="chip">' +
        icon("sparkle") +
        'Resposta no widget</span><span class="chip chip--ghost">' +
        icon("clock") +
        "30 por dia</span>"
      : '<p class="field__help">Em <a class="link-inline" href="#/android/pedidos">Pedidos</a> e <a class="link-inline" href="#/android/reuniao">Reunião</a>.</p>';
    const noteTxt = sheet
      ? "Folha aberta · escreva e toque em Enviar"
      : `Tamanho ${size.replace("x", "×")}${w.androidAdded ? " · na Tela de Início" : " · não adicionado"}`;
    return (
      '<div class="page android-page">' +
      '<div class="ed-crumb"><a class="link-inline" href="#/widget/' +
      esc(w.id) +
      '">' +
      icon("back") +
      'Voltar ao widget</a><span class="eyebrow">Android · referência do app (débito)</span></div>' +
      '<div class="pagehead"><div><h1 class="h1">Tela de Início Android</h1><p class="lede lede-chips"><span class="chip">' +
      icon("phone") +
      'Android · exemplo</span><span class="chip chip--ghost">' +
      icon("info") +
      "App · referência (débito)</span></p></div></div>" +
      '<div class="agrid">' +
      '<section class="aphonecol" aria-label="Tela de Início Android ampliada">' +
      '<div class="phonecol__cap"><span class="chip">' +
      icon("phone") +
      'Android · exemplo</span><span class="chip chip--ghost">App · referência</span></div>' +
      androidHomeMock(w, size, { handles: store.android.handles, sheet: sheet, interactive: true }) +
      '<p class="chip chip--ghost atalhos-status" data-android-note>' +
      noteTxt +
      "</p>" +
      "</section>" +
      '<div class="aside-col">' +
      '<section class="ed-panel"><div class="ed-panel__head"><h2 class="h3">Redimensionar</h2><span class="chip chip--ghost">' +
      icon("grid") +
      "Alças</span></div>" +
      '<div class="asizes" role="radiogroup" aria-label="Tamanho do widget no Android">' +
      sizeBtn("2x2", "2×2", "Pequeno") +
      sizeBtn("4x2", "4×2", "Médio") +
      sizeBtn("4x4", "4×4", "Grande") +
      "</div>" +
      '<button type="button" class="dw-btn dw-btn--outline dw-btn--block" data-act="android-handles" aria-pressed="' +
      (store.android.handles ? "true" : "false") +
      '" style="margin-top:10px">' +
      icon("grid") +
      (store.android.handles ? "Ocultar alças" : "Mostrar alças") +
      "</button>" +
      (store.android.handles
        ? '<div class="chiprow" style="margin-top:8px"><span class="chip chip--ok">' +
          icon("check") +
          "Alças nos cantos</span></div>"
        : "") +
      "</section>" +
      '<section class="ed-panel"><div class="ed-panel__head"><h2 class="h3">Rolar dentro do widget</h2><span class="chip chip--ghost">' +
      icon("layers") +
      (hasScroll ? "Lista rolável" : "Cabe inteiro") +
      "</span></div>" +
      (hasScroll
        ? '<button type="button" class="dw-btn dw-btn--outline dw-btn--block" data-act="android-scroll">' +
          icon("down") +
          "Rolar a lista</button>" +
          '<details class="fold fold--plain" style="margin-top:6px"><summary>' +
          icon("info") +
          "Como rola" +
          icon("down", "fold__chev") +
          '</summary><div class="fold__body"><p>A lista rola dentro do widget, sem mover a Tela de Início.</p></div></details>'
        : '<div class="chiprow"><span class="chip chip--ghost">' +
          icon("info") +
          'Sem lista longa</span></div><p class="field__help" style="margin-top:8px">Rola em <a class="link-inline" href="#/android/pedidos">Pedidos</a> e <a class="link-inline" href="#/android/mercado">Mercado</a>.</p>') +
      "</section>" +
      '<section class="ed-panel"><div class="ed-panel__head"><h2 class="h3">Perguntar dentro do widget</h2><span class="chip chip--ghost">' +
      icon("sparkle") +
      askCount +
      " de 30 hoje</span></div>" +
      (hasAsk ? `<div class="chiprow">${askChips}</div>` : askChips) +
      "</section>" +
      '<section class="ed-panel"><div class="ed-panel__head"><h2 class="h3">Digitar por folha</h2><span class="chip chip--ghost">' +
      icon("pencil") +
      (w.tpl === "mercado" ? "Mercado" : "Outro widget") +
      "</span></div>" +
      (w.tpl === "mercado"
        ? '<button type="button" class="dw-btn dw-btn--outline dw-btn--block" data-act="android-open-sheet" data-id="' +
          esc(w.id) +
          '">' +
          icon("pencil") +
          'Abrir folha de digitação</button><div class="chiprow" style="margin-top:8px"><span class="chip">' +
          icon("lock") +
          'Só você vê</span><span class="chip chip--ghost">' +
          icon("type") +
          "Teclado simulado</span></div>"
        : '<p class="field__help">No <a class="link-inline" href="#/android/mercado">Mercado por corredor</a>.</p>') +
      "</section>" +
      '<section class="ed-panel"><div class="ed-panel__head"><h2 class="h3">Papel de parede</h2><span class="chip chip--ghost">' +
      icon("image") +
      "Cor junto" +
      "</span></div>" +
      '<div class="wpicks" role="group" aria-label="Papel de parede de exemplo">' +
      ["Papel", "Azul", "Verde", "Tinta"]
        .map(
          (lab, i) =>
            '<button type="button" class="wpick' +
            ((w.wallpaper || 0) === i ? " is-sel" : "") +
            '" data-act="android-wallpaper" data-id="' +
            esc(w.id) +
            '" data-v="' +
            i +
            '" aria-pressed="' +
            ((w.wallpaper || 0) === i) +
            '"><span class="wpick__sw wpick__sw--' +
            i +
            '" aria-hidden="true"></span>' +
            lab +
            "</button>",
        )
        .join("") +
      "</div>" +
      '<button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="android-match" data-id="' +
      esc(w.id) +
      '" style="margin-top:10px">' +
      icon("sparkle") +
      "Combinar com o papel de parede</button>" +
      "</section>" +
      '<div class="chiprow"><span class="chip chip--ghost">' +
      icon("phone") +
      "App · referência (débito)</span></div>" +
      '<details class="fold fold--plain"><summary>' +
      icon("info") +
      "O que fica no app" +
      icon("down", "fold__chev") +
      '</summary><div class="fold__body"><p>Widget nativo, redimensionar e digitar por folha ficam com o time dos apps.</p></div></details>' +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  // ---------- guia do picker do iPhone (referência do app, débito) ----------
  const IOS_STEPS = [
    {
      key: "hold",
      title: "Segure a Tela de Início",
      desc: "Segure uma área vazia da Tela de Início até os widgets tremerem.",
      hotspot: "Segurar Tela de Início",
    },
    {
      key: "edit",
      title: "Toque em Editar",
      desc: "No canto superior esquerdo aparece Editar. Toque nele.",
      hotspot: "Editar",
    },
    {
      key: "add",
      title: "Toque em Adicionar Widget",
      desc: "No menu que abriu, escolha Adicionar Widget.",
      hotspot: "Adicionar Widget",
    },
    { key: "app", title: "Escolha o DougBot", desc: "Na lista de apps, toque em DougBot.", hotspot: "DougBot" },
    {
      key: "widgets",
      title: "Deslize até Widgets no tamanho desejado",
      desc: "Deslize até Widgets. O card mostra o nome do seu widget.",
      hotspot: "Deslizar → Widgets",
    },
    {
      key: "addbtn",
      title: "Toque em Adicionar Widget",
      desc: "Com Widgets em destaque, toque em Adicionar Widget.",
      hotspot: "Adicionar Widget",
    },
    {
      key: "choose",
      title: "Escolha este widget na folha",
      desc: "A folha mostra “Widgets / DougBot / Peça ao DougBot para criar um. / Widget: {nome}”. Toque em Escolher.",
      hotspot: "Escolher",
    },
    {
      key: "done",
      title: "Widget colocado na Tela de Início",
      desc: "Pronto: o widget aparece na Tela de Início com o nome DougBot embaixo (referência do app).",
      hotspot: "",
    },
  ];

  function iosHomeBg(w, extra) {
    return (
      phoneStatusHTML() +
      '<div class="homescreen ios-home">' +
      '<div class="iosmini__w">' +
      renderW(w, { size: "p", interactive: false }) +
      "</div>" +
      '<p class="ahome__cap" aria-hidden="true">DougBot</p>' +
      '<div class="appgrid" aria-hidden="true"><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span></div>' +
      (extra || "") +
      "</div>" +
      '<div class="dock" aria-hidden="true"><span class="dock__tile dock__tile--logo">' +
      logoMark(22) +
      '</span><span class="dock__tile"></span><span class="dock__tile"></span><span class="dock__tile"></span></div>'
    );
  }

  function iosPhoneHTML(w, step) {
    const wp = "wp-1";
    let inner = "";
    if (step === 0) {
      inner = iosHomeBg(
        w,
        '<div class="ios-hotwrap"><button type="button" class="quick ios-hot" data-act="ios-next" aria-label="Segurar a Tela de Início">' +
          icon("hand") +
          "</button></div>" +
          '<button type="button" class="dw-btn dw-btn--primary dw-btn--block ios-hotbtn" data-act="ios-next">Segurar Tela de Início</button>',
      );
    } else if (step === 1) {
      inner = iosHomeBg(
        w,
        '<div class="ios-editbar"><button type="button" class="ios-pill ios-hot" data-act="ios-next">Editar</button><span class="ios-pill ios-pill--plus" aria-hidden="true">' +
          icon("plus") +
          "</span></div>",
      );
    } else if (step === 2) {
      inner =
        '<div class="ios-dim">' +
        iosHomeBg(
          w,
          '<div class="ios-editbar"><span class="ios-pill">Editar</span><span class="ios-pill ios-pill--plus">' +
            icon("plus") +
            "</span></div>",
        ) +
        "</div>" +
        '<div class="ios-menu"><button type="button" class="ios-menu__item" disabled>Editar Tela de Início</button><button type="button" class="ios-menu__item ios-hot" data-act="ios-next">Adicionar Widget</button><button type="button" class="ios-menu__item" disabled>Personalizar</button><button type="button" class="ios-menu__item" disabled>Papel de parede</button></div>';
    } else if (step === 3) {
      inner =
        '<div class="ios-picker"><div class="ios-picker__head"><span class="ios-picker__title">Adicionar Widget</span></div><div class="ios-search" aria-hidden="true">' +
        icon("sparkle") +
        '<span>Buscar apps</span></div><ul class="ios-apps">' +
        ["Calendário", "Fotos", "Notas"]
          .map((n) => `<li class="ios-app"><span class="ios-app__ico" aria-hidden="true"></span><span>${n}</span></li>`)
          .join("") +
        '<li><button type="button" class="ios-app ios-app--hot ios-hot" data-act="ios-next"><span class="ios-app__ico ios-app__ico--mark">' +
        logoMark(26) +
        "</span><span><b>DougBot</b><small>Widgets</small></span>" +
        icon("right") +
        "</button></li>" +
        ["Relógio", "Lembretes"]
          .map((n) => `<li class="ios-app"><span class="ios-app__ico" aria-hidden="true"></span><span>${n}</span></li>`)
          .join("") +
        "</ul></div>";
    } else if (step === 4 || step === 5) {
      inner =
        '<div class="ios-picker"><div class="ios-picker__head"><span class="ios-picker__title">Widgets</span><span class="ios-picker__app">' +
        logoMark(18) +
        "DougBot</span></div>" +
        '<div class="ios-wcard"><div class="ios-wcard__preview">' +
        renderW(w, { size: "p", interactive: false }) +
        "</div>" +
        '<div class="ios-wcard__txt"><b>Widgets</b><span>Peça ao DougBot para criar um.</span><span>Widget: ' +
        esc(w.name) +
        "</span></div></div>" +
        (step === 4
          ? '<button type="button" class="dw-btn dw-btn--primary dw-btn--block ios-hotbtn" data-act="ios-next">' +
            icon("right") +
            "Deslizar → Widgets</button>"
          : '<button type="button" class="dw-btn dw-btn--primary dw-btn--block ios-hotbtn" data-act="ios-next">Adicionar Widget</button>') +
        "</div>";
    } else if (step === 6) {
      inner =
        '<div class="ios-dim">' +
        iosHomeBg(w) +
        "</div>" +
        '<div class="ios-sheet" role="group" aria-label="Folha do widget escolhido">' +
        '<div class="ios-sheet__head"><button type="button" class="iconbtn" data-act="ios-prev" aria-label="Voltar um passo">' +
        icon("x") +
        '</button><b>Widgets</b><span class="iconbtn" aria-hidden="true"></span></div>' +
        '<div class="ios-sheet__app">' +
        logoMark(30) +
        "<div><b>DougBot</b><span>Peça ao DougBot para criar um.</span></div></div>" +
        '<div class="ios-sheet__row"><span>Widget</span><b>' +
        esc(w.name) +
        "</b></div>" +
        '<button type="button" class="dw-btn dw-btn--primary dw-btn--block ios-hotbtn" data-act="ios-next">Escolher</button>' +
        "</div>";
    } else {
      inner =
        phoneStatusHTML() +
        '<div class="homescreen"><div class="iosmini__w">' +
        renderW(w, { size: "p", interactive: false }) +
        "</div>" +
        '<p class="ahome__cap" aria-hidden="true">DougBot</p>' +
        '<span class="ios-added" role="status">' +
        icon("check") +
        "Adicionado à Tela de Início</span>" +
        '<div class="appgrid" aria-hidden="true"><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span></div></div>' +
        '<div class="dock" aria-hidden="true"><span class="dock__tile dock__tile--logo">' +
        logoMark(22) +
        '</span><span class="dock__tile"></span><span class="dock__tile"></span><span class="dock__tile"></span></div>';
    }
    return (
      '<div class="phone phone--ios iosguide" data-ios-step="' +
      step +
      '"><div class="phone__screen ' +
      wp +
      '">' +
      inner +
      "</div></div>"
    );
  }

  function viewIos(id) {
    const w = widgetById(id);
    if (!w) return null;
    const step = Math.max(0, Math.min(IOS_STEPS.length - 1, store.ios.step || 0));
    const s = IOS_STEPS[step];
    const total = IOS_STEPS.length;
    const desc = s.desc.replace("{nome}", w.name);
    return (
      '<div class="page ios-page">' +
      '<div class="ed-crumb"><a class="link-inline" href="#/widget/' +
      esc(w.id) +
      '">' +
      icon("back") +
      'Voltar ao widget</a><span class="eyebrow">iPhone · referência do app (débito)</span></div>' +
      '<div class="pagehead"><div><h1 class="h1">Adicionar ao iPhone</h1><p class="lede lede-chips"><span class="chip">' +
      icon("phone") +
      'iPhone · exemplo</span><span class="chip chip--ghost">' +
      icon("info") +
      'App · referência (débito)</span><span class="chip chip--ghost">' +
      icon("check") +
      "8 passos</span></p></div></div>" +
      '<div class="iosgrid">' +
      '<section class="iphonecol" aria-label="iPhone de exemplo">' +
      '<div class="phonecol__cap"><span class="chip">' +
      icon("phone") +
      'iPhone · exemplo</span><span class="chip chip--ghost">App · referência</span></div>' +
      iosPhoneHTML(w, step) +
      '<p class="chip chip--ghost atalhos-status">' +
      icon("phone") +
      "Passo " +
      (step + 1) +
      " de " +
      total +
      "</p>" +
      "</section>" +
      '<div class="iossteps">' +
      '<div class="ed-panel">' +
      '<p class="eyebrow">Passo ' +
      (step + 1) +
      " de " +
      total +
      "</p>" +
      '<h2 class="h3" style="margin-top:4px">' +
      esc(s.title) +
      "</h2>" +
      '<p class="scard__body" style="margin-top:8px">' +
      esc(desc) +
      "</p>" +
      '<div class="iossteps__actions">' +
      '<button type="button" class="dw-btn dw-btn--outline" data-act="ios-prev"' +
      (step === 0 ? " disabled" : "") +
      ">" +
      icon("back") +
      "Anterior</button>" +
      (step < total - 1
        ? '<button type="button" class="dw-btn dw-btn--primary" data-act="ios-next">' +
          icon("right") +
          "Próximo passo</button>"
        : '<a class="dw-btn dw-btn--primary" href="#/widget/' +
          esc(w.id) +
          '">' +
          icon("check") +
          "Voltar ao widget</a>") +
      "</div>" +
      "</div>" +
      '<ol class="ioslist">' +
      IOS_STEPS.map(
        (st, i) =>
          '<li class="ioslist__item' +
          (i === step ? " is-current" : i < step ? " is-done" : "") +
          '"><span class="ioslist__num">' +
          (i < step ? icon("check") : i + 1) +
          "</span><span>" +
          esc(st.title) +
          "</span></li>",
      ).join("") +
      "</ol>" +
      '<button type="button" class="dw-btn dw-btn--ghost" data-act="ios-reset">' +
      icon("refresh") +
      "Recomeçar do passo 1</button>" +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  // ---------- modais (limite, apagar, digitação) ----------
  function modalHTML() {
    if (!store.modal) return "";
    const m = store.modal;
    if (m.type === "confirm_action") {
      return (
        '<dialog class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1">' +
        '<div class="modal__head"><span class="chip chip--warn">' +
        icon("shield") +
        'Confirmar ação</span><button type="button" class="iconbtn" data-act="close-modal" aria-label="Fechar">' +
        icon("x") +
        "</button></div>" +
        '<h2 class="h3" id="modal-title" tabindex="-1" autofocus>' +
        esc(m.message || "Confirmar esta ação?") +
        "</h2>" +
        '<p class="modal__note">A ação só roda depois deste segundo toque e fica registrada na auditoria.</p>' +
        '<div class="modal__actions"><button type="button" class="dw-btn dw-btn--outline" data-act="close-modal">Cancelar</button><button type="button" class="dw-btn dw-btn--primary" data-act="confirm-action" data-id="' +
        esc(m.id) +
        '" data-key="' +
        esc(m.actionKey) +
        '">' +
        icon("check") +
        "Confirmar</button></div>" +
        "</dialog>"
      );
    }
    if (m.type === "limit") {
      const rows = store.widgets
        .map(
          (w) =>
            '<li class="modal__row"><span class="modal__rowname">' +
            esc(w.name) +
            '<span class="micro">v' +
            w.rev +
            " · " +
            (w.kind === "live" ? "dados ao vivo" : "estado local") +
            '</span></span><button type="button" class="dw-btn dw-btn--danger dw-btn--sm" data-act="ask-delete" data-id="' +
            esc(w.id) +
            '">Apagar</button></li>',
        )
        .join("");
      return (
        '<dialog class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1">' +
        '<div class="modal__head"><span class="chip chip--warn">' +
        icon("layers") +
        'Limite de 5 widgets</span><button type="button" class="iconbtn" data-act="close-modal" aria-label="Fechar">' +
        icon("x") +
        "</button></div>" +
        '<h2 class="h2" id="modal-title" tabindex="-1" autofocus>Você chegou ao limite de 5 widgets</h2>' +
        '<div class="chiprow modal__chips"><span class="chip">' +
        icon("trash") +
        'Apague um</span><span class="chip chip--ghost">' +
        icon("layers") +
        'Estado e versões somem</span><span class="chip chip--ghost">' +
        icon("refresh") +
        'Rotina para</span><span class="chip chip--ghost">' +
        icon("clock") +
        "Nada pela metade</span></div>" +
        '<ul class="modal__list">' +
        rows +
        "</ul>" +
        '<div class="modal__actions"><button type="button" class="dw-btn dw-btn--outline" data-act="close-modal">Fechar</button></div>' +
        "</dialog>"
      );
    }
    if (m.type === "delete") {
      const w = store.widgets.filter((x) => x.id === m.id)[0];
      if (!w) return "";
      return (
        '<dialog class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1">' +
        '<div class="modal__head"><h2 class="h2" id="modal-title" tabindex="-1" autofocus>Apagar “' +
        esc(w.name) +
        '”?</h2><button type="button" class="iconbtn" data-act="close-modal" aria-label="Fechar">' +
        icon("x") +
        "</button></div>" +
        '<p class="modal__body">Todas as versões, os dados salvos e a rotina deste widget serão apagados. Essa ação é permanente.</p>' +
        '<div class="modal__actions"><button type="button" class="dw-btn dw-btn--outline" data-act="close-modal">Cancelar</button><button type="button" class="dw-btn dw-btn--danger" data-act="delete-widget" data-id="' +
        esc(w.id) +
        '">' +
        icon("trash") +
        "Apagar widget</button></div>" +
        "</dialog>"
      );
    }
    if (m.type === "typing") {
      const tw = widgetById(m.id);
      if (!tw) return "";
      return (
        '<dialog class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1">' +
        '<div class="modal__head"><span class="chip chip--ghost">' +
        icon("pencil") +
        'Digitar no widget</span><button type="button" class="iconbtn" data-act="close-modal" aria-label="Fechar">' +
        icon("x") +
        "</button></div>" +
        '<div class="chiprow modal__chips"><span class="chip">' +
        icon("pencil") +
        'Itens por corredor</span><span class="chip chip--ghost">' +
        icon("lock") +
        "Só você vê</span></div>" +
        '<h2 class="h2" id="modal-title" tabindex="-1" autofocus>Adicionar itens ao ' +
        esc(tw.name) +
        "</h2>" +
        '<p class="modal__body">Separe por vírgula. Ex.: Tomate, queijo, pão.</p>' +
        '<form data-typing-form data-id="' +
        esc(tw.id) +
        '">' +
        '<label class="field__label" for="typing-input">Itens</label>' +
        '<input class="inp" id="typing-input" type="text" placeholder="Tomate, queijo, pão" autocomplete="off">' +
        '<p class="field__help" style="margin-top:6px">' +
        icon("lock") +
        " Só você vê este texto; ele fica na sua conta DougBot.</p>" +
        '<div class="modal__actions"><button type="button" class="dw-btn dw-btn--outline" data-act="close-modal">Cancelar</button><button type="submit" class="dw-btn dw-btn--primary">' +
        icon("send") +
        "Enviar</button></div>" +
        "</form>" +
        "</dialog>"
      );
    }
    return "";
  }

  // ---------- Meus widgets ----------
  function wcardHTML(w) {
    const live = w.kind === "live";
    const perm = w.pending ? "pending" : currentPerm(w);
    const kindChip = live
      ? '<span class="chip">' +
        icon("globe") +
        "Ao vivo</span>" +
        (w.connector ? `<span class="chip chip--ghost">${icon("link")}${esc(w.connector.app)}</span>` : "")
      : `<span class="chip">${icon("wifi")}Funciona sem internet</span>`;
    let permChip = "";
    if (perm === "pending") permChip = `<span class="chip chip--warn">${icon("lock")}Aguardando permissão</span>`;
    else if (perm === "refused") permChip = `<span class="chip">${icon("lock")}Sem permissão</span>`;
    else if (perm === "revoked") permChip = `<span class="chip">${icon("lock")}Permissão revogada</span>`;
    else if (w.permissionRequired) permChip = `<span class="chip chip--ok">${icon("check")}Permissão concedida</span>`;
    const failInfo = failureInfo(w);
    const failChip =
      failInfo && !(permChip && (failInfo.action === "permission" || w.failureCode === "permission"))
        ? `<span class="chip chip--warn">${icon("alert")}${esc(failInfo.title)}</span>`
        : "";
    const dwCard = desktopBridge() ? desktopWidgetFor(w.id) : null;
    const busyCard = !!HW.desktopBusy[w.id];
    let desktopActions = "";
    if (desktopBridge()) {
      if (dwCard) {
        desktopActions =
          '<button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="dw-toggle" data-id="' +
          esc(w.id) +
          '" data-active="' +
          (dwCard.active ? "1" : "0") +
          '"' +
          (busyCard ? " disabled" : "") +
          ">" +
          icon(dwCard.active ? "pause" : "play") +
          (dwCard.active ? "Desativar" : "Ativar") +
          "</button>" +
          '<button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="dw-remove" data-id="' +
          esc(w.id) +
          '"' +
          (busyCard ? " disabled" : "") +
          ">" +
          icon("x") +
          "Remover da área de trabalho</button>";
      } else {
        desktopActions =
          '<button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="dw-add" data-id="' +
          esc(w.id) +
          '"' +
          (busyCard ? " disabled" : "") +
          ">" +
          icon("monitor") +
          (busyCard ? "Adicionando…" : "Adicionar à área de trabalho") +
          "</button>";
      }
    }
    const deleteAction = desktopBridge()
      ? '<button type="button" class="dw-btn dw-btn--danger dw-btn--sm" data-act="ask-delete" data-id="' +
        esc(w.id) +
        '">' +
        icon("trash") +
        "Apagar de vez</button>"
      : '<button type="button" class="iconbtn iconbtn--danger" data-act="ask-delete" data-id="' +
        esc(w.id) +
        '" aria-label="Apagar ' +
        esc(w.name) +
        '">' +
        icon("trash") +
        "</button>";
    return (
      '<article class="wcard wcard--r4" aria-labelledby="wn-' +
      esc(w.id) +
      '">' +
      '<div class="wcard__preview"><div class="wcard__stage">' +
      wSlot(w, "p", { interactive: true }) +
      "</div></div>" +
      '<div class="wcard__body">' +
      '<div class="wcard__top"><h3 class="h3" id="wn-' +
      esc(w.id) +
      '">' +
      esc(w.name) +
      "</h3>" +
      (desktopBridge() && dwCard
        ? '<span class="chip chip--ok">' +
          icon("monitor") +
          (dwCard.active ? "Na área de trabalho" : "Desativado no desktop") +
          "</span>"
        : w.example
          ? `<span class="chip chip--ghost">${icon("info")}Exemplo</span>`
          : "") +
      "</div>" +
      '<div class="wcard__chips">' +
      kindChip +
      permChip +
      failChip +
      `<span class="chip">${icon("layers")}Versão ${w.rev}</span></div></div>` +
      `<div class="wcard__actions">
        <a class="dw-btn dw-btn--outline" href="#/widget/${esc(w.id)}">${icon("eye")}Abrir widget</a>
        <a class="dw-btn dw-btn--outline" href="#/editor/${esc(w.id)}">${icon("pencil")}Editar</a>
        ${deleteAction}
      </div>` +
      (desktopActions || w.permissionRequired || w.pending || (isMobile() && convForWidget(w.id))
        ? `<div class="wcard__settings">
        ${w.permissionRequired || w.pending ? `<button type="button" class="dw-btn dw-btn--outline" data-act="open-perms" data-id="${esc(w.id)}">${icon("shield")}Permissões</button>` : ""}
        ${isMobile() && convForWidget(w.id) ? `<button type="button" class="dw-btn dw-btn--outline" data-act="open-conv" data-id="${esc(convForWidget(w.id).id)}">${icon("chat")}Conversa</button>` : ""}
        ${desktopActions}</div>`
        : "") +
      "</article>"
    );
  }
  function viewWidgets() {
    const ws = store.widgets;
    if (!ws.length) {
      panel.dataset.layout = "chat";
      return chatWorkspaceHTML(seedConvs().novo, { withPanel: false });
    }
    return `<div class="page"><div class="wlist">${ws.map(wcardHTML).join("")}</div></div>`;
  }

  // ---------- Ajustes > Widgets (modelos prontos) ----------
  function viewAjustes() {
    const cards = TEMPLATES.map((t, ti) => {
      const seed = BUILDERS[t.id]();
      const live = seed.kind === "live";
      const prev = deep(seed);
      prev.connector = null;
      return (
        '<article class="tplcard tplcard--r4"><div class="tplcard__prev">' +
        renderW(prev, { size: "p", interactive: false }) +
        "</div>" +
        '<div class="tplcard__head"><span class="tplcard__ico">' +
        icon(t.icon) +
        '</span><h3 class="h3">' +
        esc(t.name) +
        "</h3></div>" +
        '<div class="chiprow">' +
        (live
          ? '<span class="chip">' +
            icon("globe") +
            'Ao vivo</span><span class="chip chip--ghost">' +
            icon("link") +
            esc(seed.connector.app) +
            "</span>"
          : `<span class="chip">${icon("wifi")}Offline</span>`) +
        '<span class="chip chip--ghost">' +
        icon("info") +
        "Exemplo</span></div>" +
        '<button type="button" class="dw-btn dw-btn--outline dw-btn--block" data-act="use-template" data-tpl="' +
        t.id +
        '"' +
        (ti === 0 ? " data-focus-list" : "") +
        ">" +
        icon("plus") +
        "Usar modelo</button>" +
        "</article>"
      );
    }).join("");
    return `<div class="page"><div class="tplgrid tplgrid--r4">${cards}</div></div>`;
  }

  // ---------- Folha Permitir (completa + conector em segundo plano) ----------
  function permitBackHash() {
    if (store.permitReturn && store.permitReturn.indexOf("#/permitir") !== 0) return store.permitReturn;
    return store.permitWidgetId ? `#/widget/${encodeURIComponent(store.permitWidgetId)}` : "#/widgets";
  }
  function permitOverlayHTML(q) {
    const w = activePermitWidget();
    const spec = w.pending?.spec ?? w.spec;
    const c = spec?.connector;
    const manifest = w.pending?.manifest ?? w.manifest ?? spec?.manifest;
    const uses = manifest?.uses ?? [];
    const granted = !w.pending && currentPerm(w) === "granted";
    const title = granted ? "Permissão concedida" : w.pending ? "Revisar novos acessos" : "Permissão do widget";
    const items = [];
    function row(name, label, detail) {
      items.push(
        `<div class="perm-row"><span class="perm-row__ico">${icon(name)}</span><div class="perm-row__txt"><b>${esc(label)}</b><span>${esc(detail)}</span></div></div>`,
      );
    }
    const connectors = new Map();
    if (c) connectors.set(c.id, c.scope);
    for (const use of uses) {
      if (use.connectorId && connectors.get(use.connectorId) !== "read_write")
        connectors.set(use.connectorId, use.scope);
    }
    for (const [id, scope] of connectors) {
      const name = id === c?.id ? c.app || id : id;
      row("link", name, scope === "read_write" ? "Ler e alterar" : "Só leitura");
    }
    const hosts = new Set([...(c?.hosts ?? []), ...uses.map((u) => u.host).filter(Boolean)]);
    if (hosts.size) row("globe", "Sites que ele acessa", [...hosts].join(" · "));
    if (manifest?.ai) row("sparkle", "Uso de IA", `Até ${w.questionLimit} perguntas por dia sobre este widget.`);
    if (manifest?.actions?.length) row("shield", "Ações", manifest.actions.join(" · "));
    if (q.bg === "1" || c?.bgTitle)
      row("clock", "Permissão em segundo plano", "O widget pode atualizar os dados mesmo com o DougBot fechado.");
    const actions = granted
      ? '<button type="button" class="dw-btn dw-btn--outline" data-act="permit-revoke">Revogar permissão</button>'
      : `<button type="button" class="dw-btn dw-btn--primary" data-act="permit-allow">${icon("shield")}Permitir</button>
       <button type="button" class="dw-btn dw-btn--outline" data-act="permit-refuse">Recusar</button>`;
    return `<dialog class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title" tabindex="-1">
        <div class="sheet__head"><span class="sheet__icon">${logoMark(24)}</span>
        <div><span class="eyebrow">${title}</span><h2 class="sheet__title" id="sheet-title" tabindex="-1" autofocus>${esc(w.name)}</h2></div>
        <button type="button" class="iconbtn" data-act="permit-close" aria-label="Fechar">${icon("x")}</button></div>
        ${w.example ? '<div class="sheet__chips"><span class="chip">Exemplo</span></div>' : ""}
        <div class="perm-list">${items.join("")}</div>
        <p class="sheet__note">${icon("info")}O que você digita no widget fica guardado na sua conta DougBot e sincroniza entre aparelhos.</p>
        <div class="sheet__actions sheet__actions--row">${actions}</div>
    </dialog>`;
  }

  // ---------- editor ----------
  function blankDraft() {
    return {
      id: null,
      name: "",
      icon: "widgets",
      kind: "local",
      rev: 0,
      schedule: null,
      status: "draft",
      connector: null,
      stateFields: [],
      state: {},
      data: null,
      blocks: [],
      history: [],
    };
  }

  function ensureEditor(id) {
    if (store.editor.id === id && store.editor.draft) {
      // Refresh counters when returning from the live widget without losing edits.
      const current = widgetById(id);
      if (current) {
        const draft = store.editor.draft;
        if (!store.editor.dirty && draft.rev !== current.rev) store.editor.draft = deep(current);
        else {
          draft.state = { ...draft.state, ...deep(current.state) };
          hydrateTemplate(draft);
        }
      }
      return;
    }
    if (id === "novo") {
      store.editor = {
        id: "novo",
        draft: blankDraft(),
        sel: null,
        size: store.editor.size || "m",
        ptheme: store.editor.ptheme || "light",
        dirty: false,
        saving: false,
        error: "",
        seq: 0,
      };
      return;
    }
    const w = store.widgets.filter((x) => x.id === id)[0];
    if (!w) {
      location.hash = "#/chat";
      return;
    }
    store.editor = {
      id: id,
      draft: deep(w),
      sel: w.blocks.length ? w.blocks[0].id : null,
      size: store.editor.size || "m",
      ptheme: store.editor.ptheme || "light",
      dirty: false,
      saving: false,
      error: "",
      seq: w.blocks.length + 20,
    };
  }

  function blkRow(b, i, d) {
    const sel = store.editor.sel === b.id;
    return (
      '<li class="blk' +
      (sel ? " is-sel" : "") +
      '" draggable="true" data-block="' +
      b.id +
      '" data-idx="' +
      i +
      '">' +
      '<span class="blk__handle" title="Arraste para reordenar" aria-hidden="true">' +
      icon("drag") +
      "</span>" +
      '<button type="button" class="blk__main" data-act="select-block" data-id="' +
      b.id +
      '" aria-pressed="' +
      sel +
      '">' +
      '<span class="blk__ico">' +
      icon(blockIcon(b)) +
      "</span>" +
      '<span class="blk__txt"><span class="blk__name">' +
      esc(blockName(b)) +
      '</span><span class="blk__sub">' +
      esc(blockSummary(b, d)) +
      "</span></span>" +
      "</button>" +
      '<span class="blk__actions">' +
      '<button type="button" class="iconbtn iconbtn--sm" data-act="move-up" data-id="' +
      b.id +
      '" aria-label="Mover ' +
      esc(blockName(b)) +
      ' para cima"' +
      (i === 0 ? " disabled" : "") +
      ">" +
      icon("up") +
      "</button>" +
      '<button type="button" class="iconbtn iconbtn--sm" data-act="move-down" data-id="' +
      b.id +
      '" aria-label="Mover ' +
      esc(blockName(b)) +
      ' para baixo"' +
      (i === d.blocks.length - 1 ? " disabled" : "") +
      ">" +
      icon("down") +
      "</button>" +
      '<button type="button" class="iconbtn iconbtn--sm iconbtn--danger" data-act="remove-block" data-id="' +
      b.id +
      '" aria-label="Remover ' +
      esc(blockName(b)) +
      '">' +
      icon("trash") +
      "</button>" +
      "</span>" +
      "</li>"
    );
  }

  function fieldSelect(label, bprop, val, options, id) {
    return (
      '<div class="field"><label class="field__label" for="' +
      id +
      '">' +
      label +
      '</label><span class="field-select"><select class="inp" id="' +
      id +
      '" data-bprop="' +
      bprop +
      '">' +
      options
        .map(
          (o) =>
            '<option value="' +
            esc(o[0]) +
            '"' +
            (String(val) === String(o[0]) ? " selected" : "") +
            ">" +
            esc(o[1]) +
            "</option>",
        )
        .join("") +
      `</select>${icon("down")}</span></div>`
    );
  }

  function blockProps(b, d) {
    let f = "";
    if (b.type === "text") {
      f +=
        '<div class="field"><label class="field__label" for="p-text">Texto</label><input class="inp" id="p-text" type="text" maxlength="160" data-bprop="text" value="' +
        esc(b.text || "") +
        '"></div>';
      f += fieldSelect(
        "Estilo",
        "style",
        b.style || "body",
        [
          ["title", "Título"],
          ["body", "Corpo"],
          ["meta", "Meta"],
        ],
        "p-style",
      );
      if (b.bindText) f += `<p class="field__help">Vem dos dados ao vivo (${esc(b.bindText)}).</p>`;
    } else if (b.type === "number") {
      f +=
        '<div class="field"><label class="field__label" for="p-label">Rótulo</label><input class="inp" id="p-label" type="text" maxlength="40" data-bprop="label" value="' +
        esc(b.label || "") +
        '"></div>';
      if (b.compute === "countdown")
        f += '<p class="field__help">Contagem nativa: calculada sozinha, sem gastar atualização.</p>';
      else
        f +=
          '<div class="field"><label class="field__label" for="p-value">Valor</label><input class="inp" id="p-value" type="number" inputmode="numeric" data-bprop="value" value="' +
          esc(b.value != null ? b.value : 0) +
          '"></div>';
    } else if (b.type === "list") {
      f +=
        '<div class="field"><label class="field__label" for="p-label">Rótulo</label><input class="inp" id="p-label" type="text" maxlength="40" data-bprop="label" value="' +
        esc(b.label || "") +
        '"></div>';
      f +=
        '<p class="field__help">' +
        (b.bindItems ? "Linhas dos dados ao vivo da planilha." : "Itens de exemplo.") +
        "</p>";
    } else if (b.type === "button") {
      f +=
        '<div class="field"><label class="field__label" for="p-label">Rótulo</label><input class="inp" id="p-label" type="text" maxlength="40" data-bprop="label" value="' +
        esc(b.label || "") +
        '"></div>';
      f += fieldSelect(
        "Ação",
        "action",
        b.action || "ask",
        [
          ["ask", "Perguntar à IA (precisa de internet)"],
          ["open_url", "Abrir link aprovado"],
          ["write", "Alterar dados do app conectado"],
          ["state", "Alterar estado local"],
          ["reset", "Zerar contadores"],
        ],
        "p-action",
      );
      if (b.action === "open_url") f += '<p class="field__help">Só hosts aprovados na folha Permitir.</p>';
      if (b.action === "write") f += '<p class="field__help">Exige permissão “ler e alterar” e confirmação.</p>';
    } else if (b.type === "counter" || b.type === "check") {
      f +=
        '<div class="field"><label class="field__label" for="p-label">Rótulo</label><input class="inp" id="p-label" type="text" maxlength="40" data-bprop="label" value="' +
        esc(b.label || "") +
        '"></div>';
      const kind = b.type === "counter" ? "counter" : "bool";
      const opts = d.stateFields.filter((x) => x.kind === kind).map((x) => [x.key, fieldLabel(x.key, d)]);
      if (opts.length) f += fieldSelect("Campo de estado", "key", b.key, opts, "p-key");
    } else if (b.type === "progress") {
      f +=
        '<div class="field"><label class="field__label" for="p-label">Rótulo</label><input class="inp" id="p-label" type="text" maxlength="40" data-bprop="label" value="' +
        esc(b.label || "") +
        '"></div>';
      const bopts = [];
      const bools = d.stateFields.filter((x) => x.kind === "bool");
      if (bools.length) bopts.push(["__checks", `Checks marcados (${bools.length})`]);
      d.stateFields
        .filter((x) => x.kind === "counter")
        .forEach((x) => {
          bopts.push([x.key, `Contador: ${fieldLabel(x.key, d)} (máx. 5)`]);
        });
      const cur = b.bindChecks ? "__checks" : b.key || bopts[0]?.[0] || "";
      if (bopts.length) f += fieldSelect("Medir", "measure", cur, bopts, "p-measure");
    }
    return f;
  }

  function fieldLabel(key, d) {
    const field = d.stateFields.find((x) => x.key === key);
    if (field?.label) return field.label;
    const fromBlock = (d.blocks || []).filter((b) => b.key === key)[0];
    if (fromBlock?.label) return fromBlock.label;
    const names = {
      wins: "Nosso time",
      losses: "Outro time",
      agua: "Beber água",
      goal: "Meta",
      habits: "Hábitos",
      caminhada: "Caminhar 20 min",
      leitura: "Ler 10 páginas",
      contador: "Contador",
      check: "Check",
    };
    return names[key] || key;
  }

  function versionsHTML(d) {
    const hist = (d.history || [])
      .slice()
      .sort((a, b) => b.rev - a.rev)
      .slice(0, 4);
    if (!hist.length) return '<p class="field__help">A primeira versão é a v1.</p>';
    return (
      '<ul class="versions">' +
      hist
        .map((h) => {
          const cur = h.rev === d.rev;
          return (
            '<li class="version"><span class="chip' +
            (cur ? " chip--ok" : "") +
            '">' +
            (cur ? icon("check") : "") +
            "v" +
            h.rev +
            (cur ? " atual" : "") +
            '</span><span class="version__txt">' +
            esc(h.note || "Salva no editor") +
            " · " +
            esc(h.at || "exemplo") +
            "</span></li>"
          );
        })
        .join("") +
      '</ul><p class="field__help">Até 20 versões. Salvar não muda o estado.</p>'
    );
  }

  function propsHTML() {
    const ed = store.editor,
      d = ed.draft;
    const sel = d.blocks.filter((b) => b.id === ed.sel)[0];
    const fields = sel ? blockProps(sel, d) : '<p class="field__help">Selecione um bloco para editar.</p>';
    const sf = d.stateFields.length
      ? '<ul class="statechips">' +
        d.stateFields
          .map(
            (x) =>
              '<li class="statechip"><span class="chip chip--ghost">' +
              kindLabel(x.kind) +
              '</span><span class="statechip__name">' +
              esc(fieldLabel(x.key, d)) +
              "</span></li>",
          )
          .join("") +
        "</ul>"
      : '<p class="field__help">Blocos de contador, check e progresso criam campos automaticamente.</p>';
    return (
      '<section class="ed-panel ed-props" aria-labelledby="pr-h">' +
      '<div class="ed-panel__head"><h2 class="h3" id="pr-h">Propriedades</h2></div>' +
      '<div class="field"><label class="field__label" for="f-name">Nome do widget</label>' +
      '<input class="inp' +
      (ed.error ? " inp--err" : "") +
      '" id="f-name" type="text" maxlength="40" value="' +
      esc(d.name) +
      '" placeholder="Ex.: Placar do jogo" data-prop="name" autocomplete="off"' +
      (ed.error ? ' aria-invalid="true" aria-describedby="f-name-err"' : "") +
      ">" +
      (ed.error
        ? `<span class="field__error" id="f-name-err">${esc(ed.error)}</span>`
        : '<span class="field__help">Aparece na lista e na Tela de Início.</span>') +
      "</div>" +
      (sel ? `<div class="props-sec"><h3 class="props-h">${esc(blockName(sel))} selecionado</h3>${fields}</div>` : "") +
      '<div class="props-sec"><h3 class="props-h">Campos de estado</h3>' +
      sf +
      "</div>" +
      (d.kind === "live" && d.connector
        ? '<div class="note-box">' +
          icon("globe") +
          "<p><b>Dados ao vivo.</b> Conector: " +
          esc(d.connector.app) +
          " · " +
          esc(d.connector.scope) +
          ". Hosts: " +
          esc(d.connector.hosts.join(", ")) +
          ".</p></div>"
        : "") +
      '<div class="props-sec"><h3 class="props-h">Versões</h3>' +
      versionsHTML(d) +
      "</div>" +
      "</section>"
    );
  }

  function viewEditor() {
    const ed = store.editor,
      d = ed.draft;
    const isNew = ed.id === "novo";
    const title =
      '<div class="ed-titleline"><h1 class="h1">' +
      esc(d.name || (isNew ? "Novo widget" : "Widget")) +
      "</h1>" +
      "</div>";
    const actions =
      '<div class="ed-actions">' +
      (d.id
        ? `<a class="dw-btn dw-btn--ghost" aria-label="Ver widget" href="#/widget/${d.id}">${icon("eye")}<span>Ver widget</span></a>`
        : "") +
      '<button type="button" class="dw-btn dw-btn--primary" data-act="save"' +
      (ed.saving ? " disabled" : "") +
      ">" +
      (ed.saving ? `${icon("spin", "spin")}Salvando…` : `${icon("save")}Salvar nova versão`) +
      "</button>" +
      "</div>";
    const head = `<div class="pagehead pagehead--editor"><div class="ed-headmain">${title}</div>${actions}</div>`;

    const pal =
      '<section class="ed-panel ed-palette" aria-labelledby="pal-h">' +
      '<div class="ed-panel__head"><h2 class="h3" id="pal-h">Blocos</h2><span class="micro">Toque para adicionar</span></div>' +
      '<div class="pal-list">' +
      PALETTE.map(
        (p) =>
          '<button type="button" class="pal-btn" data-act="add-block" data-type="' +
          p.type +
          '"' +
          (d.blocks.length >= 8 ? " disabled" : "") +
          ">" +
          '<span class="pal-btn__ico">' +
          icon(p.icon) +
          "</span>" +
          '<span class="pal-btn__txt"><span class="pal-btn__name">' +
          p.name +
          '</span><span class="pal-btn__sub">' +
          p.sub +
          "</span></span>" +
          '<span class="pal-btn__plus">' +
          icon("plus") +
          "</span></button>",
      ).join("") +
      "</div>" +
      (d.blocks.length >= 8 ? '<p class="field__help ed-footnote">Use até 8 blocos.</p>' : "") +
      '<div class="ed-panel__foot"><details class="fold fold--plain"><summary>' +
      icon("info") +
      "O que vem do chat" +
      icon("down", "fold__chev") +
      '</summary><div class="fold__body"><p>' +
      (d.kind === "live"
        ? "Use o chat para alterar o conector e a rotina."
        : "Escolha um modelo para usar dados de um app conectado.") +
      "</p></div></details></div>" +
      "</section>";

    const segSize = ["p", "m", "g"]
      .map(
        (v) =>
          '<button type="button" class="seg__btn" role="radio" aria-checked="' +
          (ed.size === v) +
          '" data-act="set-size" data-v="' +
          v +
          '">' +
          v.toUpperCase() +
          "</button>",
      )
      .join("");
    const segTheme = ["light", "dark"]
      .map(
        (v) =>
          '<button type="button" class="seg__btn" role="radio" aria-checked="' +
          (ed.ptheme === v) +
          '" data-act="set-ptheme" data-v="' +
          v +
          '">' +
          (v === "light" ? "Claro" : "Escuro") +
          "</button>",
      )
      .join("");
    const preview = renderWidget(d, { size: ed.size, theme: ed.ptheme, interactive: false });
    const blklist = d.blocks.length
      ? `<ul class="blklist" id="blklist">${d.blocks.map((b, i) => blkRow(b, i, d)).join("")}</ul>`
      : `<div class="blkempty">${icon("list")}<p>Adicione um bloco da paleta.</p></div>`;

    const canvas =
      '<div class="ed-canvascol">' +
      '<section class="ed-panel ed-stagepanel" aria-label="Prévia do widget">' +
      '<div class="ed-toolbar">' +
      '<div class="ed-toolbar__group"><span class="toolbar-label" id="sz-l">Tamanho</span><div class="seg" role="radiogroup" aria-labelledby="sz-l">' +
      segSize +
      "</div></div>" +
      '<div class="ed-toolbar__group"><span class="toolbar-label" id="th-l">Tema da prévia</span><div class="seg" role="radiogroup" aria-labelledby="th-l">' +
      segTheme +
      "</div></div>" +
      "</div>" +
      '<div class="preview-stage preview-stage--' +
      ed.size +
      '">' +
      preview +
      "</div>" +
      '<p class="preview-meta">' +
      icon("eye") +
      "Prévia ao vivo · " +
      ed.size.toUpperCase() +
      " · tema " +
      (ed.ptheme === "light" ? "claro" : "escuro") +
      "</p>" +
      "</section>" +
      '<section class="ed-panel ed-blockspanel" aria-labelledby="bl-h">' +
      '<div class="ed-panel__head"><h2 class="h3" id="bl-h">Blocos do widget</h2><span class="micro ed-hint--desktop">' +
      icon("drag") +
      ' Arraste ou use as setas</span><span class="micro ed-hint--touch">' +
      icon("up") +
      icon("down") +
      " Setas</span></div>" +
      blklist +
      "</section>" +
      "</div>";

    const savebar =
      '<div class="ed-savebar"><span class="ed-savebar__msg">' +
      (ed.dirty ? "Alterações não salvas" : d.id ? `Versão ${d.rev}` : "Rascunho") +
      "</span>" +
      '<button type="button" class="dw-btn dw-btn--primary" data-act="save"' +
      (ed.saving ? " disabled" : "") +
      ">" +
      (ed.saving ? `${icon("spin", "spin")}Salvando…` : `${icon("save")}Salvar`) +
      "</button></div>";

    return `<div class="ed-scroll">${head}<div class="ed-grid">${canvas}${pal}${propsHTML()}</div></div>${savebar}`;
  }

  function updatePreview() {
    const ed = store.editor,
      d = ed.draft;
    if (!d) return;
    const stage = $(".preview-stage");
    if (stage) {
      stage.className = `preview-stage preview-stage--${ed.size}`;
      stage.innerHTML = renderWidget(d, { size: ed.size, theme: ed.ptheme, interactive: false });
    }
    const saveStatus = $(".ed-savebar__msg");
    if (saveStatus && ed.dirty) saveStatus.textContent = localized("Alterações não salvas");
    const h1 = $(".ed-titleline .h1");
    if (h1) h1.textContent = d.name || (ed.id === "novo" ? "Novo widget" : "Widget");
    const sel = d.blocks.filter((b) => b.id === ed.sel)[0];
    if (sel) {
      const row = $(`.blk[data-block="${sel.id}"] .blk__sub`);
      if (row) row.textContent = blockSummary(sel, d);
    }
  }

  async function saveEditor() {
    const ed = store.editor,
      d = ed.draft;
    if (!d || ed.saving) return;
    if (!d.name?.trim()) {
      ed.error = "Dê um nome ao widget.";
      render();
      const f = $("#f-name");
      if (f) f.focus();
      return;
    }
    ed.error = "";
    const isNew = !d.id;
    if (isNew && store.widgets.length >= 5) {
      store.modal = { type: "limit", action: "save", focusReturn: store.lastActSel || '[data-act="save"]' };
      render();
      return;
    }
    if (!navigator.onLine) {
      ed.error = "Sem internet: o editor precisa de conexão para salvar. Sua alteração continua aberta.";
      render();
      return;
    }
    ed.saving = true;
    render();
    try {
      if (isNew) {
        const spec = specOf(d);
        const res = await api(hwBase(), {
          method: "POST",
          body: {
            spec: spec,
            title: d.name.trim(),
            icon: d.icon || "widgets",
            note: "Criado no editor",
            schedule: "manual",
          },
        });
        const w = mapView(res.widget);
        store.widgets.push(w);
        store.editor.id = w.id;
        store.editor.draft = deep(w);
        store.editor.sel = w.blocks.length ? w.blocks[0].id : null;
        store.editor.dirty = false;
        store.editor.saving = false;
        cacheState();
        showToast("Widget criado · versão 1 salva");
        if (location.hash === `#/editor/${w.id}`) render();
        else location.hash = `#/editor/${w.id}`;
      } else {
        const ex = store.widgets.filter((x) => x.id === d.id)[0];
        if (!ex) {
          store.editor.saving = false;
          showToast("Este widget não existe mais.");
          location.hash = "#/chat";
          return;
        }
        // Build the request from the draft. A failed PUT leaves the saved widget untouched.
        const next = {
          ...ex,
          name: d.name.trim(),
          blocks: d.blocks,
          stateFields: d.stateFields,
          state: { ...d.state, ...ex.state },
        };
        const localState2 = stateOf(next);
        const pendingOps2 = stateDiffOps(next);
        const res2 = await api(`${hwBase()}/${ex.id}/spec`, {
          method: "PUT",
          body: {
            spec: specOf(next),
            title: next.name,
            icon: ex.icon || "widgets",
            prompt: ex.prompt || "",
            note: "Editado no editor visual",
          },
        });
        const view2 = res2.widget;
        applyViewToExisting(ex, view2);
        if (pendingOps2.length) {
          ex.state = deep(localState2);
          hydrateTemplate(ex);
          ex._serverState = deep(view2.state || {});
          queueOps(ex, pendingOps2);
        }
        store.editor.draft = deep(ex);
        if (!store.editor.sel || !ex.blocks.some((b) => b.id === store.editor.sel))
          store.editor.sel = ex.blocks.length ? ex.blocks[0].id : null;
        store.editor.dirty = false;
        store.editor.saving = false;
        cacheState();
        notifyDesktopWidget(ex.id);
        showToast(
          view2.pending
            ? "Alteração salva · aguardando permissão para o novo escopo"
            : `Versão ${ex.rev} salva · estado preservado`,
        );
        render();
      }
    } catch (e) {
      ed.saving = false;
      if (e?.unauthorized) return;
      if (e && e.status === 409 && isNew) {
        store.modal = { type: "limit", action: "save", focusReturn: store.lastActSel || '[data-act="save"]' };
        render();
        return;
      }
      ed.error = e?.params?.field
        ? `Campo inválido: ${e.params.field} · ${e.message || ""}`
        : e?.message
          ? e.message
          : "Não foi possível salvar";
      render();
      const f2 = $("#f-name");
      if (f2) f2.focus();
    }
  }

  // ---------- acessibilidade de diálogos, foco e teclado ----------
  function applyDialogA11y(dialog) {
    // A native modal covers the whole workspace, including the React header outside this shadow root.
    function dismiss() {
      if (store.modal) closeModal();
      else closePermit();
    }
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      dismiss();
    });
    dialog.addEventListener("click", (e) => {
      if (e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dismiss();
    });
    dialog.showModal();
    if (!dialog.contains(root.activeElement)) dialog.focus({ preventScroll: true });
  }

  function applyAfterRender() {
    const dialog = root.querySelector('.modal[role="dialog"], .sheet[role="dialog"]');
    if (dialog) {
      applyDialogA11y(dialog);
      if (store.modal && store.modal.type === "typing") {
        const ti = $("#typing-input");
        if (ti) ti.focus({ preventScroll: true });
      }
      return;
    }
    if (store.focusAfterRender) {
      const sel = store.focusAfterRender;
      if (focusSelector(sel)) {
        store.focusAfterRender = null;
        const target = root.activeElement;
        requestAnimationFrame(() => {
          if (target && root.contains(target) && root.activeElement !== target) target.focus({ preventScroll: true });
          if (
            target &&
            target.matches &&
            target.matches("[data-chat-input]") &&
            typeof target.setSelectionRange === "function"
          ) {
            try {
              target.setSelectionRange(target.value.length, target.value.length);
            } catch (_e) {}
          }
        });
      }
    }
    if (store.scrollChat) {
      store.scrollChat = false;
      scrollChatToBottom();
    }
  }

  function closeModal() {
    const m = store.modal;
    if (!m) return;
    if (m.type === "delete" && m.from === "limit") {
      store.modal = store.returnModal || { type: "limit", action: "save" };
      store.returnModal = null;
      render();
      return;
    }
    store.modal = null;
    store.returnModal = null;
    if (m.focusReturn) store.focusAfterRender = m.focusReturn;
    render();
  }
  function openDeleteConfirm(id) {
    const prev = store.modal;
    const fromLimit = !!(prev && prev.type === "limit");
    if (fromLimit) store.returnModal = prev;
    store.modal = {
      type: "delete",
      id: id,
      from: fromLimit ? "limit" : "",
      focusReturn: fromLimit ? "" : store.lastActSel || "[data-focus-list]",
    };
    render();
  }
  function closePermit() {
    const back = permitBackHash();
    if (store.permitTrigger) store.focusAfterRender = store.permitTrigger;
    store.permitReturn = null;
    store.permitTrigger = "";
    if (location.hash === back) render();
    else location.hash = back;
  }
  function currentPageWidget() {
    const r = parseHash();
    if (r.path.indexOf("/widget/") === 0 || r.path.indexOf("/android/") === 0)
      return widgetById(r.path.split("/")[2] || "");
    const conv = store.chat.convs[store.chat.active];
    return conv?.widgetId ? widgetById(conv.widgetId) : null;
  }

  // ---------- roteamento ----------
  function render() {
    if (signal.aborted || !HW.booted || HW.sessionExpired || HW.flagOff) return;
    const r = parseHash();
    const path = r.path;
    if (path === "/" || path === "") {
      location.hash = "#/chat";
      return;
    }
    const seg = path.split("/")[1] || "chat";
    panel.dataset.route = seg;
    panel.dataset.layout = "page";
    panel.dataset.editor = path.indexOf("/editor/") === 0 ? "1" : "0";
    let content = "",
      opts = {};
    if (path === "/chat") {
      let cid = r.q.c || store.chat.active || "novo";
      if (!Object.hasOwn(store.chat.convs, cid)) cid = "novo";
      if (store.chat.active !== cid) {
        store.chat.active = cid;
        store.panelOpen = true;
      }
      const conv = store.chat.convs[cid];
      panel.dataset.layout = "chat";
      content = chatWorkspaceHTML(conv, { withPanel: true });
    } else if (path.indexOf("/widget/") === 0) {
      const wid = path.split("/")[2] || "";
      const w = widgetById(wid);
      if (!w) {
        location.hash = "#/widgets";
        return;
      }
      let wc = convForWidget(w.id);
      if (!wc) {
        const ncid = nextConversationId();
        wc = {
          id: ncid,
          title: w.name,
          msgs: [{ role: "bot", type: "result", widgetId: w.id, platform: "web", instructions: false }],
          widgetId: w.id,
          pending: null,
          building: null,
        };
        store.chat.convs[ncid] = wc;
        cacheState();
      }
      store.chat.active = wc.id;
      store.panelOpen = true;

      if (isMobile()) {
        panel.dataset.layout = "widgetfull";
        content = widgetFullHTML(w, wc);
        opts = { bare: true };
      } else {
        panel.dataset.layout = "chat";
        content = chatWorkspaceHTML(wc, { withPanel: true, forcePanel: true });
      }
    } else if (path === "/widgets") {
      content = viewWidgets();
    } else if (path === "/ajustes") {
      content = viewAjustes();
    } else if (path.indexOf("/editor/") === 0) {
      const eid = path.split("/")[2] || "";
      ensureEditor(eid);
      if (!store.editor.draft) return;
      content = `<div class="page page--editor">${viewEditor()}</div>`;
    } else if (path === "/permitir") {
      store.permitWidgetId = r.q.wid || "";
      store.permitW = r.q.w || "";
      const permitW = activePermitWidget();
      if (!permitW || !(permitW.connector || permitW.permissionRequired || permitW.pending)) {
        go("#/widgets");
        return;
      }
      store.permitW = permitW.pending?.spec?.connector?.id || permitW.connector?.id || permitW.id;
      store.permitWidgetId = permitW.id;
      const bconv = convForWidget(permitW.id) || store.chat.convs.novo;
      store.chat.active = bconv.id;
      panel.dataset.layout = "chat";
      content = chatWorkspaceHTML(bconv, { withPanel: false });
      opts = { topTitle: "Permissões", overlay: permitOverlayHTML(r.q) };
    } else if (path.indexOf("/android/") === 0) {
      const aid = path.split("/")[2] || "";
      const aw = widgetById(aid);
      if (!aw) {
        location.hash = "#/widgets";
        return;
      }
      content = viewAndroid(aid);
    } else if (path.indexOf("/ios/") === 0) {
      const iid = path.split("/")[2] || "";
      const iw = widgetById(iid);
      if (!iw) {
        location.hash = "#/widgets";
        return;
      }
      content = viewIos(iid);
    } else {
      location.hash = "#/chat";
      return;
    }

    const samePage = panel.dataset.layout === "page" && store.renderedRaw === r.raw;
    const prevScroll = panel.scrollTop || 0;
    const editorScroll = samePage && $(".ed-scroll")?.scrollTop;
    const prevWp = root.querySelector(".wp-body");
    const wpScroll = prevWp?.scrollTop || 0;
    const compactScroll = $(".wp-scroll")?.scrollTop || 0;
    $("#app").innerHTML = tabContent(content, opts);
    const editing = store.editor.draft && store.editor.id;
    const editorPath = editing && (editing === "novo" || widgetById(editing)) ? `#/editor/${editing}` : "#/editor/novo";
    onView({ path, editorPath, conversations: conversations(), count: store.widgets.length });
    applyAfterRender();
    if (samePage && prevScroll) panel.scrollTo(0, prevScroll);
    else if (panel.dataset.layout === "page" && !store.scrollChat) panel.scrollTo(0, 0);
    if (editorScroll && $(".ed-scroll")) $(".ed-scroll").scrollTop = editorScroll;
    const nwp = root.querySelector(".wp-body");
    if (compactScroll && $(".wp-scroll") && !store.scrollChat) $(".wp-scroll").scrollTop = compactScroll;
    if (nwp && wpScroll && !store.scrollChat) nwp.scrollTop = wpScroll;
    if (store.scrollChat) {
      scrollChatToBottom();
    }
    store.renderedRaw = r.raw;
    if (HW.booted && (store.chat.active || "novo") !== lastCachedActive) cacheState();
    applyLocale();
  }

  function go(hash) {
    if (signal.aborted) return;
    if (location.hash === hash) render();
    else location.hash = hash;
  }
  function closeMenuDom() {
    store.menuOpen = false;
    const m = root.querySelector(".pmenu");
    if (m) m.parentNode.removeChild(m);
    $$('[data-act="toggle-menu"]').forEach((b) => {
      b.setAttribute("aria-expanded", "false");
    });
  }
  function closePlusDom() {
    store.plusOpen = false;
    const m = root.querySelector(".plusmenu");
    if (m) m.parentNode.removeChild(m);
    $$('[data-act="composer-plus"]').forEach((b) => {
      b.setAttribute("aria-expanded", "false");
    });
  }

  // ---------- operações do editor ----------
  function newField(d, kind) {
    const count = d.stateFields.filter((x) => x.kind === kind).length + 1;
    let key =
      kind === "counter" ? (count === 1 ? "contador" : `contador${count}`) : count === 1 ? "check" : `check${count}`;
    while (d.stateFields.some((x) => x.key === key)) key += "x";
    d.stateFields.push({ key: key, kind: kind });
    if (kind === "counter") d.state[key] = 0;
    else d.state[key] = false;
    return { key: key, kind: kind };
  }
  function addBlock(type) {
    const ed = store.editor,
      d = ed.draft;
    if (!d || d.blocks.length >= 8) return;
    ed.seq = (ed.seq || 0) + 1;
    const id = `b${ed.seq}_${Math.random().toString(36).slice(2, 5)}`;
    const b = { id: id, type: type };
    if (type === "text") {
      b.style = d.blocks.length === 0 ? "title" : "body";
      b.text = d.blocks.length === 0 ? "Título do widget" : "Escreva aqui";
    } else if (type === "number") {
      b.label = "Número";
      b.value = 12;
    } else if (type === "list") {
      b.label = "Lista";
      b.items = [
        { t: "Primeiro item", s: "Exemplo", tone: "" },
        { t: "Segundo item", s: "Exemplo", tone: "" },
      ];
    } else if (type === "button") {
      if (d.kind === "live") {
        b.label = "Perguntar à IA";
        b.action = "ask";
      } else {
        b.label = "Somar 1";
        b.action = "state";
      }
    } else if (type === "counter") {
      const f1 = newField(d, "counter");
      b.key = f1.key;
      b.label = `Contador ${d.stateFields.filter((x) => x.kind === "counter").length}`;
    } else if (type === "check") {
      const f2 = newField(d, "bool");
      b.key = f2.key;
      b.label = "Novo check";
    } else if (type === "progress") {
      const bools = d.stateFields.filter((x) => x.kind === "bool");
      if (bools.length) {
        b.bindChecks = bools.map((x) => x.key);
        b.label = "Feitos";
      } else {
        const f3 = newField(d, "counter");
        b.key = f3.key;
        b.label = "Progresso";
      }
    }
    d.blocks.push(b);
    ed.sel = id;
    ed.dirty = true;
    ed.error = "";
    render();
  }
  function moveBlock(id, dir) {
    const ed = store.editor,
      d = ed.draft;
    const i = d.blocks.findIndex((b) => b.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= d.blocks.length) return;
    const tmp = d.blocks[i];
    d.blocks[i] = d.blocks[j];
    d.blocks[j] = tmp;
    ed.sel = id;
    ed.dirty = true;
    render();
  }
  function moveBlockTo(dragId, targetId, after) {
    const ed = store.editor,
      d = ed.draft;
    if (!dragId || dragId === targetId) return;
    const from = d.blocks.findIndex((b) => b.id === dragId);
    if (from < 0) return;
    const moved = d.blocks.splice(from, 1)[0];
    const to = d.blocks.findIndex((b) => b.id === targetId);
    if (to < 0) {
      d.blocks.splice(from, 0, moved);
      return;
    }
    d.blocks.splice(after ? to + 1 : to, 0, moved);
    ed.sel = moved.id;
    ed.dirty = true;
    render();
  }
  function removeBlock(id) {
    const ed = store.editor,
      d = ed.draft;
    d.blocks = d.blocks.filter((b) => b.id !== id);
    if (ed.sel === id) ed.sel = d.blocks.length ? d.blocks[0].id : null;
    ed.dirty = true;
    render();
  }

  // ---------- ações ----------
  async function createFromTemplate(tid) {
    if (store.widgets.length >= 5) {
      store.modal = {
        type: "limit",
        action: "template",
        tpl: tid,
        focusReturn: store.lastActSel || `[data-act="use-template"][data-tpl="${tid}"]`,
      };
      render();
      return;
    }
    if (!navigator.onLine) {
      showToast("Usar modelo precisa de internet");
      return;
    }
    const t = TEMPLATES.filter((x) => x.id === tid)[0] || { name: "Widget" };
    try {
      const w = await apiCreateTemplate(tid, { platform: "web", note: `Criado do modelo ${t.name}` });
      store.widgets.push(w);
      const cid = nextConversationId();
      store.chat.convs[cid] = {
        id: cid,
        title: w.name,
        widgetId: w.id,
        pending: null,
        building: null,
        msgs: [
          { role: "user", text: `Crie um widget como o modelo ${t.name}.` },
          { role: "bot", type: "result", widgetId: w.id, platform: "web" },
        ],
      };
      store.chat.active = cid;
      store.panelOpen = true;
      store.menuOpen = false;
      cacheState();
      showToast("Modelo adicionado · revise na conversa");
      go(`#/chat?c=${cid}`);
    } catch (e) {
      if (e?.unauthorized) return;
      if (e && e.status === 409) {
        store.modal = { type: "limit", action: "template", tpl: tid, focusReturn: store.lastActSel || "" };
        render();
        return;
      }
      showToast(e?.network ? "Sem internet: modelo não adicionado" : e.message || "Não foi possível usar o modelo");
    }
  }

  listen(root, "click", (e) => {
    // fecha popovers sem re-renderizar quando o clique é fora deles
    if (store.menuOpen && !e.target.closest(".pmenu") && !e.target.closest('[data-act="toggle-menu"]')) closeMenuDom();
    if (store.plusOpen && !e.target.closest(".plusmenu") && !e.target.closest('[data-act="composer-plus"]'))
      closePlusDom();
  });

  listen(root, "click", (e) => {
    const wact = e.target.closest("[data-w-act]");
    if (wact) {
      e.preventDefault();
      e.stopPropagation();
      handleWAct(wact);
      return;
    }
    const el = e.target.closest("[data-act]");
    if (!el) return;
    store.lastActSel = selOf(el);
    const act = el.dataset.act;
    if (act === "retry-load") {
      bootFromServer();
      return;
    }
    if (act === "new-chat") {
      newChat();
      return;
    }
    if (act === "create-widget") {
      createWidgetChat();
      return;
    }
    if (act === "go") {
      store.plusOpen = false;
      store.menuOpen = false;
      go(el.dataset.href);
      return;
    }
    if (act === "sug") {
      const v = el.dataset.v;
      store.plusOpen = false;
      if (v === "criar") {
        createWidgetChat();
      } else if (v === "agua") {
        sendChat(
          store.chat.active,
          "Crie um widget de Tela de Início que conta os copos de água que eu bebo, com meta de 8.",
        );
      } else if (v === "pedidos") {
        createFromTemplate("pedidos");
      } else if (v === "widgets") {
        go("#/widgets");
      }
      return;
    }
    if (act === "quick-phone") {
      const convQ = store.chat.convs[store.chat.active];
      if (convQ) choosePhone(convQ, el.dataset.v);
      return;
    }
    if (act === "open-artifact") {
      openArtifact(el.dataset.id);
      return;
    }
    if (act === "toggle-menu") {
      store.menuOpen = !store.menuOpen;
      store.focusAfterRender = store.menuOpen ? ".pmenu__item" : '[data-act="toggle-menu"]';
      render();
      return;
    }
    if (act === "close-panel") {
      if (parseHash().path.indexOf("/widget/") === 0) {
        store.panelOpen = false;
        store.suppressPanelOpen = true;
        go(`#/chat?c=${store.chat.active}`);
      } else {
        store.panelOpen = false;
        render();
      }
      return;
    }
    if (act === "close-page") {
      go(`#/chat?c=${store.chat.active}`);
      return;
    }
    if (
      act === "dw-appearance" ||
      act === "dw-add" ||
      act === "dw-toggle" ||
      act === "dw-remove" ||
      act === "dw-focus"
    ) {
      const dwid2 = el.dataset.id || "";
      if (!dwid2 || HW.desktopBusy[dwid2]) return;
      const dwNow = desktopWidgetFor(dwid2);
      HW.desktopBusy[dwid2] = true;
      if (HW.booted) render();
      let dq;
      if (act === "dw-appearance") {
        dq = desktopInvoke("homeWidgetAppearance", {
          orgId: HW.orgId,
          widgetId: dwid2,
          field: el.dataset.field,
          value: el.dataset.value,
        });
      } else if (act === "dw-add" || act === "dw-focus") {
        if (act === "dw-focus" && dwNow && !dwNow.active)
          dq = desktopInvoke("homeWidgetSetActive", { orgId: HW.orgId, widgetId: dwid2, active: true });
        else dq = desktopInvoke("homeWidgetAddToDesktop", { orgId: HW.orgId, widgetId: dwid2, theme: initialTheme() });
      } else if (act === "dw-toggle") {
        dq = desktopInvoke("homeWidgetSetActive", {
          orgId: HW.orgId,
          widgetId: dwid2,
          active: el.dataset.active !== "1",
        });
      } else {
        dq = desktopInvoke("homeWidgetRemoveFromDesktop", { orgId: HW.orgId, widgetId: dwid2 });
      }
      dq.then((res2) => {
        if (act === "dw-add" || act === "dw-focus") showToast("Widget na área de trabalho");
        else if (act === "dw-toggle") {
          const turnOn = el.dataset.active !== "1";
          showToast(
            turnOn
              ? `Widget ativado no desktop${res2?.routineResumed ? " · rotina retomada" : ""}`
              : `Widget desativado no desktop${res2?.routinePaused ? " · rotina pausada" : ""}`,
          );
        } else if (act === "dw-remove") showToast("Removido da área de trabalho · definição e estado mantidos");
      })
        .catch((err) => {
          showToast(err?.message ? err.message : typeof err === "string" ? err : "Não foi possível concluir");
        })
        .then(() => {
          delete HW.desktopBusy[dwid2];
          refreshDesktopWidgets(true).then(() => {
            if (HW.booted) render();
          });
        });
      return;
    }
    if (act === "edit-visual") {
      store.menuOpen = false;
      go(`#/editor/${el.dataset.id}`);
      return;
    }
    if (act === "open-perms") {
      store.menuOpen = false;
      const pid = el.dataset.wId || el.dataset.id || "";
      let pw = widgetById(pid);
      if (!pw && !pid && el.dataset.w) pw = widgetForConnector(el.dataset.w);
      if (!pw && el.dataset.id) pw = widgetById(el.dataset.id);
      if (!pw) {
        showToast("Widget não encontrado");
        return;
      }
      if (!pw.connector && !pw.pending && !pw.permissionRequired) {
        showToast("Este widget é de estado local e não usa app conectado.");
        return;
      }
      const pcid = pw?.connector ? pw.connector.id : el.dataset.w || "reuniao";
      store.permitReturn = location.hash;
      store.permitW = pcid;
      store.permitWidgetId = pw ? pw.id : "";
      store.permitTrigger = store.lastActSel || selOf(el);
      const pbg = el.dataset.bg === "1" && pcid === "pedidos";
      go(`#/permitir?w=${pcid}${pbg ? "&bg=1" : ""}${pw ? `&wid=${encodeURIComponent(pw.id)}` : ""}`);
      return;
    }
    if (act === "perm-allow") {
      const acid = el.dataset.c || store.permitW || "reuniao";
      const inSheet = location.hash.indexOf("#/permitir") === 0;
      const explicitWid = el.dataset.wId || "";
      if (el.dataset.mode === "bg" && !inSheet) {
        store.permitReturn = location.hash;
        store.permitW = acid;
        store.permitWidgetId = explicitWid;
        go(`#/permitir?w=${acid}&bg=1${explicitWid ? `&wid=${encodeURIComponent(explicitWid)}` : ""}`);
        return;
      }
      const aw = inSheet ? activePermitWidget() : permitTargetFromEl(el, acid);
      if (!aw) {
        showToast("Widget não encontrado");
        return;
      }
      setPermissionForWidget(aw, "grant", { close: inSheet }).then((view) => {
        if (!view) return;
        showToast(`Permissão concedida para ${aw.name || (CONNECTORS[acid] ? CONNECTORS[acid].widget : "widget")}`);
        if (inSheet) closePermit();
        else {
          cacheState();
          render();
        }
      });
      return;
    }
    if (act === "perm-deny") {
      const dcid = el.dataset.c || store.permitW || "reuniao";
      const dw0 = permitTargetFromEl(el, dcid);
      if (!dw0) {
        showToast("Widget não encontrado");
        return;
      }
      setPermissionForWidget(dw0, "refuse").then((view) => {
        if (!view) return;
        showToast(
          "Permissão negada para " +
            (dw0.name || (CONNECTORS[dcid] ? CONNECTORS[dcid].widget : "widget")) +
            " · dados de " +
            (CONNECTORS[dcid] ? CONNECTORS[dcid].app : "app") +
            " ocultos",
        );
        render();
      });
      return;
    }
    if (act === "permit-allow") {
      const sag = store.permitW || el.dataset.c || "reuniao";
      const sw = activePermitWidget();
      if (!sw) {
        showToast("Widget não encontrado");
        return;
      }
      setPermissionForWidget(sw, "grant").then((view) => {
        if (!view) return;
        showToast(`Permissão concedida para ${sw.name || (CONNECTORS[sag] ? CONNECTORS[sag].widget : "widget")}`);
        closePermit();
      });
      return;
    }
    if (act === "permit-refuse") {
      const rcid = store.permitW || "reuniao";
      const rw = activePermitWidget();
      if (!rw) {
        showToast("Widget não encontrado");
        return;
      }
      setPermissionForWidget(rw, "refuse").then((view) => {
        if (!view) return;
        showToast(
          "Permissão negada para " +
            (rw.name || (CONNECTORS[rcid] ? CONNECTORS[rcid].widget : "widget")) +
            " · dados de " +
            (CONNECTORS[rcid] ? CONNECTORS[rcid].app : "app") +
            " ocultos",
        );
        closePermit();
      });
      return;
    }
    if (act === "permit-revoke") {
      const vcid = store.permitW || "reuniao";
      const vw = activePermitWidget();
      if (!vw) {
        showToast("Widget não encontrado");
        return;
      }
      setPermissionForWidget(vw, "revoke").then((view) => {
        if (!view) return;
        showToast(
          "Permissão revogada para " +
            (vw.name || (CONNECTORS[vcid] ? CONNECTORS[vcid].widget : "widget")) +
            " · para de acessar " +
            (CONNECTORS[vcid] ? CONNECTORS[vcid].app : "app"),
        );
        render();
      });
      return;
    }
    if (act === "permit-close") {
      closePermit();
      return;
    }
    if (act === "resolve-widget") {
      const rw = widgetById(el.dataset.id);
      if (!rw) return;
      const rinfo = failureInfo(rw);
      if (rinfo && rinfo.action === "permission" && rw.connector) {
        store.permitReturn = location.hash;
        store.permitW = rw.connector.id;
        store.permitWidgetId = rw.id;
        store.permitTrigger = store.lastActSel || selOf(el);
        go(`#/permitir?w=${rw.connector.id}&wid=${encodeURIComponent(rw.id)}`);
        return;
      }
      if (!navigator.onLine) {
        showToast("Resolver precisa de internet");
        return;
      }
      (async () => {
        try {
          const res = await api(`${hwBase()}/${rw.id}/refresh`, { method: "POST", body: {} });
          if (res?.widget) applyViewToExisting(rw, res.widget);
          cacheState();
          notifyDesktopWidget(rw.id);
          render();
          showToast(res?.result && res.result.status === "ok" ? "Widget atualizado" : "Atualização solicitada");
          reconcileFromServer(true);
        } catch (e) {
          if (e?.unauthorized) return;
          showToast(e?.network ? "Resolver precisa de internet" : e.message || "Não foi possível resolver agora");
        }
      })();
      return;
    }
    if (act === "routine-toggle") {
      const tw = widgetById(el.dataset.id);
      if (!tw) return;
      if (!navigator.onLine) {
        showToast("Mudar a rotina precisa de internet");
        return;
      }
      const raction = tw.routine?.pausedReason ? "resume" : "pause";
      (async () => {
        try {
          const res = await api(`${hwBase()}/${tw.id}/routine`, { method: "POST", body: { action: raction } });
          if (res?.widget) applyViewToExisting(tw, res.widget);
          cacheState();
          notifyDesktopWidget(tw.id);
          render();
          showToast(raction === "pause" ? "Rotina pausada" : "Rotina retomada");
        } catch (e) {
          if (e?.unauthorized) return;
          showToast(
            e?.network ? "Mudar a rotina precisa de internet" : e.message || "Não foi possível alterar a rotina",
          );
        }
      })();
      return;
    }
    if (act === "ask-delete") {
      store.menuOpen = false;
      openDeleteConfirm(el.dataset.id);
      return;
    }
    if (act === "close-modal") {
      closeModal();
      return;
    }
    if (act === "confirm-action") {
      const cw = widgetById(el.dataset.id);
      const ck = el.dataset.key;
      store.modal = null;
      render();
      if (cw && ck) runWidgetAction(cw, ck, true);
      return;
    }
    if (act === "open-limit-modal") {
      store.modal = { type: "limit", action: "chat", focusReturn: store.lastActSel || '[data-act="open-limit-modal"]' };
      render();
      return;
    }
    if (act === "delete-widget") {
      const did = el.dataset.id;
      (async () => {
        const dw = widgetById(did);
        const fromLimit = !!(store.modal && store.modal.from === "limit");
        const onEditor = location.hash.indexOf("#/editor/") === 0;
        const deletingEdited = location.hash.indexOf(`#/editor/${did}`) === 0;
        const onWidgetPage = location.hash.indexOf("#/widget/") === 0;
        const limAct = store.returnModal?.action;
        const dcv = convForWidget(did);
        if (!navigator.onLine) {
          showToast("Apagar precisa de internet");
          return;
        }
        try {
          await api(`${hwBase()}/${did}`, { method: "DELETE" });
        } catch (e) {
          if (e?.unauthorized) return;
          if (!(e && e.status === 404)) {
            showToast(e?.network ? "Apagar precisa de internet" : e.message || "Não foi possível apagar");
            return;
          }
        }
        try {
          const ql = queueList().filter((it) => it.widgetId !== did);
          saveQueue(ql);
        } catch (_e2) {}
        forgetDesktopWidget(did);
        store.widgets = store.widgets.filter((x) => x.id !== did);
        if (store.editor.id === did) {
          store.editor.id = null;
          store.editor.draft = null;
        }
        if (dcv) {
          dcv.widgetId = null;
          dcv.msgs.push({
            role: "bot",
            type: "text",
            text: `Widget “${dw ? dw.name : ""}” apagado. Você pode pedir outro quando quiser.`,
          });
        }
        store.modal = null;
        store.returnModal = null;
        if (onEditor && fromLimit && !deletingEdited) store.focusAfterRender = '[data-act="save"]';
        else if (onWidgetPage || deletingEdited) store.focusAfterRender = "#chat-input";
        else if (fromLimit && limAct === "chat") store.focusAfterRender = "#chat-input";
        else store.focusAfterRender = "[data-focus-list]";
        cacheState();
        showToast(dw ? `Widget “${dw.name}” apagado · estado e versões removidos` : "Widget apagado");
        if (deletingEdited || onWidgetPage) {
          location.hash = `#/chat?c=${dcv ? dcv.id : store.chat.active}`;
        } else render();
      })();
      return;
    }
    if (act === "use-template") {
      createFromTemplate(el.dataset.tpl);
      return;
    }
    if (act === "open-conv") {
      store.chat.active = el.dataset.id;
      store.panelOpen = true;
      go(`#/chat?c=${el.dataset.id}`);
      return;
    }
    if (act === "composer-plus") {
      store.plusOpen = !store.plusOpen;
      store.focusAfterRender = store.plusOpen ? ".plusmenu__item" : "#chat-input";
      render();
      return;
    }
    // Android ampliado
    if (act === "android-size") {
      const asw = widgetById(el.dataset.id);
      if (!asw) return;
      asw.androidSize = el.dataset.v;
      store.focusAfterRender = `[data-act="android-size"][data-v="${el.dataset.v}"]`;
      render();
      return;
    }
    if (act === "android-add") {
      const aaw = widgetById(el.dataset.id);
      if (!aaw) return;
      aaw.androidAdded = true;
      store.focusAfterRender = `a[href="#/android/${aaw.id}"]`;
      render();
      showToast("Adicionado à Tela de Início (exemplo)");
      return;
    }
    if (act === "android-unadd") {
      const auw = widgetById(el.dataset.id);
      if (!auw) return;
      auw.androidAdded = false;
      store.focusAfterRender = `[data-act="android-add"][data-id="${auw.id}"]`;
      render();
      return;
    }
    if (act === "android-handles") {
      store.android.handles = !store.android.handles;
      render();
      return;
    }
    if (act === "android-scroll") {
      const scEl = root.querySelector(".ahome [data-aw-scroll]");
      const note = root.querySelector("[data-android-note]");
      if (!scEl) {
        if (note) note.textContent = "Este widget não tem lista rolável no tamanho atual.";
        return;
      }
      const before = scEl.scrollTop;
      scEl.scrollTop = before + 72;
      if (note)
        note.textContent =
          scEl.scrollTop > before
            ? `Lista do widget rolada · ${Math.round(scEl.scrollTop)} px`
            : "A lista do widget já está no fim.";
      return;
    }
    if (act === "android-open-sheet") {
      const osw = widgetById(el.dataset.id);
      if (osw?.tpl !== "mercado") return;
      store.android.sheetOpen = true;
      store.android.sheetText = "";
      render();
      const osi = $("#a-sheet-input");
      if (osi) {
        osi.focus({ preventScroll: true });
        osi.scrollIntoView({ block: "center" });
      }
      return;
    }
    if (act === "android-sheet-close") {
      store.android.sheetOpen = false;
      store.android.sheetText = "";
      render();
      return;
    }
    if (act === "android-wallpaper" || act === "android-match") {
      const wpw = widgetById(el.dataset.id);
      if (!wpw) return;
      const skins = ["paper", "agent", "ok", "ink"];
      if (act === "android-match") {
        wpw.wallpaper = ((wpw.wallpaper || 0) + 1) % 4;
      } else {
        wpw.wallpaper = parseInt(el.dataset.v, 10) || 0;
      }
      wpw.skin = skins[wpw.wallpaper];
      addHistory(wpw, "Papel de parede e cor combinados");
      store.focusAfterRender = '[data-act="android-match"]';
      render();
      showToast("Feito — papel de parede e cor do widget combinados.");
      return;
    }
    // iOS guia
    if (act === "ios-next") {
      store.ios.step = Math.min(IOS_STEPS.length - 1, (store.ios.step || 0) + 1);
      render();
      return;
    }
    if (act === "ios-prev") {
      store.ios.step = Math.max(0, (store.ios.step || 0) - 1);
      render();
      return;
    }
    if (act === "ios-reset") {
      store.ios.step = 0;
      render();
      return;
    }
    // Editor visual
    if (act === "add-block") {
      addBlock(el.dataset.type);
      return;
    }
    if (act === "select-block") {
      store.editor.sel = el.dataset.id;
      render();
      return;
    }
    if (act === "move-up") {
      moveBlock(el.dataset.id, -1);
      return;
    }
    if (act === "move-down") {
      moveBlock(el.dataset.id, 1);
      return;
    }
    if (act === "remove-block") {
      removeBlock(el.dataset.id);
      return;
    }
    if (act === "set-size") {
      store.editor.size = el.dataset.v;
      render();
      return;
    }
    if (act === "set-ptheme") {
      store.editor.ptheme = el.dataset.v;
      render();
      return;
    }
    if (act === "save") {
      saveEditor();
      return;
    }
  });

  // ---------- formulários ----------
  listen(root, "submit", (e) => {
    const f = e.target;
    if (f.matches("[data-chat-form]")) {
      e.preventDefault();
      const inp = f.querySelector("[data-chat-input]");
      const val = inp ? inp.value : store.chat.draft;
      if (parseHash().path === "/widgets" && val.trim()) newChat();
      sendChat(store.chat.active, val);
      return;
    }
    if (f.matches("[data-page-form]")) {
      e.preventDefault();
      const pinp = f.querySelector("[data-page-input]");
      submitPageChange(currentPageWidget(), pinp ? pinp.value : store.pageChange);
      return;
    }
    if (f.matches("[data-typing-form]")) {
      e.preventDefault();
      const tw = widgetById(f.dataset.id);
      const tinp = f.querySelector("#typing-input");
      if (!tw || !tinp) return;
      const added = addMarketItems(tw, tinp.value);
      syncFromTop(tw);
      queueOps(tw, [{ path: "items", op: "set", value: deep(tw.items || []) }]);
      store.modal = null;
      store.focusAfterRender = `[data-w-act="m-add"][data-w-id="${tw.id}"]`;
      render();
      if (added.length) showToast(`Itens adicionados: ${added.map((a) => `${a.t} (${a.aisle})`).join(", ")}`);
      return;
    }
    if (f.matches("[data-android-sheet]")) {
      e.preventDefault();
      const aw = currentPageWidget();
      const ainp = f.querySelector("[data-android-input]");
      if (!aw) return;
      const added2 = addMarketItems(aw, ainp?.value || store.android.sheetText);
      syncFromTop(aw);
      queueOps(aw, [{ path: "items", op: "set", value: deep(aw.items || []) }]);
      store.android.sheetOpen = false;
      store.android.sheetText = "";
      render();
      if (added2.length) showToast(`Itens adicionados: ${added2.map((a) => `${a.t} (${a.aisle})`).join(", ")}`);
      return;
    }
  });

  // ---------- inputs ----------
  listen(root, "input", (e) => {
    const t = e.target;
    if (t.matches("[data-chat-input]")) {
      store.chat.draft = t.value;
      const sb = root.querySelector("[data-chat-send]");
      if (sb) sb.disabled = !t.value.trim();
      t.style.height = "auto";
      t.style.height = `${Math.min(120, Math.max(24, t.scrollHeight))}px`;
      return;
    }
    if (t.matches("[data-page-input]")) {
      store.pageChange = t.value;
      const ps = root.querySelector("[data-page-send]");
      if (ps) ps.disabled = !t.value.trim();
      return;
    }
    if (t.matches("[data-android-input]")) {
      store.android.sheetText = t.value;
      return;
    }
    if (t.dataset && t.dataset.prop === "name" && store.editor.draft) {
      store.editor.draft.name = t.value;
      if (store.editor.error && t.value.trim()) {
        store.editor.error = "";
        const err = $("#f-name-err");
        if (err) {
          err.className = "field__help";
          err.id = "";
          err.textContent = "Aparece na lista e na página do widget.";
          t.classList.remove("inp--err");
          t.removeAttribute("aria-invalid");
          t.removeAttribute("aria-describedby");
        }
      }
      store.editor.dirty = true;
      updatePreview();
      return;
    }
    if (t.dataset?.bprop && store.editor.draft) {
      const sel = store.editor.draft.blocks.filter((b) => b.id === store.editor.sel)[0];
      if (!sel) return;
      const p = t.dataset.bprop;
      if (p === "value") sel.value = t.value === "" ? 0 : Number(t.value);
      else sel[p] = t.value;
      store.editor.dirty = true;
      updatePreview();
    }
  });

  listen(root, "change", (e) => {
    const t = e.target;
    if (t.dataset && t.dataset.prop === "name") {
      return;
    }
    if (t.tagName !== "SELECT") return;
    if (t.dataset?.bprop && store.editor.draft) {
      const sel = store.editor.draft.blocks.filter((b) => b.id === store.editor.sel)[0];
      if (!sel) return;
      const p = t.dataset.bprop;
      const v = t.value;
      if (p === "measure") {
        if (v === "__checks") {
          delete sel.key;
          sel.bindChecks = store.editor.draft.stateFields.filter((x) => x.kind === "bool").map((x) => x.key);
        } else {
          delete sel.bindChecks;
          sel.key = v;
        }
      } else {
        sel[p] = v;
      }
      store.editor.dirty = true;
      render();
    }
  });

  // ---------- arrastar e soltar (editor) ----------
  let dragId = null;
  listen(root, "dragstart", (e) => {
    const li = e.target.closest ? e.target.closest(".blk") : null;
    if (!li) return;
    dragId = li.dataset.block;
    li.classList.add("is-drag");
    try {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", dragId);
    } catch (_err) {}
  });
  listen(root, "dragover", (e) => {
    if (!dragId) return;
    const li = e.target.closest ? e.target.closest(".blk") : null;
    if (!li) return;
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = "move";
    } catch (_err) {}
    $$(".blk").forEach((x) => {
      x.classList.remove("drop-before", "drop-after");
    });
    const r = li.getBoundingClientRect();
    li.classList.add(e.clientY < r.top + r.height / 2 ? "drop-before" : "drop-after");
  });
  listen(root, "drop", (e) => {
    if (!dragId) return;
    const li = e.target.closest ? e.target.closest(".blk") : null;
    if (!li) return;
    e.preventDefault();
    const r = li.getBoundingClientRect();
    const after = e.clientY >= r.top + r.height / 2;
    const target = li.dataset.block;
    const dragged = dragId;
    dragId = null;
    moveBlockTo(dragged, target, after);
  });
  listen(root, "dragend", () => {
    dragId = null;
    $$(".blk").forEach((x) => {
      x.classList.remove("is-drag", "drop-before", "drop-after");
    });
  });

  // ---------- teclado ----------
  listen(root, "keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey && e.target?.matches?.("[data-chat-input]")) {
      e.preventDefault();
      const cf = e.target.closest("form");
      if (cf) cf.requestSubmit();
      return;
    }
    if (e.key === "Enter" && e.target && e.target.matches && e.target.matches("[data-page-input]")) {
      e.preventDefault();
      const pf = e.target.closest("form");
      if (pf) pf.requestSubmit();
      return;
    }
    if (e.key === "Escape") {
      if (store.modal || $(".sheet")) e.stopPropagation();
      if (store.modal) {
        e.preventDefault();
        closeModal();
        return;
      }
      const sheet = $(".sheet");
      if (sheet && parseHash().path === "/permitir") {
        e.preventDefault();
        closePermit();
        return;
      }
      if (store.menuOpen) {
        e.preventDefault();
        closeMenuDom();
        store.focusAfterRender = '[data-act="toggle-menu"]';
        focusSelector('[data-act="toggle-menu"]');
        return;
      }
      if (store.plusOpen) {
        e.preventDefault();
        closePlusDom();
        const cp = $('[data-act="composer-plus"]');
        if (cp) cp.focus({ preventScroll: true });
        return;
      }
    }
    if (e.key === "Tab") {
      const dlg = $(".modal, .sheet");
      if (!dlg) return;
      const f = $$(
        'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        dlg,
      ).filter((el) => el.getClientRects().length > 0);
      if (!f.length) {
        e.preventDefault();
        dlg.focus({ preventScroll: true });
        return;
      }
      const first = f[0],
        last = f[f.length - 1],
        ae = root.activeElement;
      if (!dlg.contains(ae)) {
        e.preventDefault();
        first.focus({ preventScroll: true });
        return;
      }
      if (ae === dlg) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus({ preventScroll: true });
        return;
      }
      if (e.shiftKey && ae === first) {
        e.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!e.shiftKey && ae === last) {
        e.preventDefault();
        first.focus({ preventScroll: true });
      }
    }
  });

  listen(window, "hashchange", () => {
    if (signal.aborted || !HW.booted) return;
    const prev = store.lastHash || "#/widgets";
    const next = location.hash || "#/widgets";
    const prevPath = prev.replace(/^#/, "").split("?")[0] || "/";
    const nextPath = next.replace(/^#/, "").split("?")[0] || "/";
    if (next.indexOf("#/permitir") === 0 && prev.indexOf("#/permitir") !== 0) store.permitReturn = prev;
    if (nextPath === "/chat") {
      store.panelOpen = !store.suppressPanelOpen;
      store.suppressPanelOpen = false;
    }
    if (nextPath.indexOf("/widget/") === 0) {
      store.panelOpen = true;
      store.suppressPanelOpen = false;
    }
    store.lastHash = next;
    const toastEl = $("#toast");
    if (toastEl) toastEl.classList.remove("is-on");
    store.modal = null;
    store.returnModal = null;
    store.menuOpen = false;
    store.plusOpen = false;
    store.pageChange = "";
    if (nextPath.indexOf("/android/") === 0) {
      store.android.handles = false;
      store.android.sheetOpen = false;
      store.android.sheetText = "";
    }
    if (nextPath.indexOf("/ios/") === 0 && prevPath !== nextPath) store.ios.step = 0;
    render();
    if (!store.scrollChat) panel.scrollTo(0, 0);
    const ae = root.activeElement;
    if (!ae || ae === panel) {
      const main = $("#main");
      if (main && !store.scrollChat) main.focus({ preventScroll: true });
    }
  });

  listen(window, "message", (e) => {
    if (e.data?.__dougbotDesktop !== true || e.data.type !== "home-widgets-changed") return;
    refreshDesktopWidgets();
    if (HW.booted && navigator.onLine && !HW.sessionExpired && !HW.flagOff) reconcileFromServer(true);
  });

  HW.desktop = desktopBridge();
  bootFromServer();
  let narrow = isMobile();
  const resize =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => {
          if (narrow === isMobile()) return;
          narrow = isMobile();
          render();
        });
  resize?.observe(panel);
  return {
    go,
    newChat,
    createWidget: createWidgetChat,
    dispose() {
      flushCacheState();
      life.abort();
      resize?.disconnect();
      for (const remove of listeners) remove();
      clearInterval(HW.pollTimer);
      for (const timer of [
        HW.retryTimer,
        HW.cacheTimer,
        HW.flushTimer,
        HW.refreshTimer,
        store.toastTimer,
        store.buildTimer1,
        store.buildTimer2,
      ])
        clearTimeout(timer);
    },
  };
}
