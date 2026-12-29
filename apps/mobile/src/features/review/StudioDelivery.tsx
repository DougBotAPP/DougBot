import { timecode } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import type { StudioAction, StudioProject } from "@dougbot/ui/app-api";
import { useMemo, useState } from "react";
import { Alert, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, GroupedHeader, GroupedList, GroupedRow, Locked, Segmented, Text } from "@/ui";
import { router } from "@/ui/navigation";
import { DayTimePicker } from "../reminders/DayTimePicker";
import { atDayTime, dayChoices, dayOffsetOf, defaultCustom } from "../reminders/logic";
import { useNow } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { useReviewWords } from "./media";
import { StudioField, studioStyles as styles, useStudioWords } from "./StudioFields";
import { latestMaster, productionMetrics } from "./studio-logic";

type Props = { project: StudioProject; act: (request: StudioAction) => void };
type Format = Extract<StudioAction, { kind: "derive" }>["format"];

const NEXT_AT_OPTIONS: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
};
const nextAtFormats = new Map<string, Intl.DateTimeFormat>();

function formatNextAt(iso: string, pt: boolean): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return date.toString();
  const locale = pt ? "pt-BR" : "en";
  let format = nextAtFormats.get(locale);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, NEXT_AT_OPTIONS);
    nextAtFormats.set(locale, format);
  }
  return format.format(date);
}

function Variants({ project, act, at }: Props & { at: number }) {
  const w = useStudioWords();
  const { pt } = w;
  const r = useReviewWords();
  const [format, setFormat] = useState<Format>("short");
  const [aspect, setAspect] = useState<StudioProject["input"]["aspect"]>("9:16");
  const [language, setLanguage] = useState<"pt" | "en">(project.input.language === "pt" ? "en" : "pt");
  const scenes = project.review?.scenes ?? [];
  const [selected, setSelected] = useState(at);
  const index = selected < scenes.length ? selected : 0;
  const name = (i: number) => [`${r.studio.scene} ${i + 1}`, scenes[i]?.label].filter(Boolean).join(" · ");
  const translate = format === "translation";
  const caption = translate
    ? pt
      ? "Traduz o roteiro e as legendas. A IA pode gerar custos."
      : "Translates the script and captions. AI charges may apply."
    : format === "short"
      ? pt
        ? "Até 60 segundos a partir da cena escolhida."
        : "Up to 60 seconds from the chosen shot."
      : pt
        ? "Até seis segundos de cada cena do início, meio e fim."
        : "Up to six seconds each from the beginning, middle and end.";
  const label = pt ? "Criar e enviar à Revisão" : "Create and send to Review";
  const create = () =>
    act({ kind: "derive", format, aspect, scene: format === "short" ? index : 0, ...(translate ? { language } : {}) });
  return (
    <View style={styles.actions}>
      <Segmented
        wide
        value={format}
        onChange={(v) => setFormat(v as Format)}
        items={[
          { key: "short", label: "Short" },
          { key: "trailer", label: "Trailer" },
          { key: "translation", label: pt ? "Tradução" : "Translation" },
        ]}
      />
      {format === "short" ? (
        <GroupedList>
          <GroupedRow
            label={pt ? "Cena de origem" : "Start at"}
            menu
            sub={name(index)}
            subLines={0}
            onPress={async () => {
              const pick = await pickOne({
                title: r.studio.scenes,
                value: String(index),
                options: scenes.map((item, i) => ({ key: String(i), label: name(i), sub: timecode(item.startMs) })),
              });
              if (pick !== null) setSelected(Number(pick));
            }}
          />
        </GroupedList>
      ) : null}
      {translate ? (
        <Segmented
          wide
          value={language}
          onChange={(v) => setLanguage(v as "pt" | "en")}
          items={[
            { key: "pt", label: "Português" },
            { key: "en", label: "English" },
          ]}
        />
      ) : null}
      <GroupedHeader>{w.aspect}</GroupedHeader>
      <Segmented
        wide
        value={aspect}
        onChange={(v) => setAspect(v as typeof aspect)}
        items={["9:16", "16:9", "1:1"].map((key) => ({ key, label: key }))}
      />
      <Text variant="footnote" tone="muted">
        {caption}
        {translate && project.input.voice ? ` ${w.voiceCost}` : ""}
      </Text>
      <Button
        variant="primary"
        wide
        label={label}
        disabled={!scenes.length}
        onPress={() =>
          Alert.alert(
            label,
            [w.toReview, caption, translate && project.input.voice ? w.voiceCost : ""].filter(Boolean).join(" "),
            [
              { text: r.cancel, style: "cancel" },
              { text: label, onPress: create },
            ],
          )
        }
      />
    </View>
  );
}

