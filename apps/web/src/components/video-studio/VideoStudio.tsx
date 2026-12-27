import { useVideoReviews } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { Button, Icon, PageHeader, SearchField, Spinner } from "@dougbot/ui";
import type { StudioApi, StudioProject, StudioSummary } from "@dougbot/ui/app-api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useWhen } from "@/components/video-review/ReviewRounds";
import { running, stageLabel } from "./storyboard";
import "./studio.css";

const LazyProduction = lazy(() => import("./Production").then((m) => ({ default: m.Production })));
const LazyStudioBrief = lazy(() => import("./StudioBrief").then((m) => ({ default: m.StudioBrief })));

type Door = "create" | "edit" | "resume";
type Selection = { id: string; created?: StudioProject };

type Navigation = { onClose: () => void; project?: string; films?: boolean; onSelect?: (id?: string) => void };
export function VideoStudio({ onClose, ...navigation }: Navigation) {
  const { org } = useOrg();
  const { studio } = useApi();
  const { i18n } = useTranslation();
  const pt = i18n.language.startsWith("pt");
  return (
    <div className="page page--full vs-page" key={org.id}>
      <div className="vs-room">
        {studio ? (
          <Studio api={studio} pt={pt} onClose={onClose} {...navigation} />
        ) : (
          <PageHeader
            title={pt ? "Studio de Vídeo indisponível" : "Video studio unavailable"}
            lead={<Button icon="chevronLeft" aria-label={pt ? "Voltar" : "Back"} onClick={onClose} />}
          />
        )}
      </div>
    </div>
  );
}

function Studio({ api, pt, onClose, project, films, onSelect }: Navigation & { api: StudioApi; pt: boolean }) {
  const { org, me } = useOrg();
  const [local, setLocal] = useState<Selection | null>(null);
  const selection = onSelect ? (project ? (local?.id === project ? local : { id: project }) : null) : local;
  const select = (next: Selection | null) => {
    setLocal(next);
    onSelect?.(next?.id);
  };
  const mayCreate = can(org, "assign_work") && can(org, "upload_files");
  const initialDoor: Door = mayCreate && !films ? "create" : "resume";
  const [door, setDoor] = useState<Door>(initialDoor);
  const [briefMounted, setBriefMounted] = useState(initialDoor !== "resume");
  const [busy, setBusy] = useState(false);
  const pickDoor = (next: Door) => {
    if (next !== "resume") setBriefMounted(true);
    setDoor(next);
  };
  const list = useQuery({
    queryKey: ["org", org.id, "video-studio", me.user.id],
    queryFn: () => api.list(org.id),
    enabled: !selection && door === "resume",
    staleTime: 0,
    refetchInterval: (query) => (query.state.data?.some(running) ? 5000 : false),
  });
  if (selection)
    return (
      <Suspense fallback={<Spinner />}>
        <LazyProduction
          api={api}
          pt={pt}
          selection={selection}
          back={() => {
            pickDoor("resume");
            select(null);
          }}
        />
      </Suspense>
    );
  const projects = list.data ?? [];
  const doors = [
    {
      value: "create",
      icon: "sparkle",
      label: pt ? "Criar do zero" : "Create from scratch",
      text: pt ? "Da ideia ao roteiro e às cenas." : "From an idea to a script and scenes.",
    },
    {
      value: "edit",
      icon: "video",
      label: pt ? "Editar meu material" : "Edit my footage",
      text: pt ? "Monte um corte com seus vídeos." : "Make a cut from your videos.",
    },
    {
      value: "resume",
      icon: "layers",
      label: pt ? "Continuar produção" : "Resume production",
      text: pt ? "Projetos salvos e revisão por cenas." : "Saved projects and scene review.",
    },
  ] as const;
  return (
    <>
      <PageHeader
        title={pt ? "Studio de Vídeo" : "Video Studio"}
        meta="Sonetol Plus"
        lead={
          <Button size="sm" icon="chevronLeft" aria-label={pt ? "Voltar" : "Back"} disabled={busy} onClick={onClose} />
        }
      />
      <div className="vs-doors">
        {doors.map(({ value, icon, label, text }) => (
          <button
            type="button"
            className="vs-door vd-card"
            key={value}
            aria-pressed={door === value}
            aria-label={label}
            disabled={busy || (!mayCreate && value !== "resume")}
            onClick={() => pickDoor(value)}
          >
            <span className="vs-illustration" data-door={value} aria-hidden="true">
              <Icon name={icon} size={20} />
            </span>
            <span className="vs-door-copy">
              <strong>{label}</strong>
              <span className="small muted">{text}</span>
            </span>
            {door === value && <Icon name="check" size={16} />}
          </button>
        ))}
      </div>
      {!mayCreate && (
        <p className="small muted">
          {pt
            ? "Para produzir vídeos, peça acesso para delegar trabalho e enviar arquivos."
            : "Ask for permission to assign work and upload files to produce videos."}
        </p>
      )}
      {briefMounted && (
        <div hidden={door === "resume"}>
          <Suspense fallback={<Spinner />}>
            <LazyStudioBrief
              api={api}
              footage={door === "edit"}
              busy={busy}
              setBusy={setBusy}
              pt={pt}
              onCreated={(created) => select({ id: created.id, created })}
            />
          </Suspense>
        </div>
      )}
      {door === "resume" && (
        <>
          <ReviewLibrary pt={pt} />
          {list.isError && <ErrorState error={list.error} onRetry={() => void list.refetch()} />}
          {list.isPending && <Spinner />}
          {list.isSuccess && !projects.length && (
            <div className="vs-card vd-card vs-line">
              <p>{pt ? "Você ainda não iniciou uma produção." : "You haven’t started a project yet."}</p>
              {mayCreate && (
                <Button variant="primary" icon="plus" onClick={() => pickDoor("create")}>
                  {pt ? "Novo vídeo" : "New video"}
                </Button>
              )}
            </div>
          )}
          {projects.length > 0 && <Projects projects={projects} pt={pt} open={(id) => select({ id })} />}
        </>
      )}
    </>
  );
}

