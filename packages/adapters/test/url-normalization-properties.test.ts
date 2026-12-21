import { expect, test } from "bun:test";
import { normalizeUrl, urlsIn } from "../src/outbound-url";

const punctuation = ".,;:!?)]}*";

test("92ec84463e b1fa2207f7: equivalent spellings share a stable URL while path and query differences survive", () => {
  for (const [origin, canonical] of [
    ["HtTp://BÜCHER.Example:80", "https://xn--bcher-kva.example"],
    ["HTTPS://xn--bcher-kva.example:443", "https://xn--bcher-kva.example"],
    ["http://Docs.Example:8080", "https://docs.example:8080"],
  ] as const) {
    for (const path of ["/Docs", "/docs", "/a//B", "/a%2FB", "/a/?x=1&x=2", "/a/?x=2&x=1", "/a?x=1&x=2"]) {
      const expected = canonical + path;
      expect(normalizeUrl(expected)).toBe(expected);
      for (const tail of ["", "/", "////", "#part", "///#part/2"]) {
        const raw = origin + path + tail;
        expect(normalizeUrl(` \t${raw}\n`)).toBe(expected);
        expect(urlsIn(`[link](${raw}).`)).toEqual([expected]);
      }
    }
  }
});

test("981224cad6 b1fa2207f7: only punctuation at the text boundary is removed before trailing slashes", () => {
  for (const first of punctuation) {
    for (const last of punctuation) {
      const marks = first + last;
      const url = `https://docs.example/find?q=a${marks}b%2F`;
      expect(urlsIn(url + marks)).toEqual([url]);
      expect(urlsIn(`${url}${marks}///${marks}`)).toEqual([url + marks]);
      expect(normalizeUrl(url + marks)).toBe(url + marks);
    }
  }
});

test("92ec84463e 981224cad6: text delimiters separate addresses in order, including repeats around invalid links", () => {
  const first = "https://docs.example/Caf%C3%A9";
  const second = "https://docs.example/next";
  for (const gap of [" ", "\t", "\n", "\u00a0", "<", ">", '"', "'", "`"]) {
    for (const invalid of ["https://", "https://[broken", "http://host.example:bad", "mailto:docs@example.com"]) {
      expect(normalizeUrl(invalid)).toBeNull();
      const text = ["📖 HTTP://Docs.Example/Café!?", invalid, second, first].join(gap);
      expect(urlsIn(text)).toEqual([first, second, first]);
    }
  }
});

test("981224cad6 b1fa2207f7: trimming mixed runs in queries stays linear as the runs grow", () => {
  const started = performance.now();
  for (const count of [100, 1000, 10_000]) {
    const marks = punctuation.repeat(count);
    const slashes = "/".repeat(marks.length);
    const keep = `https://docs.example/find?q=${marks}a${slashes}b`;
    expect(urlsIn(`<${keep}${slashes}${marks}> ${keep}#part`)).toEqual([keep, keep]);
  }
  expect(performance.now() - started).toBeLessThan(1000);
});

test("981224cad6: punctuation ends after an IPv6 host's closing bracket, including at a text boundary", () => {
  for (const host of ["[2001:db8::1]", "[2001:db8::]", "[::]", "[::ffff:192.0.2.1]"]) {
    for (const suffix of ["", "/", ":443", "/path", "/path?q=1"]) {
      const url = `https://${host}${suffix}`;
      const expected = normalizeUrl(url);
      if (!expected) throw new Error(`Invalid IPv6 URL: ${url}`);
      for (const tail of ["", ".", ")]", "]]].", punctuation.repeat(10)]) {
        expect(urlsIn(url + tail)).toEqual([expected]);
      }
    }
  }
  expect(urlsIn("https://[bad] https://docs.example/page]")).toEqual(["https://docs.example/page"]);
});
