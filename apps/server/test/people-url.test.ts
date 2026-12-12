import { expect, test } from "bun:test";
import { isLoopbackUrl, peopleUrl } from "../src/people-url";

test("links for people never point at a loopback address when the server has another one", () => {
  expect(isLoopbackUrl("http://127.0.0.1:4310")).toBe(true);
  expect(isLoopbackUrl("http://localhost:3000")).toBe(true);
  expect(isLoopbackUrl("https://doug.tail1234.ts.net")).toBe(false);
  expect(
    peopleUrl({ PUBLIC_URL: "http://127.0.0.1:4310", EXTRA_TRUSTED_ORIGINS: ["https://doug.tail1234.ts.net"] }),
  ).toBe("https://doug.tail1234.ts.net");
  expect(peopleUrl({ PUBLIC_URL: "http://127.0.0.1:4310" })).toBe("http://127.0.0.1:4310");
  expect(peopleUrl({ PUBLIC_URL: "https://chat.example.com", EXTRA_TRUSTED_ORIGINS: ["https://other.example"] })).toBe(
    "https://chat.example.com",
  );
});
