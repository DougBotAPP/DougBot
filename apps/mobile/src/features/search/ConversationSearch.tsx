import type { SearchHit } from "@dougbot/client";
import type { SearchPlace } from "@dougbot/client/lib/search-filters";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, type TextInputInstance, View } from "react-native";
import { SearchField } from "@/ui";
import { SheetTitle } from "../shared/PromptForm";
import { useSearchDraft } from "./hooks";
import { idleIn } from "./logic";
import { FilterChips, FilteredResults, OperatorPicker, SearchOptions } from "./SearchFilters";

/**
 * "Buscar nesta conversa", the sheet the conversation's search button opens: the web's header search on the phone
 * (ADR 0123). The field focused, the filters offered here (a DM none of who or where), the recent searches of this
 * conversation on this phone; the results as the search tab's, a tap goes to the message (`onPick`).
 */
export function ConversationSearch({ place, onPick }: { place: SearchPlace; onPick: (hit: SearchHit) => void }) {
  const { t } = useTranslation();
  const field = useRef<TextInputInstance>(null);
  const s = useSearchDraft(place);
  const { results } = s;

  return (
    <>
      <SheetTitle title={t("searchPage.searchHere")} />
      <SearchField
        ref={field}
        value={s.q}
        onChangeText={s.change}
        onSubmitEditing={s.remember}
        placeholder={t("searchPage.searchHere")}
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
      />
      {/* Edge to edge as in the search tab: these pad themselves, the sheet's own padding (18) is undone. */}
      <View style={styles.bleed}>
        {s.shown.length > 0 ? <FilterChips chips={s.shown} onRemove={s.onRemove} /> : null}
        {s.picker ? (
          <OperatorPicker {...s.picker} />
        ) : !results.undo && idleIn(place, results.chips, results.text) ? (
          <SearchOptions
            words={s.words}
            ops={s.ops}
            onInsert={(word) => {
              s.show(word);
              field.current?.focus();
            }}
            recent={s.recent}
            onPickRecent={s.pickRecent}
            onClearRecent={s.clearRecent}
          />
        ) : (
          <FilteredResults {...results} onPick={onPick} />
        )}
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  bleed: { marginHorizontal: -18, marginTop: 10 },
});
