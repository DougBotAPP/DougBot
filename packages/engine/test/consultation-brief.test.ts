import { expect, test } from "bun:test";
import { consultationBrief, detailHint, handoffPage } from "../src/consultation-brief";
import { neutralizeUntrusted } from "../src/untrusted";

const contract = "../../../docs/adr/doug-0090-agent-handoff-contract.md";

test("handoff preserves the request and cites its source without forwarding unrelated context", async () => {
  const text = await Bun.file(new URL(contract, import.meta.url)).text();
  const request = text.split("\n")[0] ?? "";
  expect(consultationBrief(request, {})).toBe(request);
  const brief = consultationBrief(request, { evidence: contract, context: text });
  expect(brief.startsWith(request)).toBe(true);
  expect(JSON.parse(brief.slice(brief.lastIndexOf("\n") + 1))).toEqual({ objective: request, evidence: contract });
});

test("the handoff contract can be recovered page by page as outside data", async () => {
  const text = await Bun.file(new URL(contract, import.meta.url)).text();
  const id = Bun.SHA256.hash(text, "hex");
  let hint = detailHint(id, contract, text, 300);
  let offset = 0;
  const detail = `Request:\n${contract}\n\nRecorded answer:\n${text}`;
  while (offset < detail.length) {
    expect(hint).toContain(`expand item_id=handoff:${id}:${offset}`);
    const page = handoffPage(id, contract, text, offset);
    expect(page.content).toContain(
      `<external_data source="handoff">\n${neutralizeUntrusted(detail.slice(offset, offset + 4000))}\n</external_data>`,
    );
    hint = page.content;
    offset += 4000;
  }
  expect(hint).not.toContain("Continue with expand");
  expect(handoffPage(id, contract, text, offset).isError).toBe(true);
});
