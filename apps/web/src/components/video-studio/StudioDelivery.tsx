import { can } from "@dougbot/client/lib/permissions";
import { Button, Field, Input, Select, Textarea } from "@dougbot/ui";
import type { StudioAction, StudioAspect, StudioCadence, StudioProject } from "@dougbot/ui/app-api";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useOrg } from "@/components/org-context";
import { masterOf } from "./storyboard";

type Props = { project: StudioProject; pt: boolean; busy: boolean; act: (a: StudioAction) => Promise<void> };
type Format = Extract<StudioAction, { kind: "derive" }>["format"];

const DATE_FMT_PT = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "medium" });
const DATE_FMT_EN = new Intl.DateTimeFormat("en", { dateStyle: "short", timeStyle: "medium" });
const formatLocalDate = (value: string | Date, pt: boolean) =>
  (pt ? DATE_FMT_PT : DATE_FMT_EN).format(typeof value === "string" ? new Date(value) : value);

function Variants({ project, pt, busy, act }: Props) {
  const { org } = useOrg();
  const [format, setFormat] = useState<Format>("short");
  const [aspect, setAspect] = useState<StudioAspect>("9:16");
  const [scene, setScene] = useState(0);
  const [language, setLanguage] = useState<"pt" | "en">(project.input.language === "pt" ? "en" : "pt");
  const names = {
    short: "Short",
    trailer: "Trailer",
    translation: pt ? "Tradução" : "Translation",
    master: pt ? "Vídeo principal" : "Main video",
  };
  const options = Object.entries(names)
    .filter(([k]) => k !== "master")
    .map(([value, label]) => ({ value, label }));
  const translate = format === "translation";
  const scenes = project.review?.scenes ?? [];
  const versions = project.outputs.filter((o) => o.kind !== "master");
  return (
    <details className="vs-details">
      <summary>
        {pt ? "Cortes e outros idiomas" : "Clips and languages"}
        {versions.length > 0 && ` · ${versions.length}`}
      </summary>
      <div className="vs-stack">
        <div className="vs-fields">
          <Field label={pt ? "Novo vídeo" : "New video"}>
            <Select value={format} onValueChange={(v) => setFormat(v as Format)} options={options} />
          </Field>
          <Field label={pt ? "Formato" : "Aspect ratio"}>
            <Select
              value={aspect}
              onValueChange={(v) => setAspect(v as StudioAspect)}
              options={["9:16", "16:9", "1:1"].map((value) => ({ value, label: value }))}
            />
          </Field>
          {translate && (
            <Field label={pt ? "Traduzir para" : "Translate to"}>
              <Select
                value={language}
                onValueChange={(v) => setLanguage(v as "pt" | "en")}
                options={[
                  { value: "pt", label: "Português" },
                  { value: "en", label: "English" },
                ]}
              />
            </Field>
          )}
          {format === "short" && (
            <Field label={pt ? "Cena de origem" : "Source scene"}>
              <Select
                value={String(scene)}
                onValueChange={(s) => setScene(Number(s))}
                options={scenes.map((s, i) => ({ value: String(i), label: `${i + 1} · ${s.label}` }))}
              />
            </Field>
          )}
        </div>
        <div className="vs-line">
          <span className="small muted">
            {translate
              ? project.input.voice
                ? pt
                  ? "Traduz o roteiro e grava a narração. A IA e a voz podem gerar cobranças."
                  : "Translates the script and records narration. AI and voice charges may apply."
                : pt
                  ? "Traduz as legendas ou o roteiro para texto na tela. A IA pode gerar cobranças."
                  : "Translates captions or narration into on-screen text. AI charges may apply."
              : format === "short"
                ? pt
                  ? "Até 60 segundos a partir da cena escolhida."
                  : "Up to 60 seconds from the chosen scene."
                : pt
                  ? "Até seis segundos de cada cena do início, meio e fim."
                  : "Up to six seconds each from the beginning, middle and end."}
          </span>
          <Button
            disabled={busy || !scenes.length}
            onClick={() =>
              void act({
                kind: "derive",
                format,
                aspect,
                scene: format === "short" ? scene : 0,
                ...(translate ? { language } : {}),
              })
            }
          >
            {pt ? "Criar e enviar à Revisão" : "Create and send to Review"}
          </Button>
        </div>
        {versions.map((o) => (
          <div key={o.reviewId} className="vs-line">
            <span>
              {names[o.kind]} · {o.aspect} · {formatLocalDate(o.createdAt, pt)}
            </span>
            <Button size="sm" asChild>
              <Link
                to="/org/$orgId/video-studio/review/$reviewId"
                search={{ project: project.id }}
                params={{ orgId: org.id, reviewId: o.reviewId }}
              >
                {pt ? "Revisar" : "Review"}
              </Link>
            </Button>
          </div>
        ))}
      </div>
    </details>
  );
}

