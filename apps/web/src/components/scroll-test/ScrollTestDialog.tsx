import {
  ApiError,
  dwellSeconds,
  SCROLL_TEST_FEW_ANSWERS,
  type ScrollTest,
  type ScrollTestAnswer,
  scrollTestErrorKey,
  scrollTestHeadline,
  useCreateScrollTest,
  useRevokeScrollTest,
  useScrollTestResults,
  useScrollTests,
} from "@dougbot/client";
import { formatDate } from "@dougbot/i18n/format";
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Spinner, Textarea } from "@dougbot/ui";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { copyText } from "@/lib/context-menu";
import { useToast } from "@/lib/toast";
import "./scroll-test.css";

/**
 * Scroll test (docs/adr/doug-0191-scroll-test.md): the maker's dialog for one picture or video. A link is made only by
 * "Criar link", shared only by the person's own hand (copy, or the system's share sheet), and revoked here. Results are
 * the answers people gave, counted and listed as written: nothing estimated, nothing scored.
 */
export function ScrollTestDialog({
  orgId,
  artifactId,
  open,
  onClose,
}: {
  orgId: string;
  artifactId: string;
  open: boolean;
  onClose: () => void;
}) {
  if (!open) return null;
  return <ScrollTestDialogBody orgId={orgId} artifactId={artifactId} onClose={onClose} />;
}

