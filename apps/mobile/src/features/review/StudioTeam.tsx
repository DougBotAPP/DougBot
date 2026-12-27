import { useAgents } from "@dougbot/client";
import type { StudioTeam } from "@dougbot/ui/app-api";
import { View } from "react-native";
import { GroupedHeader, GroupedList, GroupedRow, SkeletonList } from "@/ui";
import { useOrgId } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { RetryLine } from "../shared/TeamSkyEmpty";
import { useStudioWords } from "./StudioFields";

export function StudioTeamPicker({ team, onChange }: { team: StudioTeam; onChange: (next: StudioTeam) => void }) {
  const { pt } = useStudioWords();
  const agents = useAgents(useOrgId());
  const labels = {
    writer: pt ? "Roteiro" : "Writer",
    director: pt ? "Direção" : "Director",
    editor: pt ? "Edição" : "Editor",
    reviewer: pt ? "Revisão" : "Reviewer",
  };
  const auto = pt ? "Automático" : "Automatic";
  if (agents.isLoading) return <SkeletonList rows={2} />;
  if (agents.isError) return <RetryLine onRetry={() => void agents.refetch()} />;
  if (!agents.data?.length) return null;
  const choices = agents.data.map((agent) => ({
    key: agent.id,
    label: agent.name,
    leading: { kind: "agent" as const, agentId: agent.id },
  }));
  return (
    <View>
      <GroupedHeader>{pt ? "Equipe de produção" : "Production team"}</GroupedHeader>
      <GroupedList>
        {(["writer", "director", "editor", "reviewer"] as const).map((role) => (
          <GroupedRow
            key={role}
            label={labels[role]}
            menu
            sub={choices.find((a) => a.key === team[role])?.label ?? auto}
            subLines={0}
            onPress={async () => {
              const key = await pickOne({
                title: labels[role],
                options: [{ key: "auto", label: auto }, ...choices],
                value: team[role] ?? "auto",
              });
              if (key === null) return;
              const next = { ...team };
              if (key === "auto") delete next[role];
              else next[role] = key;
              onChange(next);
            }}
          />
        ))}
      </GroupedList>
    </View>
  );
}
