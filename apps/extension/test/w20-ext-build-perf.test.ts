import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { localNetworkHost, serverCandidates, serverOrigin, siteMessage, TAG } from "../src/protocol";
import { taskTitle } from "../src/task-title";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

/** Reference implementation mirroring the original regex table for parity verification. */
const REF_NOUNS: [RegExp, string, "pt" | "en"][] = [
  [/^test(a|e|ar|ando)?$/i, "Teste", "pt"],
  [/^verific(a|ar|que)$/i, "Verificação", "pt"],
  [/^confer(e|ir)$/i, "Conferência", "pt"],
  [/^corrig(e|ir)|^consert(a|ar|e)$|^arrum(a|ar|e)$/i, "Correção", "pt"],
  [/^cri(a|ar|e)$/i, "Criação", "pt"],
  [/^analis(a|ar|e)$/i, "Análise", "pt"],
  [/^pesquis(a|ar|e)$|^procur(a|ar|e)$|^busc(a|ar|que)$/i, "Pesquisa", "pt"],
  [/^preench(e|er|a)$/i, "Preenchimento", "pt"],
  [/^compar(a|ar|e)$/i, "Comparação", "pt"],
  [/^resum(e|ir|a)$/i, "Resumo", "pt"],
  [/^l(ê|e|er|eia)$/i, "Leitura", "pt"],
  [/^revis(a|ar|e)$|^revej?a$/i, "Revisão", "pt"],
  [/^extra(i|ir|ia)$/i, "Extração", "pt"],
  [/^cadastr(a|ar|e)$/i, "Cadastro", "pt"],
  [/^atualiz(a|ar|e)$/i, "Atualização", "pt"],
  [/^tradu(z|zir|za)$/i, "Tradução", "pt"],
  [/^escrev(e|er|a)$/i, "Texto", "pt"],
  [/^audit(a|ar|e)$/i, "Auditoria", "pt"],
  [/^test$/i, "Test", "en"],
  [/^check$/i, "Check", "en"],
  [/^fix$/i, "Fix", "en"],
  [/^find|^search|^look$/i, "Search", "en"],
  [/^fill$/i, "Filling", "en"],
  [/^compare$/i, "Comparison", "en"],
  [/^summari[sz]e$/i, "Summary", "en"],
  [/^review$/i, "Review", "en"],
  [/^read$/i, "Reading", "en"],
];

const REF_POLITE =
  /^(?:(?:ei|oi|hey|hi|doug|por favor|please|pf|pfv|agora|now|então|so|ok)[\s,!:]+|(?:você |vc |tu )?(?:pode|poderia|consegue|conseguiria|could|can|would) (?:you )?(?:me )?|(?:eu )?(?:quero|queria|preciso|gostaria) (?:que (?:você |vc )?)?|i (?:want|need) (?:you )?(?:to )?)/i;

const REF_OF: Record<string, string> = { o: "do", a: "da", os: "dos", as: "das" };

function referenceTaskTitle(
  request: string,
  opts: { host?: string | null; qa?: boolean; lang?: "pt" | "en" } = {},
): string {
  let words = request.split("\n").find((line) => line.trim()) ?? "";
  words = words
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.!?…]+$/, "");
  for (let i = 0; i < 4; i++) {
    const next = words.replace(REF_POLITE, "");
    if (next === words) break;
    words = next.trim();
  }
  let title = words;
  const m = /^(\S+)\s+(.*)$/.exec(words);
  const verb = m?.[1] ?? "";
  const lang = opts.lang ?? "pt";
  const found = m
    ? (REF_NOUNS.find(([re, , l]) => l === lang && re.test(verb)) ?? REF_NOUNS.find(([re]) => re.test(verb)))
    : undefined;
  if (m && found) {
    const [, noun, nounLang] = found;
    const rest = m[2] ?? "";
    const art = /^(o|a|os|as)\s+(.*)$/i.exec(rest);
    title =
      nounLang === "en"
        ? `${noun} of ${rest}`
        : art
          ? `${noun} ${REF_OF[(art[1] ?? "").toLowerCase()]} ${art[2]}`
          : `${noun} de ${rest}`;
  } else if (opts.qa && words) {
    title = `${opts.lang === "en" ? "Test" : "Teste"}: ${words}`;
  }
  title = title ? title[0]?.toLocaleUpperCase() + title.slice(1) : "";
  if (title.length > 60) title = `${title.slice(0, 60).replace(/\s+\S*$/, "")}…`;
  const host = opts.host?.replace(/^www\./, "");
  return title && host && !title.toLowerCase().includes(host.toLowerCase()) ? `${title} · ${host}` : title;
}

