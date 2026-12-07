import { Icon } from "@dougbot/ui";
import { useState } from "react";
import { useInstagramWords } from "./words";

export type PhonePreviewTab = "post" | "comments" | "dm";

export interface InstagramPhonePreviewProps {
  tab: PhonePreviewTab;
  onTabChange: (tab: PhonePreviewTab) => void;
  accountUsername: string;
  accountPictureUrl?: string | null;
  targetMode: "specific" | "next_reel" | "any_post";
  postThumbnailUrl: string | null;
  postCaption: string | null;
  sampleKeyword: string;
  matchAnyWord: boolean;
  publicReplyEnabled: boolean;
  publicReplies: string[];
  openingDmEnabled: boolean;
  openingDmMessage: string;
  openingDmButtonLabel: string;
  requireFollow: boolean;
  followPromptMessage: string;
  followPromptButtonLabel: string;
  dmMessage: string;
  buttons: Array<{ id: string; title: string }>;
  followUpEnabled: boolean;
  followUpMessage: string;
  followUpDelayMinutes: number;
}

function formatDmText(message: string, hasButton: boolean): string {
  let out = message.replace(/\{username\}/gi, "@ana");
  if (hasButton) {
    out = out.replace(/\{link\}/gi, "");
  } else {
    out = out.replace(/\{link\}/gi, "dougbot.app/r/link");
  }
  return out
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function AvatarCircle({
  username,
  pictureUrl,
  size = "md",
}: {
  username: string;
  pictureUrl?: string | null;
  size?: "sm" | "md";
}) {
  const letter = (username.replace(/^@/, "")[0] ?? "I").toUpperCase();
  return (
    <span className={size === "sm" ? "ig-ig-avatar ig-ig-avatar--sm" : "ig-ig-avatar"}>
      {pictureUrl ? <img src={pictureUrl} alt="" /> : <span>{letter}</span>}
    </span>
  );
}

export function InstagramPhonePreview(props: InstagramPhonePreviewProps) {
  const w = useInstagramWords();
  const [pulseReveal, setPulseReveal] = useState(false);

  const handle = props.accountUsername.replace(/^@/, "") || "sua_conta";
  const nonEmptyReplies = props.publicReplies.map((r) => r.trim()).filter(Boolean);
  const firstReply = nonEmptyReplies[0] ?? "";
  const sampleComment = props.matchAnyWord
    ? w.phone.sampleAnyComment
    : `${w.phone.sampleCommentPrefix} ${props.sampleKeyword || w.editor.keywordSuggestions[0]}! 🔥`;
  const renderedDm = formatDmText(props.dmMessage || w.editor.defaultDmMessage, props.buttons.length > 0);

  const triggerRevealPulse = () => {
    setPulseReveal(true);
    window.setTimeout(() => setPulseReveal(false), 700);
  };

  return (
    <div className="ig-phone-wrap">
      <div className="ig-phone-frame">
        {/* iPhone top status bar */}
        <div className="ig-phone-status" aria-hidden="true">
          <span className="ig-phone-time">9:41</span>
          <span className="ig-phone-island" />
          <span className="ig-phone-signals">
            <svg width="16" height="10" viewBox="0 0 16 10" fill="currentColor" aria-hidden="true">
              <rect x="0" y="6" width="2.5" height="4" rx="0.7" />
              <rect x="4" y="4" width="2.5" height="6" rx="0.7" />
              <rect x="8" y="2" width="2.5" height="8" rx="0.7" />
              <rect x="12" y="0" width="2.5" height="10" rx="0.7" />
            </svg>
            <svg width="20" height="10" viewBox="0 0 20 10" fill="none" aria-hidden="true">
              <rect x="0.6" y="0.6" width="16" height="8.8" rx="2.2" stroke="currentColor" strokeWidth="1.2" />
              <rect x="2.2" y="2.2" width="12.5" height="5.6" rx="1" fill="currentColor" />
              <rect x="17.5" y="3.2" width="1.6" height="3.6" rx="0.8" fill="currentColor" />
            </svg>
          </span>
        </div>

        <div className="ig-phone-screen">
          {/* SCREEN 1: POST */}
          {props.tab === "post" && (
            <div className="ig-ig-view">
              <div className="ig-ig-topbar">
                <button
                  type="button"
                  className="ig-ig-topbar__back"
                  onClick={() => props.onTabChange("comments")}
                  aria-label={w.phone.viewComments}
                >
                  <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                    <path
                      d="M12.5 4.5L7 10L12.5 15.5"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
                <span className="ig-ig-topbar__title">{w.phone.postsHeader}</span>
                <span className="ig-ig-topbar__spacer" />
              </div>

              <div className="ig-ig-post-author">
                <div className="ig-ig-post-author__who">
                  <AvatarCircle username={handle} pictureUrl={props.accountPictureUrl} size="sm" />
                  <span>{handle}</span>
                </div>
                <span className="ig-ig-more" aria-hidden="true">
                  •••
                </span>
              </div>

              <div className="ig-ig-media">
                {props.targetMode === "specific" && props.postThumbnailUrl ? (
                  <img src={props.postThumbnailUrl} alt="" />
                ) : (
                  <div className="ig-ig-media__placeholder">
                    <Icon
                      name={
                        props.targetMode === "any_post"
                          ? "sparkle"
                          : props.targetMode === "next_reel"
                            ? "video"
                            : "image"
                      }
                      size={20}
                    />
                    <span>
                      {props.targetMode === "next_reel"
                        ? w.phone.nextReelBadge
                        : props.targetMode === "any_post"
                          ? w.phone.anyPostBadge
                          : w.phone.pickPostPlaceholder}
                    </span>
                  </div>
                )}
              </div>

              <div className="ig-ig-actions" aria-hidden="true">
                <div className="ig-ig-actions__left">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path
                      d="M12 20.5S4 15.2 4 9.5C4 6.5 6.4 4.5 9 4.5C10.6 4.5 11.7 5.3 12 6.3C12.3 5.3 13.4 4.5 15 4.5C17.6 4.5 20 6.5 20 9.5C20 15.2 12 20.5 12 20.5Z"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path
                      d="M20 11.5C20 15.9 16.4 19.5 12 19.5C10.5 19.5 9.1 19.1 7.9 18.4L4 19.5L5.1 15.9C4.4 14.6 4 13.1 4 11.5C4 7.1 7.6 3.5 12 3.5C16.4 3.5 20 7.1 20 11.5Z"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path
                      d="M21 4L10 14M21 4L14.5 20L10 14L4 9.5L21 4Z"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinejoin="round"
                    />
                  </svg>
                </div>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M6 4H18V20L12 15.5L6 20V4Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
                </svg>
              </div>

              <div className="ig-ig-caption-wrap">
                <p className="ig-ig-caption">
                  <strong>{handle}</strong>{" "}
                  {props.targetMode === "specific" && props.postCaption
                    ? props.postCaption.slice(0, 82)
                    : w.phone.defaultPostCaption}
                </p>
                <button type="button" className="ig-ig-view-comments" onClick={() => props.onTabChange("comments")}>
                  {w.phone.viewComments}
                </button>
              </div>
            </div>
          )}

          {/* SCREEN 2: COMMENTS */}
          {props.tab === "comments" && (
            <div className="ig-ig-view ig-ig-view--comments">
              <button
                type="button"
                className="ig-ig-dim-header"
                onClick={() => props.onTabChange("post")}
                aria-label={w.phone.tabs.post}
              >
                <AvatarCircle username={handle} pictureUrl={props.accountPictureUrl} size="sm" />
                <span>{handle}</span>
              </button>

              <div className="ig-ig-sheet">
                <div className="ig-ig-sheet__grabber" />
                <div className="ig-ig-sheet__title">{w.phone.commentsTitle}</div>

                <div className="ig-ig-comments-list">
                  <div className="ig-ig-comment">
                    <AvatarCircle username="ana" size="sm" />
                    <div className="ig-ig-comment__body">
                      <div className="ig-ig-comment__meta">
                        <strong>ana.silva</strong>
                        <span>{w.phone.now}</span>
                      </div>
                      <p className="ig-ig-comment__text">{sampleComment}</p>
                    </div>
                  </div>

                  {props.publicReplyEnabled && firstReply && (
                    <div className="ig-ig-comment ig-ig-comment--reply">
                      <AvatarCircle username={handle} pictureUrl={props.accountPictureUrl} size="sm" />
                      <div className="ig-ig-comment__body">
                        <div className="ig-ig-comment__meta">
                          <strong>{handle}</strong>
                          <span className="ig-ig-creator-tag">{w.phone.creatorBadge}</span>
                          <span>{w.phone.now}</span>
                        </div>
                        <p className="ig-ig-comment__text">{firstReply.replace(/\{username\}/gi, "@ana")}</p>
                        {nonEmptyReplies.length > 1 && (
                          <span className="ig-ig-comment__note">
                            {w.phone.replyVariationsNote} {nonEmptyReplies.length} {w.phone.variationsWord}
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                <div className="ig-ig-comment-composer">
                  <AvatarCircle username="ana" size="sm" />
                  <span>{w.phone.addComment}</span>
                </div>
              </div>
            </div>
          )}

          {/* SCREEN 3: DM */}
          {props.tab === "dm" && (
            <div className="ig-ig-view ig-ig-view--dm">
              <div className="ig-ig-topbar ig-ig-topbar--dm">
                <button
                  type="button"
                  className="ig-ig-topbar__back"
                  onClick={() => props.onTabChange("comments")}
                  aria-label={w.phone.commentsTitle}
                >
                  <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                    <path
                      d="M12.5 4.5L7 10L12.5 15.5"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
                <div className="ig-ig-dm-peer">
                  <AvatarCircle username={handle} pictureUrl={props.accountPictureUrl} size="sm" />
                  <div>
                    <div className="ig-ig-dm-peer__name">{handle}</div>
                    <div className="ig-ig-dm-peer__sub">{w.phone.instagramLabel}</div>
                  </div>
                </div>
                <span className="ig-ig-topbar__spacer" />
              </div>

              <div className="ig-ig-chat">
                {props.openingDmEnabled && (
                  <div className="ig-ig-bubble">
                    <p className="ig-ig-bubble__text">
                      {formatDmText(props.openingDmMessage || w.editor.defaultOpeningMessage, true)}
                    </p>
                    <button type="button" className="ig-ig-btn" onClick={triggerRevealPulse}>
                      {props.openingDmButtonLabel || w.editor.defaultOpeningButton}
                    </button>
                  </div>
                )}

                {props.requireFollow && (
                  <div className="ig-ig-bubble">
                    <div className="ig-ig-lock-pill">
                      <Icon name="lock" size={14} />
                      <span>{w.phone.followFirstBadge}</span>
                    </div>
                    <p className="ig-ig-bubble__text">
                      {formatDmText(props.followPromptMessage || w.editor.defaultFollowPrompt, true)}
                    </p>
                    <button type="button" className="ig-ig-btn" onClick={triggerRevealPulse}>
                      {props.followPromptButtonLabel || w.editor.defaultFollowButton}
                    </button>
                  </div>
                )}

                <div className={pulseReveal ? "ig-ig-bubble ig-ig-bubble--pulse" : "ig-ig-bubble"}>
                  <p className="ig-ig-bubble__text">{renderedDm}</p>
                  {props.buttons.length > 0 && (
                    <div className="ig-ig-btn-stack">
                      {props.buttons.map((btn) => (
                        <span key={btn.id} className="ig-ig-btn ig-ig-btn--primary">
                          {btn.title}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {props.followUpEnabled && (
                  <>
                    <div className="ig-ig-time-divider">
                      {props.followUpDelayMinutes} {w.phone.laterSuffix}
                    </div>
                    <div className="ig-ig-bubble">
                      <p className="ig-ig-bubble__text">
                        {formatDmText(props.followUpMessage || w.editor.defaultFollowUpMessage, false)}
                      </p>
                    </div>
                  </>
                )}
              </div>

              <div className="ig-ig-dm-composer">
                <span>{w.phone.messagePlaceholder}</span>
              </div>
            </div>
          )}
        </div>

        <div className="ig-phone-homebar" aria-hidden="true" />
      </div>

      {/* Bottom 3-tab preview selector */}
      <div className="ig-phone-tabs">
        <button
          type="button"
          className="ig-phone-tab"
          aria-pressed={props.tab === "post"}
          data-active={props.tab === "post" || undefined}
          onClick={() => props.onTabChange("post")}
        >
          {w.phone.tabs.post}
        </button>
        <button
          type="button"
          className="ig-phone-tab"
          aria-pressed={props.tab === "comments"}
          data-active={props.tab === "comments" || undefined}
          onClick={() => props.onTabChange("comments")}
        >
          {w.phone.tabs.comments}
        </button>
        <button
          type="button"
          className="ig-phone-tab"
          aria-pressed={props.tab === "dm"}
          data-active={props.tab === "dm" || undefined}
          onClick={() => props.onTabChange("dm")}
        >
          {w.phone.tabs.dm}
        </button>
      </div>
    </div>
  );
}