function Episodes({ project, act, allowed }: Props & { allowed: boolean }) {
  const { pt } = useStudioWords();
  const now = useNow(30_000);
  const [cadence, setCadence] = useState<"daily" | "weekly">(project.cadence === "daily" ? "daily" : "weekly");
  const [days] = useState(() => dayChoices(new Date(), 31));
  const [pick, setPick] = useState(() => {
    if (project.nextAt) {
      const date = new Date(project.nextAt);
      const dayOffset = dayOffsetOf(date, days[0]);
      if (days[dayOffset]) return { dayOffset, time: { hour: date.getHours(), minute: date.getMinutes() } };
    }
    return defaultCustom();
  });
  const start = atDayTime(days[pick.dayOffset], pick.time);
  const future = start.getTime() > now;
  return (
    <View style={styles.actions}>
      {allowed ? (
        <>
          <Segmented
            wide
            value={cadence}
            onChange={(v) => setCadence(v as typeof cadence)}
            items={[
              { key: "daily", label: pt ? "Todo dia" : "Daily" },
              { key: "weekly", label: pt ? "Toda semana" : "Weekly" },
            ]}
          />
          <DayTimePicker days={days} value={pick} onChange={setPick} />
          <Text variant="footnote" tone="muted">
            {pt
              ? "A IA prepara apenas o roteiro e pode gerar custos. Confirme o orçamento de cada vídeo antes de produzir."
              : "AI prepares storyboards only and may incur costs. Each video needs budget approval."}
          </Text>
          {!future ? <Text tone="danger">{pt ? "Escolha um horário futuro." : "Choose a future time."}</Text> : null}
          <Button
            wide
            variant="primary"
            disabled={!future}
            label={
              project.nextAt
                ? pt
                  ? "Atualizar agenda"
                  : "Update schedule"
                : pt
                  ? "Agendar roteiros"
                  : "Schedule storyboards"
            }
            onPress={() => {
              if (start.getTime() > Date.now()) act({ kind: "schedule", cadence, firstAt: start.toISOString() });
            }}
          />
        </>
      ) : null}
      {project.nextAt ? (
        <Button
          wide
          variant="secondary"
          label={pt ? "Parar série" : "Stop series"}
          onPress={() => act({ kind: "schedule", cadence: "off" })}
        />
      ) : null}
    </View>
  );
}

