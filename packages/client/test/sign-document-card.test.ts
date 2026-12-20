import { describe, expect, test } from "bun:test";
import { actionCardOf, signDocumentState } from "../src/lib/action-cards";
import {
  addPoint,
  exportScale,
  hasSignature,
  inkBox,
  type PadPoint,
  pngBase64,
  signatureName,
  signatureSize,
  strokePath,
  visibleSignature,
} from "../src/lib/signature-pad";

const meta = (request: Record<string, unknown>, forUserId: string | null = "u-ana") => ({
  bodyCode: "action_sign_document",
  actionCard: {
    kind: "sign_document",
    forUserId,
    params: {
      why: "Falta a sua assinatura.",
      request: {
        id: "sig-1",
        agentId: "a-1",
        state: "waiting",
        file: { id: "f-1", kind: "pdf", title: "Contrato.pdf" },
        until: "2999-01-01T00:00:00.000Z",
        ...request,
      },
    },
  },
});

describe("the Sign card (docs/adr/doug-0171-draw-to-sign.md)", () => {
  test("read from the message: its request, the file and the signed copy", () => {
    const card = actionCardOf(
      meta({ state: "signed", signedFile: { id: "f-2", title: "Contrato (assinado).pdf" }, resumed: true }),
    );
    expect(card).toEqual({
      kind: "sign_document",
      forUserId: "u-ana",
      why: "Falta a sua assinatura.",
      request: {
        id: "sig-1",
        agentId: "a-1",
        state: "signed",
        file: { id: "f-1", kind: "pdf", title: "Contrato.pdf" },
        signedFile: { id: "f-2", title: "Contrato (assinado).pdf" },
        resumed: true,
        until: "2999-01-01T00:00:00.000Z",
      },
    });
    // No request id or file: nothing to sign, no card.
    expect(actionCardOf(meta({ id: undefined }))).toBeNull();
    expect(actionCardOf(meta({ file: null }))).toBeNull();
    // A state this build doesn't know reads as waiting, never as signed.
    const odd = actionCardOf(meta({ state: "something" }));
    expect(odd?.kind === "sign_document" && odd.request.state).toBe("waiting");
  });

  test("what it shows: draw it for the person asked, wait for anyone else, and expired once its time passed", () => {
    const card = actionCardOf(meta({}));
    if (card?.kind !== "sign_document") throw new Error("card");
    expect(signDocumentState(card, "u-ana")).toBe("open");
    expect(signDocumentState(card, "u-joao")).toBe("waiting");
    expect(signDocumentState(card, null)).toBe("waiting");
    expect(signDocumentState(card, "u-ana", Date.parse("3000-01-01"))).toBe("expired");
    expect(signDocumentState({ ...card, request: { ...card.request, state: "declined" } }, "u-ana")).toBe("declined");
  });
});

describe("the white box's strokes", () => {
  test("points too close add nothing; a tap is no signature, a line is", () => {
    const stroke: PadPoint[] = [{ x: 10, y: 10 }];
    expect(addPoint(stroke, { x: 10.3, y: 10.2 })).toBe(false);
    expect(hasSignature([stroke])).toBe(false);
    for (let x = 20; x <= 60; x += 10) addPoint(stroke, { x, y: 10 });
    expect(hasSignature([stroke])).toBe(true);
  });

  test("a stroke is one smooth path; a dot still shows", () => {
    expect(strokePath([{ x: 1, y: 2 }])).toBe("M1 2L1.1 2");
    expect(
      strokePath([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ]),
    ).toBe("M0 0L10 0");
    expect(
      strokePath([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
      ]),
    ).toBe("M0 0Q10 0 10 5L10 10");
    expect(strokePath([])).toBe("");
  });

  test("the picture is cut to the ink with a margin, and never too big for the server", () => {
    expect(inkBox([])).toBeNull();
    const box = inkBox(
      [
        [
          { x: 100, y: 50 },
          { x: 200, y: 80 },
        ],
      ],
      4,
    );
    expect(box).toEqual({ x: 94.7, y: 44.7, width: 110.6, height: 40.6 });
    expect(exportScale({ x: 0, y: 0, width: 300, height: 100 })).toBe(3);
    expect(exportScale({ x: 0, y: 0, width: 2000, height: 100 })).toBe(1.2);
    expect(pngBase64("data:image/png;base64,AAAA")).toBe("AAAA");
  });
});

test("signature images stay proportional and blank paper is refused", () => {
  expect(signatureSize(2400, 1200)).toEqual({ width: 720, height: 360 });
  expect(signatureSize(800, 1600)).toEqual({ width: 240, height: 480 });
  expect(() => signatureSize(0, 0)).toThrow();
  expect(visibleSignature(new Uint8Array(64))).toBe(false);
  expect(visibleSignature(new Uint8Array(64).fill(255))).toBe(false);
  expect(signatureName("  José de   Souza ")).toBe("José Souza");
});
