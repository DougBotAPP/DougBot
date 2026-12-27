import { useApi } from "@dougbot/client";
import {
  type DominoView,
  dominoConfirm,
  dominoSay,
  type RestoreView,
  restoreSay,
  whenWords,
  type XrayView,
  xraySay,
} from "@dougbot/client/lib/impact-review";
import { type FactStatus, type ImpactStatus, togglePick } from "@dougbot/ui/blocks/spec";
import { Image } from "expo-image";
import { memo, type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { Button, haptics, Icon, type IconName, Text } from "@/ui";
import { FileRefText } from "../chat/FileRefText";
import { MessageRefText } from "../chat/MessageRefText";
import { ownSource } from "../review/media";
import { useColors, useOrgId } from "../shared/hooks";
import type { MobileSayContext, MobileValues } from "./StudioParts";

/**
 * The impact blocks on the phone (ADR 0113, `@dougbot/ui/blocks/impact-review`), the web's `ImpactParts.tsx` in
 * native parts: the domino effect of a changed value, an art's X-ray and one detail put back from an earlier version.
 * Each asks once more before it speaks, and the words it sends are the web's (`@dougbot/client/lib/impact-review`).
 */

const STATUS_ICON: Record<ImpactStatus, IconName> = { draft: "file", file: "file", scheduled: "clock", sent: "send" };
const FACT_ICON: Record<FactStatus, IconName> = {
  confirmed: "checkc",
  calculated: "plus",
  presumed: "help",
  contradictory: "info",
};

function useStatusInk() {
  const c = useColors();
  return (s: FactStatus | ImpactStatus) =>
    s === "confirmed"
      ? c.greenText
      : s === "contradictory"
        ? c.danger
        : s === "presumed" || s === "sent"
          ? c.amberInk
          : c.muted;
}

const Card = memo(function Card({ children }: { children: ReactNode }) {
  const c = useColors();
  return <View style={[styles.card, { backgroundColor: c.sunken, borderColor: c.line2 }]}>{children}</View>;
});

const Eye = memo(function Eye({ text }: { text: string }) {
  return (
    <Text variant="caption" tone="muted" style={styles.eyebrow}>
      {text.toUpperCase()}
    </Text>
  );
});

const Art = memo(function Art({
  artifactId,
  version,
  height,
}: {
  artifactId: string;
  version?: number | null;
  height: number;
}) {
  const api = useApi();
  const orgId = useOrgId();
  const c = useColors();
  const [gone, setGone] = useState(false);
  const source = useMemo(
    () => ownSource(api.artifacts.pictureUrl(orgId, artifactId, { version: version ?? undefined, size: "tile" })),
    [api, orgId, artifactId, version],
  );
  if (gone) return null;
  return (
    <Image
      source={source}
      style={[styles.art, { height, backgroundColor: c.raised }]}
      contentFit="contain"
      accessibilityIgnoresInvertColors
      onError={() => setGone(true)}
    />
  );
});

/** A row with its box: tapping anywhere on it picks or leaves it. */
const PickRow = memo(function PickRow({
  on,
  disabled,
  onPress,
  title,
  meta,
  end,
  accent,
}: {
  on: boolean;
  disabled: boolean;
  onPress: () => void;
  title: string;
  meta: ReactNode;
  end: ReactNode;
  accent: string;
}) {
  const c = useColors();
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: on, disabled }}
      accessibilityLabel={title}
      disabled={disabled}
      onPress={() => {
        haptics.selection();
        onPress();
      }}
      style={[styles.row, { backgroundColor: on ? c.raised : "transparent" }]}
    >
      <Icon name={on ? "checkc" : "circle"} size={20} color={on ? accent : c.muted} />
      <View style={styles.flex}>
        <Text variant="subhead" style={styles.semi}>
          {title}
        </Text>
        {meta}
      </View>
      {end}
    </Pressable>
  );
});

