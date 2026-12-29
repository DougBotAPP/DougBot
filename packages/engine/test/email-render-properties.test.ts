import { expect, test } from "bun:test";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { defaultEmailFrom, emailArtAt, renderEmail } from "../src/email";
import { type Inline, renderDoc } from "../src/email/layout";
import { wordsFor } from "../src/email/words";
import { EMAIL_SAMPLES } from "./email-samples";

test("730fb667b2: only visible names are read, the fifth slot counts all remaining names in the recipient's language", () => {
  const invitation = EMAIL_SAMPLES["invitation.en"];
  if (invitation?.kind !== "invitation") throw Error("missing template");
  for (const locale of LOCALE_CODES)
    for (const n of [0, 1, 4, 5, 6, 7, 20, 51, 1000]) {
      const shown = n > 5 ? 4 : n;
      const reads: number[] = [];
      const names = Array.from({ length: n }, (_, i) => `Name${i}Z`);
      const watched = new Proxy(names, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads.push(Number(key));
          return Reflect.get(target, key, receiver);
        },
      });
      const { html, text } = renderEmail({ ...invitation, locale, channels: watched, roles: watched, agents: watched });
      for (const body of [html, text]) {
        for (const name of names.slice(0, shown)) expect(body).toContain(name);
        if (n > 5) {
          expect(body).not.toContain("Name4Z");
          expect(body.replace(/<[^>]+>/g, "")).toContain(wordsFor(locale).invitation.more(n - 4));
        }
      }
      expect(reads.length).toBeLessThanOrEqual(3 * shown);
    }
});

test("88b2b5f206: the requester's proven address copies whole beside the face in every language", () => {
  const t = EMAIL_SAMPLES["join_request.en"];
  if (t?.kind !== "join_request") throw Error("missing template");
  for (const locale of LOCALE_CODES)
    for (const n of [1, 4, 36, 55]) {
      const email = `a.${"z".repeat(n)}+1234567@example.org`;
      const { html, text } = renderEmail({ ...t, email, locale });
      expect(html).toContain(`href="mailto:${email}"`);
      expect(html).toContain(`>${email}</a>`);
      expect(text).toContain(email);
      expect(html).toContain("width:44px;padding:5px 0 ");
    }
});

test("938371ebca a777840d8c: the sender uses the server hostname and long hosts wrap without their preposition", () => {
  for (const n of [12, 25, 35, 36, 37, 38, 50]) {
    const host = `${"z".repeat(n - 8)}-x.local`;
    const url = `https://${host}/`;
    expect(defaultEmailFrom(url)).toBe(`DougBot <ping@${host}>`);
    for (const [locale, prep] of [
      ["en", "at"],
      ["pt-BR", "em"],
    ] as const) {
      const msg = renderEmail({ kind: "join_code", locale, url, code: "123456", orgName: "Team" }, emailArtAt(url));
      expect(msg.html).toContain(`<span style="display:inline-block">${n > 36 ? "" : `${prep} `}${host}.</span>`);
      expect(msg.text).toContain(`${prep} ${host}.`);
      expect(msg.html).toContain(locale === "en" ? "ignore this email.</span>" : "ignore este e-mail.</span>");
    }
  }
});

test("ff06c7e390: the last two words stay together wherever bold changes, including collapsed spaces", () => {
  const art = emailArtAt("https://example.org");
  for (const space of [" ", "  ", "   "]) {
    const source = `One two${space}last${space}e-mail.`;
    for (let at = 0; at <= source.length; at++) {
      const line: Inline[] = [source.slice(0, at), { b: source.slice(at) }];
      const { html, text } = renderDoc(
        { lang: "en", subject: "Title", preheader: "Header", headline: "Intro", blocks: [{ p: line }], footer: [] },
        art,
      );
      const tail = html.match(/<span style="display:inline-block">([^\n]*?)<\/span><\/p>/)?.[1];
      expect(
        tail
          ?.replace(/<[^>]+>/g, "")
          .trim()
          .replace(/ +/g, " "),
      ).toBe("last e-mail.");
      expect(text).toContain(source);
    }
  }
});

test("925312cec3 e8fe08f988: every primary button keeps its fallback fill and the gradients stay in the theme rules", () => {
  for (const locale of LOCALE_CODES)
    for (const template of Object.values(EMAIL_SAMPLES)) {
      const { html } = renderEmail({ ...template, locale });
      expect(html).not.toMatch(/style="[^"]*linear-gradient/);
      expect(html).toContain("[data-ogsb] .logo-ink{display:none!important}");
      for (const [, style] of html.matchAll(/<a class="btn"[^>]+style="([^"]+)"/g)) {
        expect(style).toContain("background-color:#9cfa05;border:1px solid #9cfa05;border-radius:14px");
        expect(style).toContain("line-height:20px");
        expect(style).toContain("padding:13px 15px");
        for (const scheme of ["light", "dark"])
          expect(html).toContain(`@media (prefers-color-scheme:${scheme}){.btn{background-image:linear-gradient(`);
      }
    }
});
