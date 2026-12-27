import {
  CheckboxPill,
  Field,
  Icon,
  Input,
  Locked,
  Select,
  Textarea,
  VideoPlayer,
  type VideoPlayerLabels,
} from "@dougbot/ui";
import type { StudioPrice, StudioProject, StudioScene } from "@dougbot/ui/app-api";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { creditsLabel, masterOf } from "./storyboard";

/** The video player's words in the active language (inlined to avoid pulling FileView into VideoStudio). */
function useVideoLabels(): VideoPlayerLabels {
  const { t } = useTranslation();
  return useMemo(
    () => ({
      play: t("files.video.play"),
      pause: t("files.video.pause"),
      replay: t("files.video.replay"),
      seek: t("files.video.seek"),
      volume: t("files.video.volume"),
      mute: t("files.video.mute"),
      unmute: t("files.video.unmute"),
      speed: (speed: number) => t("files.video.speed", { speed }),
      fullscreen: t("files.video.fullscreen"),
      exitFullscreen: t("files.video.exitFullscreen"),
      open: t("files.video.open"),
    }),
    [t],
  );
}

interface Props {
  scene: StudioScene;
  project: StudioProject;
  preview?: string | null;
  asset: string | null | undefined;
  price: StudioPrice | null | undefined;
  frozen: boolean;
  pt: boolean;
  patch: (change: Partial<StudioScene>) => void;
}

function Monitor({ project, scene, asset, preview, price, pt }: Omit<Props, "patch" | "frozen">) {
  const { org } = useOrg();
  const api = useApi();
  const labels = useVideoLabels();
  const [unavailable, fail] = useState(false);
  const reference = preview ?? project.input.referenceId;
  const fragment =
    scene.sourceIndex === undefined
      ? ""
      : `#t=${(scene.startMs ?? 0) / 1000}${scene.endMs === undefined ? "" : `,${scene.endMs / 1000}`}`;
  return (
    <div className="vs-monitor">
      <div className="vs-screen" data-aspect={project.input.aspect}>
        {unavailable ? (
          <span className="small">{pt ? "Prévia indisponível" : "Preview unavailable"}</span>
        ) : asset ? (
          <VideoPlayer
            variant="viewer"
            name={scene.label}
            labels={labels}
            src={api.artifacts.fileUrl(org.id, asset) + fragment}
            onFailed={() => fail(true)}
          />
        ) : reference ? (
          <img
            src={api.artifacts.pictureUrl(org.id, reference, { size: "tile" })}
            alt={preview ? (pt ? "Prévia da cena" : "Scene preview") : pt ? "Imagem de referência" : "Reference image"}
            onError={() => fail(true)}
          />
        ) : (
          <div className="vs-viewfinder">
            <Icon name="frame" size={20} />
            <strong>{scene.label}</strong>
            <span>{pt ? "Cena a gerar" : "Planned shot"}</span>
          </div>
        )}
      </div>
      {!asset && reference && (
        <span className="small muted">
          {preview ? (pt ? "Prévia da cena" : "Scene preview") : pt ? "Imagem de referência" : "Reference image"}
        </span>
      )}
      {asset && (
        <span className="small muted">
          {scene.sourceIndex === undefined
            ? pt
              ? "Clipe gerado"
              : "Generated clip"
            : pt
              ? "Vídeo original"
              : "Original footage"}
        </span>
      )}
      {price && (
        <span className="vs-hint">
          {price.model} · {price.quality} · {creditsLabel(price.credits, pt)}
        </span>
      )}
    </div>
  );
}

