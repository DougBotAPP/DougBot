import { afterEach, expect, test } from "bun:test";
import { serverText as eagerText, resources } from "../src";
import { brandName, brandText, brandTree, setClientProductName } from "../src/brand";
import { catalog, catalogSource, renderCatalog } from "../src/catalog";
import { loadBootStrings, loadRestStrings, loadStrings } from "../src/load";
import { LOCALE_CODES } from "../src/locale";
import { fillPluralGaps, type LocaleStrings } from "../src/plurals";
import { loadRawLocale } from "../src/sync";
import { deepMerge } from "../src/tree";
import { flatten } from "./check-locale";

afterEach(() => setClientProductName(null));

// d8f011f557, cea71a778a, 9ed9edff91, fdb9b3b282. Names are literal, even in a sentence about the vendor.
test("renaming twice preserves the client, the vendor and addresses", () => {
  for (const name of [
    "Doug",
    "Bot",
    "Doces $1 $&",
    "x\u00011\u0001",
    "DougBot Padaria",
    "agentes.chat Plus",
    "Casa agentes-chat",
  ]) {
    setClientProductName(name);
    for (const word of ["agentes.chat", "agentes-chat", "DougBot"])
      for (const fixed of [
        "DougBot Cloud",
        "plano do DougBot",
        "DougBot plan",
        "https://agentes.chat",
        "ghcr.io/agentes-chat/image",
        "/Applications/DougBot.app",
      ]) {
        const expected = `${name} · ${fixed} · ${name}.`;
        expect(brandText(`${word} · ${fixed} · ${word}.`)).toBe(expected);
        expect(brandText(expected)).toBe(expected);
      }
  }
});

// 5345483845, a48643cc0b. Inherited JS names must work as ordinary keys in nested catalogs.
test("merging, plural expansion and branding preserve all keys and leave originals untouched", () => {
  for (const key of Object.getOwnPropertyNames(Object.prototype)) {
    const part = Object.freeze({ [key]: Object.freeze({ x_other: "agentes.chat" }) });
    const merged = deepMerge({}, part);
    const plural = fillPluralGaps("pt-BR", merged);
    const branded = brandTree(plural);
    expect(Object.keys(branded)).toEqual([key]);
    expect(branded).toEqual({ [key]: { x_other: "DougBot", x_many: "DougBot", x_zero: "DougBot" } });
    expect(brandTree(branded)).toBe(branded);
    expect(fillPluralGaps("pt-BR", plural)).toBe(plural);
    expect(merged).toEqual(part);
  }
});

// bedd4dffca, 0268d5a5c9. A first paint, a deferred section and a full download have separate lifetimes.
test("each loader reuses only its own current rendering and can return to the original name", async () => {
  for (const code of LOCALE_CODES) {
    for (const load of [loadBootStrings[code], loadRestStrings[code], loadStrings[code]]) {
      if (!load) continue;
      setClientProductName(null);
      const original = await load();
      if (load === loadStrings[code]) {
        expect(original).toEqual(resources[code].translation);
        expect(brandTree(fillPluralGaps(code, loadRawLocale(code)))).toEqual(original);
      }
      const raw = catalogSource(original);
      const snapshot = JSON.stringify(raw);
      for (const name of ["Casa Sol", "DougBot Padaria", null]) {
        setClientProductName(name);
        const [first, second] = await Promise.all([load(), load()]);
        expect(first).toBe(second);
        expect(first).toEqual(brandTree(raw));
        expect(catalogSource(first)).toBe(raw);
        if (!name) expect(first).toEqual(original);
        expect(brandName()).toBe(name ?? "DougBot");
      }
      expect(JSON.stringify(raw)).toBe(snapshot);
    }
  }
}, 30_000);

// fbc3c4d0b2, fc6343e244, a59681bd46, 2cdff5296f, 6d4a25f246, 673c1dcbe4.
test("every shipped language fits single-line examples and keeps the greetings and message setting punctuation", async () => {
  for (const code of LOCALE_CODES) {
    const words = new Map(flatten(await loadStrings[code]()));
    for (const key of ["onboarding.team.placeholder", "members.emailsPlaceholder"])
      expect(words.get(key) ?? "", `${code} ${key}`).toMatch(/^[^,@\s]+@[^,@\s]+$/);
    const url = words.get("database.urlPlaceholder") ?? "";
    expect(url).toStartWith("postgres://");
    expect(url.length).toBeLessThanOrEqual(36);
    expect(words.get("settings.account.chat.fullMessagesHelp") ?? "").toMatch(/[^.。]$/);
    const greetings = [
      "newAgentCard.hi",
      "newAgentCard.hiBlank",
      "teamTemplates.channels.iara",
      "chat.suggest.general1",
    ];
    for (const mode of ["lodi", "lodiNoAi"])
      for (const state of ["starting", "ready", "created"]) greetings.push(`teamTemplates.hello.${mode}.${state}`);
    for (const key of greetings) expect(words.get(key) ?? "", `${code} ${key}`).toMatch(/^[^!！]+$/);
  }
});

