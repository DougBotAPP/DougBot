import { type SidebarFolder, useSetSidebarView, useSidebarView } from "@dougbot/client";
import {
  addFolder,
  byLatest,
  type ConversationKey,
  deleteFolder,
  FOLDER_NAME_MAX,
  renameFolder,
  setFolderItems,
} from "@dougbot/client/lib/lab-list";
import { matchesWords } from "@dougbot/ui/search";
import { memo, useCallback, useDeferredValue, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, FlatList, type ListRenderItemInfo, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  GroupedField,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  SearchField,
  Text,
  useFieldText,
  useTheme,
  useToast,
} from "@/ui";
import { type GlassLook, glassLook } from "@/ui/glass-look";
import { router } from "@/ui/navigation";
import { SIMPLE_LAYOUT, useSimpleMode } from "@/ui/simple-mode";
import { Gap } from "../settings/parts";
import { AgentFace, Face } from "../shared/Face";
import { useColors, useDirectory, useOrgId } from "../shared/hooks";
import { PushedHeader, successHaptic } from "../shared/parts";
import { ChannelFace } from "./ConversationRowView";
import { type LabRow, labKeyOf } from "./lab-list";
import type { ConversationRow } from "./logic";
import { useLabSource } from "./useLabSource";

/** With more conversations than this, a search over them. */
const SEARCH_FROM = 8;
const LIST_RADIUS = 22;
const EMPTY_FOLDERS: readonly SidebarFolder[] = [];

/** The kinds of conversations, in the order the screen lists them (`mobile.chats.section.*`). */
const KINDS = ["agents", "channels", "people"] as const;
type Kind = (typeof KINDS)[number];
const kindOf = (key: ConversationKey): Kind =>
  key.startsWith("a:") ? "agents" : key.startsWith("c:") ? "channels" : "people";

/** A new category's id: short and random, as the web's. */
const newFolderId = () => Math.random().toString(36).slice(2, 14);

type PickerListItem =
  | { kind: "header"; key: string; group: Kind; firstGroup: boolean }
  | { kind: "row"; key: string; item: LabRow; first: boolean; last: boolean };

/**
 * A person's own category of conversations, made or edited in one place (the owner's pass of 4 December 2026): its
 * name and what goes in it, every conversation the list shows grouped as Agentes, Grupos and Pessoas, newest first,
 * one tap each (a conversation is in one category at most: one in another says so, and moving it here takes it from
 * there). Editing, the category can also be deleted (its conversations stay in the list). The same categories as the
 * web's tabs (`SidebarView.folders`, the rules of `@dougbot/client/lib/lab-list`), saved on the server.
 * `folderId`: the category to edit; none makes one, with `withKey` already in it (a row's "Nova categoria").
 */