function ScrollTestDialogBody({
  orgId,
  artifactId,
  onClose,
}: {
  orgId: string;
  artifactId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const tests = useScrollTests(orgId, artifactId, true);
  const [resultsOf, setResultsOf] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const list = tests.data ?? [];
  const showForm = making || (tests.isSuccess && list.length === 0);
  return (
    <Dialog
      open
      onOpenChange={(next) => !next && onClose()}
      title={t("scrollTest.title")}
      description={resultsOf ? undefined : t("scrollTest.lead")}
      closeLabel={t("common.close")}
      width={560}
    >
      {resultsOf ? (
        <Results orgId={orgId} testId={resultsOf} onBack={() => setResultsOf(null)} />
      ) : showForm ? (
        <MakeForm
          orgId={orgId}
          artifactId={artifactId}
          canCancel={list.length > 0}
          onDone={() => setMaking(false)}
          onCancel={() => (list.length > 0 ? setMaking(false) : onClose())}
        />
      ) : (
        <>
          <DialogBody className="scroll-test__body">
            {tests.isLoading && (
              <div className="scroll-test__loading">
                <Spinner />
              </div>
            )}
            {tests.isError && <Alert>{t("scrollTest.errors.load")}</Alert>}
            {list.length > 0 && (
              <section className="scroll-test__links" aria-label={t("scrollTest.links")}>
                {list.map((test) => (
                  <LinkRow
                    key={test.id}
                    orgId={orgId}
                    artifactId={artifactId}
                    test={test}
                    onResults={() => setResultsOf(test.id)}
                  />
                ))}
              </section>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" onClick={onClose}>
              {t("common.close")}
            </Button>
            <Button type="button" variant="primary" icon="plus" onClick={() => setMaking(true)}>
              {t("scrollTest.newLink")}
            </Button>
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}

function MakeForm({
  orgId,
  artifactId,
  canCancel,
  onDone,
  onCancel,
}: {
  orgId: string;
  artifactId: string;
  canCancel: boolean;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const create = useCreateScrollTest(orgId, artifactId);
  const [offer, setOffer] = useState("");
  const [caption, setCaption] = useState("");
  const error = create.error;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!offer.trim() || create.isPending) return;
    create.mutate({ offer, caption: caption.trim() || null }, { onSuccess: onDone });
  };
  return (
    <form onSubmit={submit}>
      <DialogBody className="scroll-test__body">
        <Field label={t("scrollTest.offer")} hint={{ name: t("scrollTest.offer"), text: t("scrollTest.offerHint") }}>
          <Textarea
            value={offer}
            onChange={(e) => setOffer(e.target.value)}
            placeholder={t("scrollTest.offerPlaceholder")}
            rows={2}
            maxLength={400}
            required
            autoFocus
          />
        </Field>
        <Field
          label={t("scrollTest.caption")}
          hint={{ name: t("scrollTest.caption"), text: t("scrollTest.captionHint") }}
        >
          <Textarea value={caption} onChange={(e) => setCaption(e.target.value)} rows={2} maxLength={280} />
        </Field>
        <Alert tone="neutral" icon="lock">
          {t("scrollTest.privacy")}
        </Alert>
        {error && (
          <Alert>
            {t(scrollTestErrorKey(error instanceof ApiError ? error.code : undefined, "failed"), {
              limit: error instanceof ApiError && typeof error.params?.limit === "number" ? error.params.limit : 10,
            })}
          </Alert>
        )}
      </DialogBody>
      <DialogFooter>
        <Button type="button" onClick={onCancel}>
          {canCancel ? t("scrollTest.back") : t("common.cancel")}
        </Button>
        <Button
          type="submit"
          variant="primary"
          icon="link"
          disabled={!offer.trim() || create.isPending}
          loading={create.isPending}
        >
          {create.isPending ? t("scrollTest.making") : t("scrollTest.make")}
        </Button>
      </DialogFooter>
    </form>
  );
}

function LinkRow({
  orgId,
  artifactId,
  test,
  onResults,
}: {
  orgId: string;
  artifactId: string;
  test: ScrollTest;
  onResults: () => void;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const revoke = useRevokeScrollTest(orgId, artifactId);
  const [confirming, setConfirming] = useState(false);
  const url = test.url;
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  const made = formatDate(i18n.language, test.createdAt, { day: "numeric", month: "short" });
  return (
    <article className="scroll-test__link" data-live={url ? "true" : "false"}>
      <header className="scroll-test__link-head">
        <span className={url ? "scroll-test__state scroll-test__state--live" : "scroll-test__state"}>
          {url ? t("scrollTest.live") : t("scrollTest.revoked")}
        </span>
        <span className="scroll-test__meta small muted">
          {t("scrollTest.version", { version: test.artifactVersion })} · {t("scrollTest.made", { date: made })}
        </span>
        <span className="scroll-test__count small">{t("scrollTest.answers", { count: test.summary.answers })}</span>
      </header>
      <p className="scroll-test__offer small">
        <span className="muted">{t("scrollTest.yourOffer")}: </span>
        {test.offer}
      </p>
      {url && <code className="scroll-test__url">{url}</code>}
      {confirming ? (
        <div className="scroll-test__confirm ac-actline">
          <span className="small">{t("scrollTest.revokeConfirm")}</span>
          <span className="ac-acts">
            <Button size="sm" onClick={() => setConfirming(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="danger"
              loading={revoke.isPending}
              onClick={() =>
                revoke.mutate(test.id, {
                  onSuccess: () => setConfirming(false),
                  onError: () => toast.show(t("scrollTest.errors.revokeFailed")),
                })
              }
            >
              {t("scrollTest.revoke")}
            </Button>
          </span>
        </div>
      ) : (
        <div className="scroll-test__acts ac-acts">
          {url && (
            <Button size="sm" icon="copy" onClick={() => void copyText(url, () => toast.show(t("scrollTest.copied")))}>
              {t("scrollTest.copy")}
            </Button>
          )}
          {url && canShare && (
            <Button
              size="sm"
              icon="arrowUpRight"
              onClick={() =>
                void navigator.share({ text: t("scrollTest.shareText"), url }).catch(() => {
                  // The person closed the share sheet: nothing was sent, nothing to say.
                })
              }
            >
              {t("scrollTest.share")}
            </Button>
          )}
          <Button size="sm" icon="chart" onClick={onResults}>
            {t("scrollTest.results")}
          </Button>
          {url && (
            <Button size="sm" variant="ghost" icon="stop" onClick={() => setConfirming(true)}>
              {t("scrollTest.revoke")}
            </Button>
          )}
        </div>
      )}
    </article>
  );
}

function Results({ orgId, testId, onBack }: { orgId: string; testId: string; onBack: () => void }) {
  const { t } = useTranslation();
  const results = useScrollTestResults(orgId, testId);
  const data = results.data;
  return (
    <>
      <DialogBody className="scroll-test__body">
        {results.isLoading && (
          <div className="scroll-test__loading">
            <Spinner />
          </div>
        )}
        {results.isError && <Alert>{t("scrollTest.errors.load")}</Alert>}
        {data && <ResultsView test={data.test} answers={data.answers} />}
      </DialogBody>
      <DialogFooter>
        <Button type="button" icon="chevronLeft" onClick={onBack}>
          {t("scrollTest.back")}
        </Button>
      </DialogFooter>
    </>
  );
}

function ResultsView({ test, answers }: { test: ScrollTest; answers: ScrollTestAnswer[] }) {
  const { t } = useTranslation();
  const head = scrollTestHeadline(test.summary);
  const pct = (n: number | null) => (n === null ? "–" : `${n}%`);
  return (
    <>
      <dl className="scroll-test__stats">
        <div className="scroll-test__stat">
          <dt>{t("scrollTest.answers", { count: head.answers })}</dt>
          <dd>{head.answers}</dd>
        </div>
        <div className="scroll-test__stat">
          <dt>{t("scrollTest.headline.recalled")}</dt>
          <dd>{pct(head.recalled)}</dd>
        </div>
        <div className="scroll-test__stat">
          <dt>{t("scrollTest.headline.seen")}</dt>
          <dd>{pct(head.seen)}</dd>
        </div>
        <div className="scroll-test__stat">
          <dt>{t("scrollTest.headline.understood")}</dt>
          <dd>{pct(head.understood)}</dd>
        </div>
        <div className="scroll-test__stat">
          <dt>{t("scrollTest.headline.dwell")}</dt>
          <dd>
            {head.medianDwellMs === null
              ? t("scrollTest.headline.dwellNone")
              : t("scrollTest.headline.seconds", { seconds: dwellSeconds(head.medianDwellMs) })}
          </dd>
        </div>
      </dl>
      {head.answers === 0 ? (
        <Alert tone="neutral" icon="info">
          {t("scrollTest.none")}
        </Alert>
      ) : head.answers < SCROLL_TEST_FEW_ANSWERS ? (
        <Alert tone="neutral" icon="info">
          {t("scrollTest.few", { count: head.answers })}
        </Alert>
      ) : null}
      <section className="scroll-test__yours">
        <h3 className="scroll-test__label">{t("scrollTest.yourOffer")}</h3>
        <p>{test.offer}</p>
      </section>
      {answers.length > 0 && (
        <section className="scroll-test__answers">
          <p className="small muted">{t("scrollTest.compare")}</p>
          <ol className="scroll-test__answer-list">
            {answers.map((a) => (
              <li key={a.id} className="scroll-test__answer">
                <dl>
                  <div>
                    <dt>{t("scrollTest.table.understood")}</dt>
                    <dd className={a.understood ? undefined : "muted"}>{a.understood ?? t("scrollTest.didntGet")}</dd>
                  </div>
                  <div>
                    <dt>{t("scrollTest.table.recall")}</dt>
                    <dd className={a.recall ? undefined : "muted"}>{a.recall ?? t("scrollTest.nothingRemembered")}</dd>
                  </div>
                </dl>
                <p className="scroll-test__answer-facts small muted">
                  {t("scrollTest.table.seen")}: {t(`scrollTest.seen.${a.seen}`)} · {t("scrollTest.table.dwell")}:{" "}
                  {a.dwellMs === null
                    ? t("scrollTest.notMeasured")
                    : t("scrollTest.headline.seconds", { seconds: dwellSeconds(a.dwellMs) })}
                </p>
              </li>
            ))}
          </ol>
        </section>
      )}
    </>
  );
}
