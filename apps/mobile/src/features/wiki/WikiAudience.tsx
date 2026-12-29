import {
  useRoles,
  useSetWikiFolderAudience,
  useWikiAction,
  useWikiFolderAudience,
  useWikiPage,
  type WikiFolderAudience,
} from "@dougbot/client";
import { isEveryone, sortRoles } from "@dougbot/client/lib/roles";
import { useWikiAccess, type WikiGroup } from "@dougbot/client/lib/use-wiki-access";
import { OPEN_WIKI_ACCESS, type WikiAccess, type WikiLevel, wikiAccessLimited } from "@dougbot/client/lib/wiki";
import { useTranslation } from "react-i18next";
import { ScrollView, StyleSheet, View } from "react-native";
import { Locked, RoleMark, Row, SCREEN_X, Text, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { useFailed } from "../routines/hooks";
import { AccessList, type AccessListRow } from "../shared/AccessList";
import { useColors, useDirectory, useOrgId } from "../shared/hooks";
import { PushedHeader, successHaptic, Tile } from "../shared/parts";

/**
 * "Acesso" to a wiki page or folder (ADR 0023 addenda), the web's dialog as a screen on the shared `AccessList`: a level
 * for everyone and one per role, person and agent. Administrators always read and edit. Inside a limited folder it can only be
 * narrower.
 */
export function WikiAudienceScreen({ slug, folder }: { slug?: string; folder?: string }) {
  const orgId = useOrgId();
  const page = useWikiPage(orgId, slug ?? null);
  // "" is the wiki's root: every page and folder.
  const info = useWikiFolderAudience(orgId, folder ?? "", folder !== undefined);
  const p = slug ? page.data : undefined;
  if (folder !== undefined) {
    if (!info.data) return null;
    const { own, above } = info.data;
    return <Form key={folder} folder={folder} initial={own ?? above ?? OPEN_WIKI_ACCESS} above={above} />;
  }
  if (!p) return null;
  return <Form key={p.id} slug={p.slug} inFolder={p.folder} initial={p} above={p.folderAudience ?? null} />;
}

function Form({
  slug,
  folder,
  inFolder,
  initial,
  above,
}: {
  slug?: string;
  folder?: string;
  inFolder?: string;
  initial: Partial<WikiAccess>;
  above: WikiFolderAudience | null;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const toast = useToast();
  const failed = useFailed();
  const dir = useDirectory();
  const roles = useRoles(orgId);
  const action = useWikiAction(orgId);
  const saveFolder = useSetWikiFolderAudience(orgId);
  const form = useWikiAccess(initial, above);
  const done = (title: string) => {
    successHaptic();
    toast({ title });
    router.back();
  };
  const save = () => {
    const access = form.access();
    if (folder !== undefined) {
      saveFolder.mutate(
        { folder, access },
        {
          onSuccess: () =>
            done(wikiAccessLimited(access) ? t("wiki.audienceFolderSaved") : t("wiki.audienceFolderOpened")),
          onError: failed,
        },
      );
    } else if (slug) {
      action.mutate(
        { type: "audience", slug, access },
        {
          onSuccess: () => done(wikiAccessLimited(access) ? t("wiki.audienceSaved") : t("wiki.audienceOpened")),
          onError: failed,
        },
      );
    }
  };
  const levelName = (level: WikiLevel) =>
    t(
      level === "edit"
        ? "wiki.audienceLevelEdit"
        : level === "view"
          ? "wiki.audienceLevelView"
          : "wiki.audienceLevelNone",
    );
  const row = (
    group: WikiGroup,
    key: string,
    icon: "shield" | "person",
    label: string,
    hint?: string,
  ): AccessListRow<WikiLevel> => {
    const { value, levels, onChange, base } = form.row(group, key);
    const add = base === "edit";
    const fallback = base === "view" ? "view" : "none";
    return {
      key,
      icon,
      label,
      ...(hint ? { hint } : {}),
      level: value ?? fallback,
      levels: add ? [fallback, levels.at(-1) ?? fallback] : [fallback, ...levels],
      ...(add ? { action: t("wiki.audienceAddRow") } : {}),
      onChange,
    };
  };
  const base = (key: "people" | "agents", label: string, hint: string): AccessListRow<WikiLevel> => ({
    key,
    icon: "person",
    label,
    hint,
    ...form.base(key),
  });
  const roleList = sortRoles((roles.data?.roles ?? []).filter((r) => !isEveryone(r))).filter(
    (r) => form.cap("roles", r.id) !== "none",
  );
  const agents = dir.agents.filter((a) => form.cap("agentRows", a.id) !== "none");
  return (
    // Who sees and edits, as every access screen: groups on the grouped gray.
    <View style={[styles.fill, { backgroundColor: c.grouped }]}>
      <PushedHeader
        title={folder === "" ? t("wiki.audienceRootTitle") : t("wiki.audience")}
        solid={false}
        action={{ label: t("common.save"), onPress: save, disabled: action.isPending || saveFolder.isPending }}
      />
      <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.content}>
        <Locked when={action.isPending || saveFolder.isPending}>
          <Text variant="footnote" tone="faint" style={styles.lead}>
            {folder
              ? t("wiki.audienceFolderText")
              : folder === ""
                ? t("wiki.audienceRootText")
                : t("wiki.audienceText")}
          </Text>
          {above ? (
            <Text variant="footnote" tone="faint" style={styles.lead}>
              {above.folder ? t("wiki.audienceInFolder", { folder: above.folder }) : t("wiki.audienceInRoot")}
            </Text>
          ) : null}
          <AccessList
            levelName={levelName}
            rows={[
              base("people", t("wiki.audienceEveryone"), t("wiki.audienceEveryoneText")),
              base("agents", t("wiki.audienceAgentsAll"), t("wiki.audienceAgentsAllText")),
            ]}
          />
          <AccessList
            title={t("wiki.audienceRoles")}
            levelName={levelName}
            rows={roleList.map((r) => ({
              ...row("roles", r.id, "shield", r.name),
              leading: <RoleMark color={r.color} icon={r.icon} size={24} />,
            }))}
          />
          <AccessList
            title={t("wiki.audiencePeople")}
            levelName={levelName}
            rows={[...dir.memberById.values()].map((m) => row("users", m.userId, "person", m.name, m.email))}
          />
          <AccessList
            title={t("wiki.audienceAgents")}
            levelName={levelName}
            rows={agents.map((a) => row("agentRows", a.id, "person", a.name))}
          />
          <Text variant="footnote" tone="faint" style={styles.lead}>
            {t("wiki.audienceEditNote")}
          </Text>
          {inFolder ? (
            <Row
              leading={<Tile icon="archive" />}
              title={t("wiki.audienceUseFolder", { folder: inFolder })}
              chevron
              onPress={() => router.push({ pathname: "/wiki-audience", params: { folder: inFolder } })}
            />
          ) : null}
        </Locked>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { paddingBottom: 40 },
  lead: { paddingHorizontal: SCREEN_X, paddingVertical: 12 },
});
