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
import { Button, Checkbox, Icon, type IconName } from "@dougbot/ui";
import { type FactStatus, type ImpactStatus, togglePick } from "@dougbot/ui/blocks/spec";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { FileRef } from "@/chat/FileRef";
import { MessageRef } from "@/chat/MessageRef";
import { useOrg } from "@/components/org-context";
import type { StudioSayContext, StudioValues } from "./StudioParts";
import "./impact-parts.css";

/**
 * The impact blocks on the web (ADR 0113, `packages/ui/src/blocks/impact-review.ts`): the domino effect of a changed
 * value, an art's X-ray and one detail put back from an earlier version. Every one asks once more before it speaks
 * (`Confirm`), and what it says names exactly the files, schedules and versions the person picked: the agent then
 * works within its own permissions, and anything that goes out still asks for approval.
 */

const STATUS_ICON: Record<ImpactStatus, IconName> = {
  draft: "document",
  file: "file",
  scheduled: "clock",
  sent: "send",
};

const FACT_ICON: Record<FactStatus, IconName> = {
  confirmed: "check",
  calculated: "plus",
  presumed: "question",
  contradictory: "alert",
};

/** The last step before a block speaks: what will happen, then Confirm or Back. */
function Confirm({
  lines,
  onConfirm,
  onBack,
  busy,
}: {
  lines: string[];
  onConfirm: () => void;
  onBack: () => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="ir-confirm" aria-live="polite">
      <div className="ir-confirm__lines">
        {lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      <div className="ir-confirm__acts">
        <Button size="sm" variant="ghost" onClick={onBack}>
          {t("impactReview.back")}
        </Button>
        <Button size="sm" variant="primary" icon="check" disabled={busy} onClick={onConfirm}>
          {t("impactReview.confirm")}
        </Button>
      </div>
    </div>
  );
}

/** The card's foot: a quiet line on the left, the action on the right, then its confirmation in place. */
function Foot({
  note,
  label,
  disabledHint,
  confirm,
  say,
  speak,
  sayKey,
}: {
  note: ReactNode;
  label: string;
  disabledHint: string | null;
  confirm: string[];
  say: string;
  speak: StudioSayContext;
  sayKey: string;
}) {
  const { t } = useTranslation();
  const [asking, setAsking] = useState(false);
  const said = speak.said.has(sayKey);
  if (said)
    return (
      <div className="ir-foot">
        <small className="ir-foot__note">
          <Icon name="check" size={14} inline />
          {t("blocks.said")}
        </small>
      </div>
    );
  if (asking && say)
    return (
      <Confirm
        lines={confirm}
        busy={speak.busy}
        onBack={() => setAsking(false)}
        onConfirm={() => {
          speak.say(sayKey, say);
          setAsking(false);
        }}
      />
    );
  return (
    <div className="ir-foot">
      <small className="ir-foot__note">{disabledHint ?? note}</small>
      <Button
        size="sm"
        variant="primary"
        icon="arrowRight"
        disabled={!say || speak.busy}
        onClick={() => setAsking(true)}
      >
        {label}
      </Button>
    </div>
  );
}

/** A file's picture at a version, or nothing when it has none (a text file, a removed version). */
function Art({
  artifactId,
  version,
  alt,
  className,
}: {
  artifactId: string;
  version?: number | null;
  alt: string;
  className?: string;
}) {
  const api = useApi();
  const { org } = useOrg();
  const [gone, setGone] = useState(false);
  if (gone) return null;
  return (
    <img
      className={className ?? "ir-art"}
      src={api.artifacts.pictureUrl(org.id, artifactId, { version: version ?? undefined, size: "tile" })}
      alt={alt}
      loading="lazy"
      onError={() => setGone(true)}
    />
  );
}

export function ImpactReviewPart({
  part: p,
  values,
  speak,
}: {
  part: DominoView;
  values: StudioValues;
  speak: StudioSayContext;
}) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const order = p.items.map((x) => x.id);
  const poster = p.items.find((x) => x.ref.file)?.ref;
  const say = dominoSay(t, p);
  return (
    <div className="sb-studio-card ir-card" data-kind="domino">
      <div className="sb-studio-head">
        <div className="sb-studio-titles">
          <div className="spec-block__eyebrow">{p.label || t("impactReview.domino.label")}</div>
          <strong className="ir-change">
            {p.subject}{" "}
            <span className="ir-change__values">{t("impactReview.domino.change", { from: p.from, to: p.to })}</span>
          </strong>
        </div>
      </div>
      <div className={poster?.file ? "ir-domino" : "ir-domino ir-domino--text"}>
        {poster?.file && (
          <div className="ir-poster">
            <Art
              artifactId={poster.file}
              version={poster.version}
              alt={p.items.find((item) => item.ref.file === poster.file)?.title ?? ""}
            />
          </div>
        )}
        <div className="ir-list">
          <ul className="ir-uses">
            {p.items.map((x) => {
              const box = `${id}-${x.id}`;
              const when = x.status === "scheduled" ? whenWords(x.at, i18n.language) : null;
              return (
                <li key={x.id} className="ir-use" data-status={x.status} data-on={x.selected || undefined}>
                  <Checkbox
                    id={box}
                    checked={x.selected}
                    disabled={speak.said.has(`${p.key}.say`)}
                    onCheckedChange={() => values.set({ [p.name]: togglePick(order, p.selected, x.id) })}
                  />
                  <label htmlFor={box} className="ir-use__words">
                    <span className="ir-use__title">{x.title}</span>
                    <span className="ir-use__meta">
                      <Icon name={STATUS_ICON[x.status]} size={14} inline />
                      {when
                        ? t("impactReview.domino.status.scheduledAt", { when })
                        : t(`impactReview.domino.status.${x.status}`)}
                      {x.snippet && <q className="ir-use__snippet">{x.snippet}</q>}
                    </span>
                  </label>
                  <span className="ir-use__end">
                    {x.status === "sent" ? (
                      t("impactReview.domino.prepareCorrection")
                    ) : (
                      <>
                        <s>{x.from}</s> → <b>{x.to}</b>
                      </>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
          {p.kept.length > 0 && (
            <ul className="ir-kept" aria-label={t("impactReview.domino.keptHint")}>
              {p.kept.map((k) => (
                <li key={k.id} className="ac-iconline">
                  <Icon name="lock" size={14} />
                  <span>
                    {t("impactReview.domino.kept", { title: k.title })}
                    <small> · {k.why}</small>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {p.corrections > 0 && <p className="ir-hint">{t("impactReview.domino.correctionHint")}</p>}
      <Foot
        sayKey={`${p.key}.say`}
        speak={speak}
        say={say}
        note={t("impactReview.nothingSent")}
        disabledHint={p.selected.length ? null : t("impactReview.domino.pickOne")}
        label={t("impactReview.domino.prepare", { count: Math.max(1, p.selected.length) })}
        confirm={dominoConfirm(t, p)}
      />
    </div>
  );
}

function Evidence({ fact }: { fact: XrayView["facts"][number] }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  if (fact.status === "calculated" && fact.calc)
    return <p className="ir-evidence__calc">{t("impactReview.xray.calc", { calc: fact.calc })}</p>;
  if (fact.evidence.length === 0)
    return <p className="ir-evidence__none">{fact.why || t("impactReview.xray.noSource")}</p>;
  return (
    <div className="ir-evidence">
      {fact.why && <p className="ir-evidence__why">{fact.why}</p>}
      {fact.evidence.map((e) => (
        // The pills are the ones a message's links draw: who may not see the source sees only that it exists.
        <div key={`${fact.id}-${e.ref.message ?? e.ref.file}-${e.ref.version}-${e.quote}`} className="ir-evidence__row">
          {e.ref.message ? (
            <MessageRef link={{ orgId: org.id, messageId: e.ref.message, channelId: null, threadId: null }} />
          ) : e.ref.file ? (
            <FileRef link={{ orgId: org.id, artifactId: e.ref.file, version: e.ref.version ?? null }} />
          ) : null}
          {e.quote && <q className="ir-evidence__quote">{e.quote}</q>}
        </div>
      ))}
    </div>
  );
}

export function ArtXrayPart({
  part: p,
  values,
  speak,
}: {
  part: XrayView;
  values: StudioValues;
  speak: StudioSayContext;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [focus, setFocus] = useState<string | null>(
    () => p.facts.find((f) => f.status === "contradictory")?.id ?? p.facts[0]?.id ?? null,
  );
  const order = p.facts.filter((f) => f.fixable).map((f) => f.id);
  const say = xraySay(t, p);
  const statuses = (["confirmed", "calculated", "presumed", "contradictory"] as const).filter((s) => p.counts[s] > 0);
  return (
    <div className="sb-studio-card ir-card" data-kind="xray">
      <div className="sb-studio-head">
        <div className="sb-studio-titles">
          <div className="spec-block__eyebrow">{p.label || t("impactReview.xray.label")}</div>
          <div className="ir-counts">
            {statuses.map((s) => (
              <span key={s} className="ir-count" data-status={s}>
                <Icon name={FACT_ICON[s]} size={14} inline />
                {t("impactReview.xray.count", { count: p.counts[s], status: t(`impactReview.xray.status.${s}`) })}
              </span>
            ))}
          </div>
        </div>
      </div>
      <div className="ir-xray">
        <div className="ir-xray__art">
          <Art artifactId={p.artifactId} version={p.version} alt={p.label || t("impactReview.xray.label")} />
          {p.facts.map((f, i) =>
            f.spot ? (
              <button
                key={f.id}
                type="button"
                className="ir-spot"
                data-status={f.status}
                aria-pressed={focus === f.id}
                aria-label={`${t("impactReview.xray.spot")}: ${f.label}`}
                style={{ left: `${f.spot.x}%`, top: `${f.spot.y}%` }}
                onClick={() => setFocus(f.id)}
              >
                {i + 1}
              </button>
            ) : null,
          )}
        </div>
        <ol className="ir-facts">
          {p.facts.map((f, i) => {
            const open = focus === f.id;
            const box = `${id}-${f.id}`;
            return (
              <li key={f.id} className="ir-fact" data-status={f.status} data-open={open || undefined}>
                <button
                  type="button"
                  className="ir-fact__head"
                  aria-expanded={open}
                  onClick={() => setFocus(open ? null : f.id)}
                >
                  <span className="ir-fact__n" aria-hidden="true">
                    {i + 1}
                  </span>
                  <span className="ir-fact__words">
                    <span className="ir-fact__label">{f.label}</span>
                    <b className="ir-fact__value">{f.value}</b>
                  </span>
                  <span className="ir-badge" data-status={f.status}>
                    <Icon name={FACT_ICON[f.status]} size={14} inline />
                    {t(`impactReview.xray.status.${f.status}`)}
                  </span>
                </button>
                {open && (
                  <div className="ir-fact__body">
                    <Evidence fact={f} />
                    {f.fixable && f.fix && (
                      <div className="ir-fix">
                        <Checkbox
                          id={box}
                          checked={f.selected}
                          disabled={speak.said.has(`${p.key}.say`)}
                          onCheckedChange={() => values.set({ [p.name]: togglePick(order, p.selected, f.id) })}
                        />
                        <label htmlFor={box}>{t("impactReview.xray.fixTo", { fix: f.fix })}</label>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      </div>
      {p.draft ? (
        order.length > 0 && (
          <Foot
            sayKey={`${p.key}.say`}
            speak={speak}
            say={say}
            note={t("impactReview.nothingSent")}
            disabledHint={p.selected.length ? null : t("impactReview.xray.pickOne")}
            label={t("impactReview.xray.fix", { count: Math.max(1, p.selected.length) })}
            confirm={[t("impactReview.xray.confirmLine", { count: p.selected.length })]}
          />
        )
      ) : (
        <p className="ir-hint">{t("impactReview.xray.published")}</p>
      )}
    </div>
  );
}

export function VersionRestorePart({
  part: p,
  values,
  speak,
}: {
  part: RestoreView;
  values: StudioValues;
  speak: StudioSayContext;
}) {
  const { t } = useTranslation();
  const id = useId();
  const order = p.details.map((d) => d.id);
  const shown = p.details.find((d) => d.selected) ?? p.details[0];
  const say = restoreSay(t, p);
  return (
    <div className="sb-studio-card ir-card" data-kind="restore">
      <div className="sb-studio-head">
        <div className="sb-studio-titles">
          <div className="spec-block__eyebrow">{p.label || t("impactReview.restore.label")}</div>
          <small className="sb-studio-sub">{t("impactReview.restore.keepsRest", { version: p.current })}</small>
        </div>
      </div>
      {shown && (
        <div className="ir-versions">
          <figure>
            <Art
              artifactId={p.artifactId}
              version={shown.from}
              alt={t("impactReview.restore.was", { version: shown.from })}
            />
            <figcaption>{t("impactReview.restore.was", { version: shown.from })}</figcaption>
          </figure>
          <Icon name="arrowRight" size={16} />
          <figure>
            <Art
              artifactId={p.artifactId}
              version={p.current}
              alt={t("impactReview.restore.now", { version: p.current })}
            />
            <figcaption>{t("impactReview.restore.now", { version: p.current })}</figcaption>
          </figure>
        </div>
      )}
      <ul className="ir-uses">
        {p.details.map((d) => {
          const box = `${id}-${d.id}`;
          return (
            <li key={d.id} className="ir-use" data-on={d.selected || undefined}>
              <Checkbox
                id={box}
                checked={d.selected}
                disabled={speak.said.has(`${p.key}.say`)}
                onCheckedChange={() => values.set({ [p.name]: togglePick(order, p.selected, d.id) })}
              />
              <label htmlFor={box} className="ir-use__words">
                <span className="ir-use__title">{d.label}</span>
                <span className="ir-use__meta">
                  <Icon name="undo" size={14} inline />
                  {t("impactReview.restore.was", { version: d.from })}: {d.was}
                </span>
              </label>
              <span className="ir-use__end">
                <s>{d.now}</s>
              </span>
            </li>
          );
        })}
      </ul>
      <Foot
        sayKey={`${p.key}.say`}
        speak={speak}
        say={say}
        note={t("impactReview.nothingSent")}
        disabledHint={p.selected.length ? null : t("impactReview.restore.pickOne")}
        label={t("impactReview.restore.restore", { count: Math.max(1, p.selected.length) })}
        confirm={[t("impactReview.restore.confirmLine", { version: p.current })]}
      />
    </div>
  );
}