describe("taskTitle parity and edge cases", () => {
  const corpus: [string, { host?: string | null; qa?: boolean; lang?: "pt" | "en" }][] = [
    ["", {}],
    ["   \n\t\n  ", { host: "dougbot.app" }],
    ["\n\n  testa o dropdown de duração\nsegunda linha ignorada", { host: "www.zimstudio.app" }],
    ["test o checkout", { lang: "pt" }],
    ["test the checkout", { lang: "en" }],
    ["compare os dois planos", { lang: "pt" }],
    ["compare both plans", { lang: "en" }],
    ["review the pull request", { lang: "pt" }],
    ["analisar o log de erros", { lang: "en" }],
    ["CORRIGEM os bugs da fila", { lang: "pt" }],
    ["corrigirem a tabela", { lang: "pt" }],
    ["conserte o link", { lang: "pt" }],
    ["arrume a margem", { lang: "pt" }],
    ["LÊ o contrato inteiro", { lang: "pt" }],
    ["leia as notas", { lang: "pt" }],
    ["reveja o texto", { lang: "pt" }],
    ["revea o rascunho", { lang: "pt" }],
    ["extraia os dados", { lang: "pt" }],
    ["cadastre o cliente", { lang: "pt" }],
    ["atualize o preço", { lang: "pt" }],
    ["traduza o email", { lang: "pt" }],
    ["escreva uma resposta", { lang: "pt" }],
    ["audite as permissões", { lang: "pt" }],
    ["confere a fatura", { lang: "pt" }],
    ["crie um resumo", { lang: "pt" }],
    ["busque as vagas", { lang: "pt" }],
    ["procure o recibo", { lang: "pt" }],
    ["finding all broken links", { lang: "en" }],
    ["searching for pricing", { lang: "en" }],
    ["look at the header", { lang: "en" }],
    ["summarise the report", { lang: "en" }],
    ["summarize the report", { lang: "en" }],
    ["fill the signup form", { lang: "en" }],
    ["fix the login button", { lang: "en" }],
    ["read the docs", { lang: "en" }],
    ["oi doug, por favor, você pode verificar a página de preços?!…", { host: "dougbot.app" }],
    ["hey please can you check the form at dougbot.app", { host: "www.dougbot.app", lang: "en" }],
    ["testa", { qa: true, lang: "pt" }],
    ["test", { qa: true, lang: "en" }],
    ["testa !", { lang: "pt" }],
    ["o fluxo de login", { qa: true, lang: "pt" }],
    ["the login flow", { qa: true, lang: "en" }],
    ["verifica A lista", { lang: "pt" }],
    ["verifica OS itens", { lang: "pt" }],
    ["verifica AS faturas", { lang: "pt" }],
    [`testa ${"palavra ".repeat(20)}`, { host: "site.test" }],
  ];

  test("matches the reference implementation across all PT/EN/edge-case prompts", () => {
    for (const [prompt, opts] of corpus) {
      expect(taskTitle(prompt, opts)).toBe(referenceTaskTitle(prompt, opts));
    }
  });

  test("handles multi-line prompts without breaking on trailing lines", () => {
    expect(taskTitle("\n   \n\tpor favor, verifica os preços\nlinha 2\nlinha 3", { host: "www.example.com" })).toBe(
      "Verificação dos preços · example.com",
    );
  });
});

describe("protocol hot-path edge cases", () => {
  test("siteMessage validates tab-call id length and hex charset", () => {
    const valid = "550e8400-e29b-41d4-a716-446655440000";
    const upper = "550E8400-E29B-41D4-A716-446655440000";
    expect(siteMessage({ [TAG]: 1, type: "tab-call", id: valid, call: { op: "read" } })).toEqual({
      type: "tab-call",
      id: valid,
      call: { op: "read" },
    });
    expect(siteMessage({ [TAG]: 1, type: "tab-call", id: upper, call: null })).toEqual({
      type: "tab-call",
      id: upper,
      call: null,
    });
    expect(siteMessage({ [TAG]: 1, type: "tab-call", id: valid.slice(0, 35), call: {} })).toBeNull();
    expect(siteMessage({ [TAG]: 1, type: "tab-call", id: `${valid}0`, call: {} })).toBeNull();
    expect(
      siteMessage({ [TAG]: 1, type: "tab-call", id: "550e8400-e29b-41d4-a716-44665544000g", call: {} }),
    ).toBeNull();
    expect(siteMessage({ [TAG]: 1, type: "tab-link?" })).toEqual({ type: "tab-link?" });
  });

  test("localNetworkHost checks brackets, suffixes, and RFC1918/CGNAT ranges", () => {
    for (const host of [
      "LOCALHOST",
      "[::1]",
      "::1",
      "box.local",
      "printer.lan",
      "api.internal",
      "router.home.arpa",
      "10.255.255.255",
      "127.0.0.2",
      "192.168.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "100.64.0.1",
      "100.127.255.254",
      "intranet",
    ]) {
      expect(localNetworkHost(host)).toBe(true);
    }
    for (const host of [
      "dougbot.app",
      "local.com",
      "mylan.org",
      "172.15.255.255",
      "172.32.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "192.169.0.1",
      "[2001:db8::1]",
    ]) {
      expect(localNetworkHost(host)).toBe(false);
    }
  });

  test("serverCandidates preserves WHATWG URL default-port normalization for port 80 and 443", () => {
    expect(serverCandidates("192.168.0.10:80")).toEqual(["http://192.168.0.10", "https://192.168.0.10:80"]);
    expect(serverCandidates("192.168.0.10:443")).toEqual(["http://192.168.0.10", "https://192.168.0.10"]);
    expect(serverCandidates("[::1]:80")).toEqual(["http://[::1]", "https://[::1]:80"]);
    expect(serverCandidates("[::1]:3000")).toEqual(["http://[::1]:3000", "https://[::1]:3000"]);
    expect(serverCandidates("LOCALHOST")).toEqual(["http://localhost", "https://localhost"]);
    expect(serverCandidates("LOCALHOST:3000")).toEqual(["http://localhost:3000", "https://localhost:3000"]);
    expect(serverOrigin("192.168.0.10:80")).toBe("http://192.168.0.10");
  });
});

