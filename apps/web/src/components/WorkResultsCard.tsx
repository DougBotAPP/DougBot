import { can } from "@dougbot/client/lib/permissions";
import { type Metric, rateKeys, useWorkResults } from "@dougbot/client/lib/work-results";
import { Button, Card, CardHeader, Field, InfoHint, Input } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import "./work-results.css";

function Metrics({ items }: { items: Metric[] }) {
  return (
    <dl className="work-results__grid">
      {items.map(([name, value]) => (
        <div key={name}>
          <dt className="small muted">{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function WorkResultsCard() {
  const { org } = useOrg();
  const { t, i18n } = useTranslation();
  const r = useWorkResults(org.id, i18n.language);
  const { w, query, view, data } = r;
  const configure = can(org, "configure");
  if (!r.available || !can(org, "view_usage")) return null;
  return (
    <Card padded aria-label={w.title}>
      <CardHeader
        icon="chart"
        title={w.title}
        hint={{ name: t("common.about", { label: w.title }), text: w.methodology }}
        action={
          <Button size="sm" aria-expanded={r.open} onClick={r.toggle}>
            {r.open ? w.close : w.open}
          </Button>
        }
      />
      {r.open && (
        <div className="work-results">
          {query.isLoading && <LoadingList count={2} avatar={false} />}
          {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
          {data && view && (
            <>
              <div className="work-results__head">
                <strong>
                  {w.estimate} · {data.month} UTC
                </strong>
                <Button size="sm" loading={query.isFetching} onClick={() => void query.refetch()}>
                  {w.refresh}
                </Button>
              </div>
              <Metrics items={view.totals} />
              {data.rates ? (
                <Metrics items={view.gains} />
              ) : (
                <span className="small muted">{configure ? w.needRates : w.needsAdmin}</span>
              )}
              {(data.rates || r.form) && <span className="small muted">{w.basis}</span>}
              {configure &&
                (r.form ? (
                  <form
                    className="work-results"
                    onSubmit={(e) => {
                      e.preventDefault();
                      r.save();
                    }}
                  >
                    <div className="work-results__fields">
                      {rateKeys.map((k) => (
                        <Field key={k} label={w.fields[k]}>
                          <Input
                            inputMode="decimal"
                            autoComplete="off"
                            disabled={r.saving}
                            value={r.form?.[k] ?? ""}
                            onChange={(e) => r.change(k, e.target.value)}
                          />
                        </Field>
                      ))}
                    </div>
                    {!r.valid && <span className="small muted">{w.invalid}</span>}
                    {r.error && <span role="alert">{w.error}</span>}
                    <div className="work-results__actions">
                      <Button type="button" disabled={r.saving} onClick={r.cancel}>
                        {w.cancel}
                      </Button>
                      <Button type="submit" variant="primary" loading={r.saving} disabled={!r.valid}>
                        {w.save}
                      </Button>
                    </div>
                  </form>
                ) : (
                  <div className="work-results__actions">
                    <Button onClick={r.edit}>{data.rates ? w.edit : w.configure}</Button>
                  </div>
                ))}
              <strong>{w.agents}</strong>
              {view.byAgent.length === 0 ? (
                <span className="small muted">{w.noData}</span>
              ) : (
                <ul className="work-results__list">
                  {view.byAgent.map((a) => (
                    <li key={a.id ?? "shared"}>
                      <b>{a.name}</b>
                      <span className="small muted">{a.detail}</span>
                    </li>
                  ))}
                </ul>
              )}
              <strong>
                {w.continuity} <InfoHint name={t("common.about", { label: w.continuity })}>{w.recoveryHint}</InfoHint>
              </strong>
              <Metrics items={view.recovery} />
              {view.events.length === 0 ? (
                <span className="small muted">{w.noEvents}</span>
              ) : (
                <ul className="work-results__list">
                  {view.events.map((e) => (
                    <li key={e.runId}>
                      <b>{e.heading}</b>
                      <span className="small muted">{e.detail}</span>
                      {e.task && (
                        <Link
                          className="ac-link"
                          to="/org/$orgId/issues/$number"
                          params={{ orgId: org.id, number: String(e.task.number) }}
                        >
                          #{e.task.number} {e.task.title}
                        </Link>
                      )}
                      {e.channelId && (
                        <Link
                          className="ac-link"
                          to="/org/$orgId/c/$channelId"
                          params={{ orgId: org.id, channelId: e.channelId }}
                          search={{ m: e.messageId }}
                        >
                          {w.chat}
                        </Link>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}
    </Card>
  );
}
