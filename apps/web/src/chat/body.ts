import { HANDLE_MENTION } from "@dougbot/ui/markdown";

/**
 * Message text → tokens: fenced code blocks, inline code and @mentions.
 * Everything else is plain text (no HTML is ever interpreted). Mono only for
 * real code (design README).
 */
export type BodyToken =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "codeblock"; text: string }
  | { type: "mention"; handle: string };

function inline(text: string, out: BodyToken[]) {
  const parts = text.split(/(`[^`\n]+`)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) {
      out.push({ type: "code", text: part.slice(1, -1) });
      continue;
    }
    let last = 0;
    for (const match of part.matchAll(HANDLE_MENTION)) {
      const prefix = match[1] ?? "";
      const start = match.index + prefix.length;
      if (start > last) out.push({ type: "text", text: part.slice(last, start) });
      out.push({ type: "mention", handle: match[2] ?? "" });
      last = start + 1 + (match[2]?.length ?? 0);
    }
    if (last < part.length) out.push({ type: "text", text: part.slice(last) });
  }
}

export function tokenizeBody(body: string): BodyToken[] {
  const out: BodyToken[] = [];
  const blocks = body.split(/```(?:[a-zA-Z0-9_+-]*\n)?([\s\S]*?)```/g);
  blocks.forEach((chunk, i) => {
    if (i % 2 === 1) out.push({ type: "codeblock", text: chunk.replace(/\n$/, "") });
    else if (chunk) inline(chunk, out);
  });
  return out;
}
