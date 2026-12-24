import { withoutGroupScope } from "@dougbot/client/lib/search-filters";
import { Button, DougSearch, EmptyState } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import type { WorkspaceSearch } from "@/hooks/useWorkspaceSearch";

/** The page and the conversation's results pane share the same recovery action. */
export function EmptySearch({ search, what }: { search: WorkspaceSearch; what: string }) {
  const { t } = useTranslation();
  const wider = withoutGroupScope(search.chips, search.q);
  return (
    <EmptyState
      size="panel"
      art={<DougSearch />}
      actions={
        <>
          {wider && (
            <Button icon="search" variant="primary" onClick={() => search.setChips(wider)}>
              {t("searchPage.widen")}
            </Button>
          )}
          <Button onClick={search.clear}>{t("filters.clearSearch")}</Button>
        </>
      }
    >
      {t("searchPage.empty", { q: what })}
    </EmptyState>
  );
}
