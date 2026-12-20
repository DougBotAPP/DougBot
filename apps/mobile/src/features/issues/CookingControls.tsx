import {
  type CookingQueue,
  type Mission,
  type MissionEligibleAgent,
  useBindCookingFolder,
  useCookingChange,
} from "@dougbot/client";
import { router } from "expo-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import { readValueSync, writeValueSync } from "@/lib/storage";
import { Button, Icon, Text, useTheme } from "@/ui";
import type { IconName } from "@/ui/Icon";
import { chatHref } from "../links/logic";
import { matches } from "../search/logic";
import { useMeId, useOrgId } from "../shared/hooks";
import { useSheet } from "../shared/SheetHost";
import { TextArea } from "../shared/TextArea";
import { NewProject } from "./CookingBoard";
import { Choice } from "./CookingChoice";
import { Intern } from "./CookingLive";
import { TeamEditor } from "./CookingTeam";
import { boundFolder } from "./cooking";

type Entry = { id: string; name: string };
type Limits = NonNullable<CookingQueue["agentLimits"]>;
type Developer = Pick<MissionEligibleAgent, "agentId" | "name">;

function Row({
  title,
  icon,
  detail,
  open,
  disabled,
}: {
  title: string;
  icon: IconName;
  detail?: string;
  open: () => void;
  disabled?: boolean;
}) {
  const { colors: c } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={detail ? `${title}, ${detail}` : title}
      disabled={disabled}
      onPress={open}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 48,
        paddingVertical: 8,
        opacity: pressed || disabled ? 0.6 : 1,
      })}
    >
      <Icon name={icon} color={c.greenText} size={20} />
      <View style={{ flex: 1 }}>
        <Text style={{ fontWeight: "600" }} numberOfLines={2}>
          {title}
        </Text>
        {detail && (
          <Text variant="footnote" tone="muted">
            {detail}
          </Text>
        )}
      </View>
      <Icon name="right" color={c.ink2} size={16} />
    </Pressable>
  );
}

