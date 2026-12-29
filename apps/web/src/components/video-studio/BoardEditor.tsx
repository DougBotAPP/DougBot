import { timecode } from "@dougbot/client";
import { Button, Dialog, DialogBody, DialogFooter, Field, Icon, Input, Locked, Textarea } from "@dougbot/ui";
import type { StudioAction, StudioBoard, StudioProject, StudioScene } from "@dougbot/ui/app-api";
import { storyboardFrames } from "@dougbot/ui/studio-frames";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { useStoryFrames } from "@/components/video-review/StoryFrames";
import { SceneEditor } from "./SceneEditor";
import { creditsLabel, duration, invalidShot, locked, masterOf, quotedCredits, sameScene } from "./storyboard";

interface Props {
  project: StudioProject;
  board: StudioBoard;
  dirty: boolean;
  busy: boolean;
  canEdit: boolean;
  pt: boolean;
  edit: (board: StudioBoard) => void;
  act: (action: StudioAction) => Promise<void>;
}

function assetOf(project: StudioProject, scene: StudioScene, index: number) {
  return scene.sourceIndex !== undefined ? project.input.sources[scene.sourceIndex] : project.clips[index];
}

const Thumbnail = memo(function Thumbnail({ id }: { id: string | undefined }) {
  const { org } = useOrg();
  const api = useApi();
  const [failed, setFailed] = useState(false);
  return id && !failed ? (
    <img
      alt=""
      loading="lazy"
      src={api.artifacts.pictureUrl(org.id, id, { size: "thumb" })}
      onError={() => setFailed(true)}
    />
  ) : (
    <Icon name="frame" size={20} />
  );
});

const SceneTile = memo(function SceneTile({
  index,
  shot,
  thumbId,
  frameSrc,
  frameTime,
  chosen,
  isLocked,
  changed,
  credit,
  pt,
  onJump,
}: {
  index: number;
  shot: StudioScene;
  thumbId: string | undefined;
  frameSrc: string | undefined;
  frameTime: number | undefined;
  chosen: boolean;
  isLocked: boolean;
  changed: boolean;
  credit: number | null;
  pt: boolean;
  onJump: (index: number) => void;
}) {
  return (
    <li>
      <button
        type="button"
        className="vs-shot"
        aria-pressed={chosen}
        aria-label={`${pt ? "Cena" : "Scene"} ${index + 1} · ${shot.label}`}
        aria-describedby={`vs-price-${index}`}
        onClick={() => onJump(index)}
      >
        <span className="vs-frame">
          <Thumbnail id={thumbId} key={thumbId} />
          {frameSrc !== undefined && frameTime !== undefined && (
            <canvas
              key={`${frameSrc}#${frameTime}`}
              data-src={frameSrc}
              data-time={frameTime}
              width={280}
              height={158}
            />
          )}
          <span className="vs-marker">{String(index + 1).padStart(2, "0")}</span>
          {isLocked ? <Icon name="lock" /> : changed ? <Icon name="edit" /> : null}
        </span>
        <span className="vs-shot-label">{shot.label}</span>
        <span id={`vs-price-${index}`} className="small muted">
          {timecode(duration(shot) * 1000)}
          {credit !== null && ` · ${creditsLabel(credit, pt)}`}
        </span>
      </button>
    </li>
  );
});

