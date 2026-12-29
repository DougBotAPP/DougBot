import { type ArtifactDetail, type LiveKind, useArtifact } from "@dougbot/client";
import type { LiveRoom } from "@dougbot/client/live";
import { type ReactNode, useEffect } from "react";
import { router } from "@/ui/navigation";
import { liveClosed } from "../logic";
import { fileRedirect } from "../routes";
import { useTalkFocus } from "../talk/hooks";
import { LiveBar, LiveUnavailable } from "./LiveBar";
import { type LiveDoc, useLiveDoc } from "./useLiveDoc";

export interface EditorProps {
  live: LiveDoc;
  room: LiveRoom;
  fileId: string;
  title: string;
  detail: ArtifactDetail | undefined;
}

/** All editors wait for their own room. A link to another editor carries the message there once. */
export function LiveFileScreen({
  id,
  kind,
  focusId,
  bones,
  children,
}: {
  id: string;
  kind: LiveKind;
  focusId?: string | null;
  bones: ReactNode;
  children: (props: EditorProps) => ReactNode;
}) {
  const live = useLiveDoc(id, { kind });
  const detail = useArtifact(live.orgId, id).data;
  const title = detail?.title ?? "";
  const closed = liveClosed(live);
  const docKind = live.loaded ? live.room?.kind : null;
  const actual = detail?.kind ?? docKind;
  useTalkFocus(actual === kind ? detail : undefined, focusId);
  useEffect(() => {
    const target = fileRedirect(kind, actual, id, focusId);
    if (target) router.replace(target);
  }, [kind, actual, id, focusId]);
  if (closed || !live.room || docKind !== kind || actual !== kind)
    return (
      <>
        <LiveBar live={live} fileId={id} title={title} detail={closed ? undefined : detail} />
        {closed ? <LiveUnavailable reason={closed} /> : bones}
      </>
    );
  return children({ live, room: live.room, fileId: id, title, detail });
}
