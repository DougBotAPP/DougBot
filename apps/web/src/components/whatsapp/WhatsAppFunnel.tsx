import {
  ApiError,
  useSaveWhatsAppDeal,
  useWhatsAppFunnel,
  type WhatsAppFunnelQuery,
  type WhatsAppFunnelStages,
  type WhatsAppLead,
} from "@dougbot/client";
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  Input,
  SearchInput,
  Select,
  Spinner,
  Textarea,
} from "@dougbot/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState } from "@/components/Loading";
import { useToast } from "@/lib/toast";
import { parsePixAmount } from "./composer-rules";
import { useFunnelWords } from "./funnel-words";
import { WhatsAppFunnelStagesDialog } from "./WhatsAppFunnelStages";
import { useWhatsAppError } from "./whatsapp-errors";
import { showPhone, useWords } from "./words";
import "./whatsapp-funnel.css";

type NumberProps = { orgId: string; accountId: string };
type Words = ReturnType<typeof useFunnelWords>;
const stageOptions = (w: Words, funnel: WhatsAppFunnelStages | undefined) =>
  (funnel?.stages ?? []).map((stage) => ({ value: stage.id, label: w.stageLabel(stage) }));
const kindOf = (funnel: WhatsAppFunnelStages | undefined, id: string) =>
  funnel?.stages.find((stage) => stage.id === id)?.kind ?? "open";
function origin(lead: WhatsAppLead, w: Words) {
  const ad = lead.adOrigin;
  if (!ad) return w.noAd;
  return [ad.sourceId ? `${w.ad} ${ad.sourceId}` : w.ad, ad.campaignId && `${w.campaign} ${ad.campaignId}`]
    .filter(Boolean)
    .join(" · ");
}

