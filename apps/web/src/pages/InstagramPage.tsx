import {
  type InstagramDmCampaign,
  useDeleteInstagramCampaign,
  useDuplicateInstagramCampaign,
  useInstagramDmCampaigns,
  useInstagramDmLogs,
  useInstagramDmOverview,
  useResumeInstagramAccount,
  useUpdateInstagramCampaign,
} from "@dougbot/client";
import { Alert, Button, EmptyState, Icon, PageHeader, Segmented, Switch } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { InstagramCampaignEditor } from "@/components/instagram/InstagramCampaignEditor";
import { useInstagramWords } from "@/components/instagram/words";
import { ErrorState, LoadingCards } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import "./instagram.css";

type ViewTab = "campaigns" | "logs";

function formatRecipeLine(campaign: InstagramDmCampaign, w: ReturnType<typeof useInstagramWords>["campaigns"]): string {
  const target = campaign.matchAnyPost ? w.anyPost : campaign.pendingNextReel ? w.nextReel : w.specificPost;
  const trigger = campaign.matchAnyWord
    ? w.anyWord
    : campaign.keywords.length > 0
      ? `${w.commentWord} ${campaign.keywords
          .slice(0, 2)
          .map((k) => `"${k}"`)
          .join(", ")}${campaign.keywords.length > 2 ? ` +${campaign.keywords.length - 2}` : ""}`
      : w.anyWord;
  const parts = [target, trigger, campaign.trackedLinks.length > 0 ? w.sendsDmButton : w.sendsDm];
  if (campaign.publicReplyEnabled) parts.push(w.extraPublicReply);
  if (campaign.requireFollow) parts.push(w.extraFollowGate);
  return parts.join(" · ");
}

