import { cutText } from "./format";
import { untrustedBlock } from "./untrusted";

export const briefFields = {
  objective: { type: "string", maxLength: 600 },
  constraints: { type: "string", maxLength: 1000 },
  attempts: { type: "string", maxLength: 1200 },
  evidence: { type: "string", maxLength: 1600 },
  pending: { type: "string", maxLength: 1000 },
};

// Keep ordinary requests byte-for-byte stable for deduplication. Never copy a
// transcript or a tool result into another agent's conversation implicitly.
export function consultationBrief(request: string, input: Record<string, unknown>) {
  const fields: Record<string, string> = {};
  for (const key of Object.keys(briefFields)) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) fields[key] = value.trim();
  }
  if (!Object.keys(fields).length) return request;
  return (
    request +
    "\n\nHandoff (sender's account, verify sources):\n" +
    JSON.stringify({ objective: fields.objective ?? cutText(request, 600), ...fields })
  );
}

const PAGE = 4000;

export function handoffPage(id: string, request: string, answer: string, offset: number) {
  const detail = `Request:\n${request}\n\nRecorded answer:\n${answer}`;
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset >= detail.length ||
    /[\uDC00-\uDFFF]/.test(detail.charAt(offset))
  )
    return { content: "Not found.", isError: true };
  const page = cutText(detail.slice(offset), PAGE);
  const end = offset + page.length;
  const next = end < detail.length ? `\nContinue with expand item_id=handoff:${id}:${end}` : "";
  return { content: untrustedBlock("handoff", page) + next };
}

export function detailHint(id: string, request: string, answer: string | null, limit: number) {
  return request.length > limit || (answer?.length ?? 0) > 8000
    ? `[Recorded detail: expand item_id=handoff:${id}:0]\n`
    : "";
}
