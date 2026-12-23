import { type Block, blocksOf, type Inline } from "./logic";

/**
 * A message's text in the pieces a tap picks to quote (docs/adr/doug-0232-quote-a-passage.md): a paragraph's sentences,
 * a list's items, a table's rows, code's lines. The phone's text gives no selection back, so whole pieces stand in for
 * a finger dragged over the words.
 */
export interface Piece {
  /** As it reads, and as it is quoted. */
  text: string;
  /** Before it when the piece above is quoted with it. */
  join: " " | "\n" | "\n\n";
  /** A list item's mark ("- ", "2. "), quoted only beside other pieces: alone, the item is its words. */
  mark?: string;
  code?: true;
}

const words = (inline: readonly Inline[]) => inline.map((i) => i.text).join("");

/** Where a sentence ends and another begins; "3.5", "etc. e" and an address stay whole. */
const SENTENCE_END = /(?<=[.!?…]["”’)]?)\s+(?=["“‘(¿¡]?[\p{Lu}\d])/u;

function piecesOfBlock(block: Block, out: Piece[]) {
  const add = (text: string, join: Piece["join"], extra: Partial<Piece> = {}) => {
    if (text.trim()) out.push({ text: text.trim(), join, ...extra });
  };
  const prose = (inline: readonly Inline[]) =>
    words(inline)
      .split("\n")
      .forEach((line, l) => {
        line.split(SENTENCE_END).forEach((sentence, s) => {
          add(sentence, s > 0 ? " " : l > 0 ? "\n" : "\n\n");
        });
      });
  switch (block.kind) {
    case "paragraph":
    case "heading":
    case "quote":
      return prose(block.inline);
    case "bullet": {
      const item = Boolean(out.at(-1)?.mark);
      return add(words(block.inline), item ? "\n" : "\n\n", { mark: block.ordinal ? `${block.ordinal}. ` : "- " });
    }
    case "code":
      return block.text.split("\n").forEach((line, i) => {
        if (line.trim()) out.push({ text: line.trimEnd(), join: i > 0 ? "\n" : "\n\n", code: true });
      });
    case "table":
      return [block.header, ...block.rows].forEach((row, i) => {
        add(row.map(words).filter(Boolean).join(" · "), i > 0 ? "\n" : "\n\n");
      });
    case "details":
      prose(block.summary);
      for (const inner of blocksOf(block.body)) piecesOfBlock(inner, out);
      return;
    // A found card and a rule have no words of the message.
    case "answer":
    case "divider":
      return;
  }
}

export function passagePieces(body: string): Piece[] {
  const out: Piece[] = [];
  for (const block of blocksOf(body)) piecesOfBlock(block, out);
  return out;
}

/** Inline code on each line: a quote holds no fenced block. */
const written = (piece: Piece) => (piece.code && !piece.text.includes("`") ? `\`${piece.text}\`` : piece.text);

/** The picked pieces as passages: the ones that follow each other are one, a gap starts another. */
export function pickedPassages(pieces: readonly Piece[], picked: ReadonlySet<number>): string[] {
  const out: string[] = [];
  let run: Piece[] = [];
  const flush = () => {
    if (run.length === 1) out.push(written(run[0] as Piece));
    else if (run.length > 1) out.push(run.map((p, i) => `${i > 0 ? p.join : ""}${p.mark ?? ""}${written(p)}`).join(""));
    run = [];
  };
  pieces.forEach((piece, i) => {
    if (picked.has(i)) run.push(piece);
    else flush();
  });
  flush();
  return out;
}
