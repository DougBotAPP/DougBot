import { useAgents } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Button, CheckboxPill, Field, Input, Locked, RadioCard, RadioGroup, Select, Textarea } from "@dougbot/ui";
import type { StudioApi, StudioProject, StudioStart, StudioTeam } from "@dougbot/ui/app-api";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";

import { DropFile, Progress } from "@/components/video-review/delivery-parts";
import { useReviewWords } from "@/components/video-review/words";

type ArtifactsClient = ReturnType<typeof useApi>["artifacts"];

async function uploadStudioBatch(
  artifacts: ArtifactsClient,
  orgId: string,
  batch: File[],
  sent: WeakMap<File, string>,
  signal: AbortSignal,
  setProgress: (next: { i: number; n: number; share: number } | undefined) => void,
) {
  const ids: string[] = [];
  for (const [index, file] of batch.entries()) {
    const cached = sent.get(file);
    if (cached) {
      ids.push(cached);
      continue;
    }
    const onProgress = (share: number) => setProgress({ i: index + 1, n: batch.length, share });
    onProgress(0);
    const uploaded = await artifacts.upload(orgId, file, { signal, onProgress });
    sent.set(file, uploaded.id);
    signal.throwIfAborted();
    ids.push(uploaded.id);
  }
  setProgress(undefined);
  return ids;
}

function buildStudioStart(params: {
  footage: boolean;
  local: boolean;
  language: StudioStart["language"];
  briefText: string;
  client: string;
  remember: boolean;
  aspect: StudioStart["aspect"];
  preference: StudioStart["preference"];
  count: number;
  bible: string;
  ids: string[];
  mode: StudioStart["mode"];
  team: StudioTeam;
  voice: string;
}): StudioStart {
  const { footage, local, language, briefText, client, remember, aspect, preference, count, bible, ids, mode, team } =
    params;
  const fallback =
    language === "pt"
      ? "Monte um vídeo na ordem dos arquivos e corte as pausas."
      : "Join the files in order and trim pauses.";
  const trimmedClient = client.trim();
  const trimmedVoice = params.voice.trim();
  return {
    brief: local
      ? language === "pt"
        ? "Junte os vídeos e remova as pausas."
        : "Join the videos and trim pauses."
      : briefText.trim() || fallback,
    client: trimmedClient,
    remember: !!trimmedClient && remember,
    language,
    aspect,
    preference,
    count,
    bible: local ? "" : bible,
    sources: footage ? ids : [],
    mode: footage ? mode : "plan",
    ...(!footage && ids[0] ? { referenceId: ids[0] } : {}),
    ...(!local && Object.keys(team).length ? { team } : {}),
    ...(!local && trimmedVoice ? { voice: trimmedVoice } : {}),
  };
}

interface Props {
  api: StudioApi;
  footage: boolean;
  busy: boolean;
  setBusy: (value: boolean) => void;
  pt: boolean;
  onCreated: (project: StudioProject) => void;
}

const roles = ["writer", "director", "editor", "reviewer"] as const;
function Team({ pt, team, change }: { pt: boolean; team: StudioTeam; change: (team: StudioTeam) => void }) {
  const { org } = useOrg();
  const agents = useAgents(org.id);
  const names = {
    writer: pt ? "Roteiro" : "Writer",
    director: pt ? "Direção" : "Director",
    editor: pt ? "Edição" : "Editor",
    reviewer: pt ? "Revisão" : "Reviewer",
  };
  const options = [
    { value: "", label: pt ? "Automático" : "Automatic" },
    ...(agents.data ?? []).map((agent) => ({
      value: agent.id,
      label: shownName(agent.name),
      leading: <AgentAvatar agentId={agent.id} name={shownName(agent.name)} size="sm" />,
    })),
  ];
  return (
    <div className="vs-fields">
      {roles.map((role) => (
        <Field key={role} label={names[role]}>
          <Select
            options={options}
            value={team[role] ?? ""}
            onValueChange={(value) => {
              const next = { ...team };
              if (value) next[role] = value;
              else delete next[role];
              change(next);
            }}
          />
        </Field>
      ))}
    </div>
  );
}

function Reference({ image, pt, clear }: { image: File; pt: boolean; clear: () => void }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!URL.createObjectURL) return;
    const next = URL.createObjectURL(image);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [image]);
  return (
    <div className="vs-file">
      {url && <img className="vs-reference" alt="" src={url} />}
      <span>{image.name}</span>
      <Button size="sm" icon="trash" aria-label={pt ? "Remover imagem" : "Remove image"} onClick={clear} />
    </div>
  );
}

