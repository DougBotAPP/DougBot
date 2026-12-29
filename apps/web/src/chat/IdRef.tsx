import { useIdRef } from "@dougbot/client";
import type { MessageLink } from "@dougbot/client/lib/message-links";
import { Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { type MouseEvent, memo, type ReactNode, useMemo } from "react";
import { FilePill, type PillFile } from "@/chat/FileRef";
import { MessageRef } from "@/chat/MessageRef";
import { useInPlace } from "@/components/InPlace";
import { useOrg } from "@/components/org-context";
import type { IdRenderer } from "@/lib/markdown";
import { inPlaceClick } from "@/lib/navigate";

/**
 * An internal id written in a text (`splitIdRefs`), as the pill of what it names for this reader: a file (its
 * `FilePill`, as a file's link shows it), a task ("#13 title", opening it), a message (its link's pill). While it loads,
 * a quiet pill, so the id never shows on its way to its name; one that names nothing the reader sees stays as written
 * (`shown`: as its code span, when it was one).
 */
export const IdRef = memo(function IdRef({ id, text, shown }: { id: string; text: string; shown?: ReactNode }) {
  const { org } = useOrg();
  const inPlace = useInPlace();
  const query = useIdRef(org.id, id);
  const ref = query.data;
  const messageLink = useMemo<MessageLink | null>(() => {
    if (ref?.kind !== "message") return null;
    const m = ref.message;
    return {
      orgId: org.id,
      messageId: m.id,
      channelId: m.threadId ? null : m.channelId,
      threadId: m.threadId,
    };
  }, [org.id, ref]);
  const taskNumber = ref?.kind === "task" ? ref.number : null;
  const taskParams = useMemo(
    () => (taskNumber === null ? null : { orgId: org.id, number: String(taskNumber) }),
    [org.id, taskNumber],
  );
  const onTaskClick = useMemo(
    () =>
      inPlace && taskNumber !== null
        ? (e: MouseEvent<HTMLAnchorElement>) => inPlaceClick(e, () => inPlace.issue(taskNumber))
        : undefined,
    [inPlace, taskNumber],
  );
  const pillFile = useMemo<PillFile | null>(() => {
    if (!ref || ref.kind === "message" || ref.kind === "task") return null;
    return {
      id: ref.id,
      title: ref.title,
      kind: ref.artifactKind,
      fileName: ref.fileName,
      contentType: ref.contentType,
    };
  }, [ref]);
  if (query.isPending) {
    return (
      <span className="channel-ref id-ref" aria-busy="true">
        <Icon name="more" />
      </span>
    );
  }
  if (!ref) return shown ?? <>{text}</>;
  if (messageLink) return <MessageRef link={messageLink} />;
  if (ref.kind === "task" && taskParams) {
    return (
      <Link to="/org/$orgId/issues/$number" params={taskParams} className="channel-ref id-ref" onClick={onTaskClick}>
        <Icon name="issues" />
        <span className="channel-ref__text">
          #{ref.number} {ref.title}
        </span>
      </Link>
    );
  }
  if (!pillFile) return shown ?? <>{text}</>;
  return <FilePill orgId={org.id} file={pillFile} />;
});

/** The renderer to pass to `<Markdown idRef>` where people read what agents write: chat, tasks, the wiki. */
export const renderIdRef: IdRenderer = (id, text, key, shown): ReactNode => (
  <IdRef key={key} id={id} text={text} shown={shown} />
);