function Picker({
  items,
  current,
  choose,
  folderFor,
  threads,
  busy = false,
}: {
  items: Entry[];
  current: string;
  choose: (id: string) => void;
  threads?: { missionId: string; projectId: string; title: string; detail: string; open: () => void }[];
  folderFor?: (item: Entry) => string;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const visible = items
    .map((item) => {
      const all = matches(search, item.name, folderFor?.(item));
      const children = threads?.filter(
        (row) => row.projectId === item.id && (all || matches(search, row.title, row.detail)),
      );
      return { item, all, children };
    })
    .filter((row) => row.all || row.children?.length);
  const hint = t(threads ? "mobile.cook.searchThreads" : "mobile.cook.find");
  return (
    <>
      <TextArea
        value={search}
        onChangeText={setSearch}
        editable={!busy}
        minHeight={48}
        accessibilityLabel={hint}
        placeholder={hint}
      />
      {visible.length === 0 && <Text tone="muted">{t("mobile.find.nothing", { q: search })}</Text>}
      {visible.map(({ item, children }) => (
        <View key={item.id} style={{ gap: 4 }}>
          <Choice
            label={[item.name, folderFor?.(item)]
              .filter((s, i) => s && (!i || s.toLowerCase() !== item.name.toLowerCase()))
              .join(" · ")}
            active={item.id === current}
            choose={() => choose(item.id)}
            disabled={busy}
          />
          {!!children?.length && (
            <View style={{ paddingLeft: 18 }}>
              {children.map((row) => (
                <Row key={row.missionId} title={row.title} icon="chat" open={row.open} detail={row.detail} />
              ))}
            </View>
          )}
        </View>
      ))}
    </>
  );
}

function Folders({ queue, current, projectId }: { queue: CookingQueue; current: string; projectId: string }) {
  const { t } = useTranslation(),
    sheet = useSheet();
  const save = useBindCookingFolder(useOrgId());
  const [selected, pick] = useState("");
  return (
    <>
      <Text variant="title">{t("mobile.cook.folder")}</Text>
      <Text tone="muted">{t("mobile.cook.isolation")}</Text>
      {!selected ? (
        <>
          <Choice label={t("mobile.cook.createFolder")} active={false} choose={() => pick("+")} />
          <Picker items={queue.folders ?? []} current={current} choose={pick} />
        </>
      ) : (
        <>
          <Text style={{ fontWeight: "600" }}>
            {selected === "+" ? t("mobile.cook.createFolder") : queue.folders?.find((x) => x.id === selected)?.name}
          </Text>
          <Button
            variant="ghost"
            label={t("mobile.cook.switchFolder")}
            disabled={save.isPending}
            onPress={() => {
              save.reset();
              pick("");
            }}
          />
          {save.isError && <Text>{t("mobile.cook.bindFailed")}</Text>}
          <Button
            variant="primary"
            label={t(selected === "+" ? "mobile.cook.createFolder" : "mobile.cook.bind")}
            disabled={selected === current || save.isPending}
            loading={save.isPending}
            onPress={() =>
              save.mutate(selected === "+" ? { projectId, create: true } : { projectId, folderId: selected }, {
                onSuccess: () => sheet.close(),
              })
            }
          />
        </>
      )}
    </>
  );
}

function Limit({ developer, limits }: { developer: Developer; limits: Limits }) {
  const { t } = useTranslation();
  const save = useCookingChange(useOrgId());
  const [entry, setEntry] = useState(limits.find((x) => x.agentId === developer.agentId));
  const [value, setValue] = useState(entry?.maxProjects ?? 1);
  return (
    <View style={{ gap: 8 }}>
      <Text style={{ fontWeight: "600" }}>{developer.name}</Text>
      <Text variant="footnote" tone="muted">
        {entry && `${t("mobile.cook.runningProjects", { total: entry.activeProjects })} · `}
        {save.isSuccess
          ? t("mobile.cook.saved")
          : entry
            ? t("mobile.cook.configured", { max: entry.maxProjects })
            : t("mobile.cook.noLimit")}
      </Text>
      <View style={{ flexDirection: "row", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
        <Button
          variant="secondary"
          label="−"
          hint={t("mobile.cook.less")}
          disabled={save.isPending || value <= 1}
          onPress={() => {
            save.reset();
            setValue(value - 1);
          }}
        />
        <Text accessibilityLiveRegion="polite">{value}</Text>
        <Button
          variant="secondary"
          label="+"
          hint={t("mobile.cook.more")}
          disabled={save.isPending || value >= 16}
          onPress={() => {
            save.reset();
            setValue(value + 1);
          }}
        />
        <Button
          variant="primary"
          label={t("mobile.cook.save")}
          loading={save.isPending}
          disabled={save.isPending || save.isSuccess}
          onPress={() =>
            save.mutate(
              { action: "agentLimit", agentId: developer.agentId, maxProjects: value },
              { onSuccess: (q) => setEntry(q.agentLimits?.find((x) => x.agentId === developer.agentId)) },
            )
          }
        />
      </View>
      {save.isError && <Text>{t("mobile.cook.saveFailed")}</Text>}
    </View>
  );
}

export function Controls({
  missions,
  leaders,
  projects,
  project,
  developers,
  queue,
  mayCreate,
  busy,
  select,
  write,
  crew,
}: {
  missions: Mission[];
  leaders: MissionEligibleAgent[];
  write: () => void;
  crew?: () => void;
  projects: Entry[];
  project?: Entry;
  developers: MissionEligibleAgent[];
  queue?: CookingQueue;
  mayCreate: boolean;
  busy: boolean;
  select: (id: string, isNew?: boolean) => void;
}) {
  const { t } = useTranslation(),
    sheet = useSheet();
  const { colors: c } = useTheme();
  const id = project?.id ?? "";
  const folder = boundFolder(project, queue?.bindings);
  const assigned = queue?.folders?.find((x) => x.id === folder);
  const policy = queue?.policies?.find((p) => p.projectId === id);
  const live = queue?.executions.filter((x) => x.projectId === id) ?? [];
  const active = live.filter((m) => m.status === "active");
  const limits = queue?.agentLimits;
  const noticeKey = `cooking.guide.${useOrgId()}.${useMeId()}`;
  const [hidden, hide] = useState(() => readValueSync(noticeKey) === "1");
  function dismiss() {
    hide(true);
    writeValueSync(noticeKey, "1");
  }
  const newProject = () => sheet.open(<NewProject created={(next) => select(next, true)} />);
  const picker = () =>
    sheet.open(
      <>
        <Text variant="title">{t("mobile.cook.project")}</Text>
        <Picker
          items={projects}
          threads={[...(queue?.executions ?? []), ...(queue?.items ?? [])].map((row) => {
            const leader = leaders.find((a) => a.agentId === missions.find((m) => m.id === row.missionId)?.agentId);
            const status =
              "status" in row
                ? t(`mobile.cook.${row.status as "active" | "paused" | "awaiting_close"}`)
                : t("missions.cooking.queue");
            return {
              ...row,
              detail: [leader?.name, status].filter(Boolean).join(" · "),
              open: () =>
                sheet.close(() => {
                  select(row.projectId);
                  router.push(chatHref(row.channelId, row.threadId));
                }),
            };
          })}
          current={id}
          choose={(next) => sheet.close(() => select(next))}
          folderFor={(p) => queue?.folders?.find((f) => f.id === boundFolder(p, queue.bindings))?.name ?? ""}
        />
      </>,
    );
  const directories = () => queue && sheet.open(<Folders queue={queue} projectId={id} current={assigned?.id ?? ""} />);
  const editTeam = () => sheet.open(<TeamEditor projectId={id} policy={policy} agents={developers} />);
  const editLimits = () =>
    sheet.open(
      <>
        <Text variant="title">{t("mobile.cook.limits")}</Text>
        <Text tone="muted">{t("mobile.cook.limitHint")}</Text>
        {!developers.length && <Text>{t("mobile.cook.noAccess")}</Text>}
        {developers.map((dev) => (
          <Limit key={dev.agentId} developer={dev} limits={limits ?? []} />
        ))}
      </>,
    );
  const consult = () => sheet.open(<Intern missions={active} />);
  const team = () =>
    sheet.open(
      <>
        <Text variant="title">{t("mobile.cook.team")}</Text>
        <Text tone="muted">{t("mobile.cook.optional")}</Text>
        <Row
          title={t("mobile.cook.permanent")}
          icon="members"
          detail={
            policy
              ? [
                  t("mobile.cook.eligible", { total: policy.memberIds.length }),
                  t(`mobile.cook.${policy.order}`),
                  `${live.length}/${policy.concurrency}`,
                ].join(" · ")
              : t("mobile.cook.all")
          }
          open={() => sheet.close(editTeam)}
        />
        {limits && <Row title={t("mobile.cook.limits")} icon="clock" open={() => sheet.close(editLimits)} />}
        <Row title={t("mobile.cook.interns")} icon="spark" open={() => sheet.close(consult)} />
      </>,
    );
  const guide = () =>
    sheet.open(
      <>
        <Text variant="title">{t("mobile.cook.guide")}</Text>
        <Text>{t("mobile.cook.welcome")}</Text>
        {projects.length > 0 && <Row title={t("mobile.cook.project")} icon="layers" open={() => sheet.close(picker)} />}
        {mayCreate && <Row title={t("mobile.cook.newProject")} icon="plus" open={() => sheet.close(newProject)} />}
        <Text tone="muted">{t("mobile.cook.guideCopy")}</Text>
        {project && queue?.folders && (
          <Row title={t("mobile.cook.folder")} icon="archive" open={() => sheet.close(directories)} />
        )}
        {project && queue?.policies && (
          <Row
            title={t("mobile.cook.team")}
            icon="members"
            detail={t("mobile.cook.guideTeam")}
            open={() => sheet.close(team)}
          />
        )}
        {project && crew && (
          <Row
            title={t("mobile.cook.crewTitle")}
            icon="spark"
            detail={t("mobile.cook.guideCrew")}
            open={() => sheet.close(crew)}
          />
        )}
        {project && (
          <Button variant="primary" wide label={t("mobile.cook.writeGoal")} onPress={() => sheet.close(write)} />
        )}
      </>,
    );
  return (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Pressable
          disabled={busy || !projects.length}
          accessibilityRole="button"
          onPress={picker}
          style={{ flex: 1, minHeight: 44, alignItems: "center", flexDirection: "row", gap: 8 }}
        >
          <Text numberOfLines={2} style={{ flexShrink: 1, fontWeight: "700" }}>
            {project?.name ?? t("mobile.cook.project")}
          </Text>
          <Icon name="chev" size={16} color={c.ink2} />
        </Pressable>
        {mayCreate && (
          <Pressable
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel={t("mobile.cook.newProject")}
            onPress={newProject}
            style={{
              width: 44,
              height: 44,
              justifyContent: "center",
              alignItems: "center",
              backgroundColor: c.raised,
              borderRadius: 12,
            }}
          >
            <Icon name="plus" color={c.greenText} />
          </Pressable>
        )}
        <Pressable
          disabled={busy}
          accessibilityRole="button"
          onPress={guide}
          style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <Icon name="book" size={18} color={c.greenText} />
          <Text>{t("mobile.cook.guide")}</Text>
        </Pressable>
      </View>
      {project && queue?.policies && (
        <View
          style={{ borderColor: c.line, borderBottomWidth: 1, flexDirection: "row", alignItems: "center", gap: 12 }}
        >
          {queue.folders && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                assigned ? `${t("mobile.cook.switchFolder")} · ${assigned.name}` : t("mobile.cook.bind")
              }
              disabled={busy}
              onPress={directories}
              style={{ flex: 1, minHeight: 44, gap: 8, alignItems: "center", flexDirection: "row" }}
            >
              <Icon name="archive" size={18} color={c.ink2} />
              <Text style={{ flexShrink: 1 }} variant="footnote" numberOfLines={2}>
                {assigned?.name ?? t("mobile.cook.bind")}
              </Text>
            </Pressable>
          )}
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={team}
            style={{ flexDirection: "row", alignItems: "center", minHeight: 44, gap: 8, maxWidth: "55%" }}
          >
            <Icon name="members" size={18} color={c.ink2} />
            <Text style={{ flexShrink: 1 }} variant="footnote">
              {t("mobile.cook.team")}
            </Text>
          </Pressable>
        </View>
      )}
      {!hidden && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text variant="footnote" tone="muted" style={{ flex: 1 }}>
            {t("mobile.cook.welcome")}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("common.close")}
            onPress={dismiss}
            style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="x" size={18} color={c.ink2} />
          </Pressable>
        </View>
      )}
    </>
  );
}