export function CategoryEditScreen({ folderId, withKey }: { folderId?: string; withKey?: ConversationKey }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const c = useColors();
  const { scheme } = useTheme();
  const insets = useSafeAreaInsets();
  const simple = useSimpleMode();
  const words = useFieldText("body");
  const toast = useToast();
  const folders = useSidebarView(orgId).folders ?? EMPTY_FOLDERS;
  const setView = useSetSidebarView(orgId);
  const folder = useMemo(() => (folderId ? folders.find((f) => f.id === folderId) : undefined), [folderId, folders]);
  const dir = useDirectory();
  const source = useLabSource();
  const rows = useMemo(() => {
    const seen = new Set<string>();
    const out: LabRow[] = [];
    for (const row of source) {
      const key = labKeyOf(row);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, name: rowName(row, dir.nameOf), at: row.at, row });
    }
    return byLatest(out);
  }, [source, dir.nameOf]);
  const rowKeySet = useMemo(() => new Set<string>(rows.map((r) => r.key)), [rows]);
  const folderByKey = useMemo(() => {
    const map = new Map<string, SidebarFolder>();
    for (const f of folders) {
      for (const itemKey of f.items) {
        if (!map.has(itemKey)) map.set(itemKey, f);
      }
    }
    return map;
  }, [folders]);

  const [name, setName] = useState<string | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [q, setQ] = useState("");
  const query = useDeferredValue(q);
  const shownName = name ?? folder?.name ?? "";
  const initialChosen = useMemo(
    () => new Set<string>(folder ? folder.items : withKey ? [withKey] : []),
    [folder, withKey],
  );
  const chosen = picked ?? initialChosen;

  const listItems = useMemo<PickerListItem[]>(() => {
    const trimmed = query.trim();
    const shown = trimmed ? rows.filter((r) => matchesWords(r.name, trimmed)) : rows;
    const buckets: Record<Kind, LabRow[]> = { agents: [], channels: [], people: [] };
    for (const r of shown) buckets[kindOf(r.key)].push(r);
    const items: PickerListItem[] = [];
    let firstGroup = true;
    for (const kind of KINDS) {
      const groupRows = buckets[kind];
      if (groupRows.length === 0) continue;
      items.push({ kind: "header", key: `h:${kind}`, group: kind, firstGroup });
      firstGroup = false;
      for (let i = 0; i < groupRows.length; i++) {
        const item = groupRows[i];
        if (!item) continue;
        items.push({
          kind: "row",
          key: item.key,
          item,
          first: i === 0,
          last: i === groupRows.length - 1,
        });
      }
    }
    return items;
  }, [rows, query]);

  const toggle = useCallback(
    (key: string) =>
      setPicked((prev) => {
        const next = new Set(prev ?? initialChosen);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [initialChosen],
  );

  // What goes in it: the ones chosen on screen in the list's order, then any the list doesn't show (a hidden agent,
  // a group left): they stay where they were.
  const keysOf = () => {
    const listed = rows.filter((r) => chosen.has(r.key)).map((r) => r.key);
    const rest = [...chosen].filter((k) => !rowKeySet.has(k)) as ConversationKey[];
    return [...listed, ...rest];
  };
  const save = () => {
    const clean = shownName.trim();
    if (!clean) return toast({ title: t("channelCategories.nameEmpty"), icon: "x" });
    const keys = keysOf();
    if (folder) {
      setView((now) => ({
        ...now,
        folders: setFolderItems(renameFolder(now.folders ?? [], folder.id, clean), folder.id, keys),
      }));
    } else {
      const id = newFolderId();
      setView((now) => {
        const made = addFolder(now.folders ?? [], clean, id);
        return made ? { ...now, folders: setFolderItems(made, id, keys) } : now;
      });
    }
    successHaptic();
    router.back();
  };
  const askDelete = () =>
    folder &&
    Alert.alert(t("mobile.categories.deleteTitle", { name: folder.name }), undefined, [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("lab.folders.delete"),
        style: "destructive",
        onPress: () => {
          setView((now) => ({ ...now, folders: deleteFolder(now.folders ?? [], folder.id) }));
          router.back();
        },
      },
    ]);

  const cardLook = useMemo(() => glassLook(scheme, "card", simple, c), [scheme, simple, c]);
  const cardRadius = simple ? SIMPLE_LAYOUT.cardRadius : LIST_RADIUS;
  const folderIdCurrent = folder?.id;

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<PickerListItem>) => {
      if (item.kind === "header") {
        return (
          <View>
            {item.firstGroup ? null : <Gap />}
            <GroupedHeader>{t(`mobile.chats.section.${item.group}`)}</GroupedHeader>
          </View>
        );
      }
      const r = item.item;
      const isChosen = chosen.has(r.key);
      const other = folderByKey.get(r.key);
      const elsewhereName = other && other.id !== folderIdCurrent && !isChosen ? other.name : null;
      return (
        <CategoryPickerRow
          item={r}
          checked={isChosen}
          elsewhereName={elsewhereName}
          first={item.first}
          last={item.last}
          cardLook={cardLook}
          cardRadius={cardRadius}
          lineColor={c.line}
          onToggle={toggle}
        />
      );
    },
    [t, chosen, folderByKey, folderIdCurrent, cardLook, cardRadius, c.line, toggle],
  );

  const keyExtractor = useCallback((item: PickerListItem) => item.key, []);

  const headerEl = (
    <>
      <Gap />
      <GroupedList>
        <GroupedField label={t("lab.folders.name")}>
          <TextInput
            value={shownName}
            onChangeText={setName}
            placeholder={t("lab.folders.placeholder")}
            placeholderTextColor={c.faint}
            maxLength={FOLDER_NAME_MAX}
            autoFocus={!folder}
            autoCapitalize="sentences"
            returnKeyType="done"
            style={[styles.input, words, { color: c.ink }]}
          />
        </GroupedField>
      </GroupedList>
      {rows.length > SEARCH_FROM ? (
        <SearchField
          value={q}
          onChangeText={setQ}
          placeholder={t("lab.folders.find")}
          accessibilityLabel={t("lab.folders.find")}
          autoCorrect={false}
        />
      ) : null}
    </>
  );

  const footerEl = (
    <>
      {listItems.length === 0 ? (
        <Text variant="body" tone="faint" style={styles.empty}>
          {t("lab.noMatch")}
        </Text>
      ) : null}
      {folder ? (
        <>
          <Gap />
          <GroupedList>
            <GroupedRow icon="trash" danger label={t("lab.folders.delete")} onPress={askDelete} />
          </GroupedList>
        </>
      ) : null}
      <Gap />
    </>
  );

  return (
    <View style={[styles.screen, { backgroundColor: c.grouped }]}>
      <PushedHeader
        title={folder ? t("lab.folders.edit") : t("lab.folders.new")}
        solid={false}
        grouped
        action={{
          label: folder ? t("common.save") : t("mobile.categories.create"),
          onPress: save,
          disabled: !shownName.trim(),
        }}
      />
      <FlatList
        data={listItems}
        renderItem={renderItem}
        keyExtractor={keyExtractor}
        ListHeaderComponent={headerEl}
        ListFooterComponent={footerEl}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        initialNumToRender={16}
        maxToRenderPerBatch={12}
        windowSize={7}
        removeClippedSubviews
        style={styles.screen}
        contentContainerStyle={[styles.body, simple && styles.simpleBody, { paddingBottom: 24 + insets.bottom }]}
      />
    </View>
  );
}