function Results({ project, act }: Props) {
  const { pt } = useStudioWords();
  const base = project.metrics;
  const [views, setViews] = useState(String(base?.views ?? ""));
  const [retention, setRetention] = useState(String(base?.retention ?? ""));
  const [drop, setDrop] = useState(base?.dropAtMs === undefined ? "" : String(base.dropAtMs / 1000));
  const [notes, setNotes] = useState(base?.notes ?? "");
  const duration = latestMaster(project.outputs)?.durationMs ?? 0;
  const metrics = productionMetrics(views, retention, drop, notes, duration);
  return (
    <View style={styles.actions}>
      <Text tone="muted" variant="footnote">
        {project.input.remember && project.client
          ? pt
            ? "Os dados informados orientam os próximos roteiros desse cliente."
            : "These results guide this client’s next storyboards."
          : pt
            ? "Estes dados ficam apenas neste projeto."
            : "These results stay in this project."}
      </Text>
      <StudioField
        label={pt ? "Visualizações" : "Views"}
        keyboardType="number-pad"
        value={views}
        onChangeText={setViews}
      />
      <StudioField
        label={pt ? "Retenção média (0 a 100%)" : "Average retention (0 to 100%)"}
        keyboardType="decimal-pad"
        value={retention}
        onChangeText={setRetention}
      />
      <StudioField
        label={pt ? "Ponto de queda em segundos (opcional)" : "Drop-off in seconds (optional)"}
        placeholder={`0 – ${duration / 1000}`}
        keyboardType="decimal-pad"
        value={drop}
        onChangeText={setDrop}
      />
      <StudioField
        label={pt ? "O que funcionou?" : "What worked?"}
        value={notes}
        onChangeText={setNotes}
        multiline
        limit={{ max: 500 }}
      />
      <Button
        variant="primary"
        wide
        label={pt ? "Salvar resultados" : "Save results"}
        disabled={!metrics}
        onPress={() => metrics && act({ kind: "metrics", metrics })}
      />
    </View>
  );
}

export function StudioDelivery(props: Props & { busy: boolean; at: number; mayCreate: boolean }) {
  const { project, busy, at, mayCreate } = props;
  const { pt } = useStudioWords();
  const { org } = useOrg();
  const allowed = mayCreate && can(org, "manage_routines");
  const [panel, setPanel] = useState<"versions" | "schedule" | "results" | null>(null);
  const toggle = (v: typeof panel) => setPanel(v === panel ? null : v);
  const master = latestMaster(project.outputs);
  const make =
    mayCreate &&
    master &&
    project.review?.scenes.length &&
    project.review.status !== "archived" &&
    project.review.status !== "locked";
  const versions = useMemo(() => project.outputs.filter((o) => o.kind !== "master"), [project.outputs]);
  const nextAtLabel = useMemo(
    () => (project.nextAt ? formatNextAt(project.nextAt, pt) : undefined),
    [project.nextAt, pt],
  );
  const schedule = !!project.board && !project.input.sources.length && (allowed || !!project.nextAt);
  if (!master && !schedule) return null;
  return (
    <Locked when={busy} style={styles.actions}>
      {versions.length ? (
        <View>
          <GroupedHeader>{pt ? "Outras versões" : "Other versions"}</GroupedHeader>
          <GroupedList>
            {versions.map((o) => (
              <GroupedRow
                key={o.artifactId}
                icon="play"
                label={
                  o.kind === "translation"
                    ? pt
                      ? "Tradução"
                      : "Translation"
                    : o.kind === "short"
                      ? "Short"
                      : "Trailer"
                }
                sub={`${o.aspect} · ${timecode(o.durationMs)}`}
                chevron
                onPress={() => router.push(`/video-studio?review=${encodeURIComponent(o.reviewId)}`)}
              />
            ))}
          </GroupedList>
        </View>
      ) : null}
      <GroupedList>
        {make ? (
          <GroupedRow
            icon="crop"
            label={pt ? "Cortes e outros idiomas" : "Clips and languages"}
            labelLines={0}
            onPress={() => toggle("versions")}
            checked={panel === "versions"}
          />
        ) : null}
        {schedule ? (
          <GroupedRow
            icon="calendar"
            label={pt ? "Próximos episódios" : "Next episodes"}
            sub={nextAtLabel}
            onPress={() => toggle("schedule")}
            checked={panel === "schedule"}
          />
        ) : null}
        {mayCreate && master ? (
          <GroupedRow
            icon="chart"
            label={pt ? "Desempenho do vídeo" : "Video performance"}
            value={project.metrics ? `${project.metrics.retention}%` : undefined}
            onPress={() => toggle("results")}
            checked={panel === "results"}
          />
        ) : null}
      </GroupedList>
      {panel === "versions" && make ? <Variants {...props} at={at} /> : null}
      {panel === "schedule" && schedule ? <Episodes {...props} allowed={allowed} /> : null}
      {panel === "results" && master && mayCreate ? <Results {...props} /> : null}
    </Locked>
  );
}
