import { expect, test } from "bun:test";
import { HELP_PAGES, helpDocument, helpInline } from "@dougbot/i18n/help";
import { readyLocales } from "@dougbot/i18n/locale";
import {
  ABOUT_SLUG,
  brandCode,
  cachedDocLocale,
  DOC_GROUPS,
  type DocSlug,
  docInline,
  docPageFrom,
  docSlug,
  docsWords,
  loadDocLocale,
  loadDocPage,
} from "@/docs/doug-docs";

const ORIGIN = "https://doug.example";
const OLD = /agentes\.chat/;
const menu = DOC_GROUPS.flatMap((g) => g.pages);
const blocksOf = async (slug: DocSlug, locale: string) =>
  (await loadDocPage(slug, locale)).sections.flatMap((s) =>
    s.blocks.flatMap((b) => (typeof b === "string" ? [b] : "list" in b ? b.list : [])).map((line) => ({ s, line })),
  );

test("the menu holds every help page once, and the open source page last", () => {
  expect([...menu].sort()).toEqual([...Object.keys(HELP_PAGES), ABOUT_SLUG].sort() as DocSlug[]);
  expect(menu.at(-1)).toBe(ABOUT_SLUG);
  expect(docSlug("ai-apps")).toBe("apps-de-ia");
  expect(docSlug("nope")).toBeUndefined();
});

test("the help files and rendered pages use the product name in every language", async () => {
  for (const { code } of readyLocales()) {
    const pages = await loadDocLocale(code);
    expect(cachedDocLocale(code)).toBeDefined();
    for (const slug of menu.filter((s) => s !== ABOUT_SLUG)) {
      expect(JSON.stringify(helpDocument(slug, code))).not.toMatch(OLD);
      const page = docPageFrom(slug, code, pages);
      expect(page).toBeDefined();
      if (!page) continue;
      expect(`${page.title} ${page.summary} ${page.sections.map((s) => s.heading).join(" ")}`).not.toMatch(OLD);
      for (const { s, line } of await blocksOf(slug, code)) {
        const words = docInline(line, ORIGIN, s.named)
          .filter((p) => p.kind !== "code")
          .map((p) => p.text)
          .join("");
        if (s.named) expect(`${slug}#${s.id}`).toBe("install-on-a-server#data");
        else expect(words).not.toMatch(OLD);
      }
    }
  }
});

test("the help bundle uses the inline parser without shipping another product's legal documents", async () => {
  const build = await Bun.build({
    entrypoints: [new URL("../src/docs/doug-docs.ts", import.meta.url).pathname],
    target: "browser",
  });
  expect(build.success).toBe(true);
  for (const asset of build.outputs) {
    expect(await asset.text()).not.toMatch(/(?:legal|privacy)@agentes\.chat/);
  }
});

test("the installer's address is this server's, and a link between pages stays in the docs", async () => {
  expect(brandCode("curl -fsSL https://agentes.chat/install | sh", ORIGIN)).toBe(`curl -fsSL ${ORIGIN}/install | sh`);
  const hrefs = (await blocksOf("run-on-your-computer", "pt-BR")).flatMap(({ line }) =>
    docInline(line, ORIGIN).flatMap((p) => (p.kind === "link" ? [p.href] : [])),
  );
  expect(hrefs).toContain("/docs/install-on-a-server#choose");
  expect(hrefs.some((h) => h.startsWith("/help"))).toBe(false);
});

test("the other project's package and image are in no page", async () => {
  for (const { code } of readyLocales()) {
    const blocks = (await loadDocPage("install-on-a-server", code)).sections.flatMap((s) => s.blocks);
    // The package (`@dougbot/…`), not the team's address (`dev@dougbot.app`).
    expect(JSON.stringify(blocks)).not.toMatch(/@dougbot\/|agentes-chat/);
    expect(blocks.some((b) => typeof b !== "string" && "code" in b && b.code.includes("/install | sh"))).toBe(true);
  }
});

/* The guide "Instalar o meu, grátis" opens in the apps. The launch is a server of one's own, or the team installing it. */
test("the install guide opens on a server of one's own and the team's help, in every language, with no Cloud", async () => {
  for (const { code } of readyLocales()) {
    const page = await loadDocPage("install-on-a-server", code);
    const [first, second] = page.sections;
    const command = first?.blocks.find((b) => typeof b !== "string" && "code" in b);
    expect({ code, id: first?.id, command }).toEqual({
      code,
      id: "install",
      command: { code: "curl -fsSL https://dougbot.app/install | sh" },
    });
    const links = (second?.blocks ?? []).flatMap((b) =>
      typeof b === "string" ? helpInline(b).flatMap((p) => (p.kind === "link" ? [p.href] : [])) : [],
    );
    expect({ code, id: second?.id, links }).toEqual({ code, id: "team", links: ["mailto:dev@dougbot.app"] });
    // "Cloudflare" is the backups' store, not the product.
    expect(JSON.stringify(page)).not.toMatch(/Cloud(?!flare)/);
  }
});

/* A paragraph naming something DougBot doesn't publish is left out whole, so one that also introduced a command left
   that command on the page with no explanation. */
test("the install guide shows every block it holds, in every language: no command loses the words before it", async () => {
  for (const { code } of readyLocales()) {
    const shown = (await loadDocPage("install-on-a-server", code)).sections.flatMap((s) => s.blocks);
    const written = helpDocument("install-on-a-server", code).sections.flatMap((s) => s.blocks);
    expect({ code, hidden: written.filter((b) => !shown.includes(b)) }).toEqual({ code, hidden: [] });
    const at = shown.findIndex((b) => typeof b !== "string" && "code" in b && b.code.startsWith("docker run "));
    const before = shown[at - 1];
    expect({
      code,
      introduced:
        typeof before === "string" &&
        /image|imagem|imagen|Image|immagine|イメージ|이미지|镜像|imaj|obraz|образ/.test(before),
    }).toEqual({ code, introduced: true });
  }
});

test("the docs' menu puts a server of one's own before the Cloud, which says it is by invitation", () => {
  const order = DOC_GROUPS.map((g) => g.id);
  expect(order.indexOf("selfhost")).toBeLessThan(order.indexOf("cloud"));
  expect(docsWords("pt-BR").groups.cloud).toBe("DougBot Cloud (só por convite)");
  expect(docsWords("en").groups.cloud).toBe("DougBot Cloud (invitation only)");
});

test("the open source page names where the work comes from", async () => {
  for (const locale of ["pt-BR", "en"]) {
    const text = (await blocksOf(ABOUT_SLUG, locale))
      .flatMap(({ line }) => helpInline(line).map((p) => p.text))
      .join(" ");
    expect(text).toContain("agentes.chat");
    expect(text).toContain("Codari Global, LLC");
    expect(text).toContain("AGPL-3.0");
  }
});
