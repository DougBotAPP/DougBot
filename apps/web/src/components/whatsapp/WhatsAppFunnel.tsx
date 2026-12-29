import {
  ApiError,
  useSaveWhatsAppDeal,
  useWhatsAppFunnel,
  type WhatsAppDealStage,
  type WhatsAppFunnelQuery,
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
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState } from "@/components/Loading";
import { useToast } from "@/lib/toast";
import { parsePixAmount } from "./composer-rules";
import { useFunnelWords } from "./funnel-words";
import { useWhatsAppError } from "./whatsapp-errors";
import { showPhone, useWords } from "./words";
import "./whatsapp-funnel.css";

type NumberProps = { orgId: string; accountId: string };
type Words = ReturnType<typeof useFunnelWords>;
const stageOptions = (w: Words) => Object.entries(w.stages).map(([value, label]) => ({ value, label }));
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
  onOpen,
  onClose,
}: NumberProps & {
  label: string;
  onOpen: (chat: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const w = useFunnelWords();
  const wa = useWords();
  const [search, setSearch] = useState("");
  const [options, setOptions] = useState<WhatsAppFunnelQuery>({});
  useEffect(() => {
    const timer = setTimeout(() => setOptions((prev) => ({ ...prev, q: search.trim() || undefined, offset: 0 })), 250);
    return () => clearTimeout(timer);
  }, [search]);
  const query = useWhatsAppFunnel(orgId, accountId, options);
  const data = query.data;
  const { won, open, countByStage } = useMemo(() => {
    const totals = data?.totals ?? [];
    let wonRow: (typeof totals)[number] | undefined;
    let openCents = 0;
    const counts = new Map<string, number>();
    for (const item of totals) {
      counts.set(item.stage, item.count);
      if (item.stage === "won") wonRow = item;
      else if (item.stage !== "lost") openCents += item.cents;
    }
    return { won: wonRow, open: openCents, countByStage: counts };
  }, [data?.totals]);
  const filterOptions = useMemo(
    () => [
      { value: "all", label: w.all },
      { value: "due", label: `${w.due} (${data?.due ?? 0})` },
      { value: "ads", label: w.ads },
      ...stageOptions(w).map(({ label: stageLabel, value }) => ({
        value,
        label: `${stageLabel} (${countByStage.get(value) ?? 0})`,
      })),
    ],
    [w, data?.due, countByStage],
  );
  const leadRows = useMemo(() => {
    const leads = data?.leads;
    if (!leads || leads.length === 0) return [];
    const now = Date.now();
    return leads.map((lead) => {
      const when = lead.deal?.followUpAt;
      const due = Boolean(when && Date.parse(when) <= now);
      return {
        chatId: lead.chatId,
        displayName: lead.name || showPhone(lead.phone) || wa.unknown,
        amount: lead.deal?.amountCents ? w.money(lead.deal.amountCents) : null,
        meta: lead.adOrigin ? `${w.stages[lead.stage]} · ${origin(lead, w)}` : w.stages[lead.stage],
        nextStep: lead.deal?.nextStep || null,
        due,
        followUp: when ? `${due ? w.pending : w.scheduled} · ${w.when(when)}` : null,
      };
    });
  }, [data?.leads, w, wa.unknown]);
  const offset = options.offset ?? 0;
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
              options={filterOptions}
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
                {leadRows.map((lead) => (
                  <button
                    className="wa-funnel__lead"
                    type="button"
                    key={lead.chatId}
                    onClick={() => onOpen(lead.chatId)}
                  >
                    <span className="wa-funnel__line">
                      <strong>{lead.displayName}</strong>
                      {lead.amount && <strong>{lead.amount}</strong>}
                    </span>
                    <span>{lead.meta}</span>
                    {lead.nextStep && <span>{lead.nextStep}</span>}
                    {lead.followUp && <span data-due={lead.due || undefined}>{lead.followUp}</span>}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </DialogBody>
      {data && (offset > 0 || data.next !== null) && (
        <DialogFooter bar>
          <Button disabled={!offset} onClick={() => setOptions({ ...options, offset: Math.max(0, offset - 40) })}>
            {w.previous}
          </Button>
          <Button disabled={data.next === null} onClick={() => setOptions({ ...options, offset: data.next ?? 0 })}>
            {w.next}
          </Button>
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
  const dealStageOptions = useMemo(() => stageOptions(w), [w]);
  const lead = query.data?.leads[0];
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (query.isPending) return <Spinner />;
  if (!lead) return null;
  const form = draft ?? draftOf(lead);
  const change = (patch: Partial<typeof form>) => setDraft({ ...form, ...patch });
  const closed = form.stage === "won" || form.stage === "lost";
  const parsed = parsePixAmount(form.amount);
  const amountCents = parsed ? Math.round(parsed * 100) : null;
  const invalid = (form.stage === "won" || form.amount.trim() !== "") && (!amountCents || amountCents > 99999999999);
  const conflict = save.error instanceof ApiError && save.error.status === 409;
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
          options={dealStageOptions}
          value={form.stage}
          disabled={save.isPending}
          onValueChange={(value) => change({ stage: value as WhatsAppDealStage })}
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
      {save.isError && <div role="alert">{conflict ? w.conflict : say(save.error)}</div>}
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
