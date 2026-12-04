import type { MeetingLibraryItem } from "@dougbot/client";
import { useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Chip, EmptyState, Icon, SearchField, Segmented, Skeleton, Toolbar } from "@dougbot/ui";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { dateTime, minutesLabel, msStamp, PLATFORM_NAMES, SESSION_STATUS_NAMES } from "./hub-format";
import { SummaryPanel } from "./SummaryPanel";

type PlatformFilter = "all" | "google_meet" | "microsoft_teams";

/**
 * Transcrições & Atas (docs/adr/doug-0127-meetings-hub.md): every meeting the bot was in, in the conversations the
 * person reads, searched by title, people or what was said; one opens its transcript beside the list.
 */
export function LibraryTab() {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const [q, setQ] = useState("");
  const [platform, setPlatform] = useState<PlatformFilter>("all");
  const [openId, setOpenId] = useState<string | null>(null);
  const search = useDeferredValue(q.trim());

  const query = useQuery({
    queryKey: ["meetings", org.id, "library", search, platform],
    enabled: Boolean(api.meetings?.library),
    queryFn: () =>
      api.meetings!.library!(org.id, {
        q: search || undefined,
        platform: platform === "all" ? undefined : platform,
        limit: 100,
      }),
    placeholderData: keepPreviousData,
  });
  const sessions = query.data?.sessions ?? [];
  const open = sessions.find((s) => s.id === openId) ?? null;

  return (
    <div className="mh-library" data-open={open ? "" : undefined}>
      <div className="mh-library__list">
        <Toolbar
          label="Filtrar reuniões"
          search={
            <SearchField
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onClear={() => setQ("")}
              clearLabel="Limpar busca"
              placeholder="Buscar por título, pessoa ou fala"
              aria-label="Buscar reuniões"
            />
          }
        >
          <Segmented
            size="sm"
            label="Plataforma"
            value={platform}
            onValueChange={setPlatform}
            options={[
              { value: "all", label: "Todas" },
              { value: "google_meet", label: "Meet" },
              { value: "microsoft_teams", label: "Teams" },
            ]}
          />
        </Toolbar>
        {query.isPending ? (
          <Skeleton height={120} />
        ) : query.isError ? (
          <EmptyState size="panel" title="Não deu para carregar">
            {errorText(t, query.error)}
          </EmptyState>
        ) : sessions.length === 0 ? (
          search || platform !== "all" ? (
            <EmptyState
              size="panel"
              title="Nada encontrado"
              actions={
                <Button
                  onClick={() => {
                    setQ("");
                    setPlatform("all");
                  }}
                >
                  Limpar filtros
                </Button>
              }
            />
          ) : (
            <EmptyState size="page" agent title="Nenhuma reunião transcrita ainda">
              Quando o Doug entra numa reunião, a transcrição e a ata ficam aqui.
            </EmptyState>
          )
        ) : (
          <ul className="mh-list">
            {sessions.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  className="mh-session"
                  aria-current={s.id === openId ? "true" : undefined}
                  onClick={() => setOpenId(s.id === openId ? null : s.id)}
                >
                  <span className="mh-session__title">{s.title || s.urlLabel}</span>
                  <span className="mh-meeting__meta">
                    <span>{dateTime(s.startedAt ?? s.createdAt, i18n.language)}</span>
                    <span>{PLATFORM_NAMES[s.platform]}</span>
                    {s.durationSeconds > 0 && <span>{minutesLabel(s.durationSeconds)}</span>}
                    <span>{s.segmentCount} falas</span>
                    <span>{SESSION_STATUS_NAMES[s.status] ?? s.status}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {open && <SessionDetail item={open} onClose={() => setOpenId(null)} />}
    </div>
  );
}

function SessionDetail({ item, onClose }: { item: MeetingLibraryItem; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const [find, setFind] = useState("");
  const live = !["ended", "interrupted", "failed"].includes(item.status);
  const detail = useQuery({
    queryKey: ["meetings", org.id, "session", item.id],
    queryFn: () => api.meetings!.get(org.id, item.id, 200),
    refetchInterval: live ? 8_000 : false,
  });
  const needle = find.trim().toLowerCase();
  const segments = (detail.data?.recentSegments ?? []).filter(
    (s) => !needle || s.text.toLowerCase().includes(needle) || s.speakerName.toLowerCase().includes(needle),
  );

  return (
    <aside className="mh-detail" aria-label={item.title || item.urlLabel}>
      <header className="mh-detail__head">
        <div>
          <h2 className="mh-detail__title">{item.title || item.urlLabel}</h2>
          <div className="mh-meeting__meta">
            <span>{dateTime(item.startedAt ?? item.createdAt, i18n.language)}</span>
            <span>{PLATFORM_NAMES[item.platform]}</span>
            <span>{item.urlLabel}</span>
            {item.durationSeconds > 0 && <span>{minutesLabel(item.durationSeconds)}</span>}
          </div>
        </div>
        <Button size="sm" variant="ghost" icon="close" aria-label="Fechar transcrição" onClick={onClose} />
      </header>
      <div className="mh-detail__facts">
        <Chip icon={live ? "sound" : "check"} tone={live ? "info" : "neutral"}>
          {SESSION_STATUS_NAMES[item.status] ?? item.status}
        </Chip>
        {item.transcriptArtifactId && (
          <Link
            to="/org/$orgId/drive/$fileId"
            params={{ orgId: org.id, fileId: item.transcriptArtifactId }}
            className="mh-detail__drive"
          >
            <Icon name="drive" />
            Ata e transcrição no Drive
          </Link>
        )}
      </div>
      {item.participants.length > 0 && (
        <p className="mh-detail__people">
          <strong>Participantes vistos:</strong> {item.participants.map((p) => p.name).join(", ")}
        </p>
      )}
      {!live && detail.data && <SummaryPanel key={detail.data.id} session={detail.data} />}
      <SearchField
        size="sm"
        value={find}
        onChange={(e) => setFind(e.target.value)}
        onClear={() => setFind("")}
        clearLabel="Limpar busca"
        placeholder="Buscar na transcrição"
        aria-label="Buscar na transcrição"
      />
      {detail.isPending ? (
        <Skeleton height={120} />
      ) : detail.isError ? (
        <p className="mh-error">{errorText(t, detail.error)}</p>
      ) : segments.length === 0 ? (
        <p className="mh-muted">{needle ? "Nada com esse termo." : "Sem falas transcritas."}</p>
      ) : (
        <ol className="mh-transcript">
          {segments.map((s) => (
            <li key={s.id} className="mh-seg" data-kind={s.kind}>
              <span className="mh-seg__at">{msStamp(s.startMs)}</span>
              <span className="mh-seg__who">{s.speakerName || "Sistema"}</span>
              <span className="mh-seg__text">{s.text}</span>
            </li>
          ))}
        </ol>
      )}
    </aside>
  );
}