/** The foot: what it will do, then Confirm or Back, before anything is said. */
function Foot({
  copy,
  sayKey,
  say,
  label,
  hint,
  confirm,
}: {
  copy: MobileSayContext;
  sayKey: string;
  say: string;
  label: string;
  hint: string;
  confirm: string[];
}) {
  const { t } = useTranslation();
  const c = useColors();
  const [asking, setAsking] = useState(false);
  if (copy.said.has(sayKey))
    return (
      <Text variant="caption" tone="faint">
        {t("blocks.said")}
      </Text>
    );
  if (asking && say)
    return (
      <View style={[styles.foot, { borderColor: c.line2 }]}>
        {confirm.map((line, i) => (
          <Text key={line} variant="caption" style={i > 0 ? { color: c.amberInk } : undefined}>
            {line}
          </Text>
        ))}
        <View style={styles.rowEven}>
          <View style={styles.flex}>
            <Button
              variant="secondary"
              size="sm"
              wide
              label={t("impactReview.back")}
              onPress={() => setAsking(false)}
            />
          </View>
          <View style={styles.flex}>
            <Button
              variant="primary"
              size="sm"
              wide
              label={t("impactReview.confirm")}
              disabled={copy.busy}
              onPress={() => {
                copy.say(sayKey, say);
                setAsking(false);
              }}
            />
          </View>
        </View>
      </View>
    );
  return (
    <View style={[styles.foot, { borderColor: c.line2 }]}>
      <Text variant="caption" tone="faint">
        {hint}
      </Text>
      <Button
        variant="primary"
        size="sm"
        wide
        label={label}
        disabled={!say || copy.busy}
        onPress={() => setAsking(true)}
      />
    </View>
  );
}

export function ImpactReviewPart({
  part: p,
  values,
  copy,
}: {
  part: DominoView;
  values: MobileValues;
  copy: MobileSayContext;
}) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const ink = useStatusInk();
  const order = p.items.map((x) => x.id);
  const poster = p.items.find((x) => x.ref.file)?.ref;
  const locked = copy.said.has(`${p.key}.say`);
  return (
    <Card>
      <View style={styles.gap4}>
        <Eye text={p.label || t("impactReview.domino.label")} />
        <Text variant="subhead" style={styles.bold}>
          {p.subject}{" "}
          <Text variant="subhead" tone="muted">
            {t("impactReview.domino.change", { from: p.from, to: p.to })}
          </Text>
        </Text>
      </View>
      {poster?.file ? <Art artifactId={poster.file} version={poster.version} height={180} /> : null}
      <View style={styles.gap4}>
        {p.items.map((x) => {
          const when = x.status === "scheduled" ? whenWords(x.at, i18n.language) : null;
          return (
            <PickRow
              key={x.id}
              on={x.selected}
              disabled={locked}
              accent={copy.accentInk}
              title={x.title}
              onPress={() => values.set({ [p.name]: togglePick(order, p.selected, x.id) })}
              meta={
                <View style={styles.rowStart}>
                  <Icon name={STATUS_ICON[x.status]} size={14} color={ink(x.status)} />
                  <Text variant="caption" style={{ color: ink(x.status) }}>
                    {when
                      ? t("impactReview.domino.status.scheduledAt", { when })
                      : t(`impactReview.domino.status.${x.status}`)}
                  </Text>
                </View>
              }
              end={
                <Text variant="caption" style={[styles.bold, { color: x.status === "sent" ? c.amberInk : c.ink }]}>
                  {x.status === "sent" ? t("impactReview.domino.prepareCorrection") : `${x.from} → ${x.to}`}
                </Text>
              }
            />
          );
        })}
      </View>
      {p.kept.map((k) => (
        <View key={k.id} style={styles.rowStart}>
          <Icon name="lock" size={14} color={c.muted} />
          <Text variant="caption" tone="muted" style={styles.flex}>
            {t("impactReview.domino.kept", { title: k.title })} · {k.why}
          </Text>
        </View>
      ))}
      {p.corrections > 0 ? (
        <Text variant="caption" tone="muted">
          {t("impactReview.domino.correctionHint")}
        </Text>
      ) : null}
      <Foot
        copy={copy}
        sayKey={`${p.key}.say`}
        say={dominoSay(t, p)}
        hint={p.selected.length ? t("impactReview.nothingSent") : t("impactReview.domino.pickOne")}
        label={t("impactReview.domino.prepare", { count: Math.max(1, p.selected.length) })}
        confirm={dominoConfirm(t, p)}
      />
    </Card>
  );
}