export function WhatsAppFunnel({
  orgId,
  accountId,
  label,
  manage,
  onOpen,
  onClose,
}: NumberProps & {
  label: string;
  /** May change the number's settings, its stages among them. */
  manage: boolean;
  onOpen: (chat: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const w = useFunnelWords();
  const wa = useWords();
  const [editing, setEditing] = useState(false);
  const [search, setSearch] = useState("");
  const [options, setOptions] = useState<WhatsAppFunnelQuery>({});
  useEffect(() => {
    const timer = setTimeout(() => setOptions((prev) => ({ ...prev, q: search.trim() || undefined, offset: 0 })), 250);
    return () => clearTimeout(timer);
  }, [search]);
  const query = useWhatsAppFunnel(orgId, accountId, options);
  const data = query.data;
  const totals = data?.totals ?? [];
  const won = totals.find((item) => kindOf(data?.funnel, item.stage) === "won");
  const open = totals.reduce((sum, item) => (kindOf(data?.funnel, item.stage) === "open" ? sum + item.cents : sum), 0);
  const offset = options.offset ?? 0;
  if (editing)
    return (
      <WhatsAppFunnelStagesDialog
        orgId={orgId}
        accountId={accountId}
        label={label}
        onClose={() => {
          setEditing(false);
          // The stage it was filtered by may be gone.
          setOptions((prev) => ({ q: prev.q }));
        }}
      />
    );
  return (
    <Dialog
      open
      title={w.title}
      description={label}
      closeLabel={t("common.close")}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <DialogBody>
        <div className="wa-funnel">
          <div className="wa-funnel__tools">
            <SearchInput
              aria-label={w.search}
              placeholder={w.search}
              value={search}
              maxLength={200}
              onChange={(event) => setSearch(event.target.value)}
            />
            <Select
              aria-label={w.stage}
              value={options.stage ?? "all"}
              options={[
                { value: "all", label: w.all },
                { value: "due", label: `${w.due} (${data?.due ?? 0})` },
                { value: "ads", label: w.ads },
                ...stageOptions(w, data?.funnel).map(({ label, value }) => ({
                  value,
                  label: `${label} (${totals.find((item) => item.stage === value)?.count ?? 0})`,
                })),
              ]}
              onValueChange={(value) =>
                setOptions({
                  ...options,
                  offset: 0,
                  stage: value === "all" ? undefined : (value as WhatsAppFunnelQuery["stage"]),
                })
              }
            />
          </div>
          {query.isError ? (
            <ErrorState error={query.error} onRetry={() => void query.refetch()} />
          ) : !data ? (
            <Spinner />
          ) : (
            <>
              <div className="wa-funnel__summary">
                <span>
                  <small>{w.open}</small>
                  <strong>{w.money(open)}</strong>
                </span>
                <span>
                  <small>
                    {w.won} ({won?.count ?? 0})
                  </small>
                  <strong>{w.money(won?.cents ?? 0)}</strong>
                </span>
              </div>
              {data.leads.length === 0 && (
                <p className="muted">{options.q || options.stage || offset ? w.noMatch : w.empty}</p>
              )}
              <div>
                {data.leads.map((lead) => {
                  const when = lead.deal?.followUpAt;
                  const due = when && Date.parse(when) <= Date.now();
                  return (
                    <button
                      className="wa-funnel__lead"
                      type="button"
                      key={lead.chatId}
                      onClick={() => onOpen(lead.chatId)}
                    >
                      <span className="wa-funnel__line">
                        <strong>{lead.name || showPhone(lead.phone) || wa.unknown}</strong>
                        {lead.deal?.amountCents && <strong>{w.money(lead.deal.amountCents)}</strong>}
                      </span>
                      <span>
                        {w.stageLabel(data.funnel.stages.find((stage) => stage.id === lead.stage))}
                        {lead.adOrigin && ` · ${origin(lead, w)}`}
                      </span>
                      {lead.deal?.nextStep && <span>{lead.deal.nextStep}</span>}
                      {when && (
                        <span data-due={due || undefined}>
                          {due ? w.pending : w.scheduled} · {w.when(when)}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </DialogBody>
      {data && (manage || offset > 0 || data.next !== null) && (
        <DialogFooter bar>
          {manage && (
            <Button variant="ghost" icon="edit" onClick={() => setEditing(true)}>
              {w.edit}
            </Button>
          )}
          {(offset > 0 || data.next !== null) && (
            <>
              <Button disabled={!offset} onClick={() => setOptions({ ...options, offset: Math.max(0, offset - 40) })}>
                {w.previous}
              </Button>
              <Button disabled={data.next === null} onClick={() => setOptions({ ...options, offset: data.next ?? 0 })}>
                {w.next}
              </Button>
            </>
          )}
        </DialogFooter>
      )}
    </Dialog>
  );
}

function localTime(time: string | null | undefined) {
  if (!time) return "";
  const date = new Date(time);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function draftOf(lead: WhatsAppLead) {
  const deal = lead.deal;
  return {
    stage: lead.stage,
    version: deal?.version ?? null,
    amount: deal?.amountCents ? (deal.amountCents / 100).toFixed(2).replace(".", ",") : "",
    proposal: deal?.proposal ?? "",
    nextStep: deal?.nextStep ?? "",
    due: localTime(deal?.followUpAt),
  };
}

export function WhatsAppDealEditor({ orgId, accountId, chatId }: NumberProps & { chatId: string }) {
  const w = useFunnelWords();
  const toast = useToast();
  const say = useWhatsAppError();
  const query = useWhatsAppFunnel(orgId, accountId, { chatId });
  const save = useSaveWhatsAppDeal(orgId, accountId, chatId);
  const [draft, setDraft] = useState<ReturnType<typeof draftOf> | null>(null);
  const lead = query.data?.leads[0];
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (query.isPending) return <Spinner />;
  if (!lead) return null;
  const form = draft ?? draftOf(lead);
  const change = (patch: Partial<typeof form>) => setDraft({ ...form, ...patch });
  const funnel = query.data?.funnel;
  const kind = kindOf(funnel, form.stage);
  const closed = kind !== "open";
  const parsed = parsePixAmount(form.amount);
  const amountCents = parsed ? Math.round(parsed * 100) : null;
  const invalid = (kind === "won" || form.amount.trim() !== "") && (!amountCents || amountCents > 99999999999);
  const conflict = save.error instanceof ApiError && save.error.status === 409;
  const refusal = conflict
    ? w.conflict
    : save.error instanceof ApiError && save.error.code === "whatsapp.sale_amount"
      ? w.invalidAmount
      : null;
  return (
    <form
      className="wa-deal"
      onSubmit={(event) => {
        event.preventDefault();
        if (invalid || save.isPending) return;
        save.mutate(
          {
            version: form.version,
            stage: form.stage,
            amountCents,
            proposal: form.proposal,
            nextStep: closed ? "" : form.nextStep,
            followUpAt: closed || !form.due ? null : new Date(form.due).toISOString(),
          },
          {
            onSuccess: () => {
              setDraft(null);
              toast.show(w.saved);
            },
          },
        );
      }}
    >
      <div>
        <strong>{lead.name || showPhone(lead.phone) || w.title}</strong>
        <div className="small muted">
          {w.first} · {w.when(lead.firstAt)}
        </div>
        <div className="small">{origin(lead, w)}</div>
      </div>
      <Field label={w.stage}>
        <Select
          aria-label={w.stage}
          options={stageOptions(w, funnel)}
          value={form.stage}
          disabled={save.isPending}
          onValueChange={(value) => change({ stage: value })}
        />
      </Field>
      <Field label={w.amount} error={invalid ? w.invalidAmount : undefined}>
        <Input
          inputMode="decimal"
          placeholder="0,00"
          maxLength={20}
          disabled={save.isPending}
          value={form.amount}
          onChange={(event) => change({ amount: event.target.value })}
        />
      </Field>
      <Field label={w.proposal}>
        <Textarea
          rows={2}
          maxLength={2000}
          value={form.proposal}
          disabled={save.isPending}
          onChange={(event) => change({ proposal: event.target.value })}
        />
      </Field>
      {!closed && (
        <>
          <Field label={w.nextStep}>
            <Input
              maxLength={500}
              value={form.nextStep}
              disabled={save.isPending}
              onChange={(event) => change({ nextStep: event.target.value })}
            />
          </Field>
          <Field label={w.followUp} hint={{ name: w.hintName, text: w.hint }}>
            <Input
              type="datetime-local"
              value={form.due}
              disabled={save.isPending}
              onChange={(event) => change({ due: event.target.value })}
            />
          </Field>
          {form.due && (
            <Button type="button" disabled={save.isPending} onClick={() => change({ due: "", nextStep: "" })}>
              {w.clear}
            </Button>
          )}
        </>
      )}
      {save.isError && <div role="alert">{refusal ?? say(save.error)}</div>}
      {conflict ? (
        <Button
          type="button"
          onClick={async () => {
            await query.refetch();
            setDraft(null);
            save.reset();
          }}
        >
          {w.reload}
        </Button>
      ) : (
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!draft || invalid}>
          {w.save}
        </Button>
      )}
    </form>
  );
}
