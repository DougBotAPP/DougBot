import { describe, expect, test } from "bun:test";
import { type ConnectEffects, followConnect, placeOn } from "../src/lib/server-choice";

const A = "https://a.example.com";
const B = "https://b.example.com";
const SPARE = `${A}#spare`;
const CODE = "x".repeat(32);

/** The phone's effects, each recorded; the server takes the code or refuses it (expired, already used). */
function phone(accepts: boolean) {
  const did: string[] = [];
  const fx: ConnectEffects = {
    signIn: async (_token, place) => {
      did.push(`signIn ${place}`);
      return accepts;
    },
    spare: () => SPARE,
    signOutOf: async (place) => void did.push(`signOut ${place}`),
    move: async (place) => void did.push(`move ${place}`),
  };
  return { fx, did };
}

describe("following a connect link", () => {
  test("a refused code changes nothing for someone signed in there: never signed out, never moved", async () => {
    const { fx, did } = phone(false);
    expect(await followConnect({ server: A, token: CODE }, A, [A], fx)).toBe(false);
    expect(did).toEqual([`signIn ${SPARE}`]);
  });

  test("a refused code for another server leaves the phone where it is", async () => {
    const { fx, did } = phone(false);
    expect(await followConnect({ server: B, token: CODE }, A, [A], fx)).toBe(false);
    expect(did).toEqual([`signIn ${B}`]);
  });

  test("signed in there, the account leaves only after the code was accepted", async () => {
    const { fx, did } = phone(true);
    expect(await followConnect({ server: A, token: CODE }, A, [A], fx)).toBe(true);
    expect(did).toEqual([`signIn ${SPARE}`, `signOut ${A}`, `move ${SPARE}`]);
  });

  test("a new server: signed in first, then moved there, the other staying signed in", async () => {
    const { fx, did } = phone(true);
    expect(await followConnect({ server: B, token: CODE }, A, [A], fx)).toBe(true);
    expect(did).toEqual([`signIn ${B}`, `move ${B}`]);
  });

  test("nobody signed in on the server the app is on: signed in where it is", async () => {
    const { fx, did } = phone(true);
    expect(await followConnect({ server: A, token: CODE }, A, [], fx)).toBe(true);
    expect(did).toEqual([`signIn ${A}`]);
  });

  test("with no code only the server changes, and nobody signs out", async () => {
    const { fx, did } = phone(true);
    await followConnect({ server: B }, A, [A, B], fx);
    await followConnect({ server: A }, A, [A], fx);
    expect(did).toEqual([`move ${B}`]);
  });

  test("the account a link is about: the current one, else one signed in there, else the server's own", () => {
    expect(placeOn(A, `${A}#2`, [A])).toBe(`${A}#2`);
    expect(placeOn(A, B, [B, `${A}#2`])).toBe(`${A}#2`);
    expect(placeOn(A, B, [B])).toBe(A);
  });
});
