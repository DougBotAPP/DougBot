import {
  keys,
  type Mission,
  type ThreadInfo,
  useCloseMission,
  useFollowThread,
  useMissionControl,
  useTaskFromMessage,
  useThreadInfo,
  useThreadMutation,
} from "@dougbot/client";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { useDirectory, useOrgId } from "../shared/hooks";
import { genderOf, previewOf } from "../shared/logic";
import { SheetTitle } from "../shared/PromptForm";
import { ActionList, successHaptic, Tile } from "../shared/parts";
import { useSheet } from "../shared/SheetHost";

export type ThreadHomeInfo = { kind: "channel"; channel: string } | { kind: "dm"; name: string };

export interface ThreadOptionsProps {
  thread: ThreadInfo;
  mission: Mission | null;
  /** "Criar tarefa com esta conversa" is offered: the person may write here (ADR doug-0018). */
  canTask?: boolean;
  /** "Transformar em missão" (a plain thread). */
  onMission?: () => void;
  /** "Fixadas" of the conversation. */
  onPins?: () => void;
}

/** Lazily loaded ⋯ sheet of a thread or a mission. */
export function ThreadOptionsSheet({
  thread,
  mission,
  home,
  onMission,
  onPins,
  canTask = false,
}: ThreadOptionsProps & { home: ThreadHomeInfo }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const dir = useDirectory();
  const toast = useToast();
  const sheet = useSheet();
  const qc = useQueryClient();
  const mutate = useThreadMutation(orgId);
  const follow = useFollowThread(orgId);
  // The sheet keeps the thread it opened with: "Seguir" reads the live view.
  const live = useThreadInfo(orgId, thread.id);
  const following = Boolean(live.data?.following ?? thread.following);
  const setFollowing = (next: boolean) => {
    const key = keys.threadInfo(orgId, thread.id);
    const put = (value: boolean) =>
      qc.setQueryData<ThreadInfo>(key, (cur) => (cur ? { ...cur, following: value } : cur));
    put(next);
    follow.mutate(
      { threadId: thread.id, following: next },
      {
        onError: () => {
          put(!next);
          fail();
        },
      },
    );
  };
  const control = useMissionControl(orgId);
  const close = useCloseMission(orgId);
  // A thread on a GIF or a sticker has no words of its own to title it (ADR 0091).
  const title = thread.title?.trim() || previewOf(thread.rootText) || t("mobile.chat.thread");
  const name = mission ? (dir.agentById.get(mission.agentId)?.name ?? "") : "";
  const g = genderOf(name);
  const fail = () => toast({ title: t("mobile.app.failed"), icon: "x" });
  const toTask = useTaskFromMessage(orgId);
  const makeTask = () =>
    toTask.mutate(thread.id, {
      onSuccess: (task) => {
        sheet.close();
        toast({
          title: t("mobile.task.made", { number: task.number }),
          subtitle: t("mobile.task.madeSub"),
          icon: "issue",
          action: { label: t("mobile.task.open"), onPress: () => router.push(`/issues/${task.number}`) },
        });
      },
      onError: fail,
    });
  const act = (action: "archive") =>
    mutate.mutate(
      { type: "action", thread, action },
      {
        onSuccess: () => {
          sheet.close();
          toast({
            title: t(`mobile.thread.done.${action}`),
            icon: "archive",
          });
          if (router.canGoBack()) router.back();
        },
        onError: fail,
      },
    );
  const open =
    mission &&
    (mission.status === "active" ||
      mission.status === "paused" ||
      mission.status === "proposed" ||
      mission.status === "awaiting_close");
  return (
    <>
      <SheetTitle
        leading={<Tile icon={mission ? "target" : "reply"} />}
        title={title}
        subtitle={
          home.kind === "channel"
            ? t(mission ? "mobile.thread.missionIn" : "mobile.thread.threadIn", { channel: home.channel })
            : t(mission ? "mobile.chat.missionWith" : "mobile.chat.threadWith", { name: home.name })
        }
      />
      <ActionList
        items={[
          {
            key: "follow",
            icon: "bell" as const,
            label: t("mobile.thread.follow"),
            hint: t("mobile.thread.followHint"),
            checked: following,
            onPress: () => setFollowing(!following),
          },
          ...(onPins ? [{ key: "pins", icon: "pin" as const, label: t("mobile.pins.title"), onPress: onPins }] : []),
          ...(mission
            ? [
                {
                  key: "plan",
                  icon: "list" as const,
                  label: t("mobile.thread.seePlan"),
                  onPress: () => {
                    sheet.close();
                    router.push(`/mission/${mission.id}`);
                  },
                },
                ...(mission.canAct && mission.status === "active"
                  ? [
                      {
                        key: "pause",
                        icon: "pause" as const,
                        label: t("mobile.thread.pause"),
                        hint: t(`mobile.thread.pauseHint${g}`, { name }),
                        onPress: () =>
                          control.mutate(
                            { missionId: mission.id, action: "pause" },
                            {
                              onSuccess: () => {
                                sheet.close();
                                toast({ title: t("mobile.thread.done.paused"), agentId: mission.agentId });
                              },
                              onError: fail,
                            },
                          ),
                      },
                    ]
                  : []),
                ...(mission.canAct && mission.status === "paused"
                  ? [
                      {
                        key: "resume",
                        icon: "sparkle" as const,
                        label: t("mobile.thread.resume"),
                        onPress: () =>
                          control.mutate(
                            { missionId: mission.id, action: "resume" },
                            {
                              onSuccess: () => {
                                sheet.close();
                                toast({ title: t("mobile.thread.done.resumed"), agentId: mission.agentId });
                              },
                              onError: fail,
                            },
                          ),
                      },
                    ]
                  : []),
              ]
            : [
                // The conversation becomes a task's, without moving (ADR doug-0018).
                ...(canTask && thread.task === null && thread.state !== "archived"
                  ? [
                      {
                        key: "task",
                        icon: "issue" as const,
                        label: t("mobile.task.makeThread"),
                        hint: t("mobile.task.madeSub"),
                        onPress: makeTask,
                      },
                    ]
                  : []),
                ...(onMission
                  ? [
                      {
                        key: "mission",
                        icon: "target" as const,
                        label: t("mobile.chat.toMission"),
                        hint: t("mobile.thread.toMissionHint"),
                        onPress: onMission,
                      },
                    ]
                  : []),
              ]),
        ]}
      />
      <ActionList
        items={[
          ...(mission
            ? mission.canManage && open
              ? [
                  {
                    key: "done",
                    icon: "check" as const,
                    label: t("mobile.thread.conclude"),
                    hint: t("mobile.thread.concludeHint"),
                    onPress: () =>
                      close.mutate(
                        { missionId: mission.id, outcome: "done", saveToWiki: true },
                        {
                          onSuccess: () => {
                            sheet.close();
                            successHaptic();
                            toast({ title: t("mobile.thread.done.concluded"), agentId: mission.agentId });
                          },
                          onError: fail,
                        },
                      ),
                  },
                ]
              : []
            : // No "Fechar": done is a task's state, never a conversation's (ADR doug-0018).
              []),
          ...(thread.canManage
            ? [
                {
                  key: "archive",
                  icon: "archive" as const,
                  label: t("mobile.thread.archive"),
                  hint: t("mobile.thread.archiveHint"),
                  onPress: () => act("archive"),
                },
              ]
            : []),
        ]}
      />
    </>
  );
}
