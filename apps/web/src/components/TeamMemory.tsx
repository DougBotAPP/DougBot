import { type Memory, useMemoryAction, useTeamMemories } from "@dougbot/client";
import { FIELD_LIMITS } from "@dougbot/client/lib/field-limits";
import { can } from "@dougbot/client/lib/permissions";
import { memoryLine } from "@dougbot/client/lib/proposals";
import { Button, Card, CardHeader, Field, Locked, overLimit, Textarea } from "@dougbot/ui";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingLine } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useTextLimit } from "@/hooks/useTextLimit";
import { useToast } from "@/lib/toast";

const SHORT_DATES = new Map<string, Intl.DateTimeFormat>();
function formatShortUtcDate(language: string, at: string): string {
  let fmt = SHORT_DATES.get(language);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(language, { day: "numeric", month: "short", timeZone: "UTC" });
    SHORT_DATES.set(language, fmt);
  }
  return fmt.format(new Date(at)).replace(".", "");
}

/** Where a memory came from, inlined to decouple SettingsPage from MemoryPage.tsx. */
function memorySource(t: TFunction, language: string, m: Memory) {
  const o = m.origin;
  if (!o) return m.source;
  const tt = t as unknown as (key: string, options: Record<string, string>) => string;
  const how = tt(`memory.origin.${o.by}`, {
    name: o.name ?? tt("memory.origin.someone", { defaultValue: "a person" }),
    defaultValue: "",
  });
  if (!how) return m.source;
  const where = o.channel
    ? tt("memory.origin.inChannel", { channel: o.channel, defaultValue: ` in #${o.channel}` })
    : "";
  return `${how}${where} · ${formatShortUtcDate(language, o.at)}`;
}

/**
 * Memória do time (ADR 0167): what people asked every agent to keep, with who and when, under the context every agent
 * reads. Editar keeps the old version in the history; Remover archives it.
 */
export function TeamMemoryCard() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const editable = can(org, "review_memory");
  const list = useTeamMemories(org.id);
  const act = useMemoryAction(org.id, "");
  const toast = useToast();
  const [draft, setDraft] = useState<{ id: string; text: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [newRule, setNewRule] = useState("");
  const limit = useTextLimit(FIELD_LIMITS.memory);
  const tooLong = draft !== null && overLimit(draft.text, limit);
  const newTooLong = overLimit(newRule, limit);
  const title = t("teamMemory.title");
  const items = list.data ?? [];
  const add = () => {
    const content = newRule.trim();
    if (!content || newTooLong) return;
    act.mutate(
      { type: "addTeam", text: content },
      {
        onSuccess: () => {
          setNewRule("");
          setAdding(false);
          toast.show(t("teamMemory.added"));
        },
      },
    );
  };
  const save = () =>
    draft &&
    !tooLong &&
    act.mutate(
      { type: "edit", id: draft.id, text: draft.text },
      {
        onSuccess: () => {
          setDraft(null);
          toast.show(t("agentPage.memory.saved"));
        },
      },
    );
  return (
    <Card aria-labelledby="sec-team-memory">
      <CardHeader
        id="sec-team-memory"
        icon="members"
        title={title}
        hint={{ name: t("common.about", { label: title }), text: t("teamMemory.help") }}
        action={
          editable && !adding ? (
            <Button size="sm" variant="ghost" onClick={() => setAdding(true)}>
              {t("teamMemory.addRule")}
            </Button>
          ) : undefined
        }
      />
      {adding && editable && (
        <div className="agp-stack" style={{ marginBottom: 12 }}>
          <Locked when={act.isPending}>
            <Field label={t("teamMemory.addLabel")} id="team-memory-new">
              <Textarea
                rows={3}
                limit={limit}
                value={newRule}
                onChange={(e) => setNewRule(e.target.value)}
                placeholder={t("teamMemory.addPlaceholder")}
                autoFocus
              />
            </Field>
          </Locked>
          <span className="agp-row">
            <Button
              size="sm"
              variant="primary"
              disabled={!newRule.trim() || newTooLong}
              loading={act.isPending}
              onClick={add}
            >
              {t("teamMemory.addAction")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setAdding(false);
                setNewRule("");
              }}
            >
              {t("agentPage.memory.cancel")}
            </Button>
          </span>
        </div>
      )}
      {list.isPending ? (
        <LoadingLine />
      ) : list.isError ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : items.length === 0 ? (
        <p className="small muted">{t("teamMemory.empty")}</p>
      ) : (
        <ul className="list-col">
          {items.map((m) => (
            <li key={m.id} className="agp-mem">
              {draft?.id === m.id ? (
                <Locked when={act.isPending}>
                  <Field label={t("agentPage.memory.edit")} id={`team-${m.id}`}>
                    <Textarea
                      rows={3}
                      limit={limit}
                      value={draft.text}
                      onChange={(e) => setDraft({ id: m.id, text: e.target.value })}
                    />
                  </Field>
                </Locked>
              ) : (
                <span>{m.summary ?? memoryLine(t, m)}</span>
              )}
              <span className="small muted">{memorySource(t, i18n.language, m)}</span>
              {editable && (
                <span className="agp-row">
                  {draft?.id === m.id ? (
                    <>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={!draft.text.trim() || tooLong}
                        loading={act.isPending}
                        onClick={save}
                      >
                        {t("agentPage.memory.save")}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
                        {t("agentPage.memory.cancel")}
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button variant="link" onClick={() => setDraft({ id: m.id, text: m.text })}>
                        {t("agentPage.memory.edit")}
                      </Button>
                      <Button
                        variant="link"
                        disabled={act.isPending}
                        onClick={() =>
                          act.mutate(
                            { type: "archive", id: m.id, archived: true },
                            { onSuccess: () => toast.show(t("teamMemory.removed")) },
                          )
                        }
                      >
                        {t("teamMemory.remove")}
                      </Button>
                    </>
                  )}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