export function BoardEditor({ project, board, dirty, busy, pt, edit, act, canEdit }: Props) {
  const api = useApi();
  const { org } = useOrg();
  const strip = useRef<HTMLOListElement>(null);
  const [selected, setSelected] = useState(0);
  const [confirm, setConfirm] = useState<{ revision: number; action: StudioAction }>();
  const scenes = board.scenes;
  const previews = useMemo(() => storyboardFrames(project, board), [project, board]);
  const at = Math.min(selected, scenes.length - 1);
  const scene = scenes[at];
  const framesAt = useMemo(
    () =>
      scenes.map((s) => {
        const id = s.sourceIndex === undefined ? null : project.input.sources[s.sourceIndex];
        if (!id) return null;
        const time = (s.startMs ?? 0) + Math.min(500, Math.round(duration(s) * 500));
        return { src: api.artifacts.fileUrl(org.id, id), time };
      }),
    [api, org.id, project.input.sources, scenes],
  );
  const framesKey = useMemo(
    () => (project.input.sources.length ? JSON.stringify(framesAt) : ""),
    [framesAt, project.input.sources.length],
  );
  useStoryFrames(strip, framesKey);
  const jump = useCallback((to: number) => {
    setSelected(to);
    strip.current?.children[to]?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, []);
  useEffect(() => {
    const rail = strip.current;
    if (!rail || typeof ResizeObserver === "undefined") return;
    const reveal = () => {
      const slot = rail.children[at] as HTMLElement | undefined;
      if (!slot) return;
      const area = rail.getBoundingClientRect();
      const bounds = slot.getBoundingClientRect();
      if (bounds.left < area.left || bounds.right > area.right)
        rail.scrollLeft += (bounds.left + bounds.right - area.left - area.right) / 2;
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [at]);

  if (!scene) return null;
  const master = masterOf(project);
  const fixed = locked(project) || !canEdit || scenes.every((_, i) => locked(project, i));
  const frozen = fixed || locked(project, at);
  const approved = project.review?.scenes.some((s) => s.approved);
  const credits = quotedCredits(project, dirty);
  const durationMs = Math.round(scenes.reduce((sum, s) => sum + duration(s), 0) * 1000);
  const bad = invalidShot(project, board);
  const invalid = bad >= 0 || !board.title.trim() || durationMs > 21600000;
  const generated = !project.input.sources.length;
  const patch = (delta: Partial<StudioScene>) => {
    if (!frozen) edit({ ...board, scenes: scenes.map((item, index) => (index === at ? { ...item, ...delta } : item)) });
  };
  const move = (to: number) => {
    const next = scenes.slice();
    next.splice(at, 1);
    next.splice(to, 0, scene);
    edit({ ...board, scenes: next });
    jump(to);
  };
  const picture = assetOf(project, scene, at);
  const quote = credits !== null ? project.prices?.[at] : null;
  const replan = confirm?.action.kind === "replan";
  const request = (action: StudioAction) => setConfirm({ revision: project.revision, action });
  const frames = !!project.framesOnly && credits !== null;
  const price = credits === null ? null : creditsLabel(credits, pt);
  const confirmTitle = frames
    ? pt
      ? "Gerar prévias das cenas?"
      : "Generate storyboard previews?"
    : replan
      ? pt
        ? "Refazer o roteiro?"
        : "Replan storyboard?"
      : pt
        ? "Produzir o vídeo?"
        : "Produce video?";
  return (
    <section className="vs-card vd-card vs-stack">
      <div className="vs-line">
        <h2>{pt ? "Roteiro visual" : "Storyboard"}</h2>
        <span className="vs-hint">
          <Icon name="clock" size={16} />
          {timecode(durationMs)} · {scenes.length}{" "}
          {pt ? (scenes.length === 1 ? "cena" : "cenas") : scenes.length === 1 ? "scene" : "scenes"}
        </span>
      </div>
      <details className="vs-details">
        <summary>{pt ? "Título, resumo e continuidade" : "Title, summary and continuity"}</summary>
        <div className="vs-stack">
          <Locked when={busy || fixed}>
            <Field label={pt ? "Título" : "Title"}>
              <Input
                required
                maxLength={200}
                value={board.title}
                onChange={(e) => edit({ ...board, title: e.target.value })}
              />
            </Field>
            <Field label={pt ? "Resumo" : "Summary"}>
              <Textarea
                rows={2}
                maxLength={4000}
                value={board.summary}
                onChange={(e) => edit({ ...board, summary: e.target.value })}
              />
            </Field>
            <Field
              label={pt ? "Guia de personagens e estilo" : "Character and style guide"}
              example={
                approved
                  ? pt
                    ? "Para alterar o guia, reabra as cenas aprovadas em Revisar cenas."
                    : "Reopen approved scenes in Review scenes to change this guide."
                  : generated
                    ? pt
                      ? "Mudar o guia gera todas as cenas de novo."
                      : "Changing the guide regenerates every scene."
                    : null
              }
            >
              <Textarea
                rows={3}
                disabled={!!approved}
                maxLength={4000}
                value={board.bible}
                onChange={(e) => edit({ ...board, bible: e.target.value })}
              />
            </Field>
          </Locked>
        </div>
      </details>
      <ol ref={strip} className="vs-strip" aria-label={pt ? "Cenas do vídeo" : "Video scenes"}>
        {scenes.map((shot, index) => {
          const thumbId = assetOf(project, shot, index) ?? previews?.[index] ?? project.input.referenceId;
          const frame = framesAt[index];
          const savedShot = project.board?.scenes[index];
          const changed = dirty && shot !== savedShot && !sameScene(shot, savedShot);
          return (
            <SceneTile
              // biome-ignore lint/suspicious/noArrayIndexKey: slots own approvals, clips and prices by position.
              key={index}
              index={index}
              shot={shot}
              thumbId={thumbId}
              frameSrc={frame?.src}
              frameTime={frame?.time}
              chosen={at === index}
              isLocked={locked(project, index)}
              changed={changed}
              credit={credits !== null ? (project.prices?.[index]?.credits ?? 0) : null}
              pt={pt}
              onJump={jump}
            />
          );
        })}
      </ol>
      <div className="vs-line">
        <div className="vs-actions vs-navigation">
          {scenes.length > 1 && (
            <Button
              size="sm"
              icon="chevronLeft"
              aria-label={pt ? "Cena anterior" : "Previous scene"}
              disabled={at === 0}
              onClick={() => jump(at - 1)}
            />
          )}
          <h3 aria-live="polite">
            {pt ? "Cena" : "Scene"} {at + 1} {frozen && <Icon inline name="lock" />}
          </h3>
          {scenes.length > 1 && (
            <Button
              size="sm"
              icon="chevronRight"
              aria-label={pt ? "Próxima cena" : "Next scene"}
              disabled={at === scenes.length - 1}
              onClick={() => jump(at + 1)}
            />
          )}
        </div>
        {!master && scenes.length > 1 && !fixed && (
          <div className="vs-actions">
            <Button
              size="sm"
              icon="chevronLeft"
              aria-label={pt ? "Mover cena para antes" : "Move scene earlier"}
              disabled={busy || at === 0}
              onClick={() => move(at - 1)}
            >
              {pt ? "Mover antes" : "Move earlier"}
            </Button>
            <Button
              size="sm"
              icon="chevronRight"
              aria-label={pt ? "Mover cena para depois" : "Move scene later"}
              disabled={busy || at === scenes.length - 1}
              onClick={() => move(at + 1)}
            >
              {pt ? "Mover depois" : "Move later"}
            </Button>
          </div>
        )}
        {frozen && !fixed && (
          <span className="small muted">{pt ? "Cena aprovada na Revisão" : "Scene approved in Review"}</span>
        )}
      </div>
      <SceneEditor
        scene={scene}
        patch={patch}
        pt={pt}
        project={project}
        asset={picture}
        preview={previews?.[at]}
        frozen={frozen || busy}
        price={quote}
        key={at}
      />
      {master && generated && !frozen && (
        <p className="small muted">
          {pt
            ? "Alterar a imagem, a câmera ou a duração gera só esta cena de novo."
            : "Changing the shot, camera or duration regenerates only this scene."}
        </p>
      )}
      {!fixed && (dirty || project.stage !== "ready") && (
        <>
          {invalid && (
            <div role="alert" className="vs-alert vs-line">
              {bad >= 0
                ? pt
                  ? `Confira o nome, a imagem e a duração da cena ${bad + 1}.`
                  : `Check the name, shot and timing of scene ${bad + 1}.`
                : !board.title.trim()
                  ? pt
                    ? "Informe um título."
                    : "Enter a title."
                  : pt
                    ? "O vídeo pode ter até 6 horas."
                    : "Videos can be up to 6 hours long."}
              {bad >= 0 && bad !== at && (
                <Button size="sm" onClick={() => jump(bad)}>
                  {pt ? "Ir para a cena" : "Go to scene"}
                </Button>
              )}
            </div>
          )}
          <div className="vs-line vs-cost">
            <strong className="vs-hint" aria-live="polite">
              {price !== null ? (
                <>
                  <Icon name="coin" />
                  Total · {price}
                </>
              ) : dirty ? (
                pt ? (
                  "Alterações sem salvar"
                ) : (
                  "Unsaved changes"
                )
              ) : pt ? (
                "Calcule os créditos antes de produzir."
              ) : (
                "Get a quote before production."
              )}
            </strong>
            <div className="vs-actions">
              {!master && !project.spent && project.input.mode === "plan" && !project.input.fromReview && (
                <Button disabled={busy || dirty} onClick={() => request({ kind: "replan" })}>
                  {pt ? "Refazer roteiro" : "Replan"}
                </Button>
              )}
              <Button disabled={busy || !dirty || invalid} onClick={() => void act({ kind: "save", board })}>
                {pt ? "Salvar" : "Save"}
              </Button>
              {generated &&
                !master &&
                !frames &&
                !project.clips.some(Boolean) &&
                (!previews?.length || previews.some((id) => !id)) && (
                  <Button
                    icon="image"
                    disabled={busy || invalid}
                    onClick={() => void act({ kind: "quote", board, framesOnly: true })}
                  >
                    {pt ? "Orçar prévias em imagens" : "Quote storyboard images"}
                  </Button>
                )}
              {project.stage === "failed" && credits === null && previews?.some(Boolean) && !master && (
                <Button
                  disabled={busy || invalid}
                  onClick={() => void act({ kind: "quote", board, skipPreviews: true })}
                >
                  {pt ? "Orçar vídeo sem usar as prévias" : "Quote video without previews"}
                </Button>
              )}
              {frames && (
                <Button disabled={busy || invalid} onClick={() => void act({ kind: "quote", board })}>
                  {pt ? "Orçar vídeo" : "Quote video"}
                </Button>
              )}
              {credits === null ? (
                <Button
                  variant="primary"
                  icon="coin"
                  disabled={busy || invalid}
                  onClick={() => void act({ kind: "quote", board })}
                >
                  {pt ? "Calcular créditos" : "Get quote"}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  icon="play"
                  disabled={busy || invalid}
                  onClick={() => request({ kind: "produce", credits, ...(frames ? { framesOnly: true } : {}) })}
                >
                  {frames
                    ? pt
                      ? "Gerar imagens"
                      : "Generate images"
                    : master
                      ? pt
                        ? "Produzir nova versão"
                        : "Produce new version"
                      : pt
                        ? "Produzir vídeo"
                        : "Produce video"}
                </Button>
              )}
            </div>
          </div>
        </>
      )}
      {confirm && confirm.revision === project.revision && !fixed && (
        <Dialog
          open
          width={440}
          title={confirmTitle}
          onOpenChange={(open) => {
            if (!open) setConfirm(undefined);
          }}
          closeLabel={pt ? "Cancelar" : "Cancel"}
        >
          <DialogBody>
            {replan ? (
              pt ? (
                "Isso substitui o roteiro atual por um novo."
              ) : (
                "This will replace the current storyboard."
              )
            ) : (
              <div className="vs-stack">
                <strong>
                  {board.title} · {price}
                </strong>
                <p>
                  {frames
                    ? pt
                      ? "Só as imagens estão incluídas. Confira cada cena antes de autorizar o vídeo."
                      : "Only images are included. Check each scene before approving the video."
                    : pt
                      ? "O vídeo será enviado para a equipe na Revisão."
                      : "The video will be sent to your team in Review."}
                </p>
                {!frames && project.input.voice && (
                  <p>{pt ? "A ElevenLabs cobra a narração à parte." : "ElevenLabs bills narration separately."}</p>
                )}
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <Button onClick={() => setConfirm(undefined)}>{pt ? "Cancelar" : "Cancel"}</Button>
            <Button
              variant="primary"
              disabled={busy || (!replan && credits === null)}
              onClick={() => {
                setConfirm(undefined);
                void act(confirm.action);
              }}
            >
              {replan ? (pt ? "Refazer roteiro" : "Replan") : pt ? `Confirmar · ${price}` : `Confirm · ${price}`}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </section>
  );
}
