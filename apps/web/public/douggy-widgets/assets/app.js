/* Douggy Widgets — protótipo DW-01 r5 "Forma Claude · preto neon DougBot".
   Sem dependências, sem rede, sem dados reais: tudo é exemplo local.
   Identidade oficial do DougBot: assets/tokens.css (dougbot-tokens.css, --db-*) e assets/logo.svg ("The Doug"). */

(function () {
  'use strict';

  // ---------- ícones (grid 20/24, traço 1.6, pontas redondas) ----------
  const IC = {
    widgets: '<rect x="3.5" y="3.5" width="7" height="7" rx="2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2"/><rect x="13.5" y="13.5" width="7" height="7" rx="2"/>',
    monitor: '<rect x="3" y="4.2" width="18" height="12.2" rx="2.4"/><path d="M8.4 20h7.2M12 16.4V20"/>',
    play: '<path d="M8 5.4v13.2l10.4-6.6z"/>',
    home: '<path d="M4 10.6 12 4l8 6.6V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1z"/>',
    shield: '<path d="M12 3.6 18.5 6v5.4c0 3.8-2.6 6.6-6.5 8-3.9-1.4-6.5-4.2-6.5-8V6z"/><path d="m9 12 2.2 2.2L15.2 10"/>',
    alert: '<path d="M12 4.4 21 19.6H3z"/><path d="M12 9.6v4.4M12 16.8v.01"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.8v2.2M12 19v2.2M2.8 12H5M19 12h2.2M5.5 5.5l1.6 1.6M16.9 16.9l1.6 1.6M18.5 5.5l-1.6 1.6M7.1 16.9l-1.6 1.6"/>',
    moon: '<path d="M19.4 14.6A7.8 7.8 0 0 1 9.4 4.6a7.8 7.8 0 1 0 10 10z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    calendar: '<rect x="3.6" y="5.2" width="16.8" height="15" rx="3"/><path d="M3.6 9.8h16.8M8 3.4v3.6M16 3.4v3.6"/>',
    trophy: '<path d="M8 4.4h8v4.8a4 4 0 0 1-8 0z"/><path d="M8 6H5.4a2 2 0 0 0 2.4 3.4M16 6h2.6a2 2 0 0 1-2.4 3.4M12 13.4v3.4M8.6 19.6h6.8M10 16.8h4"/>',
    clock: '<circle cx="12" cy="12" r="8.4"/><path d="M12 7.4V12l3.2 1.9"/>',
    table: '<rect x="3.6" y="4.6" width="16.8" height="14.8" rx="2.6"/><path d="M3.6 9.6h16.8M3.6 14.6h16.8M9.4 4.6v14.8"/>',
    check: '<path d="m5 12.6 4.4 4.4L19 7"/>',
    checkbox: '<rect x="4" y="4" width="16" height="16" rx="4.4"/><path d="m8.2 12.2 2.7 2.7 4.9-5.8"/>',
    list: '<path d="M8.4 6.4h11M8.4 12h11M8.4 17.6h11"/><circle cx="4.4" cy="6.4" r="1" fill="currentColor" stroke="none"/><circle cx="4.4" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="4.4" cy="17.6" r="1" fill="currentColor" stroke="none"/>',
    type: '<path d="M5 6.4V5h14v1.4M12 5v14M9 19h6"/>',
    hash: '<path d="M9.4 4 7.4 20M16.6 4l-2 16M4.4 9.4h16M3.6 14.6h16"/>',
    button: '<rect x="3.4" y="6.4" width="17.2" height="11.2" rx="4"/><path d="M10.2 9.6v4.8l4-2.4z"/>',
    counter: '<rect x="3" y="6.4" width="7.6" height="11.2" rx="2.4"/><rect x="13.4" y="6.4" width="7.6" height="11.2" rx="2.4"/><path d="M6.8 9.8v4.4M4.6 12h4.4M15.4 12h3.6"/>',
    progress: '<path d="M4 9.4h16M4 14.6h16" opacity=".4"/><path d="M4 9.4h9.6M4 14.6h5.4" stroke-width="2.6"/>',
    drag: '<circle cx="9" cy="6.6" r="1.35" fill="currentColor" stroke="none"/><circle cx="15" cy="6.6" r="1.35" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.35" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.35" fill="currentColor" stroke="none"/><circle cx="9" cy="17.4" r="1.35" fill="currentColor" stroke="none"/><circle cx="15" cy="17.4" r="1.35" fill="currentColor" stroke="none"/>',
    up: '<path d="m6.4 14.4 5.6-5.6 5.6 5.6"/>',
    down: '<path d="m6.4 9.6 5.6 5.6 5.6-5.6"/>',
    back: '<path d="M14.6 5.6 8.2 12l6.4 6.4"/>',
    right: '<path d="m9.4 5.6 6.4 6.4-6.4 6.4"/>',
    trash: '<path d="M4.4 6.8h15.2M9.4 6.8V4.6h5.2v2.2M6.4 6.8l.9 12.4a1.6 1.6 0 0 0 1.6 1.4h6.2a1.6 1.6 0 0 0 1.6-1.4l.9-12.4M10 10.6v6M14 10.6v6"/>',
    eye: '<path d="M2.8 12S6.3 6.8 12 6.8 21.2 12 21.2 12 17.7 17.2 12 17.2 2.8 12 2.8 12Z"/><circle cx="12" cy="12" r="2.6"/>',
    wifi: '<path d="M3.4 9.4a12.6 12.6 0 0 1 17.2 0M6.4 12.6a8.2 8.2 0 0 1 11.2 0M9.4 15.8a4 4 0 0 1 5.2 0"/><circle cx="12" cy="19" r="1" fill="currentColor" stroke="none"/>',
    wifioff: '<path d="M3.4 9.4a12.6 12.6 0 0 1 4-2.4M10.2 6.7a12.6 12.6 0 0 1 10.4 2.7M6.4 12.6a8.2 8.2 0 0 1 4.2-2M13.6 11a8.2 8.2 0 0 1 3 1.6M9.4 15.8a4 4 0 0 1 5.2 0M4 4l16 16"/><circle cx="12" cy="19" r="1" fill="currentColor" stroke="none"/>',
    globe: '<circle cx="12" cy="12" r="8.4"/><path d="M3.6 12h16.8M12 3.6c2.4 2.3 3.6 5.1 3.6 8.4s-1.2 6.1-3.6 8.4c-2.4-2.3-3.6-5.1-3.6-8.4s1.2-6.1 3.6-8.4z"/>',
    lock: '<rect x="5" y="10.4" width="14" height="9.6" rx="2.6"/><path d="M8.2 10.4V7.8a3.8 3.8 0 0 1 7.6 0v2.6"/>',
    unlink: '<path d="M9.6 14.4a4 4 0 0 1 0-5.6l2.4-2.4a4 4 0 0 1 5.6 5.6l-1.4 1.4M14.4 9.6a4 4 0 0 1 0 5.6l-2.4 2.4a4 4 0 0 1-5.6-5.6l1.4-1.4M4 4l16 16"/>',
    pause: '<rect x="6.4" y="4.6" width="3.8" height="14.8" rx="1.4"/><rect x="13.8" y="4.6" width="3.8" height="14.8" rx="1.4"/>',
    refresh: '<path d="M19.4 12a7.4 7.4 0 1 1-2.2-5.2M19.4 4.6v4.2h-4.2"/>',
    sparkle: '<path d="M12 3.6 13.8 9l5.4 1.8-5.4 1.8L12 18l-1.8-5.4L4.8 10.8 10.2 9z"/><path d="M18.4 15.6l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z"/>',
    save: '<path d="M5 4.6h10.4L19.4 8.6V19a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1V5.6a1 1 0 0 1 1-1z"/><path d="M7.6 4.6v4.8h7.2V4.6M7.6 20v-6h8.8v6"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    info: '<circle cx="12" cy="12" r="8.4"/><path d="M12 11v5.2M12 7.8v.01"/>',
    layers: '<path d="m12 3.8 8.4 4.4L12 12.6 3.6 8.2z"/><path d="m3.6 12.4 8.4 4.4 8.4-4.4M3.6 16.4 12 20.8l8.4-4.4"/>',
    phone: '<rect x="6.6" y="2.8" width="10.8" height="18.4" rx="2.8"/><path d="M10.4 18.4h3.2"/>',
    signal: '<path d="M4 18v-3M9.2 18v-6M14.4 18V8.6M19.6 18V4.6" stroke-width="2.2"/>',
    battery: '<rect x="2.8" y="8" width="16" height="8" rx="2.2"/><path d="M21 10.8v2.4" stroke-width="2.4"/><rect x="5" y="10.2" width="9" height="3.6" rx="1" fill="currentColor" stroke="none"/>',
    chat: '<path d="M4.4 5.6h15.2v10.8h-8l-4.2 3.2v-3.2H4.4z"/>',
    grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2"/><rect x="13.5" y="13.5" width="7" height="7" rx="2"/>',
    spin: '<path d="M12 3.6a8.4 8.4 0 1 0 8.4 8.4"/>',
    link: '<path d="M10 13.8a4 4 0 0 0 5.7 0l2.6-2.6a4 4 0 0 0-5.7-5.7L11.4 6.7"/><path d="M14 10.2a4 4 0 0 0-5.7 0l-2.6 2.6a4 4 0 0 0 5.7 5.7l1.2-1.2"/>',
    inbox: '<path d="M4 13.4 6.4 5h11.2L20 13.4V19a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/><path d="M4 13.4h4.4l1.2 2.4h4.8l1.2-2.4H20"/>',
    camera: '<path d="M4 8.4h3.2l1.4-2.2h6.8l1.4 2.2H20a1.6 1.6 0 0 1 1.6 1.6v8a1.6 1.6 0 0 1-1.6 1.6H4a1.6 1.6 0 0 1-1.6-1.6v-8A1.6 1.6 0 0 1 4 8.4z"/><circle cx="12" cy="13.8" r="3.4"/>',
    mic: '<rect x="9" y="3.6" width="6" height="10.4" rx="3"/><path d="M5.6 11.4a6.4 6.4 0 0 0 12.8 0M12 17.8v3M8.6 20.8h6.8"/>',
    send: '<path d="M4.2 11.4 19.8 4.4l-4.4 15.2-3.8-5.2-7.4-3z"/><path d="m11.6 14.4 4.2-4.4"/>',
    bolt: '<path d="M13.2 3.6 5.8 13.4h5.4l-.6 7 7.6-10h-5.4z"/>',
    settings: '<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
    image: '<rect x="3.4" y="4.6" width="17.2" height="14.8" rx="2.6"/><circle cx="8.4" cy="9.4" r="1.6"/><path d="m4 17 4.8-4.4 3.6 3 2.6-2.2 5 4"/>',
    package: '<path d="m12 3.6 8 4.4v8L12 20.4 4 16V8z"/><path d="m4 8 8 4.4L20 8M12 12.4v8M8 5.8l8 4.4"/>',
    wallet: '<rect x="3.4" y="6" width="17.2" height="13.4" rx="2.8"/><path d="M3.4 9.6h17.2M15.4 14h2.2"/>',
    truck: '<path d="M3.4 6.4h10.2v9.8H3.4zM13.6 10h3.6l3.4 3.6v2.6h-7z"/><circle cx="7.4" cy="17.6" r="1.8"/><circle cx="16.8" cy="17.6" r="1.8"/>',
    drop: '<path d="M12 3.6c3.5 4.4 5.4 7.5 5.4 10.2a5.4 5.4 0 0 1-10.8 0c0-2.7 1.9-5.8 5.4-10.2z"/>',
    cart: '<path d="M3.4 4.8h2.4l2.1 10.4h9.6l1.9-7.2H7.2"/><circle cx="9.4" cy="19" r="1.3"/><circle cx="17" cy="19" r="1.3"/>',
    chevronDown: '<path d="m6.4 9.6 5.6 5.6 5.6-5.6"/>',
    pin: '<path d="M12 17v5M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.3V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.7a2 2 0 0 0-1.1-1.8l-1.8-.9A2 2 0 0 1 15 10.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>'
  };

  function icon(name, cls) {
    return '<svg class="ic' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + (IC[name] || '') + '</svg>';
  }

  function logoMark(size) {
    var s = size || 26;
    return '<img class="logo__mark" src="assets/logo.svg" width="' + s + '" height="' + s + '" alt="" aria-hidden="true" draggable="false">';
  }


  // ícones extras da forma Claude (menu, mais, seta de enviar, lápis)
  IC.more = '<circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/>';
  IC.menu = '<path d="M4 7h16M4 12h16M4 17h16"/>';
  IC.arrowup = '<path d="M12 19V5M6 11l6-6 6 6"/>';
  IC.pencil = '<path d="M4 20l1-4.2L16.4 4.4a2 2 0 0 1 2.8 0l.4.4a2 2 0 0 1 0 2.8L8.2 19z"/><path d="m14.6 6.2 3.2 3.2"/>';
  IC.wave = '<path d="M4 12h2M8 8v8M12 5v14M16 8v8M20 12h0"/>';
  IC.hand = '<path d="M9 11V5.5a1.5 1.5 0 0 1 3 0V10m0-1.5a1.5 1.5 0 0 1 3 0V10m0-.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1.2a5 5 0 0 1-3.8-1.8L4.6 15a1.6 1.6 0 0 1 2.4-2.1L9 15"/>';
  IC.heart = '<path d="M12 20.2 4.9 13a4.6 4.6 0 0 1 6.5-6.5L12 7l.6-.5a4.6 4.6 0 0 1 6.5 6.5z"/>';
  IC.star = '<path d="m12 3.6 2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.8 1-5.8-4.3-4.1 5.9-.9z"/>';
  IC.bell = '<path d="M6.4 16.4h11.2l-1.4-2.2V10a4.2 4.2 0 0 0-8.4 0v4.2zM10 19a2 2 0 0 0 4 0"/>';
  IC.fire = '<path d="M12 3.6c1.2 2.8 4.4 4.4 4.4 8.6a4.4 4.4 0 0 1-8.8 0c0-1.8.8-3.1 1.8-4.4.2 1.6.8 2.4 1.4 2.8.6-2.2.7-4.5 1.2-7z"/>';
  IC.target = '<circle cx="12" cy="12" r="8.4"/><circle cx="12" cy="12" r="4.2"/><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"/>';
  IC.coffee = '<path d="M4.4 8.6h11.2v5.2a4.4 4.4 0 0 1-4.4 4.4H8.8a4.4 4.4 0 0 1-4.4-4.4zM15.6 10h1.6a2.2 2.2 0 0 1 0 4.4h-1.6M7.4 3.6v2M11.4 3.6v2"/>';
  IC.gift = '<rect x="3.6" y="8.4" width="16.8" height="4" rx="1.4"/><path d="M5.2 12.4v7.2h13.6v-7.2M12 8.4v11.2M12 8.4c-3.4 0-4.4-4.8-1.2-4.8 1.2 0 1.2 2.6 1.2 4.8zm0 0c3.4 0 4.4-4.8 1.2-4.8-1.2 0-1.2 2.6-1.2 4.8z"/>';
  IC.book = '<path d="M4 5.4c2.6-.6 5.2-.2 8 1.8 2.8-2 5.4-2.4 8-1.8v13.2c-2.6-.6-5.2-.2-8 1.8-2.8-2-5.4-2.4-8-1.8zM12 7.2v13.2"/>';
  IC.chart = '<path d="M4.4 19.4h15.2M6.8 16V9.6M12 16V5.4M17.2 16v-4.2"/>';
  IC.music = '<path d="M9.4 17.6V6l9-1.8v11.2"/><circle cx="7" cy="17.6" r="2.4"/><circle cx="16" cy="15.4" r="2.4"/>';
  IC.smile = '<circle cx="12" cy="12" r="8.4"/><path d="M8.4 14.2a4.2 4.2 0 0 0 7.2 0M9 9.4v.01M15 9.4v.01"/>';
  IC.leaf = '<path d="M5 19c0-8 5-13 14-14 1 9-4 14-12 14M5 19c2-4 5-7 9-9"/>';
  IC.mail = '<rect x="3.4" y="5.6" width="17.2" height="12.8" rx="2.6"/><path d="m4.2 7.4 7.8 5.8 7.8-5.8"/>';
  IC.dumbbell = '<path d="M4 9v6M7 7.6v8.8M17 7.6v8.8M20 9v6M7 12h10"/>';
  IC.plane = '<path d="m3.8 11.4 16-6.2-4.8 14-2.4-5.4-4.4 2.6.6-4.2z"/>';

  function logo() {
    return '<span class="logo" role="img" aria-label="DougBot"><img class="logo__mark logo__mark--sig" src="assets/logo.svg" width="31" height="31" alt="" aria-hidden="true" draggable="false"><span class="logo__word" aria-hidden="true"><b>Doug</b>Bot</span></span>';
  }

  // ---------- utilidades ----------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function deep(o) { return JSON.parse(JSON.stringify(o)); }
  function $(s, el) { return (el || document).querySelector(s); }
  function $$(s, el) { return Array.prototype.slice.call((el || document).querySelectorAll(s)); }
  function isMobile() { return window.innerWidth < 1080; }
  function norm(s) { return String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }

  function selOf(el) {
    if (!el) return '';
    if (el.id) return '#' + el.id;
    var d = el.dataset || {};
    if (el.tagName === 'A' && el.getAttribute('href')) return 'a[href="' + el.getAttribute('href') + '"]';
    if (d.act) {
      var s = '[data-act="' + d.act + '"]';
      if (d.id) s += '[data-id="' + d.id + '"]';
      else if (d.href) s += '[data-href="' + d.href + '"]';
      else if (d.tpl) s += '[data-tpl="' + d.tpl + '"]';
      else if (d.v) s += '[data-v="' + d.v + '"]';
      else if (d.flow) s += '[data-flow="' + d.flow + '"]';
      else if (d.w) s += '[data-w="' + d.w + '"]';
      return s;
    }
    return '';
  }
  function focusSelector(sel) {
    if (!sel) return false;
    var list;
    try { list = $$(sel); } catch (e) { return false; }
    for (var i = 0; i < list.length; i++) {
      var r = list[i].getBoundingClientRect();
      if (list[i].getClientRects().length && r.width > 0 && r.height > 0) {
        list[i].focus({ preventScroll: true });
        return true;
      }
    }
    return false;
  }

  var COUNTDOWN_TARGET = '2027-01-15T12:00:00-03:00';
  function daysLeft() {
    var ms = new Date(COUNTDOWN_TARGET).getTime() - Date.now();
    return Math.max(0, Math.ceil(ms / 86400000));
  }

  function parseHash() {
    var h = (location.hash || '#/chat').replace(/^#/, '');
    var parts = h.split('?');
    var q = {};
    (parts[1] || '').split('&').filter(Boolean).forEach(function (kv) {
      var p = kv.split('=');
      q[decodeURIComponent(p[0])] = decodeURIComponent(p[1] || '');
    });
    return { path: parts[0] || '/', q: q, raw: h };
  }
  function showToast(msg) {
    var t = $('#toast');
    if (!t) return;
    t.textContent = currentLocale() === 'pt-BR' ? msg : localized(msg);
    t.classList.add('is-on');
    clearTimeout(store.toastTimer);
    store.toastTimer = setTimeout(function () { t.classList.remove('is-on'); }, 4200);
  }



  // ---------- servidor, cache, fila offline e mapeamento de dados ----------
  var HW = {
    orgId: null,
    userId: null,
    user: null,
    locale: 'pt-BR',
    templates: {},
    offline: typeof navigator !== 'undefined' ? !navigator.onLine : false,
    sessionExpired: false,
    flagOff: false,
    booted: false,
    syncing: false,
    retryTimer: null,
    retryAttempts: 0,
    cacheCorrupt: false,
    pollTimer: null,
    bootError: '',
    desktop: false,
    desktopWidgets: {},
    desktopBusy: {}
  };
  function hwBase() { return '/api/app/organizations/' + encodeURIComponent(HW.orgId || '') + '/home-widgets'; }
  function orgBase() { return '/api/app/organizations/' + encodeURIComponent(HW.orgId || ''); }
  function hwKey(suffix) { return 'douggy:' + (HW.orgId || '') + ':' + (HW.userId || '') + ':' + suffix; }
  function desktopBridge() {
    return typeof window !== 'undefined' && !!(window.__agentesDesktop && window.__agentesDesktop.homeWidgets === true && window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function');
  }
  function desktopShell() {
    return typeof window !== 'undefined' && !!(window.__agentesDesktop && window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function');
  }
  function announceDesktopPageReady() {
    if (!desktopShell()) return;
    try {
      window.__TAURI_INTERNALS__.invoke('page_ready', { theme: store.theme === 'light' ? 'light' : 'dark' }).catch(function () {});
    } catch (e) {}
  }
  function desktopInvoke(kind, args) {
    if (!desktopBridge()) return Promise.reject(new Error('DougBot desktop indisponível'));
    return window.__TAURI_INTERNALS__.invoke('this_mac', { request: Object.assign({ kind: kind }, args || {}) });
  }
  function desktopWidgetFor(id) { return (HW.desktopWidgets && HW.desktopWidgets[id]) || null; }
  function refreshDesktopWidgets(forceRender) {
    if (!desktopBridge() || !HW.orgId) { HW.desktopWidgets = {}; return Promise.resolve(); }
    return desktopInvoke('homeWidgetList', { orgId: HW.orgId }).then(function (res) {
      var list = (res && res.widgets) || [];
      var map = {};
      list.forEach(function (item) { if (item && item.widgetId) map[item.widgetId] = item; });
      var changed = JSON.stringify(map) !== JSON.stringify(HW.desktopWidgets);
      HW.desktopWidgets = map;
      if (changed && HW.booted) render();
      else if (changed && forceRender) render();
    }).catch(function () {});
  }
  function notifyDesktopWidget(widgetId) {
    if (!desktopBridge() || !HW.orgId || !widgetId) return;
    try { desktopInvoke('homeWidgetNotifyChange', { orgId: HW.orgId, widgetId: widgetId }).catch(function () {}); } catch (e) {}
  }
  function forgetDesktopWidget(widgetId) {
    if (!desktopBridge() || !HW.orgId || !widgetId) return;
    try { desktopInvoke('homeWidgetForget', { orgId: HW.orgId, widgetId: widgetId }).catch(function () {}); } catch (e) {}
  }
  function desktopManageHTML(w) {
    if (!desktopBridge()) return '';
    var dw = desktopWidgetFor(w.id);
    var busy = !!HW.desktopBusy[w.id];
    var id = esc(w.id);
    var body;
    if (dw) {
      body = '<button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="dw-focus" data-id="' + id + '" data-active="' + (dw.active ? '1' : '0') + '"' + (busy ? ' disabled' : '') + '>' + icon('monitor') + 'Abrir no desktop</button>' +
        '<details class="ovm"><summary class="iconbtn ovm__trigger" aria-label="Mais opções do desktop" title="Mais opções">' + icon('more') + '</summary><div class="ovm__body" role="menu">' +
        '<button type="button" class="ovm__item" role="menuitem" data-act="dw-toggle" data-id="' + id + '" data-active="' + (dw.active ? '1' : '0') + '"' + (busy ? ' disabled' : '') + '>' + icon(dw.active ? 'pause' : 'play') + (dw.active ? 'Desativar no desktop' : 'Ativar no desktop') + '</button>' +
        '<button type="button" class="ovm__item" role="menuitem" data-act="dw-remove" data-id="' + id + '"' + (busy ? ' disabled' : '') + '>' + icon('x') + 'Remover do desktop</button>' +
        '</div></details>';
    } else {
      body = '<button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="dw-add" data-id="' + id + '"' + (busy ? ' disabled' : '') + '>' + icon('monitor') + (busy ? 'Adicionando…' : 'Adicionar ao desktop') + '</button>';
    }
    return '<div class="desktop-row" role="group" aria-label="Desktop">' + body + '</div>';
  }
  function readJSON(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch (e) {
      try { localStorage.removeItem(key); } catch (e2) {}
      return null;
    }
  }
  function writeJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }
  function isServerId(id) { return /^[0-9a-f-]{36}$/i.test(String(id || '')); }
  function num(v, d) { var n = Number(v); return Number.isFinite(n) ? n : (d || 0); }
  function fmtTime(value) {
    if (!value) return '';
    var d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) + ', ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }
  function mkOpId() { return 'op-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10); }

  function api(path, opts) {
    opts = opts || {};
    var method = opts.method || (opts.body !== undefined ? 'POST' : 'GET');
    var init = {
      method: method,
      credentials: 'same-origin',
      headers: Object.assign({ host: undefined, accept: 'application/json' }, opts.headers || {})
    };
    delete init.headers.host;
    if (opts.body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch(path, init).catch(function () {
      var err = new Error('Sem internet'); err.network = true; throw err;
    }).then(function (res) {
      if (res.status === 401) {
        onSessionExpired();
        var uerr = new Error('Sessão expirada'); uerr.unauthorized = true; throw uerr;
      }
      return res.text().then(function (raw) {
        var data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch (e) {}
        if (!res.ok) {
          var er = (data && data.error) || {};
          var err = new Error(er.message || ('Falha (' + res.status + ')'));
          err.status = res.status; err.code = er.code || 'error'; err.params = er.params || {};
          throw err;
        }
        return data;
      });
    });
  }

  function clearLocalData() {
    try {
      var prefix = HW.orgId && HW.userId ? hwKey('') : 'douggy:';
      var keys = [];
      for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf(prefix) === 0) keys.push(k); }
      keys.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) {}
  }
  function onSessionExpired() {
    if (HW.sessionExpired) return;
    HW.sessionExpired = true;
    clearLocalData();
    store.queue = [];
    var app = document.getElementById('app');
    if (app) {
      var back = '/login?redirect=' + encodeURIComponent('/douggy-widgets/index.html' + (HW.orgId ? '?org=' + HW.orgId : ''));
      app.innerHTML = '<div class="app"><div class="maincol"><main class="main" tabindex="-1"><div class="page"><div class="chat-empty"><span class="chat-empty__mark" aria-hidden="true">' + logoMark(40) + '</span><h1 class="chat-empty__title">Sessão expirada</h1><p class="chat-empty__sub">Entre de novo no DougBot para sincronizar seus widgets.</p><a class="dw-btn dw-btn--primary" href="' + back + '">Entrar novamente</a></div></div></main></div></div>';
    }
  }
  function showUnavailable(message) {
    HW.flagOff = true;
    var app = document.getElementById('app');
    if (app) {
      app.innerHTML = '<div class="app"><div class="maincol"><main class="main" tabindex="-1"><div class="page"><div class="chat-empty"><span class="chat-empty__mark" aria-hidden="true">' + logoMark(40) + '</span><h1 class="chat-empty__title">Douggy Widgets está desligado</h1><p class="chat-empty__sub">' + esc(message || 'Este servidor ainda não ligou o recurso (HOME_WIDGETS).') + '</p><a class="dw-btn dw-btn--outline" href="/">Voltar ao DougBot</a></div></div></main></div></div>';
    }
  }
  function showBootError(message) {
    HW.bootError = message || 'Falha ao carregar';
    var app = document.getElementById('app');
    if (app) {
      app.innerHTML = '<div class="app"><div class="maincol"><main class="main" tabindex="-1"><div class="page"><div class="chat-empty"><span class="chat-empty__mark" aria-hidden="true">' + logoMark(40) + '</span><h1 class="chat-empty__title">Não foi possível carregar</h1><p class="chat-empty__sub">' + esc(HW.bootError) + '</p><button type="button" class="dw-btn dw-btn--primary" onclick="location.reload()">Tentar de novo</button></div></div></main></div></div>';
    }
  }

  function queueList() {
    var q = readJSON(hwKey('queue'), []);
    return Array.isArray(q) ? q : [];
  }
  function saveQueue(q) { writeJSON(hwKey('queue'), q); }
  function queueCount(widgetId) { return queueList().filter(function (it) { return it.widgetId === widgetId; }).reduce(function (n, it) { return n + ((it.ops && it.ops.length) || 1); }, 0); }
  function queueTotal() { return queueList().reduce(function (n, it) { return n + ((it.ops && it.ops.length) || 1); }, 0); }

  function scheduleLabel(s) {
    return { quarter: '15 min', half: '30 min', hour: '1 h', day: '1 dia', week: '1 sem', manual: null }[s] || null;
  }
  function normalizeConnector(c, title) {
    if (!c) return null;
    var out = Object.assign({}, c);
    out.widget = title || out.widget || 'Widget';
    out.scope = c.scope === 'read_write' ? 'Ler e alterar' : 'Ler';
    if (!out.hosts && out.host) out.hosts = [out.host];
    if (!out.hosts) out.hosts = [];
    out.id = c.id || 'conector';
    return out;
  }
  function schemaFor(w) {
    var schema = deep((w.spec && w.spec.stateSchema) || {});
    var fields = w.stateFields || [];
    fields.forEach(function (f) {
      var key = f.key; if (!key) return;
      var existing = schema[key] || {};
      if (f.kind === 'counter' || f.type === 'counter') {
        schema[key] = Object.assign({ type: 'counter', min: 0, max: 999, initial: num((w.state || {})[key], existing.initial != null ? existing.initial : 0) }, existing, { type: 'counter', min: f.min != null ? f.min : existing.min != null ? existing.min : 0, max: f.max != null ? f.max : existing.max != null ? existing.max : 999 });
      } else if (f.kind === 'bool' || f.type === 'bool') {
        schema[key] = Object.assign({ type: 'bool', initial: false }, existing, { type: 'bool', initial: existing.initial != null ? existing.initial : false });
      } else if (f.kind === 'text' || f.type === 'text') {
        schema[key] = Object.assign({ type: 'text', initial: '', maxLength: 200 }, existing, { type: 'text', maxLength: f.maxLength != null ? f.maxLength : existing.maxLength != null ? existing.maxLength : 200 });
      } else if (f.kind === 'list' || f.type === 'list') {
        schema[key] = Object.assign({ type: 'list', initial: [], maxItems: 12 }, existing, { type: 'list', maxItems: f.maxItems != null ? f.maxItems : existing.maxItems != null ? existing.maxItems : 12 });
      }
    });
    function field(key, def) { if (!schema[key]) schema[key] = def; }
    var st = w.state || {};
    if (w.tpl === 'placar') {
      field('wins', { type: 'counter', initial: num(w.wins, 0), min: 0, max: 99, label: 'Nosso time' });
      field('losses', { type: 'counter', initial: num(w.losses, 0), min: 0, max: 99, label: 'Outro time' });
      field('p_hist', { type: 'list', initial: Array.isArray(w.p_hist) ? w.p_hist.slice(-20) : [], maxItems: 20, maxLength: 8 });
    } else if (w.tpl === 'agua') {
      field('agua', { type: 'counter', initial: num(w.value != null ? w.value : st.agua, 0), min: 0, max: 20, label: 'Copos hoje' });
      field('goal', { type: 'counter', initial: num(w.goal != null ? w.goal : st.goal, 8), min: 1, max: 16, label: 'Meta' });
      field('habits', { type: 'list', initial: deep(w.habits || []), maxItems: 12, maxLength: 120 });
    } else if (w.tpl === 'habitos') {
      field('habits', { type: 'list', initial: deep(w.habits || st.habits || []), maxItems: 12, maxLength: 120 });
    } else if (w.tpl === 'mercado') {
      field('items', { type: 'list', initial: deep(w.items || []), maxItems: 50, maxLength: 120 });
      field('pao', { type: 'bool', initial: false, label: 'Pão' });
    } else if (w.tpl === 'contagem') {
      field('marcos', { type: 'list', initial: deep(w.marcos || []), maxItems: 20, maxLength: 120 });
    }
    return schema;
  }
  function stateOf(w) {
    var st = deep(w.state || {});
    if (w.tpl === 'placar') {
      st.wins = num(w.wins, num(st.wins, 0));
      st.losses = num(w.losses, num(st.losses, 0));
      st.p_hist = Array.isArray(w.p_hist) ? w.p_hist.slice(-20) : (Array.isArray(st.p_hist) ? st.p_hist : []);
    } else if (w.tpl === 'agua') {
      st.agua = num(w.value != null ? w.value : st.agua, 0);
      st.goal = num(w.goal != null ? w.goal : st.goal, 8);
      st.habits = deep(w.habits || st.habits || []);
    } else if (w.tpl === 'habitos') {
      st.habits = deep(w.habits || st.habits || []);
    } else if (w.tpl === 'mercado') {
      st.items = deep(w.items || st.items || []);
      if (typeof st.pao !== 'boolean') st.pao = false;
    } else if (w.tpl === 'contagem') {
      st.marcos = deep(w.marcos || st.marcos || []);
    }
    var schema = schemaFor(w);
    Object.keys(schema).forEach(function (k) {
      if (st[k] === undefined) {
        var d = schema[k];
        st[k] = d.type === 'counter' ? (d.initial != null ? d.initial : 0) : d.type === 'bool' ? !!d.initial : d.type === 'list' ? [] : (d.initial != null ? d.initial : '');
      }
    });
    return st;
  }
  function hydrateTemplate(w) {
    var st = deep(w.state || {});
    var schema = (w.spec && w.spec.stateSchema) || schemaFor(w);
    Object.keys(schema).forEach(function (k) {
      if (st[k] === undefined) {
        var d = schema[k];
        st[k] = d.type === 'counter' ? (d.initial != null ? d.initial : 0) : d.type === 'bool' ? !!d.initial : d.type === 'list' ? [] : (d.initial != null ? d.initial : '');
      }
    });
    w.state = st;
    w.stateSchema = schema;
    if (w.tpl === 'placar') { w.wins = num(st.wins, 0); w.losses = num(st.losses, 0); w.p_hist = Array.isArray(st.p_hist) ? st.p_hist.slice(-20) : []; if (!Array.isArray(w.undos)) w.undos = []; }
    else if (w.tpl === 'agua') { w.value = num(st.agua, 0); w.goal = num(st.goal, 8); w.habits = Array.isArray(st.habits) ? deep(st.habits) : []; w.w_hist7 = (w.data && w.data.hist7) || w.w_hist7 || [5, 7, 8, 6, 8, 5, 4]; }
    else if (w.tpl === 'habitos') { w.habits = Array.isArray(st.habits) ? deep(st.habits) : []; }
    else if (w.tpl === 'mercado') { w.items = Array.isArray(st.items) ? deep(st.items) : []; }
    else if (w.tpl === 'contagem') { w.marcos = Array.isArray(st.marcos) ? deep(st.marcos) : []; }
    else if (w.tpl === 'pedidos') { w.p_items = deep((w.data && w.data.p_items) || w.p_items || []); }
    return w;
  }
  function mapView(view) {
    var spec = view.spec || {};
    var title = view.title || spec.title || 'Widget';
    var pendingSpec = view.pending && view.pending.spec ? view.pending.spec : null;
    var connectorSrc = (view.permission === 'pending' && pendingSpec && pendingSpec.connector) ? pendingSpec.connector : spec.connector;
    var connector = normalizeConnector(connectorSrc, title);
    if (connector) {
      CONNECTORS[connector.id] = Object.assign({}, CONNECTORS[connector.id] || {}, connector);
    }
    var w = {
      id: view.id,
      name: title,
      tpl: spec.template || 'custom',
      icon: view.icon || spec.icon || 'widgets',
      kind: spec.kind || 'local',
      rev: view.specRev || 1,
      schedule: scheduleLabel(view.schedule),
      status: view.status || 'ok',
      failureCode: view.failureCode || '',
      failureDetail: view.failureDetail || '',
      summary: view.summary || '',
      connector: connector,
      skin: spec.skin || 'paper',
      accent: spec.accent || 'lime',
      density: spec.density === 'detailed' ? 'detailed' : 'visual',
      permission: view.permission || (connector ? 'pending' : 'none'),
      permissionRev: view.permissionRev || 0,
      permissionRequired: !!view.permissionRequired,
      pending: view.pending || null,
      connectorState: view.connectorState || null,
      stateFields: Object.keys(spec.stateSchema || {}).map(function (k) {
        var d = spec.stateSchema[k];
        return Object.assign({ key: k, kind: d.type === 'counter' ? 'counter' : d.type === 'bool' ? 'bool' : d.type === 'text' ? 'text' : 'list' }, d);
      }),
      state: deep(view.state || {}),
      data: deep(view.data || {}),
      blocks: deep(spec.blocks || []),
      history: (view.history || []).map(function (h) { return { rev: h.rev, at: fmtTime(h.at || h.createdAt), note: h.note || '' }; }),
      questionCount: view.questionCount || 0,
      questionLimit: view.questionLimit || 30,
      answerText: view.answer ? view.answer.text : '',
      example: view.example === true,
      prompt: view.prompt || '',
      routine: view.routine || null,
      installations: view.installations || [],
      spec: deep(spec),
      stateSchema: deep(spec.stateSchema || {}),
      actions: deep(spec.actions || {}),
      manifest: view.manifest || null,
      _serverState: deep(view.state || {}),
      stateRev: view.stateRev || 0,
      askOpen: false,
      askLoading: false
    };
    hydrateTemplate(w);
    if (w.example && w.tpl === 'agua' && w.spec && Array.isArray(w.spec.blocks)) {
      w.spec.blocks = w.spec.blocks.map(function (b) { return (b && b.type === 'progress' && typeof b.max === 'number' && b.max > 8) ? Object.assign({}, b, { max: 8 }) : b; });
      w.blocks = deep(w.spec.blocks);
    }
    store.perm[connector ? connector.id : w.id] = w.permission;
    store.questions[w.id] = w.questionCount;
    return w;
  }
  function applyViewToExisting(w, view) {
    var mapped = mapView(view);
    var extras = { undos: w.undos, androidAdded: w.androidAdded, androidSize: w.androidSize, wallpaper: w.wallpaper, askOpen: w.askOpen, askLoading: w.askLoading };
    Object.keys(w).forEach(function (k) { if (!(k in mapped) && !(k in extras)) delete w[k]; });
    Object.keys(mapped).forEach(function (k) { w[k] = mapped[k]; });
    if (extras.undos) w.undos = extras.undos;
    if (extras.androidAdded != null) w.androidAdded = extras.androidAdded;
    if (extras.androidSize) w.androidSize = extras.androidSize;
    if (extras.wallpaper != null) w.wallpaper = extras.wallpaper;
    if (extras.askOpen) w.askOpen = true;
    if (extras.askLoading) w.askLoading = false;
    return w;
  }
  function currentPerm(w) {
    if (!w || !w.connector) return 'granted';
    return w.permission || store.perm[w.connector.id] || 'pending';
  }
  function widgetForConnector(cid) {
    return store.widgets.filter(function (w) { return w.connector && w.connector.id === cid; })[0] || null;
  }
  function activePermitWidget() {
    if (store.permitWidgetId) return widgetById(store.permitWidgetId);
    return widgetForConnector(store.permitW) || null;
  }
  function permitTargetFromEl(el, acid) {
    var wid = el && el.dataset ? (el.dataset.wId || el.dataset.widgetId || '') : '';
    if (wid) return widgetById(wid);
    if (store.permitWidgetId) {
      var sw = widgetById(store.permitWidgetId);
      if (sw) return sw;
    }
    if (el && el.dataset && el.dataset.id) {
      var pw = widgetById(el.dataset.id);
      if (pw) return pw;
    }
    return widgetForConnector(acid) || null;
  }

  function specOf(w) {
    var schema = schemaFor(w);
    var actions = deep((w.spec && w.spec.actions) || w.actions || {});
    if (w.tpl === 'placar' && !actions.reset) actions.reset = { kind: 'reset', label: 'Zerar placar' };
    if (w.tpl === 'agua') {
      if (!actions.drink) actions.drink = { kind: 'state', label: 'Somar um copo', ops: [{ op: 'inc', path: 'agua', by: 1 }] };
      if (!actions.undrink) actions.undrink = { kind: 'state', label: 'Subtrair um copo', ops: [{ op: 'dec', path: 'agua', by: 1 }] };
    }
    if (w.tpl === 'habitos') {
      if (!actions.reset) actions.reset = { kind: 'reset', label: 'Limpar checks de hoje' };
      delete actions.drink;
      delete actions.undrink;
    }
    var spec = {
      version: 1,
      title: w.name || 'Widget',
      icon: w.icon || 'widgets',
      accent: w.accent || 'lime',
      platforms: (w.spec && w.spec.platforms) || ['ios', 'android', 'web'],
      kind: w.kind || 'local',
      template: w.tpl || 'custom',
      skin: w.skin || 'paper',
      ...(w.visual ? { visual: deep(w.visual) } : {}),
      ...(w.animation ? { animation: deep(w.animation) } : {}),
      ...(w.density === 'detailed' ? { density: 'detailed' } : {}),
      example: w.example === true,
      connector: w.connector ? (function () {
        var out = {};
        ['id', 'app', 'scope', 'hosts', 'what', 'cta', 'allowTitle', 'lead', 'bgTitle', 'bgConnector', 'bgService', 'bgWarn'].forEach(function (k) { if (w.connector[k] !== undefined) out[k] = w.connector[k]; });
        if (typeof out.scope !== 'string' || (out.scope !== 'read' && out.scope !== 'read_write')) out.scope = 'read';
        out.hosts = Array.isArray(out.hosts) ? out.hosts.map(function (host) { return String(host).toLowerCase(); }) : [];
        return out;
      })() : null,
      stateSchema: schema,
      actions: actions,
      blocks: deep(w.blocks || [])
    };
    if (w.spec && w.spec.dataSchema) spec.dataSchema = deep(w.spec.dataSchema);
    return spec;
  }

  function updateQueuedBadges() {
    var off = !navigator.onLine || HW.offline;
    $$('[data-sync-badge]').forEach(function (el) {
      var wid = el.dataset.syncWidget || '';
      el.outerHTML = syncBadgeHTML(wid ? widgetById(wid) : null);
    });
    applyLocale();
  }
  function syncBadgeHTML(w) {
    if (HW.sessionExpired) return '';
    var q = w ? queueCount(w.id) : queueTotal();
    var attr = ' data-sync-badge' + (w ? ' data-sync-widget="' + esc(w.id) + '"' : '');
    if (!navigator.onLine || HW.offline) {
      return '<span class="w-sync w-sync--off"' + attr + '><span class="w-sync__txt">' + icon('wifioff') + 'Offline · último salvo</span>' + (q > 0 ? '<span class="w-queue">' + q + ' na fila</span>' : '') + '</span>';
    }
    if (q > 0) {
      return '<div class="w-sync w-sync--off"' + attr + '><span class="w-sync__txt">' + icon('spin', 'spin') + 'Sincronizando ' + q + '…</span><span class="w-queue">' + q + ' na fila</span></div>';
    }
    return '<div class="w-sync"' + attr + '><span class="w-sync__txt">' + icon('check') + 'Sincronizado</span></div>';
  }
  function failureInfo(w) {
    if (!w || (w.status !== 'failed' && w.status !== 'needs_ai')) return null;
    var code = String(w.failureCode || (w.status === 'needs_ai' ? 'needs_ai' : 'failed')).toLowerCase();
    if (/permission|needs_ai/.test(code)) {
      return { tone: 'warn', icon: 'lock', title: 'Permissão necessária', reason: 'Permita o acesso para atualizar este widget.', action: 'permission' };
    }
    if (/budget|orcamento/.test(code)) {
      return { tone: 'err', icon: 'alert', title: 'Sem orçamento para atualizar', reason: 'Os dados mostrados são os últimos salvos. Ajuste o orçamento para retomar.', action: 'refresh' };
    }
    if (/computer|computador/.test(code)) {
      return { tone: 'err', icon: 'alert', title: 'Computador indisponível', reason: 'O computador do DougBot não respondeu. Os dados mostrados são os últimos salvos.', action: 'refresh' };
    }
    if (/connector|conector|token|reconnect/.test(code)) {
      return { tone: 'err', icon: 'unlink', title: 'Conector desconectado', reason: 'Reconecte o app conectado para atualizar. Os dados mostrados são os últimos salvos.', action: 'reconnect' };
    }
    if (/plan|plano|quota/.test(code)) {
      return { tone: 'err', icon: 'alert', title: 'Limite do plano atingido', reason: 'Os dados mostrados são os últimos salvos. Ajuste o plano para retomar a atualização.', action: 'refresh' };
    }
    if (/provider|model|timeout|ia/.test(code)) {
      return { tone: 'err', icon: 'alert', title: 'Não foi possível atualizar', reason: 'O provedor de IA não respondeu. Mostrando o último salvo.', action: 'refresh' };
    }
    if (w.status === 'failed') {
      return { tone: 'err', icon: 'alert', title: 'A atualização falhou', reason: w.failureDetail || 'Não foi possível atualizar, mostrando o último salvo.', action: 'refresh' };
    }
    return { tone: 'warn', icon: 'alert', title: 'Precisa de atenção', reason: w.failureDetail || 'Não foi possível atualizar, mostrando o último salvo.', action: 'refresh' };
  }
  function connectorIsWrite(c) {
    if (!c) return false;
    return c.scope === 'read_write' || String(c.scope || '').toLowerCase().indexOf('alter') >= 0;
  }

  function connectorSealHTML(w) {
    var c = w && w.connector;
    if (!c) return '';
    var app = c.app || w.name || 'app conectado';
    var scope = connectorIsWrite(c) ? 'ler e alterar' : 'ler';
    var disconnected = !!(w.connectorState && w.connectorState.status === 'disconnected') || String(w.failureCode || '').indexOf('connector') >= 0 && String(w.failureCode || '').indexOf('disconnected') >= 0;
    if (disconnected) {
      return '<div class="w-connector-seal w-connector-seal--off" data-connector-seal="' + esc(w.id) + '">' + icon('unlink') + '<span>Conector desconectado · Usa ' + esc(app) + ' · ' + esc(scope) + '</span></div>';
    }
    if (currentPerm(w) === 'granted') {
      return '<div class="w-connector-seal w-connector-seal--ok" data-connector-seal="' + esc(w.id) + '">' + icon('check') + '<span>Conectado ao ' + esc(app) + ' · ' + esc(connectorIsWrite(c) ? 'ler e alterar' : 'só leitura') + '</span></div>';
    }
    return '<div class="w-connector-seal" data-connector-seal="' + esc(w.id) + '">' + icon('link') + '<span>Usa ' + esc(app) + ' · ' + esc(scope) + '</span></div>';
  }

  function permissionCardHTML(w) {
    if (!w || !w.connector || !isServerId(w.connector.id)) return '';
    if (!w.permissionRequired && currentPerm(w) === 'granted') return '';
    if (currentPerm(w) === 'granted') return '';
    var c = normalizeConnector(w.connector, w.name);
    var st = currentPerm(w);
    var app = c.app || w.name;
    var scopeLabel = connectorIsWrite(c) ? 'ler e alterar' : 'ler (só leitura)';
    var sched = w.routine ? (scheduleLabel(w.routine.schedule) || 'manual') : (scheduleLabel(w.schedule) || '1 h');
    var refused = st === 'refused' || st === 'revoked';
    var title = refused ? (st === 'revoked' ? 'Permissão revogada' : 'Permissão não concedida') : 'Permitir acesso a ' + app + '?';
    var chips = '<span class="chip">' + icon('link') + esc(app) + '</span><span class="chip chip--ghost">' + icon('eye') + esc(scopeLabel) + '</span><span class="chip chip--ghost">' + icon('clock') + 'Roda em segundo plano · ' + esc(sched) + '</span>';
    var rows = '<div class="perm-list">' +
      '<div class="perm-row"><span class="perm-row__ico">' + icon('shield') + '</span><div class="perm-row__txt"><b>O que é guardado e onde</b><span>Os dados da última leitura (até 32 KiB) e o resumo ficam na sua conta DougBot, só você vê. Tokens ficam só no servidor, nunca no widget.</span></div></div>' +
      '<div class="perm-row"><span class="perm-row__ico">' + icon('eye') + '</span><div class="perm-row__txt"><b>Somente leitura</b><span>O widget lê dados de ' + esc(app) + '; nada é enviado, postado ou alterado no app.</span></div></div>' +
      '</div>';
    var actions;
    if (refused) {
      actions = '<button type="button" class="dw-btn dw-btn--primary" data-act="perm-allow" data-c="' + esc(c.id) + '" data-w-id="' + esc(w.id) + '" data-mode="inline">' + icon('shield') + 'Permitir de novo</button>';
    } else {
      actions = '<button type="button" class="dw-btn dw-btn--outline" data-act="perm-deny" data-c="' + esc(c.id) + '" data-w-id="' + esc(w.id) + '">Negar</button>' +
        '<button type="button" class="dw-btn dw-btn--primary" data-act="perm-allow" data-c="' + esc(c.id) + '" data-w-id="' + esc(w.id) + '" data-mode="inline">' + icon('shield') + 'Permitir</button>';
    }
    return '<div class="permcard permcard--inline' + (refused ? ' permcard--warn' : '') + '" role="group" aria-label="' + esc(title) + '">' +
      '<div class="permcard__head"><span class="permcard__ico">' + icon(refused ? 'lock' : 'shield') + '</span><h3 class="permcard__title">' + esc(title) + '</h3></div>' +
      '<div class="permcard__body permcard__chips">' + chips + '</div>' + rows +
      '<div class="permcard__actions">' + actions + '</div>' +
      '<div class="permcard__foot"><span class="micro">' + icon('shield') + 'Você pode revogar quando quiser</span></div>' +
    '</div>';
  }

  function widgetStatusBannerHTML(w) {
    var info = failureInfo(w);
    if (!info) return '';
    var paused = !!(w.routine && w.routine.pausedReason);
    var reconnect = info.action === 'reconnect';
    var actions = '<button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="' + (reconnect ? 'reconnect-widget' : 'resolve-widget') + '" data-id="' + esc(w.id) + '">' + icon(reconnect ? 'link' : 'refresh') + (reconnect ? 'Reconectar' : 'Resolver') + '</button>';
    if (w.routine) {
      actions += '<button type="button" class="dw-btn dw-btn--ghost dw-btn--sm" data-act="routine-toggle" data-id="' + esc(w.id) + '">' + icon(paused ? 'refresh' : 'pause') + (paused ? 'Retomar rotina' : 'Pausar rotina') + '</button>';
    }
    return '<div class="w-alert w-alert--' + info.tone + '" role="status" data-w-status="' + esc(w.id) + '" data-status="' + esc(w.status) + '">' +
      '<span class="w-alert__ico">' + icon(info.icon) + '</span>' +
      '<div class="w-alert__txt"><b>' + esc(info.title) + '</b><span>' + esc(info.reason) + '</span>' +
      '<div class="w-alert__chips"><span class="chip chip--warn">' + icon('alert') + 'Desatualizado</span>' + (paused ? '<span class="chip chip--ghost">' + icon('pause') + 'Rotina pausada</span>' : '') + '</div></div>' +
      '<div class="w-alert__actions">' + actions + '</div>' +
    '</div>';
  }
  function cacheState() {
    if (!HW.booted || HW.sessionExpired || !HW.orgId || !HW.userId) return;
    try {
      writeJSON(hwKey('cache'), { at: Date.now(), widgets: store.widgets, convs: store.chat.convs, active: store.chat.active });
      writeJSON(hwKey('convs'), store.chat.convs);
      writeJSON(hwKey('activeConv'), store.chat.active || 'novo');
    } catch (e) {}
  }

  function queueOps(w, ops) {
    if (!w || !Array.isArray(ops) || ops.length === 0) return;
    var normalized = ops.map(function (op) {
      var copy = Object.assign({ at: new Date().toISOString() }, op);
      if (!copy.opId) copy.opId = mkOpId();
      return copy;
    });
    var q = queueList();
    q.push({ widgetId: w.id, ops: normalized });
    saveQueue(q);
    cacheState();
    updateQueuedBadges();
    if (navigator.onLine) flushQueue();
  }
  function applyCanonicalState(w, state, stateRev) {
    w.state = deep(state || {});
    if (typeof stateRev === 'number') w.stateRev = stateRev;
    w._serverState = deep(w.state);
    hydrateTemplate(w);
    store.questions[w.id] = w.questionCount;
    cacheState();
    notifyDesktopWidget(w.id);
    refreshWidgets();
    updateQueuedBadges();
    if (parseHash().path === '/widgets' || parseHash().path === '/widget') render();
  }
  var flushing = null;
  function flushQueue() {
    if (flushing) return flushing;
    if (HW.syncing || HW.sessionExpired || !HW.booted) return Promise.resolve();
    if (!navigator.onLine) { HW.offline = true; updateQueuedBadges(); return Promise.resolve(); }
    var q = queueList();
    if (q.length === 0) { updateQueuedBadges(); return Promise.resolve(); }
    if (HW.retryTimer) { clearTimeout(HW.retryTimer); HW.retryTimer = null; }
    HW.syncing = true;
    updateQueuedBadges();
    var byWidget = {};
    var order = [];
    q.forEach(function (item) {
      if (!item || !item.widgetId || !Array.isArray(item.ops)) return;
      if (!byWidget[item.widgetId]) { byWidget[item.widgetId] = []; order.push(item.widgetId); }
      byWidget[item.widgetId] = byWidget[item.widgetId].concat(item.ops);
    });
    var failed = [];
    var firstError = null;
    var retryable = false;
    flushing = (async function () {
      for (var i = 0; i < order.length; i++) {
        var wid = order[i];
        var w = widgetById(wid);
        if (!w) { continue; }
        try {
          var res = await api(hwBase() + '/' + wid + '/state', { method: 'POST', body: { ops: byWidget[wid] } });
          applyCanonicalState(w, res.state, res.stateRev);
        } catch (e) {
          if (e && e.unauthorized) { failed = []; break; }
          if (e && e.network) { failed.push({ widgetId: wid, ops: byWidget[wid] }); retryable = true; }
          else if (e && e.status === 404) { /* widget deleted elsewhere: drop */ }
          else if (e && e.status === 422) { firstError = e; /* invalid op: drop so the queue cannot jam */ }
          else if (e && e.status >= 500) { failed.push({ widgetId: wid, ops: byWidget[wid] }); retryable = true; }
          else { firstError = firstError || e; failed.push({ widgetId: wid, ops: byWidget[wid] }); }
        }
      }
      if (HW.sessionExpired) {
        try { localStorage.removeItem(hwKey('queue')); } catch (e) {}
        HW.syncing = false;
        flushing = null;
        return;
      }
      var current = queueList();
      // Anything appended while the flush was in flight stays; failed batches are kept once.
      var handled = {};
      order.forEach(function (wid) { handled[wid] = true; });
      var appended = current.filter(function (item) { return item && !handled[item.widgetId]; });
      saveQueue(appended.concat(failed));
      HW.syncing = false;
      flushing = null;
      cacheState();
      updateQueuedBadges();
      if (navigator.onLine && !HW.sessionExpired && retryable) {
        HW.retryAttempts = (HW.retryAttempts || 0) + 1;
        var delay = Math.min(30000, 1500 * Math.pow(2, Math.min(HW.retryAttempts - 1, 4)));
        if (HW.retryTimer) clearTimeout(HW.retryTimer);
        HW.retryTimer = setTimeout(function () {
          HW.retryTimer = null;
          if (navigator.onLine && !HW.sessionExpired && queueTotal() > 0) flushQueue();
        }, delay);
        showToast('Não foi possível atualizar, mostrando o último salvo.');
      } else if (!firstError && failed.length === 0 && !retryable) {
        resetSyncRetry();
      }
      if (navigator.onLine && queueTotal() > 0 && !firstError && failed.length === 0 && !retryable) setTimeout(flushQueue, 200);
      if (firstError) showToast(firstError.message || 'Não foi possível sincronizar');
    })();
    return flushing;
  }
  function resetSyncRetry() {
    HW.retryAttempts = 0;
    if (HW.retryTimer) { clearTimeout(HW.retryTimer); HW.retryTimer = null; }
  }
  function stateDiffOps(w) {
    var next = stateOf(w);
    var prev = w._serverState || {};
    var schema = schemaFor(w);
    var ops = [];
    Object.keys(schema).forEach(function (key) {
      var a = JSON.stringify(prev[key]);
      var b = JSON.stringify(next[key]);
      if (a !== b) ops.push({ opId: mkOpId(), path: key, op: 'set', value: next[key], at: new Date().toISOString() });
    });
    return ops;
  }
  function syncStateDiff(w) {
    var ops = stateDiffOps(w);
    if (ops.length) queueOps(w, ops);
  }

  async function persistSpec(w, note) {
    var spec = specOf(w);
    var body = { spec: spec, title: w.name, prompt: w.prompt || '', note: note || 'Editado', schedule: w.kind === 'live' ? undefined : 'manual' };
    var res;
    if (isServerId(w.id)) {
      res = await api(hwBase() + '/' + w.id + '/spec', { method: 'PUT', body: body });
    } else {
      body.schedule = w.schedule || (w.kind === 'live' ? 'hour' : 'manual');
      res = await api(hwBase(), { method: 'POST', body: body });
    }
    if (!res || !res.widget) throw new Error('Resposta inválida do servidor');
    return res.widget;
  }
  async function persistWidgetEdit(w, note) {
    try {
      var localState = stateOf(w);
      var pendingOps = stateDiffOps(w);
      var view = await persistSpec(w, note);
      applyViewToExisting(w, view);
      if (pendingOps.length) {
        w.state = deep(localState);
        hydrateTemplate(w);
        w._serverState = deep(view.state || {});
        queueOps(w, pendingOps);
      }
      cacheState();
      notifyDesktopWidget(w.id);
      if (view.pending) showToast('Mudança amplia permissões · aguardando você permitir');
      return view;
    } catch (e) {
      if (e && e.unauthorized) return null;
      showToast(e && e.network ? 'Sem internet: mudança não sincronizada' : (e.message || 'Não foi possível salvar'));
      return null;
    }
  }
  async function apiCreateTemplate(tpl, opts) {
    opts = opts || {};
    var body = { template: tpl, platform: opts.platform || 'web', note: opts.note || ('Criado do modelo ' + ((HW.templates[tpl] && HW.templates[tpl].name) || tpl)) };
    if (opts.example === false) body.example = false;
    var res = await api(hwBase(), { method: 'POST', body: body });
    return mapView(res.widget);
  }
  async function setPermissionForWidget(w, action, options) {
    if (!w) { showToast('Widget não encontrado'); return null; }
    try {
      var res = await api(hwBase() + '/' + w.id + '/permission', { method: 'POST', body: { action: action } });
      applyViewToExisting(w, res.widget);
      store.perm[w.connector ? w.connector.id : w.id] = w.permission;
      notifyDesktopWidget(w.id);
      // refresh data after grant
      try {
        var list = await api(hwBase());
        var fresh = (list.widgets || []).filter(function (v) { return v.id === w.id; })[0];
        if (fresh) applyViewToExisting(w, fresh);
      } catch (e) {}
      await reconcileFromServer(true);
      return res.widget;
    } catch (e) {
      if (e && e.unauthorized) return null;
      showToast(e && e.network ? 'Sem internet: permissão não alterada' : (e.message || 'Não foi possível alterar a permissão'));
      return null;
    }
  }
  async function askWidget(w) {
    if (!w || w.askLoading) return;
    if (!navigator.onLine) { showToast('Perguntar precisa de internet'); return; }
    var q = w.tpl === 'pedidos' ? 'O que vendeu mais hoje?' : w.tpl === 'reuniao' ? 'Quando é a próxima reunião?' : w.tpl === 'agua' ? 'Quantos copos de água hoje?' : w.tpl === 'habitos' ? 'Quantos hábitos eu já marquei hoje?' : w.tpl === 'placar' ? 'Como está o placar?' : w.tpl === 'mercado' ? 'O que falta comprar?' : 'Resuma este widget.';
    w.askLoading = true;
    refreshWidgets();
    try {
      var res = await api(hwBase() + '/' + w.id + '/ask', { method: 'POST', body: { question: q } });
      w.answerText = res.answer;
      w.questionCount = res.used;
      store.questions[w.id] = res.used;
      w.askOpen = true;
      w.askLoading = false;
      cacheState();
      notifyDesktopWidget(w.id);
      render();
      showToast('Pergunta respondida · ' + res.used + ' de ' + res.limit + ' hoje');
    } catch (e) {
      w.askLoading = false;
      if (e && e.unauthorized) return;
      if (e && e.code === 'home_widget.question_limit') {
        w.questionCount = 30; store.questions[w.id] = 30;
        showToast('Limite de 30 perguntas por dia atingido. Renova amanhã às 00:00.');
        render(); return;
      }
      if (e && e.code === 'home_widget.permission_required') { showToast('Permita o acesso ao widget antes de perguntar.'); render(); return; }
      showToast(e && e.network ? 'Perguntar precisa de internet' : (e.message || 'Não foi possível perguntar'));
      render();
    }
  }
  async function runWidgetAction(w, actionKey, confirm) {
    if (!navigator.onLine) { showToast('Esta ação precisa de internet'); return null; }
    try {
      var res = await api(hwBase() + '/' + w.id + '/actions/' + encodeURIComponent(actionKey), { method: 'POST', body: { confirm: confirm === true } });
      if (res && res.status === 'pending_confirmation') {
        store.modal = { type: 'confirm_action', id: w.id, actionKey: actionKey, message: res.message || 'Confirmar ação?', focusReturn: store.lastActSel || '' };
        render();
        return res;
      }
      if (res && res.dataPatch) { w.data = deep(res.dataPatch); hydrateTemplate(w); }
      if (res && res.state && typeof res.stateRev === 'number') applyCanonicalState(w, res.state, res.stateRev);
      notifyDesktopWidget(w.id);
      showToast(res && res.message ? res.message : 'Ação concluída');
      await reconcileFromServer(true);
      render();
      return res;
    } catch (e) {
      if (e && e.unauthorized) return null;
      if (e && e.code === 'home_widget.permission_required') { showToast('Permissão necessária para esta ação.'); go('#/permitir?w=' + (w.connector ? w.connector.id : '') + (w.connector && w.connector.id === 'pedidos' ? '&bg=1' : '')); return null; }
      showToast(e && e.network ? 'Esta ação precisa de internet' : (e.message || 'Ação recusada'));
      return null;
    }
  }

  function normalizeConvs(convs, widgets) {
    var byTpl = {};
    widgets.forEach(function (w) { if (w.tpl && !byTpl[w.tpl]) byTpl[w.tpl] = w.id; });
    Object.keys(convs).forEach(function (k) {
      var c = convs[k];
      if (!c || !Array.isArray(c.msgs)) return;
      if (c.widgetId && !widgetById(c.widgetId)) c.widgetId = byTpl[c.widgetId] || null;
      c.msgs.forEach(function (m) {
        if (!m) return;
        if (m.widgetId && !widgetById(m.widgetId)) m.widgetId = byTpl[m.widgetId] || null;
        if (m.type === 'perm' && m.connector) {
          var mw = m.widgetId ? widgetById(m.widgetId) : null;
          if (mw && mw.connector && CONNECTORS[mw.connector.id]) m.connector = mw.connector.id;
        }
      });
    });
  }
  async function seedExamples() {
    var created = [];
    var tpls = ['reuniao', 'agua', 'pedidos', 'mercado'];
    for (var i = 0; i < tpls.length; i++) {
      try { created.push(await apiCreateTemplate(tpls[i], { platform: 'web', note: 'Modelo de exemplo' })); } catch (e) { if (e && e.unauthorized) throw e; }
    }
    try { localStorage.setItem(hwKey('seeded'), String(Date.now())); } catch (e) {}
    return created;
  }
  function startPolling() {
    if (HW.pollTimer) clearInterval(HW.pollTimer);
    HW.pollTimer = setInterval(function () {
      if (document.hidden || HW.sessionExpired || HW.flagOff || !navigator.onLine || HW.syncing || queueTotal() > 0) return;
      if (parseHash().path.indexOf('/editor/') === 0) return;
      reconcileFromServer();
      if (desktopBridge()) refreshDesktopWidgets();
    }, 5000);
  }
  async function reconcileFromServer(force) {
    if (!HW.booted || HW.sessionExpired || HW.flagOff || !navigator.onLine) return;
    if (!force && HW.syncing) return;
    try {
      var data = await api(hwBase());
      var list = (data && data.widgets) || [];
      var changed = false;
      var seen = {};
      list.forEach(function (view) {
        seen[view.id] = true;
        var local = widgetById(view.id);
        if (local && queueCount(view.id) > 0 && !force) return;
        if (local) {
          var before = JSON.stringify([local.rev, local.stateRev, local.permission, local.name, local.data, local.state, local.questionCount]);
          applyViewToExisting(local, view);
          var after = JSON.stringify([local.rev, local.stateRev, local.permission, local.name, local.data, local.state, local.questionCount]);
          if (before !== after) changed = true;
        } else {
          store.widgets.push(mapView(view));
          changed = true;
        }
      });
      store.widgets = store.widgets.filter(function (w) {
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
        if (parseHash().path.indexOf('/editor/') !== 0) { render(); } else { refreshWidgets(); }
      }
    } catch (e) {
      if (e && e.network) { HW.offline = true; updateQueuedBadges(); }
    }
  }
  function StoreCleanupConversation(widgetId) {
    Object.keys(store.chat.convs).forEach(function (k) {
      var c = store.chat.convs[k];
      if (c.widgetId === widgetId) c.widgetId = null;
      (c.msgs || []).forEach(function (m) { if (m && m.widgetId === widgetId) m.widgetId = null; });
    });
  }

  function loadCachedOffline() {
    var last = readJSON('douggy:last', null);
    if (!last || !last.orgId || !last.userId) return false;
    HW.orgId = last.orgId; HW.userId = last.userId; HW.offline = true;
    var cached = readJSON('douggy:' + HW.orgId + ':' + HW.userId + ':cache', null);
    if (!cached || !Array.isArray(cached.widgets)) return false;
    store.widgets = cached.widgets.map(function (w) {
      w.connector = normalizeConnector(w.connector, w.name);
      if (w.connector) CONNECTORS[w.connector.id] = Object.assign({}, CONNECTORS[w.connector.id] || {}, w.connector);
      if (!w._serverState) w._serverState = deep(w.state || {});
      hydrateTemplate(w);
      return w;
    });
    var storedConvs = readJSON('douggy:' + HW.orgId + ':' + HW.userId + ':convs', null);
    if (!storedConvs && cached.convs && typeof cached.convs === 'object') storedConvs = cached.convs;
    var convs = storedConvs && typeof storedConvs === 'object' ? storedConvs : seedConvs();
    if (!convs.novo) convs.novo = { id: 'novo', title: 'Nova conversa', msgs: [], widgetId: null, pending: null, building: null };
    normalizeConvs(convs, store.widgets);
    store.chat.convs = convs;
    var savedActiveOff = readJSON('douggy:' + HW.orgId + ':' + HW.userId + ':activeConv', 'novo');
    store.chat.active = convs[savedActiveOff] ? savedActiveOff : 'novo';
    HW.booted = true;
    if (!location.hash) location.hash = '#/chat';
    store.lastHash = location.hash;
    render();
    refreshDesktopWidgets();
    requestAnimationFrame(function () { requestAnimationFrame(announceDesktopPageReady); });
    return true;
  }

  // ---------- i18n: 14 idiomas do DougBot, com fallback por string ----------
  var UI_LOCALES = ['en', 'pt-BR', 'es', 'fr', 'de', 'it', 'nl', 'ja', 'ko', 'zh-Hans', 'id', 'tr', 'pl', 'ru'];
  function normLocale(raw) {
    var tag = String(raw || '').trim().replace(/_/g, '-').toLowerCase();
    if (!tag) return 'en';
    if (tag.indexOf('pt') === 0) return 'pt-BR';
    if (tag.indexOf('zh') === 0) return 'zh-Hans';
    if (tag === 'in') return 'id';
    var base = tag.split('-')[0];
    var hit = UI_LOCALES.filter(function (c) { return c.toLowerCase().split('-')[0] === base; })[0];
    return hit || 'en';
  }
  var UI = {
    en: {
      'Nova conversa': 'New chat', 'Criar widget': 'Create widget', 'CONVERSAS DE EXEMPLO': 'EXAMPLE CHATS', 'Widgets': 'Widgets',
      'Ajustes · Widgets': 'Settings · Widgets', 'Estados e erros': 'States and errors', 'Atalhos Android': 'Android shortcuts',
      'Pergunte ou peça um widget…': 'Ask or describe a widget…', 'No que posso ajudar?': 'How can I help?',
      'Widgets para a Tela de Início': 'Home screen widgets', 'Criar um widget para a Tela de Início': 'Create a home screen widget',
      'Ver meus widgets': 'See my widgets', 'Contador de água': 'Water counter', 'Pedidos da planilha': 'Spreadsheet orders',
      'Placar do jogo': 'Game score', 'Próxima reunião': 'Next meeting', 'Mercado por corredor': 'Market by aisle',
      'Contagem regressiva': 'Countdown', 'Widget · Só você': 'Widget · Only you', 'Editar visualmente': 'Edit visually',
      'Diga ao DougBot o que mudar': 'Tell DougBot what to change', 'Adicionar à Tela de Início': 'Add to Home Screen',
      'Permitir acesso?': 'Allow access?', 'Permitir': 'Allow', 'Negar': 'Deny', 'Agora não': 'Not now', 'Ver detalhes': 'See details',
      'Recusar': 'Decline', 'Voltar ao chat': 'Back to chat', 'Criar pelo chat': 'Create by chat', 'Criar do zero': 'Start blank',
      'Usar modelo': 'Use template', 'Salvar nova versão': 'Save new version', 'Salvar': 'Save', 'Apagar widget': 'Delete widget',
      'Cancelar': 'Cancel', 'Exemplo': 'Example', 'Estado local': 'Local state', 'Perguntar ao DougBot': 'Ask DougBot',
      'Perguntar': 'Ask', 'Perguntar aos pedidos': 'Ask the orders', 'Limite de 5 widgets': '5-widget limit',
      'Você chegou ao limite de 5 widgets': 'You reached the 5-widget limit',
      'Apague um widget para abrir espaço: estado, versões e rotina do apagado somem da conta. Nada é criado pela metade.':
        'Delete a widget to make room: its state, versions and routine leave the account. Nothing is saved half-way.',
      'Sincronizado': 'Synced', 'Offline · último salvo': 'Offline · last saved', 'Sessão expirada': 'Session expired',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'Sign in to DougBot again to sync your widgets.',
      'Entrar novamente': 'Sign in again', 'Pular para o conteúdo': 'Skip to content', 'Abrir menu': 'Open menu',
      'Enviar': 'Send', 'Pequeno': 'Small', 'Médio': 'Medium', 'Grande': 'Large', 'Extra grande (iOS 27+)': 'Extra large (iOS 27+)',
      'Só você vê · exemplo': 'Only you see it · example', 'Tentar de novo': 'Try again', 'Voltar ao DougBot': 'Back to DougBot',
      'Fechar painel do widget': 'Close widget panel', 'Voltar para a conversa': 'Back to chat', 'Opções do widget': 'Widget options',
      'Permissões': 'Permissions', 'Permissão concedida': 'Permission granted', 'Permissão necessária': 'Permission needed',
      'Revogar permissão': 'Revoke permission', 'Voltar ao chat': 'Back to chat', 'Ver permissão': 'See permission',
      'Perguntar à IA': 'Ask AI', 'Adicionado à Tela de Início': 'Added to Home Screen', 'Remover do exemplo': 'Remove from example',
      'Criar primeiro widget pelo chat': 'Create your first widget by chat', 'Ver modelos em Ajustes › Widgets': 'See templates in Settings › Widgets',
      'Criar do zero no editor': 'Start blank in the editor', 'Seus widgets': 'Your widgets', 'Estado vazio': 'Empty state',
      'Nome do widget': 'Widget name', 'Blocos': 'Blocks', 'Propriedades': 'Properties', 'Versões': 'Versions',
      'Editor visual': 'Visual editor', 'Modelos prontos': 'Ready-made templates', 'Voltar ao chat': 'Back to chat',
      'Perguntar sobre este widget': 'Ask about this widget', 'Fechar resposta': 'Close answer', 'Resposta do DougBot': 'DougBot answer',
      'RESPOSTA DO DOUGBOT': 'DOUGBOT ANSWER', 'Hoje': 'Today', 'Falta 1': '1 left', 'Faltam': 'Left', 'itens': 'items', 'item': 'item',
      'Perguntar precisa de internet': 'Asking needs internet', 'Sem internet: criar um widget precisa de conexão.': 'No internet: creating a widget needs a connection.',
      'Sem internet: apagar o widget precisa de conexão.': 'No internet: deleting the widget needs a connection.',
      'Limite de 30 perguntas por dia atingido. Renova amanhã às 00:00.': 'Daily limit of 30 questions reached. Renews tomorrow at 00:00.',
      'Permita o acesso ao widget antes de perguntar.': 'Allow the widget before asking.', 'Apagar precisa de internet': 'Deleting needs internet',
      'Esta ação precisa de internet': 'This action needs internet', 'Confirmar ação': 'Confirm action', 'Confirmar': 'Confirm',
      'Fechar': 'Close', 'Tentar de novo': 'Try again', 'Atualizar': 'Refresh', 'Recomeçar do passo 1': 'Restart from step 1',
      'Anterior': 'Previous', 'Próximo passo': 'Next step', 'Voltar ao widget': 'Back to widget', 'Escolher': 'Choose',
      'Segurar Tela de Início': 'Hold Home Screen', 'Editar': 'Edit', 'Adicionar Widget': 'Add Widget', 'Deslizar → Widgets': 'Swipe → Widgets'
    },
    es: {
      'Nova conversa': 'Nueva conversación', 'Criar widget': 'Crear widget', 'CONVERSAS DE EXEMPLO': 'CONVERSACIONES DE EJEMPLO', 'Widgets': 'Widgets',
      'Ajustes · Widgets': 'Ajustes · Widgets', 'Estados e erros': 'Estados y errores', 'Atalhos Android': 'Atajos Android',
      'Pergunte ou peça um widget…': 'Pregunta o pide un widget…', 'No que posso ajudar?': '¿En qué puedo ayudar?',
      'Widgets para a Tela de Início': 'Widgets para la pantalla de inicio', 'Criar um widget para a Tela de Início': 'Crear un widget para la pantalla de inicio',
      'Ver meus widgets': 'Ver mis widgets', 'Contador de água': 'Contador de agua', 'Pedidos da planilha': 'Pedidos de la hoja',
      'Placar do jogo': 'Marcador del juego', 'Próxima reunião': 'Próxima reunión', 'Mercado por corredor': 'Mercado por pasillo',
      'Contagem regressiva': 'Cuenta regresiva', 'Widget · Só você': 'Widget · Solo tú', 'Editar visualmente': 'Editar visualmente',
      'Diga ao DougBot o que mudar': 'Dile a DougBot qué cambiar', 'Adicionar à Tela de Início': 'Añadir a la pantalla de inicio',
      'Permitir acesso?': '¿Permitir acceso?', 'Permitir': 'Permitir', 'Negar': 'Denegar', 'Agora não': 'Ahora no', 'Ver detalhes': 'Ver detalles',
      'Recusar': 'Rechazar', 'Voltar ao chat': 'Volver al chat', 'Criar pelo chat': 'Crear por chat', 'Criar do zero': 'Empezar en blanco',
      'Usar modelo': 'Usar plantilla', 'Salvar nova versão': 'Guardar nueva versión', 'Salvar': 'Guardar', 'Apagar widget': 'Eliminar widget',
      'Cancelar': 'Cancelar', 'Exemplo': 'Ejemplo', 'Estado local': 'Estado local', 'Perguntar ao DougBot': 'Preguntar a DougBot',
      'Perguntar': 'Preguntar', 'Perguntar aos pedidos': 'Preguntar a los pedidos', 'Limite de 5 widgets': 'Límite de 5 widgets',
      'Você chegou ao limite de 5 widgets': 'Llegaste al límite de 5 widgets', 'Sincronizado': 'Sincronizado',
      'Offline · último salvo': 'Sin conexión · último guardado', 'Sessão expirada': 'Sesión expirada',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'Inicia sesión de nuevo en DougBot para sincronizar tus widgets.',
      'Entrar novamente': 'Iniciar sesión de nuevo', 'Pular para o conteúdo': 'Saltar al contenido', 'Abrir menu': 'Abrir menú',
      'Enviar': 'Enviar', 'Pequeno': 'Pequeño', 'Médio': 'Mediano', 'Grande': 'Grande', 'Extra grande (iOS 27+)': 'Extra grande (iOS 27+)',
      'Só você vê · exemplo': 'Solo tú lo ves · ejemplo', 'Tentar de novo': 'Intentar de nuevo', 'Voltar ao DougBot': 'Volver a DougBot'
    },
    fr: {
      'Nova conversa': 'Nouvelle conversation', 'Criar widget': 'Créer un widget', 'CONVERSAS DE EXEMPLO': 'CONVERSATIONS D’EXEMPLE', 'Widgets': 'Widgets',
      'Ajustes · Widgets': 'Réglages · Widgets', 'Estados e erros': 'États et erreurs', 'Atalhos Android': 'Raccourcis Android',
      'Pergunte ou peça um widget…': 'Posez une question ou demandez un widget…', 'No que posso ajudar?': 'Comment puis-je aider ?',
      'Widgets para a Tela de Início': 'Widgets pour l’écran d’accueil', 'Criar um widget para a Tela de Início': 'Créer un widget pour l’écran d’accueil',
      'Ver meus widgets': 'Voir mes widgets', 'Contador de água': 'Compteur d’eau', 'Pedidos da planilha': 'Commandes du tableur',
      'Placar do jogo': 'Tableau de score', 'Próxima reunião': 'Prochaine réunion', 'Mercado por corredor': 'Marché par rayon',
      'Contagem regressiva': 'Compte à rebours', 'Widget · Só você': 'Widget · Vous seul', 'Editar visualmente': 'Modifier visuellement',
      'Diga ao DougBot o que mudar': 'Dites à DougBot quoi changer', 'Adicionar à Tela de Início': 'Ajouter à l’écran d’accueil',
      'Permitir acesso?': 'Autoriser l’accès ?', 'Permitir': 'Autoriser', 'Negar': 'Refuser', 'Agora não': 'Pas maintenant', 'Ver detalhes': 'Voir les détails',
      'Recusar': 'Refuser', 'Voltar ao chat': 'Retour au chat', 'Criar pelo chat': 'Créer par chat', 'Criar do zero': 'Partir de zéro',
      'Usar modelo': 'Utiliser un modèle', 'Salvar nova versão': 'Enregistrer la version', 'Salvar': 'Enregistrer', 'Apagar widget': 'Supprimer le widget',
      'Cancelar': 'Annuler', 'Exemplo': 'Exemple', 'Estado local': 'État local', 'Perguntar ao DougBot': 'Demander à DougBot',
      'Perguntar': 'Demander', 'Perguntar aos pedidos': 'Demander aux commandes', 'Limite de 5 widgets': 'Limite de 5 widgets',
      'Você chegou ao limite de 5 widgets': 'Vous avez atteint la limite de 5 widgets', 'Sincronizado': 'Synchronisé',
      'Offline · último salvo': 'Hors ligne · dernier enregistré', 'Sessão expirada': 'Session expirée',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'Reconnectez-vous à DougBot pour synchroniser vos widgets.',
      'Entrar novamente': 'Se reconnecter', 'Pular para o conteúdo': 'Aller au contenu', 'Abrir menu': 'Ouvrir le menu',
      'Enviar': 'Envoyer', 'Pequeno': 'Petit', 'Médio': 'Moyen', 'Grande': 'Grand', 'Extra grande (iOS 27+)': 'Très grand (iOS 27+)',
      'Só você vê · exemplo': 'Vous seul le voyez · exemple', 'Tentar de novo': 'Réessayer', 'Voltar ao DougBot': 'Retour à DougBot'
    },
    de: {
      'Nova conversa': 'Neuer Chat', 'Criar widget': 'Widget erstellen', 'CONVERSAS DE EXEMPLO': 'BEISPIELGESPRÄCHE', 'Widgets': 'Widgets',
      'Ajustes · Widgets': 'Einstellungen · Widgets', 'Estados e erros': 'Zustände und Fehler', 'Atalhos Android': 'Android-Verknüpfungen',
      'Pergunte ou peça um widget…': 'Frage oder beschreibe ein Widget…', 'No que posso ajudar?': 'Wie kann ich helfen?',
      'Widgets para a Tela de Início': 'Widgets für den Startbildschirm', 'Criar um widget para a Tela de Início': 'Startbildschirm-Widget erstellen',
      'Ver meus widgets': 'Meine Widgets ansehen', 'Contador de água': 'Wasserzähler', 'Pedidos da planilha': 'Tabellenbestellungen',
      'Placar do jogo': 'Spielstand', 'Próxima reunião': 'Nächstes Meeting', 'Mercado por corredor': 'Markt nach Gang',
      'Contagem regressiva': 'Countdown', 'Widget · Só você': 'Widget · Nur für dich', 'Editar visualmente': 'Visuell bearbeiten',
      'Diga ao DougBot o que mudar': 'Sag DougBot, was sich ändern soll', 'Adicionar à Tela de Início': 'Zum Startbildschirm hinzufügen',
      'Permitir acesso?': 'Zugriff erlauben?', 'Permitir': 'Erlauben', 'Negar': 'Ablehnen', 'Agora não': 'Jetzt nicht', 'Ver detalhes': 'Details ansehen',
      'Recusar': 'Ablehnen', 'Voltar ao chat': 'Zurück zum Chat', 'Criar pelo chat': 'Per Chat erstellen', 'Criar do zero': 'Leer starten',
      'Usar modelo': 'Vorlage verwenden', 'Salvar nova versão': 'Neue Version speichern', 'Salvar': 'Speichern', 'Apagar widget': 'Widget löschen',
      'Cancelar': 'Abbrechen', 'Exemplo': 'Beispiel', 'Estado local': 'Lokaler Zustand', 'Perguntar ao DougBot': 'DougBot fragen',
      'Perguntar': 'Fragen', 'Perguntar aos pedidos': 'Bestellungen fragen', 'Limite de 5 widgets': 'Limit von 5 Widgets',
      'Você chegou ao limite de 5 widgets': 'Du hast das Limit von 5 Widgets erreicht', 'Sincronizado': 'Synchronisiert',
      'Offline · último salvo': 'Offline · zuletzt gespeichert', 'Sessão expirada': 'Sitzung abgelaufen',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'Melde dich erneut bei DougBot an, um deine Widgets zu synchronisieren.',
      'Entrar novamente': 'Erneut anmelden', 'Pular para o conteúdo': 'Zum Inhalt springen', 'Abrir menu': 'Menü öffnen',
      'Enviar': 'Senden', 'Pequeno': 'Klein', 'Médio': 'Mittel', 'Grande': 'Groß', 'Extra grande (iOS 27+)': 'Extra groß (iOS 27+)',
      'Só você vê · exemplo': 'Nur du siehst es · Beispiel', 'Tentar de novo': 'Erneut versuchen', 'Voltar ao DougBot': 'Zurück zu DougBot'
    },
    it: {
      'Nova conversa': 'Nuova chat', 'Criar widget': 'Crea widget', 'CONVERSAS DE EXEMPLO': 'CHAT DI ESEMPIO', 'Widgets': 'Widget',
      'Ajustes · Widgets': 'Impostazioni · Widget', 'Estados e erros': 'Stati ed errori', 'Atalhos Android': 'Scorciatoie Android',
      'Pergunte ou peça um widget…': 'Chiedi o descrivi un widget…', 'No que posso ajudar?': 'Come posso aiutare?',
      'Widgets para a Tela de Início': 'Widget per la schermata iniziale', 'Criar um widget para a Tela de Início': 'Crea un widget per la schermata iniziale',
      'Ver meus widgets': 'Vedi i miei widget', 'Contador de água': 'Contatore d’acqua', 'Pedidos da planilha': 'Ordini dal foglio',
      'Placar do jogo': 'Punteggio partita', 'Próxima reunião': 'Prossima riunione', 'Mercado por corredor': 'Mercato per corsia',
      'Contagem regressiva': 'Conto alla rovescia', 'Widget · Só você': 'Widget · Solo tuo', 'Editar visualmente': 'Modifica visivamente',
      'Diga ao DougBot o que mudar': 'Di’ a DougBot cosa cambiare', 'Adicionar à Tela de Início': 'Aggiungi alla schermata iniziale',
      'Permitir acesso?': 'Consentire l’accesso?', 'Permitir': 'Consenti', 'Negar': 'Nega', 'Agora não': 'Non ora', 'Ver detalhes': 'Vedi dettagli',
      'Recusar': 'Rifiuta', 'Voltar ao chat': 'Torna alla chat', 'Criar pelo chat': 'Crea via chat', 'Criar do zero': 'Inizia da zero',
      'Usar modelo': 'Usa modello', 'Salvar nova versão': 'Salva nuova versione', 'Salvar': 'Salva', 'Apagar widget': 'Elimina widget',
      'Cancelar': 'Annulla', 'Exemplo': 'Esempio', 'Estado local': 'Stato locale', 'Perguntar ao DougBot': 'Chiedi a DougBot',
      'Perguntar': 'Chiedi', 'Perguntar aos pedidos': 'Chiedi agli ordini', 'Limite de 5 widgets': 'Limite di 5 widget',
      'Você chegou ao limite de 5 widgets': 'Hai raggiunto il limite di 5 widget', 'Sincronizado': 'Sincronizzato',
      'Offline · último salvo': 'Offline · ultimo salvataggio', 'Sessão expirada': 'Sessione scaduta',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'Accedi di nuovo a DougBot per sincronizzare i widget.',
      'Entrar novamente': 'Accedi di nuovo', 'Pular para o conteúdo': 'Vai al contenuto', 'Abrir menu': 'Apri menu',
      'Enviar': 'Invia', 'Pequeno': 'Piccolo', 'Médio': 'Medio', 'Grande': 'Grande', 'Extra grande (iOS 27+)': 'Extra grande (iOS 27+)',
      'Só você vê · exemplo': 'Solo tu lo vedi · esempio', 'Tentar de novo': 'Riprova', 'Voltar ao DougBot': 'Torna a DougBot'
    },
    nl: {
      'Nova conversa': 'Nieuw gesprek', 'Criar widget': 'Widget maken', 'CONVERSAS DE EXEMPLO': 'VOORBEELDGESPREKKEN', 'Widgets': 'Widgets',
      'Ajustes · Widgets': 'Instellingen · Widgets', 'Estados e erros': 'Statussen en fouten', 'Atalhos Android': 'Android-snelkoppelingen',
      'Pergunte ou peça um widget…': 'Vraag of beschrijf een widget…', 'No que posso ajudar?': 'Waarmee kan ik helpen?',
      'Widgets para a Tela de Início': 'Widgets voor het startscherm', 'Criar um widget para a Tela de Início': 'Maak een widget voor het startscherm',
      'Ver meus widgets': 'Mijn widgets bekijken', 'Contador de água': 'Waterteller', 'Pedidos da planilha': 'Bestellingen uit spreadsheet',
      'Placar do jogo': 'Spelstand', 'Próxima reunião': 'Volgende vergadering', 'Mercado por corredor': 'Boodschappen per gang',
      'Contagem regressiva': 'Aftellen', 'Widget · Só você': 'Widget · Alleen jij', 'Editar visualmente': 'Visueel bewerken',
      'Diga ao DougBot o que mudar': 'Zeg DougBot wat er moet veranderen', 'Adicionar à Tela de Início': 'Toevoegen aan startscherm',
      'Permitir acesso?': 'Toegang toestaan?', 'Permitir': 'Toestaan', 'Negar': 'Weigeren', 'Agora não': 'Niet nu', 'Ver detalhes': 'Details bekijken',
      'Recusar': 'Afwijzen', 'Voltar ao chat': 'Terug naar chat', 'Criar pelo chat': 'Maken via chat', 'Criar do zero': 'Leeg beginnen',
      'Usar modelo': 'Sjabloon gebruiken', 'Salvar nova versão': 'Nieuwe versie opslaan', 'Salvar': 'Opslaan', 'Apagar widget': 'Widget verwijderen',
      'Cancelar': 'Annuleren', 'Exemplo': 'Voorbeeld', 'Estado local': 'Lokale staat', 'Perguntar ao DougBot': 'Vraag DougBot',
      'Perguntar': 'Vragen', 'Perguntar aos pedidos': 'Vraag de bestellingen', 'Limite de 5 widgets': 'Limiet van 5 widgets',
      'Você chegou ao limite de 5 widgets': 'Je hebt de limiet van 5 widgets bereikt', 'Sincronizado': 'Gesynchroniseerd',
      'Offline · último salvo': 'Offline · laatst opgeslagen', 'Sessão expirada': 'Sessie verlopen',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'Meld je opnieuw aan bij DougBot om je widgets te synchroniseren.',
      'Entrar novamente': 'Opnieuw inloggen', 'Pular para o conteúdo': 'Naar inhoud', 'Abrir menu': 'Menu openen',
      'Enviar': 'Verzenden', 'Pequeno': 'Klein', 'Médio': 'Gemiddeld', 'Grande': 'Groot', 'Extra grande (iOS 27+)': 'Extra groot (iOS 27+)',
      'Só você vê · exemplo': 'Alleen jij ziet het · voorbeeld', 'Tentar de novo': 'Opnieuw proberen', 'Voltar ao DougBot': 'Terug naar DougBot'
    },
    ja: {
      'Nova conversa': '新しいチャット', 'Criar widget': 'ウィジェットを作成', 'CONVERSAS DE EXEMPLO': 'サンプル会話', 'Widgets': 'ウィジェット',
      'Ajustes · Widgets': '設定 · ウィジェット', 'Estados e erros': '状態とエラー', 'Atalhos Android': 'Android ショートカット',
      'Pergunte ou peça um widget…': '質問するか、ウィジェットを頼む…', 'No que posso ajudar?': '何をお手伝いしましょうか？',
      'Widgets para a Tela de Início': 'ホーム画面ウィジェット', 'Criar um widget para a Tela de Início': 'ホーム画面ウィジェットを作成',
      'Ver meus widgets': 'マイウィジェットを見る', 'Contador de água': '水分カウンター', 'Pedidos da planilha': 'スプレッドシートの注文',
      'Placar do jogo': '試合スコア', 'Próxima reunião': '次の会議', 'Mercado por corredor': '売り場別リスト',
      'Contagem regressiva': 'カウントダウン', 'Widget · Só você': 'ウィジェット · 自分のみ', 'Editar visualmente': '見た目を編集',
      'Diga ao DougBot o que mudar': 'DougBot に変更内容を伝える', 'Adicionar à Tela de Início': 'ホーム画面に追加',
      'Permitir acesso?': 'アクセスを許可しますか？', 'Permitir': '許可', 'Negar': '拒否', 'Agora não': '今はしない', 'Ver detalhes': '詳細を見る',
      'Recusar': '断る', 'Voltar ao chat': 'チャットに戻る', 'Criar pelo chat': 'チャットで作成', 'Criar do zero': '白紙から作成',
      'Usar modelo': 'テンプレートを使う', 'Salvar nova versão': '新しいバージョンを保存', 'Salvar': '保存', 'Apagar widget': 'ウィジェットを削除',
      'Cancelar': 'キャンセル', 'Exemplo': 'サンプル', 'Estado local': 'ローカル状態', 'Perguntar ao DougBot': 'DougBot に質問',
      'Perguntar': '質問', 'Perguntar aos pedidos': '注文に質問', 'Limite de 5 widgets': 'ウィジェット5個の上限',
      'Você chegou ao limite de 5 widgets': 'ウィジェットの上限5個に達しました', 'Sincronizado': '同期済み',
      'Offline · último salvo': 'オフライン · 最後の保存', 'Sessão expirada': 'セッション切れ',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'DougBot に再ログインしてウィジェットを同期してください。',
      'Entrar novamente': '再ログイン', 'Pular para o conteúdo': '本文へ', 'Abrir menu': 'メニューを開く',
      'Enviar': '送信', 'Pequeno': '小', 'Médio': '中', 'Grande': '大', 'Extra grande (iOS 27+)': '特大（iOS 27+）',
      'Só você vê · exemplo': '自分のみ表示 · サンプル', 'Tentar de novo': '再試行', 'Voltar ao DougBot': 'DougBot に戻る'
    },
    ko: {
      'Nova conversa': '새 대화', 'Criar widget': '위젯 만들기', 'CONVERSAS DE EXEMPLO': '예시 대화', 'Widgets': '위젯',
      'Ajustes · Widgets': '설정 · 위젯', 'Estados e erros': '상태 및 오류', 'Atalhos Android': 'Android 단축키',
      'Pergunte ou peça um widget…': '질문하거나 위젯을 요청하세요…', 'No que posso ajudar?': '무엇을 도와드릴까요?',
      'Widgets para a Tela de Início': '홈 화면 위젯', 'Criar um widget para a Tela de Início': '홈 화면 위젯 만들기',
      'Ver meus widgets': '내 위젯 보기', 'Contador de água': '물 섭취 카운터', 'Pedidos da planilha': '스프레드시트 주문',
      'Placar do jogo': '경기 점수', 'Próxima reunião': '다음 회의', 'Mercado por corredor': '진열대별 장보기',
      'Contagem regressiva': '카운트다운', 'Widget · Só você': '위젯 · 나만 보기', 'Editar visualmente': '시각적으로 편집',
      'Diga ao DougBot o que mudar': 'DougBot에게 변경할 내용 말하기', 'Adicionar à Tela de Início': '홈 화면에 추가',
      'Permitir acesso?': '접근을 허용할까요?', 'Permitir': '허용', 'Negar': '거부', 'Agora não': '나중에', 'Ver detalhes': '세부 정보',
      'Recusar': '거절', 'Voltar ao chat': '채팅으로 돌아가기', 'Criar pelo chat': '채팅으로 만들기', 'Criar do zero': '빈 위젯 시작',
      'Usar modelo': '템플릿 사용', 'Salvar nova versão': '새 버전 저장', 'Salvar': '저장', 'Apagar widget': '위젯 삭제',
      'Cancelar': '취소', 'Exemplo': '예시', 'Estado local': '로컬 상태', 'Perguntar ao DougBot': 'DougBot에게 질문',
      'Perguntar': '질문', 'Perguntar aos pedidos': '주문에 질문', 'Limite de 5 widgets': '위젯 5개 제한',
      'Você chegou ao limite de 5 widgets': '위젯 5개 제한에 도달했습니다', 'Sincronizado': '동기화됨',
      'Offline · último salvo': '오프라인 · 마지막 저장', 'Sessão expirada': '세션 만료',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'DougBot에 다시 로그인해 위젯을 동기화하세요.',
      'Entrar novamente': '다시 로그인', 'Pular para o conteúdo': '본문으로 건너뛰기', 'Abrir menu': '메뉴 열기',
      'Enviar': '보내기', 'Pequeno': '작게', 'Médio': '중간', 'Grande': '크게', 'Extra grande (iOS 27+)': '특대형(iOS 27+)',
      'Só você vê · exemplo': '나만 보기 · 예시', 'Tentar de novo': '다시 시도', 'Voltar ao DougBot': 'DougBot으로 돌아가기'
    },
    'zh-Hans': {
      'Nova conversa': '新对话', 'Criar widget': '创建小组件', 'CONVERSAS DE EXEMPLO': '示例对话', 'Widgets': '小组件',
      'Ajustes · Widgets': '设置 · 小组件', 'Estados e erros': '状态与错误', 'Atalhos Android': 'Android 快捷方式',
      'Pergunte ou peça um widget…': '提问或描述一个小组件…', 'No que posso ajudar?': '我能帮你什么？',
      'Widgets para a Tela de Início': '主屏幕小组件', 'Criar um widget para a Tela de Início': '创建主屏幕小组件',
      'Ver meus widgets': '查看我的小组件', 'Contador de água': '喝水计数', 'Pedidos da planilha': '表格订单',
      'Placar do jogo': '比赛记分牌', 'Próxima reunião': '下一个会议', 'Mercado por corredor': '按货架购物',
      'Contagem regressiva': '倒计时', 'Widget · Só você': '小组件 · 仅自己可见', 'Editar visualmente': '可视化编辑',
      'Diga ao DougBot o que mudar': '告诉 DougBot 要改什么', 'Adicionar à Tela de Início': '添加到主屏幕',
      'Permitir acesso?': '允许访问？', 'Permitir': '允许', 'Negar': '拒绝', 'Agora não': '暂不', 'Ver detalhes': '查看详情',
      'Recusar': '拒绝', 'Voltar ao chat': '返回聊天', 'Criar pelo chat': '通过聊天创建', 'Criar do zero': '从空白开始',
      'Usar modelo': '使用模板', 'Salvar nova versão': '保存新版本', 'Salvar': '保存', 'Apagar widget': '删除小组件',
      'Cancelar': '取消', 'Exemplo': '示例', 'Estado local': '本地状态', 'Perguntar ao DougBot': '问 DougBot',
      'Perguntar': '提问', 'Perguntar aos pedidos': '询问订单', 'Limite de 5 widgets': '5 个小组件上限',
      'Você chegou ao limite de 5 widgets': '已达到 5 个小组件上限', 'Sincronizado': '已同步',
      'Offline · último salvo': '离线 · 上次保存', 'Sessão expirada': '会话已过期',
      'Entre de novo no DougBot para sincronizar seus widgets.': '请重新登录 DougBot 以同步小组件。',
      'Entrar novamente': '重新登录', 'Pular para o conteúdo': '跳到内容', 'Abrir menu': '打开菜单',
      'Enviar': '发送', 'Pequeno': '小', 'Médio': '中', 'Grande': '大', 'Extra grande (iOS 27+)': '超大（iOS 27+）',
      'Só você vê · exemplo': '仅自己可见 · 示例', 'Tentar de novo': '重试', 'Voltar ao DougBot': '返回 DougBot'
    },
    id: {
      'Nova conversa': 'Percakapan baru', 'Criar widget': 'Buat widget', 'CONVERSAS DE EXEMPLO': 'CONTOH PERCAKAPAN', 'Widgets': 'Widget',
      'Ajustes · Widgets': 'Pengaturan · Widget', 'Estados e erros': 'Status dan galat', 'Atalhos Android': 'Pintasan Android',
      'Pergunte ou peça um widget…': 'Tanya atau minta widget…', 'No que posso ajudar?': 'Ada yang bisa dibantu?',
      'Widgets para a Tela de Início': 'Widget layar utama', 'Criar um widget para a Tela de Início': 'Buat widget layar utama',
      'Ver meus widgets': 'Lihat widget saya', 'Contador de água': 'Penghitung air', 'Pedidos da planilha': 'Pesanan spreadsheet',
      'Placar do jogo': 'Skor permainan', 'Próxima reunião': 'Rapat berikutnya', 'Mercado por corredor': 'Belanja per lorong',
      'Contagem regressiva': 'Hitungan mundur', 'Widget · Só você': 'Widget · Hanya Anda', 'Editar visualmente': 'Edit visual',
      'Diga ao DougBot o que mudar': 'Beri tahu DougBot apa yang diubah', 'Adicionar à Tela de Início': 'Tambahkan ke layar utama',
      'Permitir acesso?': 'Izinkan akses?', 'Permitir': 'Izinkan', 'Negar': 'Tolak', 'Agora não': 'Nanti saja', 'Ver detalhes': 'Lihat detail',
      'Recusar': 'Tolak', 'Voltar ao chat': 'Kembali ke obrolan', 'Criar pelo chat': 'Buat lewat obrolan', 'Criar do zero': 'Mulai kosong',
      'Usar modelo': 'Pakai templat', 'Salvar nova versão': 'Simpan versi baru', 'Salvar': 'Simpan', 'Apagar widget': 'Hapus widget',
      'Cancelar': 'Batal', 'Exemplo': 'Contoh', 'Estado local': 'Status lokal', 'Perguntar ao DougBot': 'Tanya DougBot',
      'Perguntar': 'Tanya', 'Perguntar aos pedidos': 'Tanya pesanan', 'Limite de 5 widgets': 'Batas 5 widget',
      'Você chegou ao limite de 5 widgets': 'Anda mencapai batas 5 widget', 'Sincronizado': 'Tersinkron',
      'Offline · último salvo': 'Luring · terakhir disimpan', 'Sessão expirada': 'Sesi berakhir',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'Masuk lagi ke DougBot untuk menyinkronkan widget Anda.',
      'Entrar novamente': 'Masuk lagi', 'Pular para o conteúdo': 'Lewati ke konten', 'Abrir menu': 'Buka menu',
      'Enviar': 'Kirim', 'Pequeno': 'Kecil', 'Médio': 'Sedang', 'Grande': 'Besar', 'Extra grande (iOS 27+)': 'Ekstra besar (iOS 27+)',
      'Só você vê · exemplo': 'Hanya Anda yang lihat · contoh', 'Tentar de novo': 'Coba lagi', 'Voltar ao DougBot': 'Kembali ke DougBot'
    },
    tr: {
      'Nova conversa': 'Yeni sohbet', 'Criar widget': 'Widget oluştur', 'CONVERSAS DE EXEMPLO': 'ÖRNEK SOHBETLER', 'Widgets': 'Widget’lar',
      'Ajustes · Widgets': 'Ayarlar · Widget’lar', 'Estados e erros': 'Durumlar ve hatalar', 'Atalhos Android': 'Android kısayolları',
      'Pergunte ou peça um widget…': 'Sor veya bir widget iste…', 'No que posso ajudar?': 'Nasıl yardımcı olabilirim?',
      'Widgets para a Tela de Início': 'Ana ekran widget’ları', 'Criar um widget para a Tela de Início': 'Ana ekran widget’ı oluştur',
      'Ver meus widgets': 'Widget’larımı gör', 'Contador de água': 'Su sayacı', 'Pedidos da planilha': 'Tablo siparişleri',
      'Placar do jogo': 'Oyun skoru', 'Próxima reunião': 'Sonraki toplantı', 'Mercado por corredor': 'Reyona göre market',
      'Contagem regressiva': 'Geri sayım', 'Widget · Só você': 'Widget · Yalnızca sen', 'Editar visualmente': 'Görsel olarak düzenle',
      'Diga ao DougBot o que mudar': 'DougBot’a neyin değişeceğini söyle', 'Adicionar à Tela de Início': 'Ana ekrana ekle',
      'Permitir acesso?': 'Erişime izin verilsin mi?', 'Permitir': 'İzin ver', 'Negar': 'Reddet', 'Agora não': 'Şimdi değil', 'Ver detalhes': 'Ayrıntıları gör',
      'Recusar': 'Vazgeç', 'Voltar ao chat': 'Sohbete dön', 'Criar pelo chat': 'Sohbetle oluştur', 'Criar do zero': 'Boş başla',
      'Usar modelo': 'Şablon kullan', 'Salvar nova versão': 'Yeni sürümü kaydet', 'Salvar': 'Kaydet', 'Apagar widget': 'Widget’ı sil',
      'Cancelar': 'İptal', 'Exemplo': 'Örnek', 'Estado local': 'Yerel durum', 'Perguntar ao DougBot': 'DougBot’a sor',
      'Perguntar': 'Sor', 'Perguntar aos pedidos': 'Siparişlere sor', 'Limite de 5 widgets': '5 widget sınırı',
      'Você chegou ao limite de 5 widgets': '5 widget sınırına ulaştın', 'Sincronizado': 'Eşitlendi',
      'Offline · último salvo': 'Çevrimdışı · son kayıt', 'Sessão expirada': 'Oturum süresi doldu',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'Widget’larını eşitlemek için DougBot’a tekrar giriş yap.',
      'Entrar novamente': 'Tekrar giriş yap', 'Pular para o conteúdo': 'İçeriğe geç', 'Abrir menu': 'Menüyü aç',
      'Enviar': 'Gönder', 'Pequeno': 'Küçük', 'Médio': 'Orta', 'Grande': 'Büyük', 'Extra grande (iOS 27+)': 'Ekstra büyük (iOS 27+)',
      'Só você vê · exemplo': 'Yalnızca sen görürsün · örnek', 'Tentar de novo': 'Tekrar dene', 'Voltar ao DougBot': 'DougBot’a dön'
    },
    pl: {
      'Nova conversa': 'Nowa rozmowa', 'Criar widget': 'Utwórz widget', 'CONVERSAS DE EXEMPLO': 'PRZYKŁADOWE ROZMOWY', 'Widgets': 'Widgety',
      'Ajustes · Widgets': 'Ustawienia · Widgety', 'Estados e erros': 'Stany i błędy', 'Atalhos Android': 'Skróty Android',
      'Pergunte ou peça um widget…': 'Zapytaj lub opisz widget…', 'No que posso ajudar?': 'W czym mogę pomóc?',
      'Widgets para a Tela de Início': 'Widgety na ekran główny', 'Criar um widget para a Tela de Início': 'Utwórz widget na ekran główny',
      'Ver meus widgets': 'Zobacz moje widgety', 'Contador de água': 'Licznik wody', 'Pedidos da planilha': 'Zamówienia z arkusza',
      'Placar do jogo': 'Wynik gry', 'Próxima reunião': 'Następne spotkanie', 'Mercado por corredor': 'Zakupy według alejki',
      'Contagem regressiva': 'Odliczanie', 'Widget · Só você': 'Widget · Tylko dla Ciebie', 'Editar visualmente': 'Edytuj wizualnie',
      'Diga ao DougBot o que mudar': 'Powiedz DougBotowi, co zmienić', 'Adicionar à Tela de Início': 'Dodaj do ekranu głównego',
      'Permitir acesso?': 'Zezwolić na dostęp?', 'Permitir': 'Zezwól', 'Negar': 'Odmów', 'Agora não': 'Nie teraz', 'Ver detalhes': 'Zobacz szczegóły',
      'Recusar': 'Odrzuć', 'Voltar ao chat': 'Wróć do czatu', 'Criar pelo chat': 'Utwórz przez czat', 'Criar do zero': 'Zacznij od pustego',
      'Usar modelo': 'Użyj szablonu', 'Salvar nova versão': 'Zapisz nową wersję', 'Salvar': 'Zapisz', 'Apagar widget': 'Usuń widget',
      'Cancelar': 'Anuluj', 'Exemplo': 'Przykład', 'Estado local': 'Stan lokalny', 'Perguntar ao DougBot': 'Zapytaj DougBota',
      'Perguntar': 'Zapytaj', 'Perguntar aos pedidos': 'Zapytaj o zamówienia', 'Limite de 5 widgets': 'Limit 5 widgetów',
      'Você chegou ao limite de 5 widgets': 'Osiągnięto limit 5 widgetów', 'Sincronizado': 'Zsynchronizowano',
      'Offline · último salvo': 'Offline · ostatnio zapisane', 'Sessão expirada': 'Sesja wygasła',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'Zaloguj się ponownie do DougBota, aby zsynchronizować widgety.',
      'Entrar novamente': 'Zaloguj ponownie', 'Pular para o conteúdo': 'Przejdź do treści', 'Abrir menu': 'Otwórz menu',
      'Enviar': 'Wyślij', 'Pequeno': 'Mały', 'Médio': 'Średni', 'Grande': 'Duży', 'Extra grande (iOS 27+)': 'Bardzo duży (iOS 27+)',
      'Só você vê · exemplo': 'Tylko Ty widzisz · przykład', 'Tentar de novo': 'Spróbuj ponownie', 'Voltar ao DougBot': 'Wróć do DougBota'
    },
    ru: {
      'Nova conversa': 'Новый чат', 'Criar widget': 'Создать виджет', 'CONVERSAS DE EXEMPLO': 'ПРИМЕРЫ ЧАТОВ', 'Widgets': 'Виджеты',
      'Ajustes · Widgets': 'Настройки · Виджеты', 'Estados e erros': 'Состояния и ошибки', 'Atalhos Android': 'Ярлыки Android',
      'Pergunte ou peça um widget…': 'Спросите или опишите виджет…', 'No que posso ajudar?': 'Чем помочь?',
      'Widgets para a Tela de Início': 'Виджеты для главного экрана', 'Criar um widget para a Tela de Início': 'Создать виджет для главного экрана',
      'Ver meus widgets': 'Мои виджеты', 'Contador de água': 'Счётчик воды', 'Pedidos da planilha': 'Заказы из таблицы',
      'Placar do jogo': 'Счёт игры', 'Próxima reunião': 'Следующая встреча', 'Mercado por corredor': 'Покупки по рядам',
      'Contagem regressiva': 'Обратный отсчёт', 'Widget · Só você': 'Виджет · Только вы', 'Editar visualmente': 'Изменить визуально',
      'Diga ao DougBot o que mudar': 'Скажите DougBot, что изменить', 'Adicionar à Tela de Início': 'Добавить на главный экран',
      'Permitir acesso?': 'Разрешить доступ?', 'Permitir': 'Разрешить', 'Negar': 'Запретить', 'Agora não': 'Не сейчас', 'Ver detalhes': 'Подробнее',
      'Recusar': 'Отклонить', 'Voltar ao chat': 'Вернуться в чат', 'Criar pelo chat': 'Создать в чате', 'Criar do zero': 'С нуля',
      'Usar modelo': 'Использовать шаблон', 'Salvar nova versão': 'Сохранить версию', 'Salvar': 'Сохранить', 'Apagar widget': 'Удалить виджет',
      'Cancelar': 'Отмена', 'Exemplo': 'Пример', 'Estado local': 'Локальное состояние', 'Perguntar ao DougBot': 'Спросить DougBot',
      'Perguntar': 'Спросить', 'Perguntar aos pedidos': 'Спросить о заказах', 'Limite de 5 widgets': 'Лимит 5 виджетов',
      'Você chegou ao limite de 5 widgets': 'Достигнут лимит 5 виджетов', 'Sincronizado': 'Синхронизировано',
      'Offline · último salvo': 'Офлайн · последнее сохранение', 'Sessão expirada': 'Сессия истекла',
      'Entre de novo no DougBot para sincronizar seus widgets.': 'Войдите в DougBot снова, чтобы синхронизировать виджеты.',
      'Entrar novamente': 'Войти снова', 'Pular para o conteúdo': 'К содержанию', 'Abrir menu': 'Открыть меню',
      'Enviar': 'Отправить', 'Pequeno': 'Маленький', 'Médio': 'Средний', 'Grande': 'Большой', 'Extra grande (iOS 27+)': 'Очень большой (iOS 27+)',
      'Só você vê · exemplo': 'Видно только вам · пример', 'Tentar de novo': 'Повторить', 'Voltar ao DougBot': 'Назад в DougBot'
    }
  };
  Object.assign(UI.en, {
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
  "A lista rola dentro do widget, sem mover a Tela de Início.": "The list scrolls inside the widget without moving the Home Screen.",
  "A primeira versão é a v1.": "The first version is v1.",
  "Abra o cartão": "Open the card",
  "Abrir editor visual": "Open visual editor",
  "Abrir folha de digitação": "Open typing sheet",
  "Abrir página": "Open page",
  "Adicionar ao iPhone": "Add to iPhone",
  "Adicionar à Tela de Início": "Add to Home Screen",
  "Adicione 'Widgets' do DougBot à Tela de Início e escolha este widget.": "Add DougBot 'Widgets' to the Home Screen and choose this widget.",
  "Adicione um bloco da paleta.": "Add a block from the palette.",
  "Agenda do trabalho": "Work calendar",
  "Agenda revogada": "Calendar revoked",
  "Agora não": "Not now",
  "Aguardando permissão": "Waiting for permission",
  "Ajustes": "Settings",
  "Ajustes · Widgets": "Settings · Widgets",
  "Ajustes › Widgets": "Settings › Widgets",
  "Alongar 5 min": "Stretch 5 min",
  "Alteração aberta": "Change kept open",
  "Alças": "Handles",
  "Android 12+ · precisa do app": "Android 12+ · needs the app",
  "Android na hora · iPhone 7 dias": "Android right away · iPhone 7 days",
  "Android · exemplo": "Android · example",
  "Android · referência do app (débito)": "Android · app reference (debt)",
  "Android · referência do caminho do app": "Android · app path reference",
  "Anterior": "Previous",
  "Ao vivo": "Live",
  "Ao vivo · 1 h": "Live · 1 h",
  "Apague um": "Delete one",
  "Aparece na lista e na Tela de Início.": "Shows in the list and on the Home Screen.",
  "App · exemplo": "App · example",
  "App · referência": "App · reference",
  "App · referência (débito)": "App · reference (debt)",
  "Apps conectados entram por modelo ou pelo chat. Não construído neste protótipo.": "Connected apps come from a template or chat. Not built in this prototype.",
  "Arraste ou use as setas": "Drag or use the arrows",
  "Arroz": "Rice",
  "Atalhos Android": "Android shortcuts",
  "Atalhos na Tela de Início": "Home Screen shortcuts",
  "Atualizando dados…": "Updating data…",
  "Atualizar": "Refresh",
  "Atualizar refaz": "Refresh rebuilds it",
  "Atualização falhou": "Update failed",
  "Até 20 versões. Salvar não muda o estado.": "Up to 20 versions. Saving does not change state.",
  "Azul": "Blue",
  "Ação ao toque": "Tap action",
  "Barra de preenchimento": "Fill bar",
  "Beber 8 copos de água": "Drink 8 glasses of water",
  "Blocos": "Blocks",
  "Blocos de contador, check e progresso criam campos automaticamente.": "Counter, check and progress blocks create fields automatically.",
  "Blocos do widget": "Widget blocks",
  "Botão": "Button",
  "Café": "Coffee",
  "Caminhar 20 min": "Walk 20 min",
  "Campo destacado": "Field highlighted",
  "Campos de estado": "State fields",
  "Carregando com limite": "Loading with a limit",
  "Cenário da conta": "Account scenario",
  "Claro": "Light",
  "Combinar com o papel de parede": "Match wallpaper",
  "Como rola": "How it scrolls",
  "Conector desconectado": "Connector disconnected",
  "Configuração inválida": "Invalid configuration",
  "Configurações ou Tentar de novo, sem gravação.": "Settings or Try again, without saving.",
  "Contador": "Counter",
  "Contador de água": "Water counter",
  "Contadores, checks e textos são privados do dono.": "Counters, checks and texts are private to the owner.",
  "Contagem regressiva": "Countdown",
  "Conversa": "Chat",
  "Conversas de exemplo": "Example chats",
  "Copos hoje": "Glasses today",
  "Cor junto": "Color match",
  "Corpo": "Body",
  "Criado · 15/12, 06:12": "Created · 15/12, 06:12",
  "Criar do zero": "Start blank",
  "Criar pelo chat": "Create by chat",
  "Criar um widget para a Tela de Início": "Create a home screen widget",
  "Crie um widget com a minha próxima reunião, o que eu preciso saber e um botão para entrar.": "Create a widget with my next meeting, what I need to know and a button to join.",
  "Crie um widget com os pedidos da minha planilha e me deixe perguntar coisas sobre eles.": "Create a widget with my spreadsheet orders and let me ask about them.",
  "Crie um widget de Tela de Início que conta os copos de água que eu bebo, com meta de 8.": "Create a home screen widget that counts the glasses of water I drink, with a goal of 8.",
  "Criei seu widget": "I created your widget",
  "Câmera": "Camera",
  "Câmera do aparelho": "Device camera",
  "Câmera negada:": "Camera denied:",
  "Câmera:": "Camera:",
  "Dados desatualizados": "Outdated data",
  "Dados do aparelho": "Device data",
  "Dados guardados": "Saved data",
  "Dados guardados ilegíveis": "Saved data unreadable",
  "Deixar este widget usar o conector em segundo plano, sem perguntar a cada vez?": "Let this widget use the connector in the background without asking every time?",
  "Depois: último salvo": "Then: last saved",
  "Derrotas": "Losses",
  "Desatualizado": "Outdated",
  "Deslize até Widgets no tamanho desejado": "Swipe to Widgets in the desired size",
  "Digitar por folha": "Type via sheet",
  "Disponível": "Available",
  "Ditado por voz": "Voice dictation",
  "Dormir 8 h": "Sleep 8 h",
  "DougBot · Atalhos": "DougBot · Shortcuts",
  "Editar visualmente": "Edit visually",
  "Editor visual": "Visual editor",
  "Editor visual · secundário": "Visual editor · secondary",
  "Em": "In",
  "Em 25:21": "In 25:21",
  "Entrar": "Join",
  "Erro ao salvar": "Save error",
  "Erro de reconhecimento": "Recognition error",
  "Erro no servidor": "Server error",
  "Escolha este widget na folha": "Choose this widget on the sheet",
  "Escolha o DougBot": "Choose DougBot",
  "Escolha um tamanho": "Choose a size",
  "Escuro": "Dark",
  "Estado guardado": "State kept",
  "Estado local": "Local state",
  "Estado local mantido": "Local state kept",
  "Estado local · funciona offline": "Local state · works offline",
  "Estado mantido": "State kept",
  "Estado vazio": "Empty state",
  "Estados e erros": "States and errors",
  "Estados tristes e offline": "Sad and offline states",
  "Estilo": "Style",
  "Exemplo": "Example",
  "Extra grande (iOS 27+)": "Extra large (iOS 27+)",
  "Feira": "Produce",
  "Fixo, separado dos widgets personalizados · não conta no limite de 5": "Fixed, separate from custom widgets · does not count toward the 5 limit",
  "Fora da Tela de Início": "Off the Home Screen",
  "Funciona (texto reconhecido)": "Works (recognized text)",
  "Grande": "Large",
  "Hábitos": "Habits",
  "Hábitos de hoje": "Today's habits",
  "Latic": "Dairy",
  "Laticínios": "Dairy",
  "Leite": "Milk",
  "Ler": "Read",
  "Ler e alterar em Pedidos da planilha": "Read and change in Spreadsheet orders",
  "Ler eventos do calendário e mostrar o próximo compromisso.": "Read calendar events and show the next appointment.",
  "Limite 10 s": "10 s limit",
  "Limite atingido": "Limit reached",
  "Limite de 5 widgets": "5-widget limit",
  "Limite de perguntas": "Question limit",
  "Limite de uso atingido": "Usage limit reached",
  "Limite de widgets": "Widget limit",
  "Linhas curtas": "Short lines",
  "Lista": "List",
  "Lista rolável": "Scrollable list",
  "Lê os pedidos e atualiza sozinho no horário combinado.": "Reads orders and updates alone at the scheduled time.",
  "Marca e desmarca": "Checks and unchecks",
  "Maçãs": "Apples",
  "Mercado": "Market",
  "Mercado por corredor": "Market by aisle",
  "Mercado por corredor · Android": "Market by aisle · Android",
  "Merce": "Groc.",
  "Mercearia": "Groceries",
  "Meta": "Goal",
  "Meta 8": "Goal 8",
  "Meta de hoje": "Today's goal",
  "Modelos prontos. Cada um cria um widget de exemplo e abre a conversa.": "Ready-made templates. Each one creates an example widget and opens the chat.",
  "Modo avião": "Airplane mode",
  "Mostrar alças": "Show handles",
  "Médio": "Medium",
  "Nada gravado": "Nothing saved",
  "Negada": "Denied",
  "Negar": "Deny",
  "No que posso ajudar?": "How can I help?",
  "Nome do widget": "Widget name",
  "Nova conversa": "New chat",
  "Nova conversa:": "New chat:",
  "Novo widget": "New widget",
  "Não construído: câmera, microfone, widget nativo": "Not built: camera, microphone, native widget",
  "Não foi possível salvar": "Could not save",
  "Número": "Number",
  "Número · Copos hoje": "Number · Glasses today",
  "O que acontece quando algo falha": "What happens when something fails",
  "O que fica no app": "What stays in the app",
  "O que houve": "What happened",
  "O que houve e a saída, em ícone e uma linha.": "What happened and the way out, as an icon and one line.",
  "O que o simulador cobre": "What the simulator covers",
  "O que vem do chat": "What comes from chat",
  "O que você digita no widget fica guardado na sua conta DougBot e sincroniza entre aparelhos.": "What you type in the widget is saved in your DougBot account and syncs across devices.",
  "Offline · erro · limite": "Offline · error · limit",
  "Offline · fila": "Offline · queue",
  "Padar": "Bakery",
  "Padaria": "Bakery",
  "Papel": "Paper",
  "Papel de parede": "Wallpaper",
  "Passo 1 de 8": "Step 1 of 8",
  "Pausar rotina": "Pause routine",
  "Pedidos": "Orders",
  "Pedidos da planilha": "Spreadsheet orders",
  "Pedidos hoje": "Orders today",
  "Pequeno": "Small",
  "Perguntar dentro do widget": "Ask inside the widget",
  "Perguntar à IA": "Ask AI",
  "Perguntas off": "Questions off",
  "Permissão de câmera": "Camera permission",
  "Permissão de microfone": "Microphone permission",
  "Permissão do widget": "Widget permission",
  "Permissão em segundo plano": "Background permission",
  "Permissão necessária": "Permission needed",
  "Permissão necessária · Agenda do trabalho (ler)": "Permission needed · Work calendar (read)",
  "Permissão necessária · Planilha de pedidos (ler e alterar)": "Permission needed · Orders spreadsheet (read and change)",
  "Permissão revogada": "Permission revoked",
  "Permissões": "Permissions",
  "Permita o acesso para atualizar este widget.": "Allow access to update this widget.",
  "Permita só se confiar neste widget. Ele pode rodar mesmo com o DougBot fechado.": "Allow only if you trust this widget. It can run even when DougBot is closed.",
  "Permitida": "Granted",
  "Permitir": "Allow",
  "Permitir acesso?": "Allow access?",
  "Permitir de novo": "Allow again",
  "Permitir leitura": "Allow reading",
  "Permitir leitura da Agenda do trabalho?": "Allow reading the Work calendar?",
  "Placar do jogo": "Game score",
  "Planilha de pedidos": "Orders spreadsheet",
  "Planilha de pedidos · só leitura": "Orders spreadsheet · read only",
  "Planilha desconectada": "Spreadsheet disconnected",
  "Primeiro uso (explica e pede)": "First use (explains and asks)",
  "Progresso": "Progress",
  "Progresso · Meta de hoje": "Progress · Today's goal",
  "Pronto na web e no desktop.": "Ready on web and desktop.",
  "Propriedades": "Properties",
  "Prévia ao vivo · M · tema claro": "Live preview · M · light theme",
  "Prévia web": "Web preview",
  "Próxima reunião": "Next meeting",
  "Próxima tela": "Next screen",
  "Próximo passo": "Next step",
  "Pular para o conteúdo": "Skip to content",
  "Pão de forma": "Sliced bread",
  "Queijo": "Cheese",
  "Quero um widget de lista de mercado que separe o que eu digitar por corredor.": "I want a grocery list widget that sorts what I type by aisle.",
  "R$ 1.640 em vendas": "R$ 1,640 in sales",
  "Rascunho": "Draft",
  "Recomeçar do passo 1": "Restart from step 1",
  "Reconectar": "Reconnect",
  "Recusar": "Decline",
  "Redimensionar": "Resize",
  "Reenvia a mesma": "Resend the same",
  "Referência do app": "App reference",
  "Regras dos atalhos Android": "Android shortcut rules",
  "Reiniciar para o primeiro uso": "Restart to first use",
  "Renova 00:00": "Renews 00:00",
  "Requer Android 8.0 Oreo+ (ou o mínimo do app). O limite de 30 perguntas por dia é só do bloco “Perguntar ao widget”.": "Requires Android 8.0 Oreo+ (or the app minimum). The 30 questions per day limit is only for the “Ask the widget” block.",
  "Resolver": "Resolve",
  "Respostas sobre a agenda: até 30 por dia, neste aparelho e widget.": "Answers about the calendar: up to 30 per day, on this device and widget.",
  "Reunião": "Meeting",
  "Revisão de orçamento": "Budget review",
  "Revogada": "Revoked",
  "Revogável": "Revocable",
  "Rolar a lista": "Scroll the list",
  "Rolar dentro do widget": "Scroll inside the widget",
  "Rotina pausada": "Routine paused",
  "Salvar": "Save",
  "Salvar nova versão": "Save new version",
  "Secundário": "Secondary",
  "Segurar Tela de Início": "Hold Home Screen",
  "Segure a Tela de Início": "Hold the Home Screen",
  "Segure uma área vazia da Tela de Início até os widgets tremerem.": "Hold an empty area of the Home Screen until the widgets wiggle.",
  "Sem fala": "No speech",
  "Sem internet": "No internet",
  "Sem internet · último salvo": "No internet · last saved",
  "Sem permissão, sem leitura. Outro escopo:": "No permission, no reading. Other scope:",
  "Separado dos widgets personalizados: sem definição, estado ou conector, e fora do limite de 5.": "Separate from custom widgets: no definition, state or connector, and outside the 5 limit.",
  "Serviços externos: planilha.exemplo.com": "External services: sheets.example.com",
  "Sessão expirada": "Session expired",
  "Sessão expirada ou limite:": "Session expired or limit:",
  "Setas": "Arrows",
  "Seus widgets": "Your widgets",
  "Seus widgets. O jeito principal de criar e mudar é pelo chat.": "Your widgets. The main way to create and change them is by chat.",
  "Simulador de estados": "States simulator",
  "Sincronizado": "Synced",
  "Sites aprovados (hosts)": "Approved sites (hosts)",
  "Soma e subtrai": "Adds and subtracts",
  "Só este endereço aprovado.": "Only this approved address.",
  "Só leitura": "Read only",
  "Só você vê": "Only you see it",
  "Só você vê · exemplo": "Only you see it · example",
  "Tamanho": "Size",
  "Tamanho 4×2 · não adicionado": "Size 4×2 · not added",
  "Teclado simulado": "Simulated keyboard",
  "Tela de Início Android": "Android Home Screen",
  "Tela de Início Android · toque em Nova conversa, Câmera ou Voz": "Android Home Screen · tap New chat, Camera or Voice",
  "Tema da prévia": "Preview theme",
  "Tenta de novo": "Tries again",
  "Tentar de novo": "Try again",
  "Tentar · permitir · voltar": "Try · allow · go back",
  "Texto": "Text",
  "Texto selecionado": "Selected text",
  "Texto · título · “Contador de água”": "Text · title · “Water counter”",
  "Tinta": "Ink",
  "Toda conversa iniciada por um atalho é uma conversa normal do DougBot: conta nos limites normais de uso e no orçamento do workspace.": "Every chat started from a shortcut is a normal DougBot chat: it counts toward normal usage limits and the workspace budget.",
  "Toque em + a cada copo": "Tap + for each glass",
  "Toque em + para digitar um item. No Android, o texto fica na sua conta DougBot.": "Tap + to type an item. On Android, the text stays in your DougBot account.",
  "Toque em Adicionar Widget": "Tap Add Widget",
  "Toque em Editar": "Tap Edit",
  "Toque em um atalho para abrir o fluxo · exemplo": "Tap a shortcut to open the flow · example",
  "Toque para adicionar": "Tap to add",
  "Tudo certo": "All good",
  "Tudo simulado e marcado como exemplo: nada de câmera, microfone ou dados reais.": "Everything simulated and marked as example: no real camera, microphone or data.",
  "Título": "Title",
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
  "Ver página do widget": "See widget page",
  "Ver widgets": "See widgets",
  "Verde": "Green",
  "Verificando a versão mais recente…": "Checking the latest version…",
  "Versões": "Versions",
  "Vitórias": "Wins",
  "Você pode revogar quando quiser.": "You can revoke it anytime.",
  "Voltar ao chat": "Back to chat",
  "Voltar ao widget": "Back to widget",
  "Voz": "Voice",
  "Voz negada ou erro:": "Voice denied or error:",
  "Voz:": "Voice:",
  "Widget colocado na Tela de Início": "Widget placed on Home Screen",
  "Widget fixo do DougBot com Nova conversa, Câmera e Voz, fora do limite de 5. Exemplo simulado.": "DougBot fixed widget with New chat, Camera and Voice, outside the 5 limit. Simulated example.",
  "Widget nativo, redimensionar e digitar por folha ficam com o time dos apps.": "Native widget, resizing and sheet typing stay with the apps team.",
  "Widget pausado": "Widget paused",
  "Widget · Só você": "Widget · Only you",
  "Widgets para a Tela de Início": "Home screen widgets",
  "agua": "water",
  "caminho para Configurações; sem câmera, botão desabilitado com motivo.": "path to Settings; without camera, button disabled with reason.",
  "cartão de erro com saída, sem criar conversa.": "error card with a way out, without creating a chat.",
  "chat novo com campo focado; voltar não cria conversa vazia.": "new chat with focused field; going back does not create an empty chat.",
  "contador": "counter",
  "copos hoje · meta 8": "glasses today · goal 8",
  "dias · 15 jan": "days · Jan 15",
  "e": "and",
  "exemplo": "example",
  "explicação → permissão → câmera → foto anexada → análise de exemplo.": "explanation → permission → camera → photo attached → example analysis.",
  "explicação → permissão → ouvindo → texto no campo para revisar e enviar.": "explanation → permission → listening → text in the field to review and send.",
  "iPhone · exemplo": "iPhone · example",
  "iPhone · referência do app (débito)": "iPhone · app reference (debt)",
  "itens para pegar": "items to get",
  "lista": "list",
  "média 6,4 copos": "avg 6.4 glasses",
  "pedidos": "orders",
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
  "Ditar mensagem (exemplo)": "Dictate message (example)",
  "Ditar mudança para o DougBot (exemplo)": "Dictate change to DougBot (example)",
  "Enviar": "Send",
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
  "Pergunte ou peça um widget…": "Ask or describe a widget…",
  "Prévia do widget": "Widget preview",
  "Segurar a Tela de Início": "Hold the Home Screen",
  "Somar um copo de água": "Add a glass of water",
  "Somar uma derrota": "Add a loss",
  "Somar uma vitória": "Add a win",
  "Subtrair um copo de água": "Remove a glass of water",
  "Sugestões": "Suggestions",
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
  "Os dados mostrados são os últimos salvos. Ajuste o orçamento para retomar.": "The data shown is the last saved. Adjust the budget to resume.",
  "Sem orçamento para atualizar": "No budget to update",
  "Computador indisponível": "Computer unavailable",
  "O computador do DougBot não respondeu. Os dados mostrados são os últimos salvos.": "The DougBot computer did not respond. The data shown is the last saved.",
  "Reconecte o app conectado para atualizar. Os dados mostrados estão desatualizados.": "Reconnect the connected app to update. The data shown is outdated.",
  "Limite do plano atingido": "Plan limit reached",
  "Os dados mostrados são os últimos salvos. Ajuste o plano para retomar a atualização.": "The data shown is the last saved. Adjust the plan to resume updating.",
  "Não foi possível atualizar": "Could not update",
  "O provedor de IA não respondeu. Mostrando o último salvo.": "The AI provider did not respond. Showing the last saved.",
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
  "Placar retrô com vitórias, derrotas, % e histórico de 20 partidas.": "Retro scoreboard with wins, losses, % and 20-match history.",
  "Próximo compromisso com contagem, o que levar e botão de entrar.": "Next appointment with countdown, what to bring and join button.",
  "Copos de água com barras e meta ajustável por conversa.": "Water glasses with bars and a goal adjustable by chat.",
  "Pedidos, vendas, mini-gráfico da semana e perguntas no widget.": "Orders, sales, weekly mini-chart and questions in the widget.",
  "Lista separada por corredor, com checks e digitação por folha.": "List grouped by aisle, with checks and sheet typing.",
  "Dias até uma data com marcos de exemplo. Funciona offline.": "Days until a date with example milestones. Works offline.",
  "Checks por dia, estado local e funciona offline.": "Daily checks, local state and works offline.",
  "Limpar checks de hoje": "Clear today's checks",
  "Modelo de dados ao vivo": "Live data template",
  "Criado pelo chat": "Created by chat",
  "Criado no editor": "Created in the editor",
  "Editado": "Edited",
  "Editado no editor visual": "Edited in the visual editor",
  "Mudado pelo chat": "Changed by chat",
  "planilha.exemplo.com": "sheets.example.com",
  "agenda.exemplo.com": "calendar.example.com",
  "agenda.exemplo.com · api.exemplo.com": "calendar.example.com · api.example.com",
  "api.exemplo.com": "api.example.com"
});
  function currentLocale() { return normLocale(HW.locale); }
  function localized(raw) {
    var loc = currentLocale();
    if (loc === 'pt-BR') return raw;
    var dict = UI[loc] || {};
    var fb = UI.en;
    function lookup(k) {
      var v = dict[k] != null ? dict[k] : fb[k];
      return v != null ? v : null;
    }
    var key = String(raw || '').trim();
    var direct = lookup(key);
    if (direct != null) return raw.replace(key, direct);
    if (!raw) return raw;
    // dynamic strings (versions, counters, labels and identifiers)
    var m;
    function enOrAny(re, fn) {
      if ((m = key.match(re))) return raw.replace(key, fn(m));
      return null;
    }
    var r;
    if ((r = enOrAny(/^Versão (\d+) · atualizada agora$/, function (m) { return lookup('Versão') || 'Version'; }))) return r.replace(key, (lookup('Versão') || 'Version') + ' ' + key.match(/^Versão (\d+)/)[1] + ' · ' + (loc === 'en' ? 'updated now' : (lookup('Sincronizado') || 'updated')));
    if ((r = enOrAny(/^(\d+) de (\d+)$/, function (m) { return m[1] + ' of ' + m[2]; }))) return r;
    if ((r = enOrAny(/^(\d+) de 5$/, function (m) { return m[1] + (loc === 'en' ? ' of 5' : ' / 5'); }))) return r;
    if ((r = enOrAny(/^(\d+) de 5 widgets$/, function (m) { return m[1] + (loc === 'en' ? ' of 5 widgets' : ' / 5 widgets'); }))) return r;
    if ((r = enOrAny(/^(\d+) de 30 perguntas hoje$/, function (m) { return m[1] + (loc === 'en' ? ' of 30 questions today' : ' / 30'); }))) return r;
    if ((r = enOrAny(/^(\d+) de 30 hoje$/, function (m) { return m[1] + (loc === 'en' ? ' of 30 today' : ' / 30'); }))) return r;
    if ((r = enOrAny(/^(\d+) na fila$/, function (m) { return m[1] + (loc === 'en' ? ' queued' : ''); }))) return r;
    if ((r = enOrAny(/^(\d+) para enviar$/, function (m) { return m[1] + (loc === 'en' ? ' to send' : ''); }))) return r;
    if ((r = enOrAny(/^(\d+) (itens|item) para pegar$/, function (m) { return m[1] + ' ' + (m[1] === '1' ? 'item' : 'items') + ' to get'; }))) return r;
    if ((r = enOrAny(/^(\d+) de (\d+) copos$/, function (m) { return m[1] + ' of ' + m[2] + ' glasses'; }))) return r;
    if ((r = enOrAny(/^Em (\d+:\d+)$/, function (m) { return 'In ' + m[1]; }))) return r;
    if ((r = enOrAny(/^Passo (\d+) de (\d+)$/, function (m) { return 'Step ' + m[1] + ' of ' + m[2]; }))) return r;
    if ((r = enOrAny(/^Vitórias: (\d+)$/, function (m) { return 'Wins: ' + m[1]; }))) return r;
    if ((r = enOrAny(/^Derrotas: (\d+)$/, function (m) { return 'Losses: ' + m[1]; }))) return r;
    if ((r = enOrAny(/^Sincronizando (\d+)…$/, function (m) { return (loc === 'en' ? 'Syncing ' : '') + m[1] + '…'; }))) return r;
    if ((r = enOrAny(/^Apagar (.+)$/, function (m) { return 'Delete ' + (lookup(m[1]) || m[1]); }))) return r;
    if ((r = enOrAny(/^Página do widget (.+)$/, function (m) { return 'Widget page ' + (lookup(m[1]) || m[1]); }))) return r;
    if ((r = enOrAny(/^Widget (.+) · exemplo$/, function (m) { return 'Widget ' + (lookup(m[1]) || m[1]) + ' · example'; }))) return r;
    if ((r = enOrAny(/^Mover (.+) para cima$/, function (m) { return 'Move ' + (lookup(m[1]) || m[1]) + ' up'; }))) return r;
    if ((r = enOrAny(/^Mover (.+) para baixo$/, function (m) { return 'Move ' + (lookup(m[1]) || m[1]) + ' down'; }))) return r;
    if ((r = enOrAny(/^Remover (.+)$/, function (m) { return 'Remove ' + (lookup(m[1]) || m[1]); }))) return r;
    if ((r = enOrAny(/^Tamanho (.+)$/, function (m) { return 'Size ' + (lookup(m[1]) || m[1]); }))) return r;
    if ((r = enOrAny(/^Versão (\d+) salva$/, function (m) { return 'Version ' + m[1] + ' saved'; }))) return r;
    if ((r = enOrAny(/^Modelo de exemplo · (.+)$/, function (m) { return 'Example template · ' + m[1]; }))) return r;
    if ((r = enOrAny(/^Modelo de (.+) · (.+)$/, function (m) { return (lookup(m[1]) || m[1]) + ' template · ' + m[2]; }))) return r;
    if ((r = enOrAny(/^Permissão concedida para (.+)$/, function (m) { return (lookup('Permissão concedida para ') || 'Permission granted for ') + (lookup(m[1]) || m[1]); }))) return r;
    if ((r = enOrAny(/^Permissão recusada · o widget fica sem os dados de (.+)$/, function (m) { return (lookup('Permissão recusada · o widget fica sem os dados de ') || 'Permission declined · the widget keeps no data from ') + (lookup(m[1]) || m[1]); }))) return r;
    if ((r = enOrAny(/^Permissão revogada · o widget para de acessar (.+)$/, function (m) { return (lookup('Permissão revogada · o widget para de acessar ') || 'Permission revoked · the widget stops accessing ') + (lookup(m[1]) || m[1]); }))) return r;
    if ((r = enOrAny(/^Widget “(.+)” apagado · estado e versões removidos$/, function (m) { return 'Widget “' + m[1] + '” deleted · state and versions removed'; }))) return r;
    return raw;
  }
  function localizeDom(root) {
    if (!root || currentLocale() === 'pt-BR') return;
    try {
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      var nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      nodes.forEach(function (node) {
        var v = node.nodeValue;
        if (!v || !v.trim()) return;
        var tr = localized(v);
        if (tr !== v) node.nodeValue = tr;
      });
      var attrs = ['placeholder', 'aria-label', 'title'];
      root.querySelectorAll('*').forEach(function (el) {
        attrs.forEach(function (a) {
          var val = el.getAttribute(a);
          if (val) { var tr = localized(val); if (tr !== val) el.setAttribute(a, tr); }
        });
      });
    } catch (e) {}
  }
  function applyLocale() {
    var loc = currentLocale();
    document.documentElement.lang = loc;
    document.documentElement.setAttribute('data-locale', loc);
    localizeDom(document.getElementById('app'));
    if (loc === 'en') document.title = 'DougBot · Douggy Widgets'; else document.title = 'DougBot · Douggy Widgets';
  }

  async function bootFromServer() {
    var app = document.getElementById('app');
    if (app) app.innerHTML = '<div class="app"><div class="maincol"><main class="main" tabindex="-1"><div class="page"><p class="lede">Carregando widgets…</p></div></main></div></div>';
    if (!navigator.onLine) {
      if (loadCachedOffline()) return;
    }
    try {
      var cfg = null;
      try {
        cfg = await api('/api/app/auth-config');
      } catch (e) {
        if (e && e.network && loadCachedOffline()) return;
        if (e && e.unauthorized) return;
        throw e;
      }
      if (!cfg || cfg.homeWidgets !== true) { showUnavailable(); return; }
      var me = await api('/api/app/me');
      HW.user = me.user; HW.userId = me.user.id;
      HW.locale = me.user.locale || navigator.language || 'pt-BR';
      document.documentElement.lang = currentLocale();
      var params = new URLSearchParams(location.search);
      var orgId = params.get('org') || (me.organizations && me.organizations[0] && me.organizations[0].id);
      if (!orgId) { showUnavailable('Nenhum workspace encontrado para esta conta.'); return; }
      HW.orgId = orgId;
      writeJSON('douggy:last', { orgId: orgId, userId: HW.userId });
      try { var themeSaved = localStorage.getItem('douggy-theme'); if (themeSaved === 'light' || themeSaved === 'dark') store.theme = themeSaved; } catch (e) {}
      var cacheRaw = null;
      try { cacheRaw = localStorage.getItem(hwKey('cache')); } catch (e) {}
      if (cacheRaw) {
        var cached = readJSON(hwKey('cache'), null);
        if (!cached || !Array.isArray(cached.widgets)) {
          HW.cacheCorrupt = true;
        } else if (navigator.onLine) {
          store.widgets = cached.widgets.map(function (cw) {
            cw.connector = normalizeConnector(cw.connector, cw.name);
            if (cw.connector) CONNECTORS[cw.connector.id] = Object.assign({}, CONNECTORS[cw.connector.id] || {}, cw.connector);
            if (!cw._serverState) cw._serverState = deep(cw.state || {});
            hydrateTemplate(cw);
            return cw;
          });
        }
      }
      try {
        var tp = await api(hwBase() + '/templates');
        (tp.templates || []).forEach(function (t) { HW.templates[t.id] = t; });
      } catch (e) { if (e && e.unauthorized) throw e; }
      var data = null;
      try {
        data = await api(hwBase());
      } catch (e) {
        if (e && e.unauthorized) throw e;
        if (e && e.network && store.widgets.length > 0) {
          HW.offline = true;
          data = { widgets: [] };
        } else throw e;
      }
      if (!HW.offline) {
        if ((data.widgets || []).length === 0 && !localStorage.getItem(hwKey('seeded'))) {
          var seeded = await seedExamples();
          if (seeded.length) data = await api(hwBase());
        }
        store.widgets = (data.widgets || []).map(mapView);
      }
      var storedConvs = readJSON(hwKey('convs'), null);
      if (!storedConvs || typeof storedConvs !== 'object') {
        var cachedBoot = readJSON(hwKey('cache'), null);
        if (cachedBoot && cachedBoot.convs && typeof cachedBoot.convs === 'object') storedConvs = cachedBoot.convs;
      }
      var convs = storedConvs && typeof storedConvs === 'object' ? storedConvs : seedConvs();
      if (!convs.novo) convs.novo = { id: 'novo', title: 'Nova conversa', msgs: [], widgetId: null, pending: null, building: null };
      normalizeConvs(convs, store.widgets);
      store.chat.convs = convs;
      var savedActive = readJSON(hwKey('activeConv'), 'novo');
      store.chat.active = convs[savedActive] ? savedActive : 'novo';
      var pendingQ = queueList();
      if (HW.cacheCorrupt) showToast('Cache local estava corrompido; recarregado do servidor.');
      HW.booted = true;
      if (!location.hash) {
        var askedWidget = params.get('widget');
        location.hash = askedWidget ? ('#/widget/' + encodeURIComponent(askedWidget)) : '#/chat';
      }
      store.lastHash = location.hash;
      if (navigator.onLine && pendingQ.length > 0) flushQueue();
      render();
      startPolling();
      HW.desktop = desktopBridge();
      refreshDesktopWidgets();
      requestAnimationFrame(function () { requestAnimationFrame(announceDesktopPageReady); });
    } catch (e) {
      if (e && e.unauthorized) return;
      if (e && e.network && loadCachedOffline()) return;
      showBootError(e && e.message ? e.message : '');
    }
  }

  window.addEventListener('online', function () {
    HW.offline = false;
    updateQueuedBadges();
    if (HW.booted) { flushQueue(); reconcileFromServer(true); }
  });
  window.addEventListener('offline', function () {
    HW.offline = true;
    updateQueuedBadges();
    if (HW.booted && parseHash().path.indexOf('/editor/') !== 0) render();
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && HW.booted && navigator.onLine) { flushQueue(); reconcileFromServer(true); }
  });

  // ---------- conectores (exemplo) ----------
  var CONNECTORS = {
    reuniao: {
      id: 'reuniao', widget: 'Próxima reunião', app: 'Agenda do trabalho', scope: 'Ler',
      hosts: ['agenda.exemplo.com', 'api.exemplo.com'],
      what: 'Ler eventos do calendário e mostrar o próximo compromisso.',
      cta: 'Permitir leitura', allowTitle: 'Permitir leitura da Agenda do trabalho?',
      lead: 'O widget Próxima reunião quer ler sua agenda para mostrar o próximo compromisso e o botão de entrar na chamada.'
    },
    pedidos: {
      id: 'pedidos', widget: 'Pedidos da planilha', app: 'Planilha de pedidos', scope: 'Ler e alterar',
      hosts: ['planilha.exemplo.com'],
      what: 'Ler pedidos e marcar um como enviado, com confirmação no app.',
      cta: 'Permitir leitura e alteração', allowTitle: 'Permitir leitura e alteração da Planilha de pedidos?',
      lead: 'O widget Pedidos da planilha quer ler seus pedidos e marcar um pedido como enviado quando você confirmar no app.',
      bgTitle: 'Deixar este widget usar o conector em segundo plano, sem perguntar a cada vez?',
      bgConnector: 'Planilha de pedidos · só leitura',
      bgService: 'planilha.exemplo.com',
      bgWarn: 'Permita só se confiar neste widget. Ele pode rodar mesmo com o DougBot fechado.'
    }
  };

  // ---------- modelos prontos (Ajustes > Widgets) ----------
  var TEMPLATES = [
    { id: 'placar', name: 'Placar do jogo', icon: 'trophy', desc: 'Placar retrô com vitórias, derrotas, % e histórico de 20 partidas.' },
    { id: 'reuniao', name: 'Próxima reunião', icon: 'calendar', desc: 'Próximo compromisso com contagem, o que levar e botão de entrar.' },
    { id: 'agua', name: 'Contador de água', icon: 'counter', desc: 'Copos de água com barras e meta ajustável por conversa.' },
    { id: 'pedidos', name: 'Pedidos da planilha', icon: 'table', desc: 'Pedidos, vendas, mini-gráfico da semana e perguntas no widget.' },
    { id: 'mercado', name: 'Mercado por corredor', icon: 'checkbox', desc: 'Lista separada por corredor, com checks e digitação por folha.' },
    { id: 'contagem', name: 'Contagem regressiva', icon: 'clock', desc: 'Dias até uma data com marcos de exemplo. Funciona offline.' },
    { id: 'habitos', name: 'Hábitos', icon: 'checkbox', desc: 'Checks por dia, estado local e funciona offline.' }
  ];

  // ---------- construtores dos widgets expressivos ----------
  function seedReuniao() {
    return {
      id: 'reuniao', name: 'Próxima reunião', tpl: 'reuniao', icon: 'calendar', kind: 'live', rev: 3, schedule: '1 h', status: 'ok',
      connector: CONNECTORS.reuniao, skin: 'paper', accent: 'lime', askOpen: false,
      stateFields: [], state: {},
      data: {
        eventTitle: 'Revisão de orçamento',
        when: 'Hoje · 15:00–15:30',
        startsAt: '2026-12-15T15:00:00-03:00',
        joinUrl: 'https://agenda.exemplo.com/chamada/123',
        notes: ['Orçamento Q1', 'Decidir o offsite'],
        where: 'Cedar + vídeo',
        updatedAt: '14:00'
      },
      blocks: [
        { id: 'r1', type: 'text', style: 'title', text: 'Próxima reunião' },
        { id: 'r2', type: 'text', style: 'body', text: 'Revisão de orçamento', bindText: 'eventTitle' },
        { id: 'r3', type: 'text', style: 'meta', text: 'Hoje · 15:00–15:30', bindText: 'when' },
        { id: 'r4', type: 'button', label: 'Entrar na chamada', action: 'open_url' },
        { id: 'r5', type: 'button', label: 'Perguntar à IA', action: 'ask' }
      ],
      history: [
        { rev: 3, at: 'hoje, 09:10', note: 'Modelo de dados ao vivo' },
        { rev: 2, at: 'ontem, 18:20', note: 'Botão de entrar ajustado' },
        { rev: 1, at: '12/12, 10:00', note: 'Criado pelo chat' }
      ]
    };
  }
  function seedPlacar() {
    return {
      id: 'placar', name: 'Placar do jogo', tpl: 'placar', icon: 'trophy', kind: 'local', rev: 1, schedule: null, status: 'ok', connector: null,
      skin: 'ink', accent: 'lime', wins: 4, losses: 2, p_hist: ['W', 'W', 'L', 'W', 'L', 'W'], undos: [],
      stateFields: [{ key: 'wins', kind: 'counter', min: 0, max: 99 }, { key: 'losses', kind: 'counter', min: 0, max: 99 }],
      state: { wins: 4, losses: 2 }, data: null,
      blocks: [
        { id: 'p1', type: 'text', style: 'title', text: 'Placar do jogo' },
        { id: 'p2', type: 'counter', label: 'Nosso time', key: 'wins' },
        { id: 'p3', type: 'counter', label: 'Outro time', key: 'losses' },
        { id: 'p4', type: 'button', label: 'Zerar placar', action: 'reset' }
      ],
      history: [{ rev: 1, at: 'hoje, 15:40', note: 'Criado pelo chat' }]
    };
  }
  function seedAgua() {
    return {
      id: 'agua', name: 'Contador de água', tpl: 'agua', icon: 'counter', kind: 'local', rev: 2, schedule: null, status: 'ok', connector: null,
      skin: 'paper', accent: 'blue', value: 3, goal: 8, w_hist7: [5, 7, 8, 6, 8, 5, 4],
      habits: [{ t: 'Alongar 5 min', done: true }, { t: 'Caminhar 20 min', done: false }, { t: 'Dormir 8 h', done: false }],
      stateFields: [{ key: 'agua', kind: 'counter' }], state: { agua: 3 }, data: { hist7: [5, 7, 8, 6, 8, 5, 4] },
      blocks: [
        { id: 'a1', type: 'text', style: 'title', text: 'Contador de água' },
        { id: 'a2', type: 'number', label: 'Copos hoje', bind: 'agua' },
        { id: 'a3', type: 'progress', label: 'Meta de hoje', key: 'agua', max: 8 }
      ],
      history: [
        { rev: 2, at: 'hoje, 10:05', note: 'Meta ajustada para 8 copos' },
        { rev: 1, at: '13/12, 08:30', note: 'Criado pelo chat' }
      ]
    };
  }
  function seedPedidos() {
    return {
      id: 'pedidos', name: 'Pedidos da planilha', tpl: 'pedidos', icon: 'table', kind: 'live', rev: 2, schedule: '1 h', status: 'ok',
      connector: CONNECTORS.pedidos, skin: 'warn', accent: 'amber', askOpen: false,
      actions: {
        ask: { kind: 'ask', label: 'Perguntar aos pedidos', placeholder: 'Pergunte sobre os pedidos' },
        mark_sent: { kind: 'write', label: 'Marcar #1043 como enviado', placeholder: '', tool: 'planilha.mark_sent', requiresConfirm: true }
      },
      stateFields: [], state: {},
      data: {
        updatedAt: '14:00',
        week: [5, 7, 6, 8, 9, 7, 4],
        items: [
          { t: '#1042 · Ana P. · R$ 178,20', s: 'Enviado', tone: 'ok' },
          { t: '#1043 · Bruno L. · R$ 254,88', s: 'A separar', tone: 'warn' },
          { t: '#1044 · Carla M. · R$ 169,56', s: 'A separar', tone: 'warn' },
          { t: '#1045 · Diego S. · R$ 135,00', s: 'Enviado', tone: 'ok' },
          { t: '#1046 · Eva R. · R$ 96,40', s: 'A separar', tone: 'warn' }
        ]
      },
      p_items: [
        { id: 'o1', t: 'Toalhas de algodão, jogo de banho', meta: '#1042 · Vancouver · Enviado', valor: 'R$ 178,20', status: 'Enviado', tone: 'ok' },
        { id: 'o2', t: 'Tapete de juta x2, jogo de sala', meta: '#1043 · San Diego · A separar', valor: 'R$ 254,88', status: 'A separar', tone: 'warn' },
        { id: 'o3', t: 'Jogo de cama, manta de linho', meta: '#1044 · Leeds · A separar', valor: 'R$ 169,56', status: 'A separar', tone: 'warn' },
        { id: 'o4', t: 'Manta de linho, caneca de cerâmica', meta: '#1045 · Montreal · Enviado', valor: 'R$ 135,00', status: 'Enviado', tone: 'ok' },
        { id: 'o5', t: 'Cesto de palha, copos de vidro', meta: '#1046 · Lisboa · A separar', valor: 'R$ 96,40', status: 'A separar', tone: 'warn' }
      ],
      blocks: [
        { id: 'd1', type: 'text', style: 'title', text: 'Pedidos da planilha' },
        { id: 'd2', type: 'list', label: 'Últimos pedidos', bindItems: 'items' },
        { id: 'd3', type: 'button', label: 'Perguntar aos pedidos', action: 'ask' },
        { id: 'd4', type: 'button', label: 'Marcar #1043 como enviado', action: 'write' }
      ],
      history: [
        { rev: 2, at: 'hoje, 08:40', note: 'Lista com 5 pedidos' },
        { rev: 1, at: '12/12, 16:00', note: 'Criado pelo chat' }
      ]
    };
  }
  function seedMercado() {
    return {
      id: 'mercado', name: 'Mercado por corredor', tpl: 'mercado', icon: 'checkbox', kind: 'local', rev: 1, schedule: null, status: 'ok', connector: null,
      skin: 'ok',
      items: [
        { id: 'm1', t: 'Bananas', aisle: 'Feira', done: false },
        { id: 'm2', t: 'Maçãs', aisle: 'Feira', done: true },
        { id: 'm3', t: 'Pão de forma', aisle: 'Padaria', done: false },
        { id: 'm4', t: 'Leite', aisle: 'Laticínios', done: false },
        { id: 'm5', t: 'Queijo', aisle: 'Laticínios', done: true },
        { id: 'm6', t: 'Arroz', aisle: 'Mercearia', done: false },
        { id: 'm7', t: 'Café', aisle: 'Mercearia', done: false }
      ],
      data: { items: [{ t: 'Bananas · Feira', s: '' }, { t: 'Pão de forma · Padaria', s: '' }, { t: 'Leite · Laticínios', s: '' }, { t: 'Arroz · Mercearia', s: '' }] },
      stateFields: [{ key: 'pao', kind: 'bool' }], state: { pao: false },
      blocks: [
        { id: 'g1', type: 'text', style: 'title', text: 'Mercado por corredor' },
        { id: 'g2', type: 'list', label: 'Lista', bindItems: 'items' },
        { id: 'g3', type: 'check', label: 'Pão', key: 'pao' },
        { id: 'g4', type: 'button', label: 'Adicionar item', action: 'state' }
      ],
      history: [{ rev: 1, at: 'hoje, 10:20', note: 'Criado pelo chat' }]
    };
  }
  function seedContagem() {
    return {
      id: 'contagem', name: 'Contagem regressiva', tpl: 'contagem', icon: 'clock', kind: 'local', rev: 1, schedule: null, status: 'ok', connector: null,
      skin: 'ink', accent: 'lime',
      marcos: [{ t: 'Reservar hospedagem', done: true }, { t: 'Comprar passagem', done: false }, { t: 'Fazer as malas', done: false }],
      stateFields: [], state: {}, data: { targetDate: '2027-01-15T12:00:00-03:00' },
      blocks: [
        { id: 'c1', type: 'text', style: 'title', text: 'Lançamento do app' },
        { id: 'c2', type: 'number', label: 'Faltam (dias)', compute: 'countdown' },
        { id: 'c3', type: 'text', style: 'meta', text: '15 de janeiro de 2027 · exemplo' }
      ],
      history: [{ rev: 1, at: '13/12, 11:30', note: 'Modelo de contagem regressiva' }]
    };
  }
  function seedHabitos() {
    return {
      id: 'habitos', name: 'Hábitos', tpl: 'habitos', icon: 'checkbox', kind: 'local', rev: 1, schedule: null, status: 'ok', connector: null,
      skin: 'paper', accent: 'green',
      habits: [
        { t: 'Beber 8 copos de água', done: false },
        { t: 'Alongar 5 min', done: false },
        { t: 'Caminhar 20 min', done: false },
        { t: 'Dormir 8 h', done: false }
      ],
      stateFields: [{ key: 'habits', kind: 'list' }], state: { habits: [{ t: 'Beber 8 copos de água', done: false }, { t: 'Alongar 5 min', done: false }, { t: 'Caminhar 20 min', done: false }, { t: 'Dormir 8 h', done: false }] }, data: null,
      blocks: [
        { id: 'h1', type: 'text', style: 'title', text: 'Hábitos de hoje' },
        { id: 'h2', type: 'list', label: 'Hábitos', items: [{ t: 'Beber 8 copos de água', s: '', tone: '' }, { t: 'Alongar 5 min', s: '', tone: '' }, { t: 'Caminhar 20 min', s: '', tone: '' }, { t: 'Dormir 8 h', s: '', tone: '' }] },
        { id: 'h3', type: 'button', label: 'Limpar checks de hoje', action: 'reset' }
      ],
      history: [{ rev: 1, at: 'hoje, 11:00', note: 'Modelo de hábitos' }]
    };
  }
  var BUILDERS = { placar: seedPlacar, reuniao: seedReuniao, agua: seedAgua, pedidos: seedPedidos, mercado: seedMercado, contagem: seedContagem, habitos: seedHabitos };

  // ---------- estado da aplicação ----------
  var store = {
    theme: 'dark',
    widgets: [],
    seq: 20,
    emptyDemo: false,
    perm: { reuniao: 'pending', pedidos: 'pending' },
    questions: {},
    chat: { convs: {}, active: 'novo', draft: '', openWidget: null, skill: null },
    panelOpen: true,
    suppressPanelOpen: false,
    pageChange: '',
    scrollChat: false,
    plusOpen: false,
    menuOpen: false,
    drawerOpen: false,
    buildTimer1: null, buildTimer2: null,
    typingWidget: null,
    android: { handles: false, sheetOpen: false, sheetText: '' },
    ios: { step: 0 },
    pageTimer: null,
    editor: { id: null, draft: null, sel: null, size: 'm', ptheme: 'light', dirty: false, saving: false, error: '', seq: 0 },
    states: { retry5xx: 'idle', cache: 'idle', save: 'idle', paused: 'paused', loading: 'idle' },
    shortcuts: {
      fluxo: null, etapa: null, camPerm: 'first', micPerm: 'first',
      camDisp: true, vozModo: 'ok', conta: 'ok', texto: '', anexo: null, enviado: null,
      erro: null, focusPending: false, voiceSeq: 0, voiceTimer: null
    },
    focusAfterRender: null,
    scrollToShortcut: false,
    lastActSel: '',
    returnModal: null,
    permitReturn: null,
    permitW: 'reuniao',
    permitWidgetId: '',
    permitTrigger: '',
    lastHash: '',
    modal: null,
    toastTimer: null
  };

  function seedConvs() {
    return {
      novo: { id: 'novo', title: 'Nova conversa', msgs: [], widgetId: null, pending: null, building: null },
      placar: {
        id: 'placar', title: 'Placar do jogo', widgetId: null, pending: { type: 'phone', reqType: 'placar' }, building: null,
        msgs: [{ role: 'user', text: 'Crie um widget de Tela de Início com placar retrô para contar minhas vitórias e derrotas.' }]
      },
      reuniao: {
        id: 'reuniao', title: 'Próxima reunião', widgetId: 'reuniao', pending: null, building: null,
        msgs: [
          { role: 'user', text: 'Crie um widget com a minha próxima reunião, o que eu preciso saber e um botão para entrar.' },
          { role: 'bot', type: 'result', widgetId: 'reuniao', platform: 'iphone' },
          { role: 'bot', type: 'perm', connector: 'reuniao', widgetId: 'reuniao', mode: 'inline' }
        ]
      },
      agua: {
        id: 'agua', title: 'Contador de água', widgetId: 'agua', pending: null, building: null,
        msgs: [
          { role: 'user', text: 'Crie um widget de Tela de Início que conta os copos de água que eu bebo, com meta de 8.' },
          { role: 'bot', type: 'result', widgetId: 'agua', platform: 'web' }
        ]
      },
      pedidos: {
        id: 'pedidos', title: 'Pedidos da planilha', widgetId: 'pedidos', pending: null, building: null,
        msgs: [
          { role: 'user', text: 'Crie um widget com os pedidos da minha planilha e me deixe perguntar coisas sobre eles.' },
          { role: 'bot', type: 'result', widgetId: 'pedidos', platform: 'android' },
          { role: 'bot', type: 'perm', connector: 'pedidos', widgetId: 'pedidos', mode: 'bg' }
        ]
      },
      mercado: {
        id: 'mercado', title: 'Mercado por corredor', widgetId: 'mercado', pending: null, building: null,
        msgs: [
          { role: 'user', text: 'Quero um widget de lista de mercado que separe o que eu digitar por corredor.' },
          { role: 'bot', type: 'result', widgetId: 'mercado', platform: 'android' }
        ]
      }
    };
  }

  function resetSeed() {
    store.widgets = [seedReuniao(), seedAgua(), seedPedidos(), seedMercado()];
    store.chat.convs = seedConvs();
    store.chat.active = 'novo';
  }
  resetSeed();

  function widgetById(id) {
    return store.widgets.filter(function (w) { return w.id === id; })[0] || null;
  }
  function convForWidget(id) {
    var convs = store.chat.convs, found = null;
    Object.keys(convs).some(function (k) { if (convs[k].widgetId === id) { found = convs[k]; return true; } return false; });
    return found;
  }
  function buildWidget(tpl, opts) {
    opts = opts || {};
    var w = BUILDERS[tpl]();
    if (store.widgets.some(function (x) { return x.id === w.id; })) w.id = 'w' + (store.seq++);
    if (store.widgets.some(function (x) { return x.name === w.name; })) w.name = w.name + (opts.copy ? ' · cópia' : ' · novo');
    return w;
  }
  function detectWidgetRequest(t) {
    if (/placar|vitoria|derrota|pontuacao/.test(t)) return 'placar';
    if (/reuniao|agenda|compromisso|chamada/.test(t)) return 'reuniao';
    if (/pedido|planilha|vendas|loja/.test(t)) return 'pedidos';
    if (/mercado|compras|corredor|feira|lista de compras/.test(t)) return 'mercado';
    if (/agua|hidrat|copo|habito/.test(t)) return 'agua';
    if (/contagem|contar os dias|dias que faltam|regressiva/.test(t)) return 'contagem';
    return null;
  }


  // ---------- renderizador de blocos do editor visual (reaproveitado do r3) ----------

  var PALETTE = [
    { type: 'text', name: 'Texto', sub: 'Título ou frase', icon: 'type' },
    { type: 'number', name: 'Número', sub: 'Valor em destaque', icon: 'hash' },
    { type: 'list', name: 'Lista', sub: 'Linhas curtas', icon: 'list' },
    { type: 'button', name: 'Botão', sub: 'Ação ao toque', icon: 'button' },
    { type: 'counter', name: 'Contador', sub: 'Soma e subtrai', icon: 'counter' },
    { type: 'check', name: 'Check', sub: 'Marca e desmarca', icon: 'check' },
    { type: 'progress', name: 'Progresso', sub: 'Barra de preenchimento', icon: 'progress' }
  ];


  // ---------- renderizador de widget (preview no editor, cartões e Tela de Início) ----------
  function blocksForSize(w, size) {
    var b = w.blocks || [];
    if (size === 'g') return b;
    if (size === 'm') return b.slice(0, 4);
    var title = null;
    b.forEach(function (x) { if (x.type === 'text' && x.style === 'title' && !title) title = x; });
    var meta = null;
    b.forEach(function (x) { if (x.type === 'text' && x.style === 'meta' && x !== title && !meta) meta = x; });
    var content = null;
    b.forEach(function (x) { if (!content && ['counter', 'number', 'check', 'list', 'progress'].indexOf(x.type) >= 0) content = x; });
    var second = content || meta;
    if (!second) { b.forEach(function (x) { if (!second && x !== title) second = x; }); }
    var out = [];
    if (title) out.push(title);
    if (second) out.push(second);
    return out.length ? out : b.slice(0, 2);
  }

  function resolveText(b, w) {
    if (b.bindText) return (w.data && w.data[b.bindText]) || b.text || '';
    return b.text || '';
  }

  function syncRow(w, opts) {
    var off = !!opts.offline;
    var q = opts.queue || 0;
    if (opts.syncing) {
      return '<div class="w-sync"><span class="w-sync__txt">' + icon('spin', 'spin') + 'Sincronizando ' + q + '…</span></div>';
    }
    if (off) {
      return '<div class="w-sync w-sync--off"><span class="w-sync__txt">' + icon('wifioff') + 'Offline · último salvo' + (w.kind === 'live' ? ' às 14:00' : '') + '</span>' + (q > 0 ? '<span class="w-queue">' + q + ' na fila</span>' : '') + '</div>';
    }
    if (q > 0) {
      return '<div class="w-sync w-sync--off"><span class="w-sync__txt">' + icon('spin', 'spin') + 'Sincronizando ' + q + '…</span><span class="w-queue">' + q + ' na fila</span></div>';
    }
    return '<div class="w-sync"><span class="w-sync__txt">' + icon('check') + 'Sincronizado</span></div>';
  }

  function blockHTML(b, w, size, inter, opts) {
    var off = !!opts.offline;
    var align = (b.align === 'left' || b.align === 'center' || b.align === 'right') ? ' w-' + b.type + '--' + b.align : '';
    var tone = (b.tone && ['ok', 'warn', 'danger', 'accent'].indexOf(b.tone) >= 0) ? ' w-tone--' + b.tone : '';
    if (b.type === 'text') {
      var tstyle = String(b.style || 'body').replace(/[^a-z0-9_-]/gi, '') || 'body';
      return '<div class="w-block w-text w-text--' + tstyle + align + tone + '">' + esc(resolveText(b, w)) + '</div>';
    }
    if (b.type === 'number') {
      var val;
      if (b.compute === 'countdown') val = daysLeft();
      else if (b.bind) val = (w.state && w.state[b.bind]) != null ? w.state[b.bind] : (w.data && w.data[b.bind]) || 0;
      else val = b.value != null ? b.value : 0;
      return '<div class="w-block w-number' + align + tone + '"><span class="w-label">' + esc(b.label || '') + '</span><span class="w-num">' + esc(String(val)) + '</span></div>';
    }
    if (b.type === 'list') {
      var items = b.bindItems ? ((w.data && w.data[b.bindItems]) || []) : (b.items || []);
      if (size === 'p') items = items.slice(0, 2);
      else if (size === 'm') items = items.slice(0, 3);
      else items = items.slice(0, 4);
      if (!items.length) items = [{ t: 'Sem itens por enquanto', s: '', tone: '' }];
      return '<div class="w-block w-list' + align + tone + '">' + (b.label ? '<span class="w-label">' + esc(b.label) + '</span>' : '') +
        '<ul>' + items.map(function (it) {
          return '<li class="w-list__row"><span class="w-list__t">' + esc(it.t) + '</span>' +
            (it.s ? '<span class="w-tag' + (it.tone ? ' w-tag--' + it.tone : '') + '">' + esc(it.s) + '</span>' : '') + '</li>';
        }).join('') + '</ul></div>';
    }
    if (b.type === 'button') {
      var server = b.action === 'ask' || b.action === 'write' || b.action === 'open_url';
      var disabled = (server && off) || (b.action === 'write' && !!opts.written);
      var label = b.label || 'Ação';
      if (b.action === 'write' && opts.written) label = 'Pedido #1043 marcado como enviado';
      var wact = (b.action === 'ask' || b.action === 'write' || b.action === 'open_url') ? 'action' : b.action;
      var cls = 'w-btn ' + ((b.action === 'open_url' || b.action === 'write') ? 'w-btn--primary' : 'w-btn--ghost');
      var note = '';
      if (server && off) note = '<span class="w-note">Precisa de internet</span>';
      if (b.action === 'ask' && !off && (opts.questions || 0) >= 30) { disabled = true; note = '<span class="w-note">Limite de 30 perguntas hoje</span>'; }
      if (inter) {
        return '<div class="w-block w-btnwrap"><button type="button" class="' + cls + '" data-w-act="' + wact + '" data-w-id="' + w.id + '" data-block="' + b.id + '"' + (disabled ? ' disabled' : '') + '>' + esc(label) + '</button>' + note + '</div>';
      }
      return '<div class="w-block w-btnwrap"><span class="' + cls + ' w-btn--static">' + esc(label) + '</span>' + note + '</div>';
    }
    if (b.type === 'counter') {
      var cv = (w.state && w.state[b.key]) || 0;
      if (inter) {
        return '<div class="w-block w-counter"><span class="w-label">' + esc(b.label || '') + '</span><div class="w-counter__row">' +
          '<button type="button" class="w-step" data-w-act="dec" data-w-id="' + w.id + '" data-key="' + esc(b.key) + '" aria-label="Diminuir ' + esc(b.label || b.key) + '">−</button>' +
          '<span class="w-num w-num--sm">' + esc(String(cv)) + '</span>' +
          '<button type="button" class="w-step" data-w-act="inc" data-w-id="' + w.id + '" data-key="' + esc(b.key) + '" aria-label="Aumentar ' + esc(b.label || b.key) + '">+</button></div></div>';
      }
      return '<div class="w-block w-counter"><span class="w-label">' + esc(b.label || '') + '</span><div class="w-counter__row"><span class="w-step w-step--static" aria-hidden="true">−</span><span class="w-num w-num--sm">' + esc(String(cv)) + '</span><span class="w-step w-step--static" aria-hidden="true">+</span></div></div>';
    }
    if (b.type === 'check') {
      var on = !!(w.state && w.state[b.key]);
      if (inter) {
        return '<div class="w-block"><button type="button" class="w-check' + (on ? ' is-on' : '') + '" role="checkbox" aria-checked="' + on + '" data-w-act="toggle" data-w-id="' + w.id + '" data-key="' + esc(b.key) + '"><span class="w-check__box">' + (on ? icon('check') : '') + '</span><span>' + esc(b.label || b.key) + '</span></button></div>';
      }
      return '<div class="w-block"><span class="w-check' + (on ? ' is-on' : '') + '"><span class="w-check__box">' + (on ? icon('check') : '') + '</span><span>' + esc(b.label || b.key) + '</span></span></div>';
    }
    if (b.type === 'progress') {
      var pv = 0, pm = 3, plabel = b.label || 'Progresso';
      if (b.bindChecks && b.bindChecks.length) {
        pm = b.bindChecks.length;
        pv = b.bindChecks.filter(function (k) { return !!(w.state && w.state[k]); }).length;
      } else {
        pm = b.max || 5;
        pv = Math.max(0, Math.min(pm, (w.state && w.state[b.key]) || 0));
      }
      var pct = pm ? Math.round(100 * pv / pm) : 0;
      return '<div class="w-block w-progress"><div class="w-progress__head"><span class="w-label">' + esc(plabel) + '</span><span class="w-progress__val">' + pv + ' de ' + pm + '</span></div>' +
        '<div class="w-bar" role="progressbar" aria-label="' + esc(plabel) + '" aria-valuemin="0" aria-valuemax="' + pm + '" aria-valuenow="' + pv + '"><span style="width:' + pct + '%"></span></div></div>';
    }
    if (b.type === 'badge') {
      var badgeText = b.bindText ? ((w.data && w.data[b.bindText]) || b.text || '') : (b.text || b.label || '');
      return '<span class="w-block wz-chip' + tone + '">' + esc(badgeText) + '</span>';
    }
    if (b.type === 'icon') {
      var iconName = IC[b.icon] ? b.icon : 'widgets';
      return '<div class="w-block w-icon' + tone + '">' + icon(iconName) + (b.label ? '<span>' + esc(b.label) + '</span>' : '') + '</div>';
    }
    if (b.type === 'divider') return '<div class="w-block w-divider" role="presentation"></div>';
    if (b.type === 'spacer') return '<div class="w-block w-spacer" aria-hidden="true"></div>';
    return '';
  }

  function renderWidget(w, opts) {
    opts = opts || {};
    var size = opts.size || 'm';
    var theme = opts.theme || 'light';
    var inter = !!opts.interactive;
    var cls = 'w w--' + size + (opts.className ? ' ' + opts.className : '');
    var aria = (inter ? 'role="group"' : 'role="img"') + ' aria-label="' + esc('Widget ' + (w.name || 'sem nome') + ' · exemplo') + '"';
    var titleBlock = null;
    (w.blocks || []).forEach(function (b) { if (!titleBlock && b.type === 'text' && b.style === 'title') titleBlock = b; });
    var titleText = titleBlock ? resolveText(titleBlock, w) : (w.name || 'Widget');

    if (w.kind === 'live' && opts.needPerm) {
      return '<div class="' + cls + '" data-theme="' + theme + '" ' + aria + '>' +
        '<div class="w-block w-text w-text--title">' + esc(titleText) + '</div>' +
        '<div class="w-perm">' + icon('lock') + '<p>Permissão necessária · <b>' + esc((w.connector && w.connector.app) || 'app conectado') + '</b></p></div>' +
        (inter ? '<div class="w-block w-btnwrap"><button type="button" class="w-btn w-btn--primary" data-w-act="permit" data-w-id="' + w.id + '">' + esc('Permitir ' + ((w.connector && w.connector.scope) || 'acesso').toLowerCase()) + '</button></div>' : '') +
        '</div>';
    }

    var blocks = blocksForSize(w, size);
    var body = blocks.map(function (b) { return blockHTML(b, w, size, inter, opts); }).join('');
    var hasAsk = blocks.some(function (b) { return b.type === 'button' && b.action === 'ask'; });
    var answer = (inter && hasAsk && opts.answered) ? '<div class="w-answer"><span class="w-answer__tag">' + icon('sparkle') + 'IA</span><span>' + esc(opts.answered) + '</span></div>' : '';
    var sync = opts.sync ? syncRow(w, opts) : '';
    return '<div class="' + cls + '" data-theme="' + theme + '" ' + aria + '>' + body + answer + sync + '</div>';
  }

  // ---------- nomes de blocos e propriedades ----------
  function blockName(b) {
    var p = PALETTE.filter(function (x) { return x.type === b.type; })[0];
    return p ? p.name : 'Bloco';
  }
  function blockIcon(b) {
    var p = PALETTE.filter(function (x) { return x.type === b.type; })[0];
    return p ? p.icon : 'widgets';
  }
  function styleLabel(s) { return s === 'title' ? 'título' : s === 'meta' ? 'meta' : 'corpo'; }
  function actionLabel(a) {
    return { ask: 'Perguntar à IA', open_url: 'Abrir link aprovado', write: 'Alterar dados do app conectado', state: 'Alterar estado local', reset: 'Zerar contadores' }[a] || 'Ação';
  }
  function kindLabel(k) { return { counter: 'contador', bool: 'check', text: 'texto', list: 'lista' }[k] || k; }
  function blockSummary(b, d) {
    if (b.type === 'text') return 'Texto · ' + styleLabel(b.style) + ' · “' + String(resolveText(b, d) || '').slice(0, 30) + '”';
    if (b.type === 'number') return 'Número · ' + (b.compute === 'countdown' ? 'contagem regressiva' : (b.label || 'valor'));
    if (b.type === 'list') return 'Lista · ' + (b.label || (b.bindItems ? 'dados ao vivo' : 'itens'));
    if (b.type === 'button') return 'Botão · ' + actionLabel(b.action);
    if (b.type === 'counter') return 'Contador · ' + (b.label || b.key);
    if (b.type === 'check') return 'Check · ' + (b.label || b.key);
    if (b.type === 'progress') return 'Progresso · ' + (b.bindChecks ? 'checks marcados' : (b.label || 'barra'));
    return '';
  }


  // ---------- widgets expressivos (forma Claude, tokens DougBot) ----------
  var REUNIAO_TARGET = Date.now() + (25 * 60 + 25) * 1000;
  function mmss() {
    var s = Math.max(0, Math.round((REUNIAO_TARGET - Date.now()) / 1000));
    var m = Math.floor(s / 60), r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }
  function plural(n, one, many) { return n === 1 ? one : many; }

  function wb(inter, act, w, k, label, content, cls, attrs) {
    if (!inter) return '<span class="wz-btn ' + (cls || '') + ' wz-btn--static" aria-hidden="true">' + content + '</span>';
    return '<button type="button" class="wz-btn ' + (cls || '') + '" data-w-act="' + act + '" data-w-id="' + esc(w.id) + '"' + (k != null && k !== '' ? ' data-k="' + esc(k) + '"' : '') + (attrs || '') + ' aria-label="' + esc(label) + '">' + content + '</button>';
  }
  function wzHead(w, right) {
    return '<div class="wz-head"><span class="wz-name">' + esc(w.name) + '</span>' + (right || '<span class="wz-tag">exemplo</span>') + '</div>';
  }

  function wzIconHead(w, iconName, right) {
    return '<div class="wz-head"><span class="wz-head__main"><span class="wz-head__ico">' + icon(iconName) + '</span><span class="wz-name">' + esc(w.name) + '</span></span>' + (right || '') + '</div>';
  }
  function wzAskBtn(w, inter) {
    var q = store.questions[w.id] || 0;
    var limit = q >= 30;
    if (!inter) return '<span class="wz-btn wz-btn--sm wz-btn--pill wz-btn--static">' + icon('sparkle') + (limit ? 'Limite hoje' : 'Perguntar') + '</span>';
    return '<button type="button" class="wz-btn wz-btn--sm wz-btn--pill' + (w.askOpen ? ' is-open' : '') + '" data-w-act="ask" data-w-id="' + esc(w.id) + '" aria-expanded="' + (!!w.askOpen) + '"' + (limit && !w.askOpen ? ' disabled' : '') + '>' + icon('sparkle') + (limit && !w.askOpen ? 'Limite hoje' : 'Perguntar') + '</button>';
  }
  function wzDetails(label, count, body, open) {
    return '<details class="wz-details"' + (open ? ' open' : '') + '>' +
      '<summary>' + icon('list') + '<span>' + esc(label) + '</span>' + (count != null ? '<span class="wz-count-pill">' + esc(String(count)) + '</span>' : '') + icon('chevronDown', 'wz-details__chev') + '</summary>' +
      '<div class="wz-details__body">' + body + '</div></details>';
  }
  function wzDetailed(w) { return w.density === 'detailed' || !!(w.spec && w.spec.density === 'detailed'); }

  var WZ_SKINS = ['paper', 'ink', 'agent', 'ok', 'warn', 'danger', 'glass', 'neon', 'sunset'];
  var WZ_ACCENTS = ['lime', 'blue', 'green', 'teal', 'amber', 'violet', 'pink', 'orange', 'red', 'ink', 'paper'];
  var WZ_SURFACES = ['glass', 'solid', 'outline'];
  var WZ_RADII = ['soft', 'round', 'sharp'];
  var WZ_PATTERNS = ['none', 'glow', 'dots', 'grid', 'stripes'];
  var WZ_ALIGNS = ['left', 'center', 'right'];
  var WZ_ANIMS = ['none', 'pulse', 'glow', 'shimmer', 'slide', 'bounce', 'border', 'count'];
  var WZ_SPEEDS = ['slow', 'normal', 'fast'];
  var WZ_COUNTED = {};
  function wzToken(v, list, fallback) { return list.indexOf(v) >= 0 ? v : fallback; }
  function wzReduceMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; }
  }
  function countTextNode(el, done) {
    if (!el || !el.firstChild || el.getAttribute('data-wz-counted') === '1') return;
    var tn = null;
    for (var i = 0; i < el.childNodes.length; i++) {
      var n = el.childNodes[i];
      if (n.nodeType === 3 && /\d/.test(n.nodeValue || '')) { tn = n; break; }
    }
    if (!tn) return;
    var original = tn.nodeValue || '';
    var m = /^(\D*?)(\d[\d.,]*)(\D*)$/.exec(original);
    if (!m) return;
    var rawNum = m[2];
    var frac = 0;
    var decimalSep = '';
    var comma = /,(\d{1,2})$/.exec(rawNum);
    if (comma) { frac = comma[1].length; decimalSep = ','; }
    else {
      var dot = /\.(\d{1,2})$/.exec(rawNum);
      if (dot && (rawNum.match(/\./g) || []).length === 1) { frac = dot[1].length; decimalSep = '.'; }
    }
    var digits = rawNum.replace(/[.,]/g, '');
    var target = parseInt(digits, 10) / Math.pow(10, frac);
    if (!isFinite(target) || target <= 0) return;
    el.setAttribute('data-wz-counted', '1');
    if (wzReduceMotion() || !window.requestAnimationFrame || done) { tn.nodeValue = original; return; }
    function fmt(v) {
      try {
        return v.toLocaleString(decimalSep === '.' ? 'en-US' : 'pt-BR', { minimumFractionDigits: frac, maximumFractionDigits: frac });
      } catch (e) { return String(v); }
    }
    var start = null;
    tn.nodeValue = m[1] + fmt(0) + m[3];
    function step(ts) {
      if (start === null) start = ts;
      var p = Math.min(1, (ts - start) / 720);
      var eased = 1 - Math.pow(1 - p, 3);
      tn.nodeValue = m[1] + fmt(target * eased) + m[3];
      if (p < 1) window.requestAnimationFrame(step); else tn.nodeValue = original;
    }
    window.requestAnimationFrame(step);
  }
  function animateWzCounters(root, w) {
    if (!root || !root.querySelectorAll) return;
    var scopes = [];
    if (root.classList && root.classList.contains('wz--anim-count')) scopes.push(root);
    var found = root.querySelectorAll('.wz--anim-count');
    for (var i = 0; i < found.length; i++) scopes.push(found[i]);
    scopes.forEach(function (scope) {
      var id = scope.getAttribute('data-widget-id') || (w && w.id) || '';
      var rev = scope.getAttribute('data-widget-rev') || (w && w.rev ? String(w.rev) : '');
      var key = id ? (id + ':' + rev) : '';
      var done = key ? !!WZ_COUNTED[key] : false;
      scope.querySelectorAll('.wz-hero__val, .wz-tile__val, .wz-count b, .wz-pbig b, .wz-pct b, .wz-cups, .wz-flip__n, .w-num').forEach(function (el) {
        countTextNode(el, done);
      });
      if (key && !done) WZ_COUNTED[key] = true;
    });
  }
  function renderW(w, opts) {
    opts = opts || {};
    var size = opts.size || 'm';
    var inter = opts.interactive !== false;
    var skin = wzToken(w.skin || 'paper', WZ_SKINS, 'paper');
    var accent = wzToken(w.accent || 'lime', WZ_ACCENTS, 'lime');
    var visual = (w.visual && typeof w.visual === 'object') ? w.visual : ((w.spec && w.spec.visual && typeof w.spec.visual === 'object') ? w.spec.visual : {});
    var anim = (w.animation && typeof w.animation === 'object') ? w.animation : ((w.spec && w.spec.animation && typeof w.spec.animation === 'object') ? w.spec.animation : null);
    var animPreset = anim ? wzToken(anim.preset, WZ_ANIMS, 'none') : 'none';
    var animSpeed = anim ? wzToken(anim.speed, WZ_SPEEDS, 'normal') : 'normal';
    var permOk = currentPerm(w) === 'granted';
    var safeTpl = String(w.tpl || 'custom').replace(/[^a-z0-9_-]/gi, '');
    var cls = 'wz wz--' + size + ' wz--skin-' + skin + ' wz--accent-' + accent + ' wz--tpl-' + safeTpl;
    if (visual.surface && WZ_SURFACES.indexOf(visual.surface) >= 0) cls += ' wz--surface-' + visual.surface;
    if (visual.radius && WZ_RADII.indexOf(visual.radius) >= 0) cls += ' wz--radius-' + visual.radius;
    if (visual.pattern && WZ_PATTERNS.indexOf(visual.pattern) >= 0) cls += ' wz--pattern-' + visual.pattern;
    if (visual.align && WZ_ALIGNS.indexOf(visual.align) >= 0) cls += ' wz--align-' + visual.align;
    if (animPreset && animPreset !== 'none') cls += ' wz--anim-' + animPreset + ' wz--speed-' + animSpeed;
    var aria = ' role="group" aria-label="' + esc('Widget ' + w.name + (w.example ? ' · exemplo' : '')) + '"';
    var body;
    if (!permOk) body = wzLocked(w);
    else if (w.tpl === 'placar') body = wzPlacar(w, size, inter);
    else if (w.tpl === 'reuniao') body = wzReuniao(w, size, inter);
    else if (w.tpl === 'agua') body = wzAgua(w, size, inter);
    else if (w.tpl === 'habitos') body = wzHabitos(w, size, inter);
    else if (w.tpl === 'pedidos') body = wzPedidos(w, size, inter);
    else if (w.tpl === 'mercado') body = wzMercado(w, size, inter);
    else if (w.tpl === 'contagem') body = wzContagem(w, size, inter);
    else if (w.blocks && w.blocks.length) {
      var genericAnswer = (w.askOpen && w.answerText)
        ? '<div class="wz-answer"><button type="button" class="wz-x" data-w-act="ask-close" data-w-id="' + esc(w.id) + '" aria-label="Fechar resposta">' + icon('x') + '</button><span class="wz-answer__tag">' + icon('sparkle') + 'Resposta do DougBot</span><p>' + esc(w.answerText) + '</p></div>'
        : '';
      body = '<div class="w" data-theme="dark">' + w.blocks.map(function (b) { return blockHTML(b, w, size === 'p' ? 's' : size === 'm' ? 'm' : 'g', inter, { offline: !navigator.onLine || HW.offline }); }).join('') + genericAnswer + '</div>';
    }
    else body = '<div class="wz-head"><span class="wz-name">' + esc(w.name) + '</span></div>';
    return '<div class="' + cls + '" data-widget-id="' + esc(w.id) + '" data-widget-rev="' + esc(String(w.rev || 1)) + '"' + aria + '>' + body + '</div>';
  }

  function wSlot(w, size, opts) {
    opts = opts || {};
    var inter = opts.interactive !== false;
    return '<div class="wslot" data-w-slot data-w-id="' + esc(w.id) + '" data-w-size="' + size + '" data-w-inter="' + (inter ? '1' : '0') + '">' +
      renderW(w, { size: size, interactive: inter }) + '</div>';
  }

  function refreshWidgets(origin) {
    var finfo = null;
    if (origin && origin.dataset && origin.dataset.wAct) {
      var oslot = origin.closest('[data-w-slot]');
      var slots0 = $$('[data-w-slot]');
      finfo = { slotIdx: oslot ? slots0.indexOf(oslot) : -1, act: origin.dataset.wAct, key: origin.dataset.k || '', id: origin.dataset.wId || '' };
      if (finfo.act === 'ask-close') finfo.act = 'ask';
      if (finfo.act === 'ask' && origin.classList.contains('is-open')) finfo.act = 'ask-close';
    }
    $$('[data-w-slot]').forEach(function (slot) {
      var w = widgetById(slot.dataset.wId); if (!w) return;
      slot.innerHTML = renderW(w, { size: slot.dataset.wSize, interactive: slot.dataset.wInter === '1' });
      localizeDom(slot);
      animateWzCounters(slot, w);
    });
    if (finfo && finfo.slotIdx >= 0) {
      var slots = $$('[data-w-slot]');
      var sl = slots[finfo.slotIdx];
      if (sl) {
        var sel = finfo.act === 'ask-close' ? '[data-w-act="ask-close"]' : ('[data-w-act="' + finfo.act + '"]' + (finfo.key ? '[data-k="' + finfo.key + '"]' : ''));
        var b = sl.querySelector(sel) || sl.querySelector('[data-w-act="ask"]');
        if (b && !b.disabled) b.focus({ preventScroll: true });
      }
    }
  }

  function wzLocked(w) {
    var c = w.connector || {};
    var st = currentPerm(w);
    var msg = st === 'refused' ? 'Permissão não concedida' : st === 'revoked' ? 'Permissão revogada' : 'Permissão necessária';
    return '<div class="wz-lock"><span class="wz-lock__ico">' + icon('lock') + '</span>' +
      '<b class="wz-lock__name">' + esc(w.name) + '</b>' +
      '<span class="wz-lock__msg">' + msg + ' · ' + esc(c.app || 'app conectado') + (c.scope ? ' (' + esc(c.scope.toLowerCase()) + ')' : '') + '</span></div>';
  }

  // ----- 1. Placar do jogo (dígitos flip, vitórias/derrotas, histórico) -----
  function placarStats(w) {
    var wins = w.wins || 0, losses = w.losses || 0, total = wins + losses;
    var hist = w.p_hist || [];
    var cur = 0; for (var i = hist.length - 1; i >= 0 && hist[i] === 'W'; i--) cur++;
    var best = 0, run = 0;
    hist.forEach(function (r) { if (r === 'W') { run++; if (run > best) best = run; } else run = 0; });
    return { wins: wins, losses: losses, total: total, pct: total ? Math.round(100 * wins / total) : 0, cur: cur, best: best, hist: hist };
  }
  function flip(n, label) {
    return '<span class="wz-flip" role="img" aria-label="' + esc(label + ': ' + n) + '"><span class="wz-flip__n" aria-hidden="true">' + n + '</span></span>';
  }
  function wzPlacar(w, size, inter) {
    var s = placarStats(w);
    var hasUndo = (w.undos || []).length > 0;
    var detailed = wzDetailed(w);
    if (size === 'p') {
      return wzIconHead(w, 'trophy') +
        '<div class="wz-tiles wz-tiles--2">' +
          '<div class="wz-tile"><span class="wz-tile__top">' + icon('trophy') + 'vitórias</span>' + flip(s.wins, 'Vitórias') + '</div>' +
          '<div class="wz-tile"><span class="wz-tile__top">' + icon('x') + 'derrotas</span>' + flip(s.losses, 'Derrotas') + '</div>' +
        '</div>' +
        '<div class="wz-row wz-row--fill">' +
          wb(inter, 'p-inc', w, 'wins', 'Somar uma vitória', icon('plus') + 'Vitória', 'wz-btn--cta wz-btn--sm') +
          wb(inter, 'p-inc', w, 'losses', 'Somar uma derrota', icon('plus') + 'Derrota', 'wz-btn--sm') +
        '</div>';
    }
    var cols = '<div class="wz-pcols">' +
      '<div class="wz-pcol"><span class="wz-lbl">' + icon('trophy') + 'Vitórias</span>' + flip(s.wins, 'Vitórias') +
        '<div class="wz-row">' + wb(inter, 'p-dec', w, 'wins', 'Subtrair uma vitória', icon('minus'), 'wz-btn--icon') + wb(inter, 'p-inc', w, 'wins', 'Somar uma vitória', icon('plus'), 'wz-btn--icon wz-btn--cta') + '</div></div>' +
      '<div class="wz-pcol"><span class="wz-lbl">' + icon('x') + 'Derrotas</span>' + flip(s.losses, 'Derrotas') +
        '<div class="wz-row">' + wb(inter, 'p-dec', w, 'losses', 'Subtrair uma derrota', icon('minus'), 'wz-btn--icon') + wb(inter, 'p-inc', w, 'losses', 'Somar uma derrota', icon('plus'), 'wz-btn--icon wz-btn--cta') + '</div></div>' +
    '</div>';
    var side = '<div class="wz-pside">' +
      '<span class="wz-chip">' + icon('hash') + s.total + ' ' + plural(s.total, 'jogo', 'jogos') + '</span>' +
      '<div class="wz-row">' +
        wb(inter, 'p-reset', w, '', 'Zerar placar', icon('refresh'), 'wz-btn--icon') +
        wb(inter, 'p-undo', w, '', 'Desfazer última alteração', icon('back'), 'wz-btn--icon', hasUndo ? '' : ' disabled') +
      '</div>' +
    '</div>';
    var out = wzIconHead(w, 'trophy', '<span class="wz-chip' + (s.total && s.pct >= 50 ? ' wz-chip--ok' : '') + '">' + (s.total ? s.pct + '%' : '—') + '</span>') + '<div class="wz-pmain">' + cols + side + '</div>';
    if (size === 'g' || size === 'xl') {
      var dots = '';
      for (var i = 0; i < 20; i++) {
        var idx = i - (20 - s.hist.length);
        var r = idx >= 0 ? s.hist[idx] : '';
        dots += '<span class="wz-dot' + (r === 'W' ? ' is-w' : r === 'L' ? ' is-l' : '') + '"></span>';
      }
      out += '<div class="wz-hist">' +
        '<div class="wz-hist__head"><span class="wz-lbl">Histórico</span><span class="wz-chip">' + icon('list') + s.total + '</span></div>' +
        '<div class="wz-dots" role="img" aria-label="' + esc(s.total + ' partidas registradas: ' + s.wins + ' vitórias e ' + s.losses + ' derrotas') + '">' + dots + '</div>' +
        '<div class="wz-streaks"><span class="wz-chip">Sequência ' + s.cur + '</span><span class="wz-chip">Melhor ' + s.best + '</span></div>' +
      '</div>';
    }
    if (size === 'xl') {
      var last = s.hist.slice(-4).reverse();
      var body;
      if (!last.length) body = '<span class="wz-sub">Sem partidas ainda. Toque em + para registrar a primeira.</span>';
      else {
        var rows = '';
        last.forEach(function (r, i) {
          var won = r === 'W';
          var score = won ? '11–' + (6 + (i % 4)) : (7 + (i % 3)) + '–11';
          var opp = ['com Ana', 'com Bruno', 'com Carla', 'com Davi'][i % 4];
          rows += '<li class="wz-match"><span class="wz-chip' + (won ? ' wz-chip--ok' : '') + '">' + (won ? 'Vitória' : 'Derrota') + '</span><b>' + score + '</b><span class="wz-sub">' + opp + '</span></li>';
        });
        body = '<div class="wz-matches"><ul>' + rows + '</ul></div>';
      }
      out += wzDetails('Últimas partidas', last.length, body, detailed);
    }
    return out;
  }

  // ----- 2. Próxima reunião -----
  function wzReuniao(w, size, inter) {
    var askLimit = (store.questions[w.id] || 0) >= 30;
    var d = w.data || {};
    var title = d.eventTitle || w.name || 'Reunião';
    var when = d.when || 'Próximo compromisso';
    var timeLabel = when;
    var target = Date.parse(d.startsAt || '');
    if (isFinite(target)) {
      var diff = Math.max(0, target - Date.now());
      if (diff > 0 && diff < 86400000) {
        var totalSec = Math.floor(diff / 1000), hh = Math.floor(totalSec / 3600), mm = Math.floor((totalSec % 3600) / 60), ss = totalSec % 60;
        timeLabel = hh > 0 ? 'Em ' + hh + ':' + (mm < 10 ? '0' : '') + mm + ':' + (ss < 10 ? '0' : '') + ss : 'Em ' + mm + ':' + (ss < 10 ? '0' : '') + ss;
      }
    }
    var notes = Array.isArray(d.notes) ? d.notes.map(function (n) { return typeof n === 'string' ? n : (n && n.t) || ''; }).filter(Boolean) : [];
    var where = d.where || 'Chamada on-line';
    var detailed = wzDetailed(w);
    var answer = w.askOpen
      ? '<div class="wz-answer"><button type="button" class="wz-x" data-w-act="ask-close" data-w-id="' + esc(w.id) + '" aria-label="Fechar resposta">' + icon('x') + '</button>' +
        '<span class="wz-answer__tag">' + icon('sparkle') + 'Resposta do DougBot</span><p>' + esc(w.answerText || 'É hoje às 15:00, na chamada da Agenda do trabalho.') + '</p></div>'
      : '';
    var join = inter
      ? '<button type="button" class="wz-btn wz-btn--cta wz-btn--block" data-w-act="r-join" data-w-id="' + esc(w.id) + '" aria-label="Entrar na chamada">' + icon('camera') + (size === 'p' ? 'Entrar' : 'Entrar na chamada') + '</button>'
      : '<span class="wz-btn wz-btn--cta wz-btn--block wz-btn--static">' + icon('camera') + (size === 'p' ? 'Entrar' : 'Entrar na chamada') + '</span>';
    if (size === 'p') {
      return '<div class="wz-reuniao-p"><span class="wz-chip wz-chip--time">' + icon('clock') + esc(timeLabel) + '</span><b class="wz-rtitle">' + esc(title) + '</b>' + join + '</div>' + answer;
    }
    var askBtn = inter
      ? '<button type="button" class="wz-btn wz-btn--sm wz-btn--pill' + (w.askOpen ? ' is-open' : '') + '" data-w-act="ask" data-w-id="' + esc(w.id) + '" aria-expanded="' + (!!w.askOpen) + '"' + (askLimit && !w.askOpen ? ' disabled' : '') + '>' + icon('sparkle') + (askLimit && !w.askOpen ? 'Limite hoje' : 'Perguntar') + '</button>'
      : '<span class="wz-btn wz-btn--sm wz-btn--pill wz-btn--static">' + icon('sparkle') + 'Perguntar</span>';
    var left = '<div class="wz-rleft"><span class="wz-chip wz-chip--time">' + icon('clock') + esc(timeLabel) + '</span><b class="wz-rtitle">' + esc(title) + '</b>' + join + '</div>';
    var right = '<div class="wz-rright"><span class="wz-chip">' + icon('camera') + esc(where) + '</span>' +
      (notes.length ? wzDetails('Ver pauta', notes.length, '<ul class="wz-bullets">' + notes.slice(0, 4).map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul>', detailed) : '') +
      '</div>';
    var out = wzIconHead(w, 'calendar', askBtn) + '<div class="wz-rgrid">' + left + right + '</div>' + answer;
    if (size === 'xl' && Array.isArray(d.nextEvents)) {
      d.nextEvents.slice(0, 2).forEach(function (ev) {
        if (!ev) return;
        out += '<div class="wz-next"><div class="wz-next__row"><b>' + esc(ev.time || '') + '</b><span class="wz-sub">' + esc(ev.title || '') + '</span></div></div>';
      });
    }
    return out;
  }

  // ----- 3. Contador de água (+ hábitos) -----
  function wzAgua(w, size, inter) {
    var goal = Math.max(1, Math.min(16, w.goal || 8));
    var val = Math.max(0, w.value || 0);
    var filled = Math.min(val, goal);
    var bars = '';
    for (var i = 0; i < goal; i++) bars += '<span class="wz-bar' + (i < filled ? ' is-on' : '') + '"></span>';
    var reached = val >= goal;
    var round = wb(inter, 'a-inc', w, '', 'Somar um copo de água', icon('plus'), 'wz-btn--icon wz-btn--cta wz-btn--round');
    var minus = wb(inter, 'a-dec', w, '', 'Subtrair um copo de água', icon('minus'), 'wz-btn--icon');
    var detailed = wzDetailed(w);
    if (size === 'p') {
      return wzIconHead(w, 'drop', reached ? '<span class="wz-chip wz-chip--ok">meta</span>' : '') +
        '<div class="wz-hero"><span class="wz-hero__ico wz-hero__ico--blue">' + icon('drop') + '</span><div class="wz-hero__body"><span class="wz-hero__val">' + val + '<span> / ' + goal + '</span></span><span class="wz-hero__lbl">copos hoje</span></div></div>' +
        '<div class="wz-bars wz-bars--p" role="img" aria-label="' + esc(val + ' de ' + goal + ' copos') + '">' + bars + '</div>' +
        '<div class="wz-agua-foot"><span class="wz-chip">' + icon('drop') + 'meta ' + goal + '</span><div class="wz-row">' + minus + round + '</div></div>';
    }
    var out = wzIconHead(w, 'drop', '<span class="wz-chip' + (reached ? ' wz-chip--ok' : '') + '">' + icon('drop') + 'meta ' + goal + '</span>') +
      '<div class="wz-hero"><span class="wz-hero__ico wz-hero__ico--blue">' + icon('drop') + '</span><div class="wz-hero__body"><span class="wz-hero__val">' + val + '<span> / ' + goal + '</span></span><span class="wz-hero__lbl">' + (reached ? 'meta batida' : 'copos hoje') + '</span></div></div>' +
      '<div class="wz-bars" role="img" aria-label="' + esc(val + ' de ' + goal + ' copos') + '">' + bars + '</div>' +
      '<div class="wz-agua-foot"><span class="wz-chip">' + icon('plus') + 'a cada copo</span><div class="wz-row">' + minus + round + '</div></div>';
    if (size === 'g' || size === 'xl') {
      var wk = Array.isArray((w.data || {}).hist7) ? w.data.hist7 : (w.w_hist7 || []);
      if (wk.length) {
        var days = ['S', 'T', 'Q', 'Q', 'S', 'S', 'D'];
        var wbars = wk.slice(0, 7).map(function (v, i) {
          return '<span class="wz-wkcol"><span class="wz-wkbar' + (v >= goal ? ' is-full' : '') + '"><span style="height:' + Math.max(12, Math.min(100, Math.round(100 * v / Math.max(1, goal)))) + '%"></span></span><span class="wz-wklbl">' + days[i] + '</span></span>';
        }).join('');
        out += '<div class="wz-week"><div class="wz-week__head"><span class="wz-lbl">' + icon('calendar') + 'Últimos 7 dias</span></div><div class="wz-wkbars" role="img" aria-label="' + esc('Últimos 7 dias: ' + wk.join(', ') + ' copos') + '">' + wbars + '</div></div>';
      }
    }
    if (size === 'xl') {
      var hab = w.habits || [];
      if (hab.length) {
        var doneH = hab.filter(function (h) { return h && h.done; }).length;
        var habHtml = hab.map(function (h) {
          var box = '<span class="wz-check__box">' + (h.done ? icon('check') : '') + '</span><span>' + esc(h.t) + '</span>';
          if (inter) return '<button type="button" class="wz-check' + (h.done ? ' is-on' : '') + '" role="checkbox" aria-checked="' + !!h.done + '" data-w-act="a-check" data-w-id="' + esc(w.id) + '" data-k="' + hab.indexOf(h) + '">' + box + '</button>';
          return '<span class="wz-check' + (h.done ? ' is-on' : '') + '">' + box + '</span>';
        }).join('');
        out += wzDetails('Hábitos de hoje', doneH + '/' + hab.length, '<div class="wz-habits">' + habHtml + '</div>', detailed);
      }
    }
    return out;
  }

  // ----- 3b. Hábitos (checks por dia, estado local) -----
  function wzHabitos(w, size, inter) {
    var list = Array.isArray(w.habits) ? w.habits : [];
    var done = list.filter(function (h) { return h && h.done; }).length;
    var pct = list.length ? Math.round(100 * done / list.length) : 0;
    var checks = list.map(function (h, i) {
      var box = '<span class="wz-check__box">' + (h.done ? icon('check') : '') + '</span><span>' + esc(h.t) + '</span>';
      if (inter) return '<button type="button" class="wz-check' + (h.done ? ' is-on' : '') + '" role="checkbox" aria-checked="' + !!h.done + '" data-w-act="a-check" data-w-id="' + esc(w.id) + '" data-k="' + i + '">' + box + '</button>';
      return '<span class="wz-check' + (h.done ? ' is-on' : '') + '">' + box + '</span>';
    }).join('');
    var head = wzIconHead(w, 'checkbox', done === list.length && list.length ? '<span class="wz-chip wz-chip--ok">' + icon('check') + 'tudo</span>' : '');
    var hero = '<div class="wz-hero"><span class="wz-hero__ico wz-hero__ico--accent">' + icon('checkbox') + '</span><div class="wz-hero__body"><span class="wz-hero__val">' + done + '<span> / ' + list.length + '</span></span><span class="wz-hero__lbl">hábitos hoje</span></div></div>';
    if (size === 'p') {
      return head + hero + '<div class="wz-habits wz-habits--p">' + checks + '</div>';
    }
    var out = head + hero +
      '<div class="wz-progress" role="progressbar" aria-label="Hábitos feitos hoje" aria-valuemin="0" aria-valuemax="' + list.length + '" aria-valuenow="' + done + '"><span style="width:' + pct + '%"></span></div>' +
      '<div class="wz-habits">' + checks + '</div>';
    if (inter) out += wb(inter, 'a-reset', w, '', 'Limpar checks de hoje', icon('refresh') + 'Limpar', 'wz-btn--sm');
    return out;
  }

  // ----- 4. Pedidos da planilha -----
  function weekBars(week) {
    if (!Array.isArray(week) || week.length < 2) return '';
    var vals = week.slice(0, 7);
    var days = ['T', 'Q', 'Q', 'S', 'S', 'D', 'S'];
    var max = Math.max.apply(null, vals.concat([1]));
    return '<div class="wz-panel wz-panel--week">' +
      '<div class="wz-panel__head"><span class="wz-lbl">' + icon('calendar') + 'Últimos 7 dias</span></div>' +
      '<div class="wz-minibars" role="img" aria-label="Vendas da semana em barras">' +
      vals.map(function (v, i) {
        return '<span class="wz-mbcol"><span class="wz-mbtrack"><span class="wz-mbbar' + (i === 5 ? ' is-hi' : '') + '" style="height:' + Math.max(8, Math.round(100 * v / max)) + '%"></span></span><span class="wz-mblbl">' + days[i] + '</span></span>';
      }).join('') + '</div></div>';
  }
  function pedidoRows(w, max) {
    return '<ul class="wz-orders">' + (w.p_items || []).slice(0, max || 99).map(function (it) {
      return '<li class="wz-order"><span class="wz-val">' + esc(it.valor) + '</span><span class="wz-ord"><b>' + esc(it.t) + '</b><small>' + esc(it.meta) + (String(it.meta || '').toLowerCase().indexOf(String(it.status || '').toLowerCase()) >= 0 ? '' : ' · ' + esc(it.status)) + '</small></span></li>';
    }).join('') + '</ul>';
  }
  function pedidoCompact(w, limit) {
    var items = (w.p_items || []).slice(0, limit || 2);
    if (!items.length) return '';
    return '<ul class="wz-order-grid">' + items.map(function (it, i) {
      var ok = String(it.status || '').toLowerCase() === 'enviado';
      var head = String(it.meta || '').split('·')[0].trim();
      var id = /^#/.test(head) ? head : '#' + (1042 + i);
      return '<li class="wz-order-chip"><span class="wz-order-chip__ico ' + (ok ? 'is-ok' : 'is-warn') + '">' + icon(ok ? 'check' : 'clock') + '</span><span class="wz-order-chip__txt"><b>' + esc(id) + '</b><span>' + esc(it.valor) + '</span></span></li>';
    }).join('') + '</ul>';
  }
  function pedidoStats(w) {
    var items = Array.isArray(w.p_items) ? w.p_items : [];
    var pending = items.filter(function (it) { return String(it.status || '').toLowerCase() !== 'enviado'; }).length;
    var total = items.reduce(function (sum, it) {
      var raw = String(it.valor || '').replace(/[^\d,.-]/g, '').replace('.', '').replace(',', '.');
      var n = parseFloat(raw);
      return sum + (isFinite(n) ? n : 0);
    }, 0);
    return { count: items.length, pending: pending, total: total };
  }
  function pedidoSent(w) {
    return (w.p_items || []).some(function (it) {
      return (String(it.id || '') === 'o2' || String(it.meta || '').indexOf('#1043') >= 0) && String(it.status || '').toLowerCase() === 'enviado';
    });
  }

  function wzPedidos(w, size, inter) {
    var stats = pedidoStats(w);
    var money = stats.total.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    var detailed = wzDetailed(w);
    var answer = w.askOpen
      ? '<div class="wz-answer"><button type="button" class="wz-x" data-w-act="ask-close" data-w-id="' + esc(w.id) + '" aria-label="Fechar resposta">' + icon('x') + '</button>' +
        '<span class="wz-answer__tag">' + icon('sparkle') + 'Resposta do DougBot</span><p>' + esc(w.answerText || 'O item que mais vendeu hoje foi Manta de linho, com 7 unidades; depois Jogo de cama e Caneca de cerâmica, com 4 cada.') + '</p></div>'
      : '';
    if (size === 'p') {
      return wzIconHead(w, 'package') +
        '<div class="wz-hero"><span class="wz-hero__ico wz-hero__ico--accent">' + icon('package') + '</span><div class="wz-hero__body"><span class="wz-hero__val">' + stats.count + '</span><span class="wz-hero__lbl">pedidos hoje</span></div></div>' +
        '<div class="wz-chiprow"><span class="wz-chip">' + icon('wallet') + 'R$ ' + esc(money) + '</span><span class="wz-chip' + (stats.pending > 0 ? ' wz-chip--warn' : ' wz-chip--ok') + '">' + icon('truck') + stats.pending + ' a enviar</span></div>' +
        answer;
    }
    var sent = pedidoSent(w);
    var label = sent ? 'Pedido #1043 enviado' : ((w.actions && w.actions.mark_sent && w.actions.mark_sent.label) || 'Marcar #1043 como enviado');
    var out = wzIconHead(w, 'package', wzAskBtn(w, inter)) +
      '<div class="wz-tiles wz-tiles--kpi">' +
        '<div class="wz-tile wz-tile--lead"><span class="wz-tile__top">' + icon('wallet') + 'vendas hoje</span><b class="wz-tile__val">R$ ' + esc(money) + '</b></div>' +
        '<div class="wz-tile"><span class="wz-tile__top">' + icon('package') + 'pedidos</span><b class="wz-tile__val">' + stats.count + '</b></div>' +
        '<div class="wz-tile ' + (stats.pending > 0 ? 'wz-tile--warn' : 'wz-tile--ok') + '"><span class="wz-tile__top">' + icon('truck') + 'a enviar</span><b class="wz-tile__val">' + stats.pending + '</b></div>' +
      '</div>';
    if (inter) out += '<button type="button" class="wz-btn wz-btn--sm wz-btn--block ' + (sent ? 'wz-btn--done' : 'wz-btn--cta') + '" data-w-act="write" data-w-id="' + esc(w.id) + '" data-k="mark_sent"' + (sent ? ' disabled' : '') + '>' + icon('check') + esc(label) + '</button>';
    else out += '<span class="wz-btn wz-btn--sm wz-btn--block wz-btn--static ' + (sent ? 'wz-btn--done' : 'wz-btn--cta') + '">' + icon('check') + esc(label) + '</span>';
    out += weekBars(w.data && w.data.week);
    if (detailed) {
      out += '<div class="wz-scroll">' + pedidoRows(w, 99) + '</div>';
    } else {
      out += pedidoCompact(w, size === 'xl' ? 6 : size === 'g' ? 4 : 2);
      if ((w.p_items || []).length) out += wzDetails('Ver os pedidos', stats.count, pedidoRows(w, 99), detailed);
    }
    out += answer;
    return out;
  }

  // ----- 5. Mercado por corredor -----
  var AISLES = ['Feira', 'Padaria', 'Laticínios', 'Mercearia'];
  function aisleCounts(w) {
    var c = {}; AISLES.forEach(function (a) { c[a] = 0; });
    (w.items || []).forEach(function (it) { if (!it.done) c[it.aisle] = (c[it.aisle] || 0) + 1; });
    return c;
  }
  function addBtn(w, inter) {
    return wb(inter, 'm-add', w, '', 'Adicionar item ao mercado', icon('plus'), 'wz-btn--icon wz-btn--cta wz-btn--round');
  }
  function aisleChips(w, mini) {
    var c = aisleCounts(w);
    return '<div class="wz-aisles">' + AISLES.map(function (a) {
      return '<span class="wz-aisle' + (c[a] ? '' : ' is-zero') + '"><span>' + a + '</span><b>' + (c[a] || '–') + '</b></span>';
    }).join('') + '</div>';
  }
  function mercadoRows(w, inter, max) {
    var items = (w.items || []).slice(0, max || 99);
    return items.map(function (it) {
      var box = '<span class="wz-check__box">' + (it.done ? icon('check') : '') + '</span><span>' + esc(it.t) + '</span>';
      if (inter) return '<button type="button" class="wz-check' + (it.done ? ' is-on' : '') + '" role="checkbox" aria-checked="' + it.done + '" data-w-act="m-check" data-w-id="' + esc(w.id) + '" data-k="' + esc(it.id) + '">' + box + '</button>';
      return '<span class="wz-check' + (it.done ? ' is-on' : '') + '">' + box + '</span>';
    }).join('');
  }
  function wzMercado(w, size, inter) {
    var items = Array.isArray(w.items) ? w.items : [];
    var pending = items.filter(function (it) { return !it.done; });
    var done = items.filter(function (it) { return it.done; });
    var toGet = pending.length;
    var detailed = wzDetailed(w);
    var checkRow = function (it) {
      var box = '<span class="wz-check__box">' + (it.done ? icon('check') : '') + '</span><span>' + esc(it.t) + '</span>';
      if (inter) return '<button type="button" class="wz-check' + (it.done ? ' is-on' : '') + '" role="checkbox" aria-checked="' + !!it.done + '" data-w-act="m-check" data-w-id="' + esc(w.id) + '" data-k="' + esc(it.id) + '">' + box + '</button>';
      return '<span class="wz-check' + (it.done ? ' is-on' : '') + '">' + box + '</span>';
    };
    var addForm = '';
    var doneHtml = done.length ? wzDetails('Concluídos', done.length, '<div class="wz-orders">' + done.map(checkRow).join('') + '</div>', detailed) : '';
    if (size === 'p') {
      return wzIconHead(w, 'cart', addBtn(w, inter)) +
        '<div class="wz-hero"><span class="wz-hero__ico wz-hero__ico--accent">' + icon('cart') + '</span><div class="wz-hero__body"><span class="wz-hero__val">' + toGet + '</span><span class="wz-hero__lbl">' + (toGet === 1 ? 'item para pegar' : 'itens para pegar') + '</span></div></div>' +
        aisleChips(w, true) +
        '<div class="wz-orders">' + pending.slice(0, 2).map(checkRow).join('') + '</div>' + doneHtml;
    }
    var out = wzIconHead(w, 'cart', addBtn(w, inter)) +
      '<div class="wz-hero"><span class="wz-hero__ico wz-hero__ico--accent">' + icon('cart') + '</span><div class="wz-hero__body"><span class="wz-hero__val">' + toGet + '</span><span class="wz-hero__lbl">' + (toGet === 1 ? 'item para pegar' : 'itens para pegar') + '</span></div></div>' +
      aisleChips(w, false);
    if (detailed) {
      var groups = '';
      AISLES.forEach(function (a) {
        var list = items.filter(function (it) { return it.aisle === a; });
        if (!list.length) return;
        groups += '<div class="wz-group"><span class="wz-lbl">' + a + '</span>' + list.map(checkRow).join('') + '</div>';
      });
      out += '<div class="wz-scroll wz-groups">' + groups + '</div>';
    } else {
      out += '<div class="wz-scroll wz-orders">' + pending.map(checkRow).join('') + '</div>' + doneHtml;
    }
    return out;
  }

  // ----- 6. Contagem regressiva -----
  function wzContagem(w, size, inter) {
    var d = w.data || {};
    var target = Date.parse(d.targetDate || COUNTDOWN_TARGET);
    var safe = isFinite(target) ? target : Date.now();
    var days = Math.max(0, Math.ceil((safe - Date.now()) / 86400000));
    var pct = Math.max(0, Math.min(100, Math.round(100 * (1 - days / 120))));
    var shortDate = '15 jan';
    var fullDate = '15 de janeiro de 2027';
    try {
      shortDate = new Date(safe).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' });
      fullDate = new Date(safe).toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' });
    } catch (e) {}
    var detailed = wzDetailed(w);
    var head = wzIconHead(w, 'clock');
    var hero = '<div class="wz-hero"><span class="wz-hero__ico wz-hero__ico--accent">' + icon('clock') + '</span><div class="wz-hero__body"><span class="wz-hero__val">' + days + '</span><span class="wz-hero__lbl">dias restantes</span></div></div>';
    var dateChip = '<span class="wz-chip">' + icon('calendar') + esc(shortDate) + '</span>';
    if (size === 'p') return head + hero + '<div class="wz-chiprow">' + dateChip + '</div>';
    var out = head + '<div class="wz-statrow">' + hero + dateChip + '</div>' +
      '<div class="wz-progress" role="progressbar" aria-label="Progresso até a data" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"><span style="width:' + pct + '%"></span></div>';
    var marcos = w.marcos || [];
    if (marcos.length) {
      var doneCount = marcos.filter(function (m) { return m.done; }).length;
      var list = marcos.map(function (m, i) {
        var box = '<span class="wz-check__box">' + (m.done ? icon('check') : '') + '</span><span>' + esc(m.t) + '</span>';
        if (inter) return '<button type="button" class="wz-check' + (m.done ? ' is-on' : '') + '" role="checkbox" aria-checked="' + !!m.done + '" data-w-act="c-check" data-w-id="' + esc(w.id) + '" data-k="' + i + '">' + box + '</button>';
        return '<span class="wz-check' + (m.done ? ' is-on' : '') + '">' + box + '</span>';
      }).join('');
      out += wzDetails('Marcos', doneCount + '/' + marcos.length, '<div class="wz-habits">' + list + '</div>', detailed);
    }
    out += '<span class="wz-foot">' + icon('calendar') + '<span>' + esc(fullDate) + '</span></span>';
    return out;
  }

  // ----- ações dos widgets -----
  function pushUndo(w) {
    w.undos = w.undos || [];
    w.undos.push({ wins: w.wins, losses: w.losses, hist: (w.p_hist || []).slice() });
    if (w.undos.length > 20) w.undos.shift();
  }
  function addMarketItems(w, raw) {
    var parts = String(raw || '').split(/[,;\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
    var added = [];
    parts.forEach(function (name) {
      var n = norm(name), aisle = 'Mercearia';
      if (/banana|maca|fruta|alface|tomate|legume|verdura|feira|cenoura|batata/.test(n)) aisle = 'Feira';
      else if (/pao|bolo|padaria|rosquinha|broa/.test(n)) aisle = 'Padaria';
      else if (/leite|queijo|iogurte|manteiga|ovo|laticinio/.test(n)) aisle = 'Laticínios';
      var it = { id: 'mi' + (store.seq++), t: name.slice(0, 32), aisle: aisle, done: false };
      w.items.push(it); added.push(it);
    });
    if (added.length) {
      w.rev = (w.rev || 1) + 1;
      w.history = (w.history || []).concat([{ rev: w.rev, at: 'agora', note: 'Itens adicionados: ' + added.map(function (a) { return a.t; }).join(', ') }]).slice(-20);
      w.data = w.data || {};
      w.data.items = w.items.slice(0, 6).map(function (it) { return { t: it.t + ' · ' + it.aisle, s: '' }; });
    }
    return added;
  }
  function openTyping(w) {
    if (!w) return;
    store.modal = { type: 'typing', id: w.id, focusReturn: store.lastActSel || '[data-w-act="m-add"]' };
    render();
    var inp = $('#typing-input'); if (inp) inp.focus({ preventScroll: true });
  }
  function handleWAct(el) {
    var act = el.dataset.wAct;
    var w = widgetById(el.dataset.wId); if (!w) return;
    var k = el.dataset.k || '';
    var key = el.dataset.key || k;
    if (act === 'p-inc' || act === 'p-dec') {
      pushUndo(w);
      var up = act === 'p-inc';
      var field = k === 'losses' ? 'losses' : 'wins';
      if (field === 'wins') w.wins = Math.max(0, Math.min(99, (w.wins || 0) + (up ? 1 : -1)));
      else w.losses = Math.max(0, Math.min(99, (w.losses || 0) + (up ? 1 : -1)));
      if (up) w.p_hist.push(field === 'wins' ? 'W' : 'L'); else w.p_hist.pop();
      w.p_hist = w.p_hist.slice(-20);
      syncFromTop(w);
      queueOps(w, [
        { path: field, op: up ? 'inc' : 'dec', by: 1 },
        { path: 'p_hist', op: 'set', value: w.p_hist.slice(-20) }
      ]);
      refreshWidgets(el); cacheState(); return;
    }
    if (act === 'p-reset') {
      pushUndo(w); w.wins = 0; w.losses = 0; w.p_hist = [];
      syncFromTop(w);
      queueOps(w, [{ path: 'wins', op: 'set', value: 0 }, { path: 'losses', op: 'set', value: 0 }, { path: 'p_hist', op: 'set', value: [] }]);
      refreshWidgets(el); cacheState(); showToast('Placar zerado · use Desfazer para voltar'); return;
    }
    if (act === 'p-undo') {
      if (w.undos && w.undos.length) {
        var snap = w.undos.pop(); w.wins = snap.wins; w.losses = snap.losses; w.p_hist = snap.hist.slice();
        syncFromTop(w);
        queueOps(w, [{ path: 'wins', op: 'set', value: w.wins }, { path: 'losses', op: 'set', value: w.losses }, { path: 'p_hist', op: 'set', value: w.p_hist.slice() }]);
        refreshWidgets(el); cacheState(); showToast('Alteração desfeita');
      }
      return;
    }
    if (act === 'a-inc') {
      w.value = Math.min(20, (w.value || 0) + 1); syncFromTop(w);
      queueOps(w, [{ path: 'agua', op: 'inc', by: 1 }]);
      refreshWidgets(el); cacheState(); return;
    }
    if (act === 'a-dec') {
      w.value = Math.max(0, (w.value || 0) - 1); syncFromTop(w);
      queueOps(w, [{ path: 'agua', op: 'dec', by: 1 }]);
      refreshWidgets(el); cacheState(); return;
    }
    if (act === 'a-check') {
      var hi = (w.habits || []).map(function (h) { return Object.assign({}, h); });
      var h = hi[+k]; if (h) { h.done = !h.done; w.habits = hi; syncFromTop(w); queueOps(w, [{ path: 'habits', op: 'set', value: hi }]); refreshWidgets(el); cacheState(); }
      return;
    }
    if (act === 'a-reset') {
      var hreset = (w.habits || []).map(function (h) { return Object.assign({}, h, { done: false }); });
      w.habits = hreset; syncFromTop(w); queueOps(w, [{ path: 'habits', op: 'set', value: hreset }]);
      refreshWidgets(el); cacheState(); return;
    }
    if (act === 'write') {
      runWidgetAction(w, k || 'mark_sent', false);
      return;
    }
    if (act === 'ask') {
      if (w.askLoading) return;
      if (w.askOpen) { w.askOpen = false; refreshWidgets(el); return; }
      var q = store.questions[w.id] || 0;
      if (!navigator.onLine || HW.offline) { showToast('Perguntar precisa de internet'); return; }
      if (q >= 30) { showToast('Limite de 30 perguntas por dia atingido. Renova amanhã às 00:00.'); refreshWidgets(el); return; }
      askWidget(w);
      return;
    }
    if (act === 'ask-close') { w.askOpen = false; refreshWidgets(el); return; }
    if (act === 'r-join') { var url = (w.data && w.data.joinUrl) || 'https://agenda.exemplo.com/chamada/123'; if (!navigator.onLine) { showToast('Entrar na chamada precisa de internet'); return; } window.open(url, '_blank', 'noopener'); showToast('Abrindo a chamada de exemplo'); return; }
    if (act === 'm-check') {
      var mi = (w.items || []).map(function (it) { return Object.assign({}, it); });
      var it = mi.filter(function (x) { return x.id === k; })[0];
      if (it) { it.done = !it.done; w.items = mi; syncFromTop(w); queueOps(w, [{ path: 'items', op: 'set', value: mi }]); refreshWidgets(el); cacheState(); }
      return;
    }
    if (act === 'm-add') {
      if (parseHash().path.indexOf('/android/') === 0) {
        store.android.sheetOpen = true; store.android.sheetText = '';
        render();
        var si = $('#a-sheet-input'); if (si) { si.focus({ preventScroll: true }); si.scrollIntoView({ block: 'center' }); }
      } else openTyping(w);
      return;
    }
    if (act === 'c-check') {
      var cm = (w.marcos || []).map(function (m) { return Object.assign({}, m); });
      var ci = cm[+k]; if (ci) { ci.done = !ci.done; w.marcos = cm; syncFromTop(w); queueOps(w, [{ path: 'marcos', op: 'set', value: cm }]); refreshWidgets(el); cacheState(); }
      return;
    }
    if (act === 'inc' || act === 'dec') {
      var schema = schemaFor(w); var def = schema[key] || { type: 'counter', min: 0, max: 999 };
      var cur = num(w.state && w.state[key], 0);
      var next = Math.max(def.min != null ? def.min : 0, Math.min(def.max != null ? def.max : 999, cur + (act === 'inc' ? 1 : -1)));
      w.state = w.state || {}; w.state[key] = next; syncFromTop(w);
      queueOps(w, [{ path: key, op: act, by: 1 }]);
      refreshWidgets(el); cacheState(); return;
    }
    if (act === 'toggle') {
      w.state = w.state || {}; w.state[key] = !w.state[key]; syncFromTop(w);
      queueOps(w, [{ path: key, op: 'toggle' }]);
      refreshWidgets(el); cacheState(); return;
    }
    if (act === 'action') {
      var bid = el.dataset.block || '';
      var block = (w.blocks || []).filter(function (b) { return b.id === bid; })[0];
      var actionName = block ? (block.actionKey || block.action || '') : '';
      var action = (w.actions || {})[actionName] || (w.actions || {})[actionName === 'state' ? 'incrementar' : ''];
      if (block && block.action === 'ask') { askWidget(w); return; }
      if (block && block.action === 'write') { runWidgetAction(w, actionName || 'mark_sent', false); return; }
      if (block && block.action === 'open_url') {
        var link = block.url || (action && action.url) || '';
        if (link && /^https:\/\//i.test(link)) window.open(link, '_blank', 'noopener'); else showToast('Link aprovado indisponível');
        return;
      }
      if (action && action.kind === 'state' && Array.isArray(action.ops)) {
        var ops = action.ops.map(function (o) {
          if (o.op === 'inc' || o.op === 'dec') return { path: o.path, op: o.op, by: o.by || 1 };
          if (o.op === 'toggle') return { path: o.path, op: 'toggle' };
          return { path: o.path, op: 'set', value: o.value };
        });
        if (!action.ops.length) { var firstCounter = Object.keys(schemaFor(w)).filter(function (k2) { return schemaFor(w)[k2].type === 'counter'; })[0]; if (firstCounter) ops = [{ path: firstCounter, op: 'inc', by: 1 }]; }
        queueOps(w, ops);
        setTimeout(function () { if (navigator.onLine) reconcileFromServer(true); }, 250);
        return;
      }
      if (block && (block.action === 'reset' || (action && action.kind === 'reset'))) {
        var sch = schemaFor(w); var resetValue = {}; var ops2 = [];
        Object.keys(sch).forEach(function (k2) { var d = sch[k2]; var v = d.type === 'counter' ? (d.min || 0) : d.type === 'bool' ? false : d.type === 'list' ? [] : ''; resetValue[k2] = v; ops2.push({ path: k2, op: 'set', value: v }); });
        w.state = resetValue; hydrateTemplate(w); queueOps(w, ops2);
        refreshWidgets(el); cacheState(); showToast('Widget zerado');
        return;
      }
    }
  }
  function syncFromTop(w) {
    var st = stateOf(w);
    w.state = st;
    var schema = schemaFor(w);
    w.stateSchema = schema;
  }

  // ---------- edição por conversa (linguagem natural) ----------
  function addHistory(w, note) {
    w.rev = (w.rev || 1) + 1;
    w.history = (w.history || []).concat([{ rev: w.rev, at: 'agora', note: note }]).slice(-20);
  }
  var SKIN_COLORS = {
    azul: ['agent', 'azul', 'blue'], verde: ['ok', 'verde', 'green'], vermelho: ['danger', 'vermelho', 'red'],
    laranja: ['warn', 'laranja', 'orange'], amarelo: ['warn', 'amarelo', 'amber'], papel: ['paper', 'claro', 'paper'],
    branco: ['paper', 'claro', 'paper'], claro: ['paper', 'claro', 'paper'], preto: ['ink', 'escuro', 'ink'],
    escuro: ['ink', 'escuro', 'ink'], retro: ['ink', 'retrô', 'ink'], tinta: ['ink', 'escuro', 'ink']
  };
  function applyEdit(w, raw) {
    var res = { changed: false, reply: '' };
    if (!w) { res.reply = 'Não encontrei esse widget para mudar.'; return res; }
    var t = norm(raw);
    var mm = t.match(/(?:meta|objetivo)\D{0,14}(\d{1,2})/);
    if (mm && w.tpl === 'agua') {
      var n = Math.max(1, Math.min(16, parseInt(mm[1], 10)));
      w.goal = n; addHistory(w, 'Meta alterada para ' + n + ' pelo chat'); res.changed = true;
      res.reply = 'Feito — meta agora é ' + n + ' copos.';
      return res;
    }
    if (/papel de parede/.test(t)) {
      var cycle = ['agent', 'ink', 'ok', 'danger'];
      var ci = cycle.indexOf(w.skin);
      w.skin = cycle[(ci + 1) % cycle.length];
      w.wallpaper = ((w.wallpaper || 0) + 1) % 4;
      addHistory(w, 'Combinado com o papel de parede'); res.changed = true;
      res.reply = 'Feito — combinei o widget com o papel de parede.';
      return res;
    }
    if (/(lista detalhada|layout detalhado|mostrar os nomes|mostre os nomes|nomes completos|todos os detalhes|mais detalhes|mais texto|listar todos|sem esconder)/.test(t)) {
      w.density = 'detailed'; addHistory(w, 'Detalhes completos pelo chat'); res.changed = true;
      if (w.spec) w.spec.density = 'detailed';
      res.reply = 'Feito — agora o widget mostra os detalhes completos.';
      return res;
    }
    if (/(mais visual|menos texto|resumido|compacto|so icones|só ícones|padrao visual|padrão visual|esconder detalhes)/.test(t)) {
      w.density = 'visual'; addHistory(w, 'Visual compacto pelo chat'); res.changed = true;
      if (w.spec) delete w.spec.density;
      res.reply = 'Feito — agora o widget está no visual compacto, com ícones e detalhes sob demanda.';
      return res;
    }
    var animHit = null;
    if (/(sem anima|parado|estatic|estatico|sem efeito|sem movimento)/.test(t)) animHit = ['none', 'sem animação'];
    else if (/(pulsar|pulsando|pulse)/.test(t)) animHit = ['pulse', 'pulsando'];
    else if (/(brilhar|brilhando|brilho|glow)/.test(t)) animHit = ['glow', 'brilhando'];
    else if (/(shimmer|varredura de luz|faixa de luz)/.test(t)) animHit = ['shimmer', 'com shimmer'];
    else if (/(deslizar|deslizando|deslize|slide)/.test(t)) animHit = ['slide', 'deslizando'];
    else if (/(quicar|quicando|pulando|bounce)/.test(t)) animHit = ['bounce', 'quicando'];
    else if (/(borda animada|arco.?iris|rainbow|borda girando|borda colorida|border)/.test(t)) animHit = ['border', 'com borda animada'];
    else if (/(contar subindo|contador animado|contagem animada|count)/.test(t)) animHit = ['count', 'contando subindo'];
    if (animHit) {
      w.animation = { preset: animHit[0] };
      if (w.spec) w.spec.animation = deep(w.animation);
      addHistory(w, 'Animação ' + animHit[1] + ' pelo chat'); res.changed = true;
      res.reply = animHit[0] === 'none' ? 'Feito — animação desligada.' : 'Feito — widget agora está ' + animHit[1] + '.';
      return res;
    }
    var colorHit = null;
    Object.keys(SKIN_COLORS).some(function (name) { if (new RegExp('\\b' + name + '\\b').test(t)) { colorHit = SKIN_COLORS[name]; return true; } return false; });
    if (colorHit && /(deixe|deixa|cor|fique|pinte|azul|verde|vermelho|papel|branco|claro|preto|escuro|retro|tinta|laranja|amarelo)/.test(t)) {
      w.skin = colorHit[0];
      w.accent = colorHit[2];
      addHistory(w, 'Cor ' + colorHit[1] + ' pelo chat'); res.changed = true;
      res.reply = 'Feito — o widget agora está ' + colorHit[1] + '.';
      return res;
    }
    if (/(zerar|zere|limpar|limpe)/.test(t)) {
      if (w.tpl === 'placar') { pushUndo(w); w.wins = 0; w.losses = 0; w.p_hist = []; }
      else if (w.tpl === 'agua') w.value = 0;
      else if (w.tpl === 'habitos') (w.habits || []).forEach(function (h) { h.done = false; });
      else if (w.tpl === 'mercado') (w.items || []).forEach(function (it) { it.done = false; });
      else if (w.tpl === 'contagem') (w.marcos || []).forEach(function (m) { m.done = false; });
      addHistory(w, 'Zerado pelo chat'); res.changed = true;
      res.reply = w.tpl === 'placar' ? 'Feito — placar zerado.' : 'Feito — widget zerado.';
      return res;
    }
    if (/desfaz|desfazer/.test(t)) {
      if (w.tpl === 'placar' && w.undos && w.undos.length) {
        var s = w.undos.pop(); w.wins = s.wins; w.losses = s.losses; w.p_hist = s.hist.slice();
        addHistory(w, 'Desfeito pelo chat'); res.changed = true;
        res.reply = 'Feito — alteração desfeita. Placar em ' + w.wins + ' ' + plural(w.wins, 'vitória', 'vitórias') + ' e ' + w.losses + ' ' + plural(w.losses, 'derrota', 'derrotas') + '.';
        return res;
      }
      res.reply = 'Não há alteração para desfazer agora.'; return res;
    }
    var rawMatch = String(raw || '').match(/(?:chame de|chamar de|título para|titulo para|nome para|mude o (?:título|titulo|nome) para)\s*["“]?([^"”]+?)["”]?\s*$/i);
    if (rawMatch) {
      var newName = rawMatch[1].trim().slice(0, 40);
      if (newName) {
        var oldName = w.name; w.name = newName;
        var cv = convForWidget(w.id); if (cv && cv.title === oldName) cv.title = newName;
        addHistory(w, 'Nome alterado para ' + newName); res.changed = true;
        res.reply = 'Feito — agora o widget se chama “' + newName + '”.';
        return res;
      }
    }
    if (w.tpl === 'agua' && /(mais um copo|bebi|registrar copo)/.test(t)) {
      w.value = Math.min(20, (w.value || 0) + 1); addHistory(w, 'Copo registrado pelo chat'); res.changed = true;
      res.reply = 'Feito — mais um copo registrado: ' + w.value + ' de ' + w.goal + '.';
      return res;
    }
    if (w.tpl === 'mercado' && /(adicione|adiciona|coloque|acrescente)/.test(t)) {
      var rawItems = String(raw || '').replace(/^.*?(?:adicione|adiciona|coloque|acrescente)\s+/i, '').replace(/[.]$/, '');
      var added = addMarketItems(w, rawItems);
      if (added.length) {
        addHistory(w, 'Itens adicionados pelo chat'); res.changed = true;
        res.reply = 'Feito — adicionei ' + added.map(function (a) { return a.t + ' (' + a.aisle + ')'; }).join(', ') + '.';
        return res;
      }
    }
    res.reply = 'Ainda não sei mudar isso. Tente “Mude a meta para 10.”, “Deixe o widget azul.” ou “Zere o placar.”';
    return res;
  }

  function setPageStatus(state, text) {
    $$('[data-pstatus]').forEach(function (el) {
      el.classList.toggle('is-checking', state === 'checking');
      el.classList.toggle('is-ok', state === 'ok');
      var ico = el.querySelector('.pstatus__ico'); if (ico) ico.innerHTML = state === 'checking' ? icon('spin', 'spin') : icon('check');
      var txt = el.querySelector('.pstatus__txt'); if (txt) txt.textContent = currentLocale() === 'pt-BR' ? text : localized(text);
    });
  }
  function schedulePageStatus(w) {
    clearTimeout(store.pageTimer);
    if (!w || !document.querySelector('[data-pstatus]')) return;
    setPageStatus('checking', 'Verificando a versão mais recente…');
    var id = w.id;
    store.pageTimer = setTimeout(function () {
      var cur = widgetById(id);
      if (cur && document.querySelector('[data-pstatus]')) setPageStatus('ok', 'Versão ' + cur.rev + ' · atualizada agora');
    }, 1000);
  }


  // ---------- casca r4: sidebar, topbar, chat, página do widget ----------
  // The creation instruction is a normal editable message, so the existing chat flow creates the widget.
  var CREATE_WIDGET_PROMPT = 'Crie um widget para a Tela de Início.';
  function sidebarHTML() {
    var path = parseHash().path;
    function footLink(href, ic, label) {
      var on = path === href.replace('#', '');
      return '<a class="footlink' + (on ? ' is-active' : '') + '" href="' + href + '"' + (on ? ' aria-current="page"' : '') + '>' + icon(ic) + '<span>' + label + '</span></a>';
    }
    return '<aside class="side' + (store.drawerOpen ? ' is-open' : '') + '" aria-label="Navegação do DougBot">' +
      '<div class="side__brand">' + logo() + '<button type="button" class="iconbtn side__close" data-act="close-drawer" aria-label="Fechar menu">' + icon('x') + '</button></div>' +
      '<button type="button" class="newchat" data-act="new-chat">' + icon('plus') + '<span>Nova conversa</span></button>' +
      '<button type="button" class="newchat newchat--create" data-act="create-widget">' + icon('sparkle') + '<span>Criar widget</span></button>' +
      '<div class="side__sp"></div>' +
      '<div class="side__foot">' +
        '<nav class="side__more" aria-label="Seções">' +
          footLink('#/widgets', 'widgets', 'Widgets') +
          footLink('#/ajustes', 'settings', 'Modelos') +
        '</nav>' +
      '</div>' +
    '</aside>';
  }
  var ITEM_CONV = { placar: 1, reuniao: 1, agua: 1, pedidos: 1, mercado: 1 };

  function shell(content, opts) {
    opts = opts || {};
    var isDark = store.theme === 'dark';
    var themeBtn = '<button type="button" class="iconbtn" data-act="theme" aria-label="' + (isDark ? 'Usar tema claro' : 'Usar tema escuro') + '" title="' + (isDark ? 'Tema claro' : 'Tema escuro') + '">' + icon(isDark ? 'sun' : 'moon') + '</button>';
    var topbar = opts.bare ? '' : '<header class="topbar">' +
      (isMobile() ? '<button type="button" class="iconbtn topbar__menu" data-act="open-drawer" aria-label="Abrir menu" aria-expanded="' + (store.drawerOpen ? 'true' : 'false') + '">' + icon('menu') + '</button><span class="topbar__mark" aria-hidden="true">' + logoMark(24) + '</span>' : '') +
      '<span class="topbar__title">' + esc(opts.topTitle || '') + '</span>' +
      '<span class="topbar__sp"></span>' + themeBtn +
    '</header>';
    return '<div class="app' + (opts.bare ? ' app--bare' : '') + (store.drawerOpen ? ' has-drawer' : '') + '">' +
      '<a class="skip" href="#main">Pular para o conteúdo</a>' +
      (opts.bare ? '' : sidebarHTML()) +
      (store.drawerOpen && !opts.bare ? '<button type="button" class="drawer-scrim" data-act="close-drawer" aria-label="Fechar menu" tabindex="-1"></button>' : '') +
      '<div class="maincol">' + topbar + '<main id="main" class="main" tabindex="-1">' + content + '</main></div>' +
      (opts.overlay || '') +
      '<div id="modal-root">' + modalHTML() + '</div>' +
    '</div>';
  }

  function chatWorkspaceHTML(conv, opts) {
    opts = opts || {};
    var w = conv.widgetId ? widgetById(conv.widgetId) : null;
    var showPanel = !!w && !isMobile() && opts.withPanel !== false && (opts.forcePanel || store.panelOpen !== false);
    return '<div class="workspace' + (showPanel ? ' has-panel' : '') + '">' +
      '<section class="chatpane" aria-label="Conversa com o DougBot">' + chatInnerHTML(conv) + '</section>' +
      (showPanel ? '<aside class="artpane" aria-label="' + esc('Página do widget ' + w.name) + '">' + widgetPageInnerHTML(w, conv, { full: false }) + '</aside>' : '') +
    '</div>';
  }

  function chatInnerHTML(conv) {
    var empty = !conv.msgs.length && !conv.building && !conv.pending && !conv.agentBusy;
    var inner;
    if (empty) inner = chatEmptyHTML();
    else {
      var msgs = conv.msgs.map(function (m) { return messageHTML(m, conv); }).join('');
      inner = '<div class="msgs">' + msgs + (conv.pending ? pendingHTML(conv) : '') + (conv.building ? buildingHTML(conv) : '') + (conv.agentBusy ? agentWorkingHTML(conv) : '') + '</div>';
    }
    return '<div class="chatbody" id="chatbody">' + inner + '</div>' + chatComposerHTML(conv);
  }

  function chatEmptyHTML() {
    return '<div class="chat-empty">' +
      '<span class="chat-empty__mark" aria-hidden="true">' + logoMark(40) + '</span>' +
      '<h1 class="chat-empty__title">No que posso ajudar?</h1>' +
      '<p class="chat-empty__sub"><span class="chip chip--ghost">' + icon('widgets') + 'Widgets para a Tela de Início</span></p>' +
      '<div class="sugs" role="group" aria-label="Sugestões">' +
        '<button type="button" class="sug sug--main" data-act="create-widget">' + icon('sparkle') + 'Criar um widget para a Tela de Início</button>' +
        '<button type="button" class="sug" data-act="sug" data-v="agua">Contador de água</button>' +
        '<button type="button" class="sug" data-act="sug" data-v="pedidos">Pedidos da planilha</button>' +
        '<button type="button" class="sug" data-act="sug" data-v="widgets">Ver meus widgets</button>' +
      '</div>' +
    '</div>';
  }

  function botAvatar() {
    return '<span class="msg__av" aria-hidden="true">' + logoMark(22) + '</span>';
  }
  function messageHTML(m, conv) {
    if (m.role === 'user') {
      return '<div class="msg msg--user"><div class="bubble bubble--user">' + esc(m.text) + '</div></div>';
    }
    if (m.type === 'result') {
      return '<div class="msg msg--bot">' + botAvatar() + '<div class="msg__body msg__body--wide">' + resultHTML(m) + '</div></div>';
    }
    if (m.type === 'perm') {
      return '<div class="msg msg--bot">' + botAvatar() + '<div class="msg__body msg__body--wide">' + permInlineHTML(m) + '</div></div>';
    }
    if (m.type === 'limit') {
      var full = store.widgets.length >= 5;
      var card;
      if (full) {
        card = '<div class="limitcard" role="group" aria-label="Limite de 5 widgets">' +
          '<div class="limitcard__head"><span class="limitcard__ico">' + icon('layers') + '</span><h3 class="limitcard__title">Você chegou ao limite de 5 widgets</h3></div>' +
          '<p class="limitcard__body">Apague um widget para abrir espaço: estado, versões e rotina do apagado somem da conta. Nada é criado pela metade.</p>' +
          '<div class="limitcard__actions"><button type="button" class="dw-btn dw-btn--primary" data-act="open-limit-modal">' + icon('trash') + 'Escolher qual apagar</button><a class="dw-btn dw-btn--outline" href="#/widgets">' + icon('widgets') + 'Ver widgets</a></div>' +
        '</div>';
      } else {
        card = '<div class="limitcard limitcard--ok" role="status">' +
          '<div class="limitcard__head"><span class="limitcard__ico">' + icon('check') + '</span><h3 class="limitcard__title">Espaço livre agora</h3></div>' +
          '<p class="limitcard__body">Você tem ' + store.widgets.length + ' de 5 widgets. Envie o pedido de novo para criar.</p>' +
        '</div>';
      }
      return '<div class="msg msg--bot">' + botAvatar() + '<div class="msg__body msg__body--wide">' + card + '</div></div>';
    }
    return '<div class="msg msg--bot">' + botAvatar() + '<div class="msg__body"><p class="msg__text">' + esc(m.text) + '</p></div></div>';
  }

  function resultHTML(m) {
    var w = widgetById(m.widgetId); if (!w) return '';
    var plat = m.platform || 'web';
    var out = '<div class="result">' +
      '<div class="chat-widget">' + wSlot(w, 'm', { interactive: true }) + '</div>' +
      connectorSealHTML(w) + permissionCardHTML(w) + widgetStatusBannerHTML(w) +
      '<button type="button" class="artifact" data-act="open-artifact" data-id="' + esc(w.id) + '">' +
        '<span class="artifact__ico">' + icon(w.icon || 'widgets') + '</span>' +
        '<span class="artifact__txt"><b>' + esc(w.name) + '</b><span>Widget · Só você</span></span>' +
        icon('right') +
      '</button>';
    var pendPerm = w.connector && currentPerm(w) !== 'granted';
    if (m.instructions !== false && !pendPerm) {
      if (plat === 'android') {
        out += androidAddHTML(w);
      } else if (plat === 'iphone') {
        out += '<div class="ios-card"><div class="ios-card__txt"><b>Adicionar ao iPhone</b><span>Adicione \'Widgets\' do DougBot à Tela de Início e escolha este widget.</span></div><a class="dw-btn dw-btn--outline dw-btn--sm" href="#/ios/' + esc(w.id) + '">' + icon('phone') + 'Ver os passos no iPhone</a></div>' +
          '<span class="scope-tag">App · referência</span>';
      }
    }
    if (desktopBridge()) {
      var dwRes = desktopWidgetFor(w.id);
      var busyW = !!HW.desktopBusy[w.id];
      var wid = esc(w.id);
      if (dwRes) {
        out += '<div class="desktop-inline" role="group" aria-label="Desktop">' +
          '<button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="dw-focus" data-id="' + wid + '" data-active="' + (dwRes.active ? '1' : '0') + '"' + (busyW ? ' disabled' : '') + '>' + icon('monitor') + 'Abrir no desktop</button>' +
          '<details class="ovm"><summary class="iconbtn ovm__trigger" aria-label="Mais opções do desktop" title="Mais opções">' + icon('more') + '</summary><div class="ovm__body" role="menu">' +
          '<button type="button" class="ovm__item" role="menuitem" data-act="dw-toggle" data-id="' + wid + '" data-active="' + (dwRes.active ? '1' : '0') + '"' + (busyW ? ' disabled' : '') + '>' + icon(dwRes.active ? 'pause' : 'play') + (dwRes.active ? 'Desativar no desktop' : 'Ativar no desktop') + '</button>' +
          '<button type="button" class="ovm__item" role="menuitem" data-act="dw-remove" data-id="' + wid + '"' + (busyW ? ' disabled' : '') + '>' + icon('x') + 'Remover do desktop</button>' +
          '</div></details></div>';
      } else {
        out += '<div class="desktop-inline" role="group" aria-label="Desktop"><button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="dw-add" data-id="' + wid + '"' + (busyW ? ' disabled' : '') + '>' + icon('monitor') + (busyW ? 'Adicionando…' : 'Adicionar ao desktop') + '</button></div>';
      }
    }
    return out + '</div>';
  }

  function permInlineHTML(m) {
    var c = CONNECTORS[m.connector]; if (!c) return '';
    var iw = m && m.widgetId ? widgetById(m.widgetId) : null;
    var st = iw ? currentPerm(iw) : (m && m.widgetId ? 'pending' : (store.perm[c.id] || 'pending'));
    var wattr = iw ? ' data-w-id="' + esc(iw.id) + '"' : '';
    var iattr = iw ? ' data-id="' + esc(iw.id) + '"' : '';
    if (st === 'granted') {
      return '<div class="permcard permcard--ok" role="status"><span class="permcard__ico">' + icon('check') + '</span><div class="permcard__txt"><b>Acesso permitido</b><span>' + esc(c.app) + ' · ' + esc(c.scope.toLowerCase()) + (c.id === 'pedidos' ? ' · em segundo plano' : '') + ' · exemplo</span></div><button type="button" class="link-btn" data-act="open-perms" data-w="' + c.id + '"' + iattr + ' data-bg="0">Ver permissão</button></div>';
    }
    var refused = st === 'refused' || st === 'revoked';
    var title = m.mode === 'bg' ? 'Permissão em segundo plano' : 'Permitir acesso?';
    if (refused) title = st === 'revoked' ? 'Permissão revogada' : 'Permissão não concedida';
    var body;
    if (refused) body = '<span class="chip chip--wrap">' + icon('lock') + 'Dados ocultos · ' + esc(c.app) + '</span><span class="chip chip--ghost">' + icon('eye') + 'Sem acesso</span>';
    else if (m.mode === 'bg') body = '<span class="chip chip--wrap">' + icon('table') + 'Planilha de pedidos · só leitura</span><span class="chip chip--ghost">' + icon('clock') + '2º plano · 1 h</span>';
    else body = '<span class="chip chip--wrap">' + icon('link') + esc(c.app) + '</span><span class="chip chip--ghost">' + icon('eye') + esc(c.scope) + '</span>';
    var actions;
    if (refused) actions = '<button type="button" class="dw-btn dw-btn--primary" data-act="perm-allow" data-c="' + c.id + '"' + wattr + ' data-mode="' + (m.mode === 'bg' ? 'bg' : 'inline') + '">' + icon('shield') + 'Permitir de novo</button>';
    else if (m.mode === 'bg') actions = '<button type="button" class="dw-btn dw-btn--outline" data-act="perm-deny" data-c="' + c.id + '"' + wattr + '>Recusar</button><button type="button" class="dw-btn dw-btn--primary" data-act="perm-allow" data-c="' + c.id + '"' + wattr + ' data-mode="bg">' + icon('shield') + 'Permitir</button>';
    else actions = '<button type="button" class="dw-btn dw-btn--outline" data-act="perm-deny" data-c="' + c.id + '"' + wattr + '>Negar</button><button type="button" class="dw-btn dw-btn--primary" data-act="perm-allow" data-c="' + c.id + '"' + wattr + ' data-mode="inline">' + icon('shield') + 'Permitir</button>';
    return '<div class="permcard' + (refused ? ' permcard--warn' : '') + '" role="group" aria-label="' + esc(title) + '">' +
      '<div class="permcard__head"><span class="permcard__ico">' + icon(refused ? 'lock' : 'shield') + '</span><h3 class="permcard__title">' + esc(title) + '</h3></div>' +
      '<div class="permcard__body permcard__chips">' + body + '</div>' +
      (refused ? '' : '<div class="permcard__body"><b>Roda em segundo plano</b> · dados da última leitura (até 32 KiB) e o resumo ficam na sua conta DougBot; tokens ficam só no servidor. Nada é escrito no app.</div>') +
      '<div class="permcard__actions">' + actions + '</div>' +
      '<div class="permcard__foot"><button type="button" class="link-btn" data-act="open-perms" data-w="' + c.id + '"' + iattr + ' data-bg="0">' + icon('info') + 'Ver detalhes</button><span class="micro">' + icon('shield') + (m.mode === 'bg' && !refused ? 'Próxima tela' : 'Revogável') + '</span></div>' +
    '</div>';
  }

  function pendingHTML(conv) {
    var p = conv.pending; if (!p || p.type !== 'phone') return '';
    return '<div class="msg msg--bot">' + botAvatar() + '<div class="msg__body"><p class="msg__text">É para qual celular? <b>iPhone ou Android</b></p>' +
      '<div class="quicks" role="group" aria-label="Escolher aparelho ou só ver na web">' +
        '<button type="button" class="quick" data-act="quick-phone" data-v="iphone">' + icon('phone') + 'iPhone</button>' +
        '<button type="button" class="quick" data-act="quick-phone" data-v="android">' + icon('phone') + 'Android</button>' +
        '<button type="button" class="quick quick--ghost" data-act="quick-phone" data-v="web">' + icon('eye') + 'Só quero ver na web</button>' +
      '</div></div></div>';
  }

  function buildingHTML(conv) {
    var b = conv.building;
    var s1 = b.step >= 1;
    return '<div class="msg msg--bot">' + botAvatar() + '<div class="msg__body"><div class="progress" role="status" aria-live="polite">' +
      '<p class="progress__line' + (s1 ? ' is-done' : '') + '">' + (s1 ? icon('check') : icon('spin', 'spin')) + '<span>Preparando o layout do widget…</span></p>' +
      (s1 ? '<p class="progress__line"><span class="progress__ico">' + icon('spin', 'spin') + '</span><span>Revisando os tamanhos…</span></p>' : '') +
    '</div></div></div>';
  }

  function chatComposerHTML(conv) {
    var draft = store.chat.draft || '';
    return '<form class="composer" data-chat-form autocomplete="off">' +
      (store.plusOpen ? '<div class="plusmenu" role="menu" aria-label="Mais opções">' +
        '<button type="button" class="plusmenu__item" role="menuitem" data-act="create-widget">' + icon('sparkle') + 'Criar widget</button>' +
        '<button type="button" class="plusmenu__item" role="menuitem" data-act="go" data-href="#/widgets">' + icon('widgets') + 'Ver meus widgets</button>' +
        '<button type="button" class="plusmenu__item" role="menuitem" data-act="go" data-href="#/ajustes">' + icon('settings') + 'Modelos em Ajustes › Widgets</button>' +
      '</div>' : '') +
      (store.chat.skill === 'create_widget' ? '<div class="composer__skill" role="status"><span class="composer__skilltag">' + icon('sparkle') + 'Criar widget</span></div>' : '') +
      '<div class="composer__box">' +
        '<button type="button" class="iconbtn composer__plus" data-act="composer-plus" aria-label="Mais opções" aria-haspopup="menu" aria-expanded="' + (store.plusOpen ? 'true' : 'false') + '">' + icon('plus') + '</button>' +
        '<textarea id="chat-input" class="composer__input" rows="1" placeholder="Pergunte ou peça um widget…" aria-label="Mensagem para o DougBot" data-chat-input>' + esc(draft) + '</textarea>' +
        '<button type="button" class="iconbtn composer__mic" data-act="composer-mic" aria-label="Ditar mensagem (exemplo)">' + icon('mic') + '</button>' +
        '<button type="submit" class="sendbtn" data-chat-send aria-label="Enviar"' + (draft.trim() ? '' : ' disabled') + '>' + icon('arrowup') + '</button>' +
      '</div>' +
    '</form>';
  }

  // ---------- página do widget (painel desktop e tela cheia no 390) ----------
  function widgetPageInnerHTML(w, conv, opts) {
    opts = opts || {};
    var full = !!opts.full;
    var onDesktop = !!(desktopBridge() && desktopWidgetFor(w.id));
    var menu = store.menuOpen ? '<div class="pmenu" role="menu" aria-label="Opções do widget">' +
      '<button type="button" class="pmenu__item" role="menuitem" data-act="edit-chat" data-id="' + esc(w.id) + '">' + icon('chat') + 'Editar pelo chat</button>' +
      '<button type="button" class="pmenu__item" role="menuitem" data-act="edit-visual" data-id="' + esc(w.id) + '">' + icon('pencil') + 'Editar visualmente</button>' +
      '<button type="button" class="pmenu__item" role="menuitem" data-act="refresh-widget" data-id="' + esc(w.id) + '">' + icon('refresh') + 'Atualizar</button>' +
      (w.routine ? '<button type="button" class="pmenu__item" role="menuitem" data-act="routine-toggle" data-id="' + esc(w.id) + '">' + icon(w.routine.pausedReason ? 'play' : 'pause') + (w.routine.pausedReason ? 'Retomar rotina' : 'Pausar rotina') + '</button>' : '') +
      '<button type="button" class="pmenu__item" role="menuitem" data-act="open-perms" data-id="' + esc(w.id) + '">' + icon('shield') + 'Permissões</button>' +
      (onDesktop ? '<button type="button" class="pmenu__item" role="menuitem" data-act="dw-remove" data-id="' + esc(w.id) + '">' + icon('monitor') + 'Remover do desktop</button>' : '') +
      '<button type="button" class="pmenu__item pmenu__item--danger" role="menuitem" data-act="ask-delete" data-id="' + esc(w.id) + '">' + icon('trash') + 'Apagar de vez</button>' +
    '</div>' : '';
    var head = '<header class="wp-head">' +
      (full ? '<button type="button" class="iconbtn" data-act="close-page" aria-label="Voltar para a conversa">' + icon('x') + '</button>' : '') +
      '<div class="wp-title"><h2 class="wp-name">' + esc(w.name) + '</h2><span class="wp-badge">Widget · Só você</span></div>' +
      '<div class="wp-actions"><button type="button" class="iconbtn" data-act="toggle-menu" aria-label="Opções do widget" aria-haspopup="menu" aria-expanded="' + (store.menuOpen ? 'true' : 'false') + '">' + icon('more') + '</button>' +
        (!full ? '<button type="button" class="iconbtn" data-act="close-panel" aria-label="Fechar painel do widget">' + icon('x') + '</button>' : '') +
      '</div>' + menu +
    '</header>';
    var status = '<p class="pstatus is-ok" data-pstatus data-pid="' + esc(w.id) + '"><span class="pstatus__ico">' + icon('check') + '</span><span class="pstatus__txt">Versão ' + w.rev + ' · atualizada agora</span></p>' + '<div style="margin:0 0 10px">' + syncBadgeHTML(w) + '</div>' + widgetStatusBannerHTML(w);
    var sizes = [['p', 'Pequeno'], ['m', 'Médio'], ['g', 'Grande'], ['xl', 'Extra grande (iOS 27+)']].map(function (s) {
      return '<section class="wsize" aria-label="Tamanho ' + s[1] + '"><h3 class="wsize__label">' + s[1] + '</h3><div class="wsize__wrap">' + wSlot(w, s[0], { interactive: true }) + '</div></section>';
    }).join('');
    var homesec = '<section class="homesec" aria-labelledby="home-h-' + esc(w.id) + '"><div class="homesec__head"><h3 class="h3" id="home-h-' + esc(w.id) + '">Adicionar à Tela de Início</h3><span class="chip chip--ghost">App · referência</span></div>' + androidCardHTML(w) + iosCardHTML(w) + '</section>';
    var desktopSec = desktopManageHTML(w);
    var body = '<div class="wp-body">' + connectorSealHTML(w) + permissionCardHTML(w) + status + desktopSec + '<div class="wp-sizes">' + sizes + '</div>' + homesec + '</div>';
    var d = store.pageChange || '';
    var foot = '<div class="wp-foot">' +
      '<button type="button" class="dw-btn dw-btn--outline dw-btn--block" data-act="edit-visual" data-id="' + esc(w.id) + '">' + icon('pencil') + 'Editar visualmente</button>' +
      '<form class="chg" data-page-form autocomplete="off">' +
        '<input id="page-change" class="chg__input" type="text" placeholder="Diga ao DougBot o que mudar" aria-label="Diga ao DougBot o que mudar" data-page-input value="' + esc(d) + '">' +
        '<button type="button" class="iconbtn chg__mic" data-act="page-mic" aria-label="Ditar mudança para o DougBot (exemplo)">' + icon('mic') + '</button>' +
        '<button type="submit" class="sendbtn" data-page-send aria-label="Enviar mudança"' + (d.trim() ? '' : ' disabled') + '>' + icon('arrowup') + '</button>' +
      '</form>' +
    '</div>';
    return head + body + foot;
  }

  function widgetFullHTML(w, conv) {
    return '<div class="artpane artpane--full">' + widgetPageInnerHTML(w, conv, { full: true }) + '</div>';
  }

  // ---------- ações do chat ----------
  function scrollChatToBottom() {
    var b = $('#chatbody');
    if (b) b.scrollTop = b.scrollHeight;
  }
  function freshChat() {
    var convs = store.chat.convs, n = convs.novo;
    if (n && (n.msgs.length || n.widgetId || n.pending || n.building)) {
      var nid = 'c' + (store.seq++);
      var copy = deep(n); copy.id = nid; convs[nid] = copy;
      convs.novo = { id: 'novo', title: 'Nova conversa', msgs: [], widgetId: null, pending: null, building: null, skill: null };
    }
    clearTimeout(store.buildTimer1); clearTimeout(store.buildTimer2);
    if (convs.novo) convs.novo.skill = null;
    store.chat.active = 'novo'; store.chat.draft = ''; store.chat.skill = null; store.plusOpen = false; store.menuOpen = false; store.drawerOpen = false;
    store.panelOpen = true; store.suppressPanelOpen = false;
  }
  function newChat() {
    freshChat();
    if (location.hash === '#/chat') render(); else go('#/chat');
  }
  function createWidgetChat() {
    freshChat();
    var conv = store.chat.convs.novo;
    if (conv) conv.skill = 'create_widget';
    store.chat.draft = CREATE_WIDGET_PROMPT;
    store.chat.skill = 'create_widget';
    store.focusAfterRender = '#chat-input';
    if (location.hash === '#/chat') render(); else go('#/chat');
  }

  function startCreation(conv, reqType) {
    conv.pending = { type: 'phone', reqType: reqType };
    store.scrollChat = true;
    store.focusAfterRender = '[data-act="quick-phone"]';
    render(); scrollChatToBottom();
  }

  function beginCreation(conv, reqType, platform) {
    if (conv.building) return;
    conv.building = { reqType: reqType, platform: platform || 'web', step: 0 };
    store.scrollChat = true;
    render(); scrollChatToBottom();
    clearTimeout(store.buildTimer1); clearTimeout(store.buildTimer2);
    store.buildTimer1 = setTimeout(function () {
      if (!conv.building) return;
      conv.building.step = 1;
      render(); scrollChatToBottom();
      store.buildTimer2 = setTimeout(function () { finalizeCreation(conv); }, 850);
    }, 750);
  }
  function choosePhone(conv, platform) {
    if (!conv.pending || conv.building) return;
    var reqType = conv.pending.reqType;
    conv.msgs.push({ role: 'user', text: platform === 'android' ? 'Android' : platform === 'iphone' ? 'iPhone' : 'Só quero ver na web' });
    conv.pending = null;
    beginCreation(conv, reqType, platform);
  }

  async function finalizeCreation(conv) {
    var b = conv.building; if (!b) return;
    conv.building = null;
    if (store.widgets.length >= 5) {
      conv.msgs.push({ role: 'bot', type: 'limit', reqType: b.reqType });
      store.scrollChat = true;
      render(); scrollChatToBottom();
      return;
    }
    if (!navigator.onLine || HW.offline) {
      conv.msgs.push({ role: 'bot', type: 'text', text: 'Sem internet: criar um widget precisa de conexão.' });
      store.scrollChat = true; render(); scrollChatToBottom();
      return;
    }
    store.scrollChat = true; render(); scrollChatToBottom();
    try {
      var w = await apiCreateTemplate(b.reqType, { platform: b.platform, note: 'Criado pelo chat', example: false });
      if (b.platform === 'android') w.androidSize = '4x2';
      store.widgets.push(w);
      conv.widgetId = w.id;
      conv.msgs.push({ role: 'bot', type: 'result', widgetId: w.id, platform: b.platform });
      if (w.connector && currentPerm(w) !== 'granted') {
        conv.msgs.push({ role: 'bot', type: 'perm', connector: w.connector.id, widgetId: w.id, mode: w.connector.id === 'pedidos' ? 'bg' : 'inline' });
      }
      store.panelOpen = true;
      cacheState();
      store.scrollChat = true;
      render(); scrollChatToBottom(); schedulePageStatus(w);
    } catch (e) {
      if (e && e.unauthorized) return;
      if (e && e.status === 409) conv.msgs.push({ role: 'bot', type: 'limit', reqType: b.reqType });
      else conv.msgs.push({ role: 'bot', type: 'text', text: e && e.network ? 'Sem internet: criar um widget precisa de conexão.' : ('Não foi possível criar o widget: ' + (e.message || 'erro')) });
      store.scrollChat = true; render(); scrollChatToBottom();
    }
  }

  async function deleteWidgetFromChat(w, conv, text) {
    conv.msgs.push({ role: 'user', text: text });
    if (!navigator.onLine) {
      conv.msgs.push({ role: 'bot', type: 'text', text: 'Sem internet: apagar o widget precisa de conexão.' });
      store.scrollChat = true; render(); scrollChatToBottom(); return;
    }
    try {
      await api(hwBase() + '/' + w.id, { method: 'DELETE' });
    } catch (e) {
      if (e && e.unauthorized) return;
      if (!(e && e.status === 404)) {
        conv.msgs.push({ role: 'bot', type: 'text', text: 'Não foi possível apagar: ' + (e.message || 'erro') });
        store.scrollChat = true; render(); scrollChatToBottom(); return;
      }
    }
    try { saveQueue(queueList().filter(function (it) { return it.widgetId !== w.id; })); } catch (e2) {}
    forgetDesktopWidget(w.id);
    store.widgets = store.widgets.filter(function (x) { return x.id !== w.id; });
    if (store.editor.id === w.id) { store.editor.id = null; store.editor.draft = null; }
    conv.widgetId = null;
    conv.msgs.push({ role: 'bot', type: 'text', text: 'Widget “' + w.name + '” apagado · estado, versões e rotina removidos.' });
    cacheState();
    showToast('Widget “' + w.name + '” apagado · estado e versões removidos');
    store.scrollChat = true; render(); scrollChatToBottom();
  }

  var AGENT_POLL_MS = 900;
  function sleepMs(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  function newClientId() {
    try { if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID(); } catch (e) {}
    return 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
  function widgetSignature(v) {
    return JSON.stringify([v && v.rev, v && v.specRev, v && v.name, v && v.permission, v && v.data, v && v.updatedAt, v && v.status, v && v.connectorState]);
  }
  function agentWorkingHTML() {
    return '<div class="msg msg--bot">' + botAvatar() + '<div class="msg__body"><div class="progress" role="status" aria-live="polite">' +
      '<p class="progress__line"><span class="progress__ico">' + icon('spin', 'spin') + '</span><span>O agente está trabalhando…</span></p>' +
    '</div></div></div>';
  }
  async function resolveWidgetAgent() {
    var st = null;
    try { st = await api(orgBase() + '/ai-status'); } catch (e) { if (e && e.unauthorized) throw e; }
    var ready = {};
    if (st && Array.isArray(st.agents)) st.agents.forEach(function (a) { if (a && a.state === 'ready') ready[a.agentId] = true; });
    var list = await api(orgBase() + '/agents');
    var agents = (list && list.agents) || [];
    var candidates = agents.filter(function (a) {
      if (!a || a.canTalk === false) return false;
      return st && Array.isArray(st.agents) ? ready[a.id] === true : true;
    });
    if (!candidates.length) return null;
    var rh = candidates.filter(function (a) { return a.builtin === 'right_hand' && a.listed !== false; })[0];
    return rh || candidates.filter(function (a) { return a.listed !== false; })[0] || candidates[0];
  }
  async function openWidgetAgentDm(agentId) {
    var res = await api(orgBase() + '/dms', { method: 'POST', body: { agentId: agentId } });
    if (!res || !res.channelId) throw new Error('Não foi possível abrir a conversa com o agente');
    return res.channelId;
  }
  async function postAgentChat(channelId, body) {
    return api(orgBase() + '/channels/' + encodeURIComponent(channelId) + '/messages', {
      method: 'POST',
      body: { body: body, clientId: newClientId() }
    });
  }
  async function listAgentChat(channelId, limit) {
    var data = await api(orgBase() + '/channels/' + encodeURIComponent(channelId) + '/messages?limit=' + (limit || 30));
    return (data && data.messages) || [];
  }
  async function fetchWidgetViews() {
    var data = await api(hwBase());
    return (data && data.widgets) || [];
  }
  async function sendAgentChat(conv, text) {
    if (conv.agentBusy) { showToast('Só um instante: o agente está respondendo.'); return; }
    conv.msgs.push({ role: 'user', text: text });
    store.scrollChat = true;
    if (!navigator.onLine || HW.offline) {
      conv.msgs.push({ role: 'bot', type: 'text', text: 'Sem internet: criar um widget precisa de conexão.' });
      render(); scrollChatToBottom(); return;
    }
    conv.agentBusy = true;
    render(); scrollChatToBottom();
    try {
      var channelId = conv.channelId;
      if (!channelId) {
        var ag = await resolveWidgetAgent();
        if (!ag) {
          conv.agentBusy = false;
          conv.msgs.push({ role: 'bot', type: 'text', text: 'Nenhum agente com IA disponível neste workspace. Conecte uma IA a um agente e tente de novo.' });
          showToast('Nenhum agente com IA disponível');
          render(); scrollChatToBottom(); return;
        }
        channelId = await openWidgetAgentDm(ag.id);
        conv.channelId = channelId;
        conv.agentId = ag.id;
        conv.agentName = ag.name || 'Agente';
      }
      if (!conv._agentSeenMsgs) conv._agentSeenMsgs = {};
      if (!conv._agentSeenWidgets) conv._agentSeenWidgets = {};
      if (!conv._agentInitialized) {
        try { (await listAgentChat(channelId, 50)).forEach(function (m) { if (m && m.id) conv._agentSeenMsgs[m.id] = true; }); } catch (e) { if (e && e.unauthorized) throw e; }
        try { (await fetchWidgetViews()).forEach(function (v) { if (v && v.id) conv._agentSeenWidgets[v.id] = widgetSignature(v); }); } catch (e) { if (e && e.unauthorized) throw e; }
        conv._agentInitialized = true;
      }
      var posted = await postAgentChat(channelId, text);
      if (posted && posted.id) conv._agentSeenMsgs[posted.id] = true;
      var deadline = Date.now() + 120000;
      var changedView = null;
      var gotReply = false;
      var replyAt = 0;
      while (Date.now() < deadline) {
        await sleepMs(AGENT_POLL_MS);
        try {
          var views = await fetchWidgetViews();
          for (var i = 0; i < views.length; i++) {
            var v = views[i];
            if (!v || !v.id) continue;
            var sig = widgetSignature(v);
            if (conv._agentSeenWidgets[v.id] !== sig) {
              conv._agentSeenWidgets[v.id] = sig;
              if (!changedView) changedView = v;
            }
          }
        } catch (e) { if (e && e.unauthorized) throw e; }
        try {
          var msgs = await listAgentChat(channelId, 30);
          msgs.forEach(function (m) {
            if (!m || !m.id || conv._agentSeenMsgs[m.id]) return;
            conv._agentSeenMsgs[m.id] = true;
            if (m.author && m.author.type === 'agent' && m.body && m.body.trim()) {
              conv.msgs.push({ role: 'bot', type: 'text', text: m.body });
              if (!gotReply) replyAt = Date.now();
              gotReply = true;
            }
          });
          if (gotReply) { render(); scrollChatToBottom(); }
        } catch (e) { if (e && e.unauthorized) throw e; }
        if (changedView) break;
        if (gotReply && Date.now() - replyAt > 3000) break;
      }
      conv.agentBusy = false;
      if (changedView) {
        var existing = widgetById(changedView.id);
        var isNew = !existing;
        if (existing) applyViewToExisting(existing, changedView); else store.widgets.push(mapView(changedView));
        cacheState();
        var cw = widgetById(changedView.id);
        if (cw) {
          if (isNew) {
            conv.widgetId = cw.id;
            conv.msgs.push({ role: 'bot', type: 'result', widgetId: cw.id, platform: 'web' });
            if (cw.connector && currentPerm(cw) !== 'granted') {
              conv.msgs.push({ role: 'bot', type: 'perm', connector: cw.connector.id, widgetId: cw.id, mode: cw.connector.id === 'pedidos' ? 'bg' : 'inline' });
            }
            store.panelOpen = true;
            showToast('Widget criado pelo agente');
          } else {
            showToast('Widget atualizado pelo agente');
          }
          notifyDesktopWidget(cw.id);
          schedulePageStatus(cw);
        }
      } else if (!gotReply) {
        conv.msgs.push({ role: 'bot', type: 'text', text: 'O agente ainda está trabalhando. Abra a conversa no DougBot ou envie outra mensagem para tentar de novo.' });
      }
      store.scrollChat = true;
      render();
      scrollChatToBottom();
    } catch (e) {
      conv.agentBusy = false;
      if (e && e.unauthorized) return;
      conv.msgs.push({ role: 'bot', type: 'text', text: e && e.network ? 'Sem internet: criar um widget precisa de conexão.' : ('Não foi possível falar com o agente: ' + (e && e.message ? e.message : 'erro')) });
      showToast(e && e.network ? 'Sem internet' : 'Não foi possível falar com o agente');
      store.scrollChat = true; render(); scrollChatToBottom();
    }
  }

  function sendChat(convId, raw) {
    var conv = store.chat.convs[convId]; if (!conv) return;
    var text = String(raw || '').trim(); if (!text) return;
    if (conv.building) { showToast('Só um instante: o widget está sendo preparado.'); return; }
    store.chat.draft = ''; store.chat.skill = null; store.plusOpen = false;
    if (conv.skill === 'create_widget') { sendAgentChat(conv, text); return; }
    var t = norm(text);
    if (conv.pending && conv.pending.type === 'phone') {
      conv.msgs.push({ role: 'user', text: text });
      if (/android/.test(t)) choosePhone(conv, 'android');
      else if (/iphone|ios/.test(t)) choosePhone(conv, 'iphone');
      else if (/\bweb\b|so quero ver|ver na web/.test(t)) choosePhone(conv, 'web');
      else {
        conv.msgs.push({ role: 'bot', type: 'text', text: 'Toque em uma opção acima: iPhone, Android ou Só quero ver na web.' });
        store.scrollChat = true; render(); scrollChatToBottom();
      }
      return;
    }
    var reqType = detectWidgetRequest(t);
    var wantsCreate = reqType && /(crie|criar|quero um widget|novo widget|faca|monte|widget de|widget com)/.test(t);
    if (wantsCreate) {
      if (!conv.widgetId) {
        conv.msgs.push({ role: 'user', text: text });
        var askedPlatform = /\b(android)\b/.test(t) ? 'android' : /\b(iphone|ios)\b/.test(t) ? 'iphone' : 'web';
        beginCreation(conv, reqType, askedPlatform);
        return;
      }
      var convs = store.chat.convs, nid = 'c' + (store.seq++);
      convs[nid] = { id: nid, title: 'Nova conversa', msgs: [{ role: 'user', text: text }], widgetId: null, pending: { type: 'phone', reqType: reqType }, building: null };
      store.chat.active = nid; store.panelOpen = true; store.menuOpen = false; store.plusOpen = false;
      go('#/chat?c=' + nid);
      return;
    }
    var wantsDelete = /\b(apague|apagar|exclua|excluir|delete|remova|remover)\b/.test(t) && /\b(widget|placar)\b/.test(t) && !/\b(item|itens|tarefa|ficha)\b/.test(t);
    if (conv.widgetId && wantsDelete) {
      var dwid = widgetById(conv.widgetId);
      if (dwid) { deleteWidgetFromChat(dwid, conv, text); return; }
    }
    conv.msgs.push({ role: 'user', text: text });
    if (conv.widgetId) {
      var w = widgetById(conv.widgetId);
      if (w) {
        var res = applyEdit(w, text);
        conv.msgs.push({ role: 'bot', type: 'text', text: res.reply });
        if (res.changed) {
          w.askOpen = false;
          persistWidgetEdit(w, 'Mudado pelo chat').then(function () { cacheState(); schedulePageStatus(w); if (parseHash().path.indexOf('/editor/') !== 0) render(); });
        }
        store.scrollChat = true; render(); scrollChatToBottom(); schedulePageStatus(w);
        return;
      }
    }
    conv.msgs.push({ role: 'bot', type: 'text', text: 'Por aqui eu crio widgets de Tela de Início. Peça, por exemplo: “Crie um widget com placar retrô para contar minhas vitórias e derrotas.”' });
    store.scrollChat = true; render(); scrollChatToBottom();
  }

  function submitPageChange(w, raw) {
    var text = String(raw || '').trim(); if (!text || !w) return;
    var conv = convForWidget(w.id) || store.chat.convs[store.chat.active] || store.chat.convs.novo;
    var nt = norm(text);
    var wantsDelete = /\b(apague|apagar|exclua|excluir|delete|remova|remover)\b/.test(nt) && /\b(widget|placar)\b/.test(nt) && !/\b(item|itens|tarefa|ficha)\b/.test(nt);
    if (wantsDelete) { store.pageChange = ''; deleteWidgetFromChat(w, conv, text); return; }
    conv.msgs.push({ role: 'user', text: text });
    var res = applyEdit(w, text);
    conv.msgs.push({ role: 'bot', type: 'text', text: res.reply });
    if (res.changed) {
      w.askOpen = false;
      persistWidgetEdit(w, 'Mudado pelo chat').then(function () { cacheState(); schedulePageStatus(w); if (parseHash().path.indexOf('/editor/') !== 0) render(); });
    }
    store.pageChange = '';
    store.scrollChat = true;
    render();
    scrollChatToBottom();
    schedulePageStatus(w);
    showToast(res.reply);
  }

  function openArtifact(id) {
    var w = widgetById(id); if (!w) return;
    var c = convForWidget(id);
    if (c) store.chat.active = c.id;
    store.panelOpen = true; store.suppressPanelOpen = false; store.menuOpen = false;
    go('#/widget/' + id);
  }

  function sampleEditFor(w) {
    if (!w) return 'Crie um widget de Tela de Início com placar retrô para contar minhas vitórias e derrotas.';
    if (w.tpl === 'agua') return 'Mude a meta para 10.';
    if (w.tpl === 'placar') return 'Deixe o placar azul.';
    if (w.tpl === 'mercado') return 'Adicione tomate e queijo.';
    return 'Mude o objetivo para 10.';
  }


  // ---------- adicionar à Tela de Início (referência do app, débito) ----------
  function androidAddHTML(w) {
    var sel = w.androidSize || '4x2';
    var added = !!w.androidAdded;
    function opt(v, label, sub) {
      return '<button type="button" class="asize' + (sel === v ? ' is-sel' : '') + '" role="radio" aria-checked="' + (sel === v) + '" data-act="android-size" data-id="' + esc(w.id) + '" data-v="' + v + '"><b>' + label + '</b><span>' + sub + '</span></button>';
    }
    var out = '<div class="addbox" data-addbox="' + esc(w.id) + '">' +
      '<div class="addbox__head"><h4 class="addbox__title">Escolha um tamanho</h4><span class="chip chip--ghost">' + icon('phone') + 'Android · exemplo</span></div>' +
      '<div class="asizes" role="radiogroup" aria-label="Tamanho no Android">' + opt('2x2', '2×2', 'Pequeno') + opt('4x2', '4×2', 'Médio') + opt('4x4', '4×4', 'Grande') + '</div>' +
      (added
        ? '<div class="added" role="status"><span class="added__btn">' + icon('check') + 'Adicionado à Tela de Início</span><button type="button" class="link-btn" data-act="android-unadd" data-id="' + esc(w.id) + '">Remover do exemplo</button></div>'
        : '<button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="android-add" data-id="' + esc(w.id) + '">' + icon('home') + 'Adicionar à Tela de Início</button>') +
      '<p class="addbox__note">' + icon('info') + '<span>Android 12+ · precisa do app</span><span class="chip chip--ghost">App · referência</span></p>';
    if (added) {
      out += '<div class="ahome-mini">' + androidHomeMock(w, sel, { mini: true }) +
        '<div class="ahome-mini__side"><b>Tela de Início · exemplo</b><span>Widget ' + sel.replace('x', '×') + ' com o rótulo DougBot.</span><a class="dw-btn dw-btn--outline dw-btn--sm" href="#/android/' + esc(w.id) + '">' + icon('phone') + 'Ver no Android</a></div></div>';
    }
    return out + '</div>';
  }

  function androidHomeMock(w, size, opts) {
    opts = opts || {};
    var map = { '2x2': 'p', '4x2': 'm', '4x4': 'g' };
    var wsz = map[size] || 'm';
    var wp = w.wallpaper || 0;
    var tiles = '';
    for (var i = 0; i < 4; i++) tiles += '<span class="apptile" aria-hidden="true"></span>';
    var widgetHtml = opts.mini ? renderW(w, { size: 'p', interactive: false }) : wSlot(w, wsz, { interactive: opts.interactive !== false });
    return '<div class="phone phone--android ahome' + (opts.mini ? ' ahome--mini' : '') + (opts.sheet ? ' has-sheet' : '') + '">' +
      '<div class="phone__screen wp-' + wp + '">' + phoneStatusHTML() +
        '<div class="ahome__grid">' +
          '<div class="ahome__widget asize-wrap asize-' + size + (opts.handles && !opts.mini ? ' is-resize' : '') + '" data-android-widget>' +
            (opts.handles && !opts.mini ? '<span class="handle handle--tl" aria-hidden="true"></span><span class="handle handle--tr" aria-hidden="true"></span><span class="handle handle--bl" aria-hidden="true"></span><span class="handle handle--br" aria-hidden="true"></span>' : '') +
            widgetHtml +
          '</div>' +
          '<p class="ahome__cap" aria-hidden="true">DougBot · Widgets</p>' +
          '<div class="a-tiles" aria-hidden="true">' + tiles + '<span class="apptile"></span><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span></div>' +
        '</div>' +
        '<div class="dock" aria-hidden="true"><span class="dock__tile dock__tile--logo">' + logoMark(22) + '</span><span class="dock__tile"></span><span class="dock__tile"></span><span class="dock__tile"></span></div>' +
        (opts.sheet ? androidSheetHTML(w) : '') +
      '</div>' +
    '</div>';
  }

  function androidSheetHTML(w) {
    var rows = ['QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'];
    return '<div class="asheet" role="group" aria-label="Folha de digitação do widget Mercado por corredor">' +
      '<div class="asheet__bar"><button type="button" class="iconbtn" data-act="android-sheet-close" aria-label="Fechar digitação">' + icon('x') + '</button><b class="asheet__title">Mercado por corredor</b><span class="asheet__sp"></span></div>' +
      '<form class="asheet__form" data-android-sheet autocomplete="off">' +
        '<input id="a-sheet-input" class="inp asheet__input" type="text" placeholder="Ex.: Tomate, queijo, pão" aria-label="Itens para adicionar ao mercado" value="' + esc(store.android.sheetText || '') + '" data-android-input>' +
        '<p class="asheet__note">' + icon('lock') + '<span>Só você vê este texto; ele fica na sua conta DougBot.</span></p>' +
        '<button type="submit" class="dw-btn dw-btn--primary dw-btn--block">Enviar</button>' +
      '</form>' +
      '<div class="akbd" aria-hidden="true">' + rows.map(function (row) { return '<div class="akbd__row">' + row.split('').map(function (ch) { return '<span class="akbd__key">' + ch + '</span>'; }).join('') + '</div>'; }).join('') + '</div>' +
    '</div>';
  }

  function androidCardHTML(w) {
    return '<section class="homecard" aria-labelledby="ac-h-' + esc(w.id) + '">' +
      '<div class="homecard__head"><span class="homecard__ico">' + icon('phone') + '</span><h4 class="homecard__title" id="ac-h-' + esc(w.id) + '">Android</h4></div>' +
      androidAddHTML(w) +
    '</section>';
  }
  function iosCardHTML(w) {
    return '<section class="homecard" aria-labelledby="ic-h-' + esc(w.id) + '">' +
      '<div class="homecard__head"><span class="homecard__ico">' + icon('phone') + '</span><div><h4 class="homecard__title" id="ic-h-' + esc(w.id) + '">iPhone</h4><p class="homecard__sub">Adicione \'Widgets\' do DougBot à Tela de Início e escolha este widget.</p></div></div>' +
      '<div class="iosmini">' +
        '<div class="phone phone--ios iosmini__phone"><div class="phone__screen wp-1">' + phoneStatusHTML() +
          '<div class="homescreen"><div class="iosmini__w">' + renderW(w, { size: 'p', interactive: false }) + '</div><p class="ahome__cap" aria-hidden="true">DougBot</p>' +
          '<div class="appgrid" aria-hidden="true"><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span></div></div>' +
          '<div class="dock" aria-hidden="true"><span class="dock__tile dock__tile--logo">' + logoMark(22) + '</span><span class="dock__tile"></span><span class="dock__tile"></span><span class="dock__tile"></span></div>' +
        '</div></div>' +
        '<div class="iosmini__side"><a class="dw-btn dw-btn--outline dw-btn--sm" href="#/ios/' + esc(w.id) + '">' + icon('phone') + 'Ver os passos no iPhone</a><span class="scope-tag">App · referência</span></div>' +
      '</div>' +
    '</section>';
  }

  function viewAndroid(id) {
    var w = widgetById(id); if (!w) return null;
    var size = w.androidSize || '4x2';
    var hasAsk = w.tpl === 'pedidos' || w.tpl === 'reuniao';
    var hasScroll = w.tpl === 'pedidos' || w.tpl === 'mercado';
    var askCount = store.questions[w.id] || 0;
    var sheet = store.android.sheetOpen && w.tpl === 'mercado';
    function sizeBtn(v, label, sub) {
      return '<button type="button" class="asize' + (size === v ? ' is-sel' : '') + '" role="radio" aria-checked="' + (size === v) + '" data-act="android-size" data-id="' + esc(w.id) + '" data-v="' + v + '"><b>' + label + '</b><span>' + sub + '</span></button>';
    }
    var askChips = hasAsk
      ? (w.tpl === 'pedidos' && size !== '4x4' ? '<span class="chip chip--warn">' + icon('alert') + '4×4 mostra o botão</span>' : '') +
        '<span class="chip">' + icon('sparkle') + 'Resposta no widget</span><span class="chip chip--ghost">' + icon('clock') + '30 por dia</span>'
      : '<p class="field__help">Em <a class="link-inline" href="#/android/pedidos">Pedidos</a> e <a class="link-inline" href="#/android/reuniao">Reunião</a>.</p>';
    var noteTxt = sheet ? 'Folha aberta · escreva e toque em Enviar' : 'Tamanho ' + size.replace('x', '×') + (w.androidAdded ? ' · na Tela de Início' : ' · não adicionado');
    return '<div class="page android-page">' +
      '<div class="ed-crumb"><a class="link-inline" href="#/widget/' + esc(w.id) + '">' + icon('back') + 'Voltar ao widget</a><span class="eyebrow">Android · referência do app (débito)</span></div>' +
      '<div class="pagehead"><div><h1 class="h1">Tela de Início Android</h1><p class="lede lede-chips"><span class="chip">' + icon('phone') + 'Android · exemplo</span><span class="chip chip--ghost">' + icon('info') + 'App · referência (débito)</span></p></div></div>' +
      '<div class="agrid">' +
        '<section class="aphonecol" aria-label="Tela de Início Android ampliada">' +
          '<div class="phonecol__cap"><span class="chip">' + icon('phone') + 'Android · exemplo</span><span class="chip chip--ghost">App · referência</span></div>' +
          androidHomeMock(w, size, { handles: store.android.handles, sheet: sheet, interactive: true }) +
          '<p class="chip chip--ghost atalhos-status" data-android-note>' + noteTxt + '</p>' +
        '</section>' +
        '<div class="aside-col">' +
          '<section class="ed-panel"><div class="ed-panel__head"><h2 class="h3">Redimensionar</h2><span class="chip chip--ghost">' + icon('grid') + 'Alças</span></div>' +
            '<div class="asizes" role="radiogroup" aria-label="Tamanho do widget no Android">' + sizeBtn('2x2', '2×2', 'Pequeno') + sizeBtn('4x2', '4×2', 'Médio') + sizeBtn('4x4', '4×4', 'Grande') + '</div>' +
            '<button type="button" class="dw-btn dw-btn--outline dw-btn--block" data-act="android-handles" aria-pressed="' + (store.android.handles ? 'true' : 'false') + '" style="margin-top:10px">' + icon('grid') + (store.android.handles ? 'Ocultar alças' : 'Mostrar alças') + '</button>' +
            (store.android.handles ? '<div class="chiprow" style="margin-top:8px"><span class="chip chip--ok">' + icon('check') + 'Alças nos cantos</span></div>' : '') +
          '</section>' +
          '<section class="ed-panel"><div class="ed-panel__head"><h2 class="h3">Rolar dentro do widget</h2><span class="chip chip--ghost">' + icon('layers') + (hasScroll ? 'Lista rolável' : 'Cabe inteiro') + '</span></div>' +
            (hasScroll
              ? '<button type="button" class="dw-btn dw-btn--outline dw-btn--block" data-act="android-scroll">' + icon('down') + 'Rolar a lista</button>' +
                '<details class="fold fold--plain" style="margin-top:6px"><summary>' + icon('info') + 'Como rola' + icon('down', 'fold__chev') + '</summary><div class="fold__body"><p>A lista rola dentro do widget, sem mover a Tela de Início.</p></div></details>'
              : '<div class="chiprow"><span class="chip chip--ghost">' + icon('info') + 'Sem lista longa</span></div><p class="field__help" style="margin-top:8px">Rola em <a class="link-inline" href="#/android/pedidos">Pedidos</a> e <a class="link-inline" href="#/android/mercado">Mercado</a>.</p>') +
          '</section>' +
          '<section class="ed-panel"><div class="ed-panel__head"><h2 class="h3">Perguntar dentro do widget</h2><span class="chip chip--ghost">' + icon('sparkle') + askCount + ' de 30 hoje</span></div>' +
            (hasAsk ? '<div class="chiprow">' + askChips + '</div>' : askChips) +
          '</section>' +
          '<section class="ed-panel"><div class="ed-panel__head"><h2 class="h3">Digitar por folha</h2><span class="chip chip--ghost">' + icon('pencil') + (w.tpl === 'mercado' ? 'Mercado' : 'Outro widget') + '</span></div>' +
            (w.tpl === 'mercado'
              ? '<button type="button" class="dw-btn dw-btn--outline dw-btn--block" data-act="android-open-sheet" data-id="' + esc(w.id) + '">' + icon('pencil') + 'Abrir folha de digitação</button><div class="chiprow" style="margin-top:8px"><span class="chip">' + icon('lock') + 'Só você vê</span><span class="chip chip--ghost">' + icon('type') + 'Teclado simulado</span></div>'
              : '<p class="field__help">No <a class="link-inline" href="#/android/mercado">Mercado por corredor</a>.</p>') +
          '</section>' +
          '<section class="ed-panel"><div class="ed-panel__head"><h2 class="h3">Papel de parede</h2><span class="chip chip--ghost">' + icon('image') + 'Cor junto' + '</span></div>' +
            '<div class="wpicks" role="group" aria-label="Papel de parede de exemplo">' +
              ['Papel', 'Azul', 'Verde', 'Tinta'].map(function (lab, i) { return '<button type="button" class="wpick' + ((w.wallpaper || 0) === i ? ' is-sel' : '') + '" data-act="android-wallpaper" data-id="' + esc(w.id) + '" data-v="' + i + '" aria-pressed="' + ((w.wallpaper || 0) === i) + '"><span class="wpick__sw wpick__sw--' + i + '" aria-hidden="true"></span>' + lab + '</button>'; }).join('') +
            '</div>' +
            '<button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="android-match" data-id="' + esc(w.id) + '" style="margin-top:10px">' + icon('sparkle') + 'Combinar com o papel de parede</button>' +
          '</section>' +
          '<div class="chiprow"><span class="chip chip--ghost">' + icon('phone') + 'App · referência (débito)</span></div>' +
          '<details class="fold fold--plain"><summary>' + icon('info') + 'O que fica no app' + icon('down', 'fold__chev') + '</summary><div class="fold__body"><p>Widget nativo, redimensionar e digitar por folha ficam com o time dos apps.</p></div></details>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  // ---------- guia do picker do iPhone (referência do app, débito) ----------
  var IOS_STEPS = [
    { key: 'hold', title: 'Segure a Tela de Início', desc: 'Segure uma área vazia da Tela de Início até os widgets tremerem.', hotspot: 'Segurar Tela de Início' },
    { key: 'edit', title: 'Toque em Editar', desc: 'No canto superior esquerdo aparece Editar. Toque nele.', hotspot: 'Editar' },
    { key: 'add', title: 'Toque em Adicionar Widget', desc: 'No menu que abriu, escolha Adicionar Widget.', hotspot: 'Adicionar Widget' },
    { key: 'app', title: 'Escolha o DougBot', desc: 'Na lista de apps, toque em DougBot.', hotspot: 'DougBot' },
    { key: 'widgets', title: 'Deslize até Widgets no tamanho desejado', desc: 'Deslize até Widgets. O card mostra o nome do seu widget.', hotspot: 'Deslizar → Widgets' },
    { key: 'addbtn', title: 'Toque em Adicionar Widget', desc: 'Com Widgets em destaque, toque em Adicionar Widget.', hotspot: 'Adicionar Widget' },
    { key: 'choose', title: 'Escolha este widget na folha', desc: 'A folha mostra “Widgets / DougBot / Peça ao DougBot para criar um. / Widget: {nome}”. Toque em Escolher.', hotspot: 'Escolher' },
    { key: 'done', title: 'Widget colocado na Tela de Início', desc: 'Pronto: o widget aparece na Tela de Início com o nome DougBot embaixo (referência do app).', hotspot: '' }
  ];

  function iosHomeBg(w, extra) {
    return phoneStatusHTML() +
      '<div class="homescreen ios-home">' +
        '<div class="iosmini__w">' + renderW(w, { size: 'p', interactive: false }) + '</div>' +
        '<p class="ahome__cap" aria-hidden="true">DougBot</p>' +
        '<div class="appgrid" aria-hidden="true"><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span></div>' +
        (extra || '') +
      '</div>' +
      '<div class="dock" aria-hidden="true"><span class="dock__tile dock__tile--logo">' + logoMark(22) + '</span><span class="dock__tile"></span><span class="dock__tile"></span><span class="dock__tile"></span></div>';
  }

  function iosPhoneHTML(w, step) {
    var wp = 'wp-1';
    var inner = '';
    if (step === 0) {
      inner = iosHomeBg(w,
        '<div class="ios-hotwrap"><button type="button" class="quick ios-hot" data-act="ios-next" aria-label="Segurar a Tela de Início">' + icon('hand') + '</button></div>' +
        '<button type="button" class="dw-btn dw-btn--primary dw-btn--block ios-hotbtn" data-act="ios-next">Segurar Tela de Início</button>');
    } else if (step === 1) {
      inner = iosHomeBg(w,
        '<div class="ios-editbar"><button type="button" class="ios-pill ios-hot" data-act="ios-next">Editar</button><span class="ios-pill ios-pill--plus" aria-hidden="true">' + icon('plus') + '</span></div>');
    } else if (step === 2) {
      inner = '<div class="ios-dim">' + iosHomeBg(w, '<div class="ios-editbar"><span class="ios-pill">Editar</span><span class="ios-pill ios-pill--plus">' + icon('plus') + '</span></div>') + '</div>' +
        '<div class="ios-menu"><button type="button" class="ios-menu__item" disabled>Editar Tela de Início</button><button type="button" class="ios-menu__item ios-hot" data-act="ios-next">Adicionar Widget</button><button type="button" class="ios-menu__item" disabled>Personalizar</button><button type="button" class="ios-menu__item" disabled>Papel de parede</button></div>';
    } else if (step === 3) {
      inner = '<div class="ios-picker"><div class="ios-picker__head"><span class="ios-picker__title">Adicionar Widget</span></div><div class="ios-search" aria-hidden="true">' + icon('sparkle') + '<span>Buscar apps</span></div><ul class="ios-apps">' +
        ['Calendário', 'Fotos', 'Notas'].map(function (n) { return '<li class="ios-app"><span class="ios-app__ico" aria-hidden="true"></span><span>' + n + '</span></li>'; }).join('') +
        '<li><button type="button" class="ios-app ios-app--hot ios-hot" data-act="ios-next"><span class="ios-app__ico ios-app__ico--mark">' + logoMark(26) + '</span><span><b>DougBot</b><small>Widgets</small></span>' + icon('right') + '</button></li>' +
        ['Relógio', 'Lembretes'].map(function (n) { return '<li class="ios-app"><span class="ios-app__ico" aria-hidden="true"></span><span>' + n + '</span></li>'; }).join('') +
      '</ul></div>';
    } else if (step === 4 || step === 5) {
      inner = '<div class="ios-picker"><div class="ios-picker__head"><span class="ios-picker__title">Widgets</span><span class="ios-picker__app">' + logoMark(18) + 'DougBot</span></div>' +
        '<div class="ios-wcard"><div class="ios-wcard__preview">' + renderW(w, { size: 'p', interactive: false }) + '</div>' +
          '<div class="ios-wcard__txt"><b>Widgets</b><span>Peça ao DougBot para criar um.</span><span>Widget: ' + esc(w.name) + '</span></div></div>' +
        (step === 4
          ? '<button type="button" class="dw-btn dw-btn--primary dw-btn--block ios-hotbtn" data-act="ios-next">' + icon('right') + 'Deslizar → Widgets</button>'
          : '<button type="button" class="dw-btn dw-btn--primary dw-btn--block ios-hotbtn" data-act="ios-next">Adicionar Widget</button>') +
      '</div>';
    } else if (step === 6) {
      inner = '<div class="ios-dim">' + iosHomeBg(w) + '</div>' +
        '<div class="ios-sheet" role="group" aria-label="Folha do widget escolhido">' +
          '<div class="ios-sheet__head"><button type="button" class="iconbtn" data-act="ios-prev" aria-label="Voltar um passo">' + icon('x') + '</button><b>Widgets</b><span class="iconbtn" aria-hidden="true"></span></div>' +
          '<div class="ios-sheet__app">' + logoMark(30) + '<div><b>DougBot</b><span>Peça ao DougBot para criar um.</span></div></div>' +
          '<div class="ios-sheet__row"><span>Widget</span><b>' + esc(w.name) + '</b></div>' +
          '<button type="button" class="dw-btn dw-btn--primary dw-btn--block ios-hotbtn" data-act="ios-next">Escolher</button>' +
        '</div>';
    } else {
      inner = phoneStatusHTML() +
        '<div class="homescreen"><div class="iosmini__w">' + renderW(w, { size: 'p', interactive: false }) + '</div>' +
        '<p class="ahome__cap" aria-hidden="true">DougBot</p>' +
        '<span class="ios-added" role="status">' + icon('check') + 'Adicionado à Tela de Início</span>' +
        '<div class="appgrid" aria-hidden="true"><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span><span class="apptile"></span></div></div>' +
        '<div class="dock" aria-hidden="true"><span class="dock__tile dock__tile--logo">' + logoMark(22) + '</span><span class="dock__tile"></span><span class="dock__tile"></span><span class="dock__tile"></span></div>';
    }
    return '<div class="phone phone--ios iosguide" data-ios-step="' + step + '"><div class="phone__screen ' + wp + '">' + inner + '</div></div>';
  }

  function viewIos(id) {
    var w = widgetById(id); if (!w) return null;
    var step = Math.max(0, Math.min(IOS_STEPS.length - 1, store.ios.step || 0));
    var s = IOS_STEPS[step];
    var total = IOS_STEPS.length;
    var desc = s.desc.replace('{nome}', w.name);
    return '<div class="page ios-page">' +
      '<div class="ed-crumb"><a class="link-inline" href="#/widget/' + esc(w.id) + '">' + icon('back') + 'Voltar ao widget</a><span class="eyebrow">iPhone · referência do app (débito)</span></div>' +
      '<div class="pagehead"><div><h1 class="h1">Adicionar ao iPhone</h1><p class="lede lede-chips"><span class="chip">' + icon('phone') + 'iPhone · exemplo</span><span class="chip chip--ghost">' + icon('info') + 'App · referência (débito)</span><span class="chip chip--ghost">' + icon('check') + '8 passos</span></p></div></div>' +
      '<div class="iosgrid">' +
        '<section class="iphonecol" aria-label="iPhone de exemplo">' +
          '<div class="phonecol__cap"><span class="chip">' + icon('phone') + 'iPhone · exemplo</span><span class="chip chip--ghost">App · referência</span></div>' +
          iosPhoneHTML(w, step) +
          '<p class="chip chip--ghost atalhos-status">' + icon('phone') + 'Passo ' + (step + 1) + ' de ' + total + '</p>' +
        '</section>' +
        '<div class="iossteps">' +
          '<div class="ed-panel">' +
            '<p class="eyebrow">Passo ' + (step + 1) + ' de ' + total + '</p>' +
            '<h2 class="h3" style="margin-top:4px">' + esc(s.title) + '</h2>' +
            '<p class="scard__body" style="margin-top:8px">' + esc(desc) + '</p>' +
            '<div class="iossteps__actions">' +
              '<button type="button" class="dw-btn dw-btn--outline" data-act="ios-prev"' + (step === 0 ? ' disabled' : '') + '>' + icon('back') + 'Anterior</button>' +
              (step < total - 1 ? '<button type="button" class="dw-btn dw-btn--primary" data-act="ios-next">' + icon('right') + 'Próximo passo</button>' : '<a class="dw-btn dw-btn--primary" href="#/widget/' + esc(w.id) + '">' + icon('check') + 'Voltar ao widget</a>') +
            '</div>' +
          '</div>' +
          '<ol class="ioslist">' + IOS_STEPS.map(function (st, i) { return '<li class="ioslist__item' + (i === step ? ' is-current' : i < step ? ' is-done' : '') + '"><span class="ioslist__num">' + (i < step ? icon('check') : (i + 1)) + '</span><span>' + esc(st.title) + '</span></li>'; }).join('') + '</ol>' +
          '<button type="button" class="dw-btn dw-btn--ghost" data-act="ios-reset">' + icon('refresh') + 'Recomeçar do passo 1</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }


  // ---------- modais (limite, apagar, digitação) ----------
  function modalHTML() {
    if (!store.modal) return '';
    var m = store.modal;
    if (m.type === 'confirm_action') {
      return '<div class="modal-scrim" data-act="close-modal"></div>' +
        '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">' +
          '<div class="modal__head"><span class="chip chip--warn">' + icon('shield') + 'Confirmar ação</span><button type="button" class="iconbtn" data-act="close-modal" aria-label="Fechar">' + icon('x') + '</button></div>' +
          '<h2 class="h3" id="modal-title">' + esc(m.message || 'Confirmar esta ação?') + '</h2>' +
          '<p class="modal__note">A ação só roda depois deste segundo toque e fica registrada na auditoria.</p>' +
          '<div class="modal__actions"><button type="button" class="dw-btn dw-btn--outline" data-act="close-modal">Cancelar</button><button type="button" class="dw-btn dw-btn--primary" data-act="confirm-action" data-id="' + esc(m.id) + '" data-key="' + esc(m.actionKey) + '">' + icon('check') + 'Confirmar</button></div>' +
        '</div>';
    }
    if (m.type === 'limit') {
      var rows = store.widgets.map(function (w) {
        return '<li class="modal__row"><span class="modal__rowname">' + esc(w.name) + '<span class="micro">v' + w.rev + ' · ' + (w.kind === 'live' ? 'dados ao vivo' : 'estado local') + '</span></span><button type="button" class="dw-btn dw-btn--danger dw-btn--sm" data-act="ask-delete" data-id="' + esc(w.id) + '">Apagar</button></li>';
      }).join('');
      return '<div class="modal-scrim" data-act="close-modal"></div>' +
        '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1">' +
          '<div class="modal__head"><span class="chip chip--warn">' + icon('layers') + 'Limite de 5 widgets</span><button type="button" class="iconbtn" data-act="close-modal" aria-label="Fechar">' + icon('x') + '</button></div>' +
          '<h2 class="h2" id="modal-title">Você chegou ao limite de 5 widgets</h2>' +
          '<div class="chiprow modal__chips"><span class="chip">' + icon('trash') + 'Apague um</span><span class="chip chip--ghost">' + icon('layers') + 'Estado e versões somem</span><span class="chip chip--ghost">' + icon('refresh') + 'Rotina para</span><span class="chip chip--ghost">' + icon('clock') + 'Nada pela metade</span></div>' +
          '<ul class="modal__list">' + rows + '</ul>' +
          '<div class="modal__actions"><button type="button" class="dw-btn dw-btn--outline" data-act="close-modal">Fechar</button></div>' +
        '</div>';
    }
    if (m.type === 'delete') {
      var w = store.widgets.filter(function (x) { return x.id === m.id; })[0];
      if (!w) return '';
      return '<div class="modal-scrim" data-act="close-modal"></div>' +
        '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1">' +
          '<div class="modal__head"><span class="chip chip--warn">' + icon('trash') + 'Apagar de vez</span><button type="button" class="iconbtn" data-act="close-modal" aria-label="Fechar">' + icon('x') + '</button></div>' +
          '<h2 class="h2" id="modal-title">Apagar “' + esc(w.name) + '” de vez?</h2>' +
          '<p class="modal__body">Definição, versões, estado, respostas e rotina somem da conta DougBot. Não dá para desfazer.</p>' +
          '<div class="chiprow modal__chips"><span class="chip">' + icon('trash') + 'Definição e versões</span><span class="chip chip--ghost">' + icon('x') + 'Estado, respostas e rotina somem</span><span class="chip chip--warn">' + icon('alert') + 'Não dá para desfazer</span></div>' +
          '<div class="modal__actions"><button type="button" class="dw-btn dw-btn--outline" data-act="close-modal">Cancelar</button><button type="button" class="dw-btn dw-btn--danger" data-act="delete-widget" data-id="' + esc(w.id) + '">' + icon('trash') + 'Apagar de vez</button></div>' +
        '</div>';
    }
    if (m.type === 'typing') {
      var tw = widgetById(m.id);
      if (!tw) return '';
      return '<div class="modal-scrim" data-act="close-modal"></div>' +
        '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1">' +
          '<div class="modal__head"><span class="chip chip--ghost">' + icon('pencil') + 'Digitar no widget</span><button type="button" class="iconbtn" data-act="close-modal" aria-label="Fechar">' + icon('x') + '</button></div>' +
          '<div class="chiprow modal__chips"><span class="chip">' + icon('pencil') + 'Itens por corredor</span><span class="chip chip--ghost">' + icon('lock') + 'Só você vê</span></div>' +
          '<h2 class="h2" id="modal-title">Adicionar itens ao ' + esc(tw.name) + '</h2>' +
          '<p class="modal__body">Separe por vírgula. Ex.: Tomate, queijo, pão.</p>' +
          '<form data-typing-form data-id="' + esc(tw.id) + '">' +
            '<label class="field__label" for="typing-input">Itens</label>' +
            '<input class="inp" id="typing-input" type="text" placeholder="Tomate, queijo, pão" autocomplete="off">' +
            '<p class="field__help" style="margin-top:6px">' + icon('lock') + ' Só você vê este texto; ele fica na sua conta DougBot.</p>' +
            '<div class="modal__actions"><button type="button" class="dw-btn dw-btn--outline" data-act="close-modal">Cancelar</button><button type="submit" class="dw-btn dw-btn--primary">' + icon('send') + 'Enviar</button></div>' +
          '</form>' +
        '</div>';
    }
    return '';
  }

  // ---------- Widgets (secundário, lista enxuta) ----------
  function descFor(w) {
    if (w.tpl === 'placar') return 'Placar retrô com vitórias, derrotas, % e histórico de 20 partidas. Estado local.';
    if (w.tpl === 'reuniao') return 'Próximo compromisso com contagem e botão de entrar. Dados ao vivo da agenda.';
    if (w.tpl === 'agua') return 'Copos de água com barras e meta ajustável por conversa. Estado local.';
    if (w.tpl === 'pedidos') return 'Pedidos, vendas, mini-gráfico da semana e perguntas dentro do widget.';
    if (w.tpl === 'mercado') return 'Lista separada por corredor, com checks e digitação por folha.';
    if (w.tpl === 'habitos') return 'Checks por dia, estado local e funciona offline.';
    return 'Dias até uma data com marcos. Estado local, funciona offline.';
  }
  function wcardHTML(w) {
    var live = w.kind === 'live';
    var perm = live && w.connector ? currentPerm(w) : 'granted';
    var failInfo = failureInfo(w);
    var statusChip = '';
    if (failInfo) statusChip = '<span class="chip chip--warn">' + icon('alert') + esc(failInfo.title) + '</span>';
    else if (live && perm === 'pending') statusChip = '<span class="chip chip--warn">' + icon('lock') + 'Aguardando permissão</span>';
    else if (live && perm === 'refused') statusChip = '<span class="chip">' + icon('lock') + 'Sem permissão</span>';
    else if (live && perm === 'revoked') statusChip = '<span class="chip">' + icon('lock') + 'Permissão revogada</span>';
    var dwCard = desktopBridge() ? desktopWidgetFor(w.id) : null;
    var busyCard = !!HW.desktopBusy[w.id];
    var id = esc(w.id);
    var desktopBtn = '';
    if (desktopBridge()) {
      if (dwCard) {
        desktopBtn = '<button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="dw-focus" data-id="' + id + '" data-active="' + (dwCard.active ? '1' : '0') + '"' + (busyCard ? ' disabled' : '') + '>' + icon('monitor') + (busyCard ? 'Abrindo…' : 'Abrir no desktop') + '</button>';
      } else {
        desktopBtn = '<button type="button" class="dw-btn dw-btn--outline dw-btn--sm" data-act="dw-add" data-id="' + id + '"' + (busyCard ? ' disabled' : '') + '>' + icon('monitor') + (busyCard ? 'Adicionando…' : 'Adicionar ao desktop') + '</button>';
      }
    }
    var menuItems = '';
    var conv = convForWidget(w.id);
    if (conv) menuItems += '<button type="button" class="ovm__item" role="menuitem" data-act="open-conv" data-id="' + esc(conv.id) + '">' + icon('chat') + 'Conversa</button>';
    menuItems += '<button type="button" class="ovm__item" role="menuitem" data-act="edit-chat-page" data-id="' + id + '">' + icon('chat') + 'Editar pelo chat</button>';
    menuItems += '<a class="ovm__item" role="menuitem" href="#/editor/' + id + '">' + icon('pencil') + 'Editar visualmente</a>';
    menuItems += '<button type="button" class="ovm__item" role="menuitem" data-act="refresh-widget" data-id="' + id + '">' + icon('refresh') + 'Atualizar</button>';
    if (w.routine) menuItems += '<button type="button" class="ovm__item" role="menuitem" data-act="routine-toggle" data-id="' + id + '">' + icon(w.routine.pausedReason ? 'play' : 'pause') + (w.routine.pausedReason ? 'Retomar rotina' : 'Pausar rotina') + '</button>';
    if (w.connector) menuItems += '<button type="button" class="ovm__item" role="menuitem" data-act="open-perms" data-id="' + id + '">' + icon('shield') + 'Permissões</button>';
    if (desktopBridge() && dwCard) {
      menuItems += '<button type="button" class="ovm__item" role="menuitem" data-act="dw-toggle" data-id="' + id + '" data-active="' + (dwCard.active ? '1' : '0') + '"' + (busyCard ? ' disabled' : '') + '>' + icon(dwCard.active ? 'pause' : 'play') + (dwCard.active ? 'Desativar no desktop' : 'Ativar no desktop') + '</button>' +
        '<button type="button" class="ovm__item" role="menuitem" data-act="dw-remove" data-id="' + id + '"' + (busyCard ? ' disabled' : '') + '>' + icon('x') + 'Remover do desktop</button>';
    }
    menuItems += '<button type="button" class="ovm__item ovm__item--danger" role="menuitem" data-act="ask-delete" data-id="' + id + '">' + icon('trash') + 'Apagar de vez</button>';
    return '<article class="wcard wcard--r4" aria-labelledby="wn-' + id + '">' +
      '<div class="wcard__preview"><div class="wcard__stage">' + wSlot(w, 'p', { interactive: true }) + '</div></div>' +
      '<div class="wcard__body">' +
        '<div class="wcard__top"><h3 class="h3" id="wn-' + id + '">' + esc(w.name) + '</h3>' + statusChip + '</div>' +
        '<div class="wcard__actions">' +
          '<a class="dw-btn dw-btn--outline" href="#/widget/' + id + '">' + icon('eye') + 'Abrir página</a>' +
          desktopBtn +
          '<details class="ovm"><summary class="iconbtn ovm__trigger" aria-label="Mais opções de ' + esc(w.name) + '" title="Mais opções">' + icon('more') + '</summary><div class="ovm__body" role="menu">' + menuItems + '</div></details>' +
        '</div>' +
      '</div></article>';
  }
  function viewWidgets() {
    var ws = store.emptyDemo ? [] : store.widgets;
    var total = store.widgets.length;
    var full = total >= 5;
    var head = '<div class="ed-crumb"><a class="link-inline" href="#/chat">' + icon('back') + 'Voltar ao chat</a><span class="eyebrow">Secundário</span></div>' +
      '<div class="pagehead"><div><p class="eyebrow">DougBot</p><h1 class="h1">Widgets</h1><p class="lede">Seus widgets. O jeito principal de criar e mudar é pelo chat.</p></div>' +
      '<div class="pagehead__actions"><a class="dw-btn dw-btn--outline" href="#/editor/novo">' + icon('pencil') + 'Criar do zero</a><a class="dw-btn dw-btn--primary" href="#/chat" data-focus-list>' + icon('plus') + 'Criar pelo chat</a></div></div>';
    var list;
    if (!ws.length) {
      list = '<div class="empty"><span class="empty__ico">' + icon('widgets') + '</span><h2 class="h2">Nenhum widget ainda</h2><a class="dw-btn dw-btn--primary" href="#/chat">' + icon('chat') + 'Criar primeiro widget pelo chat</a><a class="dw-btn dw-btn--outline" href="#/editor/novo">' + icon('pencil') + 'Criar do zero no editor</a></div>';
    } else {
      list = '<div class="listhead"><h2 class="h2">Seus widgets</h2><span class="chip' + (full ? ' chip--warn' : '') + '">' + icon('layers') + total + ' de 5</span>' + (full ? '<span class="chip chip--warn">' + icon('lock') + 'Limite atingido</span>' : '') + '</div><div class="wlist">' + ws.map(wcardHTML).join('') + '</div>';
    }
    return '<div class="page">' + head + list + '</div>';
  }

  // ---------- Ajustes > Widgets (modelos prontos) ----------
  function viewAjustes() {
    var total = store.widgets.length;
    var cards = TEMPLATES.map(function (t, ti) {
      var seed = BUILDERS[t.id]();
      var live = seed.kind === 'live';
      var prev = deep(seed); prev.connector = null;
      return '<article class="tplcard tplcard--r4"><div class="tplcard__prev">' + renderW(prev, { size: 'p', interactive: false }) + '</div>' +
        '<div class="tplcard__head"><span class="tplcard__ico">' + icon(t.icon) + '</span><h3 class="h3">' + esc(t.name) + '</h3></div>' +
        '<div class="chiprow">' + (live ? '<span class="chip">' + icon('globe') + 'Ao vivo</span><span class="chip chip--ghost">' + icon('link') + esc(seed.connector.app) + '</span>' : '<span class="chip">' + icon('wifi') + 'Offline</span>') + '<span class="chip chip--ghost">' + icon('info') + 'Exemplo</span></div>' +
        '<button type="button" class="dw-btn dw-btn--outline dw-btn--block" data-act="use-template" data-tpl="' + t.id + '"' + (ti === 0 ? ' data-focus-list' : '') + '>' + icon('plus') + 'Usar modelo</button>' +
      '</article>';
    }).join('');
    return '<div class="page"><div class="ed-crumb"><a class="link-inline" href="#/chat">' + icon('back') + 'Voltar ao chat</a><span class="eyebrow">Secundário</span></div>' +
      '<div class="pagehead"><div><p class="eyebrow">Ajustes</p><h1 class="h1">Widgets</h1><p class="lede">Modelos prontos. Cada um cria um widget de exemplo e abre a conversa.</p></div><div class="pagehead__actions"><span class="chip' + (total >= 5 ? ' chip--warn' : '') + '">' + icon('layers') + total + ' de 5</span></div></div>' +
      '<div class="tplgrid tplgrid--r4">' + cards + '</div>' +
      '<p class="footnote footnote--plain"><span class="chip chip--ghost">' + icon('info') + 'Exemplo</span></p></div>';
  }

  // ---------- Folha Permitir (completa + conector em segundo plano) ----------
  function permitBackHash() {
    if (store.permitReturn && store.permitReturn.indexOf('#/permitir') !== 0) return store.permitReturn;
    return '#/chat?c=' + (store.permitW === 'pedidos' ? 'pedidos' : 'reuniao');
  }
  function permitOverlayHTML(q) {
    var cid = store.permitW || 'reuniao';
    var c = CONNECTORS[cid] || CONNECTORS.reuniao;
    var pw = activePermitWidget();
    var st = pw ? currentPerm(pw) : (store.permitWidgetId ? 'pending' : (store.perm[cid] || 'pending'));
    var wname = pw ? pw.name : c.widget;
    var other = cid === 'reuniao' ? 'pedidos' : 'reuniao';
    var bg = q.bg === '1' && cid === 'pedidos';
    var sheet;
    if (st === 'granted') {
      sheet = '<div class="sheet__head"><span class="sheet__icon sheet__icon--ok">' + icon('check') + '</span><div><span class="eyebrow">Permissão registrada</span><h2 class="sheet__title" id="sheet-title">Permissão concedida</h2></div></div>' +
        '<div class="sheet__chips"><span class="chip">' + icon('widgets') + esc(wname) + '</span><span class="chip chip--ghost">' + icon('link') + esc(c.app) + '</span><span class="chip chip--ghost">' + icon('eye') + esc(c.scope) + '</span><span class="chip chip--ok">' + icon('check') + 'v1</span></div>' +
        '<div class="perm-list"><div class="perm-row"><span class="perm-row__ico">' + icon('shield') + '</span><div class="perm-row__txt"><b>' + esc(c.app) + ' · ' + esc(c.scope) + '</b><span>Hosts: ' + esc(c.hosts.join(' · ')) + '</span></div></div></div>' +
        '<div class="sheet__actions"><a class="dw-btn dw-btn--primary" href="#/chat?c=' + c.id + '">' + icon('widgets') + 'Abrir no chat</a><button type="button" class="dw-btn dw-btn--outline" data-act="permit-revoke">Revogar permissão</button><button type="button" class="dw-btn dw-btn--ghost" data-act="permit-close">Voltar ao chat</button></div>' +
        '<p class="sheet__note">' + icon('info') + '<span>Outro escopo: <a class="link-inline" href="#/permitir?w=' + other + '">' + esc(CONNECTORS[other].scope) + ' em ' + esc(CONNECTORS[other].widget) + '</a></span></p>';
    } else if (st === 'refused' || st === 'revoked') {
      sheet = '<div class="sheet__head"><span class="sheet__icon sheet__icon--warn">' + icon('lock') + '</span><div><span class="eyebrow">' + (st === 'revoked' ? 'Permissão revogada' : 'Permissão necessária') + '</span><h2 class="sheet__title" id="sheet-title">' + (st === 'revoked' ? 'A permissão foi revogada' : 'Permissão não concedida') + '</h2></div></div>' +
        '<div class="sheet__chips"><span class="chip chip--wrap">' + icon('lock') + (st === 'revoked' ? 'Acesso interrompido' : 'Sem acesso') + '</span><span class="chip chip--ghost">' + icon('widgets') + esc(wname) + '</span><span class="chip chip--ghost">' + icon('link') + esc(c.app) + '</span></div>' +
        '<div class="sheet__actions"><button type="button" class="dw-btn dw-btn--primary" data-act="permit-allow">' + icon('shield') + esc(c.cta) + '</button><button type="button" class="dw-btn dw-btn--outline" data-act="permit-close">Voltar ao chat</button></div>' +
        '<p class="sheet__note">' + icon('info') + '<span>Outro escopo: <a class="link-inline" href="#/permitir?w=' + other + '">' + esc(CONNECTORS[other].scope) + ' em ' + esc(CONNECTORS[other].widget) + '</a></span></p>';
    } else if (bg) {
      sheet = '<div class="sheet__grab" aria-hidden="true"></div>' +
        '<div class="sheet__head"><span class="sheet__icon">' + icon('widgets') + '</span><div><span class="eyebrow">Permissão em segundo plano</span><h2 class="sheet__title" id="sheet-title">' + esc(c.bgTitle) + '</h2></div></div>' +
        '<div class="sheet__chips"><span class="chip">' + icon('table') + 'Planilha de pedidos</span><span class="chip chip--ghost">' + icon('eye') + 'Só leitura</span><span class="chip chip--ghost">' + icon('clock') + '1 h · 2º plano</span></div>' +
        '<div class="perm-list">' +
          '<div class="perm-row"><span class="perm-row__ico">' + icon('table') + '</span><div class="perm-row__txt"><b>' + esc(c.bgConnector) + '</b><span>Lê os pedidos e atualiza sozinho no horário combinado.</span></div></div>' +
          '<div class="perm-row perm-row--privacy"><span class="perm-row__ico">' + icon('alert') + '</span><div class="perm-row__txt"><b>' + esc(c.bgWarn) + '</b><span>Você pode revogar quando quiser.</span></div></div>' +
          '<div class="perm-row"><span class="perm-row__ico">' + icon('globe') + '</span><div class="perm-row__txt"><b>Serviços externos: ' + esc(c.bgService) + '</b><span>Só este endereço aprovado.</span></div></div>' +
        '</div>' +
        '<div class="sheet__actions sheet__actions--row"><button type="button" class="dw-btn dw-btn--outline" data-act="permit-refuse">Recusar</button><button type="button" class="dw-btn dw-btn--primary" data-act="permit-allow">' + icon('shield') + 'Permitir</button></div>' +
        '<p class="sheet__note">' + icon('info') + '<span><a class="link-inline" href="#/permitir?w=pedidos">Ver detalhes completos</a> · hosts, uso de IA e privacidade.</span></p>';
    } else {
      sheet = '<div class="sheet__grab" aria-hidden="true"></div>' +
        '<div class="sheet__head"><span class="sheet__icon">' + logoMark(24) + '</span><div><span class="eyebrow">Permissão do widget</span><h2 class="sheet__title" id="sheet-title">' + esc(c.allowTitle) + '</h2></div></div>' +
        '<div class="sheet__chips"><span class="chip">' + icon('widgets') + esc(wname) + '</span><span class="chip chip--ghost">' + icon('link') + esc(c.app) + '</span><span class="chip chip--ghost">' + icon(c.scope === 'Ler' ? 'eye' : 'save') + esc(c.scope) + '</span></div>' +
        '<div class="perm-list">' +
          '<div class="perm-row"><span class="perm-row__ico">' + icon('link') + '</span><div class="perm-row__txt"><b>' + esc(c.app) + ' <span class="chip chip--ghost">exemplo</span></b><span>' + esc(c.what) + '</span></div><span class="chip">' + icon(c.scope === 'Ler' ? 'eye' : 'save') + esc(c.scope) + '</span></div>' +
          '<div class="perm-row"><span class="perm-row__ico">' + icon('globe') + '</span><div class="perm-row__txt"><b>Sites aprovados (hosts)</b><span>' + esc(c.hosts.join(' · ')) + '</span></div></div>' +
          '<div class="perm-row"><span class="perm-row__ico">' + icon('sparkle') + '</span><div class="perm-row__txt"><b>Uso de IA</b><span>Respostas sobre ' + (c.id === 'reuniao' ? 'a agenda' : 'os pedidos') + ': até 30 por dia, neste aparelho e widget.</span></div></div>' +
          '<div class="perm-row perm-row--privacy"><span class="perm-row__ico">' + icon('shield') + '</span><div class="perm-row__txt"><b>O que você digita no widget fica guardado na sua conta DougBot e sincroniza entre aparelhos.</b><span>Contadores, checks e textos são privados do dono.</span></div></div>' +
        '</div>' +
        '<div class="sheet__actions"><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="permit-allow">' + icon('shield') + esc(c.cta) + '</button><button type="button" class="dw-btn dw-btn--ghost dw-btn--block" data-act="permit-refuse">Agora não</button></div>' +
        '<p class="sheet__note">' + icon('info') + '<span>Sem permissão, sem leitura. Outro escopo: <a class="link-inline" href="#/permitir?w=' + other + '">' + esc(CONNECTORS[other].scope) + ' em ' + esc(CONNECTORS[other].widget) + '</a></span></p>';
    }
    return '<div class="sheet-stage">' +
      '<div class="sheet-scrim" aria-hidden="true"></div>' +
      '<div class="sheet' + (bg ? ' sheet--bg' : '') + '" role="dialog" aria-modal="true" aria-labelledby="sheet-title" tabindex="-1">' + sheet + '</div>' +
    '</div>';
  }

  // ---------- editor ----------
  function blankDraft() {
    return { id: null, name: '', icon: 'widgets', kind: 'local', rev: 0, schedule: null, status: 'draft', connector: null, stateFields: [], state: {}, data: null, blocks: [], history: [] };
  }

  function ensureEditor(id) {
    if (store.editor.id === id && store.editor.draft) return;
    if (id === 'novo') {
      store.editor = { id: 'novo', draft: blankDraft(), sel: null, size: store.editor.size || 'm', ptheme: store.editor.ptheme || 'light', dirty: false, saving: false, error: '', seq: 0 };
      return;
    }
    var w = store.widgets.filter(function (x) { return x.id === id; })[0];
    if (!w) { location.hash = '#/chat'; return; }
    store.editor = { id: id, draft: deep(w), sel: w.blocks.length ? w.blocks[0].id : null, size: store.editor.size || 'm', ptheme: store.editor.ptheme || 'light', dirty: false, saving: false, error: '', seq: w.blocks.length + 20 };
  }

  function blkRow(b, i, d) {
    var sel = store.editor.sel === b.id;
    return '<li class="blk' + (sel ? ' is-sel' : '') + '" draggable="true" data-block="' + b.id + '" data-idx="' + i + '">' +
      '<span class="blk__handle" title="Arraste para reordenar" aria-hidden="true">' + icon('drag') + '</span>' +
      '<button type="button" class="blk__main" data-act="select-block" data-id="' + b.id + '" aria-pressed="' + sel + '">' +
        '<span class="blk__ico">' + icon(blockIcon(b)) + '</span>' +
        '<span class="blk__txt"><span class="blk__name">' + esc(blockName(b)) + '</span><span class="blk__sub">' + esc(blockSummary(b, d)) + '</span></span>' +
      '</button>' +
      '<span class="blk__actions">' +
        '<button type="button" class="iconbtn iconbtn--sm" data-act="move-up" data-id="' + b.id + '" aria-label="Mover ' + esc(blockName(b)) + ' para cima"' + (i === 0 ? ' disabled' : '') + '>' + icon('up') + '</button>' +
        '<button type="button" class="iconbtn iconbtn--sm" data-act="move-down" data-id="' + b.id + '" aria-label="Mover ' + esc(blockName(b)) + ' para baixo"' + (i === d.blocks.length - 1 ? ' disabled' : '') + '>' + icon('down') + '</button>' +
        '<button type="button" class="iconbtn iconbtn--sm iconbtn--danger" data-act="remove-block" data-id="' + b.id + '" aria-label="Remover ' + esc(blockName(b)) + '">' + icon('trash') + '</button>' +
      '</span>' +
    '</li>';
  }

  function fieldSelect(label, bprop, val, options, id) {
    return '<div class="field"><label class="field__label" for="' + id + '">' + label + '</label><select class="inp" id="' + id + '" data-bprop="' + bprop + '">' +
      options.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (String(val) === String(o[0]) ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select></div>';
  }

  function blockProps(b, d) {
    var f = '';
    if (b.type === 'text') {
      f += '<div class="field"><label class="field__label" for="p-text">Texto</label><input class="inp" id="p-text" type="text" maxlength="160" data-bprop="text" value="' + esc(b.text || '') + '"></div>';
      f += fieldSelect('Estilo', 'style', b.style || 'body', [['title', 'Título'], ['body', 'Corpo'], ['meta', 'Meta']], 'p-style');
      if (b.bindText) f += '<p class="field__help">Vem dos dados ao vivo (' + esc(b.bindText) + ').</p>';
    } else if (b.type === 'number') {
      f += '<div class="field"><label class="field__label" for="p-label">Rótulo</label><input class="inp" id="p-label" type="text" maxlength="40" data-bprop="label" value="' + esc(b.label || '') + '"></div>';
      if (b.compute === 'countdown') f += '<p class="field__help">Contagem nativa: calculada sozinha, sem gastar atualização.</p>';
      else f += '<div class="field"><label class="field__label" for="p-value">Valor</label><input class="inp" id="p-value" type="number" inputmode="numeric" data-bprop="value" value="' + esc(b.value != null ? b.value : 0) + '"></div>';
    } else if (b.type === 'list') {
      f += '<div class="field"><label class="field__label" for="p-label">Rótulo</label><input class="inp" id="p-label" type="text" maxlength="40" data-bprop="label" value="' + esc(b.label || '') + '"></div>';
      f += '<p class="field__help">' + (b.bindItems ? 'Linhas dos dados ao vivo da planilha.' : 'Itens de exemplo.') + '</p>';
    } else if (b.type === 'button') {
      f += '<div class="field"><label class="field__label" for="p-label">Rótulo</label><input class="inp" id="p-label" type="text" maxlength="40" data-bprop="label" value="' + esc(b.label || '') + '"></div>';
      f += fieldSelect('Ação', 'action', b.action || 'ask', [['ask', 'Perguntar à IA (precisa de internet)'], ['open_url', 'Abrir link aprovado'], ['write', 'Alterar dados do app conectado'], ['state', 'Alterar estado local'], ['reset', 'Zerar contadores']], 'p-action');
      if (b.action === 'open_url') f += '<p class="field__help">Só hosts aprovados na folha Permitir.</p>';
      if (b.action === 'write') f += '<p class="field__help">Exige permissão “ler e alterar” e confirmação.</p>';
    } else if (b.type === 'counter' || b.type === 'check') {
      f += '<div class="field"><label class="field__label" for="p-label">Rótulo</label><input class="inp" id="p-label" type="text" maxlength="40" data-bprop="label" value="' + esc(b.label || '') + '"></div>';
      var kind = b.type === 'counter' ? 'counter' : 'bool';
      var opts = d.stateFields.filter(function (x) { return x.kind === kind; }).map(function (x) { return [x.key, fieldLabel(x.key, d)]; });
      if (opts.length) f += fieldSelect('Campo de estado', 'key', b.key, opts, 'p-key');
    } else if (b.type === 'progress') {
      f += '<div class="field"><label class="field__label" for="p-label">Rótulo</label><input class="inp" id="p-label" type="text" maxlength="40" data-bprop="label" value="' + esc(b.label || '') + '"></div>';
      var bopts = [];
      var bools = d.stateFields.filter(function (x) { return x.kind === 'bool'; });
      if (bools.length) bopts.push(['__checks', 'Checks marcados (' + bools.length + ')']);
      d.stateFields.filter(function (x) { return x.kind === 'counter'; }).forEach(function (x) { bopts.push([x.key, 'Contador: ' + fieldLabel(x.key, d) + ' (máx. 5)']); });
      var cur = b.bindChecks ? '__checks' : (b.key || (bopts[0] && bopts[0][0]) || '');
      if (bopts.length) f += fieldSelect('Medir', 'measure', cur, bopts, 'p-measure');
    }
    return f;
  }

  function fieldLabel(key, d) {
    var fromBlock = (d.blocks || []).filter(function (b) { return b.key === key; })[0];
    if (fromBlock && fromBlock.label) return fromBlock.label;
    var names = { wins: 'Nosso time', losses: 'Outro time', agua: 'Beber água', caminhada: 'Caminhar 20 min', leitura: 'Ler 10 páginas', contador: 'Contador', check: 'Check' };
    return names[key] || key;
  }

  function versionsHTML(d) {
    var hist = (d.history || []).slice().sort(function (a, b) { return b.rev - a.rev; }).slice(0, 4);
    if (!hist.length) return '<p class="field__help">A primeira versão é a v1.</p>';
    return '<ul class="versions">' + hist.map(function (h) {
      var cur = h.rev === d.rev;
      return '<li class="version"><span class="chip' + (cur ? ' chip--ok' : '') + '">' + (cur ? icon('check') : '') + 'v' + h.rev + (cur ? ' atual' : '') + '</span><span class="version__txt">' + esc(h.note || 'Salva no editor') + ' · ' + esc(h.at || 'exemplo') + '</span></li>';
    }).join('') + '</ul><p class="field__help">Até 20 versões. Salvar não muda o estado.</p>';
  }

  function propsHTML() {
    var ed = store.editor, d = ed.draft;
    var sel = d.blocks.filter(function (b) { return b.id === ed.sel; })[0];
    var fields = sel ? blockProps(sel, d) : '<p class="field__help">Selecione um bloco para editar.</p>';
    var sf = d.stateFields.length
      ? '<ul class="statechips">' + d.stateFields.map(function (x) { return '<li class="statechip"><span class="chip chip--ghost">' + kindLabel(x.kind) + '</span><span class="statechip__name">' + esc(fieldLabel(x.key, d)) + '</span><code class="statechip__key" title="Chave técnica">' + esc(x.key) + '</code></li>'; }).join('') + '</ul>'
      : '<p class="field__help">Blocos de contador, check e progresso criam campos automaticamente.</p>';
    return '<section class="ed-panel ed-props" aria-labelledby="pr-h">' +
      '<div class="ed-panel__head"><h2 class="h3" id="pr-h">Propriedades</h2></div>' +
      '<div class="field"><label class="field__label" for="f-name">Nome do widget</label>' +
        '<input class="inp' + (ed.error ? ' inp--err' : '') + '" id="f-name" type="text" maxlength="40" value="' + esc(d.name) + '" placeholder="Ex.: Placar do jogo" data-prop="name" autocomplete="off"' + (ed.error ? ' aria-invalid="true" aria-describedby="f-name-err"' : '') + '>' +
        (ed.error ? '<span class="field__error" id="f-name-err">' + esc(ed.error) + '</span>' : '<span class="field__help">Aparece na lista e na Tela de Início.</span>') +
      '</div>' +
      (sel ? '<div class="props-sec"><h3 class="props-h">' + esc(blockName(sel)) + ' selecionado</h3>' + fields + '</div>' : '') +
      '<div class="props-sec"><h3 class="props-h">Campos de estado</h3>' + sf + '</div>' +
      (d.kind === 'live' ? '<div class="note-box">' + icon('globe') + '<p><b>Dados ao vivo.</b> Conector: ' + esc(d.connector.app) + ' · ' + esc(d.connector.scope) + '. Hosts: ' + esc(d.connector.hosts.join(', ')) + '.</p></div>' : '') +
      '<div class="props-sec"><h3 class="props-h">Versões</h3>' + versionsHTML(d) + '</div>' +
    '</section>';
  }

  function viewEditor() {
    var ed = store.editor, d = ed.draft;
    var live = d.kind === 'live';
    var isNew = ed.id === 'novo';
    var crumb = '<div class="ed-crumb"><a class="link-inline" href="' + (d.id ? '#/widget/' + d.id : '#/chat') + '">' + icon('back') + 'Voltar ao widget</a><span class="eyebrow">Editor visual · secundário</span></div>';
    var title = '<div class="ed-titleline"><h1 class="h1">' + esc(d.name || (isNew ? 'Novo widget' : 'Widget')) + '</h1>' +
      (d.id ? '<span class="chip">v' + d.rev + '</span>' : '<span class="chip">Rascunho</span>') +
      (live ? '<span class="chip">' + icon('globe') + 'Dados ao vivo · ' + esc(d.connector.scope.toLowerCase()) + '</span>' : '<span class="chip">' + icon('wifi') + 'Estado local · funciona offline</span>') +
      '</div>';
    var lede = '<span class="chip">' + icon('layers') + 'Blocos</span><span class="chip">' + icon('settings') + 'Propriedades</span><span class="chip">' + icon('clock') + 'Versões</span>';
    var actions = '<div class="ed-actions">' +
      (d.id ? '<a class="dw-btn dw-btn--ghost" href="#/widget/' + d.id + '">' + icon('eye') + 'Ver página do widget</a>' : '') +
      '<button type="button" class="dw-btn dw-btn--primary" data-act="save"' + (ed.saving ? ' disabled' : '') + '>' + (ed.saving ? icon('spin', 'spin') + 'Salvando…' : icon('save') + 'Salvar nova versão') + '</button>' +
    '</div>';
    var head = '<div class="pagehead pagehead--editor"><div class="ed-headmain">' + crumb + title + '<p class="lede lede-chips">' + lede + '</p></div>' + actions + '</div>';

    var pal = '<section class="ed-panel ed-palette" aria-labelledby="pal-h">' +
      '<div class="ed-panel__head"><h2 class="h3" id="pal-h">Blocos</h2><span class="micro">Toque para adicionar</span></div>' +
      '<div class="pal-list">' + PALETTE.map(function (p) {
        return '<button type="button" class="pal-btn" data-act="add-block" data-type="' + p.type + '"' + (d.blocks.length >= 8 ? ' disabled' : '') + '>' +
          '<span class="pal-btn__ico">' + icon(p.icon) + '</span>' +
          '<span class="pal-btn__txt"><span class="pal-btn__name">' + p.name + '</span><span class="pal-btn__sub">' + p.sub + '</span></span>' +
          '<span class="pal-btn__plus">' + icon('plus') + '</span></button>';
      }).join('') + '</div>' +
      (d.blocks.length >= 8 ? '<p class="field__help ed-footnote">Máximo de 8 blocos neste protótipo.</p>' : '') +
      '<div class="ed-panel__foot"><details class="fold fold--plain"><summary>' + icon('info') + 'O que vem do chat' + icon('down', 'fold__chev') + '</summary><div class="fold__body"><p>' + (live ? 'Conector e rotina vêm do chat. Não construído neste protótipo.' : 'Apps conectados entram por modelo ou pelo chat. Não construído neste protótipo.') + '</p></div></details></div>' +
    '</section>';

    var segSize = ['p', 'm', 'g'].map(function (v) {
      return '<button type="button" class="seg__btn" role="radio" aria-checked="' + (ed.size === v) + '" data-act="set-size" data-v="' + v + '">' + v.toUpperCase() + '</button>';
    }).join('');
    var segTheme = ['light', 'dark'].map(function (v) {
      return '<button type="button" class="seg__btn" role="radio" aria-checked="' + (ed.ptheme === v) + '" data-act="set-ptheme" data-v="' + v + '">' + (v === 'light' ? 'Claro' : 'Escuro') + '</button>';
    }).join('');
    var preview = renderWidget(d, { size: ed.size, theme: ed.ptheme, interactive: false });
    var blklist = d.blocks.length
      ? '<ul class="blklist" id="blklist">' + d.blocks.map(function (b, i) { return blkRow(b, i, d); }).join('') + '</ul>'
      : '<div class="blkempty">' + icon('list') + '<p>Adicione um bloco da paleta.</p></div>';

    var canvas = '<div class="ed-canvascol">' +
      '<section class="ed-panel ed-stagepanel" aria-label="Prévia do widget">' +
        '<div class="ed-toolbar">' +
          '<div class="ed-toolbar__group"><span class="toolbar-label" id="sz-l">Tamanho</span><div class="seg" role="radiogroup" aria-labelledby="sz-l">' + segSize + '</div></div>' +
          '<div class="ed-toolbar__group"><span class="toolbar-label" id="th-l">Tema da prévia</span><div class="seg" role="radiogroup" aria-labelledby="th-l">' + segTheme + '</div></div>' +
        '</div>' +
        '<div class="preview-stage preview-stage--' + ed.size + '">' + preview + '</div>' +
        '<p class="preview-meta">' + icon('eye') + 'Prévia ao vivo · ' + ed.size.toUpperCase() + ' · tema ' + (ed.ptheme === 'light' ? 'claro' : 'escuro') + '</p>' +
      '</section>' +
      '<section class="ed-panel ed-blockspanel" aria-labelledby="bl-h">' +
        '<div class="ed-panel__head"><h2 class="h3" id="bl-h">Blocos do widget</h2><span class="micro ed-hint--desktop">' + icon('drag') + ' Arraste ou use as setas</span><span class="micro ed-hint--touch">' + icon('up') + icon('down') + ' Setas</span></div>' +
        blklist +
      '</section>' +
    '</div>';

    var savebar = '<div class="ed-savebar"><span class="ed-savebar__msg">' + (d.id ? 'v' + d.rev + (ed.dirty ? ' · alterações não salvas' : '') : 'Rascunho') + '</span>' +
      '<button type="button" class="dw-btn dw-btn--primary" data-act="save"' + (ed.saving ? ' disabled' : '') + '>' + (ed.saving ? icon('spin', 'spin') + 'Salvando…' : icon('save') + 'Salvar') + '</button></div>';

    return head + '<div class="ed-grid">' + canvas + pal + propsHTML() + '</div>' + savebar;
  }



  // ---------- escopo para a tela de Atalhos Android (referência do app) ----------
  function scopeBannerApp() {
    return '<div class="scope-banner scope-chips" role="note">' +
      '<span class="chip">' + icon('eye') + 'Prévia web</span>' +
      '<span class="chip chip--ghost">' + icon('phone') + 'App · referência (débito)</span>' +
      '<span class="chip chip--ghost">' + icon('info') + 'Exemplo</span>' +
    '</div>';
  }

  // ---------- Atalhos Android (referência do app, ADR 0003 e 0004) ----------
  var SC_REPLIES = {
    nova: 'Resposta de exemplo: chat novo criado.',
    camera: 'Exemplo: a foto mostra um quadro com três linhas e um marcador.',
    voz: 'Exemplo: resumo dos três pedidos da planilha.'
  };
  var VOICE_TRANSCRIPT = 'Resuma os três pedidos da planilha que ainda não foram enviados.';

  function phoneStatusHTML() {
    return '<div class="phone__status" aria-hidden="true"><span>09:41</span><span class="phone__statusr">' + icon('signal') + icon('wifi') + icon('battery') + '</span></div>';
  }

  function photoSVG(cls) {
    return '<svg class="photo ' + (cls || '') + '" viewBox="0 0 160 100" role="img" aria-label="Foto de exemplo: quadro com três linhas e um marcador">' +
      '<rect x="1" y="1" width="158" height="98" rx="10" fill="var(--db-palco-3)" stroke="var(--db-linha-3)"/>' +
      '<rect x="20" y="16" width="120" height="68" rx="7" fill="var(--db-palco-4)" stroke="var(--db-linha-2)"/>' +
      '<path d="M36 34h54M36 48h78M36 62h62" stroke="var(--db-linha-3)" stroke-width="5" stroke-linecap="round"/>' +
      '<circle cx="122" cy="34" r="8" fill="var(--db-verde)"/>' +
      '<path d="M30 88h100" stroke="var(--db-linha-3)" stroke-width="3" stroke-linecap="round" opacity=".5"/>' +
    '</svg>';
  }

  function shortcutWidgetHTML() {
    var sc = store.shortcuts;
    return '<div class="scw" role="group" aria-label="Widget fixo de atalhos do DougBot (exemplo)">' +
      '<div class="scw__head"><span class="scw__brand">' + logoMark(22) + '<span>DougBot · Atalhos</span></span><span class="chip chip--ghost scw__chip">exemplo</span></div>' +
      '<div class="scw__row">' +
        '<button type="button" class="scw__btn" data-act="shortcut" data-flow="nova" aria-label="Nova conversa — atalho do DougBot"><span class="scw__ico">' + icon('sparkle') + '</span><span class="scw__lbl">Nova conversa</span></button>' +
        '<button type="button" class="scw__btn" data-act="shortcut" data-flow="camera" aria-label="Câmera — atalho do DougBot"' + (!sc.camDisp ? ' disabled aria-describedby="scw-cam-reason"' : '') + '><span class="scw__ico">' + icon('camera') + '</span><span class="scw__lbl">Câmera</span></button>' +
        '<button type="button" class="scw__btn" data-act="shortcut" data-flow="voz" aria-label="Voz — atalho do DougBot"><span class="scw__ico">' + icon('mic') + '</span><span class="scw__lbl">Voz</span></button>' +
      '</div>' +
      (!sc.camDisp ? '<p class="scw__reason" id="scw-cam-reason">' + icon('info') + '<span>Câmera indisponível neste aparelho · botão desabilitado</span></p>' : '') +
      '<p class="scw__meta">' + icon('info') + '<span>Fixo, separado dos widgets personalizados · não conta no limite de 5</span></p>' +
    '</div>';
  }

  function shortcutRulesHTML() {
    return '<details class="sc-note" role="note">' +
      '<summary class="sc-note__head">' + icon('info') + '<b>Regras dos atalhos Android</b><span class="chip chip--ghost">App · exemplo</span>' + icon('down', 'fold__chev') + '</summary>' +
      '<div class="sc-note__body"><ul class="sc-note__list">' +
        '<li>Toda conversa iniciada por um atalho é uma conversa normal do DougBot: conta nos limites normais de uso e no orçamento do workspace.</li>' +
        '<li>Separado dos widgets personalizados: sem definição, estado ou conector, e fora do limite de 5.</li>' +
        '<li>Requer Android 8.0 Oreo+ (ou o mínimo do app). O limite de 30 perguntas por dia é só do bloco “Perguntar ao widget”.</li>' +
        '<li>Tudo simulado e marcado como exemplo: nada de câmera, microfone ou dados reais.</li>' +
      '</ul></div>' +
    '</details>';
  }

  function chatComposer(opts) {
    return '<div class="p-composer">' +
      '<label class="field__label" for="sc-msg">' + esc(opts.label) + '</label>' +
      '<textarea id="sc-msg" class="sc-input" rows="2" data-sc-input="msg" placeholder="' + esc(opts.placeholder) + '">' + esc(opts.value) + '</textarea>' +
      '<div class="p-actions p-actions--row">' +
        '<button type="button" class="dw-btn dw-btn--ghost" data-act="sc-close">' + esc(opts.cancelLabel) + '</button>' +
        '<button type="button" class="dw-btn dw-btn--primary" data-act="sc-send" data-sc-send' + (String(opts.value || '').trim() ? '' : ' disabled') + '>' + icon('send') + 'Enviar</button>' +
      '</div>' +
    '</div>';
  }

  function pHeader(title, sub, backAct, backLabel) {
    return '<div class="p-app__head">' +
      '<button type="button" class="p-iconbtn" data-act="' + backAct + '" aria-label="' + esc(backLabel) + '">' + icon('back') + '</button>' +
      '<div class="p-app__title"><span class="p-app__title-main">' + esc(title) + '</span><span class="p-app__title-sub">' + esc(sub) + '</span></div>' +
      logoMark(20) +
    '</div>';
  }

  function shortcutHomeInner() {
    var tiles = '';
    for (var i = 0; i < 4; i++) tiles += '<span class="apptile" aria-hidden="true"></span>';
    return '<div class="homescreen">' +
        '<div class="home-scw">' + shortcutWidgetHTML() + '</div>' +
        '<p class="home-hint">Toque em um atalho para abrir o fluxo · exemplo</p>' +
        '<div class="appgrid" aria-hidden="true">' + tiles + '</div>' +
      '</div>' +
      '<div class="dock" aria-hidden="true"><span class="dock__tile dock__tile--logo">' + logoMark(22) + '</span><span class="dock__tile"></span><span class="dock__tile"></span><span class="dock__tile"></span></div>';
  }

  function shortcutFlowInner() {
    var sc = store.shortcuts;
    var stage = sc.etapa;
    var flow = sc.fluxo;
    var title = 'Nova conversa';
    var sub = 'DougBot · agente padrão (configurável) · exemplo';
    var backLabel = 'Voltar sem criar conversa vazia';
    var bodyClass = '';
    var content = '';

    if (stage === 'conta-expirada' || stage === 'conta-limite') {
      sub = 'DougBot · atalho bloqueado · exemplo';
      backLabel = 'Voltar aos atalhos';
      if (stage === 'conta-expirada') {
        title = 'Sessão expirada';
        content = '<div class="p-card p-card--warn"><span class="p-card__ico">' + icon('lock') + '</span>' +
            '<h2 class="p-card__title">Sessão expirada</h2>' +
            '<p class="p-card__body">Sua sessão do DougBot expirou. O atalho não abriu uma conversa e nada foi enviado. Entre de novo para continuar.</p></div>' +
          '<div class="p-actions"><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-conta-resolver">' + icon('lock') + 'Entrar novamente (exemplo)</button><button type="button" class="dw-btn dw-btn--ghost dw-btn--block" data-act="sc-close">Voltar aos atalhos</button></div>' +
          '<p class="p-note">' + icon('info') + '<span>Sessão simulada: ao entrar de novo, o fluxo do atalho recomeça do início. Nenhuma conversa foi criada até aqui.</span></p>';
      } else {
        title = 'Limite atingido';
        content = '<div class="p-card p-card--warn"><span class="p-card__ico">' + icon('alert') + '</span>' +
            '<h2 class="p-card__title">Limite de uso atingido</h2>' +
            '<p class="p-card__body">Você chegou ao limite de mensagens do DougBot neste horário ou ao orçamento do workspace. O atalho não abriu uma conversa e nada foi enviado.</p></div>' +
          '<div class="p-actions"><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-conta-resolver">' + icon('refresh') + 'Simular orçamento liberado</button><button type="button" class="dw-btn dw-btn--ghost dw-btn--block" data-act="sc-close">Voltar aos atalhos</button></div>' +
          '<p class="p-note">' + icon('info') + '<span>Limite simulado: enquanto o envio está bloqueado, nenhuma conversa é criada nem consome limites.</span></p>';
      }
    } else if (stage === 'chat') {
      if (flow === 'camera') title = 'Nova conversa · Câmera';
      content = '<div class="p-chat">' +
          '<div class="p-bubble p-bubble--bot"><span class="p-bubble__who">' + logoMark(16) + 'DougBot · exemplo</span><span>Olá! Este é um chat novo. Escreva sua mensagem abaixo.</span></div>' +
          '<p class="p-chiprow"><span class="chip">Exemplo</span><span class="chip chip--ghost">' + icon('sparkle') + 'Campo focado ao abrir</span></p>' +
        '</div>' +
        chatComposer({ label: 'Mensagem', value: sc.texto, placeholder: 'Mensagem para o agente…', cancelLabel: 'Voltar' }) +
        '<p class="p-note">' + icon('info') + '<span>Voltar não cria conversa vazia.</span></p>';
    } else if (stage === 'chat-enviado') {
      var en = sc.enviado || { texto: '', anexo: null, flow: flow };
      if (en.flow === 'camera') { title = 'Nova conversa · Câmera'; sub = 'DougBot · exemplo'; }
      else if (en.flow === 'voz') { title = 'Nova conversa · Voz'; sub = 'DougBot · exemplo'; }
      else { sub = 'DougBot · exemplo'; }
      backLabel = 'Voltar aos atalhos';
      content = '<div class="p-chat">' +
          '<div class="p-bubble p-bubble--user"><span class="p-bubble__who">Você · exemplo</span>' + (en.anexo ? photoSVG('photo--bubble') : '') + '<span>' + esc(en.texto) + '</span></div>' +
          '<div class="p-bubble p-bubble--bot"><span class="p-bubble__who">' + logoMark(16) + 'DougBot · resposta de exemplo</span><span>' + esc(SC_REPLIES[en.flow] || SC_REPLIES.nova) + '</span></div>' +
        '</div>' +
        '<p class="p-note p-note--ok">' + icon('check') + '<span>Conversa normal · conta nos limites de uso e orçamento.</span></p>' +
        '<div class="p-actions"><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-close">' + icon('back') + 'Voltar aos atalhos</button></div>';
    } else if (stage === 'cam-explicacao' || stage === 'cam-permissao' || stage === 'cam-negada' || stage === 'cam-camera' || stage === 'cam-anexada') {
      sub = 'DougBot · atalho Câmera · exemplo';
      backLabel = stage === 'cam-anexada' ? 'Descartar e voltar aos atalhos' : 'Cancelar câmera e voltar aos atalhos';
      if (stage === 'cam-camera') title = 'Câmera · novo chat';
      else if (stage === 'cam-negada') title = 'Câmera · permissão necessária';
      else title = 'Nova conversa · Câmera';

      if (stage === 'cam-explicacao') {
        content = '<div class="p-card"><span class="p-card__ico">' + icon('camera') + '</span>' +
            '<h2 class="p-card__title">Antes de usar a câmera</h2>' +
            '<p class="p-card__body">O atalho Câmera abre um chat novo e a câmera para uma foto.</p>' +
            '<ul class="p-list">' +
              '<li>' + icon('lock') + '<span>Só com o app aberto e sua permissão.</span></li>' +
              '<li>' + icon('x') + '<span>Cancelar descarta a foto.</span></li>' +
              '<li>' + icon('info') + '<span>Exemplo simulado.</span></li>' +
            '</ul></div>' +
          '<div class="p-actions"><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-cam-continue">Continuar</button><button type="button" class="dw-btn dw-btn--ghost dw-btn--block" data-act="sc-close">Cancelar</button></div>';
      } else if (stage === 'cam-permissao') {
        content = '<div class="p-sys" role="group" aria-label="Permissão de câmera do Android (simulada)">' +
            '<p class="p-sys__kicker">' + icon('settings') + 'Android · permissão simulada</p>' +
            '<h2 class="p-sys__title">Permitir que o DougBot tire fotos e grave vídeos?</h2>' +
            '<p class="p-sys__body">Usada só no atalho Câmera, com o app aberto. A foto vai como anexo ao novo chat.</p>' +
            '<div class="p-sys__actions"><button type="button" class="dw-btn dw-btn--outline dw-btn--block" data-act="sc-cam-deny">Não permitir</button><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-cam-allow">Permitir</button></div>' +
          '</div>' +
          '<p class="p-note">' + icon('info') + '<span>Primeiro uso · permissão pedida no contexto · nada de câmera real.</span></p>';
      } else if (stage === 'cam-negada') {
        content = '<div class="p-card p-card--warn"><span class="p-card__ico">' + icon('lock') + '</span>' +
            '<h2 class="p-card__title">' + (sc.camPerm === 'revoked' ? 'A permissão de câmera foi revogada' : 'A permissão de câmera foi negada') + '</h2>' +
            '<p class="p-card__body">Sem permissão, o atalho não abre a câmera. Libere em <b>Configurações › Apps › DougBot › Permissões › Câmera</b>.</p>' +
          '</div>' +
          '<div class="p-actions"><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-open-settings">' + icon('settings') + 'Abrir configurações</button><button type="button" class="dw-btn dw-btn--ghost dw-btn--block" data-act="sc-close">Voltar aos atalhos</button></div>' +
          '<p class="p-note">' + icon('info') + '<span>Depois de liberar, toque em Câmera de novo.</span></p>';
      } else if (stage === 'cam-camera') {
        content = '<div class="cam-view">' +
            '<div class="cam-frame">' + photoSVG('photo--big') + '</div>' +
            '<p class="cam-hint">' + icon('camera') + 'Câmera simulada · nada é capturado de verdade</p>' +
          '</div>' +
          '<div class="p-actions"><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-capture">' + icon('camera') + 'Tirar foto</button><button type="button" class="dw-btn dw-btn--ghost dw-btn--block" data-act="sc-close">Cancelar</button></div>' +
          '<p class="p-note">' + icon('info') + '<span>Foto de exemplo · vai como anexo do novo chat.</span></p>';
      } else if (stage === 'cam-anexada') {
        content = '<p class="p-chiprow"><span class="chip">Exemplo</span><span class="chip chip--ghost">' + icon('image') + 'Foto anexada ao novo chat</span></p>' +
          '<div class="p-attach">' + photoSVG('photo--thumb') + '<div class="p-attach__txt"><b>Foto de exemplo</b><span>Anexada ao novo chat · análise de exemplo.</span></div><button type="button" class="iconbtn" data-act="sc-remove-photo" aria-label="Remover foto">' + icon('x') + '</button></div>' +
          chatComposer({ label: 'Mensagem (opcional)', value: sc.texto, placeholder: 'Pergunte sobre a foto (opcional)…', cancelLabel: 'Descartar' }) +
          '<p class="p-note">' + icon('info') + '<span>Exemplo simulado: ilustração, nada foi capturado.</span></p>';
      }
    } else if (stage === 'voz-explicacao' || stage === 'voz-permissao' || stage === 'voz-negada' || stage === 'voz-ouvindo' || stage === 'voz-revisao' || stage === 'voz-erro') {
      sub = 'DougBot · atalho Voz · exemplo';
      title = stage === 'voz-ouvindo' ? 'Voz · novo chat' : stage === 'voz-negada' ? 'Voz · permissão necessária' : 'Nova conversa · Voz';
      backLabel = stage === 'voz-revisao' ? 'Descartar e voltar aos atalhos' : stage === 'voz-ouvindo' ? 'Cancelar ditado e voltar aos atalhos' : 'Voltar aos atalhos';

      if (stage === 'voz-explicacao') {
        content = '<div class="p-card"><span class="p-card__ico">' + icon('mic') + '</span>' +
            '<h2 class="p-card__title">Antes de usar a voz</h2>' +
            '<p class="p-card__body">O atalho Voz abre um chat novo e já começa a ouvir. O texto vai para o campo de mensagem.</p>' +
            '<ul class="p-list">' +
              '<li>' + icon('mic') + '<span>O áudio não é guardado; só o texto fica no campo.</span></li>' +
              '<li>' + icon('lock') + '<span>Só com o app aberto, em primeiro plano.</span></li>' +
              '<li>' + icon('info') + '<span>Exemplo simulado.</span></li>' +
            '</ul></div>' +
          '<div class="p-actions"><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-voz-continue">Continuar</button><button type="button" class="dw-btn dw-btn--ghost dw-btn--block" data-act="sc-close">Cancelar</button></div>';
      } else if (stage === 'voz-permissao') {
        content = '<div class="p-sys" role="group" aria-label="Permissão de microfone do Android (simulada)">' +
            '<p class="p-sys__kicker">' + icon('settings') + 'Android · permissão simulada</p>' +
            '<h2 class="p-sys__title">Permitir que o DougBot grave áudio?</h2>' +
            '<p class="p-sys__body">Usado só enquanto o ditado está ativo, com o app aberto. O áudio vira texto e não é guardado.</p>' +
            '<div class="p-sys__actions"><button type="button" class="dw-btn dw-btn--outline dw-btn--block" data-act="sc-mic-deny">Não permitir</button><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-mic-allow">Permitir</button></div>' +
          '</div>' +
          '<p class="p-note">' + icon('info') + '<span>Primeiro uso · permissão pedida depois da explicação.</span></p>';
      } else if (stage === 'voz-negada') {
        content = '<div class="p-card p-card--warn"><span class="p-card__ico">' + icon('lock') + '</span>' +
            '<h2 class="p-card__title">' + (sc.micPerm === 'revoked' ? 'A permissão de microfone foi revogada' : 'A permissão de microfone foi negada') + '</h2>' +
            '<p class="p-card__body">O ditado não foi iniciado e nada foi gravado. Libere em <b>Configurações › Apps › DougBot › Permissões › Microfone</b>.</p>' +
          '</div>' +
          '<div class="p-actions"><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-open-settings">' + icon('settings') + 'Abrir configurações</button><button type="button" class="dw-btn dw-btn--ghost dw-btn--block" data-act="sc-close">Voltar aos atalhos</button></div>' +
          '<p class="p-note">' + icon('info') + '<span>Depois de liberar, toque em Voz de novo.</span></p>';
      } else if (stage === 'voz-ouvindo') {
        bodyClass = ' p-listen';
        content = '<span class="chip chip--ok">' + icon('mic') + 'Ouvindo…</span>' +
          '<div class="p-mic" aria-hidden="true">' + icon('mic') + '<span class="p-mic__ring"></span><span class="p-mic__ring p-mic__ring--2"></span></div>' +
          '<h2 class="p-card__title">Ouvindo… fale agora</h2>' +
          '<p class="p-card__body">O texto reconhecido preenche o campo do novo chat para você revisar.</p>' +
          '<div class="p-waves" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span><span></span></div>' +
          '<p class="p-note">' + icon('info') + '<span>Ditado simulado · nenhum áudio é gravado ou enviado.</span></p>' +
          '<div class="p-actions"><button type="button" class="dw-btn dw-btn--ghost dw-btn--block" data-act="sc-close">Cancelar ditado</button></div>';
      } else if (stage === 'voz-revisao') {
        content = '<p class="p-chiprow"><span class="chip chip--ok">' + icon('check') + 'Texto reconhecido</span><span class="chip chip--ghost">Exemplo</span></p>' +
          chatComposer({ label: 'Mensagem para revisar', value: sc.texto, placeholder: 'O texto reconhecido aparece aqui…', cancelLabel: 'Descartar' }) +
          '<p class="p-note">' + icon('info') + '<span>Texto no campo · edite ou envie.</span></p>';
      } else if (stage === 'voz-erro') {
        var errInfo = {
          semfala: ['Não ouvi nada', 'Tente de novo e fale perto do microfone. Nada foi gravado nem enviado.'],
          erro: ['Não foi possível reconhecer a fala', 'O reconhecimento de voz falhou. Tente de novo; nenhum áudio foi guardado.'],
          semrede: ['Sem internet para reconhecer a fala', 'Verifique a conexão e tente de novo. Nada foi gravado nem enviado.']
        }[sc.erro || 'semfala'] || ['Não ouvi nada', 'Tente de novo e fale perto do microfone. Nada foi gravado nem enviado.'];
        content = '<div class="p-card p-card--err"><span class="p-card__ico">' + icon('alert') + '</span><h2 class="p-card__title">' + errInfo[0] + '</h2><p class="p-card__body">' + errInfo[1] + '</p></div>' +
          '<div class="p-actions"><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-voice-retry">' + icon('refresh') + 'Tentar de novo</button><button type="button" class="dw-btn dw-btn--ghost dw-btn--block" data-act="sc-close">Voltar aos atalhos</button></div>' +
          '<p class="p-note">' + icon('mic') + '<span>Ditado parou · nada guardado.</span></p>';
      }
    }

    return '<div class="p-app" data-stage="' + esc(stage) + '">' +
      pHeader(title, sub, 'sc-close', backLabel) +
      '<div class="p-app__body' + bodyClass + '">' + content + '</div>' +
    '</div>';
  }

  function shortcutSettingsInner() {
    var sc = store.shortcuts;
    return '<div class="p-app" data-stage="settings">' +
      pHeader('Configurações do Android', 'Tela simulada · Apps › DougBot › Permissões', 'sc-settings-back', 'Voltar ao DougBot') +
      '<div class="p-app__body">' +
        '<p class="p-crumb">Apps › DougBot › Permissões</p>' +
        '<div class="p-perm-list">' +
          '<div class="p-perm-row"><span class="p-perm-ico">' + icon('camera') + '</span><div class="p-perm-txt"><b>Câmera</b><span>Usada pelo atalho Câmera</span></div>' +
            '<button type="button" class="sw-hit" role="switch" aria-checked="' + (sc.camPerm === 'granted') + '" aria-label="Permissão de câmera" data-act="sc-toggle-perm" data-perm="cam"><span class="sw' + (sc.camPerm === 'granted' ? ' is-on' : '') + '"><span class="sw__thumb"></span></span></button></div>' +
          '<div class="p-perm-row"><span class="p-perm-ico">' + icon('mic') + '</span><div class="p-perm-txt"><b>Microfone</b><span>Usado pelo atalho Voz</span></div>' +
            '<button type="button" class="sw-hit" role="switch" aria-checked="' + (sc.micPerm === 'granted') + '" aria-label="Permissão de microfone" data-act="sc-toggle-perm" data-perm="mic"><span class="sw' + (sc.micPerm === 'granted' ? ' is-on' : '') + '"><span class="sw__thumb"></span></span></button></div>' +
        '</div>' +
        '<p class="p-note">' + icon('info') + '<span>Tela simulada: o botão liga ou desliga a permissão na hora.</span></p>' +
        '<div class="p-actions"><button type="button" class="dw-btn dw-btn--primary dw-btn--block" data-act="sc-settings-back">' + icon('back') + 'Voltar ao DougBot</button></div>' +
      '</div>' +
    '</div>';
  }

  function shortcutPhoneHTML() {
    var sc = store.shortcuts;
    var flow = sc.fluxo || 'home';
    var stage = sc.etapa || 'home';
    var body;
    if (!sc.fluxo) body = shortcutHomeInner();
    else if (sc.etapa === 'settings') body = shortcutSettingsInner();
    else body = shortcutFlowInner();
    return '<div class="phone phone--android phone--atalhos" data-flow="' + esc(flow) + '" data-stage="' + esc(stage) + '">' +
      '<div class="phone__screen">' + phoneStatusHTML() + body + '</div>' +
    '</div>';
  }

  function shortcutStageLabel() {
    var sc = store.shortcuts;
    if (!sc.fluxo) return 'Tela de Início Android · toque em Nova conversa, Câmera ou Voz';
    if (sc.etapa === 'settings') return 'Configurações do Android · Apps › DougBot › Permissões (simulado)';
    var map = {
      chat: 'Nova conversa · chat novo com o campo de mensagem focado',
      'chat-enviado': 'Conversa de exemplo criada · conta nos limites normais de uso do DougBot',
      'cam-explicacao': 'Câmera · explicação do primeiro uso antes da permissão',
      'cam-permissao': 'Câmera · permissão simulada do Android',
      'cam-negada': 'Câmera · permissão ' + (sc.camPerm === 'revoked' ? 'revogada' : 'negada') + ' com caminho para Configurações',
      'cam-camera': 'Câmera · câmera simulada com foto de exemplo',
      'cam-anexada': 'Câmera · foto de exemplo anexada ao novo chat para análise',
      'voz-explicacao': 'Voz · explicação curta da gravação automática antes da permissão',
      'voz-permissao': 'Voz · permissão de microfone simulada',
      'voz-negada': 'Voz · permissão ' + (sc.micPerm === 'revoked' ? 'revogada' : 'negada') + ' com caminho para Configurações',
      'voz-ouvindo': 'Voz · ouvindo (ditado simulado, sem áudio real)',
      'voz-revisao': 'Voz · texto reconhecido preenchido no campo para revisar e enviar',
      'voz-erro': 'Voz · erro de ditado com Tentar de novo, sem spinner infinito',
      'conta-expirada': 'Sessão expirada · cartão de erro com Entrar novamente, sem criar conversa',
      'conta-limite': 'Limite atingido · cartão de erro com simulação de orçamento liberado, sem criar conversa'
    };
    return map[sc.etapa] || '';
  }

  function simulatorHTML() {
    var sc = store.shortcuts;
    function sel(label, key, opts, help) {
      return '<div class="field"><label class="field__label" for="sim-' + key + '">' + label + '</label><select class="inp" id="sim-' + key + '" data-sc-sim="' + key + '">' +
        opts.map(function (o) { return '<option value="' + o[0] + '"' + (sc[key] === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') +
        '</select>' + (help ? '<p class="field__help">' + help + '</p>' : '') + '</div>';
    }
    return '<section class="sim-panel" aria-labelledby="sim-h">' +
      '<div class="ed-panel__head"><h2 class="h3" id="sim-h">Simulador de estados</h2><span class="chip chip--ghost">' + icon('info') + 'Exemplo</span></div>' +
      '<div class="sim-grid">' +
        sel('Cenário da conta', 'conta', [['ok', 'Tudo certo'], ['expirada', 'Sessão expirada'], ['limite', 'Limite de uso atingido']]) +
        sel('Permissão de câmera', 'camPerm', [['first', 'Primeiro uso (explica e pede)'], ['granted', 'Permitida'], ['denied', 'Negada'], ['revoked', 'Revogada']]) +
        sel('Ditado por voz', 'vozModo', [['ok', 'Funciona (texto reconhecido)'], ['semfala', 'Sem fala'], ['erro', 'Erro de reconhecimento'], ['semrede', 'Sem internet']]) +
        sel('Permissão de microfone', 'micPerm', [['first', 'Primeiro uso (explica e pede)'], ['granted', 'Permitida'], ['denied', 'Negada'], ['revoked', 'Revogada']]) +
        '<div class="sim-switch"><span class="field__label" id="sim-camdisp-l">Câmera do aparelho</span>' +
          '<div class="sim-switch__row"><span class="chip chip--ghost">' + icon(sc.camDisp ? 'camera' : 'wifioff') + (sc.camDisp ? 'Disponível' : 'Indisponível') + '</span>' +
          '<button type="button" class="sw-hit" role="switch" aria-checked="' + sc.camDisp + '" aria-labelledby="sim-camdisp-l" data-act="sc-toggle-camdisp"><span class="sw' + (sc.camDisp ? ' is-on' : '') + '"><span class="sw__thumb"></span></span></button></div></div>' +
      '</div>' +
      '<div class="sim-actions">' +
        '<button type="button" class="dw-btn dw-btn--outline" data-act="shortcut" data-flow="nova">' + icon('sparkle') + 'Nova conversa</button>' +
        '<button type="button" class="dw-btn dw-btn--outline" data-act="shortcut" data-flow="camera"' + (!sc.camDisp ? ' disabled' : '') + '>' + icon('camera') + 'Câmera</button>' +
        '<button type="button" class="dw-btn dw-btn--outline" data-act="shortcut" data-flow="voz">' + icon('mic') + 'Voz</button>' +
      '</div>' +
      '<div class="sim-foot"><button type="button" class="dw-btn dw-btn--ghost" data-act="sc-reset">' + icon('refresh') + 'Reiniciar para o primeiro uso</button></div>' +
      '<details class="fold sim-cover-fold"><summary>' + icon('list') + 'O que o simulador cobre' + icon('down', 'fold__chev') + '</summary><div class="fold__body"><ul class="sim-cover">' +
        '<li><b>Nova conversa:</b> chat novo com campo focado; voltar não cria conversa vazia.</li>' +
        '<li><b>Câmera:</b> explicação → permissão → câmera → foto anexada → análise de exemplo.</li>' +
        '<li><b>Câmera negada:</b> caminho para Configurações; sem câmera, botão desabilitado com motivo.</li>' +
        '<li><b>Voz:</b> explicação → permissão → ouvindo → texto no campo para revisar e enviar.</li>' +
        '<li><b>Voz negada ou erro:</b> Configurações ou Tentar de novo, sem gravação.</li>' +
        '<li><b>Sessão expirada ou limite:</b> cartão de erro com saída, sem criar conversa.</li>' +
      '</ul></div></details>' +
    '</section>';
  }

  function viewAtalhos() {
    var head = '<div class="pagehead"><div><p class="eyebrow">Android · referência do caminho do app</p><h1 class="h1">Atalhos na Tela de Início</h1>' +
      '<p class="lede">Widget fixo do DougBot com Nova conversa, Câmera e Voz, fora do limite de 5. Exemplo simulado.</p></div></div>';
    return head + '<div class="atalhos-flow">' +
      scopeBannerApp('Prévia web do widget na Tela de Início; widget nativo, permissões e ditado são referência do app (débito).') +
      shortcutRulesHTML() +
      '<div class="atalhos-grid">' +
        '<section class="atalhos-phone" aria-label="Android de exemplo com o widget de atalhos">' +
          '<div class="phonecol__cap"><span class="chip">Android · exemplo</span><span class="chip chip--ghost">Referência do app</span></div>' +
          shortcutPhoneHTML() +
          '<p class="micro atalhos-status" data-sc-status>' + esc(shortcutStageLabel()) + '</p>' +
        '</section>' +
        '<div class="atalhos-side">' + simulatorHTML() + '</div>' +
      '</div>' +
      '<p class="footnote footnote--plain"><span class="chip chip--ghost">' + icon('info') + 'Não construído: câmera, microfone, widget nativo</span><span class="chip chip--ghost">' + icon('phone') + 'App · referência</span></p>' +
    '</div>';
  }

  function resetShortcutFlow() {
    var sc = store.shortcuts;
    if (sc.voiceTimer) { clearTimeout(sc.voiceTimer); sc.voiceTimer = null; }
    sc.voiceSeq += 1;
    sc.fluxo = null; sc.etapa = null; sc.texto = ''; sc.anexo = null; sc.enviado = null; sc.erro = null; sc.focusPending = false;
  }

  function scheduleVoice() {
    var sc = store.shortcuts;
    if (sc.voiceTimer) clearTimeout(sc.voiceTimer);
    var seq = sc.voiceSeq;
    sc.voiceTimer = setTimeout(function () { finishVoice(seq); }, 1300);
  }

  function finishVoice(seq) {
    var sc = store.shortcuts;
    if (seq !== sc.voiceSeq) return;
    sc.voiceTimer = null;
    if (sc.fluxo !== 'voz' || sc.etapa !== 'voz-ouvindo') return;
    if (parseHash().path !== '/atalhos') return;
    if (sc.vozModo === 'ok') {
      sc.etapa = 'voz-revisao';
      sc.texto = VOICE_TRANSCRIPT;
      sc.focusPending = true;
    } else {
      sc.etapa = 'voz-erro';
      sc.erro = sc.vozModo;
    }
    render();
  }

  function startVoiceListening() {
    var sc = store.shortcuts;
    if (sc.voiceTimer) { clearTimeout(sc.voiceTimer); sc.voiceTimer = null; }
    sc.voiceSeq += 1;
    sc.etapa = 'voz-ouvindo'; sc.erro = null; sc.texto = ''; sc.anexo = null; sc.enviado = null; sc.focusPending = false;
    render();
    if (!sc.voiceTimer) scheduleVoice();
  }

  function startShortcut(flow) {
    var sc = store.shortcuts;
    if (flow === 'camera' && !sc.camDisp) { showToast('Câmera indisponível neste aparelho.'); return; }
    resetShortcutFlow();
    sc.fluxo = flow;
    store.scrollToShortcut = true;
    if (sc.conta === 'expirada') { sc.etapa = 'conta-expirada'; }
    else if (sc.conta === 'limite') { sc.etapa = 'conta-limite'; }
    else if (flow === 'nova') { sc.etapa = 'chat'; sc.focusPending = true; }
    else if (flow === 'camera') {
      if (sc.camPerm === 'first') sc.etapa = 'cam-explicacao';
      else if (sc.camPerm === 'granted') sc.etapa = 'cam-camera';
      else sc.etapa = 'cam-negada';
    } else if (flow === 'voz') {
      if (sc.micPerm === 'first') sc.etapa = 'voz-explicacao';
      else if (sc.micPerm === 'granted') sc.etapa = 'voz-ouvindo';
      else sc.etapa = 'voz-negada';
    }
    if (parseHash().path === '/atalhos') {
      render();
    } else {
      go('#/atalhos');
    }
  }

  function resolveShortcutAccount() {
    var sc = store.shortcuts;
    var flow = sc.fluxo || 'nova';
    sc.conta = 'ok';
    startShortcut(flow);
  }

  function closeShortcut(msg) {
    var sc = store.shortcuts;
    var fluxo = sc.fluxo, etapa = sc.etapa;
    resetShortcutFlow();
    if (msg === undefined || msg === null) {
      if (etapa === 'chat-enviado') msg = 'Volta aos atalhos · conversa de exemplo concluída';
      else if (etapa === 'conta-expirada') msg = 'Volta aos atalhos · nada foi criado (sessão expirada)';
      else if (etapa === 'conta-limite') msg = 'Volta aos atalhos · nada foi criado (limite atingido)';
      else if (fluxo === 'camera') {
        if (etapa === 'cam-camera') msg = 'Câmera cancelada · nenhum anexo órfão criado';
        else if (etapa === 'cam-anexada') msg = 'Conversa descartada · nada foi enviado';
        else msg = 'Fluxo da câmera fechado · nenhuma conversa criada';
      } else if (fluxo === 'voz') {
        if (etapa === 'voz-ouvindo' || etapa === 'voz-revisao') msg = 'Ditado encerrado · nenhum áudio guardado';
        else msg = 'Fluxo da voz fechado · nenhuma conversa criada';
      } else {
        msg = etapa === 'chat-enviado' ? 'Volta aos atalhos · conversa de exemplo concluída' : 'Volta sem criar conversa vazia';
      }
    }
    render();
    if (msg) showToast(msg);
  }

  function sendShortcutMessage() {
    var sc = store.shortcuts;
    var txt = (sc.texto || '').trim();
    if (!txt) return;
    var flow = (sc.fluxo === 'camera' && sc.anexo) ? 'camera' : sc.fluxo === 'voz' ? 'voz' : 'nova';
    sc.enviado = { texto: txt, anexo: sc.anexo ? deep(sc.anexo) : null, flow: flow };
    sc.etapa = 'chat-enviado';
    sc.focusPending = false;
    render();
  }

  function settingsBack() {
    var sc = store.shortcuts;
    if (sc.fluxo === 'camera') {
      sc.etapa = sc.camPerm === 'granted' ? 'cam-camera' : 'cam-negada';
      render();
    } else if (sc.fluxo === 'voz') {
      if (sc.micPerm === 'granted') startVoiceListening();
      else { sc.etapa = 'voz-negada'; render(); }
    } else { resetShortcutFlow(); render(); }
  }


  // ---------- Estados ----------
  function viewEstados() {
    var st = store.states;
    function card(ico, tone, label, title, chips, foot) {
      return '<article class="scard"><div class="scard__top"><span class="scard__ico scard__ico--' + tone + '">' + icon(ico) + '</span><span class="eyebrow">' + label + '</span></div>' +
        '<h3 class="h3">' + title + '</h3><div class="scard__chips">' + chips + '</div><div class="scard__foot">' + foot + '</div></article>';
    }
    function ch(ic, t, cls) { return '<span class="chip ' + (cls || '') + '">' + icon(ic) + t + '</span>'; }
    function okChip(txt) { return '<span class="chip chip--ok">' + icon('check') + txt + '</span>'; }
    function tryAgain(k, label, verb) {
      var v = verb || 'Tentar de novo';
      if (st[k] === 'loading') return '<button type="button" class="dw-btn dw-btn--outline" disabled>' + icon('spin', 'spin') + (v === 'Atualizar' ? 'Atualizando…' : 'Tentando…') + '</button><span class="chip chip--ghost">' + icon('clock') + '10 s no máximo</span>';
      if (st[k] === 'ok') return okChip(label || 'Atualizado agora · 15:02') + '<button type="button" class="link-btn" data-act="st-reset" data-k="' + k + '">Repetir</button>';
      return '<button type="button" class="dw-btn dw-btn--outline" data-act="st-retry" data-k="' + k + '">' + icon('refresh') + v + '</button>';
    }

    var cards = '';
    cards += card('wifioff', 'off', 'Offline · fila', 'Sem internet · último salvo',
      ch('wifi', 'Dados guardados') + ch('layers', '2 na fila') + ch('lock', 'Perguntas off', 'chip--ghost'),
      '<button type="button" class="dw-btn dw-btn--outline" data-act="st-offline-note">' + icon('wifioff') + 'Modo avião</button>' + '<span class="chip chip--warn">' + icon('layers') + '2 na fila</span>');
    cards += card('alert', 'err', 'Atualização falhou', 'Último salvo · 14:00',
      ch('alert', 'Erro no servidor') + ch('refresh', 'Tenta de novo') + ch('save', 'Estado mantido', 'chip--ghost'),
      st.retry5xx === 'ok' ? okChip('Atualizado agora · 15:02') + '<button type="button" class="link-btn" data-act="st-reset" data-k="retry5xx">Repetir</button>' : tryAgain('retry5xx'));
    cards += card('layers', 'err', 'Dados do aparelho', 'Dados guardados ilegíveis',
      ch('refresh', 'Atualizar refaz') + ch('clock', 'Limite 10 s', 'chip--ghost'),
      st.cache === 'ok' ? okChip('Tudo certo · atualizado agora') + '<button type="button" class="link-btn" data-act="st-reset" data-k="cache">Repetir</button>' : tryAgain('cache', 'Tudo certo · atualizado agora', 'Atualizar'));
    cards += card('lock', 'warn', 'Permissão revogada', 'Permissão necessária',
      ch('lock', 'Agenda revogada') + ch('save', 'Estado local mantido', 'chip--ghost'),
      '<a class="dw-btn dw-btn--outline" href="#/permitir?w=reuniao">' + icon('shield') + 'Permitir de novo</a>');
    cards += card('unlink', 'warn', 'Conector desconectado', 'Planilha desconectada',
      ch('unlink', 'Dados desatualizados') + ch('pause', 'Rotina pausada', 'chip--ghost'),
      '<a class="dw-btn dw-btn--outline" href="#/permitir?w=pedidos">' + icon('link') + 'Reconectar</a>');
    cards += card('layers', 'info', 'Limite de widgets', 'Limite de 5 widgets',
      ch('layers', '6ª bloqueada') + ch('trash', 'Apague um', 'chip--ghost'),
      '<a class="dw-btn dw-btn--outline" href="#/widgets">' + icon('widgets') + 'Ver widgets</a>');
    cards += card('sparkle', 'info', 'Limite de perguntas', '30 perguntas por dia',
      ch('sparkle', '30 de 30') + ch('clock', 'Renova 00:00', 'chip--ghost'),
      '<button type="button" class="dw-btn dw-btn--outline" disabled>' + icon('sparkle') + 'Perguntar à IA</button><span class="chip chip--ghost">' + icon('clock') + '00:00</span>');
    cards += card('save', 'err', 'Erro ao salvar', 'Não foi possível salvar',
      ch('save', 'Alteração aberta') + ch('refresh', 'Reenvia a mesma', 'chip--ghost'),
      st.save === 'ok' ? okChip('Versão 3 salva') + '<button type="button" class="link-btn" data-act="st-reset" data-k="save">Repetir</button>' : tryAgain('save', 'Versão 3 salva · alterações preservadas'));
    cards += card('pause', 'info', 'Widget pausado', 'Fora da Tela de Início',
      ch('pause', 'Rotina pausada') + ch('layers', 'Estado guardado', 'chip--ghost'),
      (st.paused === 'active'
        ? okChip('Rotina retomada · estado mantido') + '<button type="button" class="link-btn" data-act="st-pause">Pausar de novo</button>'
        : '<button type="button" class="dw-btn dw-btn--outline" data-act="st-pause">' + icon('home') + 'Adicionar à Tela de Início</button>') +
        '<span class="chip chip--ghost">' + icon('clock') + 'Android na hora · iPhone 7 dias</span>');
    cards += card('clock', 'info', 'Carregando com limite', 'Atualizando dados…',
      ch('clock', 'Limite 10 s') + ch('refresh', 'Depois: último salvo', 'chip--ghost'),
      (st.loading === 'ok'
        ? okChip('Atualizado agora · 15:02') + '<button type="button" class="link-btn" data-act="st-load">Ver de novo</button>'
        : (st.loading === 'loading'
          ? '<button type="button" class="dw-btn dw-btn--outline" disabled>' + icon('spin', 'spin') + 'Atualizando…</button><span class="chip chip--ghost">' + icon('clock') + '10 s</span>'
          : '<button type="button" class="dw-btn dw-btn--outline" data-act="st-load">' + icon('refresh') + 'Ver carregamento</button>')) +
        (st.loading === 'loading' || st.loading === 'idle' ? '<div class="skel-demo" aria-hidden="true"><span class="skel skel--lg"></span><span class="skel skel--sm"></span><span class="pbar"><span></span></span></div>' : ''));
    cards += card('alert', 'err', 'Validação do editor', 'Configuração inválida',
      ch('alert', 'Campo destacado') + ch('save', 'Nada gravado', 'chip--ghost'),
      '<a class="dw-btn dw-btn--outline" href="#/editor/agua">' + icon('type') + 'Abrir editor visual</a>');

    return '<div class="pagehead"><div><p class="eyebrow">Estados tristes e offline</p><h1 class="h1">O que acontece quando algo falha</h1>' +
      '<p class="lede">O que houve e a saída, em ícone e uma linha.</p></div></div>' +
      '<div class="pattern" aria-label="Padrão visual de erro"><div class="pattern__row">' +
        '<span class="pattern__item">' + icon('alert') + '<span><b>1. Ícone + rótulo</b><small>Offline · erro · limite</small></span></span>' +
        '<span class="pattern__arrow">' + icon('right') + '</span>' +
        '<span class="pattern__item">' + icon('type') + '<span><b>2. Título curto</b><small>O que houve</small></span></span>' +
        '<span class="pattern__arrow">' + icon('right') + '</span>' +
        '<span class="pattern__item">' + icon('refresh') + '<span><b>3. Ação e saída</b><small>Tentar · permitir · voltar</small></span></span>' +
      '</div></div>' +
      '<div class="stategrid">' + cards + '</div>';
  }

  function newField(d, kind) {
    var count = d.stateFields.filter(function (x) { return x.kind === kind; }).length + 1;
    var key = kind === 'counter' ? (count === 1 ? 'contador' : 'contador' + count) : (count === 1 ? 'check' : 'check' + count);
    while (d.stateFields.some(function (x) { return x.key === key; })) key += 'x';
    d.stateFields.push({ key: key, kind: kind });
    if (kind === 'counter') d.state[key] = 0; else d.state[key] = false;
    return { key: key, kind: kind };
  }

  function addBlock(type) {
    var ed = store.editor, d = ed.draft;
    if (!d || d.blocks.length >= 8) return;
    ed.seq = (ed.seq || 0) + 1;
    var id = 'b' + ed.seq + '_' + Math.random().toString(36).slice(2, 5);
    var b = { id: id, type: type };
    if (type === 'text') { b.style = d.blocks.length === 0 ? 'title' : 'body'; b.text = d.blocks.length === 0 ? 'Título do widget' : 'Escreva aqui'; }
    else if (type === 'number') { b.label = 'Número'; b.value = 12; }
    else if (type === 'list') { b.label = 'Lista'; b.items = [{ t: 'Primeiro item', s: 'Exemplo', tone: '' }, { t: 'Segundo item', s: 'Exemplo', tone: '' }]; }
    else if (type === 'button') {
      if (d.kind === 'live') { b.label = 'Perguntar à IA'; b.action = 'ask'; }
      else { b.label = 'Somar 1'; b.action = 'state'; }
    }
    else if (type === 'counter') { var f1 = newField(d, 'counter'); b.key = f1.key; b.label = 'Contador ' + d.stateFields.filter(function (x) { return x.kind === 'counter'; }).length; }
    else if (type === 'check') { var f2 = newField(d, 'bool'); b.key = f2.key; b.label = 'Novo check'; }
    else if (type === 'progress') {
      var bools = d.stateFields.filter(function (x) { return x.kind === 'bool'; });
      if (bools.length) { b.bindChecks = bools.map(function (x) { return x.key; }); b.label = 'Feitos'; }
      else { var f3 = newField(d, 'counter'); b.key = f3.key; b.label = 'Progresso'; }
    }
    d.blocks.push(b);
    ed.sel = id; ed.dirty = true; ed.error = '';
    render();
  }

  function moveBlock(id, dir) {
    var ed = store.editor, d = ed.draft;
    var i = d.blocks.findIndex(function (b) { return b.id === id; });
    var j = i + dir;
    if (i < 0 || j < 0 || j >= d.blocks.length) return;
    var tmp = d.blocks[i]; d.blocks[i] = d.blocks[j]; d.blocks[j] = tmp;
    ed.sel = id; ed.dirty = true;
    render();
  }

  function moveBlockTo(dragId, targetId, after) {
    var ed = store.editor, d = ed.draft;
    if (!dragId || dragId === targetId) return;
    var from = d.blocks.findIndex(function (b) { return b.id === dragId; });
    if (from < 0) return;
    var moved = d.blocks.splice(from, 1)[0];
    var to = d.blocks.findIndex(function (b) { return b.id === targetId; });
    if (to < 0) { d.blocks.splice(from, 0, moved); return; }
    d.blocks.splice(after ? to + 1 : to, 0, moved);
    ed.sel = moved.id; ed.dirty = true;
    render();
  }

  function removeBlock(id) {
    var ed = store.editor, d = ed.draft;
    d.blocks = d.blocks.filter(function (b) { return b.id !== id; });
    if (ed.sel === id) ed.sel = d.blocks.length ? d.blocks[Math.min(d.blocks.length - 1, 0)].id : null;
    ed.dirty = true;
    render();
  }

  function updatePreview() {
    var ed = store.editor, d = ed.draft;
    if (!d) return;
    var stage = $('.preview-stage');
    if (stage) {
      stage.className = 'preview-stage preview-stage--' + ed.size;
      stage.innerHTML = renderWidget(d, { size: ed.size, theme: ed.ptheme, interactive: false });
    }
    var h1 = $('.ed-titleline .h1');
    if (h1) h1.textContent = d.name || (ed.id === 'novo' ? 'Novo widget' : 'Widget');
    var sel = d.blocks.filter(function (b) { return b.id === ed.sel; })[0];
    if (sel) {
      var row = $('.blk[data-block="' + sel.id + '"] .blk__sub');
      if (row) row.textContent = blockSummary(sel, d);
    }
  }

  async function saveEditor() {
    var ed = store.editor, d = ed.draft;
    if (!d || ed.saving) return;
    if (!d.name || !d.name.trim()) {
      ed.error = 'Dê um nome ao widget.';
      render();
      var f = $('#f-name');
      if (f) f.focus();
      return;
    }
    ed.error = '';
    var isNew = !d.id;
    if (isNew && store.widgets.length >= 5) {
      store.modal = { type: 'limit', action: 'save', focusReturn: store.lastActSel || '[data-act="save"]' };
      render();
      return;
    }
    if (!navigator.onLine) {
      ed.error = 'Sem internet: o editor precisa de conexão para salvar. Sua alteração continua aberta.';
      render();
      return;
    }
    ed.saving = true;
    render();
    try {
      if (isNew) {
        var spec = specOf(d);
        var res = await api(hwBase(), { method: 'POST', body: { spec: spec, title: d.name.trim(), icon: d.icon || 'widgets', note: 'Criado no editor', schedule: 'manual' } });
        var w = mapView(res.widget);
        store.widgets.push(w);
        store.editor.id = w.id;
        store.editor.draft = deep(w);
        store.editor.sel = w.blocks.length ? w.blocks[0].id : null;
        store.editor.dirty = false;
        store.editor.saving = false;
        cacheState();
        showToast('Widget criado · versão 1 salva');
        if (location.hash === '#/editor/' + w.id) render(); else location.hash = '#/editor/' + w.id;
      } else {
        var ex = store.widgets.filter(function (x) { return x.id === d.id; })[0];
        if (!ex) { store.editor.saving = false; showToast('Este widget não existe mais.'); location.hash = '#/chat'; return; }
        ex.name = d.name.trim();
        ex.blocks = deep(d.blocks);
        ex.stateFields = deep(d.stateFields);
        ex.state = deep(Object.assign({}, ex.state || {}, d.state || {}));
        var localState2 = stateOf(ex);
        var pendingOps2 = stateDiffOps(ex);
        var res2 = await api(hwBase() + '/' + ex.id + '/spec', { method: 'PUT', body: { spec: specOf(ex), title: ex.name, icon: ex.icon || 'widgets', prompt: ex.prompt || '', note: 'Editado no editor visual' } });
        var view2 = res2.widget;
        applyViewToExisting(ex, view2);
        if (pendingOps2.length) {
          ex.state = deep(localState2);
          hydrateTemplate(ex);
          ex._serverState = deep(view2.state || {});
          queueOps(ex, pendingOps2);
        }
        store.editor.draft = deep(ex);
        if (!store.editor.sel || !ex.blocks.some(function (b) { return b.id === store.editor.sel; })) store.editor.sel = ex.blocks.length ? ex.blocks[0].id : null;
        store.editor.dirty = false;
        store.editor.saving = false;
        cacheState();
        notifyDesktopWidget(ex.id);
        showToast(view2.pending ? 'Alteração salva · aguardando permissão para o novo escopo' : ('Versão ' + ex.rev + ' salva · estado preservado'));
        render();
      }
    } catch (e) {
      ed.saving = false;
      if (e && e.unauthorized) return;
      if (e && e.status === 409 && isNew) {
        store.modal = { type: 'limit', action: 'save', focusReturn: store.lastActSel || '[data-act="save"]' };
        render(); return;
      }
      ed.error = e && e.params && e.params.field ? ('Campo inválido: ' + e.params.field + ' · ' + (e.message || '')) : (e && e.message ? e.message : 'Não foi possível salvar');
      render();
      var f2 = $('#f-name'); if (f2) f2.focus();
    }
  }

  // ---------- acessibilidade de diálogos, foco e teclado ----------
  function scrollShortcutIntoView() {
    store.scrollToShortcut = false;
    var phone = $('.phone--atalhos');
    if (!phone) return;
    var top = phone.getBoundingClientRect().top + window.scrollY;
    window.scrollTo(0, Math.max(0, top - 64));
  }

  function applyDialogA11y(dialog) {
    var sels = ['.side', '.skip', '.topbar', '.main'];
    sels.forEach(function (sel) {
      var el = document.querySelector(sel);
      if (el) { el.setAttribute('inert', ''); el.setAttribute('aria-hidden', 'true'); }
    });
    if (!dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
  }

  function autoSizeChatInput(t) {
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = Math.min(120, Math.max(24, t.scrollHeight)) + 'px';
  }

  function applyAfterRender() {
    var dialog = document.querySelector('.modal[role="dialog"], .sheet[role="dialog"]');
    if (dialog) {
      applyDialogA11y(dialog);
      if (store.modal && store.modal.type === 'typing') { var ti = $('#typing-input'); if (ti) ti.focus({ preventScroll: true }); }
      return;
    }
    var sc = store.shortcuts;
    if (sc.focusPending) {
      var input = $('#sc-msg');
      if (input) { input.focus({ preventScroll: true }); sc.focusPending = false; }
    }
    if (store.focusAfterRender) {
      var sel = store.focusAfterRender;
      if (focusSelector(sel)) {
        store.focusAfterRender = null;
        var target = document.activeElement;
        requestAnimationFrame(function () {
          if (target && document.contains(target) && document.activeElement !== target) target.focus({ preventScroll: true });
          if (target && target.matches && target.matches('[data-chat-input]') && typeof target.setSelectionRange === 'function') {
            try { target.setSelectionRange(target.value.length, target.value.length); } catch (e) {}
          }
        });
      }
    }
    var draftInput = document.querySelector('[data-chat-input]');
    if (draftInput && draftInput.value) autoSizeChatInput(draftInput);
    if (store.scrollToShortcut) scrollShortcutIntoView();
    if (parseHash().path === '/atalhos' && sc.fluxo === 'voz' && sc.etapa === 'voz-ouvindo' && !sc.voiceTimer) scheduleVoice();
    if (store.scrollChat) { store.scrollChat = false; scrollChatToBottom(); }
    var ps = document.querySelector('[data-pstatus]');
    if (ps) {
      var pw = widgetById(ps.getAttribute('data-pid'));
      if (pw) schedulePageStatus(pw);
    }
  }

  function closeModal() {
    var m = store.modal;
    if (!m) return;
    if (m.type === 'delete' && m.from === 'limit') {
      store.modal = store.returnModal || { type: 'limit', action: 'save' };
      store.returnModal = null;
      render(); return;
    }
    store.modal = null; store.returnModal = null;
    if (m.focusReturn) store.focusAfterRender = m.focusReturn;
    render();
  }
  function openDeleteConfirm(id) {
    var prev = store.modal;
    var fromLimit = !!(prev && prev.type === 'limit');
    if (fromLimit) store.returnModal = prev;
    store.modal = { type: 'delete', id: id, from: fromLimit ? 'limit' : '', focusReturn: fromLimit ? '' : (store.lastActSel || '[data-focus-list]') };
    render();
  }
  function closePermit() {
    var back = permitBackHash();
    if (store.permitTrigger) store.focusAfterRender = store.permitTrigger;
    store.permitReturn = null; store.permitTrigger = '';
    if (location.hash === back) render(); else location.hash = back;
  }
  function currentPageWidget() {
    var r = parseHash();
    if (r.path.indexOf('/widget/') === 0 || r.path.indexOf('/android/') === 0) return widgetById(r.path.split('/')[2] || '');
    var conv = store.chat.convs[store.chat.active];
    return conv && conv.widgetId ? widgetById(conv.widgetId) : null;
  }

  // ---------- roteamento ----------
  function render() {
    var r = parseHash();
    var path = r.path;
    if (path === '/' || path === '') { location.hash = '#/chat'; return; }
    document.documentElement.setAttribute('data-theme', store.theme);
    var seg = path.split('/')[1] || 'chat';
    document.body.dataset.route = seg;
    document.body.dataset.layout = 'page';
    document.body.dataset.editor = path.indexOf('/editor/') === 0 ? '1' : '0';
    var content = '', topTitle = '', opts = {};
    if (path === '/chat') {
      var cid = r.q.c || store.chat.active || 'novo';
      if (!store.chat.convs[cid]) cid = 'novo';
      if (store.chat.active !== cid) { store.chat.active = cid; store.panelOpen = true; }
      var conv = store.chat.convs[cid];
      document.body.dataset.layout = 'chat';
      content = chatWorkspaceHTML(conv, { withPanel: true });
      topTitle = conv.id === 'novo' ? 'Nova conversa' : conv.title;
    } else if (path.indexOf('/widget/') === 0) {
      var wid = path.split('/')[2] || '';
      var w = widgetById(wid);
      if (!w) { location.hash = '#/widgets'; return; }
      var wc = convForWidget(w.id);
      if (!wc) {
        var ncid = 'c' + (store.seq++);
        wc = { id: ncid, title: w.name, msgs: [{ role: 'bot', type: 'result', widgetId: w.id, platform: 'web', instructions: false }], widgetId: w.id, pending: null, building: null };
        store.chat.convs[ncid] = wc;
      }
      store.chat.active = wc.id; store.panelOpen = true;
      topTitle = w.name;
      if (isMobile()) {
        document.body.dataset.layout = 'widgetfull';
        content = widgetFullHTML(w, wc);
        opts = { bare: true };
      } else {
        document.body.dataset.layout = 'chat';
        content = chatWorkspaceHTML(wc, { withPanel: true, forcePanel: true });
      }
    } else if (path === '/widgets') {
      content = viewWidgets(); topTitle = 'Widgets';
    } else if (path === '/ajustes') {
      content = viewAjustes(); topTitle = 'Ajustes · Widgets';
    } else if (path.indexOf('/editor/') === 0) {
      var eid = path.split('/')[2] || '';
      ensureEditor(eid);
      if (!store.editor.draft) return;
      content = '<div class="page page--editor">' + viewEditor() + '</div>';
      topTitle = 'Editor visual';
    } else if (path === '/estados') {
      content = '<div class="page">' + viewEstados() + '</div>'; topTitle = 'Estados e erros';
    } else if (path === '/atalhos') {
      content = '<div class="page page--atalhos">' + viewAtalhos() + '</div>'; topTitle = 'Atalhos Android';
    } else if (path === '/permitir') {
      if (r.q.w === 'reuniao' || r.q.w === 'pedidos') store.permitW = r.q.w;
      else if (!store.permitW) store.permitW = 'reuniao';
      if (r.q.wid !== undefined) {
        store.permitWidgetId = r.q.wid || '';
      } else {
        store.permitWidgetId = '';
      }
      var permitW = activePermitWidget();
      var bconv = (permitW && convForWidget(permitW.id)) || store.chat.convs[store.permitW] || store.chat.convs.novo;
      store.chat.active = bconv.id;
      document.body.dataset.layout = 'chat';
      content = chatWorkspaceHTML(bconv, { withPanel: false });
      opts = { topTitle: 'Permissões', overlay: permitOverlayHTML(r.q) };
    } else if (path.indexOf('/android/') === 0) {
      var aid = path.split('/')[2] || '';
      var aw = widgetById(aid);
      if (!aw) { location.hash = '#/widgets'; return; }
      content = viewAndroid(aid); topTitle = aw.name + ' · Android';
    } else if (path.indexOf('/ios/') === 0) {
      var iid = path.split('/')[2] || '';
      var iw = widgetById(iid);
      if (!iw) { location.hash = '#/widgets'; return; }
      content = viewIos(iid); topTitle = 'Adicionar ao iPhone';
    } else { location.hash = '#/chat'; return; }

    var samePage = document.body.dataset.layout === 'page' && store.renderedRaw === r.raw;
    var prevScroll = window.scrollY || 0;
    var prevWp = document.querySelector('.wp-body'); var wpScroll = prevWp ? prevWp.scrollTop : 0;
    var prevCb = document.querySelector('.chatbody'); var cbAway = prevCb ? (prevCb.scrollHeight - prevCb.scrollTop - prevCb.clientHeight) : 9999;
    $('#app').innerHTML = shell(content, Object.assign({ topTitle: topTitle }, opts));
    applyAfterRender();
    if (samePage && prevScroll) window.scrollTo(0, prevScroll);
    else if (document.body.dataset.layout === 'page' && !store.scrollChat) window.scrollTo(0, 0);
    var nwp = document.querySelector('.wp-body');
    if (nwp && wpScroll && !store.scrollChat) nwp.scrollTop = wpScroll;
    if (store.scrollChat) { scrollChatToBottom(); }
    store.renderedRaw = r.raw;
    if (HW.booted) cacheState();
    applyLocale();
    animateWzCounters(document.getElementById('app'));
  }

  function go(hash) {
    if (location.hash === hash) render();
    else location.hash = hash;
  }
  function closeMenuDom() {
    store.menuOpen = false;
    var m = document.querySelector('.pmenu'); if (m) m.parentNode.removeChild(m);
    $$('[data-act="toggle-menu"]').forEach(function (b) { b.setAttribute('aria-expanded', 'false'); });
  }
  function closePlusDom() {
    store.plusOpen = false;
    var m = document.querySelector('.plusmenu'); if (m) m.parentNode.removeChild(m);
    $$('[data-act="composer-plus"]').forEach(function (b) { b.setAttribute('aria-expanded', 'false'); });
  }

  // ---------- operações do editor ----------
  function newField(d, kind) {
    var count = d.stateFields.filter(function (x) { return x.kind === kind; }).length + 1;
    var key = kind === 'counter' ? (count === 1 ? 'contador' : 'contador' + count) : (count === 1 ? 'check' : 'check' + count);
    while (d.stateFields.some(function (x) { return x.key === key; })) key += 'x';
    d.stateFields.push({ key: key, kind: kind });
    if (kind === 'counter') d.state[key] = 0; else d.state[key] = false;
    return { key: key, kind: kind };
  }
  function addBlock(type) {
    var ed = store.editor, d = ed.draft;
    if (!d || d.blocks.length >= 8) return;
    ed.seq = (ed.seq || 0) + 1;
    var id = 'b' + ed.seq + '_' + Math.random().toString(36).slice(2, 5);
    var b = { id: id, type: type };
    if (type === 'text') { b.style = d.blocks.length === 0 ? 'title' : 'body'; b.text = d.blocks.length === 0 ? 'Título do widget' : 'Escreva aqui'; }
    else if (type === 'number') { b.label = 'Número'; b.value = 12; }
    else if (type === 'list') { b.label = 'Lista'; b.items = [{ t: 'Primeiro item', s: 'Exemplo', tone: '' }, { t: 'Segundo item', s: 'Exemplo', tone: '' }]; }
    else if (type === 'button') {
      if (d.kind === 'live') { b.label = 'Perguntar à IA'; b.action = 'ask'; }
      else { b.label = 'Somar 1'; b.action = 'state'; }
    }
    else if (type === 'counter') { var f1 = newField(d, 'counter'); b.key = f1.key; b.label = 'Contador ' + d.stateFields.filter(function (x) { return x.kind === 'counter'; }).length; }
    else if (type === 'check') { var f2 = newField(d, 'bool'); b.key = f2.key; b.label = 'Novo check'; }
    else if (type === 'progress') {
      var bools = d.stateFields.filter(function (x) { return x.kind === 'bool'; });
      if (bools.length) { b.bindChecks = bools.map(function (x) { return x.key; }); b.label = 'Feitos'; }
      else { var f3 = newField(d, 'counter'); b.key = f3.key; b.label = 'Progresso'; }
    }
    d.blocks.push(b);
    ed.sel = id; ed.dirty = true; ed.error = '';
    render();
  }
  function moveBlock(id, dir) {
    var ed = store.editor, d = ed.draft;
    var i = d.blocks.findIndex(function (b) { return b.id === id; });
    var j = i + dir;
    if (i < 0 || j < 0 || j >= d.blocks.length) return;
    var tmp = d.blocks[i]; d.blocks[i] = d.blocks[j]; d.blocks[j] = tmp;
    ed.sel = id; ed.dirty = true;
    render();
  }
  function moveBlockTo(dragId, targetId, after) {
    var ed = store.editor, d = ed.draft;
    if (!dragId || dragId === targetId) return;
    var from = d.blocks.findIndex(function (b) { return b.id === dragId; });
    if (from < 0) return;
    var moved = d.blocks.splice(from, 1)[0];
    var to = d.blocks.findIndex(function (b) { return b.id === targetId; });
    if (to < 0) { d.blocks.splice(from, 0, moved); return; }
    d.blocks.splice(after ? to + 1 : to, 0, moved);
    ed.sel = moved.id; ed.dirty = true;
    render();
  }
  function removeBlock(id) {
    var ed = store.editor, d = ed.draft;
    d.blocks = d.blocks.filter(function (b) { return b.id !== id; });
    if (ed.sel === id) ed.sel = d.blocks.length ? d.blocks[0].id : null;
    ed.dirty = true;
    render();
  }

  // ---------- ações ----------
  async function useTemplate(tid) {
    if (store.widgets.length >= 5) {
      store.modal = { type: 'limit', action: 'template', tpl: tid, focusReturn: store.lastActSel || ('[data-act="use-template"][data-tpl="' + tid + '"]') };
      render(); return;
    }
    if (!navigator.onLine) { showToast('Usar modelo precisa de internet'); return; }
    var t = TEMPLATES.filter(function (x) { return x.id === tid; })[0] || { name: 'Widget' };
    try {
      var w = await apiCreateTemplate(tid, { platform: 'web', note: 'Criado do modelo ' + t.name });
      store.widgets.push(w);
      var cid = 'c' + (store.seq++);
      store.chat.convs[cid] = {
        id: cid, title: w.name, widgetId: w.id, pending: null, building: null,
        msgs: [
          { role: 'user', text: 'Crie um widget como o modelo ' + t.name + '.' },
          { role: 'bot', type: 'result', widgetId: w.id, platform: 'web' }
        ]
      };
      store.chat.active = cid; store.panelOpen = true; store.menuOpen = false;
      cacheState();
      showToast('Modelo adicionado · revise na conversa');
      go('#/chat?c=' + cid);
    } catch (e) {
      if (e && e.unauthorized) return;
      if (e && e.status === 409) { store.modal = { type: 'limit', action: 'template', tpl: tid, focusReturn: store.lastActSel || '' }; render(); return; }
      showToast(e && e.network ? 'Sem internet: modelo não adicionado' : (e.message || 'Não foi possível usar o modelo'));
    }
  }

  document.addEventListener('click', function (e) {
    // fecha popovers sem re-renderizar quando o clique é fora deles
    if (store.menuOpen && !e.target.closest('.pmenu') && !e.target.closest('[data-act="toggle-menu"]')) closeMenuDom();
    if (store.plusOpen && !e.target.closest('.plusmenu') && !e.target.closest('[data-act="composer-plus"]')) closePlusDom();
    if (store.drawerOpen && !e.target.closest('.side') && !e.target.closest('[data-act="open-drawer"]') && !e.target.closest('.drawer-scrim')) { store.drawerOpen = false; }
  });

  document.addEventListener('click', function (e) {
    var wact = e.target.closest('[data-w-act]');
    if (wact) {
      e.preventDefault(); e.stopPropagation();
      handleWAct(wact);
      return;
    }
    var el = e.target.closest('[data-act]');
    if (!el) return;
    store.lastActSel = selOf(el);
    var act = el.dataset.act;
    if (act === 'theme') { store.theme = store.theme === 'dark' ? 'light' : 'dark'; try { localStorage.setItem('douggy-theme', store.theme); } catch (e) {} render(); return; }
    if (act === 'open-drawer') { store.drawerOpen = true; render(); store.focusAfterRender = '.side__close'; return; }
    if (act === 'close-drawer') { store.drawerOpen = false; render(); return; }
    if (act === 'new-chat') { newChat(); return; }
    if (act === 'create-widget') { createWidgetChat(); return; }
    if (act === 'go') { store.plusOpen = false; store.menuOpen = false; go(el.dataset.href); return; }
    if (act === 'sug') {
      var v = el.dataset.v; store.plusOpen = false;
      if (v === 'criar') { createWidgetChat(); }
      else if (v === 'agua') { sendChat(store.chat.active, 'Crie um widget de Tela de Início que conta os copos de água que eu bebo, com meta de 8.'); }
      else if (v === 'pedidos') { go('#/chat?c=pedidos'); }
      else if (v === 'widgets') { go('#/widgets'); }
      return;
    }
    if (act === 'quick-phone') { var convQ = store.chat.convs[store.chat.active]; if (convQ) choosePhone(convQ, el.dataset.v); return; }
    if (act === 'open-artifact') { openArtifact(el.dataset.id); return; }
    if (act === 'toggle-menu') { store.menuOpen = !store.menuOpen; store.focusAfterRender = store.menuOpen ? '.pmenu__item' : '[data-act="toggle-menu"]'; render(); return; }
    if (act === 'close-panel') {
      if (parseHash().path.indexOf('/widget/') === 0) { store.panelOpen = false; store.suppressPanelOpen = true; go('#/chat?c=' + store.chat.active); }
      else { store.panelOpen = false; render(); }
      return;
    }
    if (act === 'close-page') { go('#/chat?c=' + store.chat.active); return; }
    if (act === 'dw-add' || act === 'dw-toggle' || act === 'dw-remove' || act === 'dw-focus') {
      var dwid2 = el.dataset.id || '';
      if (!dwid2 || HW.desktopBusy[dwid2]) return;
      var dwNow = desktopWidgetFor(dwid2);
      HW.desktopBusy[dwid2] = true;
      if (HW.booted) render();
      var dq;
      if (act === 'dw-add' || act === 'dw-focus') {
        if (act === 'dw-focus' && dwNow && !dwNow.active) dq = desktopInvoke('homeWidgetSetActive', { orgId: HW.orgId, widgetId: dwid2, active: true });
        else dq = desktopInvoke('homeWidgetAddToDesktop', { orgId: HW.orgId, widgetId: dwid2 });
      } else if (act === 'dw-toggle') {
        dq = desktopInvoke('homeWidgetSetActive', { orgId: HW.orgId, widgetId: dwid2, active: el.dataset.active !== '1' });
      } else {
        dq = desktopInvoke('homeWidgetRemoveFromDesktop', { orgId: HW.orgId, widgetId: dwid2 });
      }
      dq.then(function (res2) {
        if (act === 'dw-add' || act === 'dw-focus') showToast('Widget na área de trabalho');
        else if (act === 'dw-toggle') {
          var turnOn = el.dataset.active !== '1';
          showToast(turnOn ? ('Widget ativado no desktop' + (res2 && res2.routineResumed ? ' · rotina retomada' : '')) : ('Widget desativado no desktop' + (res2 && res2.routinePaused ? ' · rotina pausada' : '')));
        } else showToast('Removido da área de trabalho · definição e estado mantidos');
      }).catch(function (err) {
        showToast(err && err.message ? err.message : (typeof err === 'string' ? err : 'Não foi possível concluir'));
      }).then(function () {
        delete HW.desktopBusy[dwid2];
        refreshDesktopWidgets(true).then(function () { if (HW.booted) render(); });
      });
      return;
    }
    if (act === 'edit-visual') { store.menuOpen = false; go('#/editor/' + el.dataset.id); return; }
    if (act === 'edit-chat' || act === 'edit-chat-page') {
      store.menuOpen = false;
      var ecid = el.dataset.id || '';
      if (act === 'edit-chat-page') {
        store.focusAfterRender = '#page-change';
        go('#/widget/' + ecid);
      } else {
        var inEl = $('#page-change');
        if (inEl) { inEl.focus(); inEl.scrollIntoView({ block: 'center' }); store.focusAfterRender = '#page-change'; }
        else { store.focusAfterRender = '#chat-input'; go('#/chat'); }
      }
      return;
    }
    if (act === 'refresh-widget') {
      store.menuOpen = false;
      var frw = widgetById(el.dataset.id); if (!frw) return;
      if (!navigator.onLine) { showToast('Atualizar precisa de internet'); return; }
      (async function () {
        try {
          var res = await api(hwBase() + '/' + frw.id + '/refresh', { method: 'POST', body: {} });
          if (res && res.widget) applyViewToExisting(frw, res.widget);
          cacheState(); notifyDesktopWidget(frw.id); render();
          showToast(res && res.result && res.result.status === 'ok' ? 'Widget atualizado' : 'Atualização solicitada');
          reconcileFromServer(true);
        } catch (e) {
          if (e && e.unauthorized) return;
          showToast(e && e.network ? 'Atualizar precisa de internet' : (e.message || 'Não foi possível atualizar agora'));
        }
      })();
      return;
    }
    if (act === 'reconnect-widget') {
      var rcw = widgetById(el.dataset.id); if (!rcw) return;
      if (!navigator.onLine) { showToast('Reconectar precisa de internet'); return; }
      (async function () {
        try {
          var res = await api(hwBase() + '/' + rcw.id + '/reconnect', { method: 'POST', body: {} });
          if (res && res.widget) applyViewToExisting(rcw, res.widget);
          cacheState(); notifyDesktopWidget(rcw.id); render();
          if (res && res.connected) {
            showToast('Conector reconectado · dados atualizados');
          } else {
            showToast('Conecte o app em Conectores para reconectar');
            if (res && res.reconnectUrl) location.assign(res.reconnectUrl);
          }
        } catch (e) {
          if (e && e.unauthorized) return;
          showToast(e && e.network ? 'Reconectar precisa de internet' : (e.message || 'Não foi possível reconectar agora'));
        }
      })();
      return;
    }
    if (act === 'open-perms') {
      store.menuOpen = false;
      var pid = el.dataset.wId || el.dataset.id || '';
      var pw = widgetById(pid);
      if (!pw && !pid && el.dataset.w) pw = widgetForConnector(el.dataset.w);
      if (!pw && el.dataset.id) pw = widgetById(el.dataset.id);
      if (!pw && el.dataset.w) pw = widgetForConnector(el.dataset.w);
      if (pw && !pw.connector) { showToast('Este widget é de estado local e não usa app conectado.'); return; }
      var pcid = pw && pw.connector ? pw.connector.id : (el.dataset.w || 'reuniao');
      store.permitReturn = location.hash;
      store.permitW = pcid;
      store.permitWidgetId = pw ? pw.id : '';
      store.permitTrigger = store.lastActSel || selOf(el);
      var pbg = el.dataset.bg === '1' && pcid === 'pedidos';
      go('#/permitir?w=' + pcid + (pbg ? '&bg=1' : '') + (pw ? '&wid=' + encodeURIComponent(pw.id) : ''));
      return;
    }
    if (act === 'perm-allow') {
      var acid = el.dataset.c || store.permitW || 'reuniao';
      var inSheet = location.hash.indexOf('#/permitir') === 0;
      var explicitWid = el.dataset.wId || '';
      if (el.dataset.mode === 'bg' && !inSheet) {
        store.permitReturn = location.hash; store.permitW = acid; store.permitWidgetId = explicitWid;
        go('#/permitir?w=' + acid + '&bg=1' + (explicitWid ? '&wid=' + encodeURIComponent(explicitWid) : '')); return;
      }
      var aw = inSheet ? activePermitWidget() : permitTargetFromEl(el, acid);
      if (!aw) { showToast('Widget não encontrado'); return; }
      setPermissionForWidget(aw, 'grant', { close: inSheet }).then(function (view) {
        if (!view) return;
        showToast('Permissão concedida para ' + (aw.name || (CONNECTORS[acid] ? CONNECTORS[acid].widget : 'widget')));
        if (inSheet) closePermit(); else { cacheState(); render(); }
      });
      return;
    }
    if (act === 'perm-deny') {
      var dcid = el.dataset.c || store.permitW || 'reuniao';
      var dw0 = permitTargetFromEl(el, dcid);
      if (!dw0) { showToast('Widget não encontrado'); return; }
      setPermissionForWidget(dw0, 'refuse').then(function (view) {
        if (!view) return;
        showToast('Permissão negada para ' + (dw0.name || (CONNECTORS[dcid] ? CONNECTORS[dcid].widget : 'widget')) + ' · dados de ' + (CONNECTORS[dcid] ? CONNECTORS[dcid].app : 'app') + ' ocultos');
        render();
      });
      return;
    }
    if (act === 'permit-allow') {
      var sag = store.permitW || el.dataset.c || 'reuniao';
      var sw = activePermitWidget();
      if (!sw) { showToast('Widget não encontrado'); return; }
      setPermissionForWidget(sw, 'grant').then(function (view) {
        if (!view) return;
        showToast('Permissão concedida para ' + (sw.name || (CONNECTORS[sag] ? CONNECTORS[sag].widget : 'widget')));
        closePermit();
      });
      return;
    }
    if (act === 'permit-refuse') {
      var rcid = store.permitW || 'reuniao';
      var rw = activePermitWidget();
      if (!rw) { showToast('Widget não encontrado'); return; }
      setPermissionForWidget(rw, 'refuse').then(function (view) {
        if (!view) return;
        showToast('Permissão negada para ' + (rw.name || (CONNECTORS[rcid] ? CONNECTORS[rcid].widget : 'widget')) + ' · dados de ' + (CONNECTORS[rcid] ? CONNECTORS[rcid].app : 'app') + ' ocultos');
        closePermit();
      });
      return;
    }
    if (act === 'permit-revoke') {
      var vcid = store.permitW || 'reuniao';
      var vw = activePermitWidget();
      if (!vw) { showToast('Widget não encontrado'); return; }
      setPermissionForWidget(vw, 'revoke').then(function (view) {
        if (!view) return;
        showToast('Permissão revogada para ' + (vw.name || (CONNECTORS[vcid] ? CONNECTORS[vcid].widget : 'widget')) + ' · para de acessar ' + (CONNECTORS[vcid] ? CONNECTORS[vcid].app : 'app'));
        render();
      });
      return;
    }
    if (act === 'permit-close') { closePermit(); return; }
    if (act === 'resolve-widget') {
      var rw = widgetById(el.dataset.id); if (!rw) return;
      var rinfo = failureInfo(rw);
      if (rinfo && rinfo.action === 'permission' && rw.connector) {
        store.permitReturn = location.hash; store.permitW = rw.connector.id; store.permitWidgetId = rw.id;
        store.permitTrigger = store.lastActSel || selOf(el);
        go('#/permitir?w=' + rw.connector.id + '&wid=' + encodeURIComponent(rw.id));
        return;
      }
      if (!navigator.onLine) { showToast('Resolver precisa de internet'); return; }
      (async function () {
        try {
          var res = await api(hwBase() + '/' + rw.id + '/refresh', { method: 'POST', body: {} });
          if (res && res.widget) applyViewToExisting(rw, res.widget);
          cacheState(); notifyDesktopWidget(rw.id); render();
          showToast(res && res.result && res.result.status === 'ok' ? 'Widget atualizado' : 'Atualização solicitada');
          reconcileFromServer(true);
        } catch (e) {
          if (e && e.unauthorized) return;
          showToast(e && e.network ? 'Resolver precisa de internet' : (e.message || 'Não foi possível resolver agora'));
        }
      })();
      return;
    }
    if (act === 'routine-toggle') {
      var tw = widgetById(el.dataset.id); if (!tw) return;
      if (!navigator.onLine) { showToast('Mudar a rotina precisa de internet'); return; }
      var raction = tw.routine && tw.routine.pausedReason ? 'resume' : 'pause';
      (async function () {
        try {
          var res = await api(hwBase() + '/' + tw.id + '/routine', { method: 'POST', body: { action: raction } });
          if (res && res.widget) applyViewToExisting(tw, res.widget);
          cacheState(); notifyDesktopWidget(tw.id); render();
          showToast(raction === 'pause' ? 'Rotina pausada' : 'Rotina retomada');
        } catch (e) {
          if (e && e.unauthorized) return;
          showToast(e && e.network ? 'Mudar a rotina precisa de internet' : (e.message || 'Não foi possível alterar a rotina'));
        }
      })();
      return;
    }
    if (act === 'ask-delete') { store.menuOpen = false; openDeleteConfirm(el.dataset.id); return; }
    if (act === 'close-modal') { closeModal(); return; }
    if (act === 'confirm-action') {
      var cw = widgetById(el.dataset.id); var ck = el.dataset.key; store.modal = null; render();
      if (cw && ck) runWidgetAction(cw, ck, true);
      return;
    }
    if (act === 'open-limit-modal') { store.modal = { type: 'limit', action: 'chat', focusReturn: store.lastActSel || '[data-act="open-limit-modal"]' }; render(); return; }
    if (act === 'delete-widget') {
      var did = el.dataset.id;
      (async function () {
        var dw = widgetById(did);
        var fromLimit = !!(store.modal && store.modal.from === 'limit');
        var onEditor = location.hash.indexOf('#/editor/') === 0;
        var deletingEdited = location.hash.indexOf('#/editor/' + did) === 0;
        var onWidgetPage = location.hash.indexOf('#/widget/') === 0;
        var limAct = store.returnModal && store.returnModal.action;
        var dcv = convForWidget(did);
        if (!navigator.onLine) { showToast('Apagar precisa de internet'); return; }
        try {
          await api(hwBase() + '/' + did, { method: 'DELETE' });
        } catch (e) {
          if (e && e.unauthorized) return;
          if (!(e && e.status === 404)) { showToast(e && e.network ? 'Apagar precisa de internet' : (e.message || 'Não foi possível apagar')); return; }
        }
        try { var ql = queueList().filter(function (it) { return it.widgetId !== did; }); saveQueue(ql); } catch (e2) {}
        forgetDesktopWidget(did);
        store.widgets = store.widgets.filter(function (x) { return x.id !== did; });
        if (store.editor.id === did) { store.editor.id = null; store.editor.draft = null; }
        if (dcv) { dcv.widgetId = null; dcv.msgs.push({ role: 'bot', type: 'text', text: 'Widget “' + (dw ? dw.name : '') + '” apagado. Você pode pedir outro quando quiser.' }); }
        store.modal = null; store.returnModal = null;
        if (onEditor && fromLimit && !deletingEdited) store.focusAfterRender = '[data-act="save"]';
        else if (onWidgetPage || deletingEdited) store.focusAfterRender = '#chat-input';
        else if (fromLimit && limAct === 'chat') store.focusAfterRender = '#chat-input';
        else store.focusAfterRender = '[data-focus-list]';
        cacheState();
        showToast(dw ? 'Widget “' + dw.name + '” apagado · estado e versões removidos' : 'Widget apagado');
        if (deletingEdited || onWidgetPage) { location.hash = '#/chat?c=' + (dcv ? dcv.id : store.chat.active); }
        else render();
      })();
      return;
    }
    if (act === 'toggle-empty') { store.emptyDemo = !store.emptyDemo; render(); return; }
    if (act === 'use-template') { useTemplate(el.dataset.tpl); return; }
    if (act === 'open-conv') { store.chat.active = el.dataset.id; store.panelOpen = true; go('#/chat?c=' + el.dataset.id); return; }
    if (act === 'composer-plus') { store.plusOpen = !store.plusOpen; store.focusAfterRender = store.plusOpen ? '.plusmenu__item' : '#chat-input'; render(); return; }
    if (act === 'composer-mic') {
      var mconv = store.chat.convs[store.chat.active];
      var mw = mconv && mconv.widgetId ? widgetById(mconv.widgetId) : null;
      store.chat.draft = (mconv && mconv.pending) ? 'Android' : sampleEditFor(mw);
      store.focusAfterRender = '#chat-input';
      render(); scrollChatToBottom();
      showToast('Ditado simulado: texto de exemplo preenchido para revisar.');
      return;
    }
    if (act === 'page-mic') {
      var pmw = currentPageWidget(); if (!pmw) return;
      store.pageChange = sampleEditFor(pmw);
      store.focusAfterRender = '#page-change';
      render();
      showToast('Ditado simulado: texto de exemplo preenchido para revisar.');
      return;
    }
    // Android ampliado
    if (act === 'android-size') {
      var asw = widgetById(el.dataset.id); if (!asw) return;
      asw.androidSize = el.dataset.v;
      store.focusAfterRender = '[data-act="android-size"][data-v="' + el.dataset.v + '"]';
      render(); return;
    }
    if (act === 'android-add') {
      var aaw = widgetById(el.dataset.id); if (!aaw) return;
      aaw.androidAdded = true;
      store.focusAfterRender = 'a[href="#/android/' + aaw.id + '"]';
      render(); showToast('Adicionado à Tela de Início (exemplo)'); return;
    }
    if (act === 'android-unadd') {
      var auw = widgetById(el.dataset.id); if (!auw) return;
      auw.androidAdded = false;
      store.focusAfterRender = '[data-act="android-add"][data-id="' + auw.id + '"]';
      render(); return;
    }
    if (act === 'android-handles') { store.android.handles = !store.android.handles; render(); return; }
    if (act === 'android-scroll') {
      var scEl = document.querySelector('.ahome [data-aw-scroll]');
      var note = document.querySelector('[data-android-note]');
      if (!scEl) { if (note) note.textContent = 'Este widget não tem lista rolável no tamanho atual.'; return; }
      var before = scEl.scrollTop; scEl.scrollTop = before + 72;
      if (note) note.textContent = scEl.scrollTop > before ? 'Lista do widget rolada · ' + Math.round(scEl.scrollTop) + ' px' : 'A lista do widget já está no fim.';
      return;
    }
    if (act === 'android-open-sheet') {
      var osw = widgetById(el.dataset.id); if (!osw || osw.tpl !== 'mercado') return;
      store.android.sheetOpen = true; store.android.sheetText = '';
      render();
      var osi = $('#a-sheet-input'); if (osi) { osi.focus({ preventScroll: true }); osi.scrollIntoView({ block: 'center' }); }
      return;
    }
    if (act === 'android-sheet-close') { store.android.sheetOpen = false; store.android.sheetText = ''; render(); return; }
    if (act === 'android-wallpaper' || act === 'android-match') {
      var wpw = widgetById(el.dataset.id); if (!wpw) return;
      var skins = ['paper', 'agent', 'ok', 'ink'];
      if (act === 'android-match') { wpw.wallpaper = ((wpw.wallpaper || 0) + 1) % 4; }
      else { wpw.wallpaper = parseInt(el.dataset.v, 10) || 0; }
      wpw.skin = skins[wpw.wallpaper];
      addHistory(wpw, 'Papel de parede e cor combinados');
      store.focusAfterRender = '[data-act="android-match"]';
      render();
      showToast('Feito — papel de parede e cor do widget combinados.');
      return;
    }
    // iOS guia
    if (act === 'ios-next') { store.ios.step = Math.min(IOS_STEPS.length - 1, (store.ios.step || 0) + 1); render(); return; }
    if (act === 'ios-prev') { store.ios.step = Math.max(0, (store.ios.step || 0) - 1); render(); return; }
    if (act === 'ios-reset') { store.ios.step = 0; render(); return; }
    // Estados
    if (act === 'st-offline-note') { showToast('Modo avião de exemplo: o widget mostra o último salvo e a fila guarda 2 operações.'); return; }
    if (act === 'st-retry') {
      var k = el.dataset.k; store.states[k] = 'loading'; render();
      setTimeout(function () { store.states[k] = 'ok'; if (parseHash().path === '/estados') render(); }, 1100); return;
    }
    if (act === 'st-reset') { store.states[el.dataset.k] = 'idle'; render(); return; }
    if (act === 'st-pause') { store.states.paused = store.states.paused === 'paused' ? 'active' : 'paused'; render(); return; }
    if (act === 'st-load') {
      store.states.loading = 'loading'; render();
      setTimeout(function () { store.states.loading = 'ok'; if (parseHash().path === '/estados') render(); }, 1000); return;
    }
    // Editor visual
    if (act === 'add-block') { addBlock(el.dataset.type); return; }
    if (act === 'select-block') { store.editor.sel = el.dataset.id; render(); return; }
    if (act === 'move-up') { moveBlock(el.dataset.id, -1); return; }
    if (act === 'move-down') { moveBlock(el.dataset.id, 1); return; }
    if (act === 'remove-block') { removeBlock(el.dataset.id); return; }
    if (act === 'set-size') { store.editor.size = el.dataset.v; render(); return; }
    if (act === 'set-ptheme') { store.editor.ptheme = el.dataset.v; render(); return; }
    if (act === 'save') { saveEditor(); return; }
    // Atalhos Android (referência do app)
    if (act === 'shortcut') { startShortcut(el.dataset.flow); return; }
    if (act === 'sc-close') { closeShortcut(); return; }
    if (act === 'sc-cam-continue') { store.shortcuts.etapa = 'cam-permissao'; render(); return; }
    if (act === 'sc-cam-allow') { store.shortcuts.camPerm = 'granted'; store.shortcuts.etapa = 'cam-camera'; render(); return; }
    if (act === 'sc-cam-deny') { store.shortcuts.camPerm = 'denied'; store.shortcuts.etapa = 'cam-negada'; render(); return; }
    if (act === 'sc-capture') {
      var scCap = store.shortcuts;
      scCap.anexo = { tipo: 'camera', nome: 'Foto de exemplo' };
      scCap.texto = 'Analise esta foto.';
      scCap.etapa = 'cam-anexada'; scCap.focusPending = true; render(); return;
    }
    if (act === 'sc-remove-photo') {
      var scRem = store.shortcuts;
      scRem.anexo = null; scRem.texto = ''; scRem.fluxo = 'nova'; scRem.etapa = 'chat'; scRem.focusPending = true; render(); return;
    }
    if (act === 'sc-send') { sendShortcutMessage(); return; }
    if (act === 'sc-open-settings') { store.shortcuts.etapa = 'settings'; render(); return; }
    if (act === 'sc-settings-back') { settingsBack(); return; }
    if (act === 'sc-toggle-perm') {
      var whichPerm = el.dataset.perm; var scPerm = store.shortcuts;
      if (whichPerm === 'cam') scPerm.camPerm = scPerm.camPerm === 'granted' ? 'denied' : 'granted';
      if (whichPerm === 'mic') scPerm.micPerm = scPerm.micPerm === 'granted' ? 'denied' : 'granted';
      store.focusAfterRender = '[data-act="sc-toggle-perm"][data-perm="' + whichPerm + '"]';
      render(); return;
    }
    if (act === 'sc-voz-continue') { store.shortcuts.etapa = 'voz-permissao'; render(); return; }
    if (act === 'sc-mic-allow') { store.shortcuts.micPerm = 'granted'; startVoiceListening(); return; }
    if (act === 'sc-mic-deny') { store.shortcuts.micPerm = 'denied'; store.shortcuts.etapa = 'voz-negada'; render(); return; }
    if (act === 'sc-voice-retry') { startVoiceListening(); return; }
    if (act === 'sc-conta-resolver') { resolveShortcutAccount(); return; }
    if (act === 'sc-toggle-camdisp') {
      var scCam = store.shortcuts;
      scCam.camDisp = !scCam.camDisp; resetShortcutFlow();
      store.focusAfterRender = '[data-act="sc-toggle-camdisp"]';
      render(); return;
    }
    if (act === 'sc-reset') {
      var scRes = store.shortcuts;
      scRes.camPerm = 'first'; scRes.micPerm = 'first'; scRes.camDisp = true; scRes.vozModo = 'ok'; scRes.conta = 'ok';
      resetShortcutFlow(); render(); showToast('Simulador reiniciado · primeiro uso'); return;
    }
  });

  // ---------- formulários ----------
  document.addEventListener('submit', function (e) {
    var f = e.target;
    if (f.matches('[data-chat-form]')) {
      e.preventDefault();
      var inp = f.querySelector('[data-chat-input]');
      var val = inp ? inp.value : store.chat.draft;
      sendChat(store.chat.active, val);
      return;
    }
    if (f.matches('[data-page-form]')) {
      e.preventDefault();
      var pinp = f.querySelector('[data-page-input]');
      submitPageChange(currentPageWidget(), pinp ? pinp.value : store.pageChange);
      return;
    }
    if (f.matches('[data-typing-form]')) {
      e.preventDefault();
      var tw = widgetById(f.dataset.id); var tinp = f.querySelector('#typing-input');
      if (!tw || !tinp) return;
      var added = addMarketItems(tw, tinp.value);
      syncFromTop(tw);
      queueOps(tw, [{ path: 'items', op: 'set', value: deep(tw.items || []) }]);
      store.modal = null;
      store.focusAfterRender = '[data-w-act="m-add"][data-w-id="' + tw.id + '"]';
      render();
      if (added.length) showToast('Itens adicionados: ' + added.map(function (a) { return a.t + ' (' + a.aisle + ')'; }).join(', '));
      return;
    }
    if (f.matches('[data-android-sheet]')) {
      e.preventDefault();
      var aw = currentPageWidget(); var ainp = f.querySelector('[data-android-input]');
      if (!aw) return;
      var added2 = addMarketItems(aw, (ainp && ainp.value) || store.android.sheetText);
      syncFromTop(aw);
      queueOps(aw, [{ path: 'items', op: 'set', value: deep(aw.items || []) }]);
      store.android.sheetOpen = false; store.android.sheetText = '';
      render();
      if (added2.length) showToast('Itens adicionados: ' + added2.map(function (a) { return a.t + ' (' + a.aisle + ')'; }).join(', '));
      return;
    }
  });

  // ---------- inputs ----------
  document.addEventListener('input', function (e) {
    var t = e.target;
    if (t.matches('[data-chat-input]')) {
      store.chat.draft = t.value;
      var sb = document.querySelector('[data-chat-send]');
      if (sb) sb.disabled = !t.value.trim();
      autoSizeChatInput(t);
      return;
    }
    if (t.matches('[data-page-input]')) {
      store.pageChange = t.value;
      var ps = document.querySelector('[data-page-send]');
      if (ps) ps.disabled = !t.value.trim();
      return;
    }
    if (t.matches('[data-android-input]')) { store.android.sheetText = t.value; return; }
    if (t.dataset && t.dataset.scInput === 'msg') {
      store.shortcuts.texto = t.value;
      var scSend = $('[data-sc-send]');
      if (scSend) scSend.disabled = !t.value.trim();
      return;
    }
    if (t.dataset && t.dataset.prop === 'name' && store.editor.draft) {
      store.editor.draft.name = t.value;
      if (store.editor.error && t.value.trim()) {
        store.editor.error = '';
        var err = $('#f-name-err');
        if (err) { err.className = 'field__help'; err.id = ''; err.textContent = 'Aparece na lista e na página do widget.'; t.classList.remove('inp--err'); t.removeAttribute('aria-invalid'); t.removeAttribute('aria-describedby'); }
      }
      store.editor.dirty = true;
      updatePreview();
      return;
    }
    if (t.dataset && t.dataset.bprop && store.editor.draft) {
      var sel = store.editor.draft.blocks.filter(function (b) { return b.id === store.editor.sel; })[0];
      if (!sel) return;
      var p = t.dataset.bprop;
      if (p === 'value') sel.value = t.value === '' ? 0 : Number(t.value);
      else sel[p] = t.value;
      store.editor.dirty = true;
      updatePreview();
    }
  });

  document.addEventListener('change', function (e) {
    var t = e.target;
    if (t.dataset && t.dataset.scSim) {
      var sk = t.dataset.scSim;
      if (sk === 'camPerm' || sk === 'micPerm' || sk === 'vozModo' || sk === 'conta') store.shortcuts[sk] = t.value;
      resetShortcutFlow();
      store.focusAfterRender = '#sim-' + sk;
      render();
      return;
    }
    if (t.dataset && t.dataset.prop === 'name') { return; }
    if (t.tagName !== 'SELECT') return;
    if (t.dataset && t.dataset.bprop && store.editor.draft) {
      var sel = store.editor.draft.blocks.filter(function (b) { return b.id === store.editor.sel; })[0];
      if (!sel) return;
      var p = t.dataset.bprop;
      var v = t.value;
      if (p === 'measure') {
        if (v === '__checks') {
          delete sel.key;
          sel.bindChecks = store.editor.draft.stateFields.filter(function (x) { return x.kind === 'bool'; }).map(function (x) { return x.key; });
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
  var dragId = null;
  document.addEventListener('dragstart', function (e) {
    var li = e.target.closest ? e.target.closest('.blk') : null;
    if (!li) return;
    dragId = li.dataset.block;
    li.classList.add('is-drag');
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dragId); } catch (err) {}
  });
  document.addEventListener('dragover', function (e) {
    if (!dragId) return;
    var li = e.target.closest ? e.target.closest('.blk') : null;
    if (!li) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch (err) {}
    $$('.blk').forEach(function (x) { x.classList.remove('drop-before', 'drop-after'); });
    var r = li.getBoundingClientRect();
    li.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
  });
  document.addEventListener('drop', function (e) {
    if (!dragId) return;
    var li = e.target.closest ? e.target.closest('.blk') : null;
    if (!li) return;
    e.preventDefault();
    var r = li.getBoundingClientRect();
    var after = e.clientY >= r.top + r.height / 2;
    var target = li.dataset.block;
    var dragged = dragId;
    dragId = null;
    moveBlockTo(dragged, target, after);
  });
  document.addEventListener('dragend', function () {
    dragId = null;
    $$('.blk').forEach(function (x) { x.classList.remove('is-drag', 'drop-before', 'drop-after'); });
  });

  // ---------- teclado ----------
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && e.target && e.target.matches && e.target.matches('[data-chat-input]')) {
      e.preventDefault();
      var cf = e.target.closest('form');
      if (cf) cf.requestSubmit();
      return;
    }
    if (e.key === 'Enter' && e.target && e.target.matches && e.target.matches('[data-page-input]')) {
      e.preventDefault();
      var pf = e.target.closest('form');
      if (pf) pf.requestSubmit();
      return;
    }
    if (e.key === 'Escape') {
      if (store.modal) { e.preventDefault(); closeModal(); return; }
      var sheet = $('.sheet[role="dialog"]');
      if (sheet && parseHash().path === '/permitir') { e.preventDefault(); closePermit(); return; }
      if (store.menuOpen) { e.preventDefault(); closeMenuDom(); store.focusAfterRender = '[data-act="toggle-menu"]'; focusSelector('[data-act="toggle-menu"]'); return; }
      if (store.plusOpen) { e.preventDefault(); closePlusDom(); var cp = $('[data-act="composer-plus"]'); if (cp) cp.focus({ preventScroll: true }); return; }
      if (store.drawerOpen) { e.preventDefault(); store.drawerOpen = false; render(); return; }
    }
    if (e.key === 'Tab') {
      var dlg = $('.modal[role="dialog"], .sheet[role="dialog"]');
      if (!dlg) return;
      var f = $$('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', dlg).filter(function (el) { return el.getClientRects().length > 0; });
      if (!f.length) { e.preventDefault(); dlg.focus({ preventScroll: true }); return; }
      var first = f[0], last = f[f.length - 1], ae = document.activeElement;
      if (!dlg.contains(ae)) { e.preventDefault(); first.focus({ preventScroll: true }); return; }
      if (ae === dlg) { e.preventDefault(); (e.shiftKey ? last : first).focus({ preventScroll: true }); return; }
      if (e.shiftKey && ae === first) { e.preventDefault(); last.focus({ preventScroll: true }); }
      else if (!e.shiftKey && ae === last) { e.preventDefault(); first.focus({ preventScroll: true }); }
    }
  });

  window.addEventListener('hashchange', function () {
    var prev = store.lastHash || '#/chat';
    var next = location.hash || '#/chat';
    var prevPath = (prev.replace(/^#/, '').split('?')[0]) || '/';
    var nextPath = (next.replace(/^#/, '').split('?')[0]) || '/';
    if (prevPath === '/atalhos' && nextPath !== '/atalhos' && store.shortcuts.fluxo) resetShortcutFlow();
    if (next.indexOf('#/permitir') === 0 && prev.indexOf('#/permitir') !== 0) store.permitReturn = prev;
    if (nextPath === '/chat') {
      store.panelOpen = store.suppressPanelOpen ? false : true;
      store.suppressPanelOpen = false;
    }
    if (nextPath.indexOf('/widget/') === 0) { store.panelOpen = true; store.suppressPanelOpen = false; }
    store.lastHash = next;
    var toastEl = $('#toast'); if (toastEl) toastEl.classList.remove('is-on');
    store.modal = null; store.returnModal = null; store.menuOpen = false; store.plusOpen = false; store.drawerOpen = false;
    store.pageChange = '';
    if (nextPath.indexOf('/android/') === 0) { store.android.handles = false; store.android.sheetOpen = false; store.android.sheetText = ''; }
    if (nextPath.indexOf('/ios/') === 0 && prevPath !== nextPath) store.ios.step = 0;
    var scrollFlow = store.scrollToShortcut;
    render();
    if (scrollFlow) scrollShortcutIntoView(); else if (!store.scrollChat) window.scrollTo(0, 0);
    var ae = document.activeElement;
    if (!ae || ae === document.body) {
      var main = $('#main');
      if (main && !store.scrollChat) main.focus({ preventScroll: true });
    }
  });

  window.addEventListener('message', function (e) {
    if (!e || !e.data || e.data.__dougbotDesktop !== true || e.data.type !== 'home-widgets-changed') return;
    refreshDesktopWidgets();
    if (HW.booted && navigator.onLine && !HW.sessionExpired && !HW.flagOff) reconcileFromServer(true);
  });

  HW.desktop = desktopBridge();
  bootFromServer();
})();
