import type { Artifact, LiveCallStageWork, LiveKind } from "@dougbot/client";
import { useLivePeers } from "@dougbot/client/live";
import { Button, Icon, Skeleton } from "@dougbot/ui";
import { type ComponentType, lazy, Suspense, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import type { LiveEditorProps, LiveEditorSearch } from "@/components/live/editor";
import { FollowingIsland } from "@/components/live/peers";
import { useLiveRoomWeb } from "@/components/live/useLiveRoomWeb";
import { useOrg } from "@/components/org-context";
import "@/components/live/live.css";

const LazySpreadsheet = lazy(() => import("@/components/live/spreadsheet").then((m) => ({ default: m.Spreadsheet })));
const LazySlides = lazy(() => import("@/components/live/slides").then((m) => ({ default: m.Slides })));
const LazyCanvas = lazy(() => import("@/components/live/canvas").then((m) => ({ default: m.Canvas })));
const LazyDocumentEditor = lazy(() =>
  import("@/components/live/document").then((m) => ({ default: m.DocumentEditor })),
);

const editorOf = (kind: LiveKind): ComponentType<LiveEditorProps> | null =>
  kind === "spreadsheet"
    ? LazySpreadsheet
    : kind === "slides"
      ? LazySlides
      : kind === "canvas"
        ? LazyCanvas
        : kind === "document"
          ? LazyDocumentEditor
          : null;

const iconOf = (kind: LiveKind) =>
  kind === "spreadsheet" ? "spreadsheet" : kind === "slides" ? "slides" : kind === "canvas" ? "canvas" : "document";

/**
 * Read-only live view of a spreadsheet, document, presentation or canvas staged during a voice call (lazy-loaded so
 * live editors stay out of the call bundle until a file is actually staged). Follows the staging agent's cursor
 * automatically and lets the viewer open the file full-screen to co-edit while keeping the call running.
 */
export function CallWorkView({
  work,
  artifact,
  kind,
  agentName,
  onOpenFile,
  onClose,
}: {
  work: LiveCallStageWork;
  artifact: Artifact;
  kind: LiveKind;
  agentName: string;
  onOpenFile: (fileId: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const live = useLiveRoomWeb(org.id, work.fileId, { kind });
  const peers = useLivePeers(live.room);
  const [search, setSearch] = useState<LiveEditorSearch>({});
  const [autoFollow, setAutoFollow] = useState(true);

  const agentPeer = useMemo(
    () => peers.find((p) => p.user.kind === "agent" && p.user.id === work.agentId) ?? null,
    [peers, work.agentId],
  );
  const following = autoFollow ? agentPeer : null;

  const onSearch = useCallback((patch: Partial<LiveEditorSearch>) => {
    setSearch((prev) => ({ ...prev, ...patch }));
  }, []);
  const onStopFollowing = useCallback(() => setAutoFollow(false), []);
  const noopSelection = useCallback(() => {}, []);

  const Editor = editorOf(kind);
  const ready = Boolean(Editor && live.room && live.loaded);

  return (
    <section className="lv-work" aria-label={artifact.title}>
      <header className="lv-work__bar">
        <span className="lv-work__info">
          <Icon name={iconOf(kind)} size={18} />
          <span className="lv-work__title">{artifact.title}</span>
          {agentName && (
            <span className="lv-work__agent">
              <AgentAvatar
                agentId={work.agentId}
                name={agentName}
                size="xs"
                state={agentPeer?.state.mode === "editing" ? "writing" : "idle"}
                running={agentPeer?.state.mode === "editing"}
              />
              <span>{t("liveVoice.room.stageFile", { name: agentName })}</span>
            </span>
          )}
        </span>
        <span className="lv-work__acts">
          {!autoFollow && agentPeer && agentName && (
            <Button size="sm" variant="ghost" icon="follow" onClick={() => setAutoFollow(true)}>
              {t("liveVoice.room.followAgent", { name: agentName })}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            icon="external"
            className="lv-work__open-btn"
            aria-label={t("liveVoice.room.openFile")}
            title={t("liveVoice.room.openFile")}
            onClick={() => onOpenFile(work.fileId)}
          >
            <span className="lv-work__open-text">{t("liveVoice.room.openFile")}</span>
          </Button>
          <Button size="sm" variant="ghost" iconOnly icon="close" aria-label={t("common.close")} onClick={onClose} />
        </span>
      </header>

      <div className="lv-work__body">
        {following && <FollowingIsland peer={following} onStop={onStopFollowing} />}
        {ready && Editor && live.room ? (
          <div className="lf-editor lv-work__editor" data-kind={kind}>
            <Suspense
              fallback={
                <div className="lv-work__loading">
                  <Skeleton height={24} width="40%" />
                  <Skeleton height={180} width="100%" />
                </div>
              }
            >
              <Editor
                key={work.fileId}
                room={live.room}
                orgId={org.id}
                artifact={artifact}
                readOnly
                locale={i18n.language}
                search={search}
                onSearch={onSearch}
                following={following}
                onStopFollowing={onStopFollowing}
                onSelection={noopSelection}
              />
            </Suspense>
          </div>
        ) : (
          <div className="lv-work__loading">
            <Skeleton height={24} width="40%" />
            <Skeleton height={180} width="100%" />
          </div>
        )}
      </div>
    </section>
  );
}