describe("extension HTML color-scheme and font preloads", () => {
  const htmlFiles = ["panel.html", "options.html", "onboarding.html", "mic.html"];
  const expectedFonts = ["fonts/inter-latin-wght-normal.woff2", "fonts/manrope-latin-wght-normal.woff2"];
  const fontSources: Record<string, string> = {
    "fonts/inter-latin-wght-normal.woff2":
      "apps/extension/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
    "fonts/manrope-latin-wght-normal.woff2":
      "apps/extension/node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2",
  };
  const buildScript = readFileSync(join(REPO_ROOT, "apps/extension/scripts/build.ts"), "utf8");

  test("all 4 static HTML entries declare dark/light color-scheme and valid font preloads before stylesheets", () => {
    for (const name of htmlFiles) {
      const html = readFileSync(join(REPO_ROOT, "apps/extension/static", name), "utf8");
      expect(html).toContain('<meta name="color-scheme" content="dark light" />');

      const firstStylesheet = html.indexOf('rel="stylesheet"');
      expect(firstStylesheet).toBeGreaterThan(-1);

      const preloadMatches = [...html.matchAll(/<link\s+rel="preload"[^>]*href="([^"]+)"[^>]*>/g)];
      const preloadedHrefs = preloadMatches.map((m) => m[1]);
      for (const fontHref of expectedFonts) {
        expect(preloadedHrefs).toContain(fontHref);
        const preloadIdx = html.indexOf(`href="${fontHref}"`);
        expect(preloadIdx).toBeLessThan(firstStylesheet);

        const tag = preloadMatches.find((m) => m[1] === fontHref)?.[0] ?? "";
        expect(tag).toContain('as="font"');
        expect(tag).toContain('type="font/woff2"');
        expect(tag).toContain("crossorigin");

        const fileName = fontHref.replace(/^fonts\//, "");
        expect(buildScript).toContain(fileName);
        const sourcePath = fontSources[fontHref];
        expect(sourcePath && existsSync(join(REPO_ROOT, sourcePath))).toBe(true);
      }
    }
  });
});

describe("workspace sideEffects and incremental tsconfig invariants", () => {
  test("pure shared packages declare sideEffects: false and engine lists its exact side-effectful modules", () => {
    for (const pkg of ["adapters", "config", "db", "modules", "providers"]) {
      const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "packages", pkg, "package.json"), "utf8")) as {
        sideEffects?: unknown;
      };
      expect(manifest.sideEffects).toBe(false);
    }

    const enginePkg = JSON.parse(readFileSync(join(REPO_ROOT, "packages/engine/package.json"), "utf8")) as {
      sideEffects?: unknown;
    };
    expect(Array.isArray(enginePkg.sideEffects)).toBe(true);
    const entries = enginePkg.sideEffects as string[];
    const required = [
      "./src/approvals-digest.ts",
      "./src/artifacts.ts",
      "./src/doug-team/index.ts",
      "./src/doug-team/protected.ts",
      "./src/issues.ts",
      "./src/right-hand-follow.ts",
      "./src/right-hand-lanes.ts",
      "./src/right-hand-welcome.ts",
      "./src/search.ts",
      "./src/team-actions.ts",
      "./src/team-watch.ts",
      "./src/wiki.ts",
    ];
    for (const file of required) {
      expect(entries).toContain(file);
    }
    for (const file of entries) {
      expect(existsSync(join(REPO_ROOT, "packages/engine", file))).toBe(true);
    }
  });

  test("server, engine, ui, and extension tsconfigs enable incremental builds under node_modules/.cache", () => {
    for (const rel of [
      "apps/server/tsconfig.json",
      "packages/engine/tsconfig.json",
      "packages/ui/tsconfig.json",
      "apps/extension/tsconfig.json",
    ]) {
      const config = JSON.parse(readFileSync(join(REPO_ROOT, rel), "utf8")) as {
        compilerOptions?: { incremental?: boolean; tsBuildInfoFile?: string };
      };
      expect(config.compilerOptions?.incremental).toBe(true);
      expect(config.compilerOptions?.tsBuildInfoFile).toBe("node_modules/.cache/tsc.tsbuildinfo");
    }
  });
});
