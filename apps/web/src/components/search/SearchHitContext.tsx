import type { SearchHit } from "@dougbot/client";
import { useSearchContext } from "@dougbot/client/lib/search-context";
import { markTerms } from "@dougbot/client/lib/search-filters";
import { Button, SwapLabel } from "@dougbot/ui";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import "./search.css";

export function markedHit(text: string, terms: readonly string[]) {
  return markTerms(text, terms).map((s, i) =>
    s.mark ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: segments of one fixed text
      <mark key={i} className="search-hit__mark">
        {s.text}
      </mark>
    ) : (
      s.text
    ),
  );
}

/** Keep the marked message and its own jump target in place while the neighbours load. */
export function SearchHitContext({
  orgId,
  hit,
  children,
  jump,
}: {
  orgId: string;
  hit: SearchHit;
  children: ReactNode;
  jump: ReactNode;
}) {
  const { t } = useTranslation();
  const context = useSearchContext(t, orgId, hit);
  const neighbour = (line: typeof context.before) =>
    line && (
      <div className="search-context__line small muted">
        {line.name && <b>{line.name} </b>}
        {line.text}
      </div>
    );
  return (
    <div className="search-context">
      {neighbour(context.before)}
      {children}
      {neighbour(context.after)}
      {context.status && (
        <div role="status" className="search-context__line small muted">
          {context.status}
        </div>
      )}
      <div className="search-context__actions ac-acts">
        <Button size="sm" aria-expanded={context.expanded} onClick={context.toggle}>
          <SwapLabel
            icon="chevronDown"
            altIcon="chevronUp"
            label={t("searchPage.context.show")}
            alt={t("searchPage.context.hide")}
            showAlt={context.expanded}
          />
        </Button>
        {context.retry && (
          <Button size="sm" onClick={context.retry}>
            {t("common.retry")}
          </Button>
        )}
        {jump}
      </div>
    </div>
  );
}