export function ArtXrayPart({
  part: p,
  values,
  copy,
}: {
  part: XrayView;
  values: MobileValues;
  copy: MobileSayContext;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const ink = useStatusInk();
  const [open, setOpen] = useState<string | null>(
    () => p.facts.find((f) => f.status === "contradictory")?.id ?? p.facts[0]?.id ?? null,
  );
  const order = p.facts.filter((f) => f.fixable).map((f) => f.id);
  const locked = copy.said.has(`${p.key}.say`);
  const statuses = (["confirmed", "calculated", "presumed", "contradictory"] as const).filter((s) => p.counts[s] > 0);
  return (
    <Card>
      <View style={styles.gap4}>
        <Eye text={p.label || t("impactReview.xray.label")} />
        <View style={styles.rowWrap}>
          {statuses.map((s) => (
            <View key={s} style={styles.rowStart}>
              <Icon name={FACT_ICON[s]} size={14} color={ink(s)} />
              <Text variant="caption" style={[styles.semi, { color: ink(s) }]}>
                {t("impactReview.xray.count", { count: p.counts[s], status: t(`impactReview.xray.status.${s}`) })}
              </Text>
            </View>
          ))}
        </View>
      </View>
      <Art artifactId={p.artifactId} version={p.version} height={220} />
      {p.facts.map((f, i) => {
        const shown = open === f.id;
        return (
          <View key={f.id} style={[styles.fact, { backgroundColor: shown ? c.raised : "transparent" }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: shown }}
              onPress={() => setOpen(shown ? null : f.id)}
              style={styles.rowBetween}
            >
              <View style={styles.flex}>
                <Text variant="caption" tone="muted">
                  {i + 1}. {f.label}
                </Text>
                <Text variant="subhead" style={styles.bold}>
                  {f.value}
                </Text>
              </View>
              <View style={[styles.badge, { borderColor: ink(f.status) }]}>
                <Text variant="caption" style={[styles.semi, { color: ink(f.status) }]}>
                  {t(`impactReview.xray.status.${f.status}`)}
                </Text>
              </View>
            </Pressable>
            {shown ? (
              <View style={styles.gap8}>
                {f.status === "calculated" && f.calc ? (
                  <Text variant="caption" tone="muted">
                    {t("impactReview.xray.calc", { calc: f.calc })}
                  </Text>
                ) : f.evidence.length === 0 ? (
                  <Text variant="caption" tone="muted">
                    {f.why || t("impactReview.xray.noSource")}
                  </Text>
                ) : (
                  <>
                    {f.why ? (
                      <Text variant="caption" tone="muted">
                        {f.why}
                      </Text>
                    ) : null}
                    {f.evidence.map((e) => (
                      <View
                        key={`${f.id}-${e.ref.message ?? e.ref.file}-${e.ref.version}-${e.quote}`}
                        style={styles.gap4}
                      >
                        <Text variant="caption">
                          {e.ref.message ? (
                            <MessageRefText
                              link={{ orgId, messageId: e.ref.message, channelId: null, threadId: null }}
                            />
                          ) : e.ref.file ? (
                            <FileRefText link={{ orgId, artifactId: e.ref.file, version: e.ref.version ?? null }} />
                          ) : null}
                        </Text>
                        {e.quote ? (
                          <Text variant="caption" style={[styles.quote, { borderColor: c.line2 }]}>
                            “{e.quote}”
                          </Text>
                        ) : null}
                      </View>
                    ))}
                  </>
                )}
                {f.fixable && f.fix ? (
                  <PickRow
                    on={f.selected}
                    disabled={locked}
                    accent={copy.accentInk}
                    title={t("impactReview.xray.fixTo", { fix: f.fix })}
                    onPress={() => values.set({ [p.name]: togglePick(order, p.selected, f.id) })}
                    meta={null}
                    end={null}
                  />
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}
      {p.draft ? (
        order.length > 0 ? (
          <Foot
            copy={copy}
            sayKey={`${p.key}.say`}
            say={xraySay(t, p)}
            hint={p.selected.length ? t("impactReview.nothingSent") : t("impactReview.xray.pickOne")}
            label={t("impactReview.xray.fix", { count: Math.max(1, p.selected.length) })}
            confirm={[t("impactReview.xray.confirmLine", { count: p.selected.length })]}
          />
        ) : null
      ) : (
        <Text variant="caption" tone="muted">
          {t("impactReview.xray.published")}
        </Text>
      )}
    </Card>
  );
}

export function VersionRestorePart({
  part: p,
  values,
  copy,
}: {
  part: RestoreView;
  values: MobileValues;
  copy: MobileSayContext;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const order = p.details.map((d) => d.id);
  const shown = p.details.find((d) => d.selected) ?? p.details[0];
  const locked = copy.said.has(`${p.key}.say`);
  return (
    <Card>
      <View style={styles.gap4}>
        <Eye text={p.label || t("impactReview.restore.label")} />
        <Text variant="caption" tone="faint">
          {t("impactReview.restore.keepsRest", { version: p.current })}
        </Text>
      </View>
      {shown ? (
        <View style={styles.rowEven}>
          <View style={[styles.flex, styles.gap4]}>
            <Art artifactId={p.artifactId} version={shown.from} height={120} />
            <Text variant="caption" tone="muted" style={styles.center}>
              {t("impactReview.restore.was", { version: shown.from })}
            </Text>
          </View>
          <View style={[styles.flex, styles.gap4]}>
            <Art artifactId={p.artifactId} version={p.current} height={120} />
            <Text variant="caption" tone="muted" style={styles.center}>
              {t("impactReview.restore.now", { version: p.current })}
            </Text>
          </View>
        </View>
      ) : null}
      {p.details.map((d) => (
        <PickRow
          key={d.id}
          on={d.selected}
          disabled={locked}
          accent={copy.accentInk}
          title={d.label}
          onPress={() => values.set({ [p.name]: togglePick(order, p.selected, d.id) })}
          meta={
            <Text variant="caption" tone="muted">
              {t("impactReview.restore.was", { version: d.from })}: {d.was}
            </Text>
          }
          end={
            <Text variant="caption" style={[styles.strike, { color: c.faint }]}>
              {d.now}
            </Text>
          }
        />
      ))}
      <Foot
        copy={copy}
        sayKey={`${p.key}.say`}
        say={restoreSay(t, p)}
        hint={p.selected.length ? t("impactReview.nothingSent") : t("impactReview.restore.pickOne")}
        label={t("impactReview.restore.restore", { count: Math.max(1, p.selected.length) })}
        confirm={[t("impactReview.restore.confirmLine", { version: p.current })]}
      />
    </Card>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  bold: { fontWeight: "700" },
  semi: { fontWeight: "600" },
  eyebrow: { fontWeight: "600", letterSpacing: 0.6 },
  gap4: { gap: 4 },
  gap8: { gap: 8 },
  card: { gap: 12, padding: 12, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth },
  art: { width: "100%", borderRadius: 10 },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: 12,
  },
  rowStart: { flexDirection: "row", alignItems: "center", gap: 4 },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  rowEven: { flexDirection: "row", gap: 8 },
  rowWrap: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
  fact: { gap: 8, padding: 12, borderRadius: 12 },
  badge: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  quote: { paddingLeft: 8, borderLeftWidth: 2, fontStyle: "italic" },
  foot: { gap: 8, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth },
  center: { textAlign: "center" },
  strike: { textDecorationLine: "line-through" },
});