const CategoryPickerRow = memo(function CategoryPickerRow({
  item,
  checked,
  elsewhereName,
  first,
  last,
  cardLook,
  cardRadius,
  lineColor,
  onToggle,
}: {
  item: LabRow;
  checked: boolean;
  elsewhereName: string | null;
  first: boolean;
  last: boolean;
  cardLook: GlassLook;
  cardRadius: number;
  lineColor: string;
  onToggle: (key: string) => void;
}) {
  const { t } = useTranslation();
  const r = cardLook.radiusLimit ? Math.min(cardRadius, cardLook.radiusLimit) : cardRadius;
  const onPress = useCallback(() => onToggle(item.key), [onToggle, item.key]);
  return (
    <View
      style={[
        styles.rowCard,
        {
          backgroundColor: cardLook.solid,
          borderLeftWidth: cardLook.rimWidth,
          borderRightWidth: cardLook.rimWidth,
          borderLeftColor: cardLook.rim.borderLeftColor,
          borderRightColor: cardLook.rim.borderRightColor,
        },
        first && {
          borderTopLeftRadius: r,
          borderTopRightRadius: r,
          borderTopWidth: cardLook.rimWidth,
          borderTopColor: cardLook.rim.borderTopColor,
        },
        last && {
          borderBottomLeftRadius: r,
          borderBottomRightRadius: r,
          borderBottomWidth: cardLook.rimWidth,
          borderBottomColor: cardLook.rim.borderBottomColor,
        },
      ]}
    >
      {first ? null : <View style={[styles.divider, { backgroundColor: lineColor }]} />}
      <GroupedRow
        leading={<RowFace row={item.row} />}
        label={item.name}
        {...(elsewhereName ? { sub: t("lab.folders.inOther", { name: elsewhereName }) } : {})}
        checked={checked}
        onPress={onPress}
      />
    </View>
  );
});

/** A conversation's name as the list says it (`useLabMenus`' `nameOf`): a group by its shown name, else the person's. */
const rowName = (r: ConversationRow, nameOf: (who: { type: "agent" | "person"; id: string }) => string) =>
  r.kind === "channel" ? r.displayName || `#${r.name}` : r.kind === "dm" ? nameOf(r.with) : "";

/** A conversation's face in the list, at the rows' small size: the agent, the person or the group's own photo. */
const RowFace = memo(function RowFace({ row }: { row: ConversationRow }) {
  if (row.kind === "dm")
    return row.with.type === "agent" ? (
      <AgentFace agentId={row.with.id} size={30} live={false} />
    ) : (
      <Face who={{ type: row.with.type, id: row.with.id }} size={30} live={false} />
    );
  if (row.kind === "channel") return <ChannelFace channelId={row.channelId} icon={row.icon} size={30} />;
  return null;
});

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { paddingHorizontal: 16, paddingTop: 4 },
  simpleBody: { paddingHorizontal: SIMPLE_LAYOUT.inset },
  rowCard: { overflow: "hidden" },
  divider: { height: StyleSheet.hairlineWidth },
  input: { flex: 1, paddingVertical: 12, paddingHorizontal: 0 },
  empty: { textAlign: "center", paddingVertical: 24 },
});
