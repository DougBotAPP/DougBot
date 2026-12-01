import { afterEach, expect, test } from "bun:test";
import { postPersonMessage } from "../src";
import { asksNothingReal, toldNotToAsk } from "../src/no-ask";
import { type Fixture, setup } from "./fixtures";

/** Asks never put to a person: told not to, or nothing real asked (src/no-ask.ts). */

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

test("a placeholder card asks nothing real; a real short decision still asks", () => {
  expect(asksNothingReal("teste", ["a", "b"])).toBe(true);
  expect(asksNothingReal("teste 2")).toBe(true);
  expect(asksNothingReal("ok?")).toBe(true);
  expect(asksNothingReal("Qual formato?", ["A", "B"])).toBe(true);
  expect(asksNothingReal("Publico hoje ou amanhã?", ["Hoje", "Amanhã"])).toBe(false);
  expect(asksNothingReal("Qual das duas capas você prefere para o reel?", ["A", "B"])).toBe(false);
  expect(asksNothingReal("Which account should I use for the upload?")).toBe(false);
});

test("the person's own 'don't ask me' stops a card; a message without it doesn't", async () => {
  f = await setup();
  const fx = f;
  const post = (body: string) =>
    postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, { body });
  const told = await post("Monte o plano de lançamento. Não me pergunte nada: decida e justifique.");
  expect(await toldNotToAsk(fx.db, fx.org.id, told.id)).toBe(true);
  const english = await post("Build the report, don't ask me anything.");
  expect(await toldNotToAsk(fx.db, fx.org.id, english.id)).toBe(true);
  const plain = await post("Monte o plano de lançamento para janeiro.");
  expect(await toldNotToAsk(fx.db, fx.org.id, plain.id)).toBe(false);
  expect(await toldNotToAsk(fx.db, fx.org.id, "not-an-id")).toBe(false);
});
