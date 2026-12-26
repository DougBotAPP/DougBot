import { expect, mock, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";

const kept = new Map<string, string>();
const proxies: URL[] = [];
mock.module("expo-secure-store", () => ({
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  getItemAsync: async (key: string) => kept.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void kept.set(key, value),
  deleteItemAsync: async (key: string) => void kept.delete(key),
}));
mock.module("expo-constants", () => ({ default: {} }));
mock.module("expo-crypto", () => ({ randomUUID, getRandomBytes: randomBytes }));
mock.module("expo-linking", () => ({ createURL: (path: string) => `agenteschat://${path}` }));
mock.module("react-native", () => ({ AppState: {}, Platform: { OS: "ios" } }));
mock.module("expo-web-browser", () => ({
  openAuthSessionAsync: async (url: string) => {
    proxies.push(new URL(url));
    return { type: "cancel" };
  },
}));

const { authClient, lastCookie, readCookie } = await import("../src/lib/auth");

test.each(["__Host-", "__Secure-", ""])("Expo handles %s session and state cookies", async (prefix) => {
  const place = `https://${prefix ? prefix.slice(2, -1).toLowerCase() : "plain"}.example`;
  const client = authClient(place);
  const name = `${prefix}better-auth.session_token`;
  const setCookie = (cookie: string) =>
    client.$fetch("/phone/redeem", {
      method: "POST",
      customFetchImpl: async () => Response.json({ signedIn: true }, { headers: { "set-cookie": cookie } }),
    });
  await setCookie(`${name}=session; Secure; HttpOnly; Path=/`);
  expect(await readCookie(place)).toBe(`${name}=session`);
  await setCookie(`${name}=; Secure; HttpOnly; Path=/; Max-Age=0`);
  expect(await readCookie(place)).toBe("");
  await client.$fetch("/sign-in/social", {
    method: "POST",
    body: { callbackURL: "/" },
    customFetchImpl: async () =>
      Response.json(
        { redirect: true, url: "https://identity.example/" },
        { headers: { "set-cookie": `${prefix}better-auth.oauth_state=state-${prefix}; Secure; HttpOnly; Path=/` } },
      ),
  });
  expect(proxies.at(-1)?.searchParams.get("oauthState")).toBe(`state-${prefix}`);
});

test("the QR exchange rejects redirects and keeps the session on the issuing server", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  mock.module("expo/fetch", () => ({
    fetch: async (url: string | URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return Response.json(
        { signedIn: true },
        { headers: { "set-cookie": "__Host-better-auth.session_token=qr; Secure; HttpOnly; Path=/" } },
      );
    },
  }));
  const { signInOneTime } = await import("../src/lib/auth");
  const server = "https://qr.example";
  expect(await signInOneTime("a-single-code", server)).toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe(`${server}/api/auth/sign-in/one-time-token`);
  expect(calls[0]?.init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error" });
  expect(await readCookie(server)).toBe("__Host-better-auth.session_token=qr");
  expect(await readCookie("https://elsewhere.example")).toBe("");
});

test("readCookie preserves the cached session cookie on a transient getCookie failure", async () => {
  const place = "https://transient.example";
  const client = authClient(place);
  await client.$fetch("/phone/redeem", {
    method: "POST",
    customFetchImpl: async () =>
      Response.json(
        { signedIn: true },
        { headers: { "set-cookie": "__Host-better-auth.session_token=kept; Secure; HttpOnly; Path=/" } },
      ),
  });
  expect(await readCookie(place)).toBe("__Host-better-auth.session_token=kept");
  const original = client.getCookie;
  (client as { getCookie: typeof original }).getCookie = async () => {
    throw new Error("keystore unavailable");
  };
  try {
    expect(await readCookie(place)).toBe("__Host-better-auth.session_token=kept");
    expect(lastCookie(place)).toBe("__Host-better-auth.session_token=kept");
  } finally {
    (client as { getCookie: typeof original }).getCookie = original;
  }
  await client.$fetch("/phone/redeem", {
    method: "POST",
    customFetchImpl: async () =>
      Response.json(
        { signedIn: true },
        { headers: { "set-cookie": "__Host-better-auth.session_token=; Secure; HttpOnly; Path=/; Max-Age=0" } },
      ),
  });
  expect(await readCookie(place)).toBe("");
  expect(lastCookie(place)).toBe("");
});
