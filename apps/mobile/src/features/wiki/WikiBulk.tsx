import { useWikiBulk, useWikiTrash, type WikiBulkTarget } from "@dougbot/client";
import { relativeTime } from "@dougbot/client/lib/format";
import { can } from "@dougbot/client/lib/permissions";
import { LegendList } from "@legendapp/list/react-native";
import { memo, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Alert, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import { Button, Card, EmptyState, Icon, Locked, Row, SCREEN_X, Text, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { useFailed } from "../routines/hooks";
import { Face } from "../shared/Face";
import { useColors, useDirectory, useOrgId } from "../shared/hooks";
import { PushedLargeTitle } from "../shared/PushedLargeTitle";
import { ActionList, PushedHeader, successHaptic, Tile } from "../shared/parts";

/** The wiki's Lixeira on the phone. */
export const openWikiTrash = () => router.push("/wiki-trash");
/** Which agents read the chosen pages. */
export const openWikiAgents = (ids: string[]) =>
  router.push({ pathname: "/wiki-agents", params: { ids: ids.join(",") } });

/**
 * "Apagar" for many pages (a folder, an import or a selection): an alert that says how many and where they go, then
 * one call. `title` is the alert's question, already with the count.
 */
export function useWikiBulkDelete() {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const toast = useToast();
  const failed = useFailed();
  const bulk = useWikiBulk(orgId);
  const ask = (target: WikiBulkTarget, count: number, title: string, onDone?: () => void) =>
    Alert.alert(title, t("wiki.bulk.deleteText"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("wiki.bulk.deleteGo", { count }),
        style: "destructive",
        onPress: () =>
          bulk.mutate(
            { type: "delete", target },
            {
              onSuccess: (r) => {
                successHaptic();
                toast({
                  title: [
                    t("wiki.bulk.deleted", { count: r.count }),
                    r.kept ? t("wiki.bulk.kept", { count: r.kept }) : "",
                  ]
                    .filter(Boolean)
                    .join(" "),
                });
                onDone?.();
              },
              onError: failed,
            },
          ),
      },
    ]);
  return { ask, pending: bulk.isPending };
}

const TrashPageRow = memo(function TrashPageRow({
  id,
  title,
  folder,
  deletedAt,
  divider,
  picked,
  writes,
  language,
  inkColor,
  faintColor,
  onToggle,
}: {
  id: string;
  title: string;
  folder: string | null | undefined;
  deletedAt: string | null | undefined;
  divider: boolean;
  picked: boolean;
  writes: boolean;
  language: string;
  inkColor: string;
  faintColor: string;
  onToggle: (id: string) => void;
}) {
  const { t } = useTranslation();
  const subtitle = useMemo(
    () =>
      [
        folder || t("wiki.root"),
        deletedAt ? t("wiki.trash.deletedWhen", { when: relativeTime(t, language, deletedAt) }) : "",
      ]
        .filter(Boolean)
        .join(" · "),
    [folder, deletedAt, language, t],
  );
  const handlePress = useCallback(() => onToggle(id), [onToggle, id]);
  return (
    <Row
      divider={divider}
      leading={<Tile icon="file" />}
      title={title}
      subtitle={subtitle}
      {...(writes
        ? {
            meta: <Icon name={picked ? "checkc" : "circle"} size={20} color={picked ? inkColor : faintColor} />,
            onPress: handlePress,
          }
        : {})}
    />
  );
});

const WikiAgentRow = memo(function WikiAgentRow({
  id,
  name,
  divider,
  picked,
  inkColor,
  faintColor,
  onToggle,
}: {
  id: string;
  name: string;
  divider: boolean;
  picked: boolean;
  inkColor: string;
  faintColor: string;
  onToggle: (id: string) => void;
}) {
  const who = useMemo(() => ({ type: "agent" as const, id }), [id]);
  const handlePress = useCallback(() => onToggle(id), [onToggle, id]);
  return (
    <Row
      divider={divider}
      leading={<Face who={who} size={30} live={false} />}
      title={name}
      meta={<Icon name={picked ? "checkc" : "circle"} size={20} color={picked ? inkColor : faintColor} />}
      onPress={handlePress}
    />
  );
});

const EMPTY_AGENTS: readonly { id: string; name: string }[] = [];

/**
 * The Lixeira: pages deleted in the last 30 days. A tap chooses a page; the bar restores the chosen ones or deletes
 * them for good, and "Esvaziar" empties it, each after an alert that says how many.
 */
export function WikiTrashScreen() {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const { orgId, org } = useOrg();
  const toast = useToast();
  const failed = useFailed();
  const trash = useWikiTrash(orgId);
  const bulk = useWikiBulk(orgId);
  const writes = can(org, "edit_wiki");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const pages = trash.data ?? [];
  const busy = bulk.isPending;
  const toggle = useCallback((id: string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const restore = () =>
    bulk.mutate(
      { type: "restore", ids: [...picked] },
      {
        onSuccess: (r) => {
          setPicked(new Set());
          successHaptic();
          const why = r.failed[0]?.code === "wiki.restore_slug_taken" ? t("errors.wiki.restoreSlugTaken") : "";
          toast({
            title: r.count ? t("wiki.trash.restored", { count: r.count }) : why,
            ...(r.failed.length ? { icon: "x" as const, subtitle: why } : {}),
          });
        },
        onError: failed,
      },
    );
  const purge = (ids?: string[]) =>
    Alert.alert(t("wiki.trash.emptyTitle", { count: ids ? ids.length : pages.length }), t("wiki.trash.emptyText"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: ids ? t("wiki.trash.purge") : t("wiki.trash.empty"),
        style: "destructive",
        onPress: () =>
          bulk.mutate(
            { type: "purge", ids },
            {
              onSuccess: (r) => {
                setPicked(new Set());
                toast({ title: t("wiki.trash.purged", { count: r.count }) });
              },
              onError: failed,
            },
          ),
      },
    ]);
  return (
    <View style={styles.fill}>
      <PushedLargeTitle title={t("wiki.trash.title")} bottomInset={picked.size ? 110 : 24}>
        <Text variant="subhead" tone="muted" style={styles.lead}>
          {t("wiki.trash.text")}
        </Text>
        {trash.isLoading ? <ActivityIndicator color={c.muted} style={styles.loading} /> : null}
        {trash.isError && !trash.data ? (
          <View style={styles.center}>
            <Text tone="muted">{t("common.loadFailed")}</Text>
            <Button
              variant="secondary"
              size="sm"
              label={t("mobile.common.retry")}
              onPress={() => void trash.refetch()}
            />
          </View>
        ) : null}
        {trash.isSuccess && pages.length === 0 ? <EmptyState icon="trash" title={t("wiki.trash.none")} /> : null}
        {pages.length > 0 ? (
          <Locked when={busy}>
            <Card>
              {pages.map((p, i) => (
                <TrashPageRow
                  key={p.id}
                  id={p.id}
                  title={p.title}
                  folder={p.folder}
                  deletedAt={p.deletedAt}
                  divider={i > 0}
                  picked={picked.has(p.id)}
                  writes={writes}
                  language={i18n.language}
                  inkColor={c.ink}
                  faintColor={c.faint}
                  onToggle={toggle}
                />
              ))}
            </Card>
            {writes ? (
              <View style={styles.empty}>
                <Button variant="secondary" size="sm" label={t("wiki.trash.empty")} onPress={() => purge()} />
              </View>
            ) : null}
          </Locked>
        ) : null}
      </PushedLargeTitle>
      {picked.size > 0 ? (
        <View style={[styles.bar, { paddingBottom: insets.bottom + 12, backgroundColor: c.bg, borderColor: c.line }]}>
          <Button
            variant="secondary"
            label={t("wiki.trash.purge")}
            disabled={busy}
            onPress={() => purge([...picked])}
          />
          <View style={styles.grow}>
            <Button
              variant="primary"
              wide
              label={t("wiki.trash.restoreMany", { count: picked.size })}
              loading={busy}
              disabled={busy}
              onPress={restore}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** Which agents read the chosen pages: every agent, or the ones ticked (none is a choice too). People's access stays. */
export function WikiAgentsScreen({ ids }: { ids: string[] }) {
  const { t } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const dir = useDirectory();
  const toast = useToast();
  const failed = useFailed();
  const bulk = useWikiBulk(orgId);
  const [all, setAll] = useState(true);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const toggleAgent = useCallback((id: string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const save = () =>
    bulk.mutate(
      { type: "agents", ids, agentIds: all ? null : [...picked] },
      {
        onSuccess: (r) => {
          successHaptic();
          toast({ title: t("wiki.bulk.agentsSaved", { count: r.count }) });
          router.back();
        },
        onError: failed,
      },
    );
  const agents = all ? EMPTY_AGENTS : dir.agents;
  const lastIndex = agents.length - 1;
  const header = (
    <View style={styles.agentsHeader}>
      <Text variant="footnote" tone="faint" style={styles.lead}>
        {t("wiki.bulk.agentsText")}
      </Text>
      <ActionList
        items={[{ key: "all", label: t("wiki.audienceAgentsAll"), checked: all, onPress: () => setAll((v) => !v) }]}
      />
    </View>
  );
  return (
    <View style={[styles.fill, { backgroundColor: c.grouped }]}>
      <PushedHeader
        title={t("wiki.bulk.agentsTitle", { count: ids.length })}
        solid={false}
        action={{ label: t("common.save"), onPress: save, disabled: bulk.isPending }}
      />
      <Locked when={bulk.isPending} style={styles.fill}>
        <LegendList
          data={agents}
          keyExtractor={(a) => a.id}
          recycleItems
          estimatedItemSize={60}
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={styles.content}
          ListHeaderComponent={header}
          extraData={picked}
          renderItem={({ item: a, index }) => (
            <View
              style={[
                styles.agentRow,
                { backgroundColor: c.raised, borderColor: c.line },
                index === 0 ? styles.agentFirst : null,
                index === lastIndex ? styles.agentLast : null,
              ]}
            >
              <WikiAgentRow
                id={a.id}
                name={a.name}
                divider={index > 0}
                picked={picked.has(a.id)}
                inkColor={c.ink}
                faintColor={c.faint}
                onToggle={toggleAgent}
              />
            </View>
          )}
        />
      </Locked>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  grow: { flex: 1, minWidth: 0 },
  lead: { paddingHorizontal: SCREEN_X, paddingBottom: 8 },
  loading: { marginVertical: 24 },
  center: { alignItems: "center", gap: 12, paddingVertical: 48, paddingHorizontal: 24 },
  content: { paddingTop: 8, paddingBottom: 40 },
  agentsHeader: { gap: 12, marginBottom: 12 },
  agentRow: { marginHorizontal: SCREEN_X, borderLeftWidth: 1, borderRightWidth: 1, overflow: "hidden" },
  agentFirst: { borderTopWidth: 1, borderTopLeftRadius: 22, borderTopRightRadius: 22 },
  agentLast: { borderBottomWidth: 1, borderBottomLeftRadius: 22, borderBottomRightRadius: 22 },
  empty: { alignItems: "center", paddingTop: 16 },
  bar: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: "row",
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
