import {
  type CookingBoard,
  type CookingCard,
  useCookingBoard,
  useIssueProjectAction,
  useSaveCookingBoard,
} from "@dougbot/client";
import { randomUUID } from "expo-crypto";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, View } from "react-native";
import { Button, Text } from "@/ui";
import { useOrgId } from "../shared/hooks";
import { useSheet } from "../shared/SheetHost";
import { TextArea } from "../shared/TextArea";
import { Choice } from "./CookingChoice";

const stages = ["ideas", "planned", "doing", "done"] as const;
const kinds = ["bug", "feature", "milestone", "note"] as const;

export function NewProject({ created }: { created: (id: string) => void }) {
  const { t } = useTranslation();
  const sheet = useSheet();
  const create = useIssueProjectAction(useOrgId());
  const [name, setName] = useState("");
  return (
    <>
      <Text variant="title">{t("mobile.cook.newProject")}</Text>
      <TextArea
        editable={!create.isPending}
        value={name}
        onChangeText={setName}
        accessibilityLabel={t("mobile.cook.project")}
        placeholder={t("mobile.cook.project")}
        minHeight={48}
        autoFocus
      />
      <Text tone="muted">{t("mobile.cook.newHint")}</Text>
      {create.isError && <Text>{t("mobile.cook.error")}</Text>}
      <Button
        variant="primary"
        label={t("mobile.cook.newProject")}
        disabled={create.isPending || !name.trim()}
        loading={create.isPending}
        onPress={() =>
          create.mutate(
            { type: "create", name: name.trim(), color: "graphite" },
            {
              onSuccess: (p) => {
                if (p) sheet.close(() => created(p.id));
              },
            },
          )
        }
      />
    </>
  );
}

function Editor({
  board,
  seed,
  notes,
  done,
}: {
  board: CookingBoard;
  seed: CookingCard;
  notes: boolean;
  done: (s: CookingCard["stage"]) => void;
}) {
  const { t } = useTranslation();
  const sheet = useSheet();
  const [card, edit] = useState(seed);
  const [confirm, ask] = useState(false);
  const save = useSaveCookingBoard(useOrgId());
  const exists = board.cards.some((c) => c.id === card.id);
  const submit = (remove: boolean) => {
    if (save.isPending) return;
    const cards = remove
      ? board.cards.filter((c) => c.id !== card.id)
      : exists
        ? board.cards.map((c) => (c.id === card.id ? card : c))
        : [...board.cards, card];
    save.mutate({ ...board, cards }, { onSuccess: () => sheet.close(() => done(card.stage)) });
  };
  return (
    <>
      <Text variant="title">{t(notes ? "mobile.cook.notes" : "mobile.cook.card")}</Text>
      {!notes && (
        <>
          <TextArea
            editable={!save.isPending}
            accessibilityLabel={t("mobile.cook.title")}
            placeholder={t("mobile.cook.title")}
            value={card.title}
            onChangeText={(title) => edit({ ...card, title })}
            minHeight={48}
            limit={{ max: 160 }}
          />
          <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
            {kinds.map((kind) => (
              <Choice
                disabled={save.isPending}
                key={kind}
                label={t(`mobile.cook.${kind}`)}
                active={card.kind === kind}
                choose={() => edit({ ...card, kind })}
              />
            ))}
          </View>
          <Text>{t("mobile.cook.stage")}</Text>
          <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
            {stages.map((stage) => (
              <Choice
                disabled={save.isPending}
                key={stage}
                label={t(`mobile.cook.${stage}`)}
                active={card.stage === stage}
                choose={() => edit({ ...card, stage })}
              />
            ))}
          </View>
        </>
      )}
      <TextArea
        editable={!save.isPending}
        accessibilityLabel={t("mobile.cook.notes")}
        placeholder={t("mobile.cook.write")}
        value={card.notes}
        onChangeText={(value) => edit({ ...card, notes: value })}
        minHeight={112}
        maxHeight={240}
        limit={{ max: 8000 }}
      />
      {save.isError && <Text>{t("mobile.cook.conflict")}</Text>}
      {confirm ? (
        <>
          <Text>{t("mobile.cook.confirmDelete")}</Text>
          <Button
            variant="secondary"
            label={t("mobile.cook.remove")}
            loading={save.isPending}
            onPress={() => submit(true)}
          />
          <Button variant="ghost" label={t("common.cancel")} disabled={save.isPending} onPress={() => ask(false)} />
        </>
      ) : (
        <>
          <Button
            wide
            variant="primary"
            label={t("mobile.cook.save")}
            loading={save.isPending}
            disabled={!card.title.trim() || card.title.length > 160 || card.notes.length > 8000}
            onPress={() => submit(false)}
          />
          <Button variant="ghost" label={t("common.cancel")} disabled={save.isPending} onPress={() => sheet.close()} />
          {exists && (
            <Button
              variant="text"
              label={t("mobile.cook.remove")}
              disabled={save.isPending}
              onPress={() => ask(true)}
            />
          )}
        </>
      )}
    </>
  );
}