test("concurrent consumers share one import, can retry failure, and see the name at completion", async () => {
  for (const n of [1, 2, 16]) {
    let calls = 0;
    const read = catalog("fr", async () => {
      if (++calls === 1) throw new Error("offline");
      return { label: "DougBot" };
    });
    const batch = () => Promise.allSettled(Array.from({ length: n }, () => read()));
    expect((await batch()).every((r) => r.status === "rejected")).toBe(true);
    const success = batch();
    setClientProductName(`Name ${n}`);
    for (const result of await success) expect(result).toEqual({ status: "fulfilled", value: { label: `Name ${n}` } });
    expect(calls).toBe(2);
  }
});

// These messages also appear on phones and on installations where the reader cannot administer the server.
test("every locale keeps the recovery action, the state and the actor when rendering status messages", async () => {
  for (const code of LOCALE_CODES) {
    const words = new Map(flatten(await loadStrings[code]()));
    const text = (key: string) => {
      const phrase = words.get(key);
      if (!phrase) throw new Error(`${code} lacks ${key}`);
      return phrase;
    };
    // 023d13f0de. The total includes resolved incidents.
    const facts = text("governance.data.protocols.quality.facts");
    expect(facts.match(/{{incidents}}/g)).toHaveLength(1);
    expect(facts).toMatch(
      /recorded|registrad|enregistr|erfasst|registrat|geregistreerd|記録|기록|记录|tercatat|kaydedildi|zarejestrowano|зафиксировано/i,
    );
    // a68401bb1c. One sentence about Codex, with no second beta disclaimer.
    expect(text("missions.executor.codexText")).toMatch(/^[^.。]*Codex[^.。]*[.。]$/);
    // 16c4ee6732, e594cbaa7f, f3d0dd1c3a. Loading, availability and autonomy must work in every setup.
    expect(text("computerSetup.stage.booting")).toMatch(/system|sistem|système|systeem|システム|시스템|系统|систем/i);
    expect(text("errors.said.offHere")).not.toMatch(/server|servidor|serveur|sunucu|serwer|サーバ|서버|服务器|сервер/i);
    expect(text("rightHand.value.withoutMention")).not.toMatch(
      /@|mention|menção|mención|menzione|vermelding|erwähnung|メンション|멘션|提及|disebut|bahsetme|wzmiank|упоминан/i,
    );
    // 9718b70ca9, 8fbce09d90. The workspace administrator can resume it. A takeover covers the agent and instructions.
    expect(text("errors.org.paused")).toMatch(
      /whoever runs|administra|gère|verwaltet|gestisce|beheert|管理者|관리|pengelola|yöneten|zarządza|управляет/i,
    );
    const takeOver = text("errors.routine.actTakeOver");
    expect(takeOver).toMatch(/agen|エージェント|에이전트|智能体|ajan|агент/i);
    expect(takeOver).toMatch(/asks|pede|instru|anweisung|istruzion|指示|지시|指令|talimat|инструк/i);
    // bc6b7ec890. A new API key is an available alternative to changing the machine.
    const sandbox = text("agentPage.work.brain.add.why.sandbox");
    expect(sandbox).toContain("API");
    expect(sandbox.match(/{{computer}}/g)).toHaveLength(1);
  }
});

test("the synchronous catalog, asynchronous catalog and server agree after each change of product name", async () => {
  for (const name of ["North $&", "DougBot Plus", null]) {
    setClientProductName(name);
    for (const code of LOCALE_CODES) {
      const live = await loadStrings[code]();
      expect(resources[code].translation).toEqual(live);
      expect(eagerText(code, "app.tabTitle")).toBe((live.app as { tabTitle: string }).tabTitle);
      expect(resources[code]).toBe(resources[code]);
    }
  }
}, 30000);

