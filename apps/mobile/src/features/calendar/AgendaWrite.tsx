import type { AgendaPlanning, AgendaTaskInput } from "@dougbot/client";
import { useAgendaWrite, useIssueProjects } from "@dougbot/client";
import { shortLength } from "@dougbot/client/lib/agenda";
import type { PhraseKind } from "@dougbot/client/lib/agenda-phrase";
import { whenWords } from "@dougbot/client/lib/agenda-words";
import { formatTime } from "@dougbot/client/lib/format";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, PAGE_X, Text, TOUCH, Token, TokenWrap } from "@/ui";
import { useOrgId } from "../shared/hooks";
import { TextArea } from "../shared/TextArea";
import { repeatText } from "./words";

const TITLE_MAX = 300;

/**
 * One line to write a task as one says it (the web's `Capture`): what was understood stands under it, each piece with
 * its × to say it isn't that. The keyboard's own microphone writes in it too.
 */
export function AgendaWrite({
  now,
  planning,
  agents,
  onAdd,
}: {
  now: Date;
  planning: AgendaPlanning;
  agents: { id: string; name: string; handle?: string }[];
  onAdd: (input: AgendaTaskInput, agentId: string | null) => Promise<boolean>;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const projects = useIssueProjects(useOrgId()).data?.projects ?? [];
  const line = useAgendaWrite({ now, planning, onAdd, language: lang, projects, agents });
  const { text, phrase, day, time } = line;

  /** A piece that came from the words: its × gives them back to the title. */
  const piece = (kinds: PhraseKind[], label: string) => {
    const mark = kinds.map((k) => phrase.marks.find((m) => m.kind === k)).find(Boolean);
    return (
      <Token
        key={kinds[0]}
        label={label}
        {...(mark
          ? { onRemove: () => line.drop(mark), removeLabel: t("agenda.write.drop", { words: mark.text }) }
          : {})}
      />
    );
  };
  const pieces = [
    phrase.day ? (
      piece(phrase.repeat ? [] : time !== null ? ["time", "day"] : ["day"], whenWords(t, lang, phrase.day, time, now))
    ) : (
      <Token
        key="day"
        label={day ? whenWords(t, lang, day, time, now) : t("agenda.write.noDay")}
        onPress={line.toggleDay}
      />
    ),
    phrase.minutes !== null && piece(["length"], shortLength(phrase.minutes)),
    phrase.repeat && day && piece(["repeat"], repeatText(t, lang, { ...phrase.repeat, timezone: "UTC", start: day })),
    phrase.priority && piece(["priority"], t("agenda.write.high")),
    phrase.projectId && piece(["project"], projects.find((p) => p.id === phrase.projectId)?.name ?? ""),
    phrase.agentId &&
      piece(["agent"], t("agenda.write.agent", { name: agents.find((a) => a.id === phrase.agentId)?.name ?? "" })),
  ].filter(Boolean);
  const warn = line.checking
    ? t("agenda.write.checking")
    : line.checkAgain
      ? t("agenda.write.checkFailed")
      : line.past
        ? t("agenda.write.past")
        : line.clash
          ? t("agenda.write.clash", { title: line.clash.title })
          : null;

  return (
    <View style={styles.box}>
      <TextArea
        value={text}
        onChangeText={line.change}
        placeholder={t("agenda.write.example")}
        accessibilityLabel={t("agenda.write.label")}
        multiline={false}
        minHeight={TOUCH}
        maxLength={TITLE_MAX}
        returnKeyType="done"
        submitBehavior="submit"
        onSubmitEditing={() => void line.submit()}
      />
      {text.trim() ? (
        <>
          <TokenWrap>{pieces}</TokenWrap>
          {warn ? (
            <Text variant="footnote" tone="muted">
              {warn}
            </Text>
          ) : null}
          <View style={styles.acts}>
            <Button
              variant="primary"
              size="sm"
              label={t("agenda.write.add")}
              disabled={!phrase.title}
              loading={line.saving}
              onPress={() => void line.submit()}
            />
            {line.checkAgain ? (
              <Button variant="secondary" size="sm" label={t("common.retry")} onPress={line.checkAgain} />
            ) : null}
            {line.offerAt !== null ? (
              <Button
                variant="secondary"
                size="sm"
                label={t(time === null ? "agenda.write.fits" : "agenda.write.use", {
                  time: formatTime(lang, line.offerAt),
                })}
                onPress={line.takeOffer}
              />
            ) : null}
          </View>
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { paddingHorizontal: PAGE_X, paddingBottom: 8, gap: 8 },
  acts: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});
