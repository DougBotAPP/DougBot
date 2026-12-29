import { expect, test } from "bun:test";
import { array, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import { forgottenAttachment, FORGOTTEN_RECENT_FILE_MS as limit } from "../src/lib/forgotten-attachment";

test("the lazy attachment prompt agrees with a full reduction even on reordered pages", () => {
  const now = Date.now();
  const times = [-10000, 0, 1, limit - 1, limit, limit + 1, 2 * limit].map((age) => new Date(now - age).toISOString());
  const clock = Date.now;
  try {
    Date.now = () => now;
    forAll(
      tuple(
        pick([
          "",
          "ok",
          `${"x".repeat(256)} essa foto`,
          `${"x".repeat(257)} this video`,
          "você foi incrível. ".repeat(1000),
          "o vídeo abaixo",
          "ESSA FOTO",
          "essa foto https://example.com",
          "essa foto que você mandou",
          "attached PDF",
          "em anexo",
          "this little screenshot",
          "te adjunto el contrato",
        ]),
        pick([true, false]),
        array(tuple(pick([...times, "", "invalid"]), pick([[], [{}], null, false, undefined])), { max: 40 }),
      ),
      ([text, attached, entries]) => {
        const messages = entries.map(([createdAt, artifacts]) => ({ createdAt, meta: { artifacts } }));
        const latest = messages
          .filter((m) => Array.isArray(m.meta.artifacts) && m.meta.artifacts.length > 0)
          .map((m) => m.createdAt)
          .sort()
          .at(-1);
        const expected = forgottenAttachment(text, {
          attached,
          lastFileAgoMs: latest ? now - Date.parse(latest) : null,
        });
        expect(forgottenAttachment(text, { attached, messages })).toBe(expected);
      },
      { runs: 500 },
    );
    for (const age of [-1, 0, limit - 1, limit, limit + 1]) {
      const messages = [{ createdAt: new Date(now - age).toISOString(), meta: { artifacts: ["a"] } }];
      expect(forgottenAttachment("this photo", { messages })).toBe(age >= 0 && age < limit ? null : "photo");
    }
  } finally {
    Date.now = clock;
  }
});

test("ordinary messages, links and existing attachments never read history", () => {
  forAll(
    tuple(int(1, 500), pick(["bom dia", "oi!", "essa foto http://example.com", "essa foto que voce mandou", "🧑‍💻"])),
    ([count, text]) => {
      let reads = 0;
      const messages = Array.from({ length: count }, () => ({
        createdAt: "",
        get meta() {
          reads++;
          return {};
        },
      }));
      expect(forgottenAttachment(text, { messages })).toBeNull();
      expect(forgottenAttachment("essa foto", { messages, attached: true })).toBeNull();
      expect(reads).toBe(0);
      expect(forgottenAttachment("essa foto", { messages })).toBe("photo");
      expect(reads).toBe(count);
    },
  );
});

test("long pastes check a short history once before normalizing the text", () => {
  let reads = 0;
  const message = {
    get meta() {
      reads++;
      return { artifacts: [1] };
    },
    createdAt: new Date().toISOString(),
  };
  const messages = [message];
  const text = "a".repeat(20000);
  expect(forgottenAttachment(text, { messages })).toBeNull();
  expect(reads).toBe(1);
  message.createdAt = "";
  expect(forgottenAttachment(`${text} essa foto`, { messages })).toBe("photo");
  expect(reads).toBe(2);
});
