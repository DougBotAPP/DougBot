import { searchChipLabel, typingOperator } from "@dougbot/client/lib/search-filters";
import { emptySearchLabel, useSearchAlternative } from "@dougbot/client/lib/search-recovery";
import { Button, DougSearch, EmptyState } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import type { WorkspaceSearch } from "@/hooks/useWorkspaceSearch";
import "./search.css";

function SearchAlternative({ ws }: { ws: WorkspaceSearch }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const alternative = useSearchAlternative(
    t,
    i18n.language,
    org.id,
    ws.q,
    ws.filtered ? { chips: ws.chips, sort: ws.sort } : { kinds: ws.allKinds, sort: ws.rawSort },
  );
  if (!alternative) return null;
  return (
    <Button
      variant="primary"
      icon="search"
      onClick={() => (alternative.chip ? ws.remove(alternative.chip) : ws.removeKind())}
    >
      {alternative.label}
    </Button>
  );
}

/** The page and the conversation's results pane both keep a way to undo, even if the new search fails. */
export function SearchRecovery({ ws }: { ws: WorkspaceSearch }) {
  const { t, i18n } = useTranslation();
  const { undo } = ws;
  return (
    <>
      {undo && (
        <div className="ac-actline search-recovery__undo">
          <span className="small muted" role="status">
            {t("searchPage.recovery.removed", {
              filter: undo.chip ? searchChipLabel(t, i18n.language, undo.chip) : t("searchPage.filter"),
            })}
          </span>
          <Button size="sm" onClick={undo.restore}>
            {t("searchPage.recovery.undo")}
          </Button>
        </div>
      )}
      {ws.active && ws.empty && (
        <EmptyState
          size="panel"
          art={<DougSearch />}
          className="search-recovery"
          actions={
            <>
              {(ws.chips.length > 0 || ws.filter !== "all") && !undo && !typingOperator(ws.input, ws.words) && (
                <SearchAlternative ws={ws} />
              )}
              <Button onClick={ws.clear}>{t("filters.clearSearch")}</Button>
            </>
          }
        >
          {emptySearchLabel(t, i18n.language, ws.chips, ws.q)}
        </EmptyState>
      )}
    </>
  );
}