export function InstagramPage() {
  const { org } = useOrg();
  const w = useInstagramWords();
  const overview = useInstagramDmOverview(org.id);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [tab, setTab] = useState<ViewTab>("campaigns");
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<InstagramDmCampaign | null>(null);
  const [logCampaignId, setLogCampaignId] = useState<string>("");
  const [logStatus, setLogStatus] = useState<string>("");

  const accounts = overview.data?.accounts ?? [];
  const activeAccount = accounts.find((a) => a.id === selectedAccountId) ?? accounts[0] ?? null;
  const canManage = overview.data?.manage === true;

  const campaigns = useInstagramDmCampaigns(org.id, activeAccount?.id, Boolean(activeAccount));
  const logs = useInstagramDmLogs(
    org.id,
    {
      accountId: activeAccount?.id,
      ...(logCampaignId ? { campaignId: logCampaignId } : {}),
      ...(logStatus ? { status: logStatus } : {}),
      limit: 50,
    },
    Boolean(activeAccount) && tab === "logs",
  );

  const updateCampaign = useUpdateInstagramCampaign(org.id);
  const duplicateCampaign = useDuplicateInstagramCampaign(org.id);
  const deleteCampaign = useDeleteInstagramCampaign(org.id);
  const resumeAccount = useResumeInstagramAccount(org.id);

  if (overview.isLoading) {
    return (
      <div className="page page--list ig-page">
        <PageHeader title={w.title} meta={w.subtitle} />
        <LoadingCards count={3} />
      </div>
    );
  }

  if (overview.isError && !overview.data) {
    return (
      <div className="page page--list ig-page">
        <PageHeader title={w.title} meta={w.subtitle} />
        <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      </div>
    );
  }

  const summary = overview.data?.summary ?? {
    campaigns: 0,
    activeCampaigns: 0,
    dmsSent: 0,
    clicks: 0,
    uniqueClicks: 0,
    ctr: 0,
  };

  const logItems = logs.data?.pages.flatMap((p) => p.logs) ?? [];

  const openCreate = () => {
    setEditing(null);
    setEditorOpen(true);
  };

  const openEdit = (campaign: InstagramDmCampaign) => {
    setEditing(campaign);
    setEditorOpen(true);
  };

  const handleDelete = (campaign: InstagramDmCampaign) => {
    if (!window.confirm(w.campaigns.confirmDelete)) return;
    void deleteCampaign.mutateAsync(campaign.id);
  };

  if (editorOpen && activeAccount) {
    return (
      <div className="page page--list ig-page ig-page--studio">
        <InstagramCampaignEditor
          orgId={org.id}
          accountId={activeAccount.id}
          accountUsername={activeAccount.username}
          accountPictureUrl={activeAccount.profilePictureUrl}
          campaign={editing}
          onClose={() => {
            setEditorOpen(false);
            setEditing(null);
          }}
        />
      </div>
    );
  }

  const isPaused = Boolean(activeAccount?.pausedUntil && new Date(activeAccount.pausedUntil) > new Date());

  return (
    <div className="page page--list ig-page">
      <PageHeader
        title={w.title}
        meta={w.subtitle}
        actions={
          canManage && activeAccount ? (
            <Button variant="primary" icon="plus" onClick={openCreate}>
              {w.newCampaign}
            </Button>
          ) : undefined
        }
      />

      {accounts.length === 0 ? (
        <EmptyState
          size="page"
          icon="message"
          title={w.emptyAccount.title}
          actions={
            <Button asChild variant="primary">
              <Link to="/org/$orgId/settings/$section" params={{ orgId: org.id, section: "connectors" }}>
                {w.emptyAccount.cta}
              </Link>
            </Button>
          }
        >
          {w.emptyAccount.body}
        </EmptyState>
      ) : (
        <>
          <div className="ig-accounts">
            {accounts.map((acc) => {
              const selected = acc.id === activeAccount?.id;
              return (
                <button
                  key={acc.id}
                  type="button"
                  className="ig-account-pill"
                  data-active={selected}
                  onClick={() => setSelectedAccountId(acc.id)}
                >
                  <span className={acc.webhookSubscribed ? "ig-dot ig-dot--ok" : "ig-dot ig-dot--warn"} />
                  <span>@{acc.username}</span>
                  <span className="ig-account-status">
                    {acc.webhookSubscribed ? w.account.ready : w.account.pending}
                  </span>
                </button>
              );
            })}
          </div>

          {activeAccount && isPaused && (
            <div className="ig-pause-bar">
              <Alert tone="danger">
                {w.account.paused}{" "}
                {activeAccount.pausedUntil ? new Date(activeAccount.pausedUntil).toLocaleTimeString() : ""}.
              </Alert>
              {canManage && (
                <Button
                  size="sm"
                  icon="play"
                  loading={resumeAccount.isPending}
                  onClick={() => void resumeAccount.mutateAsync(activeAccount.id)}
                >
                  {resumeAccount.isPending ? w.account.resuming : w.account.resume}
                </Button>
              )}
            </div>
          )}

          <div className="ig-kpis">
            <div className="ig-kpi">
              <span className="ig-kpi__label">{w.kpi.dmsSent}</span>
              <span className="ig-kpi__value">{summary.dmsSent.toLocaleString()}</span>
            </div>
            <div className="ig-kpi">
              <span className="ig-kpi__label">{w.kpi.uniqueClicks}</span>
              <span className="ig-kpi__value">{summary.uniqueClicks.toLocaleString()}</span>
            </div>
            <div className="ig-kpi">
              <span className="ig-kpi__label">{w.kpi.ctr}</span>
              <span className="ig-kpi__value">{summary.ctr}%</span>
            </div>
          </div>

          <Segmented<ViewTab>
            value={tab}
            onValueChange={setTab}
            label={w.title}
            options={[
              { value: "campaigns", label: w.tabs.campaigns, count: campaigns.data?.campaigns.length },
              { value: "logs", label: w.tabs.logs },
            ]}
          />

          {tab === "campaigns" && (
            <div className="ig-campaign-list">
              {campaigns.isLoading && <LoadingCards count={2} />}
              {campaigns.isError && <ErrorState error={campaigns.error} onRetry={() => void campaigns.refetch()} />}
              {campaigns.data && campaigns.data.campaigns.length === 0 && (
                <EmptyState
                  size="page"
                  icon="bolt"
                  title={w.campaigns.emptyTitle}
                  actions={
                    canManage ? (
                      <Button variant="primary" icon="plus" onClick={openCreate}>
                        {w.createFirst}
                      </Button>
                    ) : undefined
                  }
                >
                  <p>{w.campaigns.emptyBody}</p>
                  <div className="ig-empty-steps">
                    <span className="ig-empty-step">{w.campaigns.emptyStep1}</span>
                    <span className="ig-recipe__arrow" aria-hidden="true">
                      →
                    </span>
                    <span className="ig-empty-step">{w.campaigns.emptyStep2}</span>
                    <span className="ig-recipe__arrow" aria-hidden="true">
                      →
                    </span>
                    <span className="ig-empty-step">{w.campaigns.emptyStep3}</span>
                  </div>
                </EmptyState>
              )}
              {(campaigns.data?.campaigns.length ?? 0) > 0 && (
                <div className="list-card ig-table">
                  <div className="ig-table__head">
                    <span>{w.campaigns.colAutomation}</span>
                    <span>{w.campaigns.colSent}</span>
                    <span>{w.campaigns.colClicks}</span>
                    <span>{w.campaigns.colCtr}</span>
                    <span>{w.campaigns.colActive}</span>
                    <span aria-hidden="true" />
                  </div>
                  {(campaigns.data?.campaigns ?? []).map((campaign) => (
                    <div key={campaign.id} className="ig-row">
                      <div className="ig-row__lead">
                        <span className="ig-row__thumb">
                          {campaign.postThumbnailUrl ? (
                            <img src={campaign.postThumbnailUrl} alt="" />
                          ) : (
                            <Icon
                              name={campaign.matchAnyPost ? "sparkle" : campaign.pendingNextReel ? "video" : "image"}
                              size={18}
                            />
                          )}
                        </span>
                        <div className="ig-row__info">
                          {canManage ? (
                            <button type="button" className="ig-row__title-btn" onClick={() => openEdit(campaign)}>
                              {campaign.name}
                            </button>
                          ) : (
                            <span className="ig-row__title-text">{campaign.name}</span>
                          )}
                          <span className="ig-row__sub">{formatRecipeLine(campaign, w.campaigns)}</span>
                        </div>
                      </div>

                      <div className="ig-row__metric">
                        <strong>{campaign.stats.sent}</strong>
                        <span className="ig-row__metric-label">{w.campaigns.colSent}</span>
                        {campaign.stats.failed > 0 && (
                          <span className="ig-warn-text">
                            ({campaign.stats.failed} {w.campaigns.failed})
                          </span>
                        )}
                      </div>

                      <div className="ig-row__metric">
                        <strong>{campaign.stats.uniqueClicks}</strong>
                        <span className="ig-row__metric-label">{w.campaigns.colClicks}</span>
                      </div>

                      <div className="ig-row__metric">
                        <strong>{campaign.stats.ctr}%</strong>
                        <span className="ig-row__metric-label">{w.campaigns.colCtr}</span>
                      </div>

                      <div className="ig-row__switch">
                        {canManage ? (
                          <Switch
                            checked={campaign.isActive}
                            aria-label={campaign.name}
                            onCheckedChange={(next) =>
                              void updateCampaign.mutateAsync({ campaignId: campaign.id, patch: { isActive: next } })
                            }
                          />
                        ) : (
                          <span className={campaign.isActive ? "ig-dot ig-dot--ok" : "ig-dot ig-dot--muted"} />
                        )}
                      </div>

                      {canManage && (
                        <div className="ig-row__actions">
                          <Button
                            size="sm"
                            variant="ghost"
                            icon="edit"
                            iconOnly
                            aria-label={w.campaigns.edit}
                            onClick={() => openEdit(campaign)}
                          />
                          <Button
                            size="sm"
                            variant="ghost"
                            icon="repeat"
                            iconOnly
                            aria-label={w.campaigns.duplicate}
                            onClick={() => void duplicateCampaign.mutateAsync(campaign.id)}
                          />
                          <Button
                            size="sm"
                            variant="ghost"
                            icon="trash"
                            iconOnly
                            className="ig-delete-btn"
                            aria-label={w.campaigns.delete}
                            onClick={() => handleDelete(campaign)}
                          />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === "logs" && (
            <>
              <div className="ig-logs-filters">
                <select className="ig-select" value={logCampaignId} onChange={(e) => setLogCampaignId(e.target.value)}>
                  <option value="">{w.logs.allCampaigns}</option>
                  {(campaigns.data?.campaigns ?? []).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <select className="ig-select" value={logStatus} onChange={(e) => setLogStatus(e.target.value)}>
                  <option value="">{w.logs.allStatuses}</option>
                  {Object.entries(w.logs.status).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>

              {logs.isLoading && <LoadingCards count={3} />}
              {logs.isError && <ErrorState error={logs.error} onRetry={() => void logs.refetch()} />}
              {!logs.isLoading && logItems.length === 0 && (
                <EmptyState size="page" icon="note" title={w.logs.empty}>
                  {w.logs.emptyBody}
                </EmptyState>
              )}
              {logItems.length > 0 && (
                <div className="ig-log-list">
                  {logItems.map((log) => {
                    const who = log.recipientUsername ? `@${log.recipientUsername}` : log.recipientId;
                    const verb = w.logs.triggerVerb[log.triggerKind] ?? log.triggerKind;
                    const outcome = w.logs.outcomeNote[log.status] ?? w.logs.status[log.status] ?? log.status;
                    const dotClass =
                      log.status === "sent"
                        ? "ig-dot ig-dot--ok"
                        : log.status === "failed"
                          ? "ig-dot ig-dot--danger"
                          : log.status === "follow_rejected"
                            ? "ig-dot ig-dot--warn"
                            : "ig-dot ig-dot--muted";

                    return (
                      <div key={log.id} className="ig-log-row">
                        <div className="ig-log-row__top">
                          <div className="ig-log-row__who">
                            <span className={dotClass} />
                            <strong>{who}</strong>
                            <span className="ig-muted-note">{verb}</span>
                            {log.triggerText && <span className="ig-activity-quote">“{log.triggerText}”</span>}
                          </div>
                          <span className="ig-muted-note">{new Date(log.createdAt).toLocaleString()}</span>
                        </div>
                        <div className="ig-log-row__meta">
                          <span>{outcome}</span>
                          {log.publicReplySentAt && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{w.logs.publicReplyOk}</span>
                            </>
                          )}
                          {log.publicReplyError && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="ig-warn-text">{w.logs.publicReplyFailed}</span>
                            </>
                          )}
                          <span aria-hidden="true">·</span>
                          <span className="ig-muted-note">{log.campaignName}</span>
                        </div>
                        {log.errorMessage && <p className="ig-log-row__error">{log.errorMessage}</p>}
                      </div>
                    );
                  })}
                  {logs.hasNextPage && (
                    <Button size="sm" loading={logs.isFetchingNextPage} onClick={() => void logs.fetchNextPage()}>
                      {w.logs.loadMore}
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
