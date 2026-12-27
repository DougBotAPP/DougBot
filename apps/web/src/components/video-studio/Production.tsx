import { timecode } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { can } from "@dougbot/client/lib/permissions";
import { Button, Dialog, DialogBody, DialogFooter, Icon, PageHeader, Spinner } from "@dougbot/ui";
import type { StudioAction, StudioApi, StudioBoard, StudioOutput, StudioProject } from "@dougbot/ui/app-api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { StudioDelivery } from "./StudioDelivery";
import { creditsLabel, draftConflict, locked, masterOf, running, stageLabel } from "./storyboard";

const LazyBoardEditor = lazy(() => import("./BoardEditor").then((m) => ({ default: m.BoardEditor })));

interface Props {
  api: StudioApi;
  selection: { id: string; created?: StudioProject };
  back: () => void;
  pt: boolean;
}

export function Production({ api, selection, back, pt }: Props) {
  const { org, me } = useOrg();
  const { t } = useTranslation();
  const toast = useToast();
  const cache = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ board: StudioBoard; revision: number }>();
  const mayCreate = can(org, "assign_work") && can(org, "upload_files");
  const [discard, setDiscard] = useState(false);
  const writing = useRef(false);
  const key = ["org", org.id, "video-studio", me.user.id, selection.id];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api.get(org.id, selection.id),
    initialData: selection.created,
    gcTime: 0,
    enabled: !busy,
    refetchInterval: ({ state: { data } }) => (data && running(data) ? 2000 : data?.review ? 15000 : false),
    staleTime: 1000,
  });
  const project = query.data;
  const master = project && masterOf(project);
  const layoutChanged = !!master && project?.review?.scenes.length !== project?.board?.scenes.length;
  const conflict = !!(draft && project && draftConflict(project, draft.revision, draft.board));
  const showProgress = project && (running(project) || project.stage === "failed" || project.stage === "stopped");
  const latest = project?.outputs.at(-1)?.artifactId;
  useEffect(() => {
    if (latest) void cache.invalidateQueries({ queryKey: ["org", org.id, "video-reviews"] });
  }, [cache, org.id, latest]);
  const act = async (action: StudioAction) => {
    if (!project || writing.current || conflict || (draft && action.kind !== "save" && action.kind !== "quote")) return;
    writing.current = true;
    setBusy(true);
    const savedMsg = pt ? "Roteiro salvo" : "Storyboard saved";
    try {
      await cache.cancelQueries({ queryKey: key });
      const next = await api.act(org.id, project.id, project.revision, action);
      cache.setQueryData(key, next);
      setDraft(undefined);
      if (action.kind === "save") toast.show(savedMsg, "success");
    } catch (error) {
      toast.show(errorText(t, error), "error");
      void query.refetch();
    }
    writing.current = false;
    setBusy(false);
  };
  return (
    <>
      <PageHeader
        title={project?.title || (pt ? "Studio de Vídeo" : "Video Studio")}
        lead={
          <Button
            icon="chevronLeft"
            size="sm"
            disabled={busy}
            aria-label={pt ? "Voltar às produções" : "Back to projects"}
            onClick={() => (draft ? setDiscard(true) : back())}
          />
        }
        meta={
          project &&
          [project.client, project.input.aspect, !showProgress && stageLabel(project, pt)].filter(Boolean).join(" · ")
        }
        metaLive
      />
      {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
      {query.isPending && <Spinner />}
      {project && (
        <>
          {conflict && (
            <div role="alert" className="vs-line vs-alert">
              {pt
                ? "A versão ou as aprovações mudaram. Descarte suas alterações para ver o roteiro atualizado."
                : "The version or approvals changed. Discard your changes to see the latest storyboard."}
              <Button onClick={() => setDraft(undefined)}>{pt ? "Descartar alterações" : "Discard changes"}</Button>
            </div>
          )}
          {master && <Master project={project} output={master} pt={pt} dirty={!!draft} />}
          {showProgress ? (
            <ProgressPanel
              project={project}
              pt={pt}
              act={act}
              busy={busy || !!draft || (!mayCreate && !running(project))}
            />
          ) : null}
          {(project.memory || project.input.remember || project.spent > 0) && (
            <details className="vs-details">
              <summary>{pt ? "Memória e uso" : "Memory and usage"}</summary>
              <div className="vs-stack">
                {project.input.remember && (
                  <p className="vs-memory">
                    {project.memory ||
                      (pt ? "Ainda não há histórico para este cliente." : "No prior history for this client.")}
                  </p>
                )}
                <span className="small muted">
                  {pt ? "Créditos usados" : "Spent"} · {creditsLabel(project.spent, pt)}
                </span>
              </div>
            </details>
          )}
          {layoutChanged && (
            <p role="alert" className="vs-alert">
              {pt
                ? "Os capítulos mudaram. Em Revisar cenas, escolha Remontar uma cópia para editar a nova divisão."
                : "Chapters changed. In Review scenes, choose Recut a copy to edit this breakdown."}
            </p>
          )}
          {project.board && !running(project) && (
            <Suspense fallback={<Spinner />}>
              <LazyBoardEditor
                project={project}
                board={draft?.board ?? project.board}
                canEdit={mayCreate && !conflict && !layoutChanged}
                pt={pt}
                busy={busy || query.isError}
                dirty={!!draft}
                edit={(board) => setDraft({ revision: draft?.revision ?? project.revision, board })}
                act={act}
              />
            </Suspense>
          )}
          <StudioDelivery
            project={project}
            act={act}
            busy={busy || !!draft || running(project) || !mayCreate}
            pt={pt}
          />
        </>
      )}
      {discard && (
        <Dialog
          open
          title={pt ? "Descartar alterações?" : "Discard changes?"}
          onOpenChange={setDiscard}
          closeLabel={pt ? "Cancelar" : "Cancel"}
          width={420}
        >
          <DialogBody>
            {pt ? "O roteiro volta à última versão salva." : "The storyboard will return to its last saved version."}
          </DialogBody>
          <DialogFooter>
            <Button onClick={() => setDiscard(false)}>{pt ? "Continuar editando" : "Keep editing"}</Button>
            <Button variant="danger" onClick={back}>
              {pt ? "Descartar" : "Discard"}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}

function Master({
  project,
  output,
  pt,
  dirty,
}: {
  project: StudioProject;
  output: StudioOutput;
  pt: boolean;
  dirty: boolean;
}) {
  const { org } = useOrg();
  const { artifacts } = useApi();
  const review = project.review;
  const cover = output.coverId;
  const [missing, setMissing] = useState<string>();
  return (
    <section className="vs-card vd-card vs-stack">
      <div className="vs-master">
        {missing !== output.artifactId ? (
          <img
            onError={() => setMissing(output.artifactId)}
            className="vs-cover"
            loading="lazy"
            src={artifacts.pictureUrl(org.id, cover ?? output.artifactId, { size: cover ? "tile" : "thumb" })}
            alt=""
          />
        ) : (
          <div className="vs-cover">
            <Icon name="video" size={20} />
          </div>
        )}
        <div className="vs-stack">
          <div>
            <h2 className="ac-captop">
              {pt ? "Vídeo principal" : "Main video"} · V{output.version}
            </h2>
            <span className="small muted">
              {timecode(output.durationMs)} · {output.aspect}
            </span>
          </div>
          <div className="vs-actions">
            <Button asChild variant="primary">
              <Link
                to="/org/$orgId/video-studio/review/$reviewId"
                params={{ orgId: org.id, reviewId: output.reviewId }}
                search={{ project: project.id }}
                target={dirty ? "_blank" : "_self"}
              >
                <Icon name="play" />
                {pt ? "Revisar cenas" : "Review scenes"}
              </Link>
            </Button>
            <Button asChild>
              <Link
                to="/org/$orgId/review/$reviewId"
                params={{ orgId: org.id, reviewId: output.reviewId }}
                target={dirty ? "_blank" : "_self"}
              >
                <Icon name="external" />
                {pt ? "Abrir na Revisão" : "Open in Review"}
              </Link>
            </Button>
            <Button asChild>
              <a download href={artifacts.fileUrl(org.id, output.artifactId)}>
                <Icon name="download" />
                {pt ? "Baixar MP4" : "Download MP4"}
              </a>
            </Button>
            {cover && (
              <Button asChild>
                <a download href={artifacts.fileUrl(org.id, cover)}>
                  <Icon name="download" />
                  {pt ? "Capa" : "Cover"}
                </a>
              </Button>
            )}
          </div>
        </div>
      </div>
      {locked(project) && (
        <p className="vs-hint">
          <Icon name="lock" />
          {review?.status === "approved"
            ? pt
              ? "Vídeo aprovado"
              : "Video approved"
            : pt
              ? "Edição bloqueada na Revisão"
              : "Editing locked in Review"}
        </p>
      )}
      {!!review?.notes.length && (
        <div>
          <h3>{pt ? "Notas da revisão" : "Review notes"}</h3>
          <div className="vs-notes">{review.notes.join("\n")}</div>
        </div>
      )}
    </section>
  );
}

function failureText(error: string, pt: boolean) {
  if (!pt) return error;
  if (/model that can read images/i.test(error)) return "Escolha uma IA que leia imagens ou monte o vídeo sem IA.";
  if (/wallet|credits?|video model|price/i.test(error))
    return "Confira o modelo de vídeo, a referência e o saldo de créditos.";
  if (/approved|boundaries|review|replaced/i.test(error)) return "Confira a versão e as cenas aprovadas na Revisão.";
  if (/voice|narration|ffmpeg|render/i.test(error)) return "Confira os arquivos de vídeo e a configuração da voz.";
  if (/data protection/i.test(error)) return "A proteção de dados do espaço bloqueou o conteúdo.";
  if (/generation|provider/i.test(error)) return "Confira se o serviço de geração de vídeo está disponível.";
  if (/source|footage|files|AI settings/i.test(error)) return "Confira os arquivos de origem e as configurações de IA.";
  return "Não foi possível concluir esta etapa. O projeto continua salvo.";
}

function ProgressPanel({
  project,
  pt,
  act,
  busy,
}: {
  project: StudioProject;
  pt: boolean;
  act: (action: StudioAction) => Promise<void>;
  busy: boolean;
}) {
  const active = running(project);
  const done = (project.framesOnly ? (project.frames ?? []) : project.clips).filter(Boolean).length;
  const total = project.board?.scenes.length ?? 0;
  const fallback =
    !masterOf(project) && !project.spent && !!project.input.sources.length && project.input.mode !== "local";
  return (
    <div className="vs-card vd-card vs-stack">
      <div className="vs-line">
        <div role="status" className="vs-stack">
          <strong className="vs-hint">
            {active ? <Spinner size={16} /> : <Icon name="stop" />}
            {stageLabel(project, pt)}
          </strong>
          {project.stage === "generating" && total > 0 && (
            <span>{pt ? `${done} de ${total} cenas prontas` : `${done} of ${total} scenes ready`}</span>
          )}
          {active && (
            <span className="small muted">
              {pt ? "Pode sair e voltar a esta produção depois." : "You can leave and return to this project later."}
            </span>
          )}
          {project.error && <span className="vs-alert">{failureText(project.error, pt)}</span>}
        </div>
        <div className="vs-actions">
          {active ? (
            <Button disabled={busy} icon="stop" onClick={() => void act({ kind: "stop" })}>
              {pt ? "Cancelar produção" : "Cancel production"}
            </Button>
          ) : (
            <>
              <Button icon="replay" disabled={busy || locked(project)} onClick={() => void act({ kind: "retry" })}>
                {pt ? "Tentar novamente" : "Retry"}
              </Button>
              {fallback && (
                <Button disabled={busy} onClick={() => void act({ kind: "local" })}>
                  {pt ? "Montar sem IA" : "Edit without AI"}
                </Button>
              )}
            </>
          )}
        </div>
      </div>
      {project.stage === "generating" && total > 0 && (
        <progress
          className="vs-progress"
          aria-label={pt ? "Cenas prontas" : "Completed scenes"}
          value={done}
          max={total}
        />
      )}
    </div>
  );
}
