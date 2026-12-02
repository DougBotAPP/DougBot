import { createFileRoute, notFound } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { ClientPortalApp, type ClientView } from "@/pages/client-portal/ClientPortalApp";
import { loadSample, sampleActions, sampleFiles } from "@/pages/client-portal/sample";
import type { ClientPortalData } from "@/pages/client-portal/types";
import { WORDS } from "@/pages/client-portal/words";

/**
 * The client's page of the approval portal with a sample, development builds only: `?tela=` opens one screen
 * (`aprovar`, `calendario`, `postados`, `post`), `post=` a post, `marcar=1` the pin mode, `compor=1` the mark's sheet,
 * `geral=1` the general request, `v=` a version, `avisos=1` the notices, `en=1` the page in English.
 */
export const Route = createFileRoute("/dev/portal-cliente")({
  beforeLoad: () => {
    if (!import.meta.env.DEV) throw notFound();
  },
  component: function DevClientPortal() {
    const [data, setData] = useState<ClientPortalData | null>(null);
    const [urls, setUrls] = useState<Map<string, string>>(new Map());
    const latest = useRef<ClientPortalData | null>(null);
    latest.current = data;
    useEffect(() => {
      void loadSample().then((sample) => {
        setUrls(sample.urls);
        setData(sample.data);
      });
    }, []);
    const actions = useMemo(
      () =>
        sampleActions(
          () => latest.current as ClientPortalData,
          (next) => setData(next),
        ),
      [],
    );
    if (!data) return null;
    const q = new URLSearchParams(window.location.search);
    const tela = q.get("tela") ?? "aprovar";
    const start: ClientView =
      tela === "post"
        ? {
            post: q.get("post") ?? data.posts[0]?.id ?? "",
            ...(q.get("v") ? { version: Number(q.get("v")) } : {}),
            marking: q.get("marcar") === "1",
            compose: q.get("compor") === "1",
            general: q.get("geral") === "1",
          }
        : { tab: tela === "calendario" ? "calendar" : tela === "postados" ? "posted" : "approve" };
    const locale = q.get("en") === "1" ? "en" : "pt-BR";
    return (
      <ClientPortalApp
        data={data}
        files={sampleFiles(urls)}
        actions={actions}
        w={WORDS[locale]}
        locale={locale}
        now={Date.parse("2026-12-01T21:00:00-03:00")}
        start={start}
        bell={q.get("avisos") === "1"}
      />
    );
  },
});