function Projects({ projects, pt, open }: { projects: StudioSummary[]; pt: boolean; open: (id: string) => void }) {
  const [search, setSearch] = useState("");
  const when = useWhen();
  const label = pt ? "Buscar por título ou cliente" : "Search by title or client";
  const filtered = projects.filter((p) => `${p.title} ${p.client}`.toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <div className="vs-card vd-card vs-stack">
      <SearchField
        value={search}
        aria-label={label}
        placeholder={label}
        onChange={(e) => setSearch(e.target.value)}
        clearLabel={pt ? "Limpar busca" : "Clear search"}
        onClear={() => setSearch("")}
      />
      {!filtered.length && <p className="muted">{pt ? "Nenhum projeto encontrado." : "No matching projects."}</p>}
      <ul className="vs-projects">
        {filtered.map((p) => (
          <li key={p.id}>
            <button type="button" onClick={() => open(p.id)}>
              <span className="vs-project-name">
                <strong>{p.title || (pt ? "Sem título" : "Untitled")}</strong>
                {p.client && <span className="small muted">{p.client}</span>}
              </span>
              <span className="vs-stage" data-stage={p.stage}>
                {running(p) && <Spinner size={12} />}
                {stageLabel(p, pt)}
              </span>
              <time className="small muted" dateTime={p.updatedAt}>
                {when(p.updatedAt)}
              </time>
              <Icon name="chevronRight" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ReviewLibrary({ pt }: { pt: boolean }) {
  const { org } = useOrg();
  const reviews = useVideoReviews(org.id);
  const videos = reviews.data?.filter((r) => r.medium === "video" && r.artifactId && r.status !== "archived") ?? [];
  if (!videos.length) return null;
  return (
    <details className="vs-card vd-card vs-details">
      <summary>
        {pt ? "Revisar cenas de outros vídeos" : "Review scenes from other videos"} · {videos.length}
      </summary>
      <div className="vs-stack">
        {videos.map((r) => (
          <Button key={r.id} asChild icon="video">
            <Link to="/org/$orgId/video-studio/review/$reviewId" params={{ orgId: org.id, reviewId: r.id }}>
              {r.title} · V{r.version}
            </Link>
          </Button>
        ))}
      </div>
    </details>
  );
}
