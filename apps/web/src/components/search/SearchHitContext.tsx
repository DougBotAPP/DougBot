import type { SearchHit } from "@dougbot/client";
import { useSearchContext } from "@dougbot/client/lib/search-context";
import { Button, SwapLabel } from "@dougbot/ui";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import "./search.css";

function SearchHitContextExpanded({
  orgId,
  hit,
  children,
  jump,
  onCollapse,
}: {
  orgId: string;
  hit: SearchHit;
  children: ReactNode;
  jump: ReactNode;
  onCollapse: () => void;
}) {
  const { t } = useTranslation();
  const context = useSearchContext(t, orgId, hit, true);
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
        <Button size="sm" aria-expanded onClick={onCollapse}>
          <SwapLabel
            icon="chevronDown"
            altIcon="chevronUp"
            label={t("searchPage.context.show")}
            alt={t("searchPage.context.hide")}
            showAlt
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

/**
 * Keep the marked message and its own jump target in place while the neighbours load. Mounts `useSearchContext` (and
 * its query observer) only once expanded so unexpanded result lists create zero query observers.
 */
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
  const [expanded, setExpanded] = useState(false);
  if (!expanded) {
    return (
      <div className="search-context">
        {children}
        <div className="search-context__actions ac-acts">
          <Button size="sm" aria-expanded={false} onClick={() => setExpanded(true)}>
            <SwapLabel
              icon="chevronDown"
              altIcon="chevronUp"
              label={t("searchPage.context.show")}
              alt={t("searchPage.context.hide")}
              showAlt={false}
            />
          </Button>
          {jump}
        </div>
      </div>
    );
  }
  return (
    <SearchHitContextExpanded orgId={orgId} hit={hit} jump={jump} onCollapse={() => setExpanded(false)}>
      {children}
    </SearchHitContextExpanded>
  );
}
