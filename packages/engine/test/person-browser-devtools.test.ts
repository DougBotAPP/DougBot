import { expect, test } from "bun:test";
import { devtoolsText, tabReplyOf } from "../src";

test("a tab's DevTools reply is kept, capped and typed (doug-0079, addendum 2026-12-09)", () => {
  const reply = tabReplyOf({
    ok: true,
    devtools: {
      watchedMs: 4200,
      console: [
        { level: "error", text: "x".repeat(5000), source: "app.js:10", at: 100 },
        { level: "nonsense", text: 7, at: "no" },
      ],
      requests: [
        {
          method: "POST",
          url: "https://shop.test/api/cart",
          type: "Fetch",
          status: 500,
          ms: 340,
          body: '{"error":"boom"}',
          at: 900,
        },
        ...Array.from({ length: 200 }, (_, i) => ({
          method: "GET",
          url: `https://shop.test/a${i}`,
          type: "Image",
          status: 200,
          at: i,
        })),
      ],
    },
  });
  if (!reply.ok || !reply.devtools) throw new Error("devtools dropped");
  expect(reply.devtools.watchedMs).toBe(4200);
  expect(reply.devtools.console.length).toBeLessThanOrEqual(80);
  expect(reply.devtools.console[0]?.text.length).toBeLessThanOrEqual(700);
  expect(reply.devtools.requests.length).toBeLessThanOrEqual(120);
  expect(tabReplyOf({ ok: true, devtools: "no" })).toEqual({ ok: true });
});

test("the agent reads failures with what the API answered, and errors_only leaves the rest out", () => {
  const dev = {
    watchedMs: 3000,
    console: [
      { level: "warning", text: "deprecated", at: 10 },
      { level: "error", text: "TypeError: total is undefined", source: "cart.js:42", at: 1200 },
    ],
    requests: [
      { method: "GET", url: "https://shop.test/logo.png", type: "Image", status: 200, ms: 20, at: 5 },
      {
        method: "POST",
        url: "https://shop.test/api/cart",
        type: "Fetch",
        status: 500,
        ms: 340,
        sent: '{"qty":-1}',
        body: '{"error":"boom"}',
        at: 900,
      },
      { method: "GET", url: "https://shop.test/api/me", type: "XHR", status: null, failed: "net::ERR_FAILED", at: 950 },
    ],
  };
  const all = devtoolsText(dev, false);
  expect(all).toContain("[error] +1.2s TypeError: total is undefined  (cart.js:42)");
  expect(all).toContain("POST 500 340ms [Fetch] https://shop.test/api/cart");
  expect(all).toContain('sent: {"qty":-1}');
  expect(all).toContain('answer: {"error":"boom"}');
  expect(all).toContain("FAILED net::ERR_FAILED");
  expect(all).toContain("Requests (3, 2 failed or 4xx/5xx)");
  const bad = devtoolsText(dev, true);
  expect(bad).not.toContain("deprecated");
  expect(bad).not.toContain("logo.png");
  expect(bad).toContain("api/cart");
});