export function Board({
  projectId,
  notes,
  draft,
}: {
  projectId: string;
  notes: boolean;
  draft: (value: string) => void;
}) {
  const { t } = useTranslation();
  const sheet = useSheet();
  const query = useCookingBoard(useOrgId(), projectId);
  const [stage, select] = useState<CookingCard["stage"]>("ideas");
  const board = query.data;
  if (query.isError)
    return <Button variant="secondary" label={t("mobile.cook.retry")} onPress={() => void query.refetch()} />;
  if (!board) return <Text>{t("mobile.cook.loading")}</Text>;
  const cards = board.cards.filter((c) => c.id !== projectId);
  const shown = notes ? board.cards.filter((c) => c.id === projectId) : cards.filter((c) => c.stage === stage);
  const open = (card?: CookingCard) =>
    sheet.open(
      <Editor
        board={board}
        seed={
          card ?? {
            id: notes ? projectId : randomUUID(),
            title: notes ? t("mobile.cook.notes") : "",
            notes: "",
            kind: notes ? "note" : "feature",
            stage,
          }
        }
        notes={notes}
        done={select}
      />,
    );
  return (
    <>
      {!notes && (
        <ScrollView horizontal contentContainerStyle={{ gap: 6 }}>
          {stages.map((s) => (
            <Choice
              key={s}
              label={`${t(`mobile.cook.${s}`)} · ${cards.filter((c) => c.stage === s).length}`}
              active={s === stage}
              choose={() => select(s)}
            />
          ))}
        </ScrollView>
      )}
      {!shown.length && <Text tone="muted">{t("mobile.cook.begin")}</Text>}
      {board.cards.length >= 250 && (!notes || !shown.length) && <Text>{t("mobile.cook.boardFull")}</Text>}
      {board.cards.length < 250 && (!notes || !shown.length) && (
        <Button
          variant="secondary"
          label={t(notes ? "mobile.cook.write" : "mobile.cook.newCard")}
          onPress={() => open()}
        />
      )}
      {shown.map((card) => (
        <View key={card.id} style={{ gap: 6 }}>
          <Pressable accessibilityRole="button" style={{ gap: 6, minHeight: 50 }} onPress={() => open(card)}>
            <Text tone="muted" variant="footnote">
              {t(`mobile.cook.${card.kind}`)} · {t("mobile.cook.edit")}
            </Text>
            {!notes && <Text style={{ fontWeight: "700" }}>{card.title}</Text>}
            <Text numberOfLines={notes ? undefined : 2}>{card.notes}</Text>
          </Pressable>
          <Button
            variant="text"
            disabled={notes && !card.notes.trim()}
            label={t("mobile.cook.draft")}
            onPress={() => draft(notes ? card.notes : [card.title, card.notes].filter(Boolean).join("\n\n"))}
          />
        </View>
      ))}
    </>
  );
}
