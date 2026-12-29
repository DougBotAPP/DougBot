import { Diff, type DiffLine, diffLines } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { Markdown } from "@/lib/markdown";

/**
 * A change to words in Markdown (an agent's instructions, the workspace's context), as GitHub shows a rendered one:
 * each run of lines drawn as the Instructions tab draws them, added on green, removed on red, long unchanged runs
 * folded to the line beside each change.
 */
/** The heading the engine writes over what an agent learned, in its instructions. */
const LEARNED = "## Learned";

type Source = { lines: DiffLine[] } | { before: string; after: string };

export function ProseDiff(props: Source & { label: string }) {
  // A collapsed request or an editor never mounts this view.
  const lines = "lines" in props ? props.lines : diffLines(props.before.split("\n"), props.after.split("\n"));
  const { t } = useTranslation();
  // A blank line added or removed is no change a person reads (it drew an empty red or green band), and the heading the
  // engine writes over what an agent learned (`LEARNED` in context/proposals.ts) is said in the reader's words.
  const shown = lines
    .filter((l) => l.kind === "same" || l.text.trim())
    .map((l) => (l.text.trim() === LEARNED ? { ...l, text: `## ${t("agentPage.memory.learned")}` } : l));
  return (
    <Diff
      aria-label={props.label}
      addedLabel={t("proposals.added")}
      removedLabel={t("proposals.removed")}
      lines={shown}
      prose={{
        render: (text) => <Markdown source={text} variant="message" />,
        folded: (count) => t("proposals.sameLines", { count }),
      }}
    />
  );
}
