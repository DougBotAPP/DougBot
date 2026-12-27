import { untrustedBlock } from "./untrusted";

export const briefFields = {
  objective: { type: "string", maxLength: 600, description: "Requested outcome and acceptance criteria." },
  constraints: { type: "string", maxLength: 1000, description: "Limits and decisions to preserve." },
  attempts: { type: "string", maxLength: 1200, description: "What was tried and observed." },
  evidence: {
    type: "string",
    maxLength: 1600,
    description: "Verifiable sources, paths, revisions or links. Omit secrets.",
  },
  pending: { type: "string", maxLength: 1000, description: "Work left, blockers and checks needed." },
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
    JSON.stringify({ objective: fields.objective ?? request.slice(0, 600), ...fields })
  );
}

const PAGE = 4000;

export function handoffPage(id: string, request: string, answer: string, offset: number) {
  const detail = `Request:\n${request}\n\nRecorded answer:\n${answer}`;
  if (offset >= detail.length) return { content: "Not found.", isError: true };
  let end = offset + PAGE;
  if (/[\uD800-\uDBFF]/.test(detail.charAt(end - 1))) end--;
  const next = end < detail.length ? `\nContinue with expand item_id=handoff:${id}:${end}` : "";
  return { content: untrustedBlock("handoff", detail.slice(offset, end)) + next };
}

export function detailHint(id: string, request: string, answer: string | null, limit: number) {
  return request.length > limit || (answer?.length ?? 0) > 8000
    ? `[Recorded detail: expand item_id=handoff:${id}:0]\n`
    : "";
}
