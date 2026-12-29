import { firstMatches, type SearchOp } from "@dougbot/client/lib/search-filters";
import { Stack, useIsFocused } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BackHandler, Keyboard, Platform, ScrollView, StyleSheet, type TextInputInstance, View } from "react-native";
import Animated from "react-native-reanimated";
import type { SearchBarCommands } from "react-native-screens";
import { SearchField, SectionHeader, useTheme } from "@/ui";
import { useOpenMotion } from "@/ui/motion/light";
import { ConversationRowView } from "../chats/ConversationRowView";
import { kindOf } from "../chats/logic";
import { PushedLargeTitle } from "../shared/PushedLargeTitle";
import { useConversations } from "../shared/queries";
import { useSearchDraft } from "./hooks";
import { FilterChips, FilteredResults, FilterWords, OperatorPicker, RecentSearches } from "./SearchFilters";
import { SearchResults } from "./SearchResults";

/** Conversations the empty search lists ("Recentes"). */
const RECENT = 6;
/** After the tab's switch, so the keyboard rises once the screen shows. */
const FOCUS_DELAY_MS = 350;

/** The field the search types in: the screen's own, or the system's search bar (`SearchTab`). */
interface SearchFieldHandle {
  focus: () => void;
  blur: () => void;
  /** The system's bar shows what the screen's state holds only when told (an operator turned into a chip). */
  setText?: (text: string) => void;
}

/**
 * Buscar's state and what it does, whichever field it types in: the words and the chips the typed operators become
 * (ADR 0123), the recent searches kept per workspace on this phone, and the sort.
 */
function useSearch(field: SearchFieldHandle) {
  const draft = useSearchDraft(undefined, field.setText);
  const [searching, setSearching] = useState(false);
  const active = !!draft.q.trim() || draft.shown.length > 0;
  // A filter word starts its operator in the field ("de:"), and the picker under it takes over.
  const startOp = (op: SearchOp) => {
    draft.show(`${draft.words.ops[op]}:`);
    field.focus();
  };
  const cancel = () => {
    draft.reset();
    setSearching(false);
    field.blur();
    Keyboard.dismiss();
  };
  return { ...draft, searching, setSearching, active, startOp, cancel };
}

type SearchState = ReturnType<typeof useSearch>;

/** What shows under the field: the chips, the operator's picker, the results, or what to start from. */
function SearchBody({ s }: { s: SearchState }) {
  const { t } = useTranslation();
  const list = useConversations();
  return (
    <>
      {s.shown.length > 0 ? <FilterChips chips={s.shown} onRemove={s.onRemove} /> : null}
      {s.picker ? (
        <OperatorPicker {...s.picker} />
      ) : s.shown.length || s.results.undo ? (
        <FilteredResults {...s.results} />
      ) : s.active ? (
        <SearchResults q={s.results.text} />
      ) : (
        <View>
          <RecentSearches recent={s.recent} onPick={s.pickRecent} onClear={s.clearRecent} />
          <FilterWords onPick={s.startOp} />
          {list.rows.length > 0 ? (
            <View>
              <SectionHeader title={t("mobile.find.conversations")} />
              {firstMatches(list.rows, RECENT, (r) => kindOf(r) !== "threads").map((r) => (
                <ConversationRowView key={r.key} row={r} live={false} />
              ))}
            </View>
          ) : null}
        </View>
      )}
    </>
  );
}

/**
 * Buscar pushed from a tool (`/search`): the large title with the search field under it; when the field takes the
 * focus the title folds away and the field rises into the navigation with "Cancelar", as the system's search bar does.
 * Empty: the recent searches first, then the filters in words (De, Em, Com arquivo, Data: each starts its operator,
 * ADR 0123), then the recent conversations. With words: the results in place, grouped with their counts. Typed
 * operators become chips under the field, with a picker while one is typed; with chips it finds messages only, by
 * channel, with a sort. Recent searches are kept per workspace on this phone.
 */
export function SearchScreen() {
  const { t } = useTranslation();
  const focused = useIsFocused();
  const field = useRef<TextInputInstance>(null);
  const s = useSearch({ focus: () => field.current?.focus(), blur: () => field.current?.blur() });

  // Opening puts the cursor in the (empty) field, like the system's search; Cancelar doesn't.
  const typed = useRef(s.q);
  typed.current = s.q;
  useEffect(() => {
    if (!focused || typed.current) return;
    const timer = setTimeout(() => field.current?.focus(), FOCUS_DELAY_MS);
    return () => clearTimeout(timer);
  }, [focused]);

  // Android's back clears the words first (like Cancelar), not the app.
  useEffect(() => {
    if (!(s.active || s.searching) || !focused) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      s.cancel();
      return true;
    });
    return () => sub.remove();
  });

  // The field and what follows slide up as the title folds away (and back down when it returns).
  const layout = useOpenMotion().slide;
  const collapsed = s.searching || s.active;
  return (
    <PushedLargeTitle title={t("mobile.find.title")} collapsed={collapsed} keyboard>
      <Animated.View layout={layout}>
        <View style={styles.search}>
          <SearchField
            ref={field}
            value={s.q}
            onChangeText={s.change}
            onSubmitEditing={s.remember}
            placeholder={t("mobile.find.placeholder")}
            onFocus={() => s.setSearching(true)}
            onCancel={s.cancel}
            showCancel={collapsed}
            autoCapitalize="none"
          />
        </View>
        <SearchBody s={s} />
      </Animated.View>
    </PushedLargeTitle>
  );
}

/**
 * Buscar as the system's search tab (the owner, 4 December 2026; iOS 26: the round button apart beside the tab bar,
 * which grows into the search field across the bar's place when pressed): the field is the system's own search bar
 * (`headerSearchBarOptions`), which the tab focuses as it opens; what shows under it is the pushed screen's.
 */
export function SearchTab() {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const bar = useRef<SearchBarCommands>(null);
  const s = useSearch({
    focus: () => bar.current?.focus(),
    blur: () => bar.current?.blur(),
    setText: (text) => bar.current?.setText(text),
  });
  return (
    <>
      <Stack.Screen
        options={{
          title: t("mobile.find.title"),
          headerShown: true,
          headerLargeTitle: true,
          headerTransparent: Platform.OS === "ios",
          headerStyle: Platform.OS === "ios" ? undefined : { backgroundColor: colors.bg },
          headerShadowVisible: false,
          headerTintColor: colors.ink,
          headerSearchBarOptions: {
            ref: bar,
            placeholder: t("mobile.find.placeholder"),
            autoCapitalize: "none",
            hideWhenScrolling: false,
            onChangeText: (e) => s.change(e.nativeEvent.text),
            onSearchButtonPress: s.remember,
            onCancelButtonPress: s.cancel,
            onFocus: () => s.setSearching(true),
          },
        }}
      />
      <ScrollView
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
      >
        <SearchBody s={s} />
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  search: { paddingHorizontal: 16, paddingBottom: 8 },
});