function Schedule({ project, pt, busy, act }: Props) {
  const [cadence, setCadence] = useState<StudioCadence>(project.cadence === "off" ? "weekly" : project.cadence);
  const [first, setFirst] = useState("");
  const next = new Date(first);
  return (
    <details className="vs-details">
      <summary>
        {pt ? "Próximos episódios" : "Next episodes"}
        {project.nextAt && ` · ${formatLocalDate(project.nextAt, pt)}`}
      </summary>
      <div className="vs-stack">
        <div className="vs-fields">
          <Field label={pt ? "Repetir" : "Repeat"}>
            <Select
              value={cadence}
              onValueChange={(v) => setCadence(v as StudioCadence)}
              options={[
                { value: "weekly", label: pt ? "Toda semana" : "Every week" },
                { value: "daily", label: pt ? "Todo dia" : "Every day" },
              ]}
            />
          </Field>
          <Field label={pt ? "Primeiro roteiro no seu horário local" : "First storyboard in your local time"}>
            <Input type="datetime-local" value={first} onChange={(e) => setFirst(e.target.value)} />
          </Field>
        </div>
        <span className="small muted">
          {pt
            ? "A IA prepara um novo roteiro a cada ciclo. O uso do modelo pode ter custo. Cada vídeo espera sua aprovação do orçamento."
            : "AI prepares a new storyboard each cycle. Model charges may apply. Each video needs your budget approval."}
        </span>
        <div className="vs-actions">
          {project.nextAt && (
            <Button disabled={busy} onClick={() => void act({ kind: "schedule", cadence: "off" })}>
              {pt ? "Parar série" : "Stop series"}
            </Button>
          )}
          <Button
            disabled={busy || !(next.getTime() > Date.now())}
            onClick={() => void act({ kind: "schedule", cadence, firstAt: next.toISOString() })}
          >
            {project.nextAt
              ? pt
                ? "Atualizar agenda"
                : "Update schedule"
              : pt
                ? "Agendar roteiros"
                : "Schedule storyboards"}
          </Button>
        </div>
      </div>
    </details>
  );
}

function Results({ project, act, pt, busy }: Props) {
  const base = project.metrics;
  const [views, setViews] = useState(String(base?.views ?? ""));
  const [retention, setRetention] = useState(String(base?.retention ?? ""));
  const [drop, setDrop] = useState(base?.dropAtMs !== undefined ? String(base.dropAtMs / 1000) : "");
  const [notes, setNotes] = useState(base?.notes ?? "");
  const duration = (masterOf(project)?.durationMs ?? 0) / 1000;
  return (
    <details className="vs-details">
      <summary>
        {pt ? "Desempenho do vídeo" : "Video performance"}
        {base && ` · ${base.retention}%`}
      </summary>
      <form
        className="vs-stack"
        onSubmit={(e) => {
          e.preventDefault();
          void act({
            kind: "metrics",
            metrics: {
              views: Number(views),
              retention: Number(retention),
              notes,
              ...(drop ? { dropAtMs: Math.round(Number(drop) * 1000) } : {}),
            },
          });
        }}
      >
        <span className="small muted">
          {project.input.remember && project.client
            ? pt
              ? "Os resultados informados orientam os próximos roteiros desse cliente."
              : "These results guide this client’s next storyboards."
            : pt
              ? "Estes dados ficam apenas neste projeto."
              : "These results stay in this project."}
        </span>
        <div className="vs-fields">
          <Field label={pt ? "Visualizações" : "Views"}>
            <Input
              required
              type="number"
              min={1}
              max={1e12}
              step={1}
              value={views}
              onChange={(e) => setViews(e.target.value)}
            />
          </Field>
          <Field label={pt ? "Retenção média (%)" : "Average retention (%)"}>
            <Input
              required
              type="number"
              min={0}
              max={100}
              step="any"
              value={retention}
              onChange={(e) => setRetention(e.target.value)}
            />
          </Field>
          <Field label={pt ? "Ponto de queda (s)" : "Drop-off point (s)"}>
            <Input
              type="number"
              min={0}
              max={duration}
              step="any"
              value={drop}
              onChange={(e) => setDrop(e.target.value)}
            />
          </Field>
        </div>
        <Field label={pt ? "O que funcionou?" : "What worked?"}>
          <Textarea rows={2} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <div className="vs-actions">
          <Button type="submit" disabled={busy}>
            {pt ? "Salvar resultados" : "Save results"}
          </Button>
        </div>
      </form>
    </details>
  );
}

export function StudioDelivery(props: Props) {
  const { project } = props;
  const { org } = useOrg();
  const main = masterOf(project);
  const versions = project.outputs.filter((o) => o.kind === "master");
  const elapsed = versions[0]
    ? Math.max(0, Math.round((Date.parse(versions[0].createdAt) - Date.parse(project.createdAt)) / 60000))
    : 0;
  const count =
    project.review?.status === "approved"
      ? project.review.scenes.length
      : (project.review?.scenes.filter((s) => s.approved).length ?? 0);
  return (
    <>
      {main && (
        <div className="vs-line small muted">
          <span>
            {props.pt ? "Até a primeira versão" : "Time to first cut"} · {elapsed || "< 1"} min
          </span>
          <span>
            {props.pt ? "Versões" : "Versions"} · {versions.length}
          </span>
          {!!project.review?.scenes.length && (
            <span>
              {props.pt ? "Cenas aprovadas" : "Approved scenes"} · {count}/{project.review.scenes.length}
            </span>
          )}
        </div>
      )}
      {main && <Variants {...props} />}
      {(can(org, "manage_routines") || project.nextAt) && !project.input.sources.length && !!project.board && (
        <Schedule {...props} />
      )}
      {main && <Results key={main.artifactId} {...props} />}
    </>
  );
}
