import type { Routine } from "@dougbot/client";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import {
  type RoutineFix,
  routineStateTime,
  routineStateWords,
  usageContinueBlock,
  usageContinueOffered,
} from "@dougbot/client/lib/routine-view";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, Chip, PixelOrbit, Text } from "@/ui";
import { router } from "@/ui/navigation";
import { Note } from "../ai/parts";
import { useDirectory, useNamesComputers } from "../shared/hooks";
import { agentLook } from "../shared/logic";
import { type useRoutineControls, useSay } from "./hooks";
import { FIX_ICON, STATE_ICON } from "./logic";

/** The routine's state as a chip ("Pausada: o agente não está mais no canal", "Falhando (3 seguidas)"…). */
export function StateChip({ routine: r }: { routine: Routine }) {
  const { t, i18n } = useTranslation();
  const say = useSay();
  const dir = useDirectory();
  const names = useNamesComputers();
  const state = routineStateWords(r, routineStateTime(t, i18n.language, r), names);
  if (r.state === "running")
    return (
      <Chip
        label={say(state)}
        leading={<PixelOrbit color={agentLook(dir.agentById.get(r.agentId)).color} size={10} />}
      />
    );
  return <Chip label={say(state)} icon={STATE_ICON[state.icon]} />;
}

/**
 * A run waiting on its plan's or budget's limit (the web's note): it picks up by itself. Paused near the limit,
 * Continuar agora lets it go on now for its creator, the agent's owner and admins (everyone else sees the button
 * greyed with the reason); at the limit itself there is nothing to continue.
 */
export function UsagePausedNote({
  routine: r,
  controls,
}: {
  routine: Routine;
  controls: ReturnType<typeof useRoutineControls>;
}) {
  const { t } = useTranslation();
  const blocked = usageContinueBlock(r);
  if (!usageContinueOffered(r))
    return (
      <View style={styles.usagePause}>
        <Text variant="footnote" tone="muted">
          {t("routines.usagePause.lineLimit")}
        </Text>
      </View>
    );
  return (
    <View style={styles.usagePause}>
      <Text variant="footnote" tone="muted">
        {t("routines.usagePause.line")}
      </Text>
      <Button
        size="sm"
        variant="primary"
        icon="play"
        label={t("usageCard.continue")}
        disabled={blocked !== null}
        loading={controls.action.isPending}
        onPress={controls.continueUsage}
      />
      {blocked ? (
        <Text variant="footnote" tone="muted">
          {t(`routines.usagePause.${blocked}`)}
        </Text>
      ) : null}
    </View>
  );
}

/** The one-tap fix of a paused routine ("Adicionar agente ao canal", "Assumir rotina", "Retomar"). */
export function FixButton({ fix, controls }: { fix: RoutineFix; controls: ReturnType<typeof useRoutineControls> }) {
  const { t } = useTranslation();
  return (
    <Button
      size="sm"
      variant={fix === "resume" ? "secondary" : "primary"}
      icon={FIX_ICON[fix]}
      label={t(`routines.fix.${fix}`)}
      loading={controls.action.isPending}
      onPress={() => controls.fix(fix)}
    />
  );
}

const styles = StyleSheet.create({
  usagePause: { gap: 8, paddingTop: 16, paddingHorizontal: 4, alignItems: "flex-start" },
});

/**
 * The routine's agent can't read what its trigger needs (none of the mailboxes, the picked one, a connection), as the
 * web's: the cause, and its profile, where who connected it gives the agent access.
 */
export function AgentAccessNote({
  agentId,
  words,
  values,
}: {
  agentId: string;
  words: string;
  values?: Record<string, string>;
}) {
  const { t } = useTranslation();
  const name = useDirectory().agentById.get(agentId)?.name ?? "";
  return (
    <View style={accessStyles.note}>
      <Note icon="lock">{t(words, { ...agentGrammar(name), ...values })}</Note>
      <Button
        variant="secondary"
        size="sm"
        label={t("mail.routine.giveAccess")}
        onPress={() => router.push(`/agent/${agentId}` as never)}
      />
    </View>
  );
}

const accessStyles = StyleSheet.create({
  note: { gap: 8, paddingHorizontal: 16, paddingTop: 12, alignItems: "flex-start" },
});
