import {
  type InstagramCampaignInput,
  type InstagramCampaignLinkInput,
  type InstagramDmCampaign,
  useCreateInstagramCampaign,
  useInstagramAccountMedia,
  useUpdateInstagramCampaign,
} from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Alert, Button, Chip, Field, Icon, Input, Switch, Textarea } from "@dougbot/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { InstagramPhonePreview, type PhonePreviewTab } from "./InstagramPhonePreview";
import { previewKeywordMatch, useInstagramWords } from "./words";

type TargetMode = "specific" | "next_reel" | "any_post";

interface EditableLink {
  keyId: string;
  id?: string;
  slug?: string;
  label: string;
  destinationUrl: string;
}

interface EditableReply {
  id: string;
  text: string;
}

let rowSeq = 0;
function nextRowId(prefix: string): string {
  rowSeq += 1;
  return `${prefix}-${rowSeq}`;
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function buildAutoName(options: {
  targetMode: TargetMode;
  keywords: readonly string[];
  matchAnyWord: boolean;
  postCaption: string | null;
  labels: {
    anyPost: string;
    nextReel: string;
    chosenPost: string;
    anyWord: string;
  };
}): string {
  const targetPart =
    options.targetMode === "any_post"
      ? options.labels.anyPost
      : options.targetMode === "next_reel"
        ? options.labels.nextReel
        : options.postCaption?.trim().slice(0, 32) || options.labels.chosenPost;
  const triggerPart = options.matchAnyWord
    ? options.labels.anyWord
    : options.keywords[0]
      ? `"${options.keywords[0]}"`
      : "";
  return (triggerPart ? `${targetPart} · ${triggerPart}` : targetPart).slice(0, 120);
}

export function InstagramCampaignEditor({
  orgId,
  accountId,
  accountUsername,
  accountPictureUrl,
  campaign,
  onClose,
}: {
  orgId: string;
  accountId: string;
  accountUsername: string;
  accountPictureUrl?: string | null;
  campaign: InstagramDmCampaign | null;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const w = useInstagramWords();
  const editing = campaign !== null;
  const create = useCreateInstagramCampaign(orgId);
  const update = useUpdateInstagramCampaign(orgId);
  const media = useInstagramAccountMedia(orgId, accountId, true);

  const [previewTab, setPreviewTab] = useState<PhonePreviewTab>("dm");
  const [name, setName] = useState("");
  const [targetMode, setTargetMode] = useState<TargetMode>("specific");
  const [postId, setPostId] = useState("");
  const [postUrl, setPostUrl] = useState<string | null>(null);
  const [postCaption, setPostCaption] = useState<string | null>(null);
  const [postThumbnailUrl, setPostThumbnailUrl] = useState<string | null>(null);
  const [dmTriggerEnabled, setDmTriggerEnabled] = useState(false);
  const [keywordsText, setKeywordsText] = useState("");
  const [matchAnyWord, setMatchAnyWord] = useState(false);
  const [wholeWordMatch, setWholeWordMatch] = useState(true);
  const [sampleText, setSampleText] = useState("");
  const [dmMessage, setDmMessage] = useState("");
  const [linkButtonLabel, setLinkButtonLabel] = useState("");
  const [links, setLinks] = useState<EditableLink[]>([{ keyId: nextRowId("lnk"), label: "", destinationUrl: "" }]);
  const [openingDmEnabled, setOpeningDmEnabled] = useState(false);
  const [openingDmMessage, setOpeningDmMessage] = useState("");
  const [openingDmButtonLabel, setOpeningDmButtonLabel] = useState("");
  const [requireFollow, setRequireFollow] = useState(false);
  const [followPromptMessage, setFollowPromptMessage] = useState("");
  const [followPromptButtonLabel, setFollowPromptButtonLabel] = useState("");
  const [publicReplyEnabled, setPublicReplyEnabled] = useState(false);
  const [publicReplies, setPublicReplies] = useState<EditableReply[]>([]);
  const [followUpEnabled, setFollowUpEnabled] = useState(false);
  const [followUpMessage, setFollowUpMessage] = useState("");
  const [followUpDelayMinutes, setFollowUpDelayMinutes] = useState("5");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setErrorMessage(null);
    setSampleText("");
    if (campaign) {
      setName(campaign.name);
      setTargetMode(campaign.matchAnyPost ? "any_post" : campaign.pendingNextReel ? "next_reel" : "specific");
      setPostId(campaign.postId ?? "");
      setPostUrl(campaign.postUrl);
      setPostCaption(campaign.postCaption);
      setPostThumbnailUrl(campaign.postThumbnailUrl);
      setDmTriggerEnabled(campaign.dmTriggerEnabled);
      setKeywordsText(campaign.keywords.join(", "));
      setMatchAnyWord(campaign.matchAnyWord);
      setWholeWordMatch(campaign.wholeWordMatch);
      setDmMessage(campaign.dmMessage);
      setLinkButtonLabel(campaign.linkButtonLabel ?? w.editor.defaultButtonLabel);
      setLinks(
        campaign.trackedLinks.length > 0
          ? campaign.trackedLinks.map((l) => ({
              keyId: l.id,
              id: l.id,
              slug: l.slug,
              label: l.label ?? "",
              destinationUrl: l.destinationUrl,
            }))
          : [{ keyId: nextRowId("lnk"), label: "", destinationUrl: "" }],
      );
      setOpeningDmEnabled(campaign.openingDmEnabled);
      setOpeningDmMessage(campaign.openingDmMessage ?? "");
      setOpeningDmButtonLabel(campaign.openingDmButtonLabel ?? "");
      setRequireFollow(campaign.requireFollow);
      setFollowPromptMessage(campaign.followPromptMessage ?? "");
      setFollowPromptButtonLabel(campaign.followPromptButtonLabel ?? "");
      setPublicReplyEnabled(campaign.publicReplyEnabled);
      setPublicReplies(
        campaign.publicReplyMessages.length > 0
          ? campaign.publicReplyMessages.map((text) => ({ id: nextRowId("rep"), text }))
          : [],
      );
      setFollowUpEnabled(campaign.followUpEnabled);
      setFollowUpMessage(campaign.followUpMessage ?? "");
      setFollowUpDelayMinutes(String(campaign.followUpDelayMinutes ?? 5));
      setShowAdvanced(!campaign.wholeWordMatch);
      setPreviewTab("dm");
    } else {
      setName("");
      setTargetMode("specific");
      setPostId("");
      setPostUrl(null);
      setPostCaption(null);
      setPostThumbnailUrl(null);
      setDmTriggerEnabled(false);
      setKeywordsText("");
      setMatchAnyWord(false);
      setWholeWordMatch(true);
      setDmMessage(w.editor.defaultDmMessage);
      setLinkButtonLabel(w.editor.defaultButtonLabel);
      setLinks([{ keyId: nextRowId("lnk"), label: "", destinationUrl: "" }]);
      setOpeningDmEnabled(false);
      setOpeningDmMessage("");
      setOpeningDmButtonLabel("");
      setRequireFollow(false);
      setFollowPromptMessage("");
      setFollowPromptButtonLabel("");
      setPublicReplyEnabled(true);
      setPublicReplies(w.editor.defaultPublicReplies.map((text) => ({ id: nextRowId("rep"), text })));
      setFollowUpEnabled(false);
      setFollowUpMessage("");
      setFollowUpDelayMinutes("5");
      setShowAdvanced(false);
      setPreviewTab("post");
    }
  }, [campaign, w.editor.defaultButtonLabel, w.editor.defaultDmMessage, w.editor.defaultPublicReplies]);

  const parsedKeywords = keywordsText
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);

  const toggleSuggestedKeyword = (keyword: string) => {
    setPreviewTab("comments");
    const lower = keyword.toLowerCase();
    const exists = parsedKeywords.some((k) => k.toLowerCase() === lower);
    const next = exists ? parsedKeywords.filter((k) => k.toLowerCase() !== lower) : [...parsedKeywords, keyword];
    setKeywordsText(next.join(", "));
  };

  const sampleMatch = matchAnyWord
    ? { matched: sampleText.trim().length > 0, keyword: "*" }
    : previewKeywordMatch(sampleText, parsedKeywords, wholeWordMatch);

  const primaryLink = links[0] ?? { keyId: "primary", label: "", destinationUrl: "" };
  const extraLinks = links.slice(1);

  const setPrimaryUrl = (destinationUrl: string) => {
    setPreviewTab("dm");
    setLinks((prev) => {
      const first = prev[0] ?? { keyId: nextRowId("lnk"), label: "", destinationUrl: "" };
      return [{ ...first, destinationUrl }, ...prev.slice(1)];
    });
  };

  const handleSelectMode = (mode: TargetMode) => {
    setTargetMode(mode);
    setPreviewTab("post");
  };

  const handleTogglePublicReply = (next: boolean) => {
    setPreviewTab("comments");
    setPublicReplyEnabled(next);
    if (next && publicReplies.every((r) => !r.text.trim())) {
      setPublicReplies(w.editor.defaultPublicReplies.map((text) => ({ id: nextRowId("rep"), text })));
    }
  };

  const handleToggleOpeningDm = (next: boolean) => {
    setPreviewTab("dm");
    setOpeningDmEnabled(next);
    if (next) {
      if (!openingDmMessage.trim()) setOpeningDmMessage(w.editor.defaultOpeningMessage);
      if (!openingDmButtonLabel.trim()) setOpeningDmButtonLabel(w.editor.defaultOpeningButton);
    }
  };

  const handleToggleFollow = (next: boolean) => {
    setPreviewTab("dm");
    setRequireFollow(next);
    if (next) {
      if (!followPromptMessage.trim()) setFollowPromptMessage(w.editor.defaultFollowPrompt);
      if (!followPromptButtonLabel.trim()) setFollowPromptButtonLabel(w.editor.defaultFollowButton);
    }
  };

  const handleToggleFollowUp = (next: boolean) => {
    setPreviewTab("dm");
    setFollowUpEnabled(next);
    if (next && !followUpMessage.trim()) {
      setFollowUpMessage(w.editor.defaultFollowUpMessage);
    }
  };

  const autoGeneratedName = buildAutoName({
    targetMode,
    keywords: parsedKeywords,
    matchAnyWord,
    postCaption,
    labels: {
      anyPost: w.editor.autoNameAnyPost,
      nextReel: w.editor.autoNameNextReel,
      chosenPost: w.editor.autoNameChosenPost,
      anyWord: w.editor.autoNameAnyWord,
    },
  });

  const busy = create.isPending || update.isPending;
  const needsPostPick = targetMode === "specific" && !postId.trim() && !dmTriggerEnabled;
  const hasPrimaryUrl = normalizeUrl(primaryLink.destinationUrl).length > 0;
  const activeButtons = links
    .filter((l) => normalizeUrl(l.destinationUrl).length > 0)
    .slice(0, 3)
    .map((l, idx) => ({
      id: l.keyId,
      title: (idx === 0
        ? linkButtonLabel.trim() || w.editor.defaultButtonLabel
        : l.label.trim() || w.editor.defaultButtonLabel
      ).slice(0, 20),
    }));

  const submit = async () => {
    setErrorMessage(null);
    const cleanedLinks: InstagramCampaignLinkInput[] = links
      .map((l, idx) => ({
        ...(l.id ? { id: l.id } : {}),
        label: idx === 0 ? linkButtonLabel.trim() || null : l.label.trim() || null,
        destinationUrl: normalizeUrl(l.destinationUrl),
      }))
      .filter((l) => l.destinationUrl.length > 0);

    const cleanedReplies = publicReplyEnabled ? publicReplies.map((r) => r.text.trim()).filter(Boolean) : [];

    const payload: InstagramCampaignInput = {
      accountId,
      name: name.trim() || autoGeneratedName,
      postId: targetMode === "specific" ? postId.trim() || null : null,
      postUrl: targetMode === "specific" ? postUrl : null,
      postCaption: targetMode === "specific" ? postCaption : null,
      postThumbnailUrl: targetMode === "specific" ? postThumbnailUrl : null,
      matchAnyPost: targetMode === "any_post",
      pendingNextReel: targetMode === "next_reel",
      dmTriggerEnabled,
      keywords: parsedKeywords,
      matchAnyWord,
      wholeWordMatch,
      dmMessage: dmMessage.trim(),
      linkButtonLabel: hasPrimaryUrl
        ? linkButtonLabel.trim() || w.editor.defaultButtonLabel
        : linkButtonLabel.trim() || null,
      openingDmEnabled,
      openingDmMessage: openingDmEnabled ? openingDmMessage.trim() || w.editor.defaultOpeningMessage : null,
      openingDmButtonLabel: openingDmEnabled ? openingDmButtonLabel.trim() || w.editor.defaultOpeningButton : null,
      requireFollow,
      followPromptMessage: requireFollow ? followPromptMessage.trim() || w.editor.defaultFollowPrompt : null,
      followPromptButtonLabel: requireFollow ? followPromptButtonLabel.trim() || w.editor.defaultFollowButton : null,
      publicReplyEnabled,
      publicReplyMessages: cleanedReplies,
      followUpEnabled,
      followUpMessage: followUpEnabled ? followUpMessage.trim() || w.editor.defaultFollowUpMessage : null,
      followUpDelayMinutes: followUpEnabled ? Math.max(0, Number(followUpDelayMinutes) || 0) : 0,
      ...(cleanedLinks.length > 0 || editing ? { links: cleanedLinks } : {}),
    };

    try {
      if (editing && campaign) {
        const { accountId: _ignored, ...patch } = payload;
        await update.mutateAsync({ campaignId: campaign.id, patch });
      } else {
        await create.mutateAsync(payload);
      }
      onClose();
    } catch (err) {
      setErrorMessage(errorText(t, err, i18n.language));
    }
  };

  return (
    <div className="ig-studio">
      {/* Top sticky header bar */}
      <div className="ig-studio-bar">
        <div className="ig-studio-bar__left">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            ← {w.editor.back}
          </Button>
          <Input
            className="ig-studio-title-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={autoGeneratedName}
            aria-label={w.editor.namePlaceholder}
            maxLength={120}
          />
        </div>
        <div className="ig-studio-bar__actions">
          <Button onClick={onClose} disabled={busy}>
            {w.cancel}
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={busy || !dmMessage.trim() || (!matchAnyWord && parsedKeywords.length === 0) || needsPostPick}
            onClick={() => void submit()}
          >
            {busy ? w.saving : editing ? w.editor.saveChanges : w.editor.setLive}
          </Button>
        </div>
      </div>

      {errorMessage && <Alert tone="danger">{errorMessage}</Alert>}

      <div className="ig-studio-grid">
        {/* Left column: ManyChat step-by-step config cards */}
        <div className="ig-studio-left">
          {/* Card 1: Trigger post */}
          <section className="ig-mc-card" onFocusCapture={() => setPreviewTab("post")}>
            <h2 className="ig-mc-card__title">{w.editor.card1Title}</h2>

            <div className="ig-mc-radio-list">
              <button
                type="button"
                className="ig-mc-radio"
                aria-pressed={targetMode === "specific"}
                data-selected={targetMode === "specific" || undefined}
                onClick={() => handleSelectMode("specific")}
              >
                <span className="ig-mc-radio__dot" />
                <span>{w.editor.targetSpecific}</span>
              </button>

              {targetMode === "specific" && (
                <div className="ig-mc-nested">
                  {media.isLoading && <p className="ig-muted-note">{w.editor.loadingMedia}</p>}
                  {media.isError && <p className="ig-muted-note">{w.editor.mediaError}</p>}
                  {media.data && media.data.media.length === 0 && <p className="ig-muted-note">{w.editor.noMedia}</p>}
                  {media.data && media.data.media.length > 0 && (
                    <div className="ig-media-grid">
                      {media.data.media.map((item) => {
                        const selected = postId === item.id;
                        const thumb = item.thumbnailUrl ?? item.mediaUrl;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            className="ig-media-item"
                            data-selected={selected || undefined}
                            onClick={() => {
                              setPreviewTab("post");
                              setPostId(item.id);
                              setPostUrl(item.permalink ?? null);
                              setPostCaption(item.caption ?? null);
                              setPostThumbnailUrl(thumb ?? null);
                            }}
                          >
                            <div className="ig-media-thumb">
                              {thumb ? (
                                <img src={thumb} alt="" loading="lazy" />
                              ) : (
                                <Icon name={item.mediaProductType === "REELS" ? "video" : "image"} size={20} />
                              )}
                              {selected && (
                                <span className="ig-media-check" aria-hidden="true">
                                  <Icon name="checks" size={14} />
                                </span>
                              )}
                            </div>
                            <span className="ig-media-caption">{item.caption?.slice(0, 40) || item.id}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {needsPostPick && !media.isLoading && media.data && media.data.media.length > 0 && (
                    <p className="ig-helper-hint">{w.editor.pickPostHint}</p>
                  )}
                  {media.isError && (
                    <Input
                      value={postId}
                      onChange={(e) => setPostId(e.target.value)}
                      placeholder={w.editor.postIdPlaceholder}
                      maxLength={120}
                    />
                  )}
                </div>
              )}

              <button
                type="button"
                className="ig-mc-radio"
                aria-pressed={targetMode === "any_post"}
                data-selected={targetMode === "any_post" || undefined}
                onClick={() => handleSelectMode("any_post")}
              >
                <span className="ig-mc-radio__dot" />
                <span>{w.editor.targetAnyPost}</span>
              </button>

              <button
                type="button"
                className="ig-mc-radio"
                aria-pressed={targetMode === "next_reel"}
                data-selected={targetMode === "next_reel" || undefined}
                onClick={() => handleSelectMode("next_reel")}
              >
                <span className="ig-mc-radio__dot" />
                <span>{w.editor.targetNextReel}</span>
              </button>
            </div>
          </section>

          {/* Card 2: Keywords + Public reply */}
          <section className="ig-mc-card" onFocusCapture={() => setPreviewTab("comments")}>
            <h2 className="ig-mc-card__title">{w.editor.card2Title}</h2>

            <div className="ig-mc-radio-list">
              <button
                type="button"
                className="ig-mc-radio"
                aria-pressed={!matchAnyWord}
                data-selected={!matchAnyWord || undefined}
                onClick={() => {
                  setPreviewTab("comments");
                  setMatchAnyWord(false);
                }}
              >
                <span className="ig-mc-radio__dot" />
                <span>{w.editor.wordSpecific}</span>
              </button>

              {!matchAnyWord && (
                <div className="ig-mc-nested">
                  <Field label={w.editor.keywordsPlaceholder} example={w.editor.keywordsHint}>
                    <Input
                      value={keywordsText}
                      onChange={(e) => {
                        setPreviewTab("comments");
                        setKeywordsText(e.target.value);
                      }}
                      placeholder={w.editor.keywordsPlaceholder}
                    />
                  </Field>
                  <div className="ig-quick-tags">
                    {w.editor.keywordSuggestions.map((kw) => {
                      const active = parsedKeywords.some((k) => k.toLowerCase() === kw.toLowerCase());
                      return (
                        <button
                          key={kw}
                          type="button"
                          className="ig-tag-btn"
                          data-active={active || undefined}
                          onClick={() => toggleSuggestedKeyword(kw)}
                        >
                          <span>{active ? "✓" : "+"}</span>
                          <span>{kw}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <button
                type="button"
                className="ig-mc-radio"
                aria-pressed={matchAnyWord}
                data-selected={matchAnyWord || undefined}
                onClick={() => {
                  setPreviewTab("comments");
                  setMatchAnyWord(true);
                }}
              >
                <span className="ig-mc-radio__dot" />
                <span>{w.editor.wordAny}</span>
              </button>
            </div>

            <div className="ig-mc-divider" />

            <label className="ig-switch-row" htmlFor="ig-public-reply">
              <span>{w.editor.publicReplyToggle}</span>
              <Switch id="ig-public-reply" checked={publicReplyEnabled} onCheckedChange={handleTogglePublicReply} />
            </label>

            {publicReplyEnabled && (
              <div className="ig-mc-replies">
                {publicReplies.map((reply) => (
                  <div key={reply.id} className="ig-link-row">
                    <Input
                      value={reply.text}
                      onChange={(e) => {
                        setPreviewTab("comments");
                        setPublicReplies((prev) =>
                          prev.map((item) => (item.id === reply.id ? { ...item, text: e.target.value } : item)),
                        );
                      }}
                      placeholder={w.editor.publicReplyPlaceholder}
                      maxLength={300}
                    />
                    {publicReplies.length > 1 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="trash"
                        iconOnly
                        aria-label={w.editor.removeVariation}
                        onClick={() => setPublicReplies((prev) => prev.filter((item) => item.id !== reply.id))}
                      />
                    )}
                  </div>
                ))}
                {publicReplies.length < 5 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="plus"
                    onClick={() => setPublicReplies((prev) => [...prev, { id: nextRowId("rep"), text: "" }])}
                  >
                    {w.editor.addVariation}
                  </Button>
                )}
              </div>
            )}
          </section>

          {/* Card 3: Direct Message */}
          <section className="ig-mc-card" onFocusCapture={() => setPreviewTab("dm")}>
            <h2 className="ig-mc-card__title">{w.editor.card3Title}</h2>

            <label className="ig-switch-row" htmlFor="ig-opening-dm">
              <span>{w.editor.openingToggle}</span>
              <Switch id="ig-opening-dm" checked={openingDmEnabled} onCheckedChange={handleToggleOpeningDm} />
            </label>

            {openingDmEnabled && (
              <div className="ig-subfields">
                <Field label={w.editor.openingMessageLabel}>
                  <Textarea
                    value={openingDmMessage}
                    onChange={(e) => {
                      setPreviewTab("dm");
                      setOpeningDmMessage(e.target.value);
                    }}
                    rows={2}
                    maxLength={1000}
                  />
                </Field>
                <Field label={w.editor.openingButtonLabel}>
                  <Input
                    value={openingDmButtonLabel}
                    onChange={(e) => {
                      setPreviewTab("dm");
                      setOpeningDmButtonLabel(e.target.value);
                    }}
                    maxLength={20}
                  />
                </Field>
              </div>
            )}

            <Field label={w.editor.dmMessageLabel}>
              <Textarea
                value={dmMessage}
                onChange={(e) => {
                  setPreviewTab("dm");
                  setDmMessage(e.target.value);
                }}
                placeholder={w.editor.dmMessagePlaceholder}
                rows={2}
                maxLength={1000}
              />
            </Field>

            <div className="ig-link-pair">
              <Field label={w.editor.linkLabel}>
                <Input
                  value={primaryLink.destinationUrl}
                  onChange={(e) => setPrimaryUrl(e.target.value)}
                  placeholder={w.editor.linkPlaceholder}
                  maxLength={2048}
                />
              </Field>
              <Field label={w.editor.buttonLabel}>
                <Input
                  value={linkButtonLabel}
                  onChange={(e) => {
                    setPreviewTab("dm");
                    setLinkButtonLabel(e.target.value);
                  }}
                  placeholder={w.editor.buttonPlaceholder}
                  maxLength={20}
                  disabled={!hasPrimaryUrl}
                />
              </Field>
            </div>

            {extraLinks.map((link, offset) => {
              const index = offset + 1;
              return (
                <div key={link.keyId} className="ig-link-row">
                  <div className="ig-link-pair ig-link-pair--grow">
                    <Input
                      value={link.destinationUrl}
                      onChange={(e) => {
                        setPreviewTab("dm");
                        setLinks((prev) =>
                          prev.map((item, idx) => (idx === index ? { ...item, destinationUrl: e.target.value } : item)),
                        );
                      }}
                      placeholder={w.editor.linkPlaceholder}
                      maxLength={2048}
                    />
                    <Input
                      value={link.label}
                      onChange={(e) => {
                        setPreviewTab("dm");
                        setLinks((prev) =>
                          prev.map((item, idx) => (idx === index ? { ...item, label: e.target.value } : item)),
                        );
                      }}
                      placeholder={w.editor.buttonPlaceholder}
                      maxLength={20}
                    />
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="trash"
                    iconOnly
                    aria-label={w.editor.removeLink}
                    onClick={() => setLinks((prev) => prev.filter((item) => item.keyId !== link.keyId))}
                  />
                </div>
              );
            })}

            {links.length < 3 && (
              <Button
                size="sm"
                variant="ghost"
                icon="plus"
                onClick={() =>
                  setLinks((prev) => [...prev, { keyId: nextRowId("lnk"), label: "", destinationUrl: "" }])
                }
              >
                {w.editor.addLink}
              </Button>
            )}
          </section>

          {/* Card 4: Other automations */}
          <section className="ig-mc-card" onFocusCapture={() => setPreviewTab("dm")}>
            <h2 className="ig-mc-card__title">{w.editor.card4Title}</h2>

            <label className="ig-switch-row" htmlFor="ig-follow-gate">
              <span>{w.editor.followToggle}</span>
              <Switch id="ig-follow-gate" checked={requireFollow} onCheckedChange={handleToggleFollow} />
            </label>

            {requireFollow && (
              <div className="ig-subfields">
                <Field label={w.editor.followPromptLabel}>
                  <Textarea
                    value={followPromptMessage}
                    onChange={(e) => {
                      setPreviewTab("dm");
                      setFollowPromptMessage(e.target.value);
                    }}
                    rows={2}
                    maxLength={1000}
                  />
                </Field>
                <Field label={w.editor.followButtonLabel}>
                  <Input
                    value={followPromptButtonLabel}
                    onChange={(e) => {
                      setPreviewTab("dm");
                      setFollowPromptButtonLabel(e.target.value);
                    }}
                    maxLength={20}
                  />
                </Field>
              </div>
            )}

            <label className="ig-switch-row" htmlFor="ig-dm-trigger">
              <span>{w.editor.dmTriggerToggle}</span>
              <Switch id="ig-dm-trigger" checked={dmTriggerEnabled} onCheckedChange={setDmTriggerEnabled} />
            </label>

            <label className="ig-switch-row" htmlFor="ig-follow-up">
              <span>{w.editor.followUpToggle}</span>
              <Switch id="ig-follow-up" checked={followUpEnabled} onCheckedChange={handleToggleFollowUp} />
            </label>

            {followUpEnabled && (
              <div className="ig-subfields">
                <Field label={w.editor.followUpMessageLabel}>
                  <Textarea
                    value={followUpMessage}
                    onChange={(e) => {
                      setPreviewTab("dm");
                      setFollowUpMessage(e.target.value);
                    }}
                    rows={2}
                    maxLength={1000}
                  />
                </Field>
                <Field label={w.editor.followUpDelayLabel}>
                  <Input
                    type="number"
                    min={0}
                    max={1440}
                    value={followUpDelayMinutes}
                    onChange={(e) => setFollowUpDelayMinutes(e.target.value)}
                  />
                </Field>
              </div>
            )}
          </section>

          {/* Collapsible Advanced */}
          <div className="ig-advanced-wrap">
            <button
              type="button"
              className="ig-advanced-toggle"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              <span>{w.editor.advancedToggle}</span>
              <Icon
                name="chevronRight"
                size={16}
                className={showAdvanced ? "ig-chevron ig-chevron--open" : "ig-chevron"}
              />
            </button>

            {showAdvanced && (
              <div className="ig-advanced-body">
                {targetMode === "specific" && (
                  <Field label={w.editor.postIdLabel}>
                    <Input
                      value={postId}
                      onChange={(e) => setPostId(e.target.value)}
                      placeholder={w.editor.postIdPlaceholder}
                      maxLength={120}
                    />
                  </Field>
                )}

                <label className="ig-switch-row" htmlFor="ig-whole-word">
                  <span>{w.editor.wholeWord}</span>
                  <Switch
                    id="ig-whole-word"
                    checked={wholeWordMatch}
                    onCheckedChange={setWholeWordMatch}
                    disabled={matchAnyWord}
                  />
                </label>

                <Field label={w.editor.testLabel}>
                  <div className="ig-test-row">
                    <Input
                      value={sampleText}
                      onChange={(e) => setSampleText(e.target.value)}
                      placeholder={w.editor.testPlaceholder}
                    />
                    {sampleText.trim() && (
                      <Chip tone={sampleMatch.matched ? "done" : "neutral"}>
                        {sampleMatch.matched ? `${w.editor.testMatched} ${sampleMatch.keyword}` : w.editor.testNoMatch}
                      </Chip>
                    )}
                  </div>
                </Field>

                {links.some((l) => l.slug) && (
                  <div className="ig-tracked-pills">
                    <span className="ig-muted-note">{w.editor.trackedLinksTitle}:</span>
                    {links
                      .filter((l) => l.slug)
                      .map((l) => (
                        <span key={l.keyId} className="ig-slug-pill">
                          /r/{l.slug}
                        </span>
                      ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right column: Sticky iPhone Instagram Mockup */}
        <aside className="ig-studio-right">
          <InstagramPhonePreview
            tab={previewTab}
            onTabChange={setPreviewTab}
            accountUsername={accountUsername}
            accountPictureUrl={accountPictureUrl}
            targetMode={targetMode}
            postThumbnailUrl={postThumbnailUrl}
            postCaption={postCaption}
            sampleKeyword={parsedKeywords[0] ?? w.editor.keywordSuggestions[0] ?? "guia"}
            matchAnyWord={matchAnyWord}
            publicReplyEnabled={publicReplyEnabled}
            publicReplies={publicReplies.map((r) => r.text)}
            openingDmEnabled={openingDmEnabled}
            openingDmMessage={openingDmMessage}
            openingDmButtonLabel={openingDmButtonLabel}
            requireFollow={requireFollow}
            followPromptMessage={followPromptMessage}
            followPromptButtonLabel={followPromptButtonLabel}
            dmMessage={dmMessage}
            buttons={activeButtons}
            followUpEnabled={followUpEnabled}
            followUpMessage={followUpMessage}
            followUpDelayMinutes={Math.max(0, Number(followUpDelayMinutes) || 0)}
          />
        </aside>
      </div>
    </div>
  );
}