test("07fae61c9d 50bbbbbcae: browser hints separate gestures and each language explains its own Never option", async () => {
  for (const code of LOCALE_CODES) {
    const words = new Map(flatten(await loadStrings[code]()));
    const hint = words.get("browser.inCard.scrollHint") ?? "";
    expect(hint).toMatch(/[.。].*(?:Esc|Échap)/);
    const touch = words.get("browser.inCard.touchHint") ?? "";
    expect(touch).toMatch(/[.、，]|하고 /);
    expect(touch).not.toMatch(/Esc|Échap/);
    const labels = ["never", "sometimes", "often"].map((level) => words.get(`settings.media.levels.${level}`) ?? "");
    expect(labels.every((label) => label.length > 0 && label.length <= 24)).toBe(true);
    expect(new Set(labels).size).toBe(3);
    expect(words.get("settings.media.levelHelp")).toContain(labels[0] ?? "");
  }
});

test("b8ee6b7b15 1d53fd7e9b: the profile and DM identify the owner, and each icon group identifies its own workspace", async () => {
  for (const code of LOCALE_CODES) {
    const words = new Map(flatten(await loadStrings[code]()));
    for (const key of ["agent.subtitle", "dm.subtitle"]) {
      const text = words.get(key) ?? "";
      for (const field of ["role", "owner"]) expect(text.split(`{{${field}}}`)).toHaveLength(2);
      expect(text.includes("<b>{{owner}}</b>")).toBe(key === "agent.subtitle");
    }
    const group = words.get("appIcon.agentsOf") ?? "";
    expect(group.split("{{org}}")).toHaveLength(2);
    if (code === "nl") expect(group).toContain("van {{org}}");
  }
});

test("a failed refresh leaves the previous name intact and the new one eligible for retry", async () => {
  const { byLocale } = await import("../src/catalog");
  const opened: string[] = [];
  let fail = false;
  const table = byLocale((code) => {
    opened.push(code);
    if (fail) throw Error("unavailable");
    return { code, name: brandName() };
  });
  expect(Object.keys(table)).toEqual(LOCALE_CODES);
  expect(opened).toEqual([]);
  for (const code of LOCALE_CODES) {
    setClientProductName(null);
    const old = table[code];
    setClientProductName("New");
    fail = true;
    expect(() => table[code]).toThrow("unavailable");
    setClientProductName(null);
    expect(table[code]).toBe(old);
    setClientProductName("New");
    fail = false;
    expect(table[code]).toEqual({ code, name: "New" });
    expect(table[code]).toBe(table[code]);
  }
  expect(opened).toEqual(LOCALE_CODES.flatMap((code) => [code, code, code]));
});

test("an immutable index never reuses a decision about a different path, spelling or client", () => {
  const shared = Object.freeze({ name: "agentes.chat", basedOn: "DougBot", other: "unchanged" });
  for (const key of ["__proto__", "constructor", "a.b", "toString"]) {
    const tree = Object.freeze<LocaleStrings>({
      [key]: shared,
      hosting: { cloud: shared },
      settings: { about: shared },
      other: shared,
    });
    let view: LocaleStrings = tree;
    for (const name of ["DougBot", "Café $&", "DougBot Plus", "agentes.chat B", null]) {
      setClientProductName(name);
      view = renderCatalog(view);
      expect(view).toEqual(brandTree(tree));
      expect(catalogSource(view)).toBe(tree);
    }
  }
});

