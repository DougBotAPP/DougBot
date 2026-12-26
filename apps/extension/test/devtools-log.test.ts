import { expect, test } from "bun:test";
import { createDevtoolsLog, maskAndClip, maskSecrets } from "../src/devtools-log";

test("secrets are masked in JSON, queries and auth headers; the rest stays", () => {
  expect(maskSecrets('{"email":"a@b.co","password":"hunter2","token":"abc","n":3}')).toBe(
    '{"email":"a@b.co","password":"•••","token":"•••","n":3}',
  );
  expect(maskSecrets("https://x.co/api?q=shoes&api_key=SECRET&page=2")).toBe(
    "https://x.co/api?q=shoes&api_key=•••&page=2",
  );
  expect(maskSecrets("user=ana&senha=123")).toBe("user=ana&senha=•••");
  expect(maskSecrets("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload")).toBe("Authorization: Bearer •••");
});

test("console errors, uncaught exceptions and requests are kept as DevTools shows them", () => {
  const log = createDevtoolsLog();
  log.watched(1, 1000);
  log.event(1, "Runtime.consoleAPICalled", { type: "log", args: [{ value: "hi" }] }, 1001);
  log.event(
    1,
    "Runtime.consoleAPICalled",
    {
      type: "error",
      args: [{ value: "boom" }, { value: { a: 1 } }],
      stackTrace: { callFrames: [{ url: "https://x.co/a.js", lineNumber: 9 }] },
    },
    1002,
  );
  log.event(
    1,
    "Runtime.exceptionThrown",
    { exceptionDetails: { exception: { description: "TypeError: x is undefined" } } },
    1003,
  );
  log.event(
    1,
    "Network.requestWillBeSent",
    {
      requestId: "r1",
      type: "Fetch",
      request: { url: "https://x.co/api/cart", method: "POST", postData: '{"qty":2,"card":"4111"}' },
    },
    1010,
  );
  log.event(
    1,
    "Network.responseReceived",
    { requestId: "r1", response: { status: 500, mimeType: "application/json" } },
    1100,
  );
  log.event(1, "Network.loadingFinished", { requestId: "r1", encodedDataLength: 120 }, 1130);
  log.event(
    1,
    "Network.requestWillBeSent",
    { requestId: "r2", type: "Image", request: { url: "https://x.co/a.png" } },
    1200,
  );
  log.event(1, "Network.loadingFailed", { requestId: "r2", errorText: "net::ERR_NAME_NOT_RESOLVED" }, 1250);
  log.setBody(1, "r1", '{"error":"stock","session":"s3cr3t"}');

  const read = log.read(1);
  expect(read.console.map((c) => c.level)).toEqual(["error", "error"]);
  expect(read.console[0]).toMatchObject({ text: 'boom {"a":1}', source: "https://x.co/a.js:10" });
  expect(read.console[1]?.text).toBe("Uncaught TypeError: x is undefined");
  expect(read.requests[0]).toMatchObject({
    method: "POST",
    status: 500,
    ms: 120,
    bytes: 120,
    sent: '{"qty":2,"card":"•••"}',
  });
  expect(read.requests[0]?.body).toBe('{"error":"stock","session":"•••"}');
  expect(read.requests[1]).toMatchObject({ failed: "net::ERR_NAME_NOT_RESOLVED", ms: 50 });
  expect(log.read(1, "cart").requests).toHaveLength(1);
  log.forget(1);
  expect(log.read(1).requests).toHaveLength(0);
});

test("maskAndClip matches clip(maskSecrets(text), max) byte-for-byte across edge and fuzzed inputs", () => {
  const refClip = (s: string, n: number) => {
    const safe = Math.max(0, n);
    return s.length > safe ? `${s.slice(0, safe)}…` : s;
  };
  const expected = (s: string, n: number) => refClip(maskSecrets(s), n);

  const edgeCases: Array<[string, number]> = [
    ["", 0],
    ["", 100],
    ["a".repeat(10_000), 2000],
    [`{"items":"${"a".repeat(8000)}","token":"tailsecret"}`, 2000],
    [`{"token":"${"a".repeat(3000)}","ok":true}`, 2000],
    [`{"token":"${"a".repeat(10_000)}","ok":true}`, 2000],
    [`{"token":"${"a".repeat(10_000)}`, 2000],
    [`{"token":"${"a".repeat(500)}","password":"${"b".repeat(5000)}","tail":"ok"}`, 2000],
    [`{"token":"hello \\"world\\" ${"a".repeat(3000)}","end":1}`, 2000],
    [`{"token":"hello \\\\","next":"${"a".repeat(4000)}"}`, 2000],
    [`{"a":"${"x".repeat(1990)}","card":${"1".repeat(3000)}}`, 2000],
    [`{"cpf":1}`, 10],
    [`{"cpf":1}`, 9],
    [`${"a".repeat(500)} password=123${"b".repeat(3550)}"token":"hello world"`, 2000],
    [`${"a".repeat(1995)} Bearer ${"A".repeat(5000)} tail`, 2000],
    [`${"a".repeat(2040)} Bearer abcdefghij`, 2000],
    [`password=${"x".repeat(6000)}`, 20],
    [`password=${"x".repeat(6000)}&next=1`, 12],
    [`{"token":"${"a".repeat(2040)}","password":"secret"}`, 29],
    [`{"token":":"}${"x".repeat(5000)}`, 100],
    [`{"note":"${"a".repeat(4100)}"token":"secret""}`, 2000],
    [`{"token":"${"a".repeat(2000)}","note":"${"b".repeat(5000)}"}`, 2000],
  ];

  for (const [text, max] of edgeCases) {
    expect(maskAndClip(text, max)).toBe(expected(text, max));
  }

  // Deterministic PRNG fuzz across mixed JSON, query, auth headers, escaped quotes and long strings.
  let seed = 0x5eed1234;
  const nextInt = (mod: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % mod;
  };
  const chunks = [
    '"token":"',
    '"password":"',
    '"api_key":"',
    '"card":',
    '"note":"',
    '"email":"a@b.co"',
    '\\"',
    "\\\\",
    '"',
    " ",
    "&",
    ";",
    "?",
    ",",
    "}",
    "password=",
    "token=",
    "user=",
    "Bearer ",
    "Basic ",
    "abc123456789",
    "1234567890",
    "x".repeat(600),
    "y".repeat(2500),
    "z".repeat(40),
  ];
  const maxes = [0, 1, 15, 64, 500, 1000, 2000];
  for (let i = 0; i < 300; i++) {
    const parts: string[] = [];
    const count = 4 + nextInt(14);
    for (let j = 0; j < count; j++) {
      parts.push(chunks[nextInt(chunks.length)] ?? "");
    }
    const sample = parts.join("");
    const max = maxes[nextInt(maxes.length)] ?? 2000;
    expect(maskAndClip(sample, max)).toBe(expected(sample, max));
  }
});