function Trim({ project, scene, pt, patch }: Pick<Props, "project" | "scene" | "pt" | "patch">) {
  const id = useId();
  const source = project.sources[scene.sourceIndex ?? -1];
  const start = scene.startMs ?? 0;
  const end = scene.endMs ?? source?.durationMs ?? 0;
  const max = (source?.durationMs ?? 0) / 1000;
  const bounds = (startMs: number, endMs: number) => ({ startMs, endMs, seconds: (endMs - startMs) / 1000 });
  if (!project.sources.length)
    return <span className="small muted">{pt ? "Vídeo de origem indisponível" : "Source video unavailable"}</span>;
  return (
    <>
      <Field label={pt ? "Vídeo de origem" : "Source video"}>
        <Select
          disabled={!!masterOf(project)}
          value={source ? String(scene.sourceIndex) : ""}
          placeholder={pt ? "Escolha o vídeo" : "Choose a video"}
          options={project.sources.map((file, i) => ({ value: String(i), label: `${i + 1} · ${file.name}` }))}
          onValueChange={(value) => {
            const index = Number(value);
            const next = project.sources[index];
            if (next) patch({ sourceIndex: index, ...bounds(0, next.durationMs) });
          }}
        />
      </Field>
      <div className="vs-pair">
        <Field label={pt ? "Entrada (s)" : "In (s)"}>
          <Input
            type="number"
            step={0.001}
            min={0}
            max={max}
            value={start / 1000}
            onChange={(e) => patch(bounds(Math.round(Number(e.target.value) * 1000), end))}
          />
        </Field>
        <Field label={pt ? "Saída (s)" : "Out (s)"}>
          <Input
            type="number"
            step={0.001}
            min={0}
            max={max}
            value={end ? end / 1000 : ""}
            onChange={(e) => patch(bounds(start, Math.round(Number(e.target.value) * 1000)))}
          />
        </Field>
      </div>
      <CheckboxPill id={id} checked={!!scene.trimSilence} onCheckedChange={(trimSilence) => patch({ trimSilence })}>
        {pt ? "Remover pausas" : "Trim pauses"}
      </CheckboxPill>
    </>
  );
}

export function SceneEditor({ project, scene, asset, preview, price, frozen, pt, patch }: Props) {
  const footage = !!project.input.sources.length;
  return (
    <div className="vs-editor">
      <div className="vs-stack">
        <Monitor
          preview={preview}
          project={project}
          asset={asset}
          scene={scene}
          price={price}
          pt={pt}
          key={asset ?? preview}
        />
        {footage && (
          <Locked when={frozen}>
            <Trim project={project} scene={scene} pt={pt} patch={patch} />
          </Locked>
        )}
      </div>
      <div className="vs-stack">
        <Locked when={frozen}>
          <div className={footage ? "vs-stack" : "vs-shot-title"}>
            <Field label={pt ? "Nome da cena" : "Scene name"}>
              <Input required maxLength={120} value={scene.label} onChange={(e) => patch({ label: e.target.value })} />
            </Field>
            {!footage && (
              <Field label={pt ? "Duração (s)" : "Duration (s)"} example="3–10 s">
                <Input
                  required
                  type="number"
                  min={3}
                  max={10}
                  step={1}
                  value={scene.seconds || ""}
                  onChange={(e) => patch({ seconds: Number(e.target.value) })}
                />
              </Field>
            )}
          </div>
          <Field
            label={footage ? (pt ? "Intenção do corte" : "Cut direction") : pt ? "Imagem e ação" : "Shot and action"}
          >
            <Textarea
              rows={3}
              maxLength={1500}
              value={scene.prompt}
              onChange={(e) => patch({ prompt: e.target.value })}
            />
          </Field>
          <Field label={pt ? "Câmera" : "Camera"}>
            <Input maxLength={400} value={scene.camera} onChange={(e) => patch({ camera: e.target.value })} />
          </Field>
          <Field
            label={pt ? "Narração" : "Narration"}
            example={
              !project.input.voice &&
              !!scene.narration &&
              (pt
                ? "Sem voz selecionada, a narração fica apenas no roteiro."
                : "Without a voice, narration stays in the script.")
            }
          >
            <Textarea
              rows={2}
              maxLength={500}
              value={scene.narration}
              onChange={(e) => patch({ narration: e.target.value })}
            />
          </Field>
          <Field label={pt ? "Legenda" : "Caption"}>
            <Input maxLength={200} value={scene.caption ?? ""} onChange={(e) => patch({ caption: e.target.value })} />
          </Field>
        </Locked>
      </div>
    </div>
  );
}