export function StudioBrief({ api, footage, busy, setBusy, pt, onCreated }: Props) {
  const { org } = useOrg();
  const { artifacts } = useApi();
  const { t } = useTranslation();
  const w = useReviewWords().team;
  const id = useId();
  const [advanced, setAdvanced] = useState(false);
  const [files, setFiles] = useState<{ file: File; id: string }[]>([]);
  const [image, setImage] = useState<File>();
  const [brief, setBrief] = useState({ create: "", edit: "" });
  const [client, setClient] = useState("");
  const [remember, setRemember] = useState(false);
  const [aspect, setAspect] = useState<StudioStart["aspect"]>("16:9");
  const [language, setLanguage] = useState<StudioStart["language"]>(pt ? "pt" : "en");
  const [preference, setPreference] = useState<StudioStart["preference"]>("balanced");
  const [team, setTeam] = useState<StudioTeam>({});
  const [bible, setBible] = useState("");
  const [voice, setVoice] = useState("");
  const [count, setCount] = useState("4");
  const [mode, setMode] = useState<StudioStart["mode"]>("auto");
  const [failure, setFailure] = useState<{ footage: boolean; error: string }>();
  const error = failure?.footage === footage ? failure.error : null;
  const setError = (error: string | undefined) => setFailure(error ? { footage, error } : undefined);
  const [progress, setProgress] = useState<{ i: number; n: number; share: number }>();
  const controller = useRef<AbortController | null>(null);
  const sent = useRef(new WeakMap<File, string>());
  useEffect(() => () => controller.current?.abort(), []);
  const local = footage && mode === "local";
  const key = footage ? "edit" : "create";

  const choices = [
    {
      value: "auto",
      title: pt ? "Corte com IA" : "AI cut",
      description: pt ? "A IA analisa amostras e monta o vídeo." : "AI reviews samples and assembles the cut.",
    },
    {
      value: "local",
      title: pt ? "Remover pausas" : "Trim pauses",
      description: pt
        ? "Junta os vídeos em ordem e corta silêncios, sem IA."
        : "Join clips in order and trim silence without AI.",
    },
    {
      value: "plan",
      title: pt ? "Revisar o plano" : "Review the plan",
      description: pt ? "Ajuste as cenas antes da montagem." : "Fine-tune each scene before rendering.",
    },
  ] as const;
  const validate = (items: File[]) => {
    if (!footage) {
      if (items.some((file) => !/[.](png|jpe?g|webp)$/i.test(file.name)))
        return pt ? "Escolha uma imagem JPEG, PNG ou WebP." : "Choose a JPEG, PNG or WebP image.";
      if (items.some((file) => file.size > 12 * 1024 ** 2))
        return pt ? "A imagem deve ter até 12 MB." : "Images must be at most 12 MB.";
      return;
    }
    if (items.length > 20) return pt ? "Escolha até 20 vídeos." : "Select up to 20 videos.";
    if (items.some((file) => !/[.](mp4|mov|m4v|webm|mkv|avi|mxf)$/i.test(file.name))) return w.notVideo;
    const large = items.find((file) => file.size > 2 * 1024 ** 3);
    if (large) return w.tooBig(large.name);
    if (items.reduce((sum, file) => sum + file.size, 0) > 8 * 1024 ** 3)
      return pt ? "Selecione até 8 GB de vídeos no total." : "Select up to 8 GB of videos in total.";
  };
  const addFiles = (picked: File[]) => {
    if (busy) return;
    const next = footage ? [...files.map((f) => f.file), ...picked] : picked;
    const refusal = validate(next);
    if (refusal) {
      setError(refusal);
      return;
    }
    setError(undefined);
    if (footage) setFiles([...files, ...picked.map((file) => ({ file, id: crypto.randomUUID() }))]);
    else setImage(next[0]);
  };
  const ready = footage ? files.length > 0 : !!brief.create.trim();
  const submit = async () => {
    if (!ready || busy || invalidCount || invalidVoice || controller.current) return;
    const batch = footage ? files.map((f) => f.file) : image ? [image] : [];
    const cancel = new AbortController();
    controller.current = cancel;
    setError(undefined);
    setBusy(true);
    const briefText = brief[key];
    const sceneCount = footage ? files.length : Number(count);
    try {
      const ids = await uploadStudioBatch(artifacts, org.id, batch, sent.current, cancel.signal, setProgress);
      const input = buildStudioStart({
        footage,
        local,
        language,
        briefText,
        client,
        remember,
        aspect,
        preference,
        count: sceneCount,
        bible,
        ids,
        mode,
        team,
        voice,
      });
      onCreated(await api.create(org.id, input));
    } catch (e) {
      if (!cancel.signal.aborted) setError(errorText(t, e));
    }
    controller.current = null;
    setProgress(undefined);
    setBusy(false);
  };
  const invalidCount = !footage && (!Number.isInteger(Number(count)) || Number(count) < 1 || Number(count) > 40);
  const invalidVoice = !local && !!voice.trim() && !/^[a-zA-Z0-9_-]{1,100}$/.test(voice.trim());
  return (
    <form
      className="vs-card vd-card vs-stack"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Locked when={busy}>
        {footage && (
          <>
            <DropFile
              label={
                files.length
                  ? pt
                    ? "Adicionar vídeos"
                    : "Add videos"
                  : pt
                    ? "Arraste ou escolha seus vídeos"
                    : "Drop or select videos"
              }
              multiple
              accept="video/*,.mp4,.mov,.m4v,.webm,.mkv,.avi,.mxf"
              busy={busy}
              onFiles={addFiles}
              hint={
                pt ? "Até 20 vídeos, 2 GB por arquivo e 8 GB no total" : "Up to 20 videos, 2 GB per file and 8 GB total"
              }
            />
            {files.length > 0 && (
              <ol className="vs-files">
                {files.map(({ file, id }, i) => (
                  <li className="vs-file" key={id}>
                    <span className="vs-number">{String(i + 1).padStart(2, "0")}</span>
                    <span>{file.name}</span>
                    <Button
                      icon="trash"
                      size="sm"
                      aria-label={`${pt ? "Remover" : "Remove"} ${file.name}`}
                      onClick={() => {
                        setFiles(files.filter((_, index) => i !== index));
                        setError(undefined);
                      }}
                    />
                  </li>
                ))}
              </ol>
            )}
            <RadioGroup
              className="vs-modes"
              aria-label={pt ? "Como editar" : "Editing mode"}
              value={mode}
              onValueChange={setMode}
            >
              {choices.map((choice) => (
                <RadioCard
                  {...choice}
                  key={choice.value}
                  id={`${id}-${choice.value}`}
                  checked={mode === choice.value}
                />
              ))}
            </RadioGroup>
          </>
        )}
        {!local && (
          <Field
            label={
              footage
                ? pt
                  ? "Instruções de edição (opcional)"
                  : "Editing notes (optional)"
                : pt
                  ? "Que vídeo você quer criar?"
                  : "What video would you like to make?"
            }
          >
            <Textarea
              value={brief[key]}
              rows={footage ? 2 : 4}
              maxLength={4000}
              required={!footage}
              placeholder={
                footage
                  ? pt
                    ? "Abra com 5 segundos do segundo vídeo e corte as pausas."
                    : "Start with 5 seconds of the second video and trim pauses."
                  : pt
                    ? "Um teaser de 20 segundos para uma cafeteria nova, do primeiro grão ao café na mesa."
                    : "A 20-second teaser for a new café, from the first bean to a cup on the table."
              }
              onChange={(e) => setBrief({ ...brief, [key]: e.target.value })}
            />
          </Field>
        )}
        <div className="vs-line">
          <Button
            size="sm"
            icon="settings"
            aria-expanded={advanced}
            aria-controls={`${id}-options`}
            onClick={() => setAdvanced(!advanced)}
            disabled={advanced && (invalidCount || invalidVoice)}
          >
            {pt ? "Opções avançadas" : "Advanced options"}
          </Button>
          <span className="small muted">
            {aspect}
            {!footage && ` · ${count} ${pt ? (count === "1" ? "cena" : "cenas") : count === "1" ? "scene" : "scenes"}`}
          </span>
        </div>
        <div id={`${id}-options`} hidden={!advanced}>
          <div className="vs-stack">
            <div className="vs-fields">
              <Field label={pt ? "Formato" : "Aspect ratio"}>
                <Select
                  value={aspect}
                  onValueChange={setAspect}
                  options={[
                    { value: "16:9", label: pt ? "Horizontal · 16:9" : "Landscape · 16:9" },
                    { value: "9:16", label: pt ? "Vertical · 9:16" : "Portrait · 9:16" },
                    { value: "1:1", label: pt ? "Quadrado · 1:1" : "Square · 1:1" },
                  ]}
                />
              </Field>
              {!local && (
                <>
                  {!footage && (
                    <Field
                      label={pt ? "Cenas" : "Scenes"}
                      error={invalidCount && (pt ? "Escolha de 1 a 40 cenas." : "Choose 1 to 40 scenes.")}
                    >
                      <Input
                        type="number"
                        min={1}
                        max={40}
                        step={1}
                        required
                        value={count}
                        onChange={(e) => setCount(e.target.value)}
                      />
                    </Field>
                  )}
                  <Field label={pt ? "Idioma do vídeo" : "Video language"}>
                    <Select
                      value={language}
                      onValueChange={setLanguage}
                      options={[
                        { value: "pt", label: "Português" },
                        { value: "en", label: "English" },
                      ]}
                    />
                  </Field>
                  {!footage && (
                    <Field label={pt ? "Prioridade" : "Priority"}>
                      <Select
                        value={preference}
                        onValueChange={setPreference}
                        options={[
                          { value: "economy", label: pt ? "Economia" : "Lower cost" },
                          { value: "balanced", label: pt ? "Equilíbrio" : "Balanced" },
                          { value: "quality", label: pt ? "Qualidade" : "Quality" },
                        ]}
                      />
                    </Field>
                  )}
                </>
              )}
            </div>
            <div className="vs-fields vs-clients">
              <Field label={pt ? "Cliente" : "Client"}>
                <Input value={client} maxLength={120} onChange={(e) => setClient(e.target.value)} />
              </Field>
              <CheckboxPill
                id={`${id}-remember`}
                checked={remember && !!client.trim()}
                disabled={!client.trim()}
                onCheckedChange={setRemember}
              >
                {pt ? "Lembrar preferências deste cliente" : "Remember this client’s preferences"}
              </CheckboxPill>
            </div>
            {!local && (
              <>
                <Field label={pt ? "Guia de personagens e estilo" : "Character and style guide"}>
                  <Textarea rows={2} maxLength={4000} value={bible} onChange={(e) => setBible(e.target.value)} />
                </Field>
                {!footage &&
                  (image ? (
                    <Reference image={image} pt={pt} clear={() => setImage(undefined)} />
                  ) : (
                    <DropFile
                      label={pt ? "Adicionar imagem de referência" : "Add a reference image"}
                      hint="PNG, JPEG, WebP · 12 MB"
                      accept="image/png,image/jpeg,image/webp"
                      busy={busy}
                      onFiles={addFiles}
                    />
                  ))}
                <div className="vs-actions">
                  {(
                    [
                      ["", pt ? "Sem voz" : "No voice"],
                      ["studio-female", pt ? "Voz feminina" : "Female voice"],
                      ["studio-male", pt ? "Voz masculina" : "Male voice"],
                    ] as const
                  ).map(([id, name]) => (
                    <Button
                      key={name}
                      type="button"
                      size="sm"
                      aria-pressed={voice === id}
                      variant={voice === id ? "primary" : "default"}
                      onClick={() => setVoice(id)}
                    >
                      {name}
                    </Button>
                  ))}
                </div>
                <Field
                  label={pt ? "ID da voz ElevenLabs (opcional)" : "ElevenLabs voice ID (optional)"}
                  example={pt ? "A ElevenLabs cobra a narração à parte." : "ElevenLabs bills narration separately."}
                  error={invalidVoice && (pt ? "Confira o ID da voz." : "Check the voice ID.")}
                >
                  <Input
                    value={voice === "studio-female" || voice === "studio-male" ? "" : voice}
                    maxLength={100}
                    onChange={(e) => setVoice(e.target.value)}
                  />
                </Field>
                {advanced && <Team pt={pt} team={team} change={setTeam} />}
              </>
            )}
          </div>
        </div>
      </Locked>
      {!advanced && !local && voice.trim() && (
        <p className="small muted">
          {pt ? "A ElevenLabs cobra a narração à parte." : "ElevenLabs bills narration separately."}
        </p>
      )}
      {error && (
        <p className="vs-alert" role="alert">
          {error}
        </p>
      )}
      {progress && (
        <Progress
          share={progress.share}
          label={w.uploading(progress.i, progress.n, Math.round(progress.share * 100))}
          onCancel={() => controller.current?.abort()}
        />
      )}
      <div className="vs-line vs-submit">
        <span className="small muted">
          {!footage
            ? pt
              ? "Confira o roteiro e os créditos antes de produzir."
              : "Review the script and credits before production."
            : mode === "plan"
              ? pt
                ? "Você decide os cortes antes de produzir."
                : "Choose your cuts before rendering."
              : pt
                ? "O vídeo vai direto para revisão."
                : "The video goes straight to review."}
          {!local && (pt ? " A IA pode gerar custos." : " AI charges may apply.")}
        </span>
        <Button
          type="submit"
          variant="primary"
          icon={footage ? "video" : "sparkle"}
          disabled={!ready || invalidCount || invalidVoice}
          loading={busy}
        >
          {footage && mode !== "plan"
            ? local
              ? pt
                ? "Montar sem IA"
                : "Edit without AI"
              : pt
                ? "Editar com IA"
                : "Edit with AI"
            : pt
              ? "Criar roteiro"
              : "Create storyboard"}
        </Button>
      </div>
    </form>
  );
}
