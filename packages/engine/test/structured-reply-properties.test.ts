import { expect, test } from "bun:test";
import { mediaCandidate, replyTextSkip } from "../src/agent-media";

function eligible(body: string) {
  return mediaCandidate(
    {
      authorType: "agent",
      authorAgentId: "agent",
      agentRunId: "run",
      body,
      meta: {},
      mentionedAgentIds: [],
      deletedAt: null,
    },
    { kind: "channel", dmKey: null, archivedAt: null },
  );
}

test("617f936bab: a row of named measurements stays work even if it is short and followed by sources", () => {
  for (const gap of [" ", "   ", "\t"])
    for (const separator of ["=", " = "])
      for (const value of ["0", "-964", "+18", "2.75", "1,5", "1.04e-5"])
        for (const tail of ["", "\n\n“Reference values”", "\r\nSource 1\r\nSource 2"]) {
          const text = `total_bytes${separator}1500${gap}Δ${separator}${value}${tail}`;
          expect(replyTextSkip(text)).toBe("dense");
          expect(eligible(text)).toBe(false);
        }
  expect(eligible('A=512 B=1428 D=916\n\n"The data field is from zero to 512 bytes long."')).toBe(false);
});

test("617f936bab 48509d214b: JSON answers need no spontaneous reaction, and prose still gets a choice", () => {
  for (const input of [{}, [], { answer: "Feito!" }, [1, false, "ok"], [{ status: "done" }]])
    for (const n of [0, 2, 4]) {
      const text = JSON.stringify(input, null, n);
      expect(replyTextSkip(text)).toBe("dense");
      expect(eligible(text)).toBe(false);
    }
  for (const prose of [
    "Pronto, 3 de 3! 🎉",
    "Fiz x=1 e y=2, deu certo!",
    "x=1 y=2 agora deu certo!",
    "Olá!\nx=1 y=2",
    "1 + 1 = 2",
    "[feito]",
    "[sim](https://example.org)",
    "{abraço}",
    "A=1",
    "🥳",
  ]) {
    expect(replyTextSkip(prose)).toBeNull();
    expect(eligible(prose)).toBe(true);
  }
});
