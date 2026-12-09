import { expect, test } from "bun:test";
import { createDevtoolsLog, maskSecrets } from "../src/devtools-log";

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
