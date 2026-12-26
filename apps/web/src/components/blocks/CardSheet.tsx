import { widgetTones } from "@dougbot/ui";
import type { SheetPiece } from "@dougbot/ui/blocks/card-sheet";
import { type CSSProperties, lazy, Suspense } from "react";
import { useOrg } from "@/components/org-context";
import { chartColorOf } from "@/components/Sky";
import { useDirectory } from "@/hooks/useDirectory";
import { useDarkTheme } from "@/lib/grow";
import { Markdown } from "@/lib/markdown";
import type { Values } from "./SpecBlock";

const Part = lazy(() => import("./SpecBlock").then((m) => ({ default: m.Part })));

/** A card's work only reads: nothing on it is a vote, a pick or an edit of the block it came from. */
const STILL: Values = { state: {}, changes: {}, rev: 0, loaded: true, set: () => {}, draw: async () => undefined };

/**
 * The work in a card's description, drawn with the very pieces the conversation drew it with: the scenes of a script
 * with their times, the slides, the hook, the caption to copy (docs/adr/doug-0200-the-card-looks-like-the-chat.md).
 * What no piece fits stays as words in its place. The first agent among `members` gives its marks their colour.
 */
export function CardSheet({ pieces, members }: { pieces: readonly SheetPiece[]; members: readonly string[] }) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const dark = useDarkTheme();
  const tones = widgetTones(chartColorOf(members.map((id) => dir.anyAgent(id)).find(Boolean)), dark);
  return (
    <div
      className="spec-block card-sheet"
      style={{ "--block-accent": tones.fill, "--block-accent-ink": tones.stroke } as CSSProperties}
    >
      {pieces.map((p) =>
        "part" in p ? (
          <Suspense key={p.key} fallback={null}>
            <Part part={p.part} values={STILL} />
          </Suspense>
        ) : (
          <div key={p.key} className="card-sheet__words">
            <Markdown source={p.source} variant="message" />
          </div>
        ),
      )}
    </div>
  );
}