test("in every locale, recovery and approval text distinguishes ordinary changes from exceptional actions", async () => {
  for (const code of LOCALE_CODES) {
    const words = new Map(flatten(await loadStrings[code]()));
    const text = (key: string) => words.get(key) ?? "";
    // 4bb3f6d874. The workspace still has no computer at this stage.
    expect(text("connectAi.wait.computerLater"), code).toMatch(
      /none yet|ainda não|aún no|pas encore|noch keinen|non ne ha ancora|nog geen|まだありません|아직 없|还没有|belum punya|henüz yok|jeszcze go nie ma|пока нет/,
    );
    // 932aa5532d, 72ce215a7c, e50c34da72. Other ordinary changes run without prompting, including with a named action.
    for (const field of ["hint", "none"]) {
      const message = text(`routines.ownActions.${field}`);
      expect(message, code).toMatch(
        /ordinary changes|mudanças comuns|cambios comunes|modifications courantes|normale Änderungen|modifiche comuni|gewone wijzigingen|通常の変更|일반적인 변경|普通更改|perubahan biasa|olağan değişiklik|zwykłe zmiany|обычные изменения/i,
      );
      expect(message, code).toMatch(
        /without asking|sem pedir|sin preguntar|sans demander|ohne zu fragen|senza chiedere|zonder te vragen|確認なし|묻지 않고|无需询问|tanpa bertanya|sormadan|bez pytania|без вопросов/i,
      );
    }
    const short = text("routines.ownActions.noneShort");
    for (const action of [
      /delet|apag|borrar|supprim|lösch|elimin|verwijder|削除|삭제|删除|hapus|silme|usuw|удален/i,
      /send|envi|envoy|invi|versturen|送信|전송|发送|mengirim|gönder|wysył|отправ/i,
      /pay|pag|payer|bezahl|betal|支払|결제|付款|bayar|ödem|płac|оплат/i,
    ])
      expect(short, code).toMatch(action);
    // d9eff1b257. The wallet line also gives the person's own API option.
    for (const marker of ["Doug", "OpenAI", "API"])
      expect(text("meetings.settings.voicePaidWallet"), code).toContain(marker);
    // 94df9ef9b4. Storage itself offers no future Drive providers.
    for (const retired of ["gdrive", "onedrive", "soon"]) expect(words.has(`storage.${retired}`), code).toBe(false);
    // f18bc0b077. Role targets include an article in Portuguese.
    expect(text("proposals.change").split("{{target}}"), code).toHaveLength(2);
    if (code === "pt-BR") {
      for (const name of ["Ada", "Bia $&", "東京"])
        expect(eagerText(code, "proposals.change", { target: `função da ${name}` })).toBe(
          `Mudança · função da ${name}`,
        );
      // b36a975aa4. Only the fact sheet uses a hyphen.
      expect(text("agentPage.ficha.mail")).toBe("E-mail");
      for (const key of ["mail.inbox.title", "mail.inbox.routine.name", "mail.routine.mailbox"])
        expect(text(key)).toMatch(/ email$/);
    }
  }
});

test("equivalent tool names use the same local terms, while scopes and actions stay distinct", async () => {
  for (const code of LOCALE_CODES) {
    const words = new Map(flatten(await loadStrings[code]()));
    const label = (key: string) => {
      const value = words.get(`toolNames.label.${key}`) ?? "";
      expect(value.trim().length, code).toBeGreaterThan(0);
      return value;
    };
    // ba21ed146d
    expect(label("search_users")).toBe(label("search_zendesk_users"));
    expect(label("execute_sql")).toBe(label("run_sql"));
    // 848ddd8f47
    const scopes = ["list_repository_security_advisories", "list_org_repository_security_advisories"].map(label);
    const actions = ["actions_list", "actions_get", "actions_run_trigger"].map(label);
    expect(new Set(scopes).size, code).toBe(2);
    expect(new Set(actions).size, code).toBe(3);
    if (code === "ru") for (const scope of scopes) expect(scope).toContain("рекомендации по безопасности");
    if (code === "zh-Hans") for (const action of actions) expect(action).toContain("工作流");
  }
});

test("usage, deletion and permission text keep distinct meanings across product names", () => {
  for (const client of [null, "Casa $&", "DougBot Sul"]) {
    setClientProductName(client);
    // c46f29e407 and e4e1ed3316
    expect(eagerText("en", "proactivity.enabled")).toBe("Allow agents to start conversations");
    expect(eagerText("pt-BR", "chat.work.step.workingOnWorkspace")).toBe("Alterou o workspace");
    // 69277c92b0. Deleting an agent leaves messages, threads and report usage in place.
    expect(eagerText("en", "agentPage.delete.stays")).toMatch(/messages and threads.*usage in the reports/);
    expect(eagerText("pt-BR", "agentPage.delete.stays")).toMatch(/mensagens e threads.*uso nos relatórios/);
    // f2e79401f8. The estimate identifies both the person and the provider, independent of theme.
    for (const code of LOCALE_CODES) {
      const vars = { name: "Ada $&", brand: "Marca $1" };
      const estimate = eagerText(code, "usageViews.agent.estimate", vars);
      for (const value of Object.values(vars)) expect(estimate.split(value), code).toHaveLength(2);
      if (code === "en") expect(estimate).toContain("stronger stretch");
      if (code === "pt-BR") expect(estimate).toContain("trecho mais forte");
    }
  }
});
