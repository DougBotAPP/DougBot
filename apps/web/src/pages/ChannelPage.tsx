// Not compiled by React Compiler: views here read the live store and refs while rendering (the rows'
// memoization is written by hand).
"use no memo";

import type {
  Agent,
  AgentQuestion,
  Approval,
  Channel,
  DirectMessage,
  HeldPlace,
  Member,
  MemoryUpdate,
  MessageMedia,
  Message as MessageType,
  ReactionCount,
  ReplyRef,
  RunConsultation,
  ScreenKind,
  SecretRequest,
  ThreadInfo,
  WorkView,
} from "@dougbot/client";
import {
  ApiError,
  agentStateOfRun,
  type BrainEffortSetting,
  browserHandoffOf,
  browserTrailOf,
  type ConnectionStatus,
  consultsIn,
  desktopTrailOf,
  fileCommentOf,
  fileConversationOf,
  heldRowsIn,
  heldRunsOf,
  inCurrentSession,
  inMainTimeline,
  isQuiet,
  isScreenTool,
  keys,
  type LiveRun,
  lateRepliesIn,
  MESSAGES_PAGE,
  messageLiveRef,
  type OlderPages,
  OPEN_THREAD,
  QUIET_AFTER_MS,
  runsInChannel,
  type StreamsState,
  sendHelpers,
  typingAgent,
  typingIn,
  useAddChannelMember,
  useAgentSkills,
  useAiStatus,
  useApproval,
  useApprovals,
  useBlockedPeople,
  useCachedMessages,
  useCardApprovals,
  useChannelCategories,
  useChannelMembers,
  useChannels,
  useChannelThreads,
  useCompactConversation,
  useConsultations,
  useCreateMission,
  useDmReads,
  useDms,
  useFollowUps,
  useHeldPlaces,
  useHiddenApprovals,
  useJoinChannel,
  useMarkChannelRead,
  useMarkThreadRead,
  useMessages,
  useMissionControl,
  useModels,
  useOlderPages,
  usePlaceChannel,
  usePostMessage,
  useReactions,
  useRoster,
  useSendVoice,
  useSessions,
  useSetChannelIcon,
  useSetRonda,
  useSettings,
  useStartSession,
  usesBrowser,
  useTaskManager,
  useThreadActivity,
  useThreadInfo,
  useThreadMessages,
  useThreadMission,
  useThreadRange,
  useUpdateChannel,
  useWaiting,
  useWaitingOnMe,
  useWikiTree,
  type WaitingItem,
} from "@dougbot/client";
import { actionCardOf } from "@dougbot/client/lib/action-cards";
import {
  barConsultTime,
  barElapsed,
  barEntries,
  bothAtIt,
  consultDetails,
  entriesOffScreen,
  lineStep,
  someoneTypes,
  waitsForWords,
} from "@dougbot/client/lib/activity";
import type { AgentTab } from "@dougbot/client/lib/agent-edit";
import { foldTalk, TALK_LINE_CHARS, talksToAgent } from "@dougbot/client/lib/agent-talk";
import { returnsHere } from "@dougbot/client/lib/agent-work";
import { answerCardsOf, answerSourcesOf } from "@dougbot/client/lib/answers";
import { looksLikeApiKey } from "@dougbot/client/lib/api-key-text";
import { approvalCardItems, asOfNow, cardDeadline } from "@dougbot/client/lib/approval-card";
import { artifactRefs } from "@dougbot/client/lib/artifacts";
import { canTalk, managesAgent, seesDetails, unavailableNotice } from "@dougbot/client/lib/audience";
import { viewSpeedFits } from "@dougbot/client/lib/brain-advanced";
import { accessInput, accessOf, accessValid, type ChannelAccess } from "@dougbot/client/lib/channel-access";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { channelRefsOf } from "@dougbot/client/lib/channel-refs";
import {
  entersWithMotion,
  isScrollUpKey,
  messageUsage,
  NEAR_BOTTOM_PX,
  type RunPosition,
  runPosition,
  screenAboveEnd,
  usageLine,
} from "@dougbot/client/lib/chat";
import { firstUnreadId, opensAtLastRead, unreadThreadRootId } from "@dougbot/client/lib/chat-look";
import { choiceReplyLine } from "@dougbot/client/lib/choices";
import { draftKeyOf } from "@dougbot/client/lib/composer-drafts";
import { type ConsultPairItem, consultsForLine, type RelayedAnswer } from "@dougbot/client/lib/consult-group";
import { consultationsOf } from "@dougbot/client/lib/consultations";
import type { ContextLimit } from "@dougbot/client/lib/context-limits";
import { deviceWaitOf } from "@dougbot/client/lib/devices";
import { dmOfChannel } from "@dougbot/client/lib/dm-tabs";
import { clearDraft, draftJoins, onDraftFor, peekDraft } from "@dougbot/client/lib/drafts";
import { ErrorBoundary } from "@dougbot/client/lib/error-boundary";
import {
  errorCode,
  errorText,
  filesTextOnlyOf,
  restrictionLine,
  runErrorText,
  runErrorWords,
  runFailureLine,
  sendFailureText,
  sendNeedsEdit,
} from "@dougbot/client/lib/errors";
import { everyoneWord, isEveryoneMention, mentionsReader, offersEveryone } from "@dougbot/client/lib/everyone";
import { openPickOf } from "@dougbot/client/lib/file-pick";
import { droppedLink, fileIcon, fitsUpload, MAX_UPLOAD_MB, previewKind } from "@dougbot/client/lib/files";
import { forgottenAttachment } from "@dougbot/client/lib/forgotten-attachment";
import { dayLabel, formatClock, formatFullDate, formatTime } from "@dougbot/client/lib/format";
import { googleFileLinkOf, openGoogleFileOf } from "@dougbot/client/lib/google-docs-links";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { handoffOf } from "@dougbot/client/lib/handoff";
import { useHeldWhile } from "@dougbot/client/lib/hold";
import { handedTasksOf, issueTakenOf, issueWorkOf, taskConversationOf } from "@dougbot/client/lib/issues";
import {
  conversationWorks,
  workAnchorBody,
  workContinuable,
  workDuration,
  workIsOver,
} from "@dougbot/client/lib/long-work";
import { messageToolOff, supersededBrainNotices } from "@dougbot/client/lib/machine-outages";
import { hasWideBlock } from "@dougbot/client/lib/markdown";
import { isMediaAfterReply, isMediaAlone, messageMediaOf, quoteText } from "@dougbot/client/lib/media";
import { serverBody } from "@dougbot/client/lib/message-body";
import { joinDrafts, tooLongToSend } from "@dougbot/client/lib/message-length";
import {
  groupAutoApproved,
  isOpenMission,
  missionCommandOf,
  missionLinkOf,
  missionPlanChangeOf,
  missionPlanOf,
  missionReportOf,
  missionSetupOf,
  missionSuggestionOf,
  parseMissionCommand,
  taskNoticeOf,
} from "@dougbot/client/lib/missions";
import { aiStateOf, noAiCardOf } from "@dougbot/client/lib/no-ai";
import { isTalkerReply, noticeOf, routineReportText, talkerWaited } from "@dougbot/client/lib/notices";
import { messageAlertRef } from "@dougbot/client/lib/notifications";
import { brainUnavailableOf, isOfflineNotice } from "@dougbot/client/lib/outages";
import { pageRefOf } from "@dougbot/client/lib/page-ref";
import { can, leavesChannel, makesAgents, managesChannel, setsAutoReply } from "@dougbot/client/lib/permissions";
import { modelStandInText } from "@dougbot/client/lib/plan-usage";
import { printCandidate } from "@dougbot/client/lib/print-privacy";
import { calmProofOf, proofOf } from "@dougbot/client/lib/proof";
import { retryWords } from "@dougbot/client/lib/provider-retry";
import { reachHandoffs, reachOf } from "@dougbot/client/lib/reach";
import { localMeta, replyOf } from "@dougbot/client/lib/reply";
import {
  liveLook,
  replyCardDone,
  replyDurationMs,
  replyLineText,
  replyLook,
  replyShowsFiles,
  replySteps,
  silentWorkAnchor,
} from "@dougbot/client/lib/reply-details";
import { reviewDecisionOf } from "@dougbot/client/lib/review-decision";
import { editing, useRewriteFrame, useRewriteRows } from "@dougbot/client/lib/rewrite";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import {
  isReminderMessage,
  reminderBody,
  reportWords,
  routineReplyOf,
  routineReportOf,
} from "@dougbot/client/lib/routines";
import { picksForMe, replyAloneKey } from "@dougbot/client/lib/routing";
import { planPosition } from "@dougbot/client/lib/run-plan";
import { fromBlocked } from "@dougbot/client/lib/safety";
import { fileDigest, groupUploads, reuseOrUpload, type SameUploadRef } from "@dougbot/client/lib/same-upload";
import { screenRefOf } from "@dougbot/client/lib/screen-ref";
import { ConversationSeat } from "@dougbot/client/lib/seat-context";
import { seenMessageId } from "@dougbot/client/lib/seen";
import { FIRST_SESSION_KEY, sessionRootKey } from "@dougbot/client/lib/session-tabs";
import { shortRole, shownName } from "@dougbot/client/lib/shown-name";
import { calmChat, simpleScreens } from "@dougbot/client/lib/simple-mode";
import { COMPOSER_SLASH_COMMANDS, parseChatCommand, type SlashCommandId } from "@dougbot/client/lib/slash-commands";
import { hiddenCount, tasksOf, todayStart } from "@dougbot/client/lib/task-manager";
import { teamChecksOf } from "@dougbot/client/lib/team-checks";
import {
  closedByItself,
  contextMarks,
  hiddenByThreads,
  rangeCandidates,
  threadStartOf,
} from "@dougbot/client/lib/threads";
import { buildTimeline, lastPostedId, mergeTimeline, type TimelineItem } from "@dougbot/client/lib/timeline";
import { usageWaitOf } from "@dougbot/client/lib/usage-pause";
import { usePrintQueue } from "@dougbot/client/lib/use-print-review";
import { appAuthor, appVia, fromWhatsApp } from "@dougbot/client/lib/via";
import { listedText, voiceOf } from "@dougbot/client/lib/voice";
import { waitingAway, waitingNotification } from "@dougbot/client/lib/waiting";
import {
  barStep,
  makingMedia,
  STEP_WORDS_AFTER_MS,
  showsActivity,
  splitCanceled,
  statusReplyTime,
  toolCalls,
  toolItemsLive,
  waitStep,
} from "@dougbot/client/lib/work";
import {
  AffixInput,
  type AgentColor,
  AnswerSources,
  AppMark,
  Avatar,
  Button,
  Composer,
  type ComposerCommand,
  type ComposerFormatLabels,
  type ComposerVoice,
  cx,
  DayDivider,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogSearchList,
  DougWalker,
  EmptyState,
  EventPillAction,
  Field,
  FORMAT_KINDS,
  type FormatKind,
  focusAtEnd,
  Icon,
  type IconName,
  Input,
  isIdHandle,
  Locked,
  Mention,
  Menu,
  MenuItem,
  MenuRadioGroup,
  MenuSeparator,
  Message,
  MessageLookContext,
  MessageText,
  mayTakeFocus,
  OPEN_LAYER,
  PixelSpinner,
  SavedNote,
  Spinner,
  type VoiceTake,
} from "@dougbot/ui";
import { answerRefs, withoutStrayDirectives } from "@dougbot/ui/answer/cards";
import { onSight, sight } from "@dougbot/ui/boot";
import { clipWhole } from "@dougbot/ui/clip";
import { plainLine } from "@dougbot/ui/markdown";
import { insertQuotes, quotesIn, removeQuote, withoutQuotes } from "@dougbot/ui/quote";
import type { VoiceFix } from "@dougbot/ui/voice-facts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  Children,
  type ComponentProps,
  createContext,
  type Dispatch,
  type DragEvent,
  Fragment,
  lazy,
  memo,
  type ReactElement,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  Suspense,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { Trans, useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useAttachRecall } from "@/chat/AttachRecall";
import { anchorShift, anchorsScroll, type RowResize } from "@/chat/anchor";
import { tokenizeBody } from "@/chat/body";
import { ChannelSkeleton } from "@/chat/ChannelSkeleton";
import { ChatMedia } from "@/chat/ChatMedia";
import { ChatVoice } from "@/chat/ChatVoice";
import { ClippedBody } from "@/chat/ClippedBody";
import { CaptionCombine, RevisionDetails, StandingOffer } from "@/chat/CopyCraft";
import { FactSource } from "@/chat/FactSource";
import { ForgottenAttachment } from "@/chat/ForgottenAttachment";
import { GenerationsInReply } from "@/chat/GenerationsInReply";
import { GoogleDocCards, GoogleFileOpenBar, GoogleFileRefLine } from "@/chat/GoogleDocCards";
import { LongDraftNotice } from "@/chat/LongDraftNotice";
import { useConversationLook } from "@/chat/look";
import { MessageBody } from "@/chat/MessageBody";
import { useBrowserOffline } from "@/chat/offline";
import { onScreen } from "@/chat/on-screen";
import { OpenPickContext, PickedFiles } from "@/chat/PickedFiles";
import { QuoteSelection } from "@/chat/QuoteSelection";
import { ownLanding, readingLanding } from "@/chat/reading";
// Doug: the text a failed run copies.
import { failedRunDetails } from "@/chat/run-details";
import {
  blockRowByRun,
  nextSlots,
  type RunSlot,
  rowShows,
  SLOT_HOLD_MS,
  sameSlots,
  waitingLast,
} from "@/chat/run-slots";
import { runStepWords } from "@/chat/run-step";
import { useSendChecks } from "@/chat/SendChecks";
import { windowOverflows, windowStart } from "@/chat/timeline-window";
import { dividerIsFar, earlierKey, firstNewKey, landedKey, pillParts, unseenOf } from "@/chat/unseen";
import { VoiceReview } from "@/chat/VoiceReview";
import { YouTubeCards } from "@/chat/YouTubeCards";
import { AskAdminButton } from "@/components/AdminAsk";
import { AgentActionReceipts } from "@/components/AgentActions";
import { ActorAvatar, AgentAvatar, PersonAvatar } from "@/components/AgentAvatar";
import { AskDock } from "@/components/AskDock";
import { AgentPanelContext, AgentPanelShownContext, useOpenAgentPanel } from "@/components/agent-panel-context";
import { objectUrls } from "@/components/artifacts/object-urls";
import { BlockedFold, useBlockedFold } from "@/components/BlockedFold";
import { BrowserCardStackProvider, createBrowserCardStack } from "@/components/browser/card-stack";
import { useHeldTakeover } from "@/components/browser/held-takeover";
import { requestBrowserCard } from "@/components/browser/open";
import { ChannelHeader } from "@/components/ChannelHeader";
import { ChannelPinnedBar } from "@/components/ChannelPins";
import {
  AppAuthorTags,
  AppViaTag,
  HandoffLine,
  NoticeLine,
  RoutineReport,
  RoutineTag,
  SpeedFallbackLine,
  StopPill,
  StopsProvider,
  stopsOf,
  UnshownLine,
  useStopMovedOn,
  useStopNotice,
} from "@/components/ChatNotices";
import { PendingAttachments } from "@/components/ComposerAttachments";
import {
  ConsultAnswerLine,
  type ConsultGroups,
  ConsultGroupsProvider,
  ConsultHelpingTag,
  ConsultPairRow,
  LiveConsultTree,
  RelayQuote,
  useConsultGroups,
  useReplyConsults,
} from "@/components/ConsultGroup";
import { LateReplyLine, SessionStartLine } from "@/components/ConversationPill";
import { CorrectionAsk } from "@/components/CorrectionAsk";
import { type ChannelActions, ChannelActionsContext, useChannelActions } from "@/components/channel-actions";
import { CHANNEL_NAME, toChannelName } from "@/components/channel-name-utils";
import { useAgentsMachineId } from "@/components/computer/agent-machine";
import { DatePill, type DatePillHandle } from "@/components/DatePill";
import { MenuEntries } from "@/components/DesktopMenus";
import { useArchiveChannelWithUndo } from "@/components/entity-menus";
import { FeedbackOfferRow } from "@/components/FeedbackOffer";
import {
  type DocTab,
  GoogleDocPanelContext,
  type GoogleFileTarget,
  MOST_TABS,
  panelKeyOf,
  useGoogleDocPanel,
} from "@/components/google-doc/google-doc-panel";
import { HiddenInstructionsLine } from "@/components/HiddenInstructionsLine";
import { HouseAwayLine } from "@/components/HouseAwayLine";
import { MessageInitiative } from "@/components/InitiativeActions";
import { InPlaceProvider } from "@/components/InPlace";
import { HandedTaskChips, IssueTakenLine, IssueWorkCard } from "@/components/IssueWork";
import { ArrivalCard, useArrival } from "@/components/invite/Arrival";
import { useInviteDialog } from "@/components/invite/InviteDialog";
import { InviteOfferRow, useInviteOffer } from "@/components/invite/InviteOffer";
import { useLeaveChannelWithUndo } from "@/components/LeaveChannelDialog";
import { useUploadFailed } from "@/components/Limits";
import { LiveCodeToggle } from "@/components/LiveCode";
import { LoadingConversation } from "@/components/LoadingPrimitives";
import { FileCommentMark, LiveQuoteBar, LiveRefLine } from "@/components/live/TalkBits";
import { useFileTalk } from "@/components/live/talk";
import { useMediaTabs } from "@/components/MediaPicker";
import { MemberPickerRows, memberOf, type PickKey, useMemberRows } from "@/components/MemberPicker";
import {
  MemoryReviewNotice,
  memoryReviewNoticeOf,
  SkillSuggestionCard,
  skillSuggestionOf,
} from "@/components/MemoryReviewChat";
import { ReplyButton, useMessageMenu } from "@/components/MessageMore";
import { MessageReceipts, SeenMark } from "@/components/MessageReceipts";
import { MissionPanelProvider, useNow } from "@/components/missions/mission-panel";
import { COMPACT_QUERY, useMediaQuery } from "@/components/NavDrawer";
import { useNotificationOpener } from "@/components/NotificationOpen";
import { useNewAgent } from "@/components/new-agent/NewAgentDialog";
import { OpensAgent } from "@/components/OpensAgent";
import { useOrg } from "@/components/org-context";
import { PageBar, PageRefLine, ScreenRefLine } from "@/components/PageBits";
import { AuthorStatus } from "@/components/Presence";
import { PrintReview } from "@/components/PrintReview";
import { ChannelPhoto } from "@/components/ProfilePhotoView";
import { ProfileTrigger } from "@/components/ProfileTrigger";
import { ProofLine } from "@/components/ProofLine";
import { MessageReactions, reactionOf, useMessageReactions } from "@/components/Reactions";
import { ReplyCard, ReplyCardAction, ReplyLine } from "@/components/ReplyCard";
import {
  type AskRegistry,
  AskRegistryProvider,
  askOf,
  createAskRegistry,
  type PendingAsk,
  ProposalDialog,
  RequestHeadContext,
  sameAsk,
  showRequest,
  useExpired,
  usePendingAsks,
  WaitMark,
} from "@/components/RequestCard";
import { RetryRunActions } from "@/components/RetryRun";
import { ReturnLine } from "@/components/ReturnLine";
import { AlertRefLine } from "@/components/RoutineAlertCard";
import { SidePanel } from "@/components/SidePanel";
import { ActivitySky, ChannelWelcome, chartColorOf, colorOf } from "@/components/Sky";
import type { SlashEphemeralState } from "@/components/SlashCommandCard";
import {
  ComposerStopContext,
  isStoppable,
  useContinueRun,
  useStopRun,
  useWasContinued,
  WorkStopAllowedContext,
  WorkStripStopContext,
} from "@/components/StopRun";
import { StrategyCards } from "@/components/StrategyCards";
import { SeenMessagesContext } from "@/components/seen-messages-context";
import { ToLatest } from "@/components/ToLatest";
import { AgentTasksContext } from "@/components/tasks/agent-tasks-context";
import { lineName } from "@/components/tasks/line-name";
import { ChannelThreadsPanel, type ThreadsPanelFilter } from "@/components/threads/ChannelThreadsPanel";
import { RangeBar, RangeRows, useRangeAdjust } from "@/components/threads/RangeSelect";
import {
  ArchivedThreadsNote,
  ChannelThreadsContext,
  ChannelThreadsPanelContext,
  type ChannelThreadsPanelControl,
  type ChannelThreadsView,
  ClosedThreadLine,
  ThreadReplyingLine,
  ThreadReplyingProvider,
  ThreadReplyLine,
  ThreadStartLine,
  useChannelThreadsView,
} from "@/components/threads/ThreadLines";
import { ComposerUsage } from "@/components/UsageLine";
import { useNoAiAutoOpen } from "@/components/useNoAiAutoOpen";
import { PushAskContext, PushAskInline, usePushAsk } from "@/components/WebPush";
import { useWikiLinkRenderer } from "@/components/WikiLinks";
import {
  BarAlsoTyping,
  BarPhrase,
  BarStep,
  CalmTyping,
  ConsultClock,
  LiveReasoningText,
  TypingMark,
  WorkingStack,
} from "@/components/WorkingLine";
import { WhatsAppMark } from "@/components/whatsapp/WhatsAppMark";
import { requestHeaderSearch } from "@/hooks/header-search-context";
import { useChannelSearch } from "@/hooks/useChannelSearch";
import { readDraftAttachments, useComposerDraft, writeDraftAttachments } from "@/hooks/useComposerDraft";
import type { PendingFile } from "@/hooks/useComposerFiles";
import { useDictation } from "@/hooks/useDictation";
import { useDirectory } from "@/hooks/useDirectory";
import { frontDmTab } from "@/hooks/useDmTabs";
import { useDockPanels } from "@/hooks/useDockPanels";
import { matchesNow, TOUCH } from "@/hooks/useMatchMedia";
import { useDmSidebar, useMembersColumn } from "@/hooks/useMembersColumn";
import { useMentionSearch } from "@/hooks/useMentionSearch";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { useAgentLines } from "@/hooks/usePresence";
import { useRightHandLook } from "@/hooks/useRightHandLook";
import { useVoiceNotice } from "@/hooks/useVoiceNotice";
import { useHeaderSearch } from "@/hooks/useWorkspaceSearch";
import { TYPED_VALUES } from "@/i18n";
import { afterBoot, useQuietAfter } from "@/lib/after-boot";
import { onAgentPanel, takeAgentPanel } from "@/lib/agent-panel-ask";
import { dropPendingAnnotatedPage, usePendingAnnotatedPage } from "@/lib/annotations";
import { takeTypeAhead } from "@/lib/arrival-typing";
import { onChannelDetails, takeChannelDetails } from "@/lib/channel-details";
import { contextMenusOn, copyText, keepsSystemMenu, selectingIn } from "@/lib/context-menu";
import { useDocumentTitle } from "@/lib/desktop";
import { dropBesidePage, inExtension, useExtensionPage } from "@/lib/extension";
import { holdOnScreen } from "@/lib/island";
import { composes, typingInField } from "@/lib/keys";
import { lookOf } from "@/lib/look";
import { type AgentPanelPlace, agentPanelSearch, threadSearch, useAgentPanel, useThreadPanel } from "@/lib/open-param";
import { reportPainted } from "@/lib/perf";
import { useToast } from "@/lib/toast";
import { voiceLabels } from "@/lib/voice-labels";
import { CallButton } from "@/live-voice/LiveVoice";
import {
  reconcileChannelRuns,
  useChannelRealtime,
  useConnectionStatus,
  useDismissRun,
  useLiveRun,
  useLiveSlice,
  useLiveStore,
  usePrewarmHint,
  useStreamsStructural,
  useTypingSender,
} from "@/realtime/context";

const LazyThreadPage = lazy(() => import("./ThreadPage").then((m) => ({ default: m.ThreadPage })));
const LazyActionCard = lazy(() => import("@/components/ActionCard").then((m) => ({ default: m.ActionCard })));
const LazyAgentPanel = lazy(() => import("@/components/AgentPanel").then((m) => ({ default: m.AgentPanel })));
const LazyAgentSidebar = lazy(() =>
  import("@/components/agents/AgentSidebar").then((m) => ({ default: m.AgentSidebar })),
);
const LazyAgentTasksPanel = lazy(() =>
  import("@/components/tasks/AgentTasksPanel").then((m) => ({ default: m.AgentTasksPanel })),
);
const LazyGoogleDocTabs = lazy(() =>
  import("@/components/google-doc/GoogleDocPanel").then((m) => ({ default: m.GoogleDocTabs })),
);
const LazyMembersColumn = lazy(() =>
  import("@/components/members/MembersColumn").then((m) => ({ default: m.MembersColumn })),
);
const LazyMembersSheet = lazy(() =>
  import("@/components/members/MembersColumn").then((m) => ({ default: m.MembersSheet })),
);
const LazySearchResultsPanel = lazy(() =>
  import("@/components/search/SearchResultsPanel").then((m) => ({ default: m.SearchResultsPanel })),
);
const LazyConsultationDialog = lazy(() =>
  import("@/components/ConsultationDialog").then((m) => ({ default: m.ConsultationDialog })),
);
const LazyDeleteChannelDialog = lazy(() =>
  import("@/components/DeleteChannelDialog").then((m) => ({ default: m.DeleteChannelDialog })),
);
const LazyNewMissionDialog = lazy(() =>
  import("@/components/missions/MissionDialogs").then((m) => ({ default: m.NewMissionDialog })),
);
const LazySaveRunSkillDialog = lazy(() =>
  import("@/components/SaveRunSkillDialog").then((m) => ({ default: m.SaveRunSkillDialog })),
);
const LazyChannelIconDialog = lazy(() =>
  import("@/components/ProfilePhoto").then((m) => ({ default: m.ChannelIconDialog })),
);
const LazyKeyGuardDialog = lazy(() => import("@/components/NoAi").then((m) => ({ default: m.KeyGuardDialog })));
const LazyChannelAccessChoice = lazy(() =>
  import("@/components/NewChannelDialog").then((m) => ({ default: m.ChannelAccessChoice })),
);
const LazyCategorySelect = lazy(() =>
  import("@/components/ChannelCategoryDialogs").then((m) => ({ default: m.CategorySelect })),
);
const LazyChannelPermissions = lazy(() =>
  import("@/components/ChannelPermissions").then((m) => ({ default: m.ChannelPermissions })),
);
const LazyChannelPoliciesFields = lazy(() =>
  import("@/components/ChannelPoliciesFields").then((m) => ({ default: m.ChannelPoliciesFields })),
);
const LazyModelStandInLine = lazy(() =>
  import("@/components/ai/ModelStandInLine").then((m) => ({ default: m.ModelStandInLine })),
);
const loadMediaMaking = () => import("@/components/artifacts/MediaMaking");
const LazyMediaMaking = lazy(() => loadMediaMaking().then((m) => ({ default: m.MediaMaking })));
const LazyBrowserTrailCard = lazy(() =>
  import("@/components/browser/BrowserTrailCard").then((m) => ({ default: m.BrowserTrailCard })),
);
const LazyInlineProposal = lazy(() => import("@/components/ChatCards").then((m) => ({ default: m.InlineProposal })));
const LazyMemoryChangeCard = lazy(() =>
  import("@/components/ChatCards").then((m) => ({ default: m.MemoryChangeCard })),
);
const LazyQuestionCard = lazy(() => import("@/components/ChatCards").then((m) => ({ default: m.QuestionCard })));
const LazySecretCard = lazy(() => import("@/components/ChatCards").then((m) => ({ default: m.SecretCard })));
const LazyDeviceWaitCard = lazy(() =>
  import("@/components/devices/DeviceWaitCard").then((m) => ({ default: m.DeviceWaitCard })),
);
const LazyMissionDecisionCard = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.MissionDecisionCard })),
);
const LazyMissionDeliveryCard = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.MissionDeliveryCard })),
);
const LazySlashCommandCard = lazy(() =>
  import("@/components/SlashCommandCard").then((m) => ({ default: m.SlashCommandCard })),
);
const LazyChangeAiDialog = lazy(() =>
  import("@/components/ai/ChangeAiDialog").then((m) => ({ default: m.ChangeAiDialog })),
);
const LazyMissionEphemeral = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.MissionEphemeral })),
);
const LazyMissionLinkCard = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.MissionLinkCard })),
);
const LazyMissionPlanCard = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.MissionPlanCard })),
);
const LazyMissionReviewCard = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.MissionReviewCard })),
);
const LazyMissionSetupCard = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.MissionSetupCard })),
);
const LazyAutoApprovedLine = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.AutoApprovedLine })),
);
const LazyMissionPlanChangeLine = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.MissionPlanChangeLine })),
);
const LazyMissionReportExtras = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.MissionReportExtras })),
);
const LazyMissionStartLink = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.MissionStartLink })),
);
const LazyMissionSuggestionBar = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.MissionSuggestionBar })),
);
const LazyTaskNoticeLine = lazy(() =>
  import("@/components/missions/MissionCards").then((m) => ({ default: m.TaskNoticeLine })),
);
const LazyApprovalAsk = lazy(() => import("@/components/ApprovalAsk").then((m) => ({ default: m.ApprovalAsk })));
const LazyApprovalGroupAsk = lazy(() =>
  import("@/components/ApprovalAsk").then((m) => ({ default: m.ApprovalGroupAsk })),
);
const LazyAwayPill = lazy(() => import("@/components/MachineOutages").then((m) => ({ default: m.AwayPill })));
const LazyWaitingCard = lazy(() => import("@/components/MachineOutages").then((m) => ({ default: m.WaitingCard })));
const LazyUsageWaitCancel = lazy(() =>
  import("@/components/UsagePauseCard").then((m) => ({ default: m.UsageWaitCancel })),
);
const LazyUsageWaitClosed = lazy(() =>
  import("@/components/UsagePauseCard").then((m) => ({ default: m.UsageWaitClosed })),
);
const LazyMissionCommandCard = lazy(() =>
  import("@/components/missions/MissionCommandCard").then((m) => ({ default: m.MissionCommandCard })),
);
const LazyFailedRunFix = lazy(() => import("@/components/NoAi").then((m) => ({ default: m.FailedRunFix })));
const LazyNoAiBanner = lazy(() => import("@/components/NoAi").then((m) => ({ default: m.NoAiBanner })));
const LazyNoAiCard = lazy(() => import("@/components/NoAi").then((m) => ({ default: m.NoAiCard })));
const LazyReachLines = lazy(() => import("@/components/ReachLines").then((m) => ({ default: m.ReachLines })));
const LazyRoutineReportCard = lazy(() =>
  import("@/components/RoutineReportCard").then((m) => ({ default: m.RoutineReportCard })),
);
const LazyReplyChips = lazy(() => import("@/components/TeamPlan").then((m) => ({ default: m.ReplyChips })));
const LazyLiveTools = lazy(() => import("@/components/ToolCalls").then((m) => ({ default: m.LiveTools })));
const LazySavedTools = lazy(() => import("@/components/ToolCalls").then((m) => ({ default: m.SavedTools })));
const LazyHeldBrowserCard = lazy(() =>
  import("@/components/browser/BrowserCard").then((m) => ({ default: m.HeldBrowserCard })),
);
const LazyRunBrowserCard = lazy(() =>
  import("@/components/browser/BrowserCard").then((m) => ({ default: m.RunBrowserCard })),
);
const LazyBrowserHandoffCard = lazy(() =>
  import("@/components/browser/BrowserHandoffCard").then((m) => ({ default: m.BrowserHandoffCard })),
);
const LazyActiveWorkStrip = lazy(() =>
  import("@/components/BackgroundWork").then((m) => ({ default: m.ActiveWorkStrip })),
);
const LazyMessageWorkLine = lazy(() =>
  import("@/components/BackgroundWork").then((m) => ({ default: m.MessageWorkLine })),
);
const LazyQueueWaitTurns = lazy(() =>
  import("@/components/ComputerQueue").then((m) => ({ default: m.QueueWaitTurns })),
);
const LazyWaitToolOffAction = lazy(() =>
  import("@/components/devices/ToolOneClick").then((m) => ({ default: m.WaitToolOffAction })),
);
const LazyTeamChecks = lazy(() => import("@/components/TeamChecks").then((m) => ({ default: m.TeamChecks })));
const LazyReviewCards = lazy(() =>
  import("@/components/video-review/ReviewCards").then((m) => ({ default: m.ReviewCards })),
);
const LazyReviewDecisionHead = lazy(() =>
  import("@/components/video-review/ReviewDecision").then((m) => ({ default: m.ReviewDecisionHead })),
);
const LazyErrorState = lazy(() => import("@/components/Loading").then((m) => ({ default: m.ErrorState })));
const LazyRunPeek = lazy(() => import("@/components/tasks/RunPeek").then((m) => ({ default: m.RunPeek })));
const loadReactionsPopover = () => import("@/components/ReactionsPopover");
const LazyReactionsPopover = lazy(() => loadReactionsPopover().then((m) => ({ default: m.ReactionsPopover })));

const EMPTY_STRINGS: string[] = [];

const SLASH_ICONS: Record<SlashCommandId, IconName> = {
  new: "edit",
  compact: "layers",
  autocompact: "settings",
  context: "layers",
  skill: "sparkle",
  "reload-skills": "refresh",
  fast: "bolt",
  model: "cog",
  effort: "bolt",
  mcp: "plug",
  watch: "clock",
  clear: "edit",
  side: "message",
  usage: "database",
  cost: "database",
  goal: "flag",
  bug: "alert",
};
const IMMEDIATE_SLASH = new Set<SlashCommandId>([
  "new",
  "context",
  "reload-skills",
  "model",
  "effort",
  "mcp",
  "watch",
  "clear",
  "usage",
  "cost",
  "goal",
  "bug",
]);
const AGENT_REQUIRED_SLASH = new Set<SlashCommandId>(["autocompact", "skill", "fast", "model", "effort", "watch"]);
const SESSION_REQUIRED_SLASH = new Set<SlashCommandId>(["new", "clear"]);

const conjunctionFormats = new Map<string, Intl.ListFormat>();
function conjunctionFormat(language: string): Intl.ListFormat {
  let fmt = conjunctionFormats.get(language);
  if (!fmt) {
    fmt = new Intl.ListFormat(language, { type: "conjunction" });
    conjunctionFormats.set(language, fmt);
  }
  return fmt;
}

/** Shared visibility gate (ADR 0228) backed by a single `onSight` subscriber for this module. */
const pageVisible = () => sight() !== "hidden" && (typeof document === "undefined" || !document.hidden);
const visibilitySubs = new Set<() => void>();
let visibilityListening = false;
function onPageVisibleChange(fn: () => void): () => void {
  visibilitySubs.add(fn);
  if (!visibilityListening) {
    visibilityListening = true;
    const notify = () => {
      for (const f of visibilitySubs) f();
    };
    const sync = () => {
      const current = sight();
      if (current) notify();
    };
    sync();
    onSight(() => notify());
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", notify);
  }
  return () => {
    visibilitySubs.delete(fn);
  };
}

function HeldBrowserGate({
  agentId,
  runId,
  name,
  enabled = true,
}: {
  agentId: string;
  runId: string;
  name: string;
  enabled?: boolean;
}) {
  const held = useHeldTakeover(agentId, runId, enabled);
  if (!held) return null;
  return (
    <Suspense fallback={null}>
      <LazyHeldBrowserCard agentId={agentId} runId={runId} name={name} enabled={enabled} />
    </Suspense>
  );
}

/** One clock for every "· 12 s" on screen: the block and the card above the box never differ by a second. */
const secondClock = (() => {
  let now = Date.now();
  let timer: ReturnType<typeof setInterval> | null = null;
  let offVis: (() => void) | null = null;
  const subs = new Set<() => void>();
  const tick = () => {
    now = Date.now();
    for (const f of subs) f();
  };
  const syncTimer = () => {
    if (subs.size > 0 && pageVisible()) {
      if (!timer) {
        tick();
        timer = setInterval(tick, 1000);
      }
    } else if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
  return {
    subscribe(fn: () => void) {
      subs.add(fn);
      if (!offVis) offVis = onPageVisibleChange(syncTimer);
      if (!timer && pageVisible()) {
        now = Date.now();
        timer = setInterval(tick, 1000);
      }
      return () => {
        subs.delete(fn);
        if (subs.size === 0) {
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          offVis?.();
          offVis = null;
        }
      };
    },
    get: () => now,
  };
})();
const still = () => () => {};
/** The shared clock while `active` (else it holds still). */
const useSecond = (active: boolean) => useSyncExternalStore(active ? secondClock.subscribe : still, secondClock.get);

/** Defers secondary queries until after the channel timeline settles its first paint. */
const SecondaryReadyContext = createContext(false);

/**
 * Live statuses of a run still at work on its conversation (a new message steers into it). A run held on a card
 * (an approval, a question) isn't one: a message that doesn't quote the card starts a run of its own, so its
 * "pensando…" shows at once (docs/adr/doug-0152-task-scoped-cards.md).
 */
const WORKING: ReadonlySet<string> = new Set(["thinking", "queued", "running"]);

/** The sidebar of a DM with an agent, as its header's toggle reads it. */
export interface DmSideControl {
  open: boolean;
  /** It sits beside the chat (not over it, not given up to a thread or the agent's page). */
  docked: boolean;
  toggle: () => void;
}

/** Header and empty state of a channel, or of a DM (same layout). */
export interface ChannelChrome {
  newTab?: (initial?: string) => Promise<void>;
  takeInitial?: (id: string) => string | undefined;
  /** A page's own header; a function gets the header search's way into its results and the sidebar (a DM's). */
  header?: ReactNode | ((h: { onSearch: () => void; side: DmSideControl | null; searching: boolean }) => ReactNode);
  emptyText?: string;
  /** Composer label/placeholder target, e.g. "Ada" instead of "#eng". */
  composerTarget?: string;
  /**
   * A direct message, known from its address: who it is with (`dmAgentId`, `dmPersonId`) comes with the directory, which
   * may land after the messages. Opened as a group until then, it landed on the person's own last message and stayed
   * there, away from its end.
   */
  dm?: boolean;
  /** The right hand’s quick guide, below the header and clear of any docked panel. */
  guide?: ReactNode;
  /** A DM with this agent: it answers every message (optimistic "pensando…" is allowed). */
  dmAgentId?: string;
  /** A DM with this person: their face on my latest message once they read it. */
  dmPersonId?: string;
  /** My roles don't let me talk to agents: the composer is off and says so. */
  locked?: string;
  /** Empty conversation: "Diga oi para o Theo". */
  emptyTitle?: string;
  /** Above the messages (a thread's origin and context block). */
  top?: ReactNode;
  /**
   * Always at the conversation's top, in place of its empty state and of the no-AI banner (the right hand's greeting
   * and first cards, ADR 0137, which say it themselves).
   */
  intro?: ReactNode;
  /** Setup checklists wait until initial messages finish loading so they never flash over history while switching. */
  introAfterLoad?: boolean;
  /** The composer's label and placeholder ("Responder na thread"). */
  composerLabel?: string;
  /** The words in the empty field, where they aren't the channel's own (a thread in a DM, a task or a file). */
  composerPlaceholder?: string;
  /** In place of the composer (an archived thread's read-only note). */
  composerReplacement?: ReactNode;
  /** Under the composer (a mission someone only reads: "para pedir algo, peça para participar"). */
  composerNote?: ReactNode;
  /** A thread in the panel beside its channel: a section, not the page's main. */
  panel?: boolean;
  /** A thread view where a person's reply makes it a "Responder" thread (`openThread` on the post). */
  openThread?: boolean;
  /**
   * A task's conversation (ADR 0145): "@" offers the whole workspace as one list (an agent that sees the task joins
   * it when mentioned), and the root, which stands for the task, isn't drawn.
   */
  task?: boolean;
}

const sameActivityRun = (a: LiveRun, b: LiveRun) =>
  a === b ||
  (a.runId === b.runId &&
    a.status === b.status &&
    a.agentId === b.agentId &&
    a.threadId === b.threadId &&
    a.startedAt === b.startedAt &&
    a.workingSince === b.workingSince &&
    a.provisional === b.provisional &&
    a.tool === b.tool &&
    a.connector === b.connector &&
    a.service === b.service &&
    a.serviceIcon === b.serviceIcon &&
    a.toolDetail === b.toolDetail &&
    a.step === b.step &&
    a.stopping === b.stopping &&
    a.browserWait === b.browserWait &&
    a.retry === b.retry &&
    a.canceledBy === b.canceledBy &&
    a.code === b.code &&
    a.work === b.work &&
    a.output === b.output &&
    a.plan === b.plan &&
    a.steerNow === b.steerNow &&
    Boolean(a.draft?.text.trim()) === Boolean(b.draft?.text.trim()));
const sameActivityRuns = (a: LiveRun[], b: LiveRun[]) =>
  a.length === b.length && a.every((r, i) => b[i] !== undefined && sameActivityRun(r, b[i]));
const sameList = <T,>(a: T[], b: T[]) => a.length === b.length && a.every((r, i) => r === b[i]);

/** Going to a message: how many older pages to look through (the server's largest), and how long it stays lit. */
const FOCUS_MAX_PAGES = 25;
const FOCUS_PAGE = 200;
const HIGHLIGHT_MS = 2400;
/** A scroll within this long after a wheel/touch/key/pointer counts as the person's. */
const GESTURE_MS = 1500;
/**
 * Scrolled up but idle this long (no wheel/touch/key/pointer on the list), or away from the window:
 * a new message brings the list to it instead of waiting behind the pill.
 */
const IDLE_CATCH_UP_MS = 20_000;
/** How long a conversation's rows must stand still before where it opened is final (`deciding` in the list). */
const OPEN_SETTLE_MS = 500;
/** The longest a conversation's opening place is decided again, whatever keeps loading. */
const OPEN_DECIDE_MS = 6000;
/** Older messages per scroll-up page. */
const OLDER_PAGE = 50;
/** Same limit as the server (`MAX_MESSAGE_ATTACHMENTS`). */
const MAX_ATTACHMENTS = 10;

/** The person's own rows, in either look (`Message`: a bubble's class, the compact row's mark). */
const OWN_ROW = ".ac-msg--own, [data-own]";

/**
 * Where the person's last run of their own rows starts (its "Você" line), in the list's content coordinates; null when
 * they wrote nothing here or nothing drawn has a size.
 */
function ownRunTop(scroller: HTMLElement) {
  let row = [...scroller.querySelectorAll<HTMLElement>(OWN_ROW)].at(-1);
  if (!row || row.offsetHeight === 0) return null;
  for (let prev = row.previousElementSibling; prev instanceof HTMLElement && prev.matches(OWN_ROW); ) {
    row = prev;
    prev = row.previousElementSibling;
  }
  return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
}

/** Scrolls to a message on screen and gives it the soft highlight; false when it isn't there. */
function highlightMessage(scroller: HTMLElement | null, messageId: string) {
  const el = scroller?.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
  if (!el) return false;
  el.scrollIntoView?.({ block: "center" });
  // Rows off screen are laid out at an estimated height until drawn (`content-visibility`): once the
  // ones around it are drawn, center it again. They are drawn by the next frame's rendering, which runs
  // after its animation callbacks, so the second centering waits for a task after that frame.
  requestAnimationFrame(() => setTimeout(() => el.scrollIntoView?.({ block: "center" }), 0));
  // A soft plate that fades (CSS; static with reduced motion).
  el.classList.add("ac-msg--focus");
  setTimeout(() => el.classList.remove("ac-msg--focus"), HIGHLIGHT_MS);
  return true;
}

/** "Respondendo a Ana" on top of the composer; its × or Esc drops it. Marked so Esc goes here before the panel. */
function QuoteBar({ name, onCancel }: { name: string; onCancel: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="composer-quote" data-esc-layer="">
      <Icon name="reply" size={16} />
      <span className="composer-quote__who">{t("channel.replyingTo", { name })}</span>
      <button type="button" className="composer-reply__close" aria-label={t("channel.cancelReply")} onClick={onCancel}>
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}

/** The line above a reply: face, name and one line of what it answers; opens the original, or says it is gone. */
function QuotedMessage({ reply }: { reply: ReplyRef }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const actions = useChannelActions();
  // The directory's current name; the one saved with the quote when they are gone.
  const known =
    reply.author.type === "agent"
      ? dir.agentById.get(reply.author.id ?? "")?.name
      : dir.memberById.get(reply.author.id ?? "")?.name;
  const name = known || reply.authorName || dir.authorName(reply.author);
  // A quoted GIF or sticker has no words: its word stands for it (ADR 0091).
  const excerpt = quoteText(t, reply);
  if (reply.deleted) return <span className="msg-quote msg-quote--gone">{t("channel.quoteGone")}</span>;
  return (
    <button
      type="button"
      className="msg-quote"
      aria-label={t("channel.quoteOf", { name, excerpt })}
      onClick={() => {
        // In the channel's timeline a thread's reply isn't a row: it is in its thread. A thread view has no panel.
        if (reply.threadId && actions?.openThread) actions.openThread(reply.threadId, reply.messageId);
        else actions?.jumpTo?.(reply.messageId);
      }}
    >
      {reply.author.id && reply.author.type !== "app" ? (
        <ActorAvatar actor={{ type: reply.author.type, id: reply.author.id }} name={name} size="xs" />
      ) : null}
      <span className="msg-quote__who" aria-hidden="true">
        @{name}
      </span>
      <span className="msg-quote__excerpt" aria-hidden="true">
        {excerpt}
      </span>
    </button>
  );
}

/**
 * A DM's channel in the address (a link to that conversation, a notice, a search hit): the DM's own page in its place,
 * at the message. With an agent it opens on that very conversation, one of its tabs or the first
 * (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-21 (3)), never on the one last in front.
 */
function OpenDm({
  dm,
  channelId,
  focusMessageId,
}: {
  dm: DirectMessage;
  channelId: string;
  focusMessageId: string | undefined;
}) {
  const { org, me } = useOrg();
  const router = useRouter();
  const { type, id } = dm.with;
  const base = dm.channelId;
  useLayoutEffect(() => {
    const here = router.state.location.search as Record<string, unknown>;
    const search = {
      ...threadSearch(here),
      ...agentPanelSearch(here),
      ...(focusMessageId ? { m: focusMessageId } : {}),
    };
    const orgId = org.id;
    if (type === "agent") {
      frontDmTab(me.user.id, orgId, base, channelId);
      void router.navigate({
        to: "/org/$orgId/dm/agent/$agentId",
        params: { orgId, agentId: id },
        search,
        replace: true,
      });
    } else
      void router.navigate({
        to: "/org/$orgId/dm/person/$userId",
        params: { orgId, userId: id },
        search,
        replace: true,
      });
  }, [router, org.id, me.user.id, type, id, base, channelId, focusMessageId]);
  return null;
}

/** A channel with real-time messages, streaming agent replies and inline approvals. */
export function ChannelPage({
  channelId,
  chrome,
  fallback,
  focusMessageId,
  adjustThreadId,
  thread,
}: {
  channelId: string;
  chrome?: ChannelChrome;
  /** "Ajustar trecho": the selection of this thread's range, in place of the timeline. */
  adjustThreadId?: string;
  /** Thread view: this thread's conversation (root and replies), with replies going to it. */
  thread?: ThreadInfo;
  /** Open at this message (a copied link): load around it, scroll to it and highlight it. */
  focusMessageId?: string;
  /** DMs may not be in the channel list: the page still works with this. */
  fallback?: Channel;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  // The picture's wait loaded ahead: it shows the moment a run starts on a request for one, never a beat later.
  useEffect(() => afterBoot(() => void loadMediaMaking().catch(() => {})), []);
  const channels = useChannels(org.id);
  const channel = channels.data?.find((c) => c.id === channelId) ?? fallback;
  // A DM's link (a message link copied there) names its channel: the DM's own page opens it, at the message.
  const dms = useDms(org.id);
  const dm = channel ? undefined : dmOfChannel(dms.data, channelId);
  // "#loja · Acme": the window's name in the app (Window menu, Mission Control), the tab's in a browser.
  useDocumentTitle(
    channel && !fallback && !thread
      ? `${channel.displayName ? channelTitle(channel) : `#${channel.name}`} · ${org.name}`
      : undefined,
  );

  if (channels.isPending && !fallback) return <ChannelSkeleton />;
  if (dm) return <OpenDm dm={dm} channelId={channelId} focusMessageId={focusMessageId} />;
  if (!channel && dms.isPending) return <ChannelSkeleton />;
  if (!channel) {
    return (
      <main className="shell__main">
        <div className="page page--mid">
          <EmptyState icon="channel">{t("channel.notFound")}</EmptyState>
        </div>
      </main>
    );
  }
  return (
    // "Arquivos", "Ver plano", "Ver no arquivo": any mission card here opens the same files panel.
    <MissionPanelProvider>
      {/* A routine or a task an agent names here opens in its dialog over the conversation; leaving it closes it. */}
      <InPlaceProvider key={`${channel.id}:${thread?.id ?? ""}:${adjustThreadId ?? ""}`}>
        <ChannelView
          channel={channel}
          chrome={chrome}
          focusMessageId={focusMessageId}
          adjustThreadId={adjustThreadId}
          thread={thread}
        />
      </InPlaceProvider>
    </MissionPanelProvider>
  );
}

function ChannelView({
  channel,
  chrome,
  focusMessageId,
  adjustThreadId,
  thread,
}: {
  channel: Channel;
  chrome?: ChannelChrome;
  focusMessageId?: string;
  adjustThreadId?: string;
  thread?: ThreadInfo;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const rightHandLook = useRightHandLook();
  const rightHandId = useMemo(() => dir.agents.find(isRightHand)?.id, [dir.agents]);
  const isMember = channel.isMember;
  // An administrator reads every channel without joining it (ADR 0151): only what needs being in it waits for Entrar.
  const readable = isMember || (!chrome && can(org, "administrator"));
  const members = useChannelMembers(org.id, channel.id, readable);
  const channelMessages = useMessages(org.id, channel.id, readable);
  // A DM with a person: their face on my latest message once they read it (live: `channel.read`).
  const reads = useDmReads(org.id, channel.id, Boolean(chrome?.dmPersonId) && isMember);
  const seenId = useMemo(
    () => (reads.data ? seenMessageId(channelMessages.data ?? [], me.user.id, reads.data) : null),
    [reads.data, channelMessages.data, me.user.id],
  );
  // Thread view: the thread's root and replies (the channel's page still holds my unsent replies).
  const threadMessages = useThreadMessages(org.id, thread && readable ? channel.id : undefined, thread?.id ?? "");
  const messages = thread ? threadMessages : channelMessages;
  // Our notifications ask, under the message it follows in the channel's own list (never a thread's, never read only).
  const topLevel = useMemo(() => channelMessages.data?.filter((m) => !m.threadId), [channelMessages.data]);
  const pushAsk = usePushAsk(thread || !isMember ? undefined : topLevel);
  // Read from the server (a thread's root the channel held stands in until then: its replies are still unknown).
  const serverRead = messages.isSuccess && !messages.isPlaceholderData;
  // What the conversation shows beside its messages (session, wiki, older threads) comes at the first quiet moment
  // after they are drawn, never a fixed wait behind them.
  const secondaryReady = useQuietAfter(serverRead);
  // The channel's threads: closed lines, context marks, markers (not in a thread view or while adjusting).
  const listsThreads = readable && !thread;
  const openThreads = useChannelThreads(org.id, channel.id, "all", listsThreads);
  const archivedReady = useQuietAfter(openThreads.isSuccess);
  const archivedThreads = useChannelThreads(org.id, channel.id, "archived", listsThreads && archivedReady);
  const threadList = useMemo(
    () => [...(openThreads.data?.threads ?? []), ...(archivedThreads.data?.threads ?? [])],
    [openThreads.data, archivedThreads.data],
  );
  // Live runs shown here: a thread view shows its own; the channel, those answering in the channel
  // (asked there). A thread's runs are in its panel; the channel shows its line. A "pensando…"
  // the app guessed hangs off the message sent: shown here when that message is in the channel.
  const topLevelIds = useMemo(
    () => new Set((channelMessages.data ?? []).flatMap((m) => (m.threadId ? [] : [m.id]))),
    [channelMessages.data],
  );
  // The runs that stayed in the session before the pencil (docs/adr/doug-0056-conversation-sessions.md): their
  // "pensando" and live text stay there with their reply, never in the new session's timeline (set below, once the
  // current session is read). Without it a reply of the session before streamed into the new one, next to its own.
  const heldRuns = useRef<ReadonlySet<string>>(new Set());
  const runVisible = useRef<(r: { runId?: string; threadId: string | null; provisional?: boolean }) => boolean>(
    () => true,
  );
  const background = useMemo(
    () => conversationWorks(messages.data ?? [], thread?.id ?? null),
    [messages.data, thread?.id],
  );
  runVisible.current = (run) =>
    !(run.runId && background.runIds.has(run.runId)) &&
    (thread
      ? run.threadId === thread.id
      : inMainTimeline(run, topLevelIds) && !(run.runId && heldRuns.current.has(run.runId)));
  const scopedRuns = (s: StreamsState) => runsInChannel(s, channel.id).filter((r) => runVisible.current(r));
  const live = useLiveStore();
  const join = useJoinChannel(org.id, channel.id);
  // A newcomer's first #general greets them (ADR 0090), in the place of the day's greeting.
  const arrival = useArrival(channel);
  const arriving = arrival.show && !thread;
  const sendTyping = useTypingSender(channel.id, thread?.id);
  // ⌘K "Pedir a um agente" leaves the text for this DM's composer; a card's "Pedir" in Gestão, for its thread in the
  // client's group (`thread:<root>`).
  const draftKey = thread ? `thread:${thread.id}` : chrome?.dmAgentId ? `agent:${chrome.dmAgentId}` : null;
  // Draft lives inside `ChannelComposerDock` so keystrokes do not re-render `ChannelView` or the message timeline.
  const draftBridgeRef = useRef<{
    get: () => string;
    set: Dispatch<SetStateAction<string>>;
  }>({
    get: () => "",
    set: () => {},
  });
  const getDraft = () => draftBridgeRef.current.get();
  const setDraft: Dispatch<SetStateAction<string>> = (value) => draftBridgeRef.current.set(value);
  // Stopping is immediate, nothing asked (what it did stays, "Continuar" picks it up): the composer's
  // button when the box is empty. Never Esc: a key pressed to close something must not stop an agent.
  const { canStop: mayStop, stop: stopRun } = useStopRun();
  const stoppableKey = useStreamsStructural((s) =>
    scopedRuns(s)
      .filter((r) => isStoppable(r))
      .map((r) => `${r.runId}${r.stopping ? "!" : ""}`)
      .join(" "),
  );
  /** The most recent run at work here (anyone writing chooses "Juntar" or "Parar e mandar" for it). */
  const busyTarget = stoppableKey
    ? scopedRuns(live.get().streams)
        .filter((r) => isStoppable(r) && !r.stopping)
        .at(-1)
    : undefined;
  /** The most recent run here that I may stop (a stopping one stays for its "Parando…" label). */
  const stopTarget = stoppableKey
    ? scopedRuns(live.get().streams)
        .filter((r) => isStoppable(r) && mayStop(r))
        .at(-1)
    : undefined;
  /** The run the composer really stops here (it hides the duplicate Stop on working/activity lines for that same run). */
  const composerStopRunId =
    stopTarget &&
    !adjustThreadId &&
    !org.deletion &&
    !chrome?.composerReplacement &&
    isMember &&
    channel.can?.post !== false &&
    !chrome?.locked
      ? stopTarget.runId
      : undefined;
  // "Ir para" from another conversation's results: they stay open here.
  const headerSearch = useHeaderSearch();
  useEffect(() => {
    requestHeaderSearch();
  }, []);
  const [carried] = useState(() => {
    const search = headerSearch?.carry.current;
    return search?.channelId === channel.id && !thread ? search : null;
  });
  // The thread open in the panel beside the channel ("Responder", a thread's line); `reply`: to its composer.
  const [panel, setPanel] = useThreadPanel(!thread);
  const openPanelId = panel?.id;
  const panelInfo = useThreadInfo(org.id, openPanelId);
  // A work born in the channel lives in its anchor's thread: opening that thread in the panel shows the work, with
  // its own Stop. Read the panel's thread messages here too so the channel's covered Stop hides when the panel shows
  // the same run's Stop, without hiding it when the panel cannot stop it (archived, read-only).
  const panelMessages = useThreadMessages(org.id, openPanelId && readable ? channel.id : undefined, openPanelId ?? "");
  const workMayStop = useCallback(
    (w: Pick<WorkView, "agentId" | "requestedByUserId">) => {
      const agent = dir.agentById.get(w.agentId);
      return managesAgent(agent) || agent?.ownerUserId === me.user.id || w.requestedByUserId === me.user.id;
    },
    [dir.agentById, me.user.id],
  );
  // The panel is another mounted conversation: its composer can show a Stop for a run of the thread while this
  // channel's strip still lists the same run as background work. Include the run the panel composer stops in the
  // context read by the strips/work lines, so one run never gets two Stops across the channel and its panel.
  const panelStopKey = useStreamsStructural((s) =>
    openPanelId
      ? runsInChannel(s, channel.id)
          .filter((r) => r.threadId === openPanelId && isStoppable(r))
          .map((r) => r.runId)
          .join(" ")
      : "",
  );
  const panelStopTarget = panelStopKey
    ? runsInChannel(live.get().streams, channel.id)
        .filter((r) => r.threadId === openPanelId && isStoppable(r) && mayStop(r))
        .at(-1)
    : undefined;
  const panelPageOpen = Boolean(
    openPanelId &&
      panelInfo.data &&
      panelInfo.data.channelId === channel.id &&
      panelInfo.data.state !== "archived" &&
      !org.deletion &&
      channel.can?.post !== false,
  );
  const panelWorks = useMemo(
    () => (openPanelId ? conversationWorks(panelMessages.data ?? [], openPanelId).active : []),
    [openPanelId, panelMessages.data],
  );
  const panelStopRunId = panelPageOpen ? panelStopTarget?.runId : undefined;
  const panelWorkStopRunIds = useMemo(() => {
    if (!panelPageOpen) return EMPTY_STRINGS;
    const ids = panelWorks.flatMap((w) => (w.runId && workMayStop(w) ? [w.runId] : []));
    return ids.length > 0 ? ids : EMPTY_STRINGS;
  }, [panelPageOpen, panelWorks, workMayStop]);
  // "Responder" in a DM or thread: the next message from here answers this one (`meta.replyTo`).
  const [quote, setQuote] = useState<MessageType | null>(null);
  // Before the panel's Esc, whose close the bar holds back (`data-esc-layer`): spent here, it sees it taken.
  useEffect(() => {
    if (!quote) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(OPEN_LAYER)) return;
      // The composer's Esc lets go of the reply first; another field's (the search, a card's answer) is that field's.
      if (typingInField(e.target) && !(e.target as Element).closest('[id^="composer-"]')) return;
      e.preventDefault();
      setQuote(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [quote]);
  // The header search's results, in the same panel (one panel at a time; a thread a hit opened goes over them).
  const [searchOpen, setSearchOpen] = useState(Boolean(carried));
  // This conversation's threads / parallel conversations list, in the same panel (clicking one opens it over the list).
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [threadsFilter, setThreadsFilter] = useState<ThreadsPanelFilter>({ tab: "all", q: "" });
  // biome-ignore lint/correctness/useExhaustiveDependencies: close when switching to another conversation or tab
  useEffect(() => {
    setThreadsOpen(false);
    setThreadsFilter({ tab: "all", q: "" });
  }, [channel.id]);
  useEffect(() => {
    if (!threadsOpen) setThreadsFilter({ tab: "all", q: "" });
  }, [threadsOpen]);
  // The thread a hit opened: it goes over the results, where any other thread takes their place.
  const hitThread = useRef(carried?.thread);
  const carry = headerSearch?.carry;
  useEffect(() => {
    if (!searchOpen || !carry) return;
    return () => {
      if (carry.current?.channelId === channel.id) carry.current = null;
    };
  }, [searchOpen, carry, channel.id]);
  // "Ver perfil" (a DM's header, the profile card): the agent's page in the same place, at a tab when a card asks
  // (its memory, at the item it names); one panel at a time. The agent and its tab are the URL's, so Back, Forward and
  // a reload keep it; the item and the opener asking again to close it (`close`, counted, so unsaved edits ask first)
  // are this page's.
  const [agentPlace, setAgentPlace] = useAgentPanel(!chrome?.panel);
  const [profileAsk, setProfileAsk] = useState<{ agentId: string; item?: string; close?: number } | null>(null);
  const profile = useMemo<(AgentPanelPlace & { item?: string; close?: number }) | null>(
    () =>
      agentPlace && {
        ...agentPlace,
        ...(profileAsk?.agentId === agentPlace.agentId ? { item: profileAsk.item, close: profileAsk.close } : {}),
      },
    [agentPlace, profileAsk],
  );
  const profileNow = useRef(profile);
  profileNow.current = profile;
  // Closed by the URL (Back, a thread taking its place): a close asked before would close it again on Forward.
  const profileShown = agentPlace?.agentId;
  useEffect(() => {
    if (!profileShown) setProfileAsk(null);
  }, [profileShown]);
  // How a page under the DM pane's Ajustes closes: the whole pane (its opener again, the pane's ×), or only the page
  // while the pane goes on to another tab.
  const paneClosing = useRef<"pane" | "tab">("pane");
  const askProfileClose = useCallback((mode: "pane" | "tab" = "pane") => {
    paneClosing.current = mode;
    const agentId = profileNow.current?.agentId;
    if (!agentId) return;
    setProfileAsk((ask) =>
      ask?.agentId === agentId ? { ...ask, close: (ask.close ?? 0) + 1 } : { agentId, close: 1 },
    );
  }, []);
  // What had the focus when the profile opened: it gets it back when the panel closes.
  const profileOpener = useRef<HTMLElement | null>(null);
  const closeProfile = useCallback(() => {
    setAgentPlace(null);
    setProfileAsk(null);
    const opener = profileOpener.current;
    profileOpener.current = null;
    // After the frame: a closing "Descartar e sair" dialog hands focus back when it unmounts, to a page that's gone.
    requestAnimationFrame(() => {
      if (opener?.isConnected) opener.focus();
    });
  }, [setAgentPlace]);
  // The conversation stays in use beside the page: what would take the panel's place asks first over unsaved edits.
  const profileKeeps = useCallback(() => {
    if (!onScreen(".thread-panel [data-dirty], .vd-runpane__settings [data-dirty]")) return false;
    askProfileClose();
    return true;
  }, [askProfileClose]);
  // A thread the URL brings back (Back, Forward) takes the search's place like one opened from here (the URL holds one
  // panel: a thread or an agent's page).
  const panelId = panel?.id;
  useEffect(() => {
    if (panelId && panelId !== hitThread.current) {
      setSearchOpen(false);
      setThreadsOpen(false);
    }
  }, [panelId]);
  // A question an agent asked another from here, opened from its line in the reply ("Theo ⇄ Iris"): a dialog over
  // the conversation, whatever pane is open beside it.
  const [consult, setConsult] = useState<{ id: string; group?: readonly ConsultPairItem[] } | null>(null);
  const [savingSkillRunId, setSavingSkillRunId] = useState<string | null>(null);
  const consultId = consult?.id ?? null;
  // A DM with an agent: its tasks (ADR 0128), from the pill in the header; one panel too, any other one closes it.
  const [tasksOpen, setTasksOpen] = useState(false);
  // A thread in the panel opens files in its channel's preview.
  const outerDocPanel = useGoogleDocPanel();
  // Several files stay open, one tab each (`GoogleDocTabs`): the one in sight is `docPanel`.
  const [docTabs, setDocTabs] = useState<{ files: DocTab[]; active: string } | null>(null);
  const [docMinimized, setDocMinimized] = useState(false);
  const [activeGoogleFile, setActiveGoogleFile] = useState<{
    key: string;
    url: string;
    kind: "document" | "spreadsheets" | "presentation";
    title: string;
  } | null>(null);
  const [dismissedGoogleFileKey, setDismissedGoogleFileKey] = useState<string | null>(null);
  const docPanel = !docMinimized ? (docTabs?.files.find((f) => f.key === docTabs.active) ?? null) : null;
  const closeDocTab = useCallback(
    (key: string) =>
      setDocTabs((now) => {
        if (!now) return now;
        const at = now.files.findIndex((f) => f.key === key);
        const files = now.files.filter((f) => f.key !== key);
        if (files.length === 0) return null;
        const active = now.active === key ? (files[Math.min(at, files.length - 1)]?.key ?? "") : now.active;
        return { files, active };
      }),
    [],
  );
  useEffect(() => {
    if (panel || profile || searchOpen || threadsOpen) setTasksOpen(false);
  }, [panel, profile, searchOpen, threadsOpen]);
  const toggleTasks = useCallback(() => {
    if (profileKeeps()) return;
    setPanel(null);
    setAgentPlace(null);
    setSearchOpen(false);
    setThreadsOpen(false);
    setTasksOpen((open) => !open);
  }, [profileKeeps, setPanel, setAgentPlace]);
  const setThreadsPanelOpen = useCallback(
    (open: boolean) => {
      if (!open) {
        setThreadsOpen(false);
        return;
      }
      if (profileKeeps()) return;
      setPanel(null);
      setAgentPlace(null);
      setSearchOpen(false);
      setTasksOpen(false);
      setThreadsOpen(true);
    },
    [profileKeeps, setPanel, setAgentPlace],
  );
  const threadsPanelShowing = threadsOpen && !panel;
  const toggleThreads = useCallback(() => {
    setThreadsPanelOpen(!threadsPanelShowing);
  }, [setThreadsPanelOpen, threadsPanelShowing]);
  const outerPanel = useOpenAgentPanel();
  const openAgentPanel = useCallback(
    (agentId: string, tab?: AgentTab, item?: string) => {
      if (profileKeeps()) return;
      setSearchOpen(false);
      setThreadsOpen(false);
      const open = profileNow.current;
      // Its opener again (no tab, or the tab it is on) closes it.
      if (open?.agentId === agentId && (!tab || tab === (open.tab ?? "overview")) && open.item === item)
        return askProfileClose();
      profileOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setProfileAsk({ agentId, item });
      setAgentPlace({ agentId, tab });
    },
    [profileKeeps, askProfileClose, setAgentPlace],
  );
  // A sidebar row's settings button, an agent's picture: its page beside this conversation, or beside its own once it
  // shows.
  const shownAgent = profile?.agentId;
  useEffect(() => {
    if (chrome?.panel) return;
    const open = () => {
      const ask = takeAgentPanel();
      if (ask && !(ask.keep && ask.agentId === shownAgent)) openAgentPanel(ask.agentId, ask.tab);
    };
    open();
    return onAgentPanel(open);
  }, [chrome?.panel, openAgentPanel, shownAgent]);
  // "Mudar algo" on a mission's plan: the next message goes to its executor ("Respondendo: Plano").
  const [missionReply, setMissionReply] = useState<{ missionId: string; label: string } | null>(null);
  // `/summary` and `/plan`: a card only I see, under the conversation.
  const [ephemeral, setEphemeral] = useState<{ kind: "summary" | "plan"; missionId: string } | null>(null);
  // T3 Code slash-command ephemeral cards and `/model` dialog.
  const [slashCard, setSlashCard] = useState<SlashEphemeralState | null>(null);
  const [modelDialogAgent, setModelDialogAgent] = useState<Agent | null>(null);
  // `/mission` with several agents and none named: "Nova missão" with the goal filled in.
  const [missionDraft, setMissionDraft] = useState<string | null>(null);
  // Once per conversation (each one mounts its own view): the cursor waits in the box, at the end of a draft.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only on opening; a thread opened with it takes the focus
  useEffect(() => {
    const box = composer.current;
    if (draftKey && peekDraft(draftKey)) {
      // Text handed here is for the person to finish, whatever else holds the focus.
      if (box) focusAtEnd(box);
    } else if (box && !panel && mayTakeFocus()) {
      focusAtEnd(box);
    }
    if (draftKey) clearDraft(draftKey);
  }, [draftKey]);
  // The page's own conversation takes what was typed while the workspace was arriving (lib/arrival-typing).
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per conversation
  useEffect(() => {
    if (thread || chrome?.panel) return;
    return takeTypeAhead((chars) => {
      if (chars) draftBridgeRef.current.set((now) => now + chars);
      requestAnimationFrame(() => {
        if (composer.current && mayTakeFocus()) focusAtEnd(composer.current);
      });
    });
  }, []);
  // While this DM is already open, another action (e.g. Support or ⌘K) may hand over a draft live.
  useEffect(() => {
    if (!draftKey) return;
    return onDraftFor(draftKey, () => {
      const handedNow = peekDraft(draftKey);
      if (handedNow === undefined) return;
      const joins = draftJoins(draftKey);
      draftBridgeRef.current.set((now) => (joins ? joinDrafts(handedNow, now) : handedNow));
      clearDraft(draftKey);
      composer.current?.focus();
      requestAnimationFrame(() => {
        if (composer.current) focusAtEnd(composer.current);
      });
    });
  }, [draftKey]);
  // A printable key typed on the conversation, outside any field, goes into its box. Space, Enter, the arrows and the
  // page keys stay the list's, and a key with ⌘, Ctrl or Alt is a shortcut.
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const box = composer.current;
      if (!box || box.disabled || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || composes(e)) return;
      if (!/^\S$/u.test(e.key) || typingInField(e.target) || box.closest("[data-voice]")) return;
      // The innermost conversation the key landed in (a thread's panel sits inside its channel); none: the page's.
      const at = e.target instanceof Element ? e.target.closest(".shell__main--chat") : null;
      if (at ? at !== root.current : chrome?.panel || e.target !== document.body) return;
      // A side panel over it (an agent's page, the search's results, its tasks) is not the conversation.
      const side = at && (e.target as Element).closest(".thread-panel");
      if (side && at.contains(side)) return;
      if (mayTakeFocus()) focusAtEnd(box);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [chrome?.panel]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const membersColumn = useMembersColumn();
  const dmSidebar = useDmSidebar();
  // Opened from a sidebar row's "Adicionar pessoas ou agentes": straight to adding, and closing that closes it all.
  const [addFirst, setAddFirst] = useState(false);
  // The members column's "Adicionar pessoa ou agente": the details' add flow alone, as from a sidebar row.
  const addsMembers = isMember && managesChannel(channel, me.user.id, org);
  const addMembers = () => {
    setAddFirst(true);
    setDetailsOpen(true);
  };
  // "Editar canal" from the sidebar's right click: the details open once this channel shows.
  useEffect(() => {
    if (chrome?.header) return;
    const open = () => {
      const ask = takeChannelDetails(channel.id);
      if (!ask) return;
      setAddFirst(ask === "add");
      setDetailsOpen(true);
    };
    open();
    return onChannelDetails(open);
  }, [channel.id, chrome?.header]);
  // An agent mentioned from outside the channel: offer to add it.
  const [offer, setOffer] = useState<string | null>(null);
  const mentionSearch = useMentionSearch(
    chrome?.task ? undefined : members.data,
    chrome?.dm ? "dm" : "channel",
    offersEveryone(org, Boolean(chrome?.dm)),
  );
  const channelSearch = useChannelSearch();
  const composer = useRef<HTMLTextAreaElement>(null);
  /** The box had the focus since this conversation opened: its caret is where the person left it. */
  const wroteHere = useRef(false);
  // Where that caret was last. A selection made in a message while the box still has the focus (a hold on a phone)
  // makes Chrome answer 0 for the box's own caret.
  const caretHere = useRef(0);
  useEffect(() => {
    const keep = () => {
      const box = composer.current;
      if (!box || document.activeElement !== box) return;
      const at = document.getSelection()?.anchorNode;
      if (box.selectionEnd > 0 || !at || at.contains(box)) caretHere.current = box.selectionEnd;
    };
    document.addEventListener("selectionchange", keep);
    return () => document.removeEventListener("selectionchange", keep);
  }, []);
  // The live file beside its own conversation (ADR 0199): what is selected there rides on the next message, and its
  // buttons ("Pedir ao Atlas") put their words in this composer.
  const fileTalk = useFileTalk();
  const fileHere = fileTalk && thread && fileTalk.rootId === thread.id ? fileTalk : null;
  const prefill = fileHere?.prefill ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per request (its key); the draft is read as it is then
  useEffect(() => {
    if (!prefill || !fileHere) return;
    const words = prefill.text;
    // What was typed stays after the agent's @; the same request twice doesn't write it twice.
    setDraft((now) => (now.trim() ? (now.startsWith(words.trim()) ? now : `${words}${now}`) : words));
    fileHere.tookPrefill();
    requestAnimationFrame(() => {
      const box = composer.current;
      if (!box) return;
      box.focus({ preventScroll: true });
      box.setSelectionRange(box.value.length, box.value.length);
    });
  }, [prefill?.key]);
  // "Sobre C2:D6 em Custos" over the composer, as "Respondendo a" shows; × drops it.
  const fileAbout = fileHere?.about;
  const fileKind = fileHere?.kind;
  const dropFileAboutRef = useRef(fileHere?.dropAbout);
  dropFileAboutRef.current = fileHere?.dropAbout;
  const aboutBar = useMemo(
    () =>
      fileAbout && fileKind ? (
        <LiveQuoteBar
          kind={fileKind}
          selection={fileAbout}
          onDrop={() => {
            dropFileAboutRef.current?.();
            composer.current?.focus();
          }}
        />
      ) : null,
    [fileAbout, fileKind],
  );
  // The page beside the extension's side panel (docs/adr/doug-0078-browser-extension.md) or visually annotated page
  // from either the extension or Agent Browser (docs/adr/doug-0087-browser-annotation-mode.md).
  const besidePage = useExtensionPage();
  const pendingAnnotated = usePendingAnnotatedPage();
  const [sendingAnnotated, setSendingAnnotated] = useState(false);
  const showPageBar = inExtension() || Boolean(pendingAnnotated);
  const pageBar = useMemo(
    () => (showPageBar ? <PageBar onDrop={() => composer.current?.focus()} /> : null),
    [showPageBar],
  );
  const formatLabels: ComposerFormatLabels = useMemo(
    () => ({
      ...(Object.fromEntries(FORMAT_KINDS.map((k) => [k, t(`composer.format.${k}`)])) as Record<FormatKind, string>),
      toolbar: t("composer.format.toolbar"),
      linkText: t("composer.format.linkText"),
    }),
    [t],
  );
  useChannelRealtime(org.id, channel.id, readable);
  useNoAiAutoOpen(channel.id, isMember);

  const channelAgents = useMemo(
    () =>
      (members.data ?? [])
        .filter((m) => m.type === "agent")
        .map((m) => dir.agentById.get(m.id))
        .filter((a): a is Agent => Boolean(a)),
    [members.data, dir.agentById],
  );
  // What the channel suggests or picks for me goes to an agent that answers me (`canTalk`: who manages agents can't
  // talk to a locked one either), one people can read: a handle that is an id only when every agent's is.
  const queueMachine = useAgentsMachineId(useMemo(() => channelAgents.map((a) => a.id), [channelAgents]));
  const talkable = channelAgents.filter(canTalk);
  const suggestedAgent = talkable.find((a) => !isIdHandle(a.handle)) ?? talkable[0];
  const aiStatus = useAiStatus(org.id, !org.deletion).data;
  const showNoAiBanner = Boolean(
    aiStatus &&
      (chrome?.dmAgentId
        ? aiStateOf(aiStatus, chrome.dmAgentId) === "no_ai"
        : !aiStatus.any && channelAgents.length > 0),
  );
  const channelPeople = useMemo(
    () =>
      (members.data ?? [])
        .filter((m) => m.type === "person")
        .map((m) => dir.memberById.get(m.id))
        .filter((p): p is Member => Boolean(p)),
    [members.data, dir.memberById],
  );

  /** Agents of this channel the text mentions (instant "pensando…" before the server answers). */
  const mentioned = (body: string) =>
    tokenizeBody(withoutQuotes(body))
      .flatMap((tok) => (tok.type === "mention" ? [dir.agentByHandle.get(tok.handle.toLowerCase())] : []))
      .filter((a): a is Agent => Boolean(a && canTalk(a) && channelAgents.some((c) => c.id === a.id)))
      .map((a) => a.id);

  const toast = useToast();
  const qc = useQueryClient();
  const post = usePostMessage(org.id, channel.id, {
    me: { id: me.user.id },
    mentioned,
    // Optimistic "pensando…" only for an explicit @mention or an agent DM. Anything else is the
    // router's call: wait for `message.routed` / `agent.thinking` from the server.
    onOptimistic: (local) => {
      const agents = local.mentionedAgentIds.length
        ? local.mentionedAgentIds
        : chrome?.dmAgentId && !chrome.locked
          ? [chrome.dmAgentId]
          : [];
      // An agent already at work here takes the message into that work ("lê na próxima pausa"): the
      // server starts no second run, so no second "pensando…" (a DM: any of its runs here; a thread: there).
      const atWork = (agentId: string) =>
        Object.values(live.get().streams.runs).some(
          (r) =>
            !r.provisional &&
            r.agentId === agentId &&
            r.channelId === channel.id &&
            WORKING.has(r.status) &&
            (chrome?.dmAgentId ? true : Boolean(local.threadId) && r.threadId === local.threadId),
        );
      const fresh = agents.filter((id) => !atWork(id));
      if (fresh.length > 0) live.expect(channel.id, local.id, fresh, local.threadId ?? undefined);
      // No one guessed in a channel with agents: the router picks, and its `message.routed` always follows. The
      // clock at once, as its own `message.routing` says; a GIF or a sticker alone routes to nobody, so no clock.
      else if (agents.length === 0 && !chrome?.dmAgentId && channelAgents.length > 0 && !isMediaAlone(local))
        live.apply({ type: "message.routing", channelId: channel.id, messageId: local.id, step: "plan" });
    },
    onSent: (message, local) => live.retarget(local.id, message.id),
    // A thread archived meanwhile (`thread.archived`), GIFs or stickers turned off or a GIF gone (`message.media_*`):
    // say so in the person's language. Without a connection (or with the server restarting) it waits instead, "sai
    // quando a conexão voltar" (`useSendWaiting`).
    onFailed: (error) => {
      const code = errorCode(error);
      if (code?.startsWith("thread.") || code?.startsWith("message.media_") || code === "message.reply_not_found")
        toast.show(errorText(t, error), "error");
    },
  });
  const { send, retry } = sendHelpers(post);
  // A slash command's first message goes through the new channel's composer exactly once.
  useEffect(() => {
    const initial = chrome?.takeInitial?.(channel.id);
    if (initial) send(initial, null);
  }, [channel.id, chrome?.takeInitial, send]);
  const sendVoice = useSendVoice(org.id, channel.id, {
    me: { id: me.user.id },
    onRefused: (error) =>
      toast.show(errorCode(error) === "voice_limit" ? t("voice.limit") : errorText(t, error), "error"),
  });
  const status = useConnectionStatus();

  const api = useApi();
  // Reading the channel marks it read: the sidebar's badges (channel and DM) clear at once. Only while the tab is
  // in view: an answer arriving in a tab left in the background is unread, and its notification pushes (ADR 0071).
  const markChannelRead = useMarkChannelRead(org.id).mutate;
  // On screen, this conversation raises no notice on the island (ADR 0071 §9): its messages already show here.
  const screenThread = thread?.id ?? null;
  useEffect(() => holdOnScreen({ channelId: channel.id, threadId: screenThread }), [channel.id, screenThread]);
  const lastId = lastPostedId(channelMessages.data);
  // A reply in one of its threads counts in the channel's mark and is no message of this timeline: read again on it.
  const threadReplies = useThreadActivity(org.id, channel.id);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a thread's reply marks the channel read again
  useEffect(() => {
    if (!isMember || !lastId) return;
    const mark = () => {
      if (document.visibilityState === "visible") markChannelRead(channel.id);
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [markChannelRead, channel.id, isMember, lastId, threadReplies]);
  // A thread open in view: its replies are read (its unread and the Threads mark clear, on every device).
  const markThreadRead = useMarkThreadRead(org.id).mutate;
  const threadId = thread?.id;
  const lastReplyId = threadId && !threadMessages.isPlaceholderData ? lastPostedId(threadMessages.data) : undefined;
  useEffect(() => {
    if (!threadId || !isMember || !lastReplyId) return;
    const mark = () => {
      if (document.visibilityState === "visible") markThreadRead(threadId);
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [markThreadRead, threadId, isMember, lastReplyId]);

  // Person messages loaded over HTTP start their receipts.
  useEffect(() => {
    if (messages.data) live.seed(messages.data);
  }, [messages.data, live]);

  // Older pages, loaded on scroll-up or carried for a reopened session tab. Stored in the query cache and read
  // reactively so `agent.work`, `meta.workEnd` and active-run reconciliation immediately update older anchors too.
  const olderKey = useMemo(() => keys.olderPages(org.id, channel.id), [org.id, channel.id]);
  const olderData = useOlderPages(org.id, channel.id);
  const older = olderData.pages;
  const [olderState, setOlderState] = useState<"idle" | "loading" | "error" | "done">(() =>
    olderData.done ? "done" : "idle",
  );
  const anchor = useRef<{ height: number; top: number } | null>(null);
  // "Nova sessão" (docs/adr/doug-0056-conversation-sessions.md): only conversations with an agent have sessions;
  // older pages stop at its earliest stretch.
  const hasAgents = Boolean(chrome?.dmAgentId) || channelAgents.length > 0;
  const sessionList = useSessions(org.id, !secondaryReady || chrome?.panel || !hasAgents ? null : channel.id).data;
  const session = useMemo(() => sessionList?.find((s) => s.current) ?? null, [sessionList]);
  const keptBefore = useMemo(() => heldRunsOf(session), [session]);
  heldRuns.current = keptBefore;
  // A session someone started: an empty screen with its quiet line, no intro, setup card or suggestions.
  const inNewSession = session !== null && !thread;
  // Its quiet line for the Timeline (memoized: the Timeline redraws only when what it shows changes).
  const sessionStart = useMemo(
    () =>
      inNewSession && session
        ? { at: session.startedAt, line: <SessionStartLine session={session} meId={me.user.id} /> }
        : undefined,
    [inNewSession, session, me.user.id],
  );
  const sessionFloor = session
    ? [session.startedAt, ...session.spans.map((s) => s.from)].reduce((a, b) => (b < a ? b : a))
    : null;
  // The conversation's opening card (an agent's greeting, its first card) belongs to its first session: a new one
  // starts clean, as a new chat (docs/adr/doug-0056-conversation-sessions.md).
  const intro = session?.id ? undefined : chrome?.intro;
  const loadOlder = (limit = OLDER_PAGE, force = false) => {
    // A thread view loads its whole conversation at once.
    if (thread || !messages.data) return;
    if (olderState === "loading" || olderState === "done" || (olderState === "error" && !force)) return;
    const oldest = older[0] ?? messages.data[0];
    if (!oldest || messages.data.length < MESSAGES_PAGE || (sessionFloor && oldest.createdAt <= sessionFloor)) {
      setOlderState("done");
      return;
    }
    setOlderState("loading");
    api.chat
      .messages(org.id, channel.id, { before: oldest.createdAt, limit })
      .then((page) => {
        // Keep what's on screen where it is: remember the distance from the bottom.
        const el = scroller.current;
        if (el) anchor.current = { height: el.scrollHeight, top: el.scrollTop };
        qc.setQueryData<OlderPages>(olderKey, (cur) => {
          const prev = cur?.pages ?? [];
          const freshById = new Map(page.map((m) => [m.id, m]));
          const known = new Set(prev.map((m) => m.id));
          const updated = prev.map((m) => freshById.get(m.id) ?? m);
          const next = [...page.filter((m) => !known.has(m.id)), ...updated];
          return { pages: next, done: page.length < limit };
        });
        setOlderState(page.length < limit ? "done" : "idle");
      })
      .catch(() => setOlderState("error"));
  };
  // A tab gone back to (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-10): what it carries may be older
  // than the latest page when the other tabs said more than a page since. Its own messages are read once and put among
  // the older ones, so it never opens without its conversation.
  const carriedFor = useRef<string | null>(null);
  const oldestLoaded = older[0]?.createdAt ?? channelMessages.data?.[0]?.createdAt ?? null;
  const pageFull = (channelMessages.data?.length ?? 0) >= MESSAGES_PAGE;
  useEffect(() => {
    if (thread || !session?.id || !session.spans.length || !api.sessions || !pageFull || !sessionFloor) return;
    // A tab shown before the server answered (`reopenedLocally`) carries what the session it reopens owns: read that.
    // The server's session that takes its place carries the same, read already.
    const carriedFrom = session.continuesId ?? FIRST_SESSION_KEY;
    if (session.pending ? carriedFor.current === carriedFrom : carriedFor.current === session.id) return;
    if (!session.pending && carriedFor.current === carriedFrom) {
      carriedFor.current = session.id;
      return;
    }
    if (!oldestLoaded || oldestLoaded <= sessionFloor) return;
    const sessionId = session.pending ? carriedFrom : session.id;
    carriedFor.current = sessionId;
    api.sessions
      .messages(org.id, channel.id, sessionId)
      .then(({ messages: carried }) =>
        qc.setQueryData<OlderPages>(olderKey, (cur) => {
          const prev = cur?.pages ?? [];
          const page = channelMessages.data ?? [];
          const inPage = new Set(page.map((m) => m.id));
          const pageStart = page[0]?.createdAt ?? "";
          // Older than the latest page only: the page itself holds everything after its first message.
          const relevant = carried.filter((m) => !inPage.has(m.id) && (!pageStart || m.createdAt < pageStart));
          if (relevant.length === 0) return cur ?? { pages: prev, done: false };
          const freshById = new Map(relevant.map((m) => [m.id, m]));
          const known = new Set(prev.map((m) => m.id));
          const refreshed = prev.map((m) => freshById.get(m.id) ?? m);
          const added = relevant.filter((m) => !known.has(m.id));
          const next =
            added.length > 0
              ? [...refreshed, ...added].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
              : refreshed;
          return { pages: next, done: cur?.done ?? false };
        }),
      )
      .catch(() => {
        carriedFor.current = null;
      });
  }, [
    thread,
    session,
    api.sessions,
    pageFull,
    sessionFloor,
    oldestLoaded,
    org.id,
    channel.id,
    channelMessages.data,
    olderKey,
    qc,
  ]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when older rows were prepended
  useLayoutEffect(() => {
    const el = scroller.current;
    const a = anchor.current;
    if (!el || !a) return;
    anchor.current = null;
    el.scrollTop = el.scrollHeight - a.height + a.top;
  }, [older]);

  // Every thread with replies is one line under its root; its replies live in the panel.
  const threadLines = useMemo(() => {
    const lines = new Map<string, { thread: ThreadInfo; count: number }>();
    for (const x of threadList) {
      // A range thread has its marker, a mission its card, a closed thread its own line (under its root when it
      // closed by itself).
      if ((x.state !== "open" && !closedByItself(x)) || x.context || x.mission || x.replyCount === 0) continue;
      lines.set(x.id, { thread: x, count: x.replyCount });
    }
    return lines;
  }, [threadList]);
  // The channel's messages: only what was said in the channel (agents asked there answer there).
  const channelList = useMemo(() => {
    if (thread) return null;
    const top = [...older, ...(channelMessages.data ?? [])];
    const hidden = hiddenByThreads(threadList, top);
    // My replies from the panel wait in the channel's page until sent: they belong to the thread.
    const visible = top.filter((m) => !m.threadId && !hidden(m) && inCurrentSession(m, session));
    // What a run of the session before answered after the pencil: one quiet line per run where it landed.
    const late = lateRepliesIn(top, session);
    return { visible, lines: threadLines, late };
  }, [thread, older, channelMessages.data, threadList, threadLines, session]);
  const lateLines = useMemo(
    () =>
      (channelList?.late ?? []).map((late) => ({
        at: late.createdAt,
        key: `late-${late.runId}`,
        line: <LateReplyLine channelId={channel.id} late={late} />,
      })),
    [channelList?.late, channel.id],
  );
  // The channel's threads as the timeline draws them (none in a thread view). Every row reads this context, so it
  // must not change with the messages: a new message or an older page would draw every row again.
  const threadsView = useMemo<ChannelThreadsView | null>(() => {
    if (thread) return null;
    return {
      byId: new Map(threadList.filter((x) => x.state !== "archived").map((x) => [x.id, x])),
      open: panel?.id ?? null,
      lines: threadLines,
    };
  }, [thread, threadList, threadLines, panel?.id]);
  // Messages that are a thread's context and still in the channel: the gutter mark.
  const contextMarkIds = useMemo(
    () => (thread ? NO_MARKS : contextMarks(threadList, [...older, ...(channelMessages.data ?? [])], channel.id)),
    [thread, threadList, older, channelMessages.data, channel.id],
  );
  // Approvals with nothing left to see or do leave the conversation (doug-0046, addendum 2026-12-24).
  const hiddenApprovals = useHiddenApprovals(
    org.id,
    org,
    thread ? (threadMessages.data ?? NO_MESSAGES) : (channelList?.visible ?? NO_MESSAGES),
  );
  const timeline = useMemo(() => {
    if (thread) {
      // The thread's conversation. One made from a range: not its root (the channel's marker) nor the
      // moved messages (written before the root; the context block lists them).
      const mine = (channelMessages.data ?? []).filter((m) => m.local && m.threadId === thread.id);
      // A task's conversation: not its root, which stands for the task beside it (ADR 0145); a live file's the same
      // (ADR 0199).
      const list = mergeTimeline(threadMessages.data ?? [], [mine]).filter(
        (m) =>
          !taskConversationOf(m.meta) &&
          !fileConversationOf(m.meta) &&
          (!thread.context || m.local || (m.id !== thread.id && m.createdAt > thread.createdAt)),
      );
      const passed = supersededBrainNotices(list);
      return buildTimeline(
        list.filter(
          (m) => !passed.has(m.id) && !silentWorkAnchor(org, m) && (m.id === thread.id || !hiddenApprovals.has(m.id)),
        ),
        [],
        [],
      );
    }
    const visible = channelList?.visible ?? [];
    const passed = supersededBrainNotices(visible);
    const items = buildTimeline(
      // A background work's own anchor with nothing left to say (`silentWorkAnchor`) or a settled approval is not a
      // row, unless its thread line hangs from it.
      visible.filter(
        (m) =>
          !passed.has(m.id) && ((!silentWorkAnchor(org, m) && !hiddenApprovals.has(m.id)) || threadLines.has(m.id)),
      ),
      [],
      [],
    );
    // A marker, a closed line or a thread's line is not a message: nothing groups under it.
    const special = (m: MessageType) =>
      Boolean(threadStartOf(m.meta)) ||
      threadsView?.byId.get(m.id)?.state === "closed" ||
      Boolean(channelList?.lines.has(m.id));
    return ungroupAfter(items, special);
  }, [thread, channelList, channelMessages.data, threadMessages.data, threadsView, org, threadLines, hiddenApprovals]);

  // The agents' blocks (one per run, from "pensando" to its final message: `chat/run-slots.ts`), at the end. They
  // change when runs start or end, never on another of a run's events.
  const liveRunsKey = useStreamsStructural((s) =>
    scopedRuns(s)
      .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
      .map((r) => `${r.runId}\t${r.agentId}\t${r.provisional ? 1 : 0}`)
      .join("\n"),
  );
  const landedRuns = useMemo(
    () =>
      new Set(timeline.flatMap((i) => (i.kind === "message" && i.message.agentRunId ? [i.message.agentRunId] : []))),
    [timeline],
  );
  const slotsRef = useRef<RunSlot[]>([]);
  // Every block's key by run (the final message is drawn under it), kept for this view, and every key handed out:
  // a new block never takes one a landed message is still drawn under (`nextSlots`'s `taken`).
  const runKeys = useRef(new Map<string, string>());
  const handedKeys = useRef(new Set<string>());
  const [holdTick, setHoldTick] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `holdTick` re-checks blocks waiting for their message
  const slots = useMemo(() => {
    const onScreen = liveRunsKey
      ? liveRunsKey.split("\n").map((line) => {
          const [runId = "", agentId = "", provisional] = line.split("\t");
          return { runId, agentId, provisional: provisional === "1" };
        })
      : [];
    // Its message is in a cache already (it lands in the timeline on the next render), or came without its body and
    // is being read: hold the block.
    const expected = (runId: string) =>
      Boolean(live.get().streams.landing?.[runId]) ||
      qc
        .getQueriesData<MessageType[]>({ queryKey: ["org", org.id, "channel", channel.id] })
        .some(([, list]) => Array.isArray(list) && list.some((m) => m?.agentRunId === runId));
    const next = nextSlots(slotsRef.current, onScreen, {
      landed: (runId) => landedRuns.has(runId),
      expected,
      now: Date.now(),
      taken: (key) => handedKeys.current.has(key),
    });
    for (const slot of next) {
      runKeys.current.set(slot.runId, slot.key);
      handedKeys.current.add(slot.key);
    }
    const kept = sameSlots(slotsRef.current, next) ? slotsRef.current : next;
    slotsRef.current = kept;
    return kept;
  }, [liveRunsKey, landedRuns, holdTick, qc, org.id, channel.id, live]);
  // A block waiting for its message: look again once the wait is over (it goes if nothing came).
  useEffect(() => {
    if (!slots.some((x) => x.goneAt !== null)) return;
    const timer = setTimeout(() => setHoldTick((n) => n + 1), SLOT_HOLD_MS + 50);
    return () => clearTimeout(timer);
  }, [slots]);
  const slotsKey = slots.map((x) => x.key).join(" ");
  // Questions the agents asked other agents from here, drawn inside the replies that asked them: how their answers'
  // notices draw, and which ones the working line leaves to a reply near the end (a run at work draws none yet).
  const consultRows = useMemo(() => timeline.flatMap((i) => (i.kind === "message" ? [i.message] : [])), [timeline]);
  const liveRuns = useMemo(() => new Set(slots.map((slot) => slot.runId)), [slots]);
  const consultGroups = useConsultGroups(channel.id, consultRows, liveRuns, consultId);

  // Newest at the bottom: follow new messages and streaming text while the person is at the
  // bottom; if they scrolled up, the round button at the top right leads back instead of jumping.
  const scroller = useRef<HTMLElement>(null);
  // More than a screen above the end: the round button shows even with nothing new below. Never while pinned to
  // the end, so it stays gone while its own click glides down.
  const [far, setFarState] = useState(false);
  // The last value asked for: a scroll that changes nothing schedules no render.
  const farRef = useRef(false);
  const setFar = (on: boolean) => {
    if (farRef.current === on) return;
    farRef.current = on;
    setFarState(on);
  };
  const measureFarMetrics = (gap: number, height: number) => setFar(!stick.current && screenAboveEnd(gap, height));
  const measureFar = (el: HTMLElement) =>
    measureFarMetrics(el.scrollHeight - el.scrollTop - el.clientHeight, el.clientHeight);
  const datePill = useRef<DatePillHandle>(null);
  // "Última mensagem lida" with something unread: it opens at the "Novas" line, kept as it was on opening because
  // reading moves it. Threads open at their end.
  const dmHere = dmOfChannel(useDms(org.id).data, channel.id);
  const dmRead = dmHere?.tabs?.find((tab) => tab.channelId === channel.id) ?? dmHere;
  const [readFrom] = useState(() => {
    const unread = channel.unreadCount ?? dmRead?.unread ?? 0;
    return !thread && !focusMessageId && !adjustThreadId && opensAtLastRead(org.chatPrefs, unread)
      ? { at: channel.lastReadAt ?? dmRead?.lastReadAt }
      : null;
  });
  // Otherwise every conversation opens at its last message (coming back to one included).
  // Opened at a message: not pinned to the bottom until the person scrolls down.
  const [opensAtEnd] = useState(() => !focusMessageId && !readFrom);
  const stick = useRef(opensAtEnd);
  // Opening at the end, where it lands (the end, or the person's own last message, `ownLanding`) is decided again on
  // every change of size until the rows have stood still for `OPEN_SETTLE_MS` (a file's details, a card, the fonts
  // drawn late), at most `OPEN_DECIDE_MS`: what loads late never races the decision. A gesture of the person's ends it.
  const deciding = useRef(opensAtEnd);
  const groupOpening = useRef(true);
  // Opening at the first unread message while the end still shows it: looked at again as late pieces grow (a report's
  // card, a file's details), so what grows under its words never pushes them off the top (`landAtLine`). Until then,
  // at most `OPEN_DECIDE_MS`, and over with a gesture of the person's.
  const openLine = useRef<{ key: string; id: string; until: number } | null>(null);
  const lastScrollTop = useRef<number | null>(null);
  // A smooth scroll in progress: its intermediate positions don't mean "the person scrolled up".
  const autoScrollUntil = useRef(0);
  // Where the last glide down was headed (its end then): the end moving past it is what the glide missed.
  const glideEnd = useRef(0);
  // The last wheel/touch/key/pointer on the list: scroll events without one are layout, not the person.
  const lastGesture = useRef(0);
  const markGesture = () => {
    lastGesture.current = Date.now();
  };
  // The last gesture that can move the list up (wheel up, an up key, a finger, the scrollbar). Only a scroll up
  // right after one of these lets go of the bottom: content at the end shrinking clamps scrollTop lower too, and
  // right after a wheel down or a click on a row (a tools block folding) that read as "the person scrolled up".
  const lastUpGesture = useRef(0);
  const markUpGesture = () => {
    lastGesture.current = Date.now();
    lastUpGesture.current = lastGesture.current;
  };
  // The last wheel or finger: a window without focus is still being read while these come (a click doesn't count).
  const lastScrollGesture = useRef(0);
  const markScrollGesture = () => {
    lastScrollGesture.current = Date.now();
  };
  // Scrolling up always lets go at once: no waiting to leave the "near bottom" band or for a glide to end.
  const letGo = () => {
    stick.current = false;
    autoScrollUntil.current = 0;
  };
  // Long answers open at their start: rows by someone else (`data-read-id`; an agent's is the run's
  // id, shared by the live row and its final message) that already landed, and whether one is held
  // with its first line at the top ("Fim da resposta" shows until the person reaches the end).
  const landed = useRef(new Set<string>());
  // When the first page arrived (rows before that, and right after, are the conversation opening).
  const readyAt = useRef(0);
  if (serverRead && !readyAt.current) readyAt.current = Date.now();
  const [holding, setHolding] = useState(false);
  const holdingRef = useRef(false);
  const setHold = (on: boolean) => {
    holdingRef.current = on;
    setHolding(on);
  };
  /** The newest row, when it is an agent's answer (walked from the end: no query over every row). */
  const newestAnswer = () => {
    let el = scroller.current?.lastElementChild ?? null;
    while (el && !el.classList.contains("ac-msg")) el = el.previousElementSibling;
    return el instanceof HTMLElement && el.dataset.readId ? el : null;
  };
  /** The person saw the end of the conversation: its newest answer never jumps back to its start. */
  const markRead = () => {
    const id = newestAnswer()?.dataset.readId;
    if (id) landed.current.add(id);
  };
  const reducedMotion = usePrefersReducedMotion();
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  // Scrolled up while things arrive: the first unseen row ("Novas" goes before it), an agent that
  // started meanwhile, and the divider (it fades ~3.5 s after the person gets there).
  const [unseenFrom, setUnseenFrom] = useState<string | null>(null);
  const [unseenRun, setUnseenRun] = useState(false);
  const [divider, setDivider] = useState<{ key: string; fading: boolean } | null>(null);
  const dividerTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const dropDividerTimers = () => {
    for (const timer of dividerTimers.current) clearTimeout(timer);
    dividerTimers.current = [];
  };
  useEffect(
    () => () => {
      for (const timer of dividerTimers.current) clearTimeout(timer);
    },
    [],
  );
  const unseenFromRef = useRef<string | null>(null);
  const dividerOn = useRef(false);
  /**
   * Something arrived out of view: the divider before `key` (the first one since the person left). `up`: it landed
   * above the divider already drawn (a message placed before its post, `PLACE_KEPT_MS`), which moves there.
   */
  const markUnseen = (key: string, up = false) => {
    if (unseenFromRef.current !== null && !up) return;
    unseenFromRef.current = key;
    dropDividerTimers();
    dividerOn.current = true;
    setUnseenFrom(key);
    setDivider({ key, fading: false });
  };
  /** The person reached what was new: the pill goes, the divider fades a little later. */
  const clearUnseen = () => {
    if (unseenFromRef.current !== null) {
      unseenFromRef.current = null;
      setUnseenFrom(null);
    }
    setUnseenRun(false);
    if (!dividerOn.current || dividerTimers.current.length > 0) return;
    dividerTimers.current = [
      setTimeout(() => setDivider((d) => (d ? { ...d, fading: true } : d)), 3500),
      setTimeout(() => {
        dividerTimers.current = [];
        dividerOn.current = false;
        setDivider(null);
      }, 4100),
    ];
  };
  /**
   * The list moved: whether it is still pinned to the end, lets go, loads older pages or reads the answer. `at` is when
   * the scroll came, so a scroll handled on the next frame still reads the gesture that made it.
   */
  const followScroll = (el: HTMLElement, at: number) => {
    const top = el.scrollTop;
    const height = el.clientHeight;
    const total = el.scrollHeight;
    const gap = total - top - height;
    const previousTop = lastScrollTop.current;
    lastScrollTop.current = top;
    measureFarMetrics(gap, height);
    // Only the person scrolling unpins (or loads older pages); layout changes never do.
    const byPerson = at - lastGesture.current < GESTURE_MS;
    // A drag selecting text past the top edge scrolls up too: the person is reading.
    const upByPerson = at - lastUpGesture.current < GESTURE_MS || (byPerson && selectingIn(el));
    if (byPerson) datePill.current?.poke();
    // Consume the already fetched page before requesting another one.
    if (
      byPerson &&
      top < 240 &&
      (!height || !el.querySelector(".channel__window-sentinel") || typeof IntersectionObserver === "undefined")
    )
      loadOlder();
    if (upByPerson && previousTop !== null && top < previousTop) {
      letGo();
      return;
    }
    const near = gap < NEAR_BOTTOM_PX;
    if (!near && (!byPerson || Date.now() < autoScrollUntil.current)) return;
    // Pinned again only when the person comes back down, not by layout.
    const movedDown = previousTop !== null && top > previousTop;
    if (near && !stick.current && !(byPerson && movedDown)) return;
    stick.current = near;
    if (near) clearUnseen();
    // The person reached the end by themselves: the answer was read, the hold is over.
    if (near && byPerson) {
      markRead();
      if (holdingRef.current) setHold(false);
    }
  };
  // The newest `followScroll`, for a frame that runs after a render: never an older render's closures.
  const followScrollRef = useRef(followScroll);
  followScrollRef.current = followScroll;
  // At most one read of the list's layout per frame. The first scroll after a quiet frame is followed at once (a
  // gesture lets go of the end before anything can pull it back); more scrolls before the next frame keep only the
  // last one, followed on that frame, and the frame after it gathers the next burst the same way.
  const scrollGate = useRef<{ frame: number; el: HTMLElement | null; at: number }>({ frame: 0, el: null, at: 0 });
  const closeScrollGate = () => {
    const gate = scrollGate.current;
    gate.frame = requestAnimationFrame(() => {
      gate.frame = 0;
      const el = gate.el;
      gate.el = null;
      if (!el) return;
      closeScrollGate();
      followScrollRef.current(el, gate.at);
    });
  };
  const followScrollEvent = (el: HTMLElement) => {
    const at = Date.now();
    if (typeof requestAnimationFrame !== "function") return followScroll(el, at);
    const gate = scrollGate.current;
    if (gate.frame !== 0) {
      gate.el = el;
      gate.at = at;
      return;
    }
    closeScrollGate();
    followScroll(el, at);
  };
  useEffect(
    () => () => {
      const gate = scrollGate.current;
      if (gate.frame !== 0) cancelAnimationFrame(gate.frame);
      gate.frame = 0;
      gate.el = null;
    },
    [],
  );
  const openedAt = useRef(Date.now());
  // A new message came while the person was scrolled up and idle: go to it once the divider is drawn.
  const catchUp = useRef(false);
  /** Scrolled up but not reading: no gesture on the list for a while, or the window elsewhere; never mid-selection. */
  const idleAway = () => {
    if (selectingIn(scroller.current)) return false;
    if (document.hidden) return true;
    // A wheel still scrolls a window without focus: whoever does that is reading, not away.
    if (typeof document.hasFocus === "function" && !document.hasFocus())
      return Date.now() - lastScrollGesture.current > IDLE_CATCH_UP_MS;
    // Right after opening, the same grace as a fresh scroll.
    return Date.now() - Math.max(lastGesture.current, openedAt.current) > IDLE_CATCH_UP_MS;
  };
  /**
   * At the bottom: follow it, unless the newest row is an agent's answer taller than the list. That
   * one lands once with its first line at the top (and a brief highlight); then nothing pulls the list.
   */
  const follow = (smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    const row = newestAnswer();
    const id = row?.dataset.readId;
    // Rows there while the conversation opens were already read: it opens at the end.
    const opening = deciding.current || !readyAt.current || Date.now() - readyAt.current < 1500;
    // A group opening at its end: the person's own last message, its "Você" line included, stays in view when what
    // came after it runs a little past one screen (`ownLanding`). From there the list waits for the person.
    const ownTop = opening && look.names !== false ? ownRunTop(el) : null;
    const ownLand =
      ownTop === null ? null : ownLanding({ clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, ownTop });
    if (ownLand !== null) {
      if (row && id) landed.current.add(id);
      stick.current = false;
      el.scrollTop = ownLand;
      measureFar(el);
      clearUnseen();
      return;
    }
    if (row && id && opening) landed.current.add(id);
    else if (row && id && !landed.current.has(id)) {
      const box = el.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      const land = readingLanding({
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        rowTop: rect.top - box.top + el.scrollTop,
        rowHeight: rect.height,
      });
      if (land.held) {
        landed.current.add(id);
        stick.current = false;
        setHold(true);
        clearUnseen();
        if (smooth && !reducedMotionRef.current && typeof el.scrollTo === "function") {
          autoScrollUntil.current = Date.now() + 600;
          el.scrollTo({ top: land.top, behavior: "smooth" });
        } else el.scrollTop = land.top;
        return;
      }
    }
    if (smooth && !reducedMotionRef.current && typeof el.scrollTo === "function") {
      autoScrollUntil.current = Date.now() + 600;
      glideEnd.current = el.scrollHeight - el.clientHeight;
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else el.scrollTop = el.scrollHeight;
    clearUnseen();
  };
  const followRef = useRef(follow);
  followRef.current = follow;
  /**
   * Opening at the first unread message: at its "Novas" line, unless the end shows it too (false then, and looked at
   * again while `openLine` holds). The line fades once seen, so the message itself stands for it.
   */
  const landAtLine = () => {
    const el = scroller.current;
    const at = openLine.current;
    if (!el || !at) return false;
    const place = () =>
      el.querySelector<HTMLElement>(".channel__unread") ??
      el.querySelector<HTMLElement>(`[data-message-id="${at.id}"]`);
    const target = place();
    // Without layout (no size) there is nothing to measure: the end.
    if (!target || target.offsetHeight === 0) return false;
    const top = target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    if (el.scrollHeight - top <= el.clientHeight) return false;
    openLine.current = null;
    stick.current = false;
    markUnseen(at.key);
    // Rows off screen have an estimated height until drawn (`content-visibility`): as `highlightMessage`.
    const land = () => place()?.scrollIntoView?.({ block: "start" });
    land();
    requestAnimationFrame(() => setTimeout(land, 0));
    return true;
  };
  const landAtLineRef = useRef(landAtLine);
  landAtLineRef.current = landAtLine;
  // Pinned to the bottom: anything that grows (an agent's words, images, cards, the skeleton turning
  // into messages, fonts) keeps the latest message in view until the person scrolls. A ResizeObserver
  // on the rows does it (at most once a frame, after layout), not a loop per streaming delta.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list only exists for members; re-attach when it appears
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // What grew during a glide down (the activity bar opening as the message goes out, the first words) is
    // followed once the glide ends: the glide stops at the end it was given. It glides on to the new end, never
    // jumps there; what grows during that second glide (words streaming in) is caught up at once after it.
    // Only when the end did move: new rows report their first size during every glide, and a second glide for
    // nothing would hold what grows in its 600ms (the first words of a reply) for one jump at its end.
    let later: ReturnType<typeof setTimeout> | undefined;
    // When the glide this observer started itself ends.
    let ownGlide = 0;
    const pin = (afterGlide = false) => {
      if (!stick.current) return;
      if (openLine.current) {
        if (Date.now() > openLine.current.until) openLine.current = null;
        else if (landAtLineRef.current()) return;
      }
      const wait = autoScrollUntil.current - Date.now();
      clearTimeout(later);
      if (wait > 0) later = setTimeout(() => pin(true), wait);
      else if (
        afterGlide &&
        autoScrollUntil.current !== ownGlide &&
        el.scrollHeight - el.clientHeight > glideEnd.current + 1
      ) {
        followRef.current(true);
        ownGlide = autoScrollUntil.current;
      } else followRef.current();
    };
    // Reading further up in a browser with no scroll anchoring: rows drawn late above the top edge would push what
    // is on screen down, so the list moves by as much (`anchorShift`). Pinned to the end, `pin` already follows.
    const heights = anchorsScroll() ? null : new WeakMap<Element, number>();
    const hold = (entries: ResizeObserverEntry[]) => {
      if (!heights) return;
      const changed: { target: HTMLElement; before: number; after: number }[] = [];
      for (const { target } of entries) {
        if (!(target instanceof HTMLElement) || target === el) continue;
        const before = heights.get(target);
        const after = target.offsetHeight;
        heights.set(target, after);
        if (before !== undefined && before !== after) changed.push({ target, before, after });
      }
      // In the list's order: rows at the same top (one folded to nothing) are told apart only by it (`anchorShift`).
      changed.sort((a, b) => (a.target.compareDocumentPosition(b.target) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
      const listTop = el.getBoundingClientRect().top - el.scrollTop;
      const resized: RowResize[] = changed.map(({ target, before, after }) => ({
        top: target.getBoundingClientRect().top - listTop,
        before,
        after,
      }));
      if (stick.current || Date.now() < autoScrollUntil.current) return;
      const shift = anchorShift(resized, el.scrollTop);
      if (shift !== 0) el.scrollTop += shift;
    };
    // What stands above the list folding away (the day's greeting, a bar) moves its top edge up: read further up, the
    // words on screen stay where they are. Only up: what appears above it as the conversation opens is where the
    // opening lands it. Pinned to the end, `pin` keeps the newest message in place.
    // In the page's own terms: the window moving (Safari pushing the page up for the keyboard) folds nothing.
    const edge = () => el.getBoundingClientRect().top + window.scrollY;
    let top: number | null = stick.current ? null : edge();
    const keep = () => {
      if (stick.current || Date.now() < autoScrollUntil.current) {
        top = null;
        return;
      }
      const now = edge();
      if (top !== null && now < top) el.scrollTop -= top - now;
      top = now;
    };
    // Still deciding where the conversation opens: every resize lands it again from the end (`follow`), and the
    // decision holds once nothing moved for a while.
    let settle: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      deciding.current = false;
    };
    const byPerson = () => {
      done();
      openLine.current = null;
    };
    const cap = setTimeout(done, OPEN_DECIDE_MS);
    // Still coming: a picture in or near view that hasn't loaded (a cold load's covers, faces), or the fonts. The
    // decision doesn't settle while they come; each one that loads decides again (`load` below).
    const pending = () => {
      if (document.fonts?.status === "loading") return true;
      const box = el.getBoundingClientRect();
      return Array.from(el.querySelectorAll("img")).some((img) => {
        if (img.complete) return false;
        const r = img.getBoundingClientRect();
        return r.bottom > box.top - box.height && r.top < box.bottom + box.height;
      });
    };
    const decide = () => {
      if (!deciding.current) return false;
      if (!groupOpening.current || lastGesture.current > openedAt.current) {
        done();
        return false;
      }
      stick.current = true;
      followRef.current();
      clearTimeout(settle);
      if (readyAt.current && !pending()) settle = setTimeout(done, OPEN_SETTLE_MS);
      return true;
    };
    const loaded = () => {
      decide();
    };
    el.addEventListener("load", loaded, true);
    el.addEventListener("error", loaded, true);
    void document.fonts?.ready.then(loaded);
    // Anything the person does on the page (a press, a key, the wheel, a finger: "Ver mais", a message sent) ends the
    // decision there: from then on the list is theirs.
    const PERSON = ["pointerdown", "keydown", "wheel", "touchstart", "click"] as const;
    for (const type of PERSON) window.addEventListener(type, byPerson, { capture: true, passive: true });
    const ro = new ResizeObserver((entries) => {
      keep();
      hold(entries);
      if (decide()) return;
      pin();
    });
    for (const child of Array.from(el.children)) ro.observe(child);
    ro.observe(el);
    // Only rows that came in are watched (observing every row again on each change cost a pass per delta).
    const mo =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((records) => {
            for (const r of records) {
              for (const n of Array.from(r.addedNodes)) if (n instanceof Element) ro.observe(n);
              for (const n of Array.from(r.removedNodes)) if (n instanceof Element) ro.unobserve(n);
            }
          });
    mo?.observe(el, { childList: true });
    return () => {
      clearTimeout(later);
      clearTimeout(settle);
      clearTimeout(cap);
      el.removeEventListener("load", loaded, true);
      el.removeEventListener("error", loaded, true);
      for (const type of PERSON) window.removeEventListener(type, byPerson, { capture: true });
      ro.disconnect();
      mo?.disconnect();
    };
  }, [isMember]);
  const lastKey = timeline.at(-1)?.key;
  const previousLastKey = useRef(lastKey);
  /** The person asked for the end (the round button, "Fim da resposta", a correction sent). */
  const toBottom = (smooth = false) => {
    markRead();
    setFar(false);
    const el = scroller.current;
    if (el) {
      if (smooth && !reducedMotion && typeof el.scrollTo === "function") {
        autoScrollUntil.current = Date.now() + 600;
        glideEnd.current = el.scrollHeight - el.clientHeight;
        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      } else el.scrollTop = el.scrollHeight;
    }
    stick.current = true;
    setHold(false);
    clearUnseen();
  };
  // Another session in front (a tab of the header gone to, "Nova sessão"; docs/adr/doug-0056-conversation-sessions.md):
  // its messages replace the others in the same list, so it opens as a conversation does, at once: at the "Novas" line
  // when something came in it after the person last saw it, else at its end. Read as rows arriving, the list glided
  // down through the whole session from wherever the swap left it. A list with no session yet (still reading it) is no
  // switch: where the conversation opened stays. A switch is a change of tab (its chain's root, which keeps its key
  // while the person goes back and forth): the tab shows before the server answers, and its answer, a session of the
  // same tab, lands nothing again.
  const sessionTab = session && sessionList ? sessionRootKey(session, sessionList) : null;
  const shownTab = useRef<string | null>(sessionTab);
  // When the person left each tab: what came in it after that is new to them.
  const tabLeftAt = useRef(new Map<string, string>());
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a switch of tab lands it again
  useLayoutEffect(() => {
    if (!sessionTab) return;
    const before = shownTab.current;
    shownTab.current = sessionTab;
    if (!before || before === sessionTab || thread) return;
    tabLeftAt.current.set(before, new Date().toISOString());
    openedAt.current = Date.now();
    readyAt.current = Date.now();
    letGo();
    setHold(false);
    lastScrollTop.current = null;
    // What the list showed before is no "Novas" here.
    unseenFromRef.current = null;
    dropDividerTimers();
    dividerOn.current = false;
    setUnseenFrom(null);
    setUnseenRun(false);
    setDivider(null);
    catchUp.current = false;
    // The rows swapped in are this tab's, not arrivals: the effect below finds nothing new in them.
    previousLastKey.current = lastKey;
    previousKeys.current = new Set(timeline.map((i) => i.key));
    previousSlots.current = slotsKey;
    // Seen in this page: since it was left; never: since the last read mark the conversation opened with.
    const seenUntil = (sessionTab ? tabLeftAt.current.get(sessionTab) : undefined) ?? openedUnread.at;
    const items = timeline.flatMap((i) => (i.kind === "message" ? [i] : []));
    const unread = seenUntil
      ? firstUnreadId(
          items.map((i) => i.message),
          seenUntil,
          me.user.id,
        )
      : null;
    const key = unread ? items.find((i) => i.message.id === unread)?.key : undefined;
    openLine.current = key && unread ? { key, id: unread, until: Date.now() + OPEN_DECIDE_MS } : null;
    if (key) {
      stick.current = false;
      landingAtRead.current = true;
      catchUp.current = true;
      markUnseen(key);
      return;
    }
    stick.current = true;
    follow();
  }, [sessionTab]);
  const previousSlots = useRef(slotsKey);
  const previousKeys = useRef<ReadonlySet<string>>(new Set());
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll whenever rows or agents' blocks come
  useLayoutEffect(() => {
    // A new row glides down (streaming text is followed by the ResizeObserver above).
    // Not while the channel is still loading (first page, thread replies): that lands at once.
    const before = previousLastKey.current;
    const newRow = before !== lastKey;
    const settled = before !== undefined && Date.now() - openedAt.current > 1500;
    previousLastKey.current = lastKey;
    const keysBefore = previousKeys.current;
    previousKeys.current = new Set(timeline.map((i) => i.key));
    const blocks = previousSlots.current.split(" ");
    const shown = slotsKey.split(" ");
    const newBlock = shown.some((k) => k && !blocks.includes(k));
    // Runs whose block just went: each one's message can sit above rows that came after it (`PLACE_KEPT_MS`).
    const gone = new Set(
      [...runKeys.current].flatMap(([runId, key]) => (blocks.includes(key) && !shown.includes(key) ? [runId] : [])),
    );
    previousSlots.current = slotsKey;
    if (scroller.current) measureFar(scroller.current);
    if (stick.current) follow((newRow || newBlock) && settled);
    else {
      const landed = gone.size > 0 ? landedKey(timeline, blockRowByRun(timeline, new Set()), gone, keysBefore) : null;
      const first = earlierKey(timeline, newRow ? firstNewKey(timeline, before) : null, landed);
      if (first) {
        const drawn = unseenFromRef.current !== null;
        markUnseen(
          first,
          drawn && first !== unseenFromRef.current && earlierKey(timeline, unseenFromRef.current, first) === first,
        );
        // Nobody reading up there (and not holding a long answer at its start): go to what is new once drawn.
        if (settled && !holdingRef.current && idleAway()) {
          if (drawn) openUnseen();
          else catchUp.current = true;
        }
      }
      if (newBlock) setUnseenRun(true);
    }
  }, [lastKey, slotsKey]);

  // Which agents' blocks are on screen: the line above the composer speaks only for those out of view.
  // By run: a "pensando…" hands its block (same key) to the real run, and that run must count as in view.
  // A block's row draws only once it has something to show (`RunBlock`, `rowShows`): then it is measured again.
  const [rowsDrawn, setRowsDrawn] = useState(0);
  const rowDrawn = useCallback(() => setRowsDrawn((n) => n + 1), []);
  const inView = useBlocksInView(scroller, `${slots.map((x) => x.runId).join(" ")} ${rowsDrawn}`);
  const outOfView = useMemo(() => (runId: string) => !inView.has(runId), [inView]);
  // Requests waiting for you that scrolled out of view: the same line says so first (waiting beats working).
  // Their cards register with this view's scroller (`RowsProvider` around it, not around the panels).
  const [askRegistry] = useState(createAskRegistry);
  const asksOutAll = useAsksOutOfView(scroller, askRegistry, isMember);
  // The request the dock above the composer shows: the bar doesn't say it a second time.
  const [docked, setDocked] = useState<string | null>(null);
  const asksOut = useMemo(
    () => (docked ? asksOutAll.filter((a) => a.id !== docked) : asksOutAll),
    [asksOutAll, docked],
  );
  // …and all of them, in view or not: the bar says a hand-off waits on me from them.
  const pendingAsks = usePendingAsks(askRegistry);
  const [reviewId, setReviewId] = useState<string | null>(null);
  // A proposal leaves the scroll position and follow mode intact. Other requests go to the card as before.
  const seeAsk = (id: string) => {
    const review = pendingAsks.find((ask) => ask.id === id)?.review;
    if (review) return setReviewId(id);
    letGo();
    showRequest(scroller.current, id, !reducedMotion);
  };
  // …and what waits on me here with its card not loaded (older, or in a thread): the line counts it and goes to the
  // oldest (ADR 0172).
  const waitingOnMe = useWaitingOnMe(org.id).data?.items;
  const loadedIds = useMemo(
    () => new Set(timeline.flatMap((i) => (i.kind === "message" ? [i.message.id] : []))),
    [timeline],
  );
  const activeLongWorks = useMemo(
    () => (thread ? background.active : conversationWorks(channelList?.visible ?? [], null).active),
    [thread, background, channelList?.visible],
  );
  // Archived or read-only thread: the panel shows its works but cannot stop them; the channel keeps its Stop.
  const workStopsAllowed = !thread || (thread.state !== "archived" && !org.deletion && channel.can?.post !== false);
  // In a thread's conversation the active work strip owns the work's Stop; the line under the anchor hides its copy.
  const stripStopRunIds = useMemo(() => {
    if (!thread) return EMPTY_STRINGS;
    const ids = activeLongWorks.flatMap((w) => (w.runId && workMayStop(w) ? [w.runId] : []));
    return ids.length > 0 ? ids : EMPTY_STRINGS;
  }, [thread, activeLongWorks, workMayStop]);
  // Safety net for background works left showing after a missed WebSocket event while the tab stayed visible:
  // reconcile against `/active-runs` once a minute while any active work strip is mounted (zero traffic when none or hidden).
  const activeWorkKey = activeLongWorks.map((w) => `${w.id}:${w.runId ?? ""}`).join(",");
  useEffect(() => {
    if (!activeWorkKey) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const run = () => {
      if (pageVisible()) void reconcileChannelRuns(api, live, org.id, channel.id, undefined, qc);
    };
    const sync = () => {
      if (pageVisible()) {
        if (!timer) timer = setInterval(run, 60_000);
      } else if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    sync();
    const off = onPageVisibleChange(sync);
    return () => {
      off();
      if (timer) clearInterval(timer);
    };
  }, [activeWorkKey, api, live, org.id, channel.id, qc]);
  const startSession = useStartSession(org.id, channel.id);
  const waitingHere = useMemo(
    () => (isMember ? waitingAway(waitingOnMe, channel.id, thread?.id ?? null, loadedIds, sessionFloor) : []),
    [isMember, waitingOnMe, channel.id, thread?.id, loadedIds, sessionFloor],
  );
  const openNotification = useNotificationOpener();
  const seeWaiting = (item: WaitingItem) => {
    const { messageId, threadId } = item.source;
    if (messageId && (!threadId || threadId === thread?.id)) jumpTo(messageId);
    else openNotification(waitingNotification(item), org.id);
  };
  // A DM with an agent: its tasks (ADR 0128), a pill in the header while it has any, opening them in the side panel.
  const tasksAgentId = chrome?.dmAgentId && !thread ? chrome.dmAgentId : null;
  // A pane open beside the conversation on a wide window (`SidePanel`'s `dock`) takes the right column: the DM's side
  // and the members column step aside while it is open, so the conversation never shares the row with two columns.
  // A thread never docks: it opens over the page, large, as it always did (the owner, 24 November 2026: beside the
  // conversation it was too narrow to read).
  // A DM with an agent beside a docked pane (a wide window): the agent's page opens under the pane's Ajustes, for who may
  // see it, instead of a panel of its own over the conversation. One pane says what the agent does and how it is set up.
  const paneAgent =
    chrome?.dmAgentId && !thread && !dmSidebar.compact ? dir.agentById.get(chrome.dmAgentId) : undefined;
  const paneHoldsPage = Boolean(paneAgent && (isRightHand(paneAgent) || seesDetails(paneAgent)));
  const profileInPane = Boolean(paneHoldsPage && profile && profile.agentId === paneAgent?.id);
  const floatingProfile = profileInPane ? null : profile;
  const openGoogleTarget = useMemo(() => {
    const shown =
      !floatingProfile && !(tasksOpen && tasksAgentId) && !panel && !searchOpen && !threadsOpen ? docPanel : null;
    if (!shown) return null;
    if (activeGoogleFile && activeGoogleFile.key === shown.key) return activeGoogleFile;
    const linked = shown.target.url ? googleFileLinkOf(shown.target.url) : null;
    if (!linked) return null;
    return {
      key: shown.key,
      url: linked.url,
      kind: linked.kind,
      title: shown.target.title || t(`approval.googleDoc.kind.${linked.kind}`),
    };
  }, [floatingProfile, tasksOpen, tasksAgentId, panel, searchOpen, threadsOpen, docPanel, activeGoogleFile, t]);
  useEffect(() => {
    if (!openGoogleTarget || (dismissedGoogleFileKey && dismissedGoogleFileKey !== openGoogleTarget.key)) {
      setDismissedGoogleFileKey(null);
    }
  }, [openGoogleTarget, dismissedGoogleFileKey]);
  const activeOpenGoogleFile =
    openGoogleTarget && dismissedGoogleFileKey !== openGoogleTarget.key ? openGoogleTarget : null;
  const googleFileBar = useMemo(
    () =>
      activeOpenGoogleFile ? (
        <GoogleFileOpenBar
          file={activeOpenGoogleFile}
          onDrop={() => {
            setDismissedGoogleFileKey(activeOpenGoogleFile.key);
            composer.current?.focus();
          }}
        />
      ) : null,
    [activeOpenGoogleFile],
  );
  const panelDocked =
    useDockPanels() &&
    Boolean(
      floatingProfile ||
        (tasksOpen && tasksAgentId) ||
        (searchOpen && !panel) ||
        (threadsOpen && !panel) ||
        (docPanel && !panel),
    );
  // Asked every 15 s: a pill beside the conversation (its work there comes live), not the page that follows every
  // task (3 s). Each ask reads the whole workspace's tasks, and an agent's DM is the screen most often left open.
  const taskView = useTaskManager(org.id, {
    since: todayStart(),
    enabled: Boolean(tasksAgentId) && isMember,
    pollMs: 15_000,
  });
  const agentTasks = useMemo(
    () => (tasksAgentId ? tasksOf(taskView.data?.tasks ?? [], tasksAgentId) : []),
    [taskView.data, tasksAgentId],
  );
  /** "Ver" on that line: back to the agent's block. */
  const seeRun = (runId: string) => {
    const row = Array.from(scroller.current?.querySelectorAll<HTMLElement>("[data-run-id]") ?? []).find(
      (el) => el.dataset.runId === runId,
    );
    row?.scrollIntoView?.({ block: "end", behavior: reducedMotion ? "auto" : "smooth" });
  };

  // Dev only: "click → first paint of messages".
  const fromCache = useRef(messages.data !== undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reports once the rows (or an empty channel) are on screen
  useEffect(() => {
    if (timeline.length > 0 || serverRead) reportPainted(channel.id, channel.name, fromCache.current);
  }, [timeline.length > 0, serverRead, channel.id, channel.name]);

  // `[[` in the composer links wiki pages.
  const wikiPages = useWikiTree(org.id, secondaryReady);
  const dmAgent = chrome?.dmAgentId ? dir.agentById.get(chrome.dmAgentId) : undefined;
  usePrewarmHint(
    channel.id,
    thread?.id,
    dmAgent?.brain?.kind === "claude_code" && !chrome?.locked ? dmAgent.id : undefined,
  );
  // A phone's composer says "Fale com o grupo" in a group: its name, cut, read "Fale com Café Aur…".
  const narrow = useMediaQuery(COMPACT_QUERY);
  const look = useConversationLook(
    Boolean(chrome?.dm || thread?.channelKind === "dm"),
    dmAgent ? colorOf(dmAgent) : undefined,
  );
  const namedLook = useMemo(() => ({ ...look, names: true, faces: true }), [look]);
  // Only a conversation that names its authors (a group) opens on the person's own message: a DM decides at once.
  groupOpening.current = look.names !== false;
  // "/" commands, for the DM agent or the channel's suggested agent.
  const commandAgent = dmAgent ?? suggestedAgent;
  const navigateTo = useNavigate();
  const commandPrefix = dmAgent || !commandAgent ? "" : `@${commandAgent.handle} `;
  // Mission commands (English, like the server's): `/mission` anywhere with an agent; the rest in a mission's thread.
  const threadMission = useThreadMission(org.id, thread?.id);
  const homeMission = threadMission.data && isOpenMission(threadMission.data) ? threadMission.data : null;
  const createMission = useCreateMission(org.id);
  const missionControl = useMissionControl(org.id);
  const agentSkills = useAgentSkills(org.id, commandAgent?.id ?? "", Boolean(commandAgent));
  const compactConversation = useCompactConversation(org.id, channel.id);
  const setRonda = useSetRonda(org.id, commandAgent?.id ?? "");
  const runCommandRef = useRef<(text: string) => Promise<boolean>>(async () => false);
  const commandAgentName = commandAgent?.name ?? "";
  const hasCommandAgent = Boolean(commandAgent);
  const homeMissionCanAct = homeMission?.canAct ?? false;
  const homeMissionStatus = homeMission?.status ?? null;
  const commands = useMemo<ComposerCommand[]>(() => {
    const cg = agentGrammar(commandAgentName);
    const list: ComposerCommand[] = hasCommandAgent
      ? [
          {
            key: "report",
            label: t("composer.report"),
            description: t("composer.reportText", cg),
            leading: <Icon name="document" size={16} />,
            insert: `${commandPrefix}${t("composer.reportInsert")}`,
          },
          {
            key: "routine",
            label: t("composer.routine"),
            description: t("composer.routineText"),
            leading: <Icon name="routines" size={16} />,
            // The command's names before the lay words (`/rotina`, `/routine`) still find it for people used to them.
            aliases: ["/rotina", "/routine"],
            insert: "",
            onPick: () => void navigateTo({ to: "/org/$orgId/routines", params: { orgId: org.id } }),
          },
          {
            key: "pc",
            label: t("composer.pc"),
            description: t("composer.pcText", cg),
            leading: <Icon name="code" size={16} />,
            insert: `${commandPrefix}${t("composer.pcInsert")}`,
          },
        ]
      : [];
    if (hasCommandAgent && homeMissionStatus === null) {
      list.push({
        key: "mission",
        label: "/mission",
        description: t("missions.commands.mission"),
        leading: <Icon name="flag" size={16} />,
        insert: "/mission ",
      });
    }
    if (homeMissionStatus !== null) {
      const run = (text: string) => () => void runCommandRef.current(text);
      list.push(
        ...[
          { key: "summary" as const, icon: "layers" as const, show: true },
          { key: "plan" as const, icon: "document" as const, show: true },
          { key: "pause" as const, icon: "pause" as const, show: homeMissionCanAct && homeMissionStatus === "active" },
          { key: "resume" as const, icon: "play" as const, show: homeMissionCanAct && homeMissionStatus === "paused" },
          { key: "stop" as const, icon: "stop" as const, show: homeMissionCanAct && homeMissionStatus !== "proposed" },
        ]
          .filter((c) => c.show)
          .map((c) => ({
            key: c.key,
            label: `/${c.key}`,
            description: t(`missions.commands.${c.key}`),
            leading: <Icon name={c.icon} size={16} />,
            ...(c.key === "stop" ? { insert: "/stop" } : { insert: "", onPick: run(`/${c.key}`) }),
          })),
      );
    }
    for (const meta of COMPOSER_SLASH_COMMANDS) {
      if (AGENT_REQUIRED_SLASH.has(meta.id) && !hasCommandAgent) continue;
      if (SESSION_REQUIRED_SLASH.has(meta.id) && !hasAgents) continue;
      list.push({
        key: `slash:${meta.id}`,
        label: meta.command,
        description: t(`composer.slash.${meta.id}`),
        leading: <Icon name={SLASH_ICONS[meta.id]} size={16} />,
        ...(meta.argsHint ? { hint: meta.argsHint } : {}),
        ...(meta.aliases ? { aliases: [...meta.aliases] } : {}),
        ...(meta.keywords ? { keywords: [...meta.keywords] } : {}),
        ...(meta.id === "skill"
          ? { insert: "/skill:", keepOpen: true }
          : IMMEDIATE_SLASH.has(meta.id)
            ? { insert: "", onPick: () => void runCommandRef.current(meta.command) }
            : { insert: `${meta.command} ` }),
      });
    }
    return list;
  }, [
    commandAgentName,
    hasCommandAgent,
    commandPrefix,
    t,
    navigateTo,
    org.id,
    homeMissionStatus,
    homeMissionCanAct,
    hasAgents,
  ]);
  const reloadSkillsNow = () => {
    void qc.invalidateQueries({ queryKey: keys.skills(org.id) });
    if (commandAgent) void qc.invalidateQueries({ queryKey: keys.agentSkills(org.id, commandAgent.id) });
    void api.skills.computer?.(org.id).catch(() => null);
    toast.show(t("composer.slash.toast.skillsReloaded"));
  };
  const invalidateAgentBrain = (agentId: string) => {
    void qc.invalidateQueries({ queryKey: keys.agentBrain(org.id, agentId) });
    void qc.invalidateQueries({ queryKey: keys.agents(org.id) });
    void qc.invalidateQueries({ queryKey: ["org", org.id, "channel", channel.id, "context-status"] });
  };
  /** `/mission`, `/stop`, `/pause`, `/resume`, `/summary`, `/plan` and T3 Code slash commands. True when handled. */
  async function runCommand(text: string): Promise<boolean> {
    const cmd = parseMissionCommand(text);
    if (cmd) {
      setDraft("");
      if (cmd.command === "mission") {
        const named = mentioned(cmd.arg)[0];
        const agentId = named ?? dmAgent?.id ?? (talkable.length === 1 ? talkable[0]?.id : undefined);
        if (!agentId) {
          setMissionDraft(cmd.arg);
          return true;
        }
        createMission.mutate(
          { agentId, goal: cmd.arg, ...(thread ? { threadId: thread.id } : { channelId: channel.id }) },
          {
            onSuccess: (mission) => {
              toast.show(t("missions.new.created", { name: dir.agentById.get(agentId)?.name ?? "" }));
              if (mission.threadId !== thread?.id) {
                void navigateTo({
                  to: "/org/$orgId/threads/$threadId",
                  params: { orgId: org.id, threadId: mission.threadId },
                });
              }
            },
            onError: (error) => toast.show(errorText(t, error), "error"),
          },
        );
        return true;
      }
      const mission = threadMission.data;
      if (!mission) {
        toast.show(t("missions.commands.noMission"), "error");
        return true;
      }
      if (cmd.command === "summary" || cmd.command === "plan") {
        setEphemeral({ kind: cmd.command, missionId: mission.id });
        return true;
      }
      const action = cmd.command;
      missionControl.mutate(
        { missionId: mission.id, action },
        {
          onSuccess: (out) =>
            toast.show(
              action === "stop"
                ? t("missions.toast.stopped", { count: out.canceledTasks ?? 0 })
                : t(`missions.toast.${action}`),
            ),
          onError: (error) => toast.show(errorText(t, error), "error"),
        },
      );
      return true;
    }

    const chatCmd = parseChatCommand(text);
    if (!chatCmd) return false;
    if (chatCmd.command === "skill" && chatCmd.skillSlug) return false;
    setDraft("");

    switch (chatCmd.command) {
      case "compact": {
        compactConversation.mutate(
          {
            threadId: thread?.id ?? null,
            agentId: commandAgent?.id ?? null,
            instructions: chatCmd.arg || null,
          },
          {
            onSuccess: (res) => toast.show(t(`composer.slash.toast.compact.${res.mode}`)),
            onError: (error) => toast.show(errorText(t, error), "error"),
          },
        );
        return true;
      }
      case "autocompact": {
        if (!chatCmd.arg || !commandAgent) {
          setSlashCard({ kind: "context", agentId: commandAgent?.id });
          return true;
        }
        const raw = chatCmd.arg.toLowerCase();
        const limitMap: Record<string, ContextLimit> = {
          "200k": 200_000,
          "200000": 200_000,
          "400k": 400_000,
          "400000": 400_000,
          "1m": 1_000_000,
          "1000000": 1_000_000,
        };
        const patch =
          raw === "on"
            ? { autoCompact: true }
            : raw === "off"
              ? { autoCompact: false }
              : raw === "auto" || raw === "default"
                ? { autoCompact: true, contextTokens: null }
                : limitMap[raw]
                  ? { autoCompact: true, contextTokens: limitMap[raw] }
                  : null;
        if (!patch) {
          setSlashCard({ kind: "context", agentId: commandAgent.id });
          return true;
        }
        try {
          await api.agents.setBrain(org.id, commandAgent.id, patch);
          invalidateAgentBrain(commandAgent.id);
          toast.show(
            t(
              patch.autoCompact === false
                ? "composer.slash.toast.autoCompactOff"
                : "composer.slash.toast.autoCompactOn",
            ),
          );
        } catch (error) {
          toast.show(errorText(t, error), "error");
        }
        return true;
      }
      case "context":
        setSlashCard({ kind: "context", agentId: commandAgent?.id });
        return true;
      case "skill":
        setSlashCard({
          kind: "skills",
          agentId: commandAgent?.id,
          ...(chatCmd.arg ? { filter: chatCmd.arg } : {}),
        });
        return true;
      case "reload-skills":
        reloadSkillsNow();
        return true;
      case "fast": {
        if (!commandAgent) {
          toast.show(t("slashCard.common.noAgent"), "error");
          return true;
        }
        const arg = chatCmd.arg.toLowerCase();
        try {
          const brain = await api.agents.brain(org.id, commandAgent.id);
          if (arg === "status") {
            toast.show(t(brain.speed === "fast" ? "composer.slash.toast.fastOn" : "composer.slash.toast.fastOff"));
            return true;
          }
          const nextSpeed =
            arg === "on" ? "fast" : arg === "off" ? "standard" : brain.speed === "fast" ? "standard" : "fast";
          await api.agents.setBrain(org.id, commandAgent.id, { speed: nextSpeed });
          invalidateAgentBrain(commandAgent.id);
          toast.show(
            nextSpeed === "fast" && !viewSpeedFits(brain)
              ? t("composer.slash.toast.fastSavedNotApplied")
              : t(nextSpeed === "fast" ? "composer.slash.toast.fastOn" : "composer.slash.toast.fastOff"),
          );
        } catch (error) {
          toast.show(errorText(t, error), "error");
        }
        return true;
      }
      case "mcp":
        setSlashCard({ kind: "mcp", agentId: commandAgent?.id, ...(chatCmd.arg ? { filter: chatCmd.arg } : {}) });
        return true;
      case "watch": {
        const rondaMatch = /^ronda\s+(off|daily|three_daily|hourly)$/i.exec(chatCmd.arg);
        const rawSchedule = rondaMatch?.[1]?.toLowerCase();
        if (rawSchedule && commandAgent) {
          const schedule = rawSchedule as "off" | "daily" | "three_daily" | "hourly";
          setRonda.mutate(
            { schedule },
            {
              onSuccess: () =>
                toast.show(
                  t("composer.slash.toast.watchRonda", { schedule: t(`slashCard.watch.schedule.${schedule}`) }),
                ),
              onError: (error) => toast.show(errorText(t, error), "error"),
            },
          );
          return true;
        }
        if (chatCmd.arg && commandAgent) {
          toBottom(true);
          send(`${commandPrefix}${chatCmd.arg}`, thread ? thread.id : null);
          return true;
        }
        setSlashCard({ kind: "watch", agentId: commandAgent?.id });
        return true;
      }
      case "model": {
        if (!commandAgent) {
          toast.show(t("slashCard.common.noAgent"), "error");
          return true;
        }
        if (!chatCmd.arg) {
          setModelDialogAgent(commandAgent);
          return true;
        }
        try {
          const brain = await api.agents.brain(org.id, commandAgent.id);
          if (brain.brain === "model") {
            await api.agents.update(org.id, commandAgent.id, { model: chatCmd.arg });
          } else {
            await api.agents.setBrain(org.id, commandAgent.id, { model: chatCmd.arg });
          }
          invalidateAgentBrain(commandAgent.id);
          toast.show(t("composer.slash.toast.modelUpdated", { model: chatCmd.arg }));
        } catch (error) {
          toast.show(errorText(t, error), "error");
        }
        return true;
      }
      case "effort": {
        if (!commandAgent) {
          toast.show(t("slashCard.common.noAgent"), "error");
          return true;
        }
        const level = chatCmd.arg.toLowerCase();
        if (!level || !["low", "medium", "high", "xhigh", "max", "auto"].includes(level)) {
          setSlashCard({ kind: "effort", agentId: commandAgent.id });
          return true;
        }
        try {
          await api.agents.setBrain(org.id, commandAgent.id, { effort: level as BrainEffortSetting });
          invalidateAgentBrain(commandAgent.id);
          toast.show(t("composer.slash.toast.effortUpdated", { effort: level }));
        } catch (error) {
          toast.show(errorText(t, error), "error");
        }
        return true;
      }
      case "new":
      case "clear":
        if (chrome?.newTab) {
          try {
            await chrome.newTab(chatCmd.arg ? `${commandPrefix}${chatCmd.arg}` : undefined);
          } catch (error) {
            toast.show(errorText(t, error), "error");
          }
          return true;
        }
        startSession.mutate(undefined, {
          onSuccess: () => {
            setSlashCard(null);
            setEphemeral(null);
            setQuote(null);
            setMissionReply(null);
            setPanel(null);
            if (thread && !chrome?.panel) {
              if (chrome?.dmAgentId) {
                void navigateTo({
                  to: "/org/$orgId/dm/agent/$agentId",
                  params: { orgId: org.id, agentId: chrome.dmAgentId },
                });
              } else if (chrome?.dmPersonId) {
                void navigateTo({
                  to: "/org/$orgId/dm/person/$userId",
                  params: { orgId: org.id, userId: chrome.dmPersonId },
                });
              } else {
                void navigateTo({ to: "/org/$orgId/c/$channelId", params: { orgId: org.id, channelId: channel.id } });
              }
            } else if (chatCmd.arg) {
              toBottom(true);
              send(`${commandPrefix}${chatCmd.arg}`, null);
            } else {
              requestAnimationFrame(() => composer.current?.focus());
            }
            toast.show(t("composer.slash.toast.cleared"));
          },
          onError: (error) => toast.show(errorText(t, error), "error"),
        });
        return true;
      case "side": {
        if (!chatCmd.arg) {
          setDraft("/side ");
          composer.current?.focus();
          return true;
        }
        const rootId = thread ? thread.id : lastId;
        const meta: Record<string, unknown> = { [OPEN_THREAD]: true };
        toBottom(true);
        send(`${commandPrefix}${chatCmd.arg}`, rootId ?? null, meta);
        if (!thread && rootId && !chrome?.panel) setPanel({ id: rootId, reply: false });
        return true;
      }
      case "usage":
        setSlashCard({ kind: "usage", agentId: commandAgent?.id });
        return true;
      case "cost":
        setSlashCard({ kind: "cost", agentId: commandAgent?.id });
        return true;
      case "goal": {
        const lower = chatCmd.arg.toLowerCase();
        if (!chatCmd.arg || lower === "show") {
          setSlashCard({ kind: "goal", agentId: commandAgent?.id });
          return true;
        }
        if (homeMission && (lower === "pause" || lower === "resume" || lower === "stop")) {
          const action = lower;
          missionControl.mutate(
            { missionId: homeMission.id, action },
            {
              onSuccess: (out) =>
                toast.show(
                  action === "stop"
                    ? t("missions.toast.stopped", { count: out.canceledTasks ?? 0 })
                    : t(`missions.toast.${action}`),
                ),
              onError: (error) => toast.show(errorText(t, error), "error"),
            },
          );
          return true;
        }
        const named = mentioned(chatCmd.arg)[0];
        const agentId = named ?? dmAgent?.id ?? (talkable.length === 1 ? talkable[0]?.id : undefined);
        if (!agentId) {
          setMissionDraft(chatCmd.arg);
          return true;
        }
        createMission.mutate(
          { agentId, goal: chatCmd.arg, ...(thread ? { threadId: thread.id } : { channelId: channel.id }) },
          {
            onSuccess: (mission) => {
              toast.show(t("missions.new.created", { name: dir.agentById.get(agentId)?.name ?? "" }));
              if (mission.threadId !== thread?.id) {
                void navigateTo({
                  to: "/org/$orgId/threads/$threadId",
                  params: { orgId: org.id, threadId: mission.threadId },
                });
              }
            },
            onError: (error) => toast.show(errorText(t, error), "error"),
          },
        );
        return true;
      }
      case "bug":
        void navigateTo({ to: "/reportabug" });
        return true;
    }
  }

  // Any new page of data (first load, refetch, cache → server) re-pins while at the bottom,
  // without waiting for observers (some environments have none).
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the data changes
  useLayoutEffect(() => {
    if (stick.current && Date.now() >= autoScrollUntil.current) follow();
  }, [messages.dataUpdatedAt, timeline.length]);

  // `?m=` (or a quote clicked): find the message (paging back up to FOCUS_MAX_PAGES), scroll to it,
  // highlight it once.
  const [focusTarget, setFocusTarget] = useState(focusMessageId);
  const [focusDone, setFocusDone] = useState(!focusMessageId);
  const focusPages = useRef(0);
  const jumping = useRef(false);
  const found = focusTarget ? timeline.some((i) => i.kind === "message" && i.message.id === focusTarget) : false;
  // biome-ignore lint/correctness/useExhaustiveDependencies: steps while the timeline grows
  useEffect(() => {
    if (focusDone || !focusTarget || !serverRead) return;
    if (found) {
      setFocusDone(true);
      // A search hit's Ir para: the message is there, so the panel over it goes (the header's field keeps the words).
      if (jumping.current && !panel) setSearchOpen(false);
      jumping.current = false;
      stick.current = false;
      highlightMessage(scroller.current, focusTarget);
      return;
    }
    // An approval that left the conversation (`useHiddenApprovals`) opens in Aprovações, where it stays.
    const left = hiddenApprovals.get(focusTarget);
    if (left?.reading) return;
    if (left) {
      setFocusDone(true);
      void navigateTo({
        to: "/org/$orgId/approvals",
        params: { orgId: org.id },
        search: { open: left.approvalId },
        // Opened by its link, the conversation isn't a step to come back through.
        replace: !jumping.current,
      });
      jumping.current = false;
      return;
    }
    // A thread view holds all it can show: nothing to page in.
    if (thread || olderState === "done" || olderState === "error" || focusPages.current >= FOCUS_MAX_PAGES) {
      // A cached page refreshing may still bring it.
      if (messages.isFetching) return;
      setFocusDone(true);
      if (olderState === "error") {
        jumping.current = false;
        toast.show(t("common.loadFailed"), "error");
        return;
      }
      // Pressed from here: the person stays where they were.
      if (jumping.current) {
        jumping.current = false;
        // A quote's original that's gone already says so: only a search hit may be gone by now.
        if (searchOpen) toast.show(t("channel.jumpMissing"), "error");
        else toast.show(t("channel.jumpTooFar"));
        return;
      }
      // Not here (or too far back): said, and at the bottom as usual.
      stick.current = true;
      toBottom();
      toast.show(t("channel.jumpMissing"), "error");
      return;
    }
    if (olderState === "idle") {
      focusPages.current += 1;
      loadOlder(FOCUS_PAGE);
    }
  }, [found, focusDone, focusTarget, serverRead, olderState, older.length, messages.isFetching, hiddenApprovals]);
  /** A quote was clicked: the original on screen, or paged in like `?m=`. */
  const jumpTo = (messageId: string) => {
    if (highlightMessage(scroller.current, messageId)) {
      stick.current = false;
      if (!panel) setSearchOpen(false);
      return;
    }
    focusPages.current = 0;
    jumping.current = true;
    setFocusTarget(messageId);
    setFocusDone(false);
  };
  // Opened with something unread that isn't at its end: a reply in a thread, one line under its root, maybe far
  // above. That root comes into view, highlighted, instead of an end with nothing new. Once, with what was unread
  // on opening (reading moves it).
  const [openedUnread] = useState(() => ({
    count: thread || focusMessageId || adjustThreadId ? 0 : (channel.unreadCount ?? dmRead?.unread ?? 0),
    at: channel.lastReadAt ?? dmRead?.lastReadAt,
  }));
  const threadLanded = useRef(openedUnread.count === 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the messages and the threads are in
  useEffect(() => {
    // The threads as the server has them now: a list kept from an earlier visit knows nothing of the new reply.
    if (threadLanded.current || !serverRead || !openThreads.isSuccess || openThreads.isFetching || !channelList) return;
    threadLanded.current = true;
    // A thread made from a range has no root in the conversation (its marker stands there).
    const threads = (openThreads.data?.threads ?? []).filter((x) => !x.context);
    const root = unreadThreadRootId(channelList.visible, threads, openedUnread.at, me.user.id);
    if (root) jumpTo(root);
  }, [serverRead, openThreads.isSuccess, openThreads.isFetching, channelList]);
  // A message link to this same conversation (a pill) changes only `?m=`: the page stays, so jump to it.
  const linked = useRef(focusMessageId);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new `?m=`
  useEffect(() => {
    if (!focusMessageId || focusMessageId === linked.current) return;
    linked.current = focusMessageId;
    jumpTo(focusMessageId);
  }, [focusMessageId]);

  // Files for the next message: uploaded to the Drive (this channel) right away; sending waits for them. Those already
  // in the Drive and not sent come back after a reload, for a day (`readDraftAttachments`); their thumbnails don't.
  const filesDraftKey = draftKeyOf(channel.id, thread?.id);
  const prints = usePrintQueue<File>(filesDraftKey);
  const [files, setFiles] = useState<PendingFile[]>(() =>
    readDraftAttachments(me.user.id, filesDraftKey).map((a, i) => ({
      key: `draft-${a.id}-${i}`,
      name: a.title || a.id,
      icon: fileIcon(a.title || a.id),
      size: a.size ?? 0,
      status: "done" as const,
      ref: { id: a.id, version: a.version, title: a.title },
    })),
  );
  useEffect(() => {
    writeDraftAttachments(
      me.user.id,
      filesDraftKey,
      files.flatMap((f) =>
        f.status === "done" && f.ref && f.ref.version !== undefined
          ? [
              {
                id: f.ref.id,
                version: f.ref.version,
                title: f.ref.title ?? f.name,
                ...(f.size > 0 ? { size: f.size } : {}),
              },
            ]
          : [],
      ),
    );
  }, [files, me.user.id, filesDraftKey]);
  const uploadFailed = useUploadFailed();
  // Thumbnails are object URLs: freed when a file leaves the composer and when the page goes.
  const previews = useRef(new Set<string>());
  const dropFiles = (keep: (f: PendingFile) => boolean) => {
    for (const f of files) {
      if (keep(f) || !f.preview) continue;
      objectUrls.revoke(f.preview);
      previews.current.delete(f.preview);
    }
    setFiles((prev) => prev.filter(keep));
  };
  useEffect(() => {
    const urls = previews.current;
    return () => {
      for (const url of urls) objectUrls.revoke(url);
      urls.clear();
    };
  }, []);
  const uploadAttachment = (
    key: string,
    file: File,
    group?: (file: File) => Promise<SameUploadRef>,
  ): Promise<boolean> => {
    const update = (patch: Partial<PendingFile>) =>
      setFiles((prev) => prev.map((f) => (f.key === key ? { ...f, ...patch } : f)));
    // The same bytes already in this conversation (renamed or not) attach as the file that is there: nothing uploads
    // (`lib/same-upload.ts`). What is hashed is what the print review let through, blurred or not.
    const sameFile = api.artifacts.sameFile;
    return reuseOrUpload({
      conversation: `${org.id}:${channel.id}`,
      size: file.size,
      hash: () => fileDigest(file),
      ...(sameFile ? { find: (sha256: string, size: number) => sameFile(org.id, channel.id, { sha256, size }) } : {}),
      upload: async () => {
        if (group) return group(file);
        const saved = await api.artifacts.upload(org.id, file, { channelId: channel.id });
        return { id: saved.id, version: saved.version, title: saved.title };
      },
    })
      .then(({ ref, reused }) => {
        update({ status: "done", ref });
        if (reused) toast.show(t("attachRecall.reused", { name: ref.title || file.name }));
        return true;
      })
      .catch((error) => {
        update({ status: "failed" });
        uploadFailed(error);
        return false;
      });
  };
  const retryFile = (key: string) => {
    const target = files.find((f) => f.key === key);
    if (!target?.file || target.status !== "failed") return;
    setFiles((prev) => prev.map((f) => (f.key === key ? { ...f, status: "uploading" } : f)));
    void uploadAttachment(key, target.file);
  };
  const retryFailedFiles = () => {
    const failed = files.filter((f) => f.status === "failed" && f.file);
    if (failed.length === 0) return;
    setFiles((prev) => prev.map((f) => (f.status === "failed" && f.file ? { ...f, status: "uploading" } : f)));
    for (const f of failed) if (f.file) void uploadAttachment(f.key, f.file);
  };
  const addFiles = (list: File[]): Promise<boolean>[] => {
    const room = MAX_ATTACHMENTS - files.length;
    if (list.length > room) toast.show(t("channel.tooManyFiles", { max: MAX_ATTACHMENTS }), "error");
    const jobs: Promise<boolean>[] = [];
    const batch = api.artifacts.uploadBatch;
    const group =
      batch && list.length > 1
        ? groupUploads(
            async (files) => {
              const { artifacts } = await batch(org.id, files, { channelId: channel.id });
              return artifacts.map(({ id, version, title }) => ({ id, version, title }));
            },
            async (file) => {
              const { id, version, title } = await api.artifacts.upload(org.id, file, { channelId: channel.id });
              return { id, version, title };
            },
          )
        : undefined;
    for (const file of list.slice(0, Math.max(0, room))) {
      if (!fitsUpload(file)) {
        toast.show(t("files.tooLarge", { name: file.name, max: MAX_UPLOAD_MB }), "error");
        continue;
      }
      const key = `${file.name}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const needsReview = printCandidate(file);
      setFiles((prev) => [
        ...prev,
        {
          key,
          name: file.name,
          icon: fileIcon(file.name, file.type),
          size: file.size,
          status: "uploading",
        },
      ]);
      const attach = (approved: File | null) => {
        if (!approved) {
          setFiles((previous) => previous.filter((item) => item.key !== key));
          return false;
        }
        const preview = previewKind(approved.type) === "image" ? (objectUrls.create(approved) ?? undefined) : undefined;
        if (preview) previews.current.add(preview);
        setFiles((previous) =>
          previous.map((item) =>
            item.key === key ? { ...item, file: approved, name: approved.name, size: approved.size, preview } : item,
          ),
        );
        return uploadAttachment(key, approved, group);
      };
      jobs.push(needsReview ? prints.review(file).then(attach) : Promise.resolve(attach(file)));
    }
    composer.current?.focus();
    return jobs;
  };
  // A draft past the length limit goes as a text file instead, which agents open like any other.
  const draftAsFile = () => {
    const snapshot = getDraft();
    const [job] = addFiles([new File([snapshot], t("channel.tooLong.fileName"), { type: "text/plain" })]);
    if (!job) return;
    setDraft("");
    void job.then((ok) => {
      if (!ok) setDraft((now) => (now ? joinDrafts(snapshot, now) : snapshot));
    });
  };
  // The whole conversation takes a drop, not only the composer's card: files attach as from the clip, any type, and a
  // link dragged from a page goes into the message as text. A drop on the composer stays its own (its files, or a
  // link the browser types into the box itself).
  const canCompose =
    !adjustThreadId &&
    !org.deletion &&
    !chrome?.composerReplacement &&
    !chrome?.locked &&
    isMember &&
    channel.can?.post !== false;
  const onConversationDragOver = (e: DragEvent) => {
    const types = Array.from(e.dataTransfer?.types ?? []);
    if (!types.includes("Files") && !types.includes("text/uri-list")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onConversationDrop = (e: DragEvent) => {
    if (e.defaultPrevented || (e.target instanceof Element && e.target.closest(".ac-composer"))) return;
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (dropped.length > 0) {
      e.preventDefault();
      addFiles(dropped);
      return;
    }
    const link = droppedLink(e.dataTransfer);
    if (!link) return;
    e.preventDefault();
    setDraft((old) => (old && !/\s$/.test(old) ? `${old} ${link}` : `${old}${link}`));
    composer.current?.focus();
  };
  // Files dropped anywhere else in the window (the sidebar, the header, the margins; on the Mac app as in the
  // browser) attach here too, while this conversation is open: nothing opens the file in place of the app. A drop a
  // zone of its own took (the composer, a board, the Drive) or one inside a dialog stays there. Only files: a link
  // dragged inside the app (a sidebar row) dropped outside the conversation does nothing.
  const windowDrop = useRef(addFiles);
  windowDrop.current = addFiles;
  useEffect(() => {
    if (!canCompose) return;
    const isFiles = (e: globalThis.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const elsewhere = (e: globalThis.DragEvent) =>
      e.defaultPrevented || (e.target instanceof Element && e.target.closest("[role='dialog'], [role='alertdialog']"));
    const over = (e: globalThis.DragEvent) => {
      if (!isFiles(e) || elsewhere(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const drop = (e: globalThis.DragEvent) => {
      if (!isFiles(e) || elsewhere(e)) return;
      const dropped = Array.from(e.dataTransfer?.files ?? []);
      if (dropped.length === 0) return;
      e.preventDefault();
      windowDrop.current(dropped);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [canCompose]);
  const attached = files.flatMap((f) => (f.status === "done" && f.ref ? [f.ref] : []));
  // A file of this conversation brought back (the clip that goes back in time, or the forgotten-file question): it is
  // already on the server, so it goes straight in as done. The same file twice stays once.
  const addRecalledFile = (ref: { id: string; version: number; title: string }) => {
    if (files.some((f) => f.ref?.id === ref.id)) return;
    if (files.length >= MAX_ATTACHMENTS) {
      toast.show(t("attachRecall.full"), "error");
      return;
    }
    setFiles((prev) => [
      ...prev,
      { key: `recall-${ref.id}`, name: ref.title, icon: fileIcon(ref.title), size: 0, status: "done", ref },
    ]);
    toast.show(t("attachRecall.addedFile", { name: ref.title }));
    composer.current?.focus();
  };
  const recallMessages = useMemo(
    () =>
      [...(thread ? [] : older), ...(messages.data ?? [])].map((m) => ({
        id: m.id,
        body: m.body,
        createdAt: m.createdAt,
        local: m.local,
        author: dir.authorName(m.author, m.meta),
      })),
    [thread, older, messages.data, dir],
  );
  const recall = useAttachRecall({
    orgId: org.id,
    channelId: channel.id,
    messages: recallMessages,
    enabled: !chrome?.locked,
    onFile: addRecalledFile,
    onText: (join) => {
      setDraft((now) => join(now));
      composer.current?.focus();
    },
  });
  // The message speaks of a file it doesn't carry: one question before it goes (`lib/forgotten-attachment.ts`).
  const [forgotten, setForgotten] = useState<null | {
    kind: NonNullable<ReturnType<typeof forgottenAttachment>>;
    text: string;
    interrupt?: boolean;
  }>(null);
  const uploading = files.some((f) => f.status === "uploading");
  const failedFiles = files.filter((f) => f.status === "failed");
  const hasFailedFiles = failedFiles.length > 0;
  const hasRetryableFailedFiles = failedFiles.some((f) => Boolean(f.file));

  // A key pasted in the message: nothing goes out until the person chooses (`KeyGuardDialog`).
  const [keyAsk, setKeyAsk] = useState<{ text: string; key: string; interrupt?: boolean } | null>(null);
  // The voice eraser (ADR 0100, addendum 2026-12-15): a take being read back before it goes.
  const [reviewTake, setReviewTake] = useState<VoiceTake | null>(null);
  const onSend = (text: string, opts?: { interrupt?: boolean; keyChecked?: boolean; attachChecked?: boolean }) => {
    const hasAnnotatedShot = Boolean(pendingAnnotated?.screenshot);
    if (uploading || sendingAnnotated || hasFailedFiles || (!text && attached.length === 0 && !hasAnnotatedShot))
      return;
    if (!opts?.attachChecked && !missionReply) {
      // A file that came a moment ago (as a message's attachment) is what "essa foto" means: no question then.
      const lastFile = (messages.data ?? []).reduce<string | undefined>((latest, m) => {
        const sent = m.meta?.artifacts;
        if (!Array.isArray(sent) || sent.length === 0) return latest;
        return !latest || m.createdAt > latest ? m.createdAt : latest;
      }, undefined);
      const kind = forgottenAttachment(text, {
        attached: attached.length > 0 || hasAnnotatedShot,
        lastFileAgoMs: lastFile ? Date.now() - Date.parse(lastFile) : null,
      });
      if (kind) {
        recall.want();
        setForgotten({ kind, text, interrupt: opts?.interrupt });
        return;
      }
    }
    const key = opts?.keyChecked ? null : looksLikeApiKey(text);
    if (key) {
      setKeyAsk({ text, key, interrupt: opts?.interrupt });
      return;
    }
    const chatCmd = attached.length === 0 && !pendingAnnotated ? parseChatCommand(text) : null;
    const isExecutableChatCmd = Boolean(chatCmd && !(chatCmd.command === "skill" && chatCmd.skillSlug));
    if (attached.length === 0 && !pendingAnnotated && (parseMissionCommand(text) || isExecutableChatCmd)) {
      void runCommand(text);
      return;
    }
    if (missionReply && text) {
      const target = missionReply;
      setDraft("");
      setMissionReply(null);
      api.missions
        .message(org.id, target.missionId, text)
        .then((out) => toast.show(out.delivered ? t("missions.reply.sent") : t("missions.reply.queued")))
        .catch((error) => {
          setDraft(text);
          toast.show(errorText(t, error), "error");
        });
      return;
    }

    const finalizeSend = (
      extraArtifact?: { id: string; version: number; title: string },
      annotatedPage?: typeof pendingAnnotated,
      omitPage = false,
    ) => {
      toBottom(true);
      setDraft("");
      const allAttached = extraArtifact ? [...attached, extraArtifact] : attached;
      const meta = localMeta(quote, quote ? dir.authorName(quote.author, quote.meta) : "", allAttached);
      setQuote(null);
      // About what is selected in the file beside it (ADR 0199): the message carries it, then the quote goes.
      if (fileHere?.about) {
        meta.liveRef = {
          artifactId: fileHere.artifactId,
          kind: fileHere.kind,
          title: fileHere.title,
          selection: fileHere.about,
        };
        fileHere.dropAbout();
      }
      // Annotated page (extension or Agent Browser) takes precedence over plain beside page.
      if (annotatedPage) {
        if (!omitPage) meta.page = annotatedPage.page;
        dropPendingAnnotatedPage();
        dropBesidePage();
      } else if (besidePage.status === "ready" && besidePage.page) {
        meta.page = besidePage.page;
        dropBesidePage();
      }
      if (activeOpenGoogleFile) {
        const linked = googleFileLinkOf(activeOpenGoogleFile.url);
        if (linked) {
          meta.googleFile = {
            url: linked.url,
            kind: linked.kind,
            documentId: linked.documentId,
            title: activeOpenGoogleFile.title,
          };
        }
      }
      // From the thread panel or page: the reply makes it a "Responder" thread (out of the channel's timeline).
      if (thread && chrome?.openThread) meta[OPEN_THREAD] = true;
      // "Parar e mandar" (⌘↵): the agent drops the step it is on and reads this now.
      send(text, thread ? thread.id : null, meta, opts?.interrupt ? { steer: "now" } : undefined);
      dropFiles(() => false);
    };

    if (pendingAnnotated) {
      const captured = pendingAnnotated;
      if (captured.screenshot) {
        setSendingAnnotated(true);
        void prints
          .review(captured.screenshot)
          .then(async (approved) => {
            if (!approved) return;
            const saved = await api.artifacts.upload(org.id, approved, { channelId: channel.id });
            finalizeSend(
              { id: saved.id, version: saved.version, title: saved.title },
              captured,
              approved !== captured.screenshot,
            );
          })
          .catch((error) => {
            uploadFailed(error);
          })
          .finally(() => setSendingAnnotated(false));
        return;
      }
      finalizeSend(undefined, captured);
      return;
    }

    finalizeSend();
  };
  // A GIF or a sticker from the picker (ADR 0091): one click sends it here, as a message of its own (no text), shown
  // at once like any message I send. The tabs read the latest handler, so they stay the same across keystrokes.
  const sendMediaNow = useRef<(media: MessageMedia) => void>(() => {});
  sendMediaNow.current = (media) => {
    toBottom(true);
    const meta: Record<string, unknown> = {
      ...localMeta(quote, quote ? dir.authorName(quote.author, quote.meta) : "", []),
      media,
    };
    setQuote(null);
    if (thread && chrome?.openThread) meta[OPEN_THREAD] = true;
    send("", thread ? thread.id : null, meta);
  };
  const sendMedia = useCallback((media: MessageMedia) => sendMediaNow.current(media), []);
  const mediaTabs = useMediaTabs(sendMedia);
  // Voice messages (ADR 0100), where this person can write and the workspace has them; a reply to a mission goes in
  // text, to the mission. The recording goes in the box's thread with what was typed and the finished files, in one
  // message. A key pasted in the text stays in the box for the person to choose (`KeyGuardDialog`).
  const voiceSettings = useSettings(org.id);
  const voiceOn = Boolean(voiceSettings.data?.voiceAvailable && voiceSettings.data.voiceMessages);
  // Where the workspace has voice messages, the microphone records one, as WhatsApp's does: a wave while it records,
  // and it goes as audio (doug-0055's addendum of 2026-11-27). Elsewhere it dictates: the words go after what is typed,
  // for the person to read and send.
  const dictation = useDictation({
    orgId: org.id,
    channelId: channel.id,
    server: voiceOn,
    onText: (text) => {
      setDraft((now) => joinDrafts(now, text));
      composer.current?.focus();
    },
    onError: (message) => toast.show(message),
  });
  // A take goes: with what was typed and the finished files, in one message. `review`: read back and corrected
  // (`VoiceReview`, ADR 0100's addendum of 2026-12-15): the corrected words become the message's text.
  const sendTake = ({ blob, durationMs, peaks }: VoiceTake, review?: { said: string; fixes: VoiceFix[] }) => {
    const typed = getDraft().trim();
    const key = looksLikeApiKey(typed);
    const text = key ? "" : typed;
    toBottom(true);
    setQuote(null);
    if (key) setKeyAsk({ text: typed, key });
    else if (text) setDraft("");
    const sentFiles = files.filter((f) => f.status === "done" && f.ref);
    const uploading = setInterval(() => sendTyping(undefined, "voice", true), 1000);
    void sendVoice({
      blob,
      durationMs,
      peaks,
      threadId: thread ? thread.id : null,
      replyTo: quote?.id ?? null,
      language: i18n.language.split("-")[0] ?? null,
      text,
      meta: localMeta(quote, quote ? dir.authorName(quote.author, quote.meta) : "", attached),
      ...(review ? { review } : {}),
    })
      .then((went) => {
        // Refused: what was typed and attached comes back to the box (thumbnails as icons: theirs are freed).
        if (went) return;
        if (text) setDraft((now) => joinDrafts(text, now));
        if (sentFiles.length > 0) setFiles((now) => [...sentFiles.map((f) => ({ ...f, preview: undefined })), ...now]);
      })
      .finally(() => clearInterval(uploading));
    if (sentFiles.length > 0) dropFiles((f) => !sentFiles.includes(f));
  };
  const voiceNotice = useVoiceNotice();
  // While an agent works here: the send button stays Send; a message sent with ↵ joins what it does, with ⌘↵ stops
  // it to be read now (anyone who writes, the dedicated stop button only for who may stop it, always visible).
  const stopName = stopTarget ? (dir.agentById.get(stopTarget.agentId)?.name ?? t("channel.unknownAgent")) : "";
  // The round button's count (red for a mention of me), and its label: how many, who spoke, who is writing now.
  const myHandle = dir.memberById.get(me.user.id)?.handle?.toLowerCase();
  const unseenSummary = useMemo(
    () => unseenOf(timeline, unseenFrom, me.user.id, myHandle),
    [timeline, unseenFrom, me.user.id, myHandle],
  );
  const writingAgents = useStreamsStructural((s) =>
    scopedRuns(s)
      .filter((r) => r.status === "running")
      .map((r) => r.agentId)
      .filter((id, i, all) => all.indexOf(id) === i)
      .join(" "),
  );
  const pillOn = unseenFrom !== null || unseenRun;
  const pillWriting = pillOn && writingAgents ? writingAgents.split(" ") : [];
  const pillAuthors = unseenSummary.authors.filter((a) => !(a.type === "agent" && pillWriting.includes(a.id ?? "")));
  const pillText = pillParts(
    t,
    unseenSummary.count,
    pillAuthors.map((a) => dir.authorName(a)),
    pillWriting.map((id) => dir.agentById.get(id)?.name ?? t("channel.unknownAgent")),
    unseenSummary.mentionsMe,
  );
  /** A catch-up while away: to the "Novas" divider when it is far up, else to the end. */
  const openUnseen = () => {
    const el = scroller.current;
    const line = el?.querySelector<HTMLElement>(".channel__unread");
    // Without layout (no size) there is nothing to measure: the end.
    if (el && line && line.offsetHeight > 0) {
      const top = line.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
      if (dividerIsFar(top, el.scrollHeight, el.clientHeight)) {
        autoScrollUntil.current = Date.now() + 600;
        if (!reducedMotion && typeof el.scrollTo === "function") el.scrollTo({ top: top - 12, behavior: "smooth" });
        else el.scrollTop = top - 12;
        clearUnseen();
        return;
      }
    }
    toBottom(true);
  };
  const landingAtRead = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once the divider a catch-up asked for is drawn
  useLayoutEffect(() => {
    if (!catchUp.current || unseenFrom === null) return;
    catchUp.current = false;
    const opening = landingAtRead.current;
    landingAtRead.current = false;
    // On opening: no glide.
    if (!opening) openUnseen();
    else if (!landAtLine()) toBottom();
  }, [unseenFrom]);
  // Opening at the last read message: the line goes before the first unread one, once the messages are in.
  const atReadDone = useRef(!readFrom);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the page with them arrives
  useLayoutEffect(() => {
    if (atReadDone.current || !serverRead) return;
    const items = timeline.flatMap((i) => (i.kind === "message" ? [i] : []));
    const id = firstUnreadId(
      items.map((i) => i.message),
      readFrom?.at,
      me.user.id,
    );
    const key = items.find((i) => i.message.id === id)?.key;
    if (!id || !key) {
      // A page kept from an earlier visit has none of them: the end, until the fresh one lands.
      atReadDone.current = !messages.isFetching;
      stick.current = true;
      followRef.current();
      return;
    }
    atReadDone.current = true;
    openLine.current = { key, id, until: Date.now() + OPEN_DECIDE_MS };
    stick.current = false;
    landingAtRead.current = true;
    catchUp.current = true;
    markUnseen(key);
  }, [serverRead, messages.isFetching]);
  // No ready-made suggestion chips under an empty conversation (the owner, docs/adr/doug-0055-redesign-vidro.md).

  // "Ajustar trecho": the channel's messages that can be in the range (and the moved ones, back in
  // their place), with the selection band in place of the timeline and its bar in place of the composer.
  const adjustInfo = useThreadInfo(org.id, adjustThreadId);
  const adjusting = adjustInfo.data;
  const movedMessages = useThreadRange(org.id, adjusting, Boolean(adjusting?.context?.moved));
  const adjustList = useMemo(() => {
    if (!adjusting) return [];
    const moved = adjusting.context?.moved ? (movedMessages.data ?? []) : [];
    return rangeCandidates(
      mergeTimeline([...older, ...(channelMessages.data ?? [])], [moved.map((m) => ({ ...m, threadId: null }))]),
    );
  }, [adjusting, movedMessages.data, older, channelMessages.data]);
  const adjust = useRangeAdjust({
    thread: adjusting,
    list: adjustList,
    channelName: channel.name,
    onDone: () => {},
  });
  // The range starts further back than what is loaded: page back to it (like `?m=`).
  const adjustFirst = adjusting?.context?.firstMessageId;
  const adjustFound = adjustList.some((m) => m.id === adjustFirst);
  // biome-ignore lint/correctness/useExhaustiveDependencies: steps while older pages arrive
  useEffect(() => {
    if (!adjustFirst || adjustFound || !serverRead || olderState !== "idle") return;
    loadOlder();
  }, [adjustFirst, adjustFound, serverRead, olderState, older.length]);
  // Esc leaves the selection (back to the thread).
  const adjustCancelRef = useRef(adjust.cancel);
  adjustCancelRef.current = adjust.cancel;
  const isAdjusting = Boolean(adjusting);
  useEffect(() => {
    if (!isAdjusting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(OPEN_LAYER)) return;
      adjustCancelRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isAdjusting]);

  // The rows read these through context: the value stays the same object across renders (a keystroke
  // in the composer must not redraw every message); each call reaches this render's handlers.
  const latestActions = useRef<Required<ChannelActions>>(null as never);
  latestActions.current = {
    insertMention: (handle) => {
      setDraft((d) => `${d.trim() ? `${d.trim()} ` : ""}@${handle} `);
      composer.current?.focus();
    },
    retry: (local) => {
      stick.current = true;
      retry(local);
    },
    editUnsent: (local) => {
      const targetKey = local.threadId
        ? keys.thread(org.id, channel.id, local.threadId)
        : keys.messages(org.id, channel.id);
      qc.setQueryData<MessageType[]>(targetKey, (list) => list?.filter((m) => m.id !== local.id));
      const restoredFiles: PendingFile[] = artifactRefs(local.meta).map((ref, idx) => {
        const name = ref.title || ref.id;
        return {
          key: `restored-${ref.id}-${idx}-${Date.now()}`,
          name,
          icon: fileIcon(name),
          size: 0,
          status: "done",
          ref,
        };
      });
      if (restoredFiles.length > 0) {
        setFiles((prev) => [...restoredFiles, ...prev].slice(0, MAX_ATTACHMENTS));
      }
      const replyRef = replyOf(local.meta);
      if (replyRef) {
        const original =
          messages.data?.find((m) => m.id === replyRef.messageId) ?? older.find((m) => m.id === replyRef.messageId);
        if (original) setQuote(original);
      }
      setDraft(joinDrafts(local.body, getDraft()));
      composer.current?.focus();
    },
    resend: (body, source) => {
      const targetThread = thread ? thread.id : (source?.threadId ?? null);
      const preserved: Record<string, unknown> = {};
      const sourceArtifacts = artifactRefs(source?.meta);
      if (sourceArtifacts.length > 0) preserved.artifacts = sourceArtifacts;
      const sourceReply = replyOf(source?.meta);
      if (sourceReply) preserved.replyTo = sourceReply;
      if (thread && chrome?.openThread) preserved[OPEN_THREAD] = true;
      toBottom(true);
      send(body, targetThread, Object.keys(preserved).length > 0 ? preserved : undefined);
    },
    focusComposer: () => composer.current?.focus(),
    fillComposer: (text) => {
      setDraft(text);
      composer.current?.focus();
    },
    addToComposer: (text) => {
      setDraft((now) => (now.trim() ? `${now.replace(/\s+$/, "")}\n\n${text}` : text));
      composer.current?.focus();
    },
    quotePassages: (passages) => {
      const box = composer.current;
      const draft = getDraft();
      // A box nobody wrote in yet has its caret before the draft it opened with.
      const caret =
        box && wroteHere.current ? box.selectionEnd || Math.min(caretHere.current, draft.length) : draft.length;
      const next = insertQuotes(draft, caret, passages);
      // Drawn at once: the caret goes under the quote only once the box holds it.
      flushSync(() => setDraft(next.value));
      // The words are in the composer now: a selection left behind would offer them again.
      document.getSelection()?.removeAllRanges();
      if (!box) return;
      box.setSelectionRange(next.start, next.end);
      box.focus({ preventScroll: true });
      wroteHere.current = true;
      caretHere.current = next.end;
      if (next.end === next.value.length) box.scrollTop = box.scrollHeight;
    },
    followBottom: () => {
      if (stick.current && Date.now() >= autoScrollUntil.current) follow();
    },
    letGo,
    channelAgents,
    reply: (message) => {
      setMissionReply(null);
      setQuote(message);
      composer.current?.focus();
    },
    replyInThread: (message) => {
      if (profileKeeps()) return;
      setSearchOpen(false);
      setThreadsOpen(false);
      setPanel({ id: message.threadId ?? message.id, reply: true });
    },
    openThread: (id, focus) => {
      if (profileKeeps()) return;
      setSearchOpen(false);
      setThreadsOpen(false);
      setPanel({ id, reply: false, focus });
    },
    openConsultation: (id, group) => setConsult({ id, group }),
    seeRequest: (id) => seeAsk(id),
    requestCorrection: (message, text) => {
      const handle = message.author.type === "agent" ? dir.agentById.get(message.author.id ?? "")?.handle : undefined;
      toBottom(true);
      send(
        handle ? `@${handle} ${text}` : text,
        thread ? thread.id : (message.threadId ?? null),
        localMeta(message, dir.authorName(message.author, message.meta), []),
      );
    },
    jumpTo,
    replyToMission: (missionId, label) => {
      setQuote(null);
      setMissionReply({ missionId, label });
      composer.current?.focus();
    },
    saveSkill: (runId) => setSavingSkillRunId(runId),
  };
  const inThread = Boolean(thread);
  const direct = Boolean(chrome?.dm) && !inThread;
  // In a DM or thread Reply uses this composer. Groups still open the thread panel.
  const actions = useMemo<ChannelActions>(() => {
    const now = () => latestActions.current;
    const quoteHere = canCompose ? (message: MessageType) => now().reply(message) : undefined;
    const replyInThread = (message: MessageType) => now().replyInThread(message);
    return {
      insertMention: (handle) => now().insertMention(handle),
      retry: (local) => now().retry(local),
      editUnsent: (local) => now().editUnsent(local),
      resend: (body, source) => now().resend(body, source),
      focusComposer: () => now().focusComposer(),
      fillComposer: (text) => now().fillComposer(text),
      addToComposer: canCompose ? (text) => now().addToComposer(text) : undefined,
      quotePassages: canCompose ? (passages) => now().quotePassages(passages) : undefined,
      followBottom: () => now().followBottom(),
      letGo: () => now().letGo(),
      channelAgents,
      reply: direct || inThread ? quoteHere : replyInThread,
      replyInThread: direct && canCompose ? replyInThread : undefined,
      // A thread view has no panel: its links go to the thread's page.
      openThread: inThread ? undefined : (id, focus) => now().openThread(id, focus),
      openConsultation: (id, group) => now().openConsultation(id, group),
      seeRequest: (id) => now().seeRequest(id),
      requestCorrection: (message, text) => now().requestCorrection(message, text),
      jumpTo: (messageId) => now().jumpTo(messageId),
      replyToMission: (missionId, label) => now().replyToMission(missionId, label),
      saveSkill: (runId) => now().saveSkill(runId),
    };
  }, [channelAgents, direct, inThread, canCompose]);

  // A DM with an agent (not one of its threads): its side column.
  const agentDm = Boolean(chrome?.dmAgentId) && !thread;
  const tasksControl = useMemo(
    () => (tasksAgentId ? { tasks: agentTasks, open: tasksOpen, toggle: toggleTasks } : null),
    [tasksAgentId, agentTasks, tasksOpen, toggleTasks],
  );
  const threadsPanelControl = useMemo<ChannelThreadsPanelControl | null>(
    () => (thread ? null : { open: threadsPanelShowing, toggle: toggleThreads, setOpen: setThreadsPanelOpen }),
    [thread, threadsPanelShowing, toggleThreads, setThreadsPanelOpen],
  );
  const Tag = chrome?.panel ? "section" : "main";
  // Enter in the header search: its results in the panel, in place of any other.
  const openSearch = () => {
    if (profileKeeps()) return;
    setPanel(null);
    setAgentPlace(null);
    setThreadsOpen(false);
    setSearchOpen(true);
  };
  // Anything open in the column's place: its toggle closes that and shows the column.
  const paneOpen = Boolean(panel || floatingProfile || searchOpen || threadsOpen || tasksOpen || docPanel);
  const toggleColumn = (column: { open: boolean; toggle: () => void }) => {
    if (!paneOpen) return column.toggle();
    if (profileKeeps()) return;
    setPanel(null);
    setAgentPlace(null);
    setSearchOpen(false);
    setThreadsOpen(false);
    setTasksOpen(false);
    setDocMinimized(true);
    if (!column.open) column.toggle();
  };
  // Under the last message: the agents' quiet working line (ActivityBar draws it there).
  const [inlineSlot, setInlineSlot] = useState<HTMLElement | null>(null);
  const side: DmSideControl | null =
    agentDm && dmAgent
      ? {
          open: !paneOpen && (dmSidebar.open || profileInPane),
          // A side panel floats over the conversation: the column stays under it, so nothing moves behind the scrim.
          docked: dmSidebar.column || profileInPane,
          // Open on Ajustes, the toggle closes the pane, asking first over unsaved edits.
          toggle: () => (profileInPane ? askProfileClose("pane") : toggleColumn(dmSidebar)),
        }
      : null;
  // The setup checklist belongs above the first message. A long history mounted from its tail
  // should not render its sky, connectors or controls until those first messages are in reach.
  const windowIntro = !adjustThreadId && chrome?.introAfterLoad && serverRead;
  // Reserve the column's final width while its controls load. Otherwise every line wraps again
  // when the panel arrives. A linked settings page opens immediately.
  const sideReady = useQuietAfter(Boolean(side?.docked), 200);
  const sidePending = <aside className="members-side dm-side" aria-hidden="true" />;
  // The page under the pane closed itself: the whole pane, or only the page as another tab took its place.
  const closeFromPane = () => {
    const leaving = paneClosing.current === "tab";
    paneClosing.current = "pane";
    closeProfile();
    if (leaving ? !dmSidebar.open : dmSidebar.open) dmSidebar.toggle();
  };
  const paneSettings =
    paneHoldsPage && paneAgent
      ? {
          open: profileInPane,
          tab: profile?.tab,
          item: profile?.item,
          closeRequest: profile?.close,
          onOpen: () => openAgentPanel(paneAgent.id),
          onLeave: () => askProfileClose("tab"),
          onTab: (tab: AgentTab | undefined) => setAgentPlace({ agentId: paneAgent.id, tab }, { replace: true }),
          onClose: closeFromPane,
        }
      : undefined;
  const docShown =
    !floatingProfile && !(tasksOpen && tasksAgentId) && !panel && !searchOpen && !threadsOpen ? docPanel : null;
  const openDocRef = useRef<(target: GoogleFileTarget, options?: { undo?: boolean }) => void>(() => {});
  openDocRef.current = (target: GoogleFileTarget, options?: { undo?: boolean }) => {
    // An agent's page stands where the file would: left open, the file would load out of sight under it.
    if (profileKeeps()) return;
    if (floatingProfile) setAgentPlace(null);
    setTasksOpen(false);
    setSearchOpen(false);
    setThreadsOpen(false);
    setPanel(null);
    setDocMinimized(false);
    const at = Date.now();
    const key = panelKeyOf(target) || `file-${at}`;
    setDocTabs((now) => {
      const file = { key, target, undo: Boolean(options?.undo), at };
      const had = now?.files ?? [];
      let files = had.some((f) => f.key === key) ? had.map((f) => (f.key === key ? file : f)) : [...had, file];
      // The one opened longest ago goes, never the one in sight.
      if (files.length > MOST_TABS) files = files.slice(-MOST_TABS);
      return { files, active: key };
    });
  };
  const stableOpenDoc = useCallback((target: GoogleFileTarget, options?: { undo?: boolean }) => {
    openDocRef.current(target, options);
  }, []);
  const docTarget = docShown ? docShown.target : null;
  const docControl = useMemo(
    () => (chrome?.panel && outerDocPanel ? outerDocPanel : { current: docTarget, open: stableOpenDoc }),
    [chrome?.panel, outerDocPanel, docTarget, stableOpenDoc],
  );
  runCommandRef.current = runCommand;
  // Keep `ChannelComposerDock`'s memoized boundary intact across unrelated ChannelView updates (e.g. live messages,
  // scroll state, presence) by routing event callbacks through a latest-handler ref and memoizing prop objects.
  const composerHandlersRef = useRef({
    onSend,
    addFiles,
    draftAsFile,
    sendTyping: (v: string) => sendTyping(v, "typing", false, chrome?.dmAgentId ? undefined : typingAgent(v, talkable)),
    stopRun: () => {
      if (stopTarget) stopRun(stopTarget);
    },
    sendTake,
    voiceOnRecording: () => sendTyping(undefined, "voice"),
    voiceAllowed: async () => {
      const { allowed } = await api.voice.allowed(org.id).catch(() => ({ allowed: true }));
      if (!allowed) toast.show(t("voice.limit"));
      return allowed;
    },
    voiceNotice,
    dictationToggle: () => dictation?.onToggle(),
    retryFile,
    dropFiles,
    retryFailedFiles,
  });
  composerHandlersRef.current = {
    onSend,
    addFiles,
    draftAsFile,
    sendTyping: (v: string) => sendTyping(v, "typing", false, chrome?.dmAgentId ? undefined : typingAgent(v, talkable)),
    stopRun: () => {
      if (stopTarget) stopRun(stopTarget);
    },
    sendTake,
    voiceOnRecording: () => sendTyping(undefined, "voice"),
    voiceAllowed: async () => {
      const { allowed } = await api.voice.allowed(org.id).catch(() => ({ allowed: true }));
      if (!allowed) toast.show(t("voice.limit"));
      return allowed;
    },
    voiceNotice,
    dictationToggle: () => dictation?.onToggle(),
    retryFile,
    dropFiles,
    retryFailedFiles,
  };
  const stableOnSend = useCallback(
    (text: string, opts?: { interrupt?: boolean; keyChecked?: boolean; attachChecked?: boolean }) =>
      composerHandlersRef.current.onSend(text, opts),
    [],
  );
  const stableAddFiles = useCallback((list: File[]) => composerHandlersRef.current.addFiles(list), []);
  const stableDraftAsFile = useCallback(() => composerHandlersRef.current.draftAsFile(), []);
  const stableSendTyping = useCallback((v: string) => composerHandlersRef.current.sendTyping(v), []);
  const stableCancelMissionReply = useCallback(() => setMissionReply(null), []);
  const stableStopRun = useCallback(() => composerHandlersRef.current.stopRun(), []);
  const stableRetryFile = useCallback((key: string) => composerHandlersRef.current.retryFile(key), []);
  const stableRemoveFile = useCallback(
    (key: string) => composerHandlersRef.current.dropFiles((x) => x.key !== key),
    [],
  );
  const stableRetryFailedFiles = useCallback(() => composerHandlersRef.current.retryFailedFiles(), []);
  const stableMentionPick = useCallback((item: { key: string; note?: string }) => {
    // Only a channel's list carries the note (a DM takes no new member).
    if (item.note && item.key.startsWith("agent:")) setOffer(item.key.slice(6));
  }, []);
  const stableVoiceAllowed = useCallback(() => composerHandlersRef.current.voiceAllowed(), []);
  const stableVoiceRecording = useCallback(() => composerHandlersRef.current.voiceOnRecording(), []);
  const stableVoiceTake = useCallback((take: VoiceTake) => composerHandlersRef.current.sendTake(take), []);
  const stableVoiceNotice = useCallback((n: Parameters<typeof voiceNotice>[0]) => {
    composerHandlersRef.current.voiceNotice(n);
  }, []);
  const stableVoiceReview = useCallback((take: VoiceTake) => setReviewTake(take), []);
  const stableDictationToggle = useCallback(() => composerHandlersRef.current.dictationToggle(), []);

  const composerLocked = Boolean(chrome?.locked);
  const hasMissionReply = Boolean(missionReply);
  const composerVoice = useMemo<ComposerVoice | undefined>(
    () =>
      voiceOn && !composerLocked && !hasMissionReply
        ? {
            scope: `${channel.id}:${thread?.id ?? ""}`,
            allowed: stableVoiceAllowed,
            onRecording: stableVoiceRecording,
            onTake: stableVoiceTake,
            onNotice: stableVoiceNotice,
            labels: { ...voiceLabels(t), review: t("voiceReview.open") },
            onReview: stableVoiceReview,
          }
        : undefined,
    [
      voiceOn,
      composerLocked,
      hasMissionReply,
      channel.id,
      thread?.id,
      stableVoiceAllowed,
      stableVoiceRecording,
      stableVoiceTake,
      stableVoiceNotice,
      t,
      stableVoiceReview,
    ],
  );
  const stopTargetId = stopTarget?.runId ?? null;
  const stopTargetStopping = Boolean(stopTarget?.stopping);
  const composerWorking = useMemo(
    () =>
      !composerLocked && stopTargetId
        ? {
            stopLabel: t("run.stopAgent", agentGrammar(stopName)),
            onStop: stableStopRun,
            stopping: stopTargetStopping,
            stoppingLabel: t("run.stopping"),
          }
        : null,
    [composerLocked, stopTargetId, stopTargetStopping, stopName, t, stableStopRun],
  );
  const dictationState = dictation?.state;
  const dictationStartLabel = dictation?.labels.start;
  const dictationStopLabel = dictation?.labels.stop;
  const dictationWorkingLabel = dictation?.labels.working;
  const composerDictation = useMemo(
    () =>
      !composerLocked && !hasMissionReply && !composerVoice && dictationState
        ? {
            state: dictationState,
            onToggle: stableDictationToggle,
            labels: {
              start: dictationStartLabel ?? "",
              stop: dictationStopLabel ?? "",
              working: dictationWorkingLabel ?? "",
            },
          }
        : undefined,
    [
      composerLocked,
      hasMissionReply,
      composerVoice,
      dictationState,
      dictationStartLabel,
      dictationStopLabel,
      dictationWorkingLabel,
      stableDictationToggle,
    ],
  );
  const composerFailedNotice = useMemo(
    () =>
      hasFailedFiles ? (
        <>
          <span className="ac-iconline">
            <Icon name="alert" size={16} />
            <span>
              {failedFiles.length === 1 && failedFiles[0]
                ? `${failedFiles[0].name}: ${t("channel.uploadFailed")}`
                : t("channel.uploadFailed")}
            </span>
          </span>
          {hasRetryableFailedFiles && (
            <button type="button" className="ac-link" onClick={stableRetryFailedFiles}>
              {t("common.retry")}
            </button>
          )}
        </>
      ) : undefined,
    [hasFailedFiles, failedFiles, hasRetryableFailedFiles, t, stableRetryFailedFiles],
  );
  const composerQuoteBar = useMemo(
    () =>
      quote ? (
        <QuoteBar
          name={dir.authorName(quote.author, quote.meta)}
          onCancel={() => {
            setQuote(null);
            composer.current?.focus();
          }}
        />
      ) : null,
    [quote, dir],
  );
  const composerPageBar = useMemo(
    () =>
      pageBar || googleFileBar ? (
        <>
          {pageBar}
          {googleFileBar}
        </>
      ) : null,
    [pageBar, googleFileBar],
  );
  const composerTrailing = useMemo(
    () =>
      isMember && !thread && (!dmAgent || canTalk(dmAgent)) ? (
        <CallButton
          variant="composer"
          channelId={channel.id}
          title={dmAgent ? dmAgent.name : (chrome?.composerTarget ?? `#${channelTitle(channel)}`)}
          agents={channelAgents}
          dmAgent={dmAgent}
        />
      ) : undefined,
    [isMember, thread, dmAgent, channel, chrome?.composerTarget, channelAgents],
  );
  const composerAttachments = useMemo(
    () =>
      files.length > 0 ? (
        <PendingAttachments
          files={files}
          setFiles={setFiles}
          retry={stableRetryFile}
          remove={stableRemoveFile}
          disabled={sendingAnnotated || composerLocked}
        />
      ) : undefined,
    [files, stableRetryFile, stableRemoveFile, sendingAnnotated, composerLocked],
  );
  const composerEmoji = useMemo(
    () => ({
      button: mediaTabs ? mediaTabs.button : t("channel.emoji"),
      loadLabels: () => loadReactionsPopover().then((m) => m.buildEmojiLabels(t)),
    }),
    [mediaTabs, t],
  );
  const composerLinks = useMemo(
    () => ({
      listLabel: t("wiki.editor.suggest"),
      search: (q: string) =>
        (wikiPages.data ?? [])
          .filter((p) => p.title.toLowerCase().includes(q.trim().toLowerCase()))
          .slice(0, 8)
          .map((p) => ({
            key: `wiki:${p.slug}`,
            insert: p.title,
            label: p.title,
            description: p.folder || undefined,
            leading: <Icon name="book" size={16} />,
          })),
    }),
    [t, wikiPages.data],
  );
  const composerCommands = useMemo(
    () => (commands.length > 0 ? { listLabel: t("composer.commands"), list: commands } : undefined),
    [commands, t],
  );
  const composerSkills = useMemo(
    () =>
      commandAgent
        ? {
            listLabel: t("composer.slash.skillsList"),
            search: (q: string) => {
              const needle = q.trim().toLowerCase();
              return (agentSkills.data ?? [])
                .filter((s) => s.enabled)
                .filter(
                  (s) =>
                    !needle || s.name.toLowerCase().includes(needle) || s.description.toLowerCase().includes(needle),
                )
                .slice(0, 12)
                .map((s) => ({
                  key: `skill:${s.id}`,
                  insert: s.name,
                  label: `$${s.name}`,
                  description: s.description,
                  leading: <Icon name="sparkle" size={16} />,
                }));
            },
          }
        : undefined,
    [commandAgent, agentSkills.data, t],
  );
  const composerChannels = useMemo(
    () => ({ search: channelSearch, listLabel: t("channelRefs.list") }),
    [channelSearch, t],
  );
  const composerMentions = useMemo(
    () => ({ search: mentionSearch, listLabel: t("mentions.list"), onPick: stableMentionPick }),
    [mentionSearch, t, stableMentionPick],
  );
  const composerCanSendEmpty = attached.length > 0 || Boolean(pendingAnnotated?.screenshot);
  const composerAgentBusy = Boolean(busyTarget);
  const composerId = `composer-${thread?.id ?? channel.id}`;
  const composerLabel =
    chrome?.composerLabel ??
    t("channel.composerLabel", {
      channel: chrome?.composerTarget ?? composerName(channel),
    });
  const composerPlaceholder =
    chrome?.composerPlaceholder ??
    (chrome?.composerTarget
      ? chrome.dmAgentId
        ? t("places.composer.agent", {
            ...agentGrammar(chrome.composerTarget, shownName(chrome.composerTarget)),
          })
        : t("places.composer.person", { name: chrome.composerTarget })
      : narrow
        ? t("places.composer.group")
        : t("places.composer.channel", { name: channelTitle(channel) }));
  const composerProps = useMemo<ComponentProps<typeof ChannelComposerDock>["composerProps"]>(
    () => ({
      // Call button at the bar's end: live voice for reachable agents, person-to-person
      // audio room elsewhere; a thread talks in its channel's.
      trailing: composerTrailing,
      attachments: composerAttachments,
      onFiles: composerLocked ? undefined : stableAddFiles,
      canSendEmpty: composerCanSendEmpty,
      format: formatLabels,
      emoji: composerEmoji,
      pickerTabs: mediaTabs?.tabs,
      pickerLabels: mediaTabs?.labels,
      id: composerId,
      textareaRef: composer,
      onSend: stableOnSend,
      working: composerWorking,
      agentBusy: composerAgentBusy,
      voice: composerVoice,
      dictation: composerDictation,
      disabled: composerLocked,
      label: composerLabel,
      placeholder: composerPlaceholder,
      sendLabel: t("channel.send"),
      sendText: t("channel.send"),
      attachLabel: t("channel.attach"),
      plusLabel: t("composer.plus"),
      plusHold: recall.plusHold,
      plusItems: recall.plusItem ?? undefined,
      links: composerLinks,
      commands: composerCommands,
      skills: composerSkills,
      channels: composerChannels,
      mentions: composerMentions,
    }),
    [
      composerTrailing,
      composerAttachments,
      composerLocked,
      stableAddFiles,
      composerCanSendEmpty,
      formatLabels,
      composerEmoji,
      mediaTabs?.tabs,
      mediaTabs?.labels,
      composerId,
      stableOnSend,
      composerWorking,
      composerAgentBusy,
      composerVoice,
      composerDictation,
      composerLabel,
      composerPlaceholder,
      t,
      recall.plusHold,
      recall.plusItem,
      composerLinks,
      composerCommands,
      composerSkills,
      composerChannels,
      composerMentions,
    ],
  );
  const seat = useMemo(
    () => ({
      orgId: org.id,
      channelId: channel.id,
      rightHandId,
      dm: Boolean(chrome?.dm || thread?.channelKind === "dm"),
    }),
    [org.id, channel.id, rightHandId, chrome?.dm, thread?.channelKind],
  );
  const page = (
    <SecondaryReadyContext.Provider value={secondaryReady}>
      {reviewId && <ProposalDialog asks={pendingAsks} id={reviewId} select={setReviewId} />}
      {prints.current && <PrintReview key={prints.current.id} request={prints.current} />}
      <PushAskContext.Provider value={pushAsk}>
        {/* A thread inside the panel opens profiles in its channel's panel, not inside itself. */}
        <AgentPanelContext.Provider value={chrome?.panel ? outerPanel : openAgentPanel}>
          <MessageLookContext.Provider value={look}>
            <ChannelActionsContext.Provider value={actions}>
              <ChannelThreadsPanelContext.Provider value={threadsPanelControl}>
                <ChannelThreadsContext.Provider value={threadsView}>
                  {/* A DM with an agent reads as one centered column; channels, threads and DMs between people
            are a left-aligned team chat. */}
                  <Tag
                    ref={root}
                    className={cx("shell__main shell__main--chat", chrome?.panel && "thread-panel__chat")}
                  >
                    {/* A page's own header (a DM's) gets the agent's tasks for its pill (`AgentTasksPill`). */}
                    {chrome?.header ? (
                      <AgentTasksContext.Provider value={tasksControl}>
                        <AgentPanelShownContext.Provider value={profile?.agentId ?? null}>
                          {typeof chrome.header === "function"
                            ? chrome.header({ onSearch: openSearch, side, searching: searchOpen })
                            : chrome.header}
                        </AgentPanelShownContext.Provider>
                      </AgentTasksContext.Provider>
                    ) : (
                      <ChannelHeader
                        channel={channel}
                        isMember={readable}
                        queueMachine={queueMachine}
                        people={channelPeople}
                        agents={channelAgents}
                        membersOpen={!paneOpen && membersColumn.open}
                        onMembers={() => toggleColumn(membersColumn)}
                        onDetails={() => setDetailsOpen(true)}
                        onSearch={openSearch}
                        searching={searchOpen}
                      />
                    )}
                    {/* Under the header: the conversation, and the members beside it (the header spans both, as Discord's). */}
                    <div className="channel__body">
                      {/* biome-ignore lint/a11y/noStaticElementInteractions: a drop target only; the clip and paste stay the keyboard's way to attach */}
                      <div
                        className="channel__col"
                        onDragOver={canCompose ? onConversationDragOver : undefined}
                        onDrop={canCompose ? onConversationDrop : undefined}
                        onFocus={(e) => {
                          if (composer.current?.contains(e.target)) wroteHere.current = true;
                        }}
                      >
                        {chrome?.guide}
                        {docMinimized && docTabs && (
                          <div className="gdoc-back">
                            <Button size="sm" variant="ghost" icon="file" onClick={() => setDocMinimized(false)}>
                              {t("approval.googleDoc.tabs.label")}
                            </Button>
                          </div>
                        )}
                        {isMember && (
                          <ChannelPinnedBar
                            channelId={channel.id}
                            channelName={chrome ? undefined : channel.name}
                            threadId={thread?.id}
                            enabled={secondaryReady}
                          />
                        )}
                        {!chrome && isMember && arriving && (
                          <ArrivalCard
                            channel={channel}
                            onSayHi={() => composer.current?.focus()}
                            onClose={arrival.close}
                          />
                        )}
                        {!chrome && isMember && !arriving && !inNewSession && (
                          <ChannelWelcome channelId={channel.id} messages={messages.data} agents={channelAgents} />
                        )}

                        {!readable ? (
                          <div className="channel__empty">
                            <EmptyState
                              icon="channel"
                              title={t("channel.notMemberTitle")}
                              actions={
                                <Button
                                  variant="primary"
                                  onClick={() => join.mutate()}
                                  disabled={join.isPending}
                                  loading={join.isPending}
                                >
                                  {t("channel.join", { channel: channel.name })}
                                </Button>
                              }
                            >
                              {t("channel.notMemberText")}
                            </EmptyState>
                          </div>
                        ) : (
                          <>
                            {olderState === "loading" && (
                              <div className="channel__older" role="status">
                                <span className="channel__older-pill">
                                  <Spinner size={14} />
                                  {t("channel.loadingOlder")}
                                </span>
                              </div>
                            )}
                            {olderState === "error" && (
                              <div className="channel__older" role="alert">
                                <span className="channel__older-pill channel__older-pill--error">
                                  <Icon name="alert" size={14} />
                                  <span>{t("common.loadFailed")}</span>
                                  <button type="button" className="ac-link" onClick={() => loadOlder(OLDER_PAGE, true)}>
                                    {t("common.retry")}
                                  </button>
                                </span>
                              </div>
                            )}
                            {olderState !== "loading" && olderState !== "error" && (
                              <DatePill scroller={scroller} ref={datePill} />
                            )}
                            <RowsProvider asks={askRegistry} stop={stopTarget?.runId} drawn={rowDrawn} seat={seat}>
                              <section
                                ref={scroller}
                                className="channel__messages"
                                data-tail-ready={opensAtEnd && secondaryReady ? "" : undefined}
                                data-dm-agent={chrome?.dmAgentId ? "" : undefined}
                                data-look={look.style}
                                data-faces={look.faces ? undefined : "false"}
                                aria-label={t("channel.messages")}
                                aria-live="polite"
                                aria-relevant="additions"
                                onWheel={(e) => {
                                  markScrollGesture();
                                  if (e.deltaY < 0) {
                                    markUpGesture();
                                    letGo();
                                  } else markGesture();
                                }}
                                onTouchMove={() => {
                                  markScrollGesture();
                                  markUpGesture();
                                }}
                                // On the list itself, not on a row: its scrollbar.
                                onPointerDown={(e) => (e.target === e.currentTarget ? markUpGesture() : markGesture())}
                                onKeyDown={(e) => (isScrollUpKey(e) ? markUpGesture() : markGesture())}
                                onScroll={(e) => followScrollEvent(e.currentTarget)}
                              >
                                {/* Pushes short channels down, next to the composer. */}
                                <div className="channel__spacer" aria-hidden="true" />
                                {chrome?.top}
                                {/* A session someone started opens clean: its line shows only below messages of this same view
                                (the Timeline's `sessionStart`), never as the first thing on the screen: earlier sessions are
                                behind "Sessões anteriores". */}
                                {inNewSession || windowIntro || (chrome?.introAfterLoad && messages.isLoading)
                                  ? null
                                  : intro}
                                {messages.isLoading && <LoadingConversation />}
                                {messages.isError && !messages.data && (
                                  <Suspense fallback={null}>
                                    <LazyErrorState error={messages.error} onRetry={() => void messages.refetch()} />
                                  </Suspense>
                                )}
                                {serverRead &&
                                  timeline.length === 0 &&
                                  slots.length === 0 &&
                                  !thread &&
                                  !adjusting &&
                                  !inNewSession &&
                                  !intro && (
                                    <div className="channel__empty">
                                      <EmptyState
                                        size="panel"
                                        icon="message"
                                        // A DM with a person is about them: its agent everywhere else.
                                        agent={
                                          chrome?.dmPersonId
                                            ? undefined
                                            : (lookOf(dir.agentById.get(chrome?.dmAgentId ?? "")) ?? rightHandLook)
                                        }
                                        title={
                                          channel.can?.post === false
                                            ? t("chat.readOnlyEmpty")
                                            : (chrome?.emptyTitle ?? t("chat.sayHiChannel", { channel: channel.name }))
                                        }
                                      >
                                        {channel.can?.post === false
                                          ? undefined
                                          : (chrome?.emptyText ??
                                            (chrome?.dmPersonId ? undefined : t("chat.sayHiText")))}
                                      </EmptyState>
                                    </div>
                                  )}
                                <SeenMessagesContext.Provider value={loadedIds}>
                                  {adjustThreadId ? (
                                    <RangeRows
                                      adjust={adjust}
                                      scroller={scroller}
                                      renderMessage={(m) => (
                                        <ErrorBoundary resetKey={m} fallback={unshownLine}>
                                          <TimelineMessage
                                            message={m}
                                            channelName={m.channelId === channel.id ? channel.name : undefined}
                                            grouped={false}
                                            entering={false}
                                            modelLabels={NO_LABELS}
                                          />
                                        </ErrorBoundary>
                                      )}
                                    />
                                  ) : (
                                    <>
                                      <Timeline
                                        intro={windowIntro && !inNewSession ? intro : undefined}
                                        items={timeline}
                                        ready={serverRead}
                                        slots={slots}
                                        runKeys={runKeys.current}
                                        divider={divider}
                                        channelId={channel.id}
                                        channelName={channel.name}
                                        scroller={scroller}
                                        focusMessageId={focusTarget}
                                        runVisible={runVisible}
                                        dmPersonId={thread ? undefined : chrome?.dmPersonId}
                                        consultGroups={consultGroups}
                                        seenId={thread ? null : seenId}
                                        marks={contextMarkIds}
                                        progressive={opensAtEnd || !!focusMessageId}
                                        sessionStart={sessionStart}
                                        lateLines={lateLines}
                                      />
                                      {/* A thread's root is on screen from the channel: only its replies are loading. */}
                                      {thread && messages.isPlaceholderData && thread.replyCount > 0 && (
                                        <LoadingConversation count={Math.min(thread.replyCount, 6)} />
                                      )}
                                      {!thread && (
                                        <ArchivedThreadsNote
                                          channelId={channel.id}
                                          count={archivedThreads.data?.threads.length ?? 0}
                                        />
                                      )}
                                    </>
                                  )}
                                </SeenMessagesContext.Provider>
                                {ephemeral && (
                                  <Suspense fallback={null}>
                                    <LazyMissionEphemeral
                                      kind={ephemeral.kind}
                                      missionId={ephemeral.missionId}
                                      onClose={() => setEphemeral(null)}
                                    />
                                  </Suspense>
                                )}
                                {slashCard && (
                                  <Suspense fallback={null}>
                                    <LazySlashCommandCard
                                      state={slashCard}
                                      channelId={channel.id}
                                      threadId={thread?.id ?? null}
                                      homeMission={homeMission}
                                      onClose={() => setSlashCard(null)}
                                      onInsert={(next) => {
                                        setDraft(next);
                                        composer.current?.focus();
                                      }}
                                      onReloadSkills={reloadSkillsNow}
                                    />
                                  </Suspense>
                                )}
                                <LiveMemoryCards channelId={channel.id} />
                                <LiveNotices channelId={channel.id} />
                              </section>
                              {actions.quotePassages && (
                                <QuoteSelection view={root} list={scroller} onQuote={actions.quotePassages} />
                              )}
                            </RowsProvider>
                            <ToLatest
                              shown={!adjustThreadId && !holding && (far || pillOn)}
                              count={unseenSummary.count}
                              mentionsMe={unseenSummary.mentionsMe}
                              label={
                                pillText.length > 0
                                  ? t("channel.newPill.label", { text: pillText.join(" · ") })
                                  : t("channel.toLatest")
                              }
                              onClick={() => toBottom(true)}
                            />
                            {holding && (
                              <div className="channel__pill">
                                <Button size="sm" className="ac-new-messages" onClick={() => toBottom(true)}>
                                  <Icon name="chevronDown" size={16} />
                                  {unseenSummary.count > 0 && pillText.length > 0
                                    ? `${t("channel.endOfReply")} · ${pillText[0]}`
                                    : t("channel.endOfReply")}
                                </Button>
                              </div>
                            )}
                            <div className="channel__composer">
                              {/* Right over the box: the quiet line of what an agent is doing (ActivityBar), small, with
                              its three dots (the owner, 25 November 2026: "isso podia tá aqui embaixo, menor"). */}
                              <div className="vd-inl-slot" ref={setInlineSlot} />
                              <ConnectionBanner status={status} />
                              {!intro && !org.deletion && showNoAiBanner && (
                                <Suspense fallback={null}>
                                  <LazyNoAiBanner
                                    agentIds={channelAgents.map((a) => a.id)}
                                    dmAgentId={chrome?.dmAgentId}
                                  />
                                </Suspense>
                              )}
                              {activeLongWorks.length > 0 && (
                                <Suspense fallback={null}>
                                  <LazyActiveWorkStrip works={activeLongWorks} onJump={jumpTo} />
                                </Suspense>
                              )}
                              <ActivityBar
                                channelId={channel.id}
                                threadId={thread?.id ?? null}
                                visible={runVisible}
                                outOfView={outOfView}
                                onSee={seeRun}
                                asks={asksOut}
                                pendingAsks={pendingAsks}
                                onSeeAsk={seeAsk}
                                waiting={waitingHere}
                                onSeeWaiting={seeWaiting}
                                stoppable={composerStopRunId}
                                consultBlocks={consultGroups.nearEnd}
                                member={isMember}
                                inlineSlot={inlineSlot}
                                named={!side}
                                onSeePane={(agentId) => {
                                  if (side) {
                                    if (!side.open) side.toggle();
                                  } else openAgentPanel(agentId);
                                }}
                              />
                              {adjustThreadId ? (
                                <RangeBar adjust={adjust} />
                              ) : org.deletion ? (
                                // Being deleted, it reads as ever and takes no message (ADR 0088 §7).
                                <p className="channel__notice channel__readonly ac-iconline" role="status">
                                  <Icon name="lock" size={16} />
                                  <span>{t("deleting.composer")}</span>
                                </p>
                              ) : chrome?.composerReplacement ? (
                                chrome.composerReplacement
                              ) : !isMember ? (
                                <div className="channel__notice channel__readonly channel__admin-read" role="status">
                                  <span className="ac-iconline">
                                    <Icon name="eye" size={16} />
                                    <span>{t("channel.adminReading")}</span>
                                  </span>
                                  <Button
                                    size="sm"
                                    variant="primary"
                                    onClick={() => join.mutate()}
                                    disabled={join.isPending}
                                    loading={join.isPending}
                                  >
                                    {t("channel.join", { channel: channel.name })}
                                  </Button>
                                </div>
                              ) : channel.can?.post === false ? (
                                // The channel's exceptions keep me from sending here (ADR 0134): reading stays open.
                                <p className="channel__notice channel__readonly ac-iconline" role="status">
                                  <Icon name="lock" size={16} />
                                  <span>{t("channel.perms.readOnlyComposer")}</span>
                                </p>
                              ) : (
                                <>
                                  <AskDock
                                    registry={askRegistry}
                                    asks={pendingAsks}
                                    onSee={seeAsk}
                                    onShown={setDocked}
                                  />
                                  {/* The box and, outside its round end, the session's use (the owner, 15 December 2026). */}
                                  <div className="composer-line">
                                    <ChannelComposerDock
                                      bridgeRef={draftBridgeRef}
                                      boxRef={composer}
                                      userId={me.user.id}
                                      orgId={org.id}
                                      channelId={channel.id}
                                      threadId={thread?.id}
                                      draftKey={draftKey}
                                      dmAgent={dmAgent}
                                      dmPerson={Boolean(chrome?.dmPersonId)}
                                      agentByHandle={dir.agentByHandle}
                                      agentById={dir.agentById}
                                      missionReply={missionReply}
                                      onCancelMissionReply={stableCancelMissionReply}
                                      uploading={uploading || sendingAnnotated}
                                      failedFiles={hasFailedFiles}
                                      failedNotice={composerFailedNotice}
                                      locked={composerLocked}
                                      filesCount={files.length}
                                      onDraftAsFile={stableDraftAsFile}
                                      sendTyping={stableSendTyping}
                                      quoteBar={composerQuoteBar}
                                      aboutBar={aboutBar}
                                      pageBar={composerPageBar}
                                      composerProps={composerProps}
                                    />
                                    <ComposerUsage
                                      channelId={channel.id}
                                      threadId={thread?.id}
                                      agentId={commandAgent?.id}
                                    />
                                  </div>
                                  {offer && (
                                    <AddToChannelOffer
                                      channelId={channel.id}
                                      agentId={offer}
                                      onDone={() => setOffer(null)}
                                    />
                                  )}
                                  {reviewTake && composerVoice && (
                                    <VoiceReview
                                      orgId={org.id}
                                      channelId={channel.id}
                                      take={reviewTake}
                                      language={i18n.language.split("-")[0] ?? null}
                                      names={[...dir.members.map((p) => p.name), ...dir.agents.map((a) => a.name)]}
                                      onDiscard={() => {
                                        setReviewTake(null);
                                        toast.show(t("voice.deleted"));
                                      }}
                                      onDone={(outcome) => {
                                        const take = reviewTake;
                                        setReviewTake(null);
                                        if (outcome.send === "asRecorded") sendTake(take);
                                        else if (outcome.send === "audio") sendTake(take, outcome.result.review);
                                        // Only the corrected words go, after what was typed, as a typed message would.
                                        else
                                          onSend(joinDrafts(getDraft().trim(), outcome.result.text), {
                                            attachChecked: true,
                                          });
                                      }}
                                    />
                                  )}
                                  {keyAsk !== null && (
                                    <Suspense fallback={null}>
                                      <LazyKeyGuardDialog
                                        ask={keyAsk}
                                        onClose={() => setKeyAsk(null)}
                                        onSend={() => {
                                          setKeyAsk(null);
                                          if (keyAsk)
                                            onSend(keyAsk.text, {
                                              interrupt: keyAsk.interrupt,
                                              keyChecked: true,
                                              attachChecked: true,
                                            });
                                        }}
                                        onEdit={(text) => {
                                          setKeyAsk(null);
                                          setDraft(text);
                                          composer.current?.focus();
                                        }}
                                      />
                                    </Suspense>
                                  )}
                                  {recall.panel}
                                  <ForgottenAttachment
                                    kind={forgotten?.kind ?? null}
                                    files={recall.files}
                                    onClose={() => {
                                      setForgotten(null);
                                      composer.current?.focus();
                                    }}
                                    onFiles={(picked) => {
                                      setForgotten(null);
                                      addFiles(picked);
                                    }}
                                    onFile={(ref) => {
                                      setForgotten(null);
                                      addRecalledFile(ref);
                                    }}
                                    onSendAnyway={() => {
                                      const ask = forgotten;
                                      setForgotten(null);
                                      if (ask) onSend(ask.text, { interrupt: ask.interrupt, attachChecked: true });
                                    }}
                                  />
                                  {chrome?.composerNote && !chrome.locked && (
                                    <p className="ac-composer__hint">{chrome.composerNote}</p>
                                  )}
                                  {chrome?.locked && <p className="ac-composer__hint">{chrome.locked}</p>}
                                </>
                              )}
                            </div>
                          </>
                        )}

                        {!chrome?.header && detailsOpen && (
                          <ChannelDetails
                            open
                            onOpenChange={(open) => {
                              setDetailsOpen(open);
                              if (!open) setAddFirst(false);
                            }}
                            channel={channel}
                            startAdding={addFirst}
                          />
                        )}
                        {missionDraft !== null && (
                          <Suspense fallback={null}>
                            <LazyNewMissionDialog
                              open
                              onOpenChange={(o) => !o && setMissionDraft(null)}
                              initialGoal={missionDraft}
                              initialChannelId={chrome?.dmAgentId ? undefined : channel.id}
                              initialAgentId={suggestedAgent?.id}
                            />
                          </Suspense>
                        )}
                      </div>
                      {/* A thread, the search's results or an agent's page floats over the conversation (`SidePanel`), one
                  at a time; the members column stays under it. */}
                      {docTabs && (
                        <Suspense fallback={null}>
                          <LazyGoogleDocTabs
                            files={docTabs.files}
                            active={docTabs.active}
                            channelId={channel.id}
                            visible={Boolean(docShown)}
                            onShowChat={() => setDocMinimized(true)}
                            onActivate={(key) => {
                              setDismissedGoogleFileKey(null);
                              setDocTabs((now) => (now ? { ...now, active: key } : now));
                            }}
                            onCloseTab={closeDocTab}
                            onClose={() => {
                              setDocTabs(null);
                              setActiveGoogleFile(null);
                            }}
                            onActiveFile={setActiveGoogleFile}
                          />
                        </Suspense>
                      )}
                      {floatingProfile ? (
                        <Suspense fallback={null}>
                          <LazyAgentPanel
                            key={`${floatingProfile.agentId}:${floatingProfile.item ?? ""}`}
                            agentId={floatingProfile.agentId}
                            tab={floatingProfile.tab}
                            item={floatingProfile.item}
                            closeRequest={floatingProfile.close}
                            onTab={(tab) => setAgentPlace({ agentId: floatingProfile.agentId, tab }, { replace: true })}
                            onClose={closeProfile}
                          />
                        </Suspense>
                      ) : tasksOpen && tasksAgentId ? (
                        <Suspense fallback={null}>
                          <LazyAgentTasksPanel
                            agentId={tasksAgentId}
                            channelId={channel.id}
                            tasks={agentTasks}
                            ended={taskView.data?.ended ?? []}
                            hidden={hiddenCount(taskView.data?.hidden, tasksAgentId)}
                            onClose={() => setTasksOpen(false)}
                          />
                        </Suspense>
                      ) : panel || searchOpen || threadsOpen ? (
                        <SidePanel
                          dock={!panel}
                          resize={!panel ? "side" : undefined}
                          inAddress={Boolean(panel)}
                          label={
                            panel
                              ? t("threads.side.label")
                              : searchOpen
                                ? t("searchPage.panel.label")
                                : chrome?.dm
                                  ? t("threads.popover.direct")
                                  : t("threads.popover.label", { channel: channel.name })
                          }
                          onClose={() => {
                            setPanel(null);
                            setSearchOpen(false);
                            setThreadsOpen(false);
                          }}
                        >
                          {searchOpen && (
                            <MessageLookContext.Provider value={namedLook}>
                              <Suspense fallback={null}>
                                <LazySearchResultsPanel
                                  channelId={channel.id}
                                  hidden={Boolean(panel)}
                                  jumping={focusDone ? undefined : focusTarget}
                                  onClose={() => setSearchOpen(false)}
                                  onOpenThread={(id, focus) => {
                                    hitThread.current = id;
                                    setPanel({ id, reply: false, focus });
                                  }}
                                />
                              </Suspense>
                            </MessageLookContext.Provider>
                          )}
                          {threadsOpen && (
                            <ChannelThreadsPanel
                              channelId={channel.id}
                              channelName={chrome?.dm ? undefined : channel.name}
                              hidden={Boolean(panel)}
                              filter={threadsFilter}
                              onFilterChange={setThreadsFilter}
                              onClose={() => setThreadsOpen(false)}
                              onOpenThread={(id) => {
                                hitThread.current = id;
                                setPanel({ id, reply: false });
                              }}
                            />
                          )}
                          {panel && (
                            <Suspense fallback={<ChannelSkeleton thread panel />}>
                              <LazyThreadPage
                                key={`${panel.id}:${panel.focus ?? ""}`}
                                threadId={panel.id}
                                reply={panel.reply}
                                focusMessageId={panel.focus}
                                onClose={() => {
                                  setPanel(null);
                                  setSearchOpen(false);
                                  setThreadsOpen(false);
                                }}
                                {...(searchOpen
                                  ? { onBack: () => setPanel(null) }
                                  : threadsOpen
                                    ? {
                                        onBack: () => setPanel(null),
                                        backLabel: t("threads.view.backTo", {
                                          where: chrome?.dm
                                            ? t("threads.popover.direct")
                                            : t("threads.popover.in", { channel: channel.name }),
                                        }),
                                      }
                                    : {})}
                                onGone={() => {
                                  setPanel(null, { replace: true });
                                  toast.show(t("threads.view.notFoundTitle"));
                                }}
                                onSeeInChannel={(messageId, channelId) => {
                                  if (channelId !== channel.id) return false;
                                  setPanel(null);
                                  // The panel covers the conversation: the results close too (the header's field keeps the
                                  // words, one click brings them back).
                                  setSearchOpen(false);
                                  setThreadsOpen(false);
                                  jumpTo(messageId);
                                  return true;
                                }}
                              />
                            </Suspense>
                          )}
                        </SidePanel>
                      ) : docShown ? null : (
                        side &&
                        dmAgent &&
                        dmSidebar.sheet && (
                          <Suspense fallback={null}>
                            <LazyAgentSidebar
                              agent={dmAgent}
                              onClose={() => (profileInPane ? askProfileClose("pane") : dmSidebar.closeSheet())}
                              channelId={channel.id}
                              {...(paneSettings ? { settings: paneSettings } : {})}
                            />
                          </Suspense>
                        )
                      )}
                      {panelDocked ? null : side && dmAgent && side.docked && !dmSidebar.sheet ? (
                        sideReady || profileInPane ? (
                          <Suspense fallback={sidePending}>
                            <LazyAgentSidebar
                              agent={dmAgent}
                              channelId={channel.id}
                              onHide={side.toggle}
                              {...(paneSettings ? { settings: paneSettings } : {})}
                            />
                          </Suspense>
                        ) : (
                          sidePending
                        )
                      ) : (
                        !chrome &&
                        membersColumn.column && (
                          <Suspense fallback={null}>
                            <LazyMembersColumn
                              channel={channel}
                              people={channelPeople}
                              agents={channelAgents}
                              {...(addsMembers ? { onAdd: addMembers } : {})}
                            />
                          </Suspense>
                        )
                      )}
                    </div>
                  </Tag>
                  {consultId && (
                    /* Rows from more than the two people of a DM: they keep their names there too. */
                    <MessageLookContext.Provider value={namedLook}>
                      <Suspense fallback={null}>
                        <LazyConsultationDialog
                          key={consultId}
                          channelId={channel.id}
                          channelName={chrome?.composerTarget ? null : channel.name}
                          consultationId={consultId}
                          group={consult?.group}
                          onClose={() => setConsult(null)}
                          // The composer takes the focus once the dialog is gone: its trap would hold it while open.
                          onTalk={(handle) => {
                            setConsult(null);
                            actions.insertMention(handle);
                            requestAnimationFrame(() => actions.focusComposer());
                          }}
                          onAnswer={() => {
                            setConsult(null);
                            requestAnimationFrame(() => actions.focusComposer());
                          }}
                          renderMessage={(m, grouped) => (
                            <ErrorBoundary resetKey={m} fallback={unshownLine}>
                              <TimelineMessage
                                message={m}
                                channelName={m.channelId === channel.id ? channel.name : undefined}
                                grouped={grouped}
                                entering={false}
                                modelLabels={NO_LABELS}
                                readOnly
                              />
                            </ErrorBoundary>
                          )}
                        />
                      </Suspense>
                    </MessageLookContext.Provider>
                  )}
                  {savingSkillRunId !== null && (
                    <Suspense fallback={null}>
                      <LazySaveRunSkillDialog
                        key={savingSkillRunId}
                        open
                        runId={savingSkillRunId}
                        onClose={() => setSavingSkillRunId(null)}
                      />
                    </Suspense>
                  )}
                  {!chrome && !profile && membersColumn.sheet && (
                    <Suspense fallback={null}>
                      <LazyMembersSheet
                        channel={channel}
                        isMember={readable}
                        people={channelPeople}
                        agents={channelAgents}
                        onDetails={() => {
                          membersColumn.closeSheet();
                          setDetailsOpen(true);
                        }}
                        {...(addsMembers
                          ? {
                              onAdd: () => {
                                membersColumn.closeSheet();
                                addMembers();
                              },
                            }
                          : {})}
                        onClose={membersColumn.closeSheet}
                      />
                    </Suspense>
                  )}
                  {modelDialogAgent && (
                    <Suspense fallback={null}>
                      <LazyChangeAiDialog agent={modelDialogAgent} onClose={() => setModelDialogAgent(null)} />
                    </Suspense>
                  )}
                </ChannelThreadsContext.Provider>
              </ChannelThreadsPanelContext.Provider>
            </ChannelActionsContext.Provider>
          </MessageLookContext.Provider>
        </AgentPanelContext.Provider>
      </PushAskContext.Provider>
    </SecondaryReadyContext.Provider>
  );
  const composerStopRunIds = useMemo(() => {
    const ids = [
      ...new Set([composerStopRunId, panelStopRunId, ...panelWorkStopRunIds].filter((id): id is string => Boolean(id))),
    ];
    return ids.length > 0 ? ids : EMPTY_STRINGS;
  }, [composerStopRunId, panelStopRunId, panelWorkStopRunIds]);
  return (
    <GoogleDocPanelContext.Provider value={docControl}>
      <WorkStopAllowedContext.Provider value={workStopsAllowed}>
        <WorkStripStopContext.Provider value={stripStopRunIds}>
          <ComposerStopContext.Provider value={composerStopRunIds}>{page}</ComposerStopContext.Provider>
        </WorkStripStopContext.Provider>
      </WorkStopAllowedContext.Provider>
    </GoogleDocPanelContext.Provider>
  );
}

/** Rows right after a thread marker or a closed thread's line keep their own header. */
function ungroupAfter(items: TimelineItem[], special: (m: MessageType) => boolean): TimelineItem[] {
  let after = false;
  return items.map((item) => {
    if (item.kind !== "message") {
      after = false;
      return item;
    }
    const out = after && item.grouped ? { ...item, grouped: false } : item;
    after = special(item.message);
    return out;
  });
}

const unshownLine = () => <UnshownLine />;
const unshownPart = () => <UnshownLine part />;

/**
 * Each part of a message (its text, a card, its receipts) in its own boundary: one that fails to draw is a quiet line
 * and the text and the other parts stay. The row's boundary still holds the rest (the header).
 */
function Parts({ resetKey, children }: { resetKey: unknown; children: ReactNode }) {
  return Children.map(children, (part) => {
    if (part == null) return null;
    return (
      <ErrorBoundary resetKey={resetKey} fallback={unshownPart}>
        {part}
      </ErrorBoundary>
    );
  });
}

/**
 * Persisted rows, then the agents' live blocks at the end (their replies are posted there, after what people sent
 * meanwhile). One flat keyed list: an answer seen live is drawn under its block's key, so the final message takes a
 * drawn block's place without a remount. Memoized: a run's events don't re-render it.
 */
const EMPTY_AGENTS: Agent[] = [];

/** Isolates draft state from `ChannelView` so keystrokes only re-render the composer dock. */
const ChannelComposerDock = memo(function ChannelComposerDock({
  bridgeRef,
  boxRef,
  userId,
  orgId,
  channelId,
  threadId,
  draftKey,
  dmAgent,
  dmPerson,
  agentByHandle,
  agentById,
  missionReply,
  onCancelMissionReply,
  uploading,
  failedFiles,
  failedNotice,
  locked,
  filesCount,
  onDraftAsFile,
  sendTyping,
  quoteBar,
  aboutBar,
  pageBar,
  composerProps,
}: {
  bridgeRef: RefObject<{ get: () => string; set: Dispatch<SetStateAction<string>> }>;
  boxRef: RefObject<HTMLTextAreaElement | null>;
  userId: string;
  /** For the checks a draft gets before it leaves (`chat/SendChecks.tsx`). */
  orgId: string;
  channelId: string;
  threadId?: string;
  draftKey: string | null;
  dmAgent?: Agent;
  dmPerson?: boolean;
  agentByHandle: Map<string, Agent>;
  agentById: Map<string, Agent>;
  missionReply: { missionId: string; label: string } | null;
  onCancelMissionReply: () => void;
  uploading: boolean;
  failedFiles: boolean;
  failedNotice?: ReactNode;
  locked: boolean;
  filesCount: number;
  onDraftAsFile: () => void;
  sendTyping: (value: string) => void;
  quoteBar: ReactNode;
  aboutBar: ReactNode;
  pageBar: ReactNode;
  composerProps: Omit<
    ComponentProps<typeof Composer>,
    "value" | "onChange" | "sendBlocked" | "notice" | "header" | "pills"
  >;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useComposerDraft(
    userId,
    draftKeyOf(channelId, threadId),
    draftKey ? peekDraft(draftKey) : undefined,
    { join: draftKey ? draftJoins(draftKey) : false },
  );
  const latestDraftRef = useRef(draft);
  latestDraftRef.current = draft;
  bridgeRef.current = {
    get: () => latestDraftRef.current,
    set: setDraft,
  };
  const [handed] = useState(() => (draftKey ? peekDraft(draftKey) : undefined));
  const finishing = handed !== undefined && /:\s*$/.test(handed) && draft === handed;
  const draftAgents = useMemo(() => {
    if (!draft.includes("@")) return EMPTY_AGENTS;
    return [
      ...new Set(
        tokenizeBody(withoutQuotes(draft)).flatMap((tok) =>
          tok.type === "mention" ? [agentByHandle.get(tok.handle.toLowerCase())?.id] : [],
        ),
      ),
    ]
      .map((id) => (id ? agentById.get(id) : undefined))
      .filter((a): a is Agent => Boolean(a));
  }, [draft, agentByHandle, agentById]);
  const pillAgents = dmAgent || dmPerson ? [] : draftAgents;
  // Each passage quoted in the draft, with a way to take it out whole; the comments around it stay.
  const quotes = useMemo(() => quotesIn(draft), [draft]);
  const pills =
    pillAgents.length > 0 || missionReply || quotes.length > 0 ? (
      <>
        {quotes.map((q, i) => {
          const words = plainLine(q.text) || q.text;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the quotes of one draft, in order
            <span key={i} className="ac-composer__pill composer-reply composer-passage">
              <Icon name="quote" size={14} />
              <span className="ac-composer__pill-text">{words}</span>
              <button
                type="button"
                className="composer-reply__close"
                aria-label={t("channel.passage.remove", { text: clipWhole(words, 60) })}
                title={t("channel.passage.removeShort")}
                onClick={() => {
                  const next = removeQuote(draft, i);
                  flushSync(() => setDraft(next.value));
                  const box = boxRef.current;
                  box?.setSelectionRange(next.start, next.end);
                  box?.focus({ preventScroll: true });
                }}
              >
                <Icon name="close" size={14} />
              </button>
            </span>
          );
        })}
        {missionReply && (
          <span className="ac-composer__pill composer-reply">
            <Icon name="message" size={14} />
            <span className="ac-composer__pill-text">{t("missions.reply.pill", { label: missionReply.label })}</span>
            <button
              type="button"
              className="composer-reply__close"
              aria-label={t("missions.reply.cancel")}
              onClick={onCancelMissionReply}
            >
              <Icon name="close" size={14} />
            </button>
          </span>
        )}
        {pillAgents.map((a) => (
          <span key={a.id} className="ac-composer__agent">
            <AgentAvatar agentId={a.id} channelId={channelId} name={a.name} size="xs" />
            <span className="ac-composer__pill-text">{a.name}</span>
          </span>
        ))}
      </>
    ) : undefined;
  const header = quoteBar ? (
    <>
      {quoteBar}
      {aboutBar}
      {pageBar}
    </>
  ) : aboutBar ? (
    <>
      {aboutBar}
      {pageBar}
    </>
  ) : finishing ? (
    <div className="composer-quote" role="note">
      <Icon name="edit" size={16} />
      <span className="composer-quote__who">{t("teamPlan.firstTask.finish")}</span>
    </div>
  ) : (
    (pageBar ?? undefined)
  );
  const tooLong = tooLongToSend(draft);
  // Before it leaves: a deadline against my own day, and the links as the others here would open them.
  const checks = useSendChecks({ orgId, channelId, draft, onDraft: setDraft, links: !dmAgent });
  return (
    <Composer
      {...composerProps}
      header={
        checks ? (
          <>
            {header}
            {checks}
          </>
        ) : (
          header
        )
      }
      pills={pills}
      sendBlocked={uploading || failedFiles || tooLong}
      notice={
        tooLong ? (
          <LongDraftNotice
            length={draft.trim().length}
            onAsFile={locked || filesCount >= MAX_ATTACHMENTS ? undefined : onDraftAsFile}
          />
        ) : (
          failedNotice
        )
      }
      value={draft}
      onChange={(v) => {
        setDraft(v);
        if (v.trim()) sendTyping(v);
      }}
    />
  );
});

/** Start with the latest turns. Only fill in more when the viewport needs them. */
const INITIAL_WINDOW = 6;
/** Prepare the preceding rows before the person reaches the top of the mounted history. */
const HISTORY_AHEAD_PX = 640;
/** Window slice kept mounted at rest and added upward on scroll-up. */
const WINDOW_STEP = 20;

const Timeline = memo(function Timeline({
  items: originalItems,
  intro,
  ready,
  slots,
  runKeys,
  divider,
  channelId,
  channelName,
  scroller,
  focusMessageId,
  runVisible,
  dmPersonId,
  consultGroups,
  seenId = null,
  marks,
  progressive = false,
  sessionStart,
  lateLines,
}: {
  items: ReturnType<typeof buildTimeline>;
  intro?: ReactNode;
  /** The first page loaded: rows from then on slide in. */
  ready: boolean;
  /** The agents' blocks at work (`chat/run-slots.ts`). */
  slots: RunSlot[];
  /** Each block's key by run id: its final message is drawn under it. */
  runKeys: Map<string, string>;
  /** "Novas": before this row, fading once the person got there. */
  divider: { key: string; fading: boolean } | null;
  /** This conversation's channel, and which runs' threads it shows (a held browser card's place). */
  channelId: string;
  /** Current channel display name, passed down so timeline rows avoid `useChannels` subscriptions. */
  channelName?: string;
  /** Scroll container used by the top sentinel observer to expand older message windows cleanly. */
  scroller?: RefObject<HTMLElement | null>;
  /** Initial message deep link target so the visible window always includes it. */
  focusMessageId?: string;
  runVisible: { current: (r: { runId?: string; threadId: string | null; provisional?: boolean }) => boolean };
  /** A DM with this person: my turns' time lines keep the slot of their face (`SeenMark`). */
  dmPersonId?: string;
  /** The agents' questions to other agents: inside the replies that asked, and how their answers draw. */
  consultGroups: ConsultGroups;
  /** My message they read last: their face is its receipt. */
  seenId?: string | null;
  /** Messages that are a thread's context and still in the channel: the gutter mark. */
  marks: ReadonlySet<string>;
  /**
   * The current session's start, when someone started one: its line goes before the session's first message, only
   * where messages of this view are drawn above it (a session that continued an earlier one's), never on top.
   */
  sessionStart?: { at: string; line: ReactNode };
  /**
   * A run of the session before answered after the pencil: its line goes where its reply landed, before the first
   * message after it (or at the end), once per run (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-11-22).
   */
  lateLines?: readonly { at: string; key: string; line: ReactNode }[];
  /** Mount the tail and any linked row immediately, expanding upward via the top sentinel. */
  progressive?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const items = useRewriteRows(originalItems, focusMessageId);
  const initialWindow = !progressive
    ? Number.POSITIVE_INFINITY
    : !(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT &&
        typeof IntersectionObserver !== "undefined" &&
        !focusMessageId &&
        !divider?.key
      ? INITIAL_WINDOW
      : WINDOW_STEP;
  const [limit, setLimit] = useState(initialWindow);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const scrollAnchorRef = useRef<{ top: number; height: number } | null>(null);
  /** The first mounted row's key: rows arriving at the end never push it out (`chat/timeline-window.ts`). */
  const keptRef = useRef<string | null>(null);
  /** Tracks whether the previous commit was at the top of loaded rows (`from === 0`) and its first loaded message key so prepended older pages reveal immediately. */
  const prevTopRef = useRef<{ atTop: boolean; firstKey: string | null; firstMessageKey: string | null }>({
    atTop: false,
    firstKey: null,
    firstMessageKey: null,
  });
  /** Bumped when the window is set again (opened, trimmed at rest): the start may then move forward. */
  const [trims, setTrims] = useState(0);

  // Starting with the state we already have shouldn't remount the tail after the first layout.
  const windowFor = useRef({ channelId, progressive });
  useEffect(() => {
    if (windowFor.current.channelId === channelId && windowFor.current.progressive === progressive) return;
    windowFor.current = { channelId, progressive };
    setLimit(initialWindow);
    keptRef.current = null;
    prevTopRef.current = { atTop: false, firstKey: null, firstMessageKey: null };
    setTrims((n) => n + 1);
    scrollAnchorRef.current = null;
  }, [channelId, progressive, initialWindow]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `trims` lets the start move forward after a trim at rest
  const from = useMemo(() => {
    if (!progressive) return 0;
    return windowStart({
      keys: items.map((i) => i.key),
      limit,
      kept: keptRef.current,
      focus: [
        {
          index: focusMessageId ? items.findIndex((i) => i.kind === "message" && i.message.id === focusMessageId) : -1,
          before: 8,
        },
        { index: divider?.key ? items.findIndex((i) => i.key === divider.key) : -1, before: 4 },
      ],
    });
  }, [progressive, items, limit, focusMessageId, divider?.key, trims]);
  useLayoutEffect(() => {
    const firstKey = progressive ? (items[from]?.key ?? null) : null;
    const firstMessageKey = progressive ? (items.find((i) => i.kind === "message")?.key ?? null) : null;
    const prev = prevTopRef.current;
    // Older rows just prepended while the reader was already at the top (`from === 0`) and `limit` happened to equal
    // the previous count, leaving zero of the newly fetched rows mounted: reveal one window step immediately and
    // preserve scroll anchoring (works even when IntersectionObserver does not fire).
    if (progressive && prev.atTop && from > 0 && prev.firstKey !== null && firstKey === prev.firstKey) {
      const box = scroller?.current;
      if (box) scrollAnchorRef.current = { top: box.scrollTop, height: box.scrollHeight };
      const mounted = items.length - from;
      setLimit((n) => Math.max(n, mounted) + WINDOW_STEP);
    } else if (
      // In zero-height environments (where `followScroll` fetches older pages before the sentinel runs because
      // `IntersectionObserver` cannot fire without layout), reveal through the bottom step of the prepended page.
      progressive &&
      from > 0 &&
      !scroller?.current?.clientHeight &&
      prev.firstMessageKey !== null &&
      firstMessageKey !== null &&
      firstMessageKey !== prev.firstMessageKey
    ) {
      const prepended = items.findIndex((i) => i.key === prev.firstMessageKey);
      if (prepended > 0) {
        setLimit((n) => Math.max(n, items.length - prepended + WINDOW_STEP));
      }
    }
    keptRef.current = firstKey;
    prevTopRef.current = { atTop: progressive && from === 0, firstKey, firstMessageKey };
  }, [progressive, items, from, scroller]);
  const overflows = progressive && windowOverflows(items.length, from, WINDOW_STEP);

  // If the latest turns are short, fill the screen before paint. For long answers there is no timed second
  // mount competing with the first keystroke. The sentinel asks for more only as the reader approaches it.
  useLayoutEffect(() => {
    const box = scroller?.current ?? sentinelRef.current?.parentElement;
    if (!box || from === 0 || limit >= WINDOW_STEP || !box.clientHeight) return;
    // Six short rows may just miss the viewport. Grow in steps so one missing line never costs
    // a full page of markdown and controls on the opening frame.
    if (box.scrollHeight <= box.clientHeight) setLimit(Math.min(WINDOW_STEP, limit * 2));
  }, [from, limit, scroller]);

  useEffect(() => {
    const el = sentinelRef.current;
    const box = scroller?.current;
    if (!el || !box || from === 0 || typeof IntersectionObserver === "undefined") return;
    let pendingRaf = 0;
    const io = new IntersectionObserver(
      (list) => {
        // The agent's intro may stand above the sentinel. Its intersection, not the scroller's absolute
        // offset, tells us when the reader is close. An offset veto would lose the only crossing on a slow scroll.
        if (!list.at(-1)?.isIntersecting) {
          if (pendingRaf) cancelAnimationFrame(pendingRaf);
          pendingRaf = 0;
          return;
        }
        if (pendingRaf) return;
        pendingRaf = requestAnimationFrame(() => {
          pendingRaf = 0;
          if (!box.clientHeight) return;
          scrollAnchorRef.current = { top: box.scrollTop, height: box.scrollHeight };
          // A linked row can hold more than the nominal limit. Expand from the actual first row.
          // On arrival a short tail can already be in the margin. Fill the margin in smaller
          // steps while at the end, but keep a whole page ahead of an active reader.
          const atEnd = box.scrollHeight - box.clientHeight - box.scrollTop < 2;
          const step = atEnd && items.length - from < WINDOW_STEP ? INITIAL_WINDOW : WINDOW_STEP;
          setLimit((n) => Math.max(n, items.length - from) + step);
        });
      },
      { root: box, rootMargin: `${HISTORY_AHEAD_PX}px 0px 0px` },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      if (pendingRaf) cancelAnimationFrame(pendingRaf);
    };
  }, [from, items.length, scroller]);

  // The window gives its extra rows back only at rest: 350 ms after the last scroll, at the list's end. A trim timed
  // from the first scroll would land inside the glide to a new message, the jump `chat/timeline-window.ts` avoids.
  useEffect(() => {
    const box = scroller?.current;
    if (!box || !overflows || focusMessageId || divider?.key) return;
    let trimTimer: ReturnType<typeof setTimeout> | null = null;
    const onScroll = () => {
      if (trimTimer !== null) clearTimeout(trimTimer);
      trimTimer = null;
      if (box.scrollHeight - box.scrollTop - box.clientHeight >= 80) return;
      trimTimer = setTimeout(() => {
        trimTimer = null;
        if (box.scrollHeight - box.scrollTop - box.clientHeight < 80) {
          keptRef.current = null;
          setLimit(WINDOW_STEP);
          setTrims((n) => n + 1);
        }
      }, 350);
    };
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      box.removeEventListener("scroll", onScroll);
      if (trimTimer !== null) clearTimeout(trimTimer);
    };
  }, [scroller, overflows, focusMessageId, divider?.key]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: restore scrollTop once older rows prepend when `from` decreases
  useLayoutEffect(() => {
    const before = scrollAnchorRef.current;
    if (!before) return;
    scrollAnchorRef.current = null;
    const box = scroller?.current;
    // Chromium may have already anchored the visible row. Adding the growth to its new offset
    // would count the prepend twice and send a reader straight back to the end.
    if (box && box.scrollHeight > before.height) {
      box.scrollTop = before.top + (box.scrollHeight - before.height);
    }
  }, [from, scroller]);
  const { org } = useOrg();
  const secondaryReady = useContext(SecondaryReadyContext);
  // Hoist the blocked-people subscription and Set once for the entire timeline instead of per message row.
  const blockedPeople = useBlockedPeople(org.id, secondaryReady).data;
  const blockedIds = useMemo(
    () => (blockedPeople?.length ? new Set(blockedPeople.map((b) => b.userId)) : null),
    [blockedPeople],
  );
  const models = useModels(secondaryReady);
  const modelLabels = useMemo(
    () => new Map((models.data?.models ?? []).map((m) => [m.id, m.label] as const)),
    [models.data],
  );
  const [mountedAt] = useState(() => Date.now());
  // Rows that failed to draw: the row after one keeps its own header, or under the quiet line it would read as more of
  // whoever's header is above. ponytail: never cleared, so a row that draws again leaves the next one its header until
  // the conversation is reopened.
  const [unshown, setUnshown] = useState<ReadonlySet<string>>(() => new Set());
  const markUnshown = (key: string | null) => key !== null && setUnshown((s) => (s.has(key) ? s : new Set(s).add(key)));
  // Keys of the first load (idempotent, so a double render in StrictMode agrees).
  const initialKeys = useRef<Set<string> | null>(null);
  if (ready && initialKeys.current === null) initialKeys.current = new Set(items.map((i) => i.key));
  const initial = initialKeys.current;
  // A block slides in once, when it first shows (not the ones already working when the page opened).
  const blockEnters = useRef(new Map<string, boolean>());
  const threadsView = useChannelThreadsView();
  // Threads a mission link card already points to (the agent's reply): their start marker stays out.
  const linked = useMemo(
    () =>
      new Set(
        items.flatMap((i) => {
          const link = i.kind === "message" ? missionLinkOf(i.message.meta) : null;
          return link ? [link.threadId] : [];
        }),
      ),
    [items],
  );
  // Commands allowed without a card, a minute apart: one line for the run of them.
  const autoApproved = useMemo(
    () => groupAutoApproved(items.flatMap((i) => (i.kind === "message" ? [i.message] : []))),
    [items],
  );
  /** A closed thread is one line; the root of a thread made from a range is its marker (or stub). */
  const threadRow = (key: string, m: MessageType) => {
    // What reached an agent's conversation (a routine's report nobody answered yet, another agent's
    // answer): quiet lines, never a person's or the agent's own voice.
    if (noticeOf(m.meta)) {
      // An answer the reply that asked already shows (`ConsultGroup`): not drawn twice when that reply is close,
      // one line leading to it when it is farther up.
      const fold = consultGroups.folds.get(m.id);
      if (fold?.fold === "hide") return <Fragment key={key} />;
      if (fold?.fold === "line") return <ConsultAnswerLine key={key} message={m} consultation={fold.consultation} />;
      return <NoticeLine key={key} message={m} />;
    }
    // A mission's automatic lines (the plan changed, the computer went offline, a task ended): not a voice.
    if (missionPlanChangeOf(m.meta))
      return (
        <Suspense key={key} fallback={null}>
          <LazyMissionPlanChangeLine message={m} />
        </Suspense>
      );
    if (taskNoticeOf(m.meta))
      return (
        <Suspense key={key} fallback={null}>
          <LazyTaskNoticeLine message={m} />
        </Suspense>
      );
    // An agent took an issue made from this conversation: one quiet line with its link.
    if (issueTakenOf(m.meta)) return <IssueTakenLine key={key} message={m} />;
    if (autoApproved.hidden.has(m.id)) return <Fragment key={key} />;
    const autoGroup = autoApproved.groups.get(m.id);
    if (autoGroup)
      return (
        <Suspense key={key} fallback={null}>
          <LazyAutoApprovedLine messages={autoGroup} />
        </Suspense>
      );
    if (!threadsView) return null;
    const info = threadsView.byId.get(m.id);
    if (info?.state === "closed" && !closedByItself(info)) return <ClosedThreadLine key={key} thread={info} />;
    const start = threadStartOf(m.meta);
    if (start && !start.moved && linked.has(m.id)) return <Fragment key={key} />;
    // A thread that has a mission (also ones proposed before the link card existed): the same mission card.
    if (start && info?.mission) {
      return (
        <div key={key} className="mi-linkrow" data-message-id={m.id}>
          <Suspense fallback={null}>
            <LazyMissionLinkCard link={{ missionId: info.mission.id, threadId: m.id }} />
          </Suspense>
        </div>
      );
    }
    return start ? <ThreadStartLine key={key} message={m} start={start} thread={info} /> : null;
  };
  // A run can post more than one message (text before a card, the card, the final reply): only its
  // last one is drawn under the block's key, the others under their own (keys stay unique).
  const blockRows = useMemo(() => blockRowByRun(items, new Set(slots.map((s) => s.runId))), [items, slots]);
  // Each run's last message here carries its browser card while a take over holds it (`HeldBrowserCard`).
  // The sticker or GIF an agent adds after its reply (ADR 0091) is never its run's last message: the reply is.
  const lastByRun = useMemo(() => {
    const out = new Map<string, string>();
    for (const i of items)
      if (i.kind === "message" && i.message.agentRunId && !isMediaAfterReply(i.message.meta))
        out.set(i.message.agentRunId, i.key);
    return out;
  }, [items]);
  // Every agent at work has its block; the ones still waiting for their first words stay last.
  const waitingKey = useStreamsStructural((s) =>
    slots
      .filter((x) => {
        const r = s.runs[x.runId];
        return r && waitsForWords(r);
      })
      .map((x) => x.runId)
      .join(" "),
  );
  const drawn = useMemo(() => {
    const waiting = new Set(waitingKey.split(" "));
    return waitingLast(slots, (runId) => waiting.has(runId));
  }, [slots, waitingKey]);
  // A take over whose run has no live block and no message here: its card at the end (`HeldBrowserRow`).
  const heldPlaces = useHeldPlaces();
  const held = useMemo(
    () =>
      heldRowsIn(heldPlaces, {
        channelId,
        visible: (threadId) => runVisible.current({ threadId: threadId ?? null }),
        live: new Set(slots.map((x) => x.runId)),
        landed: new Set(lastByRun.keys()),
      }),
    [heldPlaces, channelId, runVisible, slots, lastByRun],
  );
  const shownMessages = useMemo(() => items.flatMap((i) => (i.kind === "message" ? [i.message] : [])), [items]);
  const hasQueuedWaits = useLiveSlice(
    "receipts",
    (receipts) =>
      Object.keys(receipts).length > 0 &&
      shownMessages.some((m) => receipts[m.id]?.agents.some(([, phase]) => phase === "queued")),
  );
  // The agent's options nobody answered yet: only they show "Usar a 1ª" and "Mudar algo" (PickedFiles).
  const openPick = useMemo(() => openPickOf(shownMessages), [shownMessages]);
  // One stop, one pill: a stopped task's notice goes into its reply's pill while that reply (or its block) is here.
  const stops = useMemo(() => stopsOf(shownMessages, slots), [shownMessages, slots]);
  const rows: ReactElement<{ message?: MessageType }>[] = [];
  const afterUnshown = () => unshown.has(rows.at(-1)?.key ?? "");
  const blockRow = (slot: RunSlot) => {
    if (!blockEnters.current.has(slot.key)) blockEnters.current.set(slot.key, ready && Date.now() - mountedAt > 1500);
    return (
      <RunBlock
        key={slot.key}
        runId={slot.runId}
        editOf={editing(shownMessages, slot.agentId) ? shownMessages.at(-1)?.id : undefined}
        grouped={false}
        entering={blockEnters.current.get(slot.key) ?? false}
        modelLabels={modelLabels}
      />
    );
  };
  let sessionPlaced = false;
  let lateAt = 0;
  let hasMessageRow = false;
  // A row after a consulted agent's words folded into its asker's quote (or replaced by a pair row) doesn't group under them.
  let afterRelayed = false;
  for (const [at, item] of items.entries()) {
    if (at < from) continue;
    // A consulted agent's words: the quote at the top of its asker's message right below, else its question's pair
    // row in their place (agents' talk never takes a row of its own here).
    if (item.kind === "message" && consultGroups.relayed.has(item.message.id)) {
      const standIn = consultGroups.standIns.get(item.message.id);
      if (standIn) rows.push(<ConsultAnswerLine key={item.key} message={item.message} consultation={standIn} />);
      afterRelayed = true;
      continue;
    }
    const grouped = item.kind === "message" && item.grouped && !afterUnshown() && !afterRelayed;
    afterRelayed = false;
    const after = items[at + 1];
    // Where it sits in its author's run: my own rows' bubbles square the corners they share.
    const run = runPosition(grouped, after?.kind === "message" && after.grouped && !unshown.has(item.key));
    if (divider?.key === item.key) {
      rows.push(
        <div key="unread-divider" className="channel__unread" data-fade={divider.fading || undefined}>
          {t("channel.unreadDivider")}
        </div>,
      );
    }
    if (item.kind === "day") {
      // Between days only, as the mock: never a date on top of the conversation (docs/adr/doug-0055-redesign-vidro.md).
      if (!hasMessageRow) continue;
      rows.push(
        <DayDivider key={item.key} day={item.iso}>
          {dayLabel(t, i18n.language, item.iso)}
        </DayDivider>,
      );
      continue;
    }
    if (item.kind !== "message") continue;
    const m = item.message;
    while (lateAt < (lateLines?.length ?? 0) && (lateLines?.[lateAt]?.at ?? "") <= m.createdAt) {
      const late = lateLines?.[lateAt];
      if (late) rows.push(<Fragment key={late.key}>{late.line}</Fragment>);
      lateAt++;
    }
    if (sessionStart && !sessionPlaced && m.createdAt >= sessionStart.at) {
      sessionPlaced = true;
      if (hasMessageRow) rows.push(<Fragment key="session-start">{sessionStart.line}</Fragment>);
    }
    const special = threadRow(item.key, m);
    if (special) {
      rows.push(special);
      if ((special as ReactElement<{ message?: MessageType }>).props?.message) hasMessageRow = true;
      continue;
    }
    const entering = !m.rewrite && initial !== null && entersWithMotion(item.key, m.createdAt, initial, mountedAt);
    const blockKey = m.agentRunId && blockRows.get(m.agentRunId) === item.key ? runKeys.get(m.agentRunId) : undefined;
    hasMessageRow = true;
    rows.push(
      blockKey && m.agentRunId ? (
        // Seen live: the same block, grouped as it was while it worked.
        <RunBlock
          key={blockKey}
          runId={m.agentRunId}
          message={m}
          channelName={m.channelId === channelId ? channelName : undefined}
          grouped={grouped}
          entering={false}
          modelLabels={modelLabels}
          contextMark={marks.has(m.id)}
          replyContext={item.context}
          lastOfRun={lastByRun.get(m.agentRunId) === item.key}
          run={run}
          relay={consultGroups.relays.get(m.id)}
        />
      ) : (
        <TimelineMessage
          key={item.key}
          message={m}
          channelName={m.channelId === channelId ? channelName : undefined}
          grouped={grouped}
          entering={entering}
          modelLabels={modelLabels}
          contextMark={marks.has(m.id)}
          replyContext={item.context}
          lastOfRun={Boolean(m.agentRunId && lastByRun.get(m.agentRunId) === item.key)}
          dmPersonId={dmPersonId}
          seen={m.id === seenId}
          helping={m.agentRunId && !isMediaAfterReply(m.meta) ? consultGroups.helping.get(m.agentRunId) : undefined}
          run={run}
          relay={consultGroups.relays.get(m.id)}
          blockedIds={blockedIds}
        />
      ),
    );
  }
  // The late replies' lines after every message drawn (they landed last).
  for (const late of lateLines?.slice(lateAt) ?? []) rows.push(<Fragment key={late.key}>{late.line}</Fragment>);
  if (hasQueuedWaits) {
    rows.push(
      <Suspense key="queue-waits" fallback={null}>
        <LazyQueueWaitTurns channelId={channelId} messages={shownMessages} />
      </Suspense>,
    );
  }
  for (const slot of drawn) rows.push(blockRow(slot));
  for (const place of held) rows.push(<HeldBrowserRow key={`held-${place.runId}`} place={place} />);
  // A row that fails to draw (data this build doesn't expect) is one quiet line: the rest of the conversation, the
  // sidebar and the composer keep working. Its message changing draws it again: a live block that broke has none,
  // so streaming never retries it, and its final message landing does.
  return (
    <OpenPickContext.Provider value={openPick}>
      <ConsultGroupsProvider value={consultGroups}>
        <StopsProvider value={stops}>
          <ThreadReplyingProvider channelId={channelId}>
            {from === 0 || typeof IntersectionObserver === "undefined" ? intro : null}
            {from > 0 && (
              <div
                ref={sentinelRef}
                className="channel__window-sentinel"
                style={{ height: 1, flexShrink: 0 }}
                aria-hidden="true"
              />
            )}
            {rows.map((row) => (
              <ErrorBoundary
                key={row.key}
                resetKey={row.props.message}
                onError={() => markUnshown(row.key)}
                fallback={unshownLine}
              >
                {row}
              </ErrorBoundary>
            ))}
          </ThreadReplyingProvider>
        </StopsProvider>
      </ConsultGroupsProvider>
    </OpenPickContext.Provider>
  );
});

/**
 * A person holds the agent's browser (Assumir) for a run that has no live block and posted nothing
 * here (it paused without a word, or ended): the card stays at the end of its conversation, as the
 * agent's row, until the browser is handed back.
 */
function HeldBrowserRow({ place }: { place: HeldPlace }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const held = useHeldTakeover(place.agentId, place.runId);
  if (!held) return null;
  const name = dir.agentById.get(place.agentId)?.name ?? t("channel.unknownAgent");
  return (
    <Message
      agent
      stacked
      bare
      avatar={<AgentAvatar agentId={place.agentId} name={name} state="idle" />}
      author={name}
      time={t("common.now")}
    >
      <Suspense fallback={null}>
        <LazyHeldBrowserCard agentId={place.agentId} runId={place.runId} name={name} />
      </Suspense>
    </Message>
  );
}

/** A run's last message asks whether a take over still holds its browser only this recently (older: events only). */
const HELD_RECENT_MS = 12 * 60 * 60_000;

/** Model names for the rows of "Ajustar trecho" (no usage line is shown there). */
const NO_LABELS = new Map<string, string>();
const NO_MARKS: ReadonlySet<string> = new Set();
const NO_MESSAGES: MessageType[] = [];

/** The live run as a message, while it has none (the block's header comes from the run): from when it started. */
function liveMessageOf(r: LiveRun): MessageType {
  return {
    id: `live:${r.runId}`,
    channelId: r.channelId,
    threadId: r.threadId,
    author: { type: "agent", id: r.agentId },
    body: "",
    mentionedAgentIds: [],
    agentRunId: r.runId,
    meta: {},
    createdAt: new Date(r.startedAt ?? Date.now()).toISOString(),
  } as MessageType;
}

/**
 * One agent's answer, from "pensando" to its final message: the live run while it works (drawn only for what it has
 * to show meanwhile, its browser card; its words show whole once posted), then the message, in the same component (same
 * element: nothing remounts or flashes). A message whose live row was drawn takes that row's place; one whose row never
 * drew slides in like any new row. Subscribed by run id, so a run's events re-render only this block.
 */
function RunBlock({
  editOf,
  runId,
  message,
  grouped,
  ...rest
}: {
  runId: string;
  editOf?: string;
  message?: MessageType;
  channelName?: string;
  grouped: boolean;
  entering: boolean;
  modelLabels: Map<string, string>;
  contextMark?: boolean;
  replyContext?: ReplyRef;
  lastOfRun?: boolean;
  run?: RunPosition;
  relay?: RelayedAnswer<MessageType>;
}) {
  const run = useLiveRun(message ? null : runId);
  const last = useRef<LiveRun | undefined>(undefined);
  if (run) last.current = run;
  const live = message ? undefined : (run ?? last.current);
  const liveId = live?.runId;
  const liveAgent = live?.agentId;
  const liveChannel = live?.channelId;
  const liveThread = live?.threadId;
  const liveStart = live?.startedAt;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the placeholder only depends on who and when
  const placeholder = useMemo(
    () => (live ? liveMessageOf(live) : null),
    [liveId, liveAgent, liveChannel, liveThread, liveStart],
  );
  // At work the bar above the composer speaks for it, and the block draws only for something to show (`rowShows`).
  // A run gone quiet meanwhile draws for "sem notícias · Atualizar": wake when that moment comes.
  const waits = Boolean(live && !message && waitsForWords(live));
  useDue(live?.lastEventAt ?? liveStart ?? null, QUIET_AFTER_MS, waits);
  const hidden = Boolean(live && !message && !rowShows(live, Date.now()));
  const shown = message ?? placeholder;
  // Its live row on the page: the view measures which blocks are in view again (the bar speaks for those out of it).
  const rowDrawn = useContext(RowDrawnContext);
  const drawnRun = live && !message && !hidden ? live.runId : null;
  useLayoutEffect(() => {
    if (drawnRun) rowDrawn?.();
  }, [drawnRun, rowDrawn]);
  const wasDrawn = useRef(false);
  if (drawnRun) wasDrawn.current = true;
  if (!shown || hidden) return null;
  // At work it never groups under the agent's own message: it starts as the waiting row with its face, and taking the
  // face away when the words arrive would move the row. Its saved message groups as any other.
  const together = message ? grouped : false;
  return (
    <TimelineMessage
      message={shown}
      live={
        live && editOf && (!live.triggerMessageId || live.triggerMessageId === editOf)
          ? { ...live, draft: undefined }
          : (live ?? null)
      }
      seenLive={message ? last.current : undefined}
      grouped={together}
      {...rest}
      entering={rest.entering || Boolean(message && !message.rewrite && !wasDrawn.current)}
      blockedIds={null}
    />
  );
}

/**
 * My roles don't let me talk to agents: only I see it (`agent.unavailable`, never
 * stored), right after my message that mentioned the agent.
 */
function LiveNotices({ channelId }: { channelId: string }) {
  const { t } = useTranslation();
  const notices = useLiveSlice("notices", (n) => n[channelId]);
  if (!notices?.length) return null;
  return (
    <>
      {notices.map((n) => (
        <p key={n.key} className="channel__notice ac-iconline" role="status">
          <Icon name="lock" size={16} />
          <span>{unavailableNotice(t)}</span>
        </p>
      ))}
    </>
  );
}

/** `memory.updated` cards (live, they aren't in the message list). */
function LiveMemoryCards({ channelId }: { channelId: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const cards = useLiveSlice("memory", (m) => m[channelId]);
  return (
    <>
      {(cards ?? []).map((c) => {
        const name = dir.agentById.get(c.agentId)?.name ?? t("channel.unknownAgent");
        return (
          <Message
            key={c.key}
            agent
            stacked
            bare
            avatar={<AgentAvatar agentId={c.agentId} name={name} state="idle" />}
            author={name}
            time={t("common.now")}
          >
            <Suspense fallback={null}>
              <LazyMemoryChangeCard update={c.update} agentId={c.agentId} />
            </Suspense>
          </Message>
        );
      })}
    </>
  );
}

/**
 * The block's header: the time it started, as any message. What it is doing and for how long is the
 * bar's above the composer (saying it twice was noise).
 */
function RunClock({ run }: { run: LiveRun }) {
  const { i18n } = useTranslation();
  const [at] = useState(() => new Date(run.startedAt ?? Date.now()).toISOString());
  return <time dateTime={at}>{formatTime(i18n.language, at)}</time>;
}

/** The run whose live row offers its stop: the bar's rule, the latest run here the viewer may stop. */
const RowStopContext = createContext<string | undefined>(undefined);
/** Told when a run's live row is drawn, so the view measures which blocks are in view again. */
const RowDrawnContext = createContext<(() => void) | undefined>(undefined);

/**
 * What the conversation's rows read from their view: the requests' registry, which row stops, "a row drew", and
 * which place the right hand's cards in them show (`seat`: its work here is on that one, not on the viewer's own).
 */
function RowsProvider({
  asks,
  stop,
  drawn,
  seat,
  children,
}: {
  asks: AskRegistry;
  stop: string | undefined;
  drawn: () => void;
  seat: Omit<Parameters<typeof ConversationSeat>[0], "children">;
  children: ReactNode;
}) {
  // The agents' live browser cards of this timeline: one shows each agent's page, the earlier ones fold.
  const [browserCards] = useState(createBrowserCardStack);
  return (
    <ConversationSeat {...seat}>
      <AskRegistryProvider value={asks}>
        <RowDrawnContext.Provider value={drawn}>
          <RowStopContext.Provider value={stop}>
            <BrowserCardStackProvider stack={browserCards}>{children}</BrowserCardStackProvider>
          </RowStopContext.Provider>
        </RowDrawnContext.Provider>
      </AskRegistryProvider>
    </ConversationSeat>
  );
}

/**
 * A run at work, under its row (docs/adr/doug-0046-conversation-without-technique.md, addendum 2026-11-27): once it made
 * a call, one quiet line, "◌ Buscando… · passo 2 ›", opening its steps; past a minute, the card: working for how long,
 * the step it is on, "Passos" and Parar. `liveLook` decides.
 */
function LiveWorkSummary({ run, name, color }: { run: LiveRun; name: string; color?: AgentColor }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { canStop, stop } = useStopRun();
  // A retry counts down by the second; otherwise the line moves slowly.
  const now = useNow(true, run.retry ? 1000 : 15_000);
  const work = run.work ?? [];
  const calls = toolCalls(toolItemsLive(work));
  const elapsed = Math.max(0, now - (run.workingSince ?? run.startedAt ?? now));
  // A provider retrying shows at once, even before the run's first call: the person sees why it takes longer.
  const look = run.retry ? (liveLook(elapsed, calls) === "card" ? "card" : "line") : liveLook(elapsed, calls);
  // Calm chat (ADR doug-0046 addendum 2026-12-04): the dots under the last message say it is at work, nothing more.
  if (look === "none" || calmChat(org)) return null;
  const said = run.retry
    ? retryWords(t, run.retry, now)
    : waitStep(t, work, elapsed >= STEP_WORDS_AFTER_MS ? run.step : undefined, simpleScreens(org));
  const steps = (
    <>
      <LiveReasoningText run={run} now={now} />
      <Suspense fallback={null}>
        <LazyLiveTools work={work} agentName={name} color={color} inDetails />
      </Suspense>
    </>
  );
  if (look === "line")
    return (
      <ReplyLine working label={replyLineText(t, { done: false, now: said, step: calls })}>
        {steps}
      </ReplyLine>
    );
  return (
    <ReplyCard
      tone="working"
      title={t("work.card.working")}
      side={t("work.card.for", { duration: workDuration(t, elapsed) })}
      step={said}
      stepsLabel={calls > 0 ? t("work.card.stepsAll", { count: calls }) : null}
      steps={steps}
      actions={
        isStoppable(run) && canStop(run) ? (
          <ReplyCardAction icon="stop" danger onClick={() => stop(run)}>
            {t("work.stop")}
          </ReplyCardAction>
        ) : null
      }
    />
  );
}

/** Under a live block: "sem notícias há 4 min · Atualizar" (what it does now is the bar's to say). */
function LiveRunStatus({ run }: { run: LiveRun }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const liveStore = useLiveStore();
  // A run with no news for minutes (orphaned by a restart?): say so and offer to check.
  const [, tick] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const again = () => tick((n) => n + 1);
    const sync = () => {
      if (pageVisible()) {
        if (!timer) timer = setInterval(again, 15_000);
      } else if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVis = () => {
      const wasOff = timer === null;
      sync();
      if (wasOff && pageVisible()) again();
    };
    sync();
    const off = onPageVisibleChange(onVis);
    // Back to the tab after a while: check right away.
    window.addEventListener("focus", again);
    return () => {
      off();
      if (timer) clearInterval(timer);
      window.removeEventListener("focus", again);
    };
  }, []);
  const [checking, setChecking] = useState(false);
  if (!isQuiet(run)) return null;
  const recheck = () => {
    setChecking(true);
    void reconcileChannelRuns(api, liveStore, org.id, run.channelId, [run.runId], qc)
      .then((dropped) => {
        if (dropped) void qc.invalidateQueries({ queryKey: keys.messages(org.id, run.channelId) });
      })
      .finally(() => setChecking(false));
  };
  return (
    <div className="run-status">
      <p className="ac-msg__activity run-quiet">
        {t("run.quiet", {
          minutes: Math.max(3, Math.floor((Date.now() - (run.lastEventAt ?? run.startedAt ?? 0)) / 60_000)),
        })}
        {" · "}
        <Button variant="ghost" size="sm" loading={checking} onClick={recheck}>
          {t("run.refresh")}
        </Button>
      </p>
    </div>
  );
}

/**
 * Under a stopped answer: "Parado por você · Continuar", or "No limite de passos · Continuar" under the
 * reply of a run that reached its step limit, or just Continuar under the end of a long work its AI provider failed. Continuar starts a new run of the same agent from where it
 * stopped; it goes away for everyone once someone pressed it.
 */
function StoppedLine({
  runId,
  byUserId,
  byAgentId,
  code,
  limit,
  owner,
  message,
}: {
  runId: string | null | undefined;
  byUserId: string | null | undefined;
  /** The agent that stopped it at that person's word (the right hand). */
  byAgentId?: string | null;
  /** Nobody stopped it: why (`run.agent_archived`…), said in the person's language. */
  code?: string | null;
  /**
   * The run ended at its step limit, or because it got stuck (`meta.stepLimit`), or its long work failed on its AI
   * provider (`meta.workEnd`, whose text already says so): nobody stopped it.
   */
  limit?: "steps" | "stuck" | "failed";
  /** Who may continue: the same people who may stop it. */
  owner: {
    agentId: string;
    channelId: string;
    threadId?: string | null;
    triggerMessageId?: string | null;
    before?: string | null;
    byUserId?: string | null;
  } | null;
  /** The stopped reply, once it is saved (its meta says when it was continued). */
  message?: MessageType;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const { canStop } = useStopRun();
  const cont = useContinueRun();
  const continued = useWasContinued(runId, message);
  const stop = useStopNotice(runId);
  // The agent works here again, or wrote after the stop: it went on, so the stop is over and offers nothing.
  const movedOn = useStopMovedOn(runId);
  // Its words when no person stopped it: the step limit, stuck, or its cause (an archived agent, a closed workspace);
  // long work its provider cut off says it in its text.
  const fallback = limit
    ? limit === "failed"
      ? null
      : t(limit === "stuck" ? "run.stuck" : "run.stepLimit")
    : !byUserId && !stop
      ? (runErrorText(t, code) ?? t("run.stopped"))
      : null;
  const said = Boolean(stop || byUserId || fallback);
  // Only a run a person stopped, one at its step limit, or long work its provider cut off, picks up again.
  const can = Boolean(runId && (byUserId || stop || limit) && owner && !continued && !movedOn && canStop(owner));
  if (!said && !can) return null;
  // Nothing to say (its text already says why): Continuar alone.
  if (!said && runId)
    return (
      <p className="ac-msg__activity run-canceled">
        <button type="button" className="run-continue" disabled={cont.isPending} onClick={() => cont.mutate(runId)}>
          <Icon name="play" size={14} />
          {t("run.continueRun")}
        </button>
      </p>
    );
  const go =
    can && runId ? (
      <EventPillAction
        lead={<Icon name="play" size={14} />}
        disabled={cont.isPending}
        onClick={() => cont.mutate(runId)}
      >
        {t("run.continueRun")}
      </EventPillAction>
    ) : undefined;
  const agent = owner ? (dir.anyAgent(owner.agentId)?.name ?? t("channel.unknownAgent")) : t("channel.unknownAgent");
  return (
    <StopPill
      agent={agent}
      who={{ notice: stop?.notice, at: stop?.at, byUserId, byAgentId }}
      fallback={fallback}
      cont={go}
      className="run-canceled"
    />
  );
}

/** Shows only after `ms` while `on` ("enviando" waits half a second: most sends never show it). */
/** True from `from + ms` on (now when `from` is unknown, i.e. counted from the mount), while `on`. */
function useDue(from: number | null, ms: number, on: boolean) {
  const [start] = useState(() => Date.now());
  const at = (from ?? start) + ms;
  const [, tick] = useState(0);
  const wait = at - Date.now();
  useEffect(() => {
    if (!on || wait <= 0) return;
    const again = () => tick((n) => n + 1);
    const timer = setTimeout(again, wait);
    // Back to the tab after a while: look again at once (a sleeping computer's timers run late).
    window.addEventListener("focus", again);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", again);
    };
  }, [on, wait]);
  return !on || wait <= 0;
}

function useAfter(ms: number, on: boolean) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!on) {
      setLate(false);
      return;
    }
    const timer = setTimeout(() => setLate(true), ms);
    return () => clearTimeout(timer);
  }, [ms, on]);
  return on && late;
}

/**
 * Above the composer when the connection drops: "Sem conexão. O que você mandar sai sozinho quando
 * voltar." (what is sent meanwhile waits and goes out on its own), then "Conectado de novo" for 1.6 s.
 * A socket that only reconnects for a moment says nothing.
 */
function ConnectionBanner({ status }: { status: ConnectionStatus }) {
  const { t } = useTranslation();
  const offline = useBrowserOffline();
  const reconnecting = status === "reconnecting";
  const [longReconnect, setLongReconnect] = useState(false);
  useEffect(() => {
    if (!reconnecting) {
      setLongReconnect(false);
      return;
    }
    const timer = setTimeout(() => setLongReconnect(true), 1500);
    return () => clearTimeout(timer);
  }, [reconnecting]);
  const down = offline || (reconnecting && longReconnect);
  const [back, setBack] = useState(false);
  const wasDown = useRef(false);
  useEffect(() => {
    if (down) {
      wasDown.current = true;
      setBack(false);
      return;
    }
    if (!wasDown.current) return;
    wasDown.current = false;
    setBack(true);
    const timer = setTimeout(() => setBack(false), 1600);
    return () => clearTimeout(timer);
  }, [down]);
  if (!down && !back) return null;
  return (
    <p className="channel__conn ac-iconline" data-back={!down || undefined} role="status">
      <Icon name={down ? "cloud" : "check"} size={16} />
      {/* Doug: no internet and a server that is only unreachable read differently. */}
      {down ? t(offline ? "channel.offline" : "channel.serverReconnecting") : t("channel.backOnline")}
    </p>
  );
}

const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));

/**
 * The live blocks (`data-run-id`) at least partly inside the scroller: measured once when they come
 * (no frame of the line above the composer for a block in plain sight), then by an IntersectionObserver.
 */
function useBlocksInView(scroller: { current: HTMLElement | null }, key: string) {
  const [inView, setInView] = useState<Set<string>>(() => new Set());
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` changes when blocks come or go
  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const rows = Array.from(root.querySelectorAll<HTMLElement>("[data-run-id]"));
    if (rows.length === 0) {
      setInView((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    if (typeof IntersectionObserver === "undefined") {
      const box = root.getBoundingClientRect();
      const now = new Set<string>();
      for (const row of rows) {
        const r = row.getBoundingClientRect();
        if (r.height > 0 && r.bottom > box.top && r.top < box.bottom) now.add(row.dataset.runId ?? "");
      }
      setInView((prev) => (sameSet(prev, now) ? prev : now));
      return;
    }
    const io = new IntersectionObserver(
      (entries) =>
        setInView((prev) => {
          const next = new Set(prev);
          for (const e of entries) {
            const id = (e.target as HTMLElement).dataset.runId ?? "";
            if (e.isIntersecting) next.add(id);
            else next.delete(id);
          }
          return sameSet(prev, next) ? prev : next;
        }),
      { root, threshold: 0 },
    );
    for (const row of rows) io.observe(row);
    return () => io.disconnect();
  }, [key]);
  return inView;
}

const sameAsks = (a: PendingAsk[], b: PendingAsk[]) => a.length === b.length && a.every((x, i) => sameAsk(x, b[i]));

/** Earlier in the conversation first. */
const byPlace = (a: HTMLElement, b: HTMLElement) =>
  a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;

/**
 * The requests waiting for the viewer whose cards are out of the scroller's view, in the conversation's order.
 * A card counts as on screen once 40px of it show at the top or 60px at the bottom (the composer's fade).
 * The cards register themselves (`AskRegistry`) and one IntersectionObserver watches them, so nothing scans the
 * rows while an agent writes; the list is published only when it changes.
 */
function useAsksOutOfView(scroller: { current: HTMLElement | null }, registry: AskRegistry, on: boolean) {
  const [out, setOut] = useState<PendingAsk[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list only exists for members; re-attach when it appears
  useEffect(() => {
    const root = scroller.current;
    setOut((prev) => (prev.length === 0 ? prev : []));
    if (!root || typeof IntersectionObserver === "undefined") return;
    // Each card: on screen (true), off (false), or not measured yet (null: not said, so no flash in the bar).
    const seen = new Map<HTMLElement, boolean | null>();
    const publish = () => {
      const next = [...registry.cards]
        .filter(([el]) => seen.get(el) === false)
        .sort(([a], [b]) => byPlace(a, b))
        .map(([, ask]) => ask);
      setOut((prev) => (sameAsks(prev, next) ? prev : next));
    };
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const el = e.target as HTMLElement;
          if (seen.has(el)) seen.set(el, e.isIntersecting);
        }
        publish();
      },
      { root, rootMargin: "-40px 0px -60px 0px", threshold: 0 },
    );
    // A card came, changed or left: watch the new ones, let go of the gone, say what changed.
    const sync = () => {
      for (const el of [...seen.keys()]) {
        if (registry.cards.has(el)) continue;
        io.unobserve(el);
        seen.delete(el);
      }
      for (const el of registry.cards.keys()) {
        // Only cards inside this scroller: anywhere else they would never read as in view.
        if (seen.has(el) || !root.contains(el)) continue;
        seen.set(el, null);
        io.observe(el);
      }
      publish();
    };
    const unsubscribe = registry.subscribe(sync);
    sync();
    return () => {
      unsubscribe();
      io.disconnect();
    };
  }, [registry, on]);
  return out;
}

/**
 * The bar right above the composer, one for everyone at work here and always one width: a glass pill (in
 * the first agent's color while agents work), their small faces (the typing dots first when only people type)
 * and one line that says it all. Agents simply at work aren't the bar's (docs/adr/doug-0055-redesign-vidro.md): their
 * step is one glass line over the composer (`InlineWorkLine`, in `inlineSlot`), with "Ver" opening what the run is doing
 * (`RunPeek`: the ask, the steps, the time and the stop) and the name or face its profile; no clock. The bar keeps a request waiting for you, what waits here, a question one agent
 * asked another, an agent in its browser, and people typing.
 */
function ActivityBar({
  channelId,
  threadId,
  visible,
  outOfView,
  onSee,
  asks,
  pendingAsks,
  onSeeAsk,
  waiting,
  onSeeWaiting,
  consultBlocks,
  member,
  inlineSlot,
  named = true,
  stoppable,
  onSeePane,
}: {
  channelId: string;
  /** A thread view: who types there (null: who types in the conversation itself). */
  threadId: string | null;
  /** Which runs belong here (a thread view shows only its own). */
  visible?: { current: (r: { threadId: string | null; provisional?: boolean }) => boolean };
  /** The run's block is not on screen ("Ver" brings it back). */
  outOfView: (runId: string) => boolean;
  /** "Ver": back to that block. */
  onSee: (runId: string) => void;
  /** Requests waiting for the viewer out of view: the bar says the first one instead of who works. */
  asks: PendingAsk[];
  /** Every request waiting for the viewer here, in view or not: a hand-off whose agent asks them says so. */
  pendingAsks: readonly PendingAsk[];
  /** "Ver" on a request: scrolls to it and lights it up. */
  onSeeAsk: (id: string) => void;
  /** What waits on the viewer here with no card loaded, oldest first: counted when no request above speaks. */
  waiting: WaitingItem[];
  /** "Ver" on that count: goes to the oldest one. */
  onSeeWaiting: (item: WaitingItem) => void;
  /** The run whose stop the composer already shows: the quiet line doesn't draw a duplicate stop for that same run. */
  stoppable?: string;
  /** Runs whose questions a block near the end shows (`ConsultGroup`): the line doesn't say them again. */
  consultBlocks: ReadonlySet<string>;
  /** The reader is in this conversation (may answer here). */
  member: boolean;
  /** Under the last message: where the agents' quiet working line goes (null until the timeline drew). */
  inlineSlot?: HTMLElement | null;
  /** That line says the agent's name (a group; a DM with an agent is only ever that agent). */
  named?: boolean;
  /** The line's name or face: the agent's profile (a DM's side panel, else its panel). */
  onSeePane?: (agentId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const secondaryReady = useContext(SecondaryReadyContext);
  const dir = useDirectory(org.id);
  const { canStop, stop: stopRun } = useStopRun();
  // The returns agents set here (a thread's own, else the main timeline's): the bar holds them while nobody works.
  const returns = returnsHere(useFollowUps(org.id, channelId, secondaryReady).data, threadId);
  const all = useStreamsStructural(
    (s) => runsInChannel(s, channelId).filter((r) => visible?.current(r) ?? true),
    sameActivityRuns,
  );
  const runs = all.filter((r) => r.status !== "failed");
  const typing = useLiveSlice("typing", (ty) => ty[channelId]);
  // Ticks while someone is on it (a question out counts: seen on the last render).
  const asking = useRef(false);
  const now = useSecond(runs.length > 0 || Boolean(typing) || asking.current);
  // An agent asking another one: "Dev está perguntando ao Infra… 0:12" (its run pauses meanwhile).
  const heard = useLiveSlice(
    "consults",
    (consults) => consultsIn(consults, channelId, now).filter((c) => visible?.current(c) ?? true),
    sameList,
  );
  // A reply near the end shows its questions with where each is and its clock: the asker's own work stays here. Work
  // handed off (ADR 0095 addendum) stays for as long as it is out, wherever its divider is: the bar never toggles.
  const consultList = useConsultations(org.id, channelId, secondaryReady).data;
  const agentLines = useAgentLines();
  // Calm chat (ADR doug-0046 addendum 2026-12-04): agents asking each other are their own business; whoever asked is
  // simply at work.
  const calm = calmChat(org);
  const consults = (
    calm
      ? []
      : [
          ...consultsForLine(
            heard.filter((c) => c.kind !== "note"),
            consultBlocks,
          ),
          ...heard.filter((c) => c.kind === "note"),
        ]
  ).map((c) => ({
    ...c,
    ...consultDetails(
      c,
      consultList ?? [],
      (id, run) => askOf(pendingAsks, id, run)?.on ?? null,
      (id) => lineStep(t, agentLines.get(id)),
    ),
  }));
  asking.current = consults.length > 0;
  const helped = calm && heard.some((c) => c.status === "asking");
  const ids = typingIn({ [channelId]: typing ?? {} }, channelId, now, me.user.id, threadId);
  // At work, its row shows only what it has to show meanwhile (its browser card): the bar says what it does, for how
  // long, and stops it. A row that says all that (none at work now) leaves the agent out while it is in view.
  const rowInView = (r: LiveRun) => !waitsForWords(r) && !outOfView(r.runId);
  const entries = entriesOffScreen(
    barEntries(
      runs,
      ids,
      (id) => dir.agentById.get(id)?.name ?? t("channel.unknownAgent"),
      (id) => dir.memberById.get(id)?.name,
      consults,
    ),
    runs,
    rowInView,
  );
  const active = entries.length > 0;
  // The agents at work here, each said under the last message (none waiting on an approval: its card says that).
  const working = runs.filter((r) => r.status === "thinking" || r.status === "queued" || r.status === "running");
  // Calm chat has no "Atualizar" on a quiet row (`LiveRunStatus`): its dots ask the server themselves, at most once a
  // minute, whether a run with no news for minutes is still at work, so they never hop on for a run that ended unheard.
  const api = useApi();
  const liveStore = useLiveStore();
  const checkedQuiet = useRef(0);
  const quietIds = calm ? working.filter((r) => isQuiet(r, now)).map((r) => r.runId) : [];
  const quietKey = quietIds.join(",");
  useEffect(() => {
    if (!quietKey || now - checkedQuiet.current < 60_000) return;
    checkedQuiet.current = now;
    void reconcileChannelRuns(api, liveStore, org.id, channelId, quietKey.split(","));
  }, [quietKey, now, api, liveStore, org.id, channelId]);
  const agents = entries.filter((e) => e.type === "agent");
  // The strip behind the bar (and the orbit) take the color of the first agent at work.
  const firstAgent = agents[0];
  // The time, "Ver" and the stop are one run's: with several agents, or one agent at work on two things at once
  // (docs/adr/doug-0038-parallel-work.md), the line can't say whose (each row and the composer still stop).
  const firstRuns = firstAgent ? runs.filter((r) => r.agentId === firstAgent.id) : [];
  const soloRun = agents.length === 1 && firstRuns.length === 1 ? firstRuns[0] : undefined;
  // Only while its row is out of view (a question it asks keeps its phrase here, its row in view or not).
  const soloAway = soloRun && !rowInView(soloRun) ? soloRun : undefined;
  const took = soloAway ? barElapsed(t, entries, runs, now) : null;
  // The row's own words for what it does now, after its name; a question out keeps its own phrase.
  const step =
    soloAway && firstAgent && !firstAgent.consult ? barStep(t, soloAway, i18n.language, now, simpleScreens(org)) : null;
  // Agents running code: "Ver código" with the live code and output, on technical screens only (ADR doug-0046: the
  // simple ones reach the steps through the bar's step line).
  const coding = simpleScreens(org)
    ? []
    : runs.filter((r) => !rowInView(r) && r.code && (r.work ?? []).some((w) => w.kind === "call" && w.running));
  // An agent working in its browser: the bar says so, and a click opens its browser card in the conversation.
  // Its row in view draws its browser card itself.
  const browsing = runs.find((r) => usesBrowser(r) && !rowInView(r));
  const openBrowser = browsing && !calm ? () => requestBrowserCard({ agentId: browsing.agentId }) : undefined;
  // A request waiting for you, out of view: the bar says that instead (waiting beats working).
  const ask = asks[0];
  const askName = ask ? (dir.anyAgent(ask.agentId)?.name ?? t("channel.unknownAgent")) : "";
  const away = ask ? undefined : waiting[0];
  const awayAgent = away?.asker?.type === "agent" ? dir.anyAgent(away.asker.id) : undefined;
  // Agents simply at work say it under the last message, not here: the bar keeps people typing, a question one agent
  // asked another and an agent in its browser.
  // A question one agent asked another keeps the bar for everyone at work (its clock and "Ver" are the bar's).
  // Calm chat: an agent in its browser is the dots too (its browser card is in its row).
  const quietWork = Boolean(inlineSlot) && (calm || (!agents.some((a) => a.consult) && !browsing));
  // Agents at work said under the last message take the people typing into the same line (the owner, 27 November 2026:
  // side by side, "BIA, CAIO e DUDA · … · Rafa está digitando"), so the bar keeps them only with no agent there.
  const typingInline = Boolean(inlineSlot) && quietWork && working.length > 0 && !calm;
  // Only who types: who records a voice message keeps the bar, which says it (it never reads "digitando").
  const isTyper = (e: (typeof entries)[number]) => e.type === "person" && e.activity.kind === "typing";
  const typers = typingInline ? entries.filter(isTyper).map((e) => e.name) : [];
  const pillEntries = quietWork ? entries.filter((e) => e.type !== "agent" && !(typingInline && isTyper(e))) : entries;
  // A request waiting for you, or what waits here, out of view: said under the last message (the card itself is what
  // waits, docs/adr/doug-0055-redesign-vidro.md), not in the bar; the bar keeps them only where there is no such line.
  const askHere = Boolean(inlineSlot) && Boolean(ask || away);
  const barAsk = !inlineSlot ? ask : undefined;
  const barAway = !inlineSlot ? away : undefined;
  const pill = !barAsk && !barAway && pillEntries.length > 0;
  // Nobody at work and nothing waiting on the reader: the soonest return rests in the same box (ADR 0037 addendum).
  const rest = !ask && !away && !active && returns.length > 0;
  // One agent's question or hand-off still out (ADR 0095 addendum): the consulted agent's state, its sky, its time, and
  // "Ver", which opens their talk (or, when its card waits on me, goes to the card). No stop: that is theirs.
  const consult = agents.length === 1 && firstAgent?.consult?.status === "asking" ? firstAgent.consult : undefined;
  const consultAsk = consult?.yours ? askOf(pendingAsks, consult.to, consult.toRun) : null;
  const consultTime = barConsultTime(i18n.language, consult, now);
  const openTalk = useChannelActions()?.openConsultation;
  const seeConsult = consultAsk
    ? () => onSeeAsk(consultAsk.ask.id)
    : consult?.id && openTalk
      ? () => openTalk(consult.id as string)
      : undefined;
  const skyOf = consult ? consult.to : firstAgent?.id;
  const consultTip =
    consult?.kind === "note" && firstAgent
      ? t("chat.consult.handedOff", {
          to: consult.toName,
          from: firstAgent.name,
          context: agentGrammar(firstAgent.name).context,
        })
      : undefined;
  return (
    <>
      {coding.map((r) =>
        r.code ? (
          <LiveCodeToggle
            key={r.runId}
            name={dir.agentById.get(r.agentId)?.name ?? t("channel.unknownAgent")}
            code={r.code}
            output={r.output ?? []}
          />
        ) : null,
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the "No navegador" button inside is the keyboard way; the pill is a bigger target */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: same */}
      <div
        className="ac-typing"
        aria-live="polite"
        data-active={pill || Boolean(barAsk) || Boolean(barAway)}
        data-rest={rest || undefined}
        data-ask={barAsk || barAway ? true : undefined}
        data-consult={pill && consult ? (consult.yours ? "you" : consult.wait ? "wait" : "work") : undefined}
        data-browser={pill && openBrowser ? true : undefined}
        onClick={
          pill && openBrowser
            ? (e) => {
                // Its own buttons (Ver) keep their job.
                if ((e.target as HTMLElement).closest("button, [role=dialog]")) return;
                openBrowser();
              }
            : undefined
        }
      >
        {barAsk && ask && (
          <>
            <ActivitySky color={colorOf(dir.anyAgent(ask.agentId))} />
            <span className="ac-typing__avatars" aria-hidden="true">
              <span className="ac-typing__tok">
                <AgentAvatar agentId={ask.agentId} size="xs" name={askName} state="waiting" />
              </span>
            </span>
            <WaitMark />
            <span className="ac-typing__text">
              {/* What it asks is the agent's or a person's own text: shown as written, never read as markup. */}
              <Trans
                t={t}
                i18nKey={`ask.bar.${ask.kind}` as const}
                values={{ name: askName, what: ask.what }}
                components={{ b: <b /> }}
                {...TYPED_VALUES}
              />
            </span>
            {asks.length > 1 && (
              <span className="ac-typing__more">{t("ask.bar.more", { count: asks.length - 1 })}</span>
            )}
            {/* A card holds only its own task (docs/adr/doug-0152-task-scoped-cards.md): the others at work here
                still show beside it. */}
            {working.length > 0 && (
              <span className="ac-typing__more" data-working="">
                {t("ask.bar.working", { count: working.length })}
              </span>
            )}
            <span className="ac-typing__sep" aria-hidden="true" />
            <button
              type="button"
              className="ac-typing__see"
              aria-haspopup={ask.review ? "dialog" : undefined}
              onClick={() => onSeeAsk(ask.id)}
            >
              {t("ask.bar.see")}
            </button>
          </>
        )}
        {barAway && away && (
          <>
            {awayAgent && (
              <>
                <ActivitySky color={colorOf(awayAgent)} />
                <span className="ac-typing__avatars" aria-hidden="true">
                  <span className="ac-typing__tok">
                    <AgentAvatar agentId={awayAgent.id} size="xs" name={awayAgent.name} state="waiting" />
                  </span>
                </span>
              </>
            )}
            <WaitMark />
            <span className="ac-typing__text">
              <b>{t("ask.bar.here", { count: waiting.length })}</b>
            </span>
            {working.length > 0 && (
              <span className="ac-typing__more" data-working="">
                {t("ask.bar.working", { count: working.length })}
              </span>
            )}
            <span className="ac-typing__sep" aria-hidden="true" />
            <button type="button" className="ac-typing__see" onClick={() => onSeeWaiting(away)}>
              {t("ask.bar.see")}
            </button>
          </>
        )}
        {pill && (
          <>
            {skyOf && !consult?.yours && <ActivitySky color={colorOf(dir.agentById.get(skyOf))} />}
            {/* Agents at work: their faces open the pill (their rows are out of view); people only typing: the dots
                first. Who records has a mark of their own by their words, and so has who types beside them. */}
            {(quietWork || !firstAgent) && someoneTypes(pillEntries) && !bothAtIt(pillEntries) && <TypingMark />}
            <WorkingStack entries={pillEntries} />
            {/* The phrase turns: the old one leaves upward, the new one comes from below. Names in ink. */}
            <span className="ac-typing__text" title={consultTip}>
              {step !== null && firstAgent && !quietWork ? (
                <BarStep
                  name={firstAgent.name}
                  step={step}
                  steps={
                    !calm && soloAway?.work?.some((w) => w.kind === "call")
                      ? {
                          label: t("chat.work.block", agentGrammar(firstAgent.name)),
                          node: (
                            <Suspense fallback={null}>
                              <LazyLiveTools
                                open
                                work={soloAway.work}
                                agentName={firstAgent.name}
                                color={colorOf(dir.agentById.get(firstAgent.id))}
                              />
                            </Suspense>
                          ),
                        }
                      : undefined
                  }
                />
              ) : (
                <BarPhrase entries={pillEntries} />
              )}
            </span>
            <ConsultClock entries={pillEntries} now={now} />
            {took && !quietWork && !calm && <span className="ac-typing__elapsed ac-num">{took}</span>}
            {consultTime && <span className="ac-typing__elapsed ac-num">{consultTime}</span>}
            {step !== null && !quietWork && <BarAlsoTyping entries={entries} />}
            {openBrowser && (
              <Button
                size="sm"
                variant="ghost"
                icon="globe"
                iconOnly
                className="ac-typing__browser"
                aria-label={t("browser.watch.title")}
                title={t("browser.watch.open")}
                onClick={openBrowser}
              />
            )}
            {seeConsult && (
              <>
                <span className="ac-typing__sep" aria-hidden="true" />
                <button type="button" className="ac-typing__see" onClick={seeConsult}>
                  {t("run.strip.see")}
                </button>
              </>
            )}
            {/* "Ver" once its row is in the conversation (before that, there is nothing to go back to). */}
            {!seeConsult && soloAway && rowShows(soloAway, now) && (
              <>
                <span className="ac-typing__sep" aria-hidden="true" />
                <button type="button" className="ac-typing__see" onClick={() => onSee(soloAway.runId)}>
                  {t("run.strip.see")}
                </button>
              </>
            )}
          </>
        )}
        {rest && <ReturnLine returns={returns} channelId={channelId} canAnswer={member} />}
      </div>
      {inlineSlot &&
        askHere &&
        createPortal(
          <div className="vd-inl-list vd-inl-list--ask">
            <div className="vd-inl vd-inl--ask" role="status">
              <span className="vd-inl__dot" aria-hidden="true" />
              <span className="vd-inl__text">
                {ask ? (
                  // What it asks is the agent's or a person's own text: shown as written, never read as markup.
                  <Trans
                    t={t}
                    i18nKey={`ask.bar.${ask.kind}` as const}
                    values={{ name: askName, what: ask.what }}
                    components={{ b: <b /> }}
                    {...TYPED_VALUES}
                  />
                ) : (
                  t("ask.bar.here", { count: waiting.length })
                )}
                {ask && asks.length > 1 && ` · ${t("ask.bar.more", { count: asks.length - 1 })}`}
              </span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                className="vd-inl__see"
                aria-haspopup={ask?.review ? "dialog" : undefined}
                onClick={() => (ask ? onSeeAsk(ask.id) : away && onSeeWaiting(away))}
              >
                {t("ask.bar.see")}
              </button>
            </div>
          </div>,
          inlineSlot,
        )}
      {inlineSlot &&
        quietWork &&
        (working.length > 0 || (calm && helped)) &&
        createPortal(
          <div className="vd-inl-list">
            {calm ? (
              <>
                <LiveConsultTree />
                <CalmTyping
                  key={working[0]?.runId}
                  agentId={working[0]?.agentId ?? heard.find((consult) => consult.status === "asking")?.agentId}
                  label={t("channel.writing")}
                  liveRun={working[0]}
                  now={now}
                  {...(working[0] && isStoppable(working[0]) && canStop(working[0]) && working[0].runId !== stoppable
                    ? { run: working[0], onStop: stopRun }
                    : {})}
                />
              </>
            ) : working.length === 1 && typers.length === 0 ? (
              <InlineWorkLine
                run={working[0] as LiveRun}
                name={lineName(dir.agentById.get((working[0] as LiveRun).agentId)?.name, t("channel.unknownAgent"))}
                named={named}
                now={now}
                onSee={onSeePane}
              />
            ) : (
              <InlineWorkTogether
                runs={working}
                nameOf={(id) => lineName(dir.agentById.get(id)?.name, t("channel.unknownAgent"))}
                typers={typers}
                now={now}
                onSee={onSeePane}
              />
            )}
          </div>,
          inlineSlot,
        )}
    </>
  );
}

/**
 * What an agent is doing, in a glass line over the composer (docs/adr/doug-0055-redesign-vidro.md): the agent's own
 * face, alive in its run's state (docs/adr/doug-0083-bot-alive.md), the step in lay words ("Montando a planilha"), its
 * name first in a group. "Ver" opens what the run is doing (`RunPeek`); the face and the name open its profile. No clock.
 */
function InlineWorkLine({
  run,
  name,
  named,
  now,
  onSee,
}: {
  run: LiveRun;
  name: string;
  /** Says the agent's name (a group). */
  named: boolean;
  now: number;
  onSee?: (agentId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  // The simple screens' phrase; technical screens (doug-0045) keep the agent's own words for a long step.
  const stepOf = (r: LiveRun) => {
    const said = runStepWords(t, r, i18n.language, now, simpleScreens(org));
    return said.charAt(0).toLocaleUpperCase(i18n.language) + said.slice(1);
  };
  // How far it is in its own plan, when its computer brain keeps one ("3 de 4", `agent.plan`).
  const position = planPosition(run.plan);
  const [open, setOpen] = useState(false);
  return (
    <div className="vd-inl-wrap">
      <div className="vd-inl" role="status">
        <LineFaces ids={[run.agentId]} runs={[run]} nameOf={() => name} onSee={onSee} />
        <span className="vd-inl__text">
          {named && (
            <>
              <LineName name={name} onSee={onSee && (() => onSee(run.agentId))} />
              {" · "}
            </>
          )}
          {stepOf(run)}
          {position && ` · ${t("places.run.planAt", position)}`}
        </span>
        <button
          type="button"
          className="vd-inl__expand"
          aria-expanded={open}
          aria-label={open ? t("chat.wait.hide") : t("chat.wait.show")}
          title={open ? t("chat.wait.hide") : t("chat.wait.show")}
          onClick={() => setOpen((was) => !was)}
        >
          <Icon name="chevronRight" size={14} />
        </button>
        <Suspense fallback={null}>
          <LazyRunPeek runs={[run]} nameOf={() => name} stepOf={stepOf} now={now} />
        </Suspense>
      </div>
      {open && (
        <section className="calm-reasoning" aria-label={t("chat.wait.show")}>
          <LiveReasoningText run={run} now={now} />
        </section>
      )}
    </div>
  );
}

/** An agent's name on the line: opens its profile. */
function LineName({ name, onSee }: { name: string; onSee?: () => void }) {
  return onSee ? (
    <button type="button" className="vd-inl__name" onClick={onSee}>
      {name}
    </button>
  ) : (
    <b>{name}</b>
  );
}

/** The faces of who is at work, a few at most (the names say the rest), each opening its profile. */
function LineFaces({
  ids,
  runs,
  nameOf,
  onSee,
}: {
  ids: string[];
  runs: LiveRun[];
  nameOf: (agentId: string) => string;
  onSee?: (agentId: string) => void;
}) {
  return (
    <span className="vd-inl__faces">
      {ids.slice(0, 3).map((id) => {
        const face = (
          <AgentAvatar
            key={id}
            agentId={id}
            channelId={runs.find((r) => r.agentId === id)?.channelId}
            size="sm"
            name={nameOf(id)}
          />
        );
        return onSee ? (
          <button key={id} type="button" className="vd-inl__face" aria-label={nameOf(id)} onClick={() => onSee(id)}>
            {face}
          </button>
        ) : (
          <span key={id} aria-hidden="true">
            {face}
          </span>
        );
      })}
    </span>
  );
}

/**
 * Several agents at work, and the people typing, on one line under the last message (the owner, 27 November 2026:
 * "lado a lado ao invés de um em cima do outro"): their names in a list ("BIA, CAIO e DUDA"), each opening its
 * profile, then what they do (their step when it is the same for all, else "trabalhando"), who is typing, and "Ver" with each one's task.
 */
function InlineWorkTogether({
  runs,
  nameOf,
  typers,
  now,
  onSee,
}: {
  runs: LiveRun[];
  nameOf: (agentId: string) => string;
  typers: string[];
  now: number;
  onSee?: (agentId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  // One name per agent, even when one runs two things at once (docs/adr/doug-0038-parallel-work.md).
  const ids = [...new Set(runs.map((r) => r.agentId))];
  const wordsOf = (r: LiveRun) => runStepWords(t, r, i18n.language, now, simpleScreens(org));
  const steps = new Set(runs.map(wordsOf));
  const said = steps.size === 1 ? ([...steps][0] as string) : t("sky.busy.thinking");
  const step = said.charAt(0).toLocaleUpperCase(i18n.language) + said.slice(1);
  // "A, B e C" in the reader's language, each name in its place.
  const fmt = conjunctionFormat(i18n.language);
  const parts = fmt.formatToParts(ids);
  const list = typers.length > 0 ? fmt.format(typers) : "";
  return (
    <div className="vd-inl" role="status">
      {ids.length > 0 && <LineFaces ids={ids} runs={runs} nameOf={nameOf} onSee={onSee} />}
      <span className="vd-inl__text">
        {parts.map((part, i) =>
          part.type === "element" ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: the list's parts never move
            <LineName key={i} name={nameOf(part.value)} onSee={onSee && (() => onSee(part.value))} />
          ) : (
            // biome-ignore lint/suspicious/noArrayIndexKey: the list's parts never move
            <span key={i}>{part.value}</span>
          ),
        )}
        {ids.length > 0 && ` · ${step}`}
        {list && `${ids.length > 0 ? " · " : ""}${t("channel.typing", { names: list, count: typers.length })}`}
      </span>
      {runs.length > 0 && (
        <Suspense fallback={null}>
          <LazyRunPeek
            runs={runs}
            nameOf={nameOf}
            stepOf={(r) => {
              const words = wordsOf(r);
              return words.charAt(0).toLocaleUpperCase(i18n.language) + words.slice(1);
            }}
            now={now}
          />
        </Suspense>
      )}
    </div>
  );
}

/**
 * One row; agent replies get feedback actions, people's messages get receipts. With `live`, the agent's
 * answer while it works (its steps, its words arriving, how to stop it): the same component, so the
 * final message takes over in place (`RunBlock`).
 */
const EMPTY_ANSWER_CARDS: Record<string, never> = {};

type RowMenuHandle = Pick<ReturnType<typeof useMessageMenu>, "more" | "touch" | "onContextMenu">;
interface RowMenuStore {
  current: RowMenuHandle | null;
  listeners: Set<() => void>;
}

/** Subscribes once to cached/live reactions; only mounts full pills & toggle mutation when reactions exist. */
function MessageReactionsSlot({
  messageId,
  initial,
  feedback,
  load,
}: {
  messageId: string;
  initial?: ReactionCount[];
  feedback?: boolean;
  load?: boolean;
}) {
  const { org } = useOrg();
  const loaded = useReactions(org.id, messageId, Boolean(load));
  const list = loaded.data ?? initial;
  if (!list?.some((r) => r.count > 0)) return null;
  return <MessageReactions messageId={messageId} initial={initial} feedback={feedback} />;
}

/** Mounts `useMessageReactions` (and its toggle mutation) only once a person actually clicks the react button. */
function ActiveReactButton({
  messageId,
  initial,
  feedback,
  open,
  onOpenChange,
  trigger,
}: {
  messageId: string;
  initial?: ReactionCount[];
  feedback?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement;
}) {
  const reactions = useMessageReactions(messageId, initial, { feedback });
  return (
    <Suspense fallback={trigger}>
      <LazyReactionsPopover
        open={open}
        onOpenChange={onOpenChange}
        onPick={(emoji) => reactions.toggle(reactionOf(emoji))}
        align="end"
        trigger={trigger}
      />
    </Suspense>
  );
}

function LazyReactButton({
  messageId,
  initial,
  feedback,
  onUse,
}: {
  messageId: string;
  initial?: ReactionCount[];
  feedback?: boolean;
  onUse?: () => void;
}) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      iconOnly
      icon="smile"
      aria-label={t("reactions.react")}
      onClick={() => {
        onUse?.();
        if (!loaded) {
          setLoaded(true);
          setOpen(true);
        }
      }}
    />
  );
  if (!loaded) return trigger;
  return (
    <ActiveReactButton
      messageId={messageId}
      initial={initial}
      feedback={feedback}
      open={open}
      onOpenChange={setOpen}
      trigger={trigger}
    />
  );
}

/** Subscribes to the row's lazily mounted menu controller only while a dropdown or touch menu is open. */
function LazyMenuEntries({ store, kind }: { store: RowMenuStore; kind: "more" | "touch" }) {
  const handle = useSyncExternalStore(
    useCallback(
      (notify: () => void) => {
        store.listeners.add(notify);
        return () => {
          store.listeners.delete(notify);
        };
      },
      [store],
    ),
    () => store.current,
  );
  const entries = handle ? handle[kind] : null;
  if (!entries || entries.length === 0) return null;
  return <MenuEntries entries={entries} />;
}

/** Mounted by `<Message>` only when a touch tap opens the row's touch menu; activates `RowMenuController` on demand. */
function LazyTouchMenuItems({ onActivate, getStore }: { onActivate: () => void; getStore: () => RowMenuStore }) {
  useLayoutEffect(() => {
    onActivate();
  }, [onActivate]);
  return <LazyMenuEntries store={getStore()} kind="touch" />;
}

/**
 * Lazily mounted per-row menu controller: calls `useMessageMenu` (including `chartBlocksOf`, pin/task mutations,
 * entry construction, and dialogs) only after a user opens "…", right-clicks, or taps the row on touch.
 */
function RowMenuController({
  message,
  channelName,
  feedback,
  readOnly,
  agentName,
  onSaveSkill,
  store,
  pendingContextRef,
}: {
  message: MessageType;
  channelName: string;
  feedback: boolean;
  readOnly: boolean;
  agentName: string;
  onSaveSkill?: () => void;
  store: RowMenuStore;
  pendingContextRef: RefObject<ReactMouseEvent | null>;
}) {
  const menu = useMessageMenu(message, channelName, {
    feedback,
    readOnly,
    agentName,
    ...(onSaveSkill ? { onSaveSkill } : {}),
  });
  useLayoutEffect(() => {
    store.current = { more: menu.more, touch: menu.touch, onContextMenu: menu.onContextMenu };
    for (const notify of store.listeners) notify();
    const pending = pendingContextRef.current;
    if (pending) {
      pendingContextRef.current = null;
      menu.onContextMenu(pending);
    }
  });
  return menu.dialog;
}

/** Shared hover/keyboard action bar for people and agents; defers reaction mutations and menu construction until opened. */
function RowActionsBar({
  message,
  authorName,
  feedback,
  onActivateMenu,
  getMenuStore,
  onReactUse,
}: {
  message: MessageType;
  authorName: string;
  feedback?: boolean;
  onActivateMenu: () => void;
  getMenuStore: () => RowMenuStore;
  onReactUse?: () => void;
}) {
  const { t } = useTranslation();
  const [moreOpen, setMoreOpen] = useState(false);
  const handleMoreOpenChange = useCallback(
    (open: boolean) => {
      if (open) onActivateMenu();
      setMoreOpen(open);
    },
    [onActivateMenu],
  );
  return (
    <div className="ac-msg__actions" role="toolbar" aria-label={t("channel.actions", { name: authorName })}>
      <LazyReactButton messageId={message.id} initial={message.reactions} feedback={feedback} onUse={onReactUse} />
      <ReplyButton message={message} />
      <Menu
        align="end"
        label={t("channel.more")}
        onOpenChange={handleMoreOpenChange}
        trigger={<Button variant="ghost" size="sm" iconOnly icon="more" aria-label={t("channel.more")} />}
      >
        {moreOpen ? <LazyMenuEntries store={getMenuStore()} kind="more" /> : null}
      </Menu>
    </div>
  );
}

/** Isolates `useDeferredValue(liveDraft)` in a leaf so streaming deltas don't double-render the whole `TimelineRow`. */
function StreamingDraftBody({
  draft,
  resolveMention,
  mentionTone,
  renderMention,
  wikiLink,
  accent,
  answers,
}: {
  draft: NonNullable<LiveRun["draft"]>;
  resolveMention: ComponentProps<typeof MessageBody>["resolveMention"];
  mentionTone: ComponentProps<typeof MessageBody>["mentionTone"];
  renderMention: ComponentProps<typeof MessageBody>["renderMention"];
  wikiLink: ComponentProps<typeof MessageBody>["wikiLink"];
  accent: ComponentProps<typeof MessageBody>["accent"];
  answers: ComponentProps<typeof MessageBody>["answers"];
}) {
  const deferredDraft = useDeferredValue(draft);
  const shownDraftText =
    deferredDraft && deferredDraft.key === draft.key && deferredDraft.text.trim() ? deferredDraft.text : draft.text;
  return (
    <MessageText key="body">
      <ClippedBody whole={answerRefs(shownDraftText).length > 0}>
        {(clip) => (
          <MessageBody
            className={clip}
            body={shownDraftText}
            resolveMention={resolveMention}
            mentionTone={mentionTone}
            renderMention={renderMention}
            wikiLink={wikiLink}
            accent={accent}
            answers={answers}
            streaming
          />
        )}
      </ClippedBody>
    </MessageText>
  );
}

function TimelineMessageStandalone(props: ComponentProps<typeof TimelineRow>) {
  const secondaryReady = useContext(SecondaryReadyContext);
  const fold = useBlockedFold(props.message, secondaryReady);
  return fold.folded ? <BlockedFold onShow={fold.show} /> : <TimelineRow {...props} />;
}

function TimelineMessageFolded({
  blockedIds,
  ...props
}: ComponentProps<typeof TimelineRow> & { blockedIds: ReadonlySet<string> | null }) {
  const [shown, setShown] = useState(false);
  const folded = !shown && blockedIds !== null && fromBlocked(props.message, blockedIds);
  return folded ? <BlockedFold onShow={() => setShown(true)} /> : <TimelineRow {...props} />;
}

/**
 * A message in the timeline: folded with "Mostrar" when its author is someone the person blocked
 * (docs/adr/doug-0120-report-and-block.md), else `TimelineRow`. Uses the hoisted `blockedIds` Set from `Timeline`
 * when provided so individual rows never mount per-row `useBlockedPeople` observers.
 */
export const TimelineMessage = memo(function TimelineMessage({
  blockedIds,
  ...props
}: ComponentProps<typeof TimelineRow> & { blockedIds?: ReadonlySet<string> | null }) {
  if (blockedIds !== undefined) {
    return <TimelineMessageFolded {...props} blockedIds={blockedIds} />;
  }
  return <TimelineMessageStandalone {...props} />;
});

const TimelineRow = memo(function TimelineRow({
  message: m,
  channelName,
  grouped,
  entering,
  modelLabels,
  contextMark,
  replyContext,
  live = null,
  seenLive,
  lastOfRun = false,
  dmPersonId,
  seen = false,
  helping,
  readOnly = false,
  run = "solo",
  relay,
}: {
  message: MessageType;
  channelName?: string;
  grouped: boolean;
  entering: boolean;
  modelLabels: Map<string, string>;
  /** Part of a thread's context (still in the channel): the quiet mark in the gutter. */
  contextMark?: boolean;
  /** Shown away from the message it answers: that message, quoted above (`buildTimeline`). */
  replyContext?: ReplyRef;
  /** The run still at work (the row is its live block; `message` is a placeholder). */
  live?: LiveRun | null;
  /** This answer was watched live here: its last live state (the steps fold into "3 passos"). */
  seenLive?: LiveRun;
  /** The last message of its run here: it carries the run's browser card while a take over holds it. */
  lastOfRun?: boolean;
  /** A DM with this person: my turn's time line keeps the slot of their face (`SeenMark`). */
  dmPersonId?: string;
  /** My latest message, which they read: their face in that slot. */
  seen?: boolean;
  /** Posted by a run answering another agent's question from here: "ajudando o Theo · Ver conversa". */
  helping?: RunConsultation;
  /** Shown where the person can't act on it (a question opened in the panel): no feedback, reactions or menu. */
  readOnly?: boolean;
  /** Its place in its author's run (`runPosition`): on my own rows, which bubble corners square off. */
  run?: RunPosition;
  /** Another agent's words this agent passes on (`relayedAnswers`): quoted at its top, as a reply quotes. */
  relay?: RelayedAnswer<MessageType>;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dismissRun = useDismissRun();
  const simple = simpleScreens(org);
  // Doug: copy a failed run's details (error, code, run id) for a report.
  const toast = useToast();
  const liveFailed = live?.status === "failed";
  // Refused by the workspace's standing: its own words, not the server's English.
  const refusal = liveFailed ? restrictionLine(t, live?.errorCode, live?.errorParams) : null;
  const liveWaiting = live?.status === "waiting_approval";
  // At work: its words show whole once posted. Meanwhile its face and what it has to show (its browser card, a quiet
  // run's notice), no name or time; the bar above the composer says what it does, for how long, and stops it.
  const waiting = Boolean(live && waitsForWords(live));
  const generation = live && waiting ? makingMedia(live) : null;
  const liveDraft = live && waiting ? live.draft : undefined;
  // A sent message that waits for the connection: not "Não enviada", it goes out on its own.
  const queued = useWaiting(m.local === "failed" ? m.clientId : undefined);
  const local = m.local === "failed" && queued ? "pending" : m.local;
  const slowSend = useAfter(500, local === "pending");
  const dir = useDirectory(org.id);
  const actions = useChannelActions();
  const pushAsk = useContext(PushAskContext);
  const threadsView = useChannelThreadsView();
  const threadLine = threadsView?.lines.get(m.id);
  const inChannel = threadsView !== null;
  const threadKnown = threadsView?.byId.has(m.id) ?? false;
  const [active, setActive] = useState(false);
  const agent = m.author.type === "agent" ? dir.agentById.get(m.author.id ?? "") : undefined;
  const person = m.author.type === "person" ? dir.memberById.get(m.author.id ?? "") : undefined;
  // An agent's message that mentions agents has one too: whom it handed work to, and who it only mentioned (ADR 0089).
  const receipted = (m.author.type === "person" || m.mentionedAgentIds.length > 0) && !m.local;
  // Mine in a DM between people: the slot of their face, from the moment it is sent, so it never rewraps a line.
  const own = m.author.type === "person" && m.author.id === me.user.id;
  const seenSlot = dmPersonId !== undefined && own;
  const name = dir.authorName(m.author, m.meta);
  // An integration app's message (ADR 0251): its mark and an "App" tag, never a person's or an agent's card.
  const app = m.author.type === "app" ? appAuthor(m.meta) : null;
  // A group's agent row says its role and its time after its name, muted, as the mock ("Rosa  Design · 09:19",
  // docs/adr/doug-0055-redesign-vidro.md); a DM's rows name nobody (the look's `names`).
  const msgLook = useContext(MessageLookContext);
  const namesShown = msgLook?.names !== false;
  // Its role's first part ("Design", not "Design e capas"); the profile keeps the whole role (`shortRole`).
  const roleLine = agent && namesShown && !live && agent.role?.trim() ? shortRole(agent.role) : null;
  // What a routine found, told by its agent (`meta.routine`): a tag that opens the routine, and the report
  // it answers on demand (that report's own line folds into this message).
  const routine = routineReplyOf(m);
  // Its report in parts (`meta.routineReport`): a card in place of the tag, under the words it opens with.
  const routineParts = routine ? routineReportOf(m.meta) : null;
  const [reportOpen, setReportOpen] = useState(false);
  // The other message it shows a piece of: its routine's report.
  const shownIds = useMemo(() => (routine?.noticeId ? [routine.noticeId] : []), [routine?.noticeId]);
  const shown = useCachedMessages(org.id, m.channelId, m.threadId, shownIds);
  const report = routine?.noticeId ? routineReportText(shown, routine.noticeId) : null;
  // A short reply it gave while its task kept working (the talker): its message, "enquanto trabalha".
  const talker = m.author.type === "agent" && isTalkerReply(m.meta);
  const wikiLink = useWikiLinkRenderer();
  // A stopped run's message (`meta.canceled`): the text so far, and "Interrompido por Walter" as a note.
  // A text the server wrote (`meta.bodyCode`, a deploy's notice) is shown in the person's language.
  const stopped = useMemo(
    () => splitCanceled(serverBody(t, m.body, m.meta, i18n.language), m.meta),
    [t, m.body, m.meta, i18n.language],
  );
  // A voice message's own text is what was typed beside its recording: its words are in the player.
  const said = reminderBody(listedText(stopped.body, m.meta), m.meta);
  // A long work's anchor once it's over: no promise left, and dimmed (its line says how it ended).
  // A review's decision: its body is the agent's instructions, shown whole only in the technical style.
  // Calm chat (ADR doug-0046 addendum 2026-12-04): who it asked on the way is its own business.
  const calm = calmChat(org);
  const decided = simple ? reviewDecisionOf(m.body, m.meta) : null;
  const words = decided
    ? decided.said
    : m.longWork || m.meta?.bodyCode === "work_auto_moved"
      ? workAnchorBody(t, said, m.meta, m.longWork, { calm })
      : said;
  // An agent's line in an answer line's shape that draws nothing never shows, a server from before it read them out
  // included (docs/adr/doug-0054-rich-answers.md).
  const spoken = m.author.type === "agent" ? withoutStrayDirectives(words) : words;
  // A routine's report in parts says its opening here, the words the lists announce it by; its card holds the rest.
  const reported = routineParts ? reportWords(spoken) : null;
  const body = reported ? reported.opening : spoken;
  const workOver = Boolean(m.longWork && workIsOver(m.longWork));
  // The person's pick on a choice card (ADR 0124): one compact line.
  const choiceReply = Boolean(m.meta?.choiceReply);
  // My own message with a code block or a table: the bubble takes the row's whole width.
  const wide = useMemo(() => own && hasWideBlock(body), [own, body]);
  // An agent's reply with search cards (docs/adr/doug-0054-rich-answers.md): its lines draw them, whole, and the sites
  // it drew on show under it ("Fontes").
  const answers = useMemo(
    () =>
      m.author.type === "agent" && m.agentRunId && answerRefs(body).length > 0
        ? { runId: m.agentRunId, cards: answerCardsOf(m.meta) }
        : null,
    [m.author.type, m.agentRunId, m.meta, body],
  );
  const sources = useMemo(() => (m.author.type === "agent" ? answerSourcesOf(m.meta) : []), [m.author.type, m.meta]);
  // A long message from one agent to another (ADR 0034): its first paragraph and "Ver mais", which opens the rest in
  // place. In a thread view (no panel), where it is already read, it stays whole.
  const foldsTalk = !live && !m.local && !readOnly && Boolean(actions?.openThread);
  const talk = useMemo(
    () =>
      foldsTalk && talksToAgent(m, (handle) => dir.agentByHandle.get(handle)?.id)
        ? foldTalk(body, TALK_LINE_CHARS.web)
        : null,
    [foldsTalk, m, body, dir.agentByHandle],
  );
  // The reply of a run that reached its step limit, or that stopped because it got stuck: Continuar under it too.
  const ended = stopped.canceled ? undefined : (m.meta?.stepLimit as { stuck?: unknown } | undefined);
  const atLimit = ended ? (ended.stuck === true ? "stuck" : "steps") : undefined;
  // A long work's end after its AI provider failed: Continuar under it as well.
  const providerCut = m.author.type === "agent" && Boolean(workContinuable(m.meta));

  const qc = useQueryClient();
  const resolvedChannelName =
    channelName ?? qc.getQueryData<Channel[]>(keys.channels(org.id))?.find((c) => c.id === m.channelId)?.name;
  // A plain reminder: the agent's own message, with a small "Reminder" label.
  const reminder = isReminderMessage(m.meta);
  const via = m.author.type === "person" ? appVia(m.meta) : null;
  // What a member wrote to the workspace's WhatsApp number, relayed here as theirs: the number's mark by its time.
  const whatsapp = m.author.type === "person" && fromWhatsApp(m.meta);
  const myHandle = dir.memberById.get(me.user.id)?.handle?.toLowerCase();
  const mentionsMe =
    !(m.author.type === "person" && m.author.id === me.user.id) && mentionsReader({ body, meta: m.meta }, myHandle);
  const renderMention = useCallback(
    (handle: string, key: string) => {
      // The mention of everyone: the reader's own word, marked as a mention of them.
      if (isEveryoneMention(m.meta, handle))
        return (
          <Mention key={key} className="ac-mention--me">
            @{everyoneWord(i18n.language)}
          </Mention>
        );
      const a = dir.agentByHandle.get(handle.toLowerCase());
      const p = a ? undefined : dir.memberByHandle.get(handle.toLowerCase());
      if (!a && !p) return `@${handle}`;
      const isMe = !!p && p.userId === me.user.id;
      const actor = a ? { type: "agent" as const, id: a.id } : { type: "person" as const, id: p?.userId ?? "" };
      const shown = a ? shownName(a.name) : (p?.name ?? handle);
      return (
        <ProfileTrigger
          key={key}
          actor={actor}
          label={t("profile.of", { name: shown })}
          className="profile-trigger--mention"
        >
          <Mention
            tone={isMe ? undefined : dir.mentionTone(handle)}
            person={Boolean(p)}
            face={<ActorAvatar actor={actor} name={shown} size="xs" />}
            className={isMe ? "ac-mention--me" : undefined}
          >
            @{shown}
          </Mention>
        </ProfileTrigger>
      );
    },
    [m.meta, i18n.language, dir, me.user.id, t],
  );
  const meta = m.meta ?? {};
  const standIn = modelStandInText(t, meta);
  const handoff = handoffOf(meta);
  const approvalId = typeof meta.approvalId === "string" ? meta.approvalId : null;
  const proposalId = typeof meta.proposalId === "string" ? meta.proposalId : null;
  const memoryUpdates = Array.isArray(meta.memoryUpdates)
    ? (meta.memoryUpdates as MemoryUpdate[]).filter(isMemoryUpdate)
    : [];
  const question = isQuestion(meta.question) ? meta.question : null;
  const secretRequest = isSecretRequest(meta.secretRequest) ? meta.secretRequest : null;
  // The agent needs a person in its browser (ADR 0040): the request card.
  const browserHandoff = m.author.type === "agent" ? browserHandoffOf(meta) : null;
  // Where it browsed (`meta.browser`) and what it did on its desktop (`meta.desktop`): each card stays
  // after the run, and its steps leave the work list.
  // Step summaries, no picture: activity, so with the person's setting off they fold behind "Ver detalhes" with the
  // tool block (`replyWork`, ADR doug-0046).
  const trailsShown = m.author.type === "agent";
  const browserTrail = useMemo(() => (trailsShown ? browserTrailOf(m.meta) : []), [trailsShown, m.meta]);
  const desktopTrail = useMemo(() => (trailsShown ? desktopTrailOf(m.meta) : []), [trailsShown, m.meta]);
  const onCards = useMemo(
    (): ScreenKind[] => [
      ...(browserTrail.length > 0 ? (["browser"] as const) : []),
      ...(desktopTrail.length > 0 ? (["desktop"] as const) : []),
    ],
    [browserTrail, desktopTrail],
  );
  // Files an agent made, or a person attached.
  const artifacts = artifactRefs(meta);
  // A GIF or a sticker (ADR 0091); with no words, the message is the picture alone.
  const media = useMemo(() => messageMediaOf(m.meta), [m.meta]);
  // A voice message is its recording: the player, under the text typed beside it if any (ADR 0100).
  const voice = useMemo(() => voiceOf(m.meta), [m.meta]);
  // The one an agent adds after its own reply: a message of its own, not a reply (no feedback, no run's cards).
  const mediaAfter = isMediaAfterReply(m.meta);
  // The run this message answers for (its steps, its browser, the questions it asked): none for that one.
  const replyRun = mediaAfter ? null : m.agentRunId;
  // "Responder": the message this one quotes.
  const quoted = useMemo(() => replyOf(m.meta) ?? replyContext ?? null, [m.meta, replyContext]);
  // About part of a live file (ADR 0199): its line in the same place, opening that part in the file.
  const liveRef = useMemo(() => messageLiveRef(m), [m]);
  const alertRef = useMemo(() => messageAlertRef(m.meta), [m.meta]);
  const comment = useMemo(() => fileCommentOf(m.meta), [m.meta]);
  const page = useMemo(() => pageRefOf(m.meta), [m]);
  const googleFile = useMemo(() => openGoogleFileOf(m.meta), [m]);
  const screen = useMemo(() => screenRefOf(m.meta), [m]);
  // A mission's cards (ADR 0029): the plan, a decision, a review; a report says where it ran.
  const missionPlan = m.author.type === "agent" ? missionPlanOf(meta) : null;
  const missionDecision = m.author.type === "agent" && meta.missionDecision ? m : null;
  const missionReview = m.author.type === "agent" && meta.missionReview ? m : null;
  // The mission's end: what was delivered, what to check, Concluir missão / Pedir ajustes.
  const missionDelivery = m.author.type === "agent" && meta.missionDelivery ? m : null;
  // The executor asks to run a command off its allow list: the command card (Aprovar / Recusar / Aprovar sempre).
  const missionCommand = m.author.type === "agent" ? missionCommandOf(meta) : null;
  const missionReport = m.author.type === "agent" ? missionReportOf(meta) : null;
  const missionSuggestion = m.author.type === "person" ? missionSuggestionOf(meta) : null;
  // A mission proposed from here whose thread lives elsewhere: its link card under the reply.
  const missionLink = m.author.type === "agent" ? missionLinkOf(meta) : null;
  // Preparing the mission's copy of the project failed (ADR 0044): the card with "Tentar de novo".
  const missionSetup = missionSetupOf(meta);
  const missionCard = Boolean(
    missionPlan || missionDecision || missionReview || missionDelivery || missionCommand || missionSetup,
  );
  // The root of a mission in the channel: its work lives in its thread.
  const missionStart = !m.threadId && Boolean(meta.missionStart) && actions?.openThread !== undefined;
  // It asked other agents before answering: one row right before the reply, its run's questions (on the run's last
  // message here; a run at work shows them on none until its reply comes, the working line says them) and the ones
  // its `meta.consulted` names.
  const consulted = useMemo(() => (m.author.type === "agent" ? consultationsOf(m.meta) : []), [m.author.type, m.meta]);
  const reached = useMemo(() => reachHandoffs(m.meta), [m.meta]);
  const consults = useReplyConsults(
    m.author.type !== "agent" || m.local ? null : live ? m.agentRunId : lastOfRun ? replyRun : null,
    consulted,
    !live,
    reached,
  );
  const paired = relay ? consults.filter((c) => c.id !== relay.consultation.id) : consults;
  const pair =
    m.author.type === "agent" && m.author.id && paired.length > 0 ? (
      <ConsultPairRow askerId={m.author.id} items={paired} />
    ) : null;
  // Nobody called it: it joined the conversation on its own (`meta.joined`).
  const joined = m.author.type === "agent" && meta.joined === true;
  const joinedTip = joined ? t("chat.joined.tip", agentGrammar(name)) : null;
  // The root of an issue's work thread (the person asked the agent to implement it): the issue card, no text.
  const issueWork = issueWorkOf(meta);
  // "O Claude Code não está disponível agora": its computer is offline; one card that waits, then says it's back.
  const brainNotice = m.author.type === "agent" ? brainUnavailableOf(meta) : null;
  const waitNotice = brainNotice && isOfflineNotice(brainNotice) ? brainNotice : null;
  // An agent's run parked until a device it named is back: one card that waits, then says it's back.
  const deviceWait = m.author.type === "agent" ? deviceWaitOf(meta) : null;
  // "Ada não vai responder porque não tem uma IA conectada": one card with Connect, in place of its text.
  const noAi = m.author.type === "agent" && noAiCardOf(meta) !== null;
  // An agent's card whose button opens the app's own dialog, filled in ("Conectar uma IA para Ada").
  const actionCard = m.author.type === "agent" && actionCardOf(meta) !== null;
  // Lodi's weekly card opens with its week in words: the message's text, in a bubble where words go, the card under it.
  const weekCard = actionCard && actionCardOf(meta)?.kind === "team_week";
  // "I'll answer when the plan resets": "Don't run it" while that run still waits.
  const usageWait = m.author.type === "agent" ? usageWaitOf(meta) : null;
  // A picture or PDF it opened reached its AI as text only: "Trocar modelo" under the reply that says so.
  const filesFix = m.author.type === "agent" ? filesTextOnlyOf(meta) : null;
  // Background memory & skill reviewer notices and Ask-first skill cards (docs/adr/doug-0096-memory-reviewer.md).
  const skillSuggestion = m.author.type === "agent" ? skillSuggestionOf(meta) : null;
  const memoryReviewNotice = m.author.type === "agent" ? memoryReviewNoticeOf(meta) : null;
  const card =
    approvalId ||
    waitNotice ||
    deviceWait ||
    noAi ||
    actionCard ||
    proposalId ||
    memoryUpdates.length > 0 ||
    skillSuggestion ||
    memoryReviewNotice ||
    question ||
    secretRequest ||
    missionCard ||
    issueWork;
  const feedback = !readOnly && m.author.type === "agent" && !card && !m.local && !live && !mediaAfter;
  // Watched live here: the steps it took stay in the block, folded ("3 passos"), instead of the summary.
  const keptAll = seenLive?.work?.length ? seenLive.work : null;
  const keptSteps =
    keptAll && onCards.length > 0
      ? keptAll.filter((w) => !(w.kind === "call" && onCards.some((s) => isScreenTool(w.tool, s))))
      : keptAll;
  // The work behind the reply: under it for a person who turned it on, else folded behind "Ver detalhes" (ADR
  // doug-0046). What waits for the person (approvals, files, questions) never folds.
  const workShown = showsActivity(org);
  const keptShown = Boolean(keptSteps?.length && seenLive);
  const savedShown = Boolean(
    m.author.type === "agent" && replyRun && !card && !m.local && !keptAll && !m.meta?.consultation,
  );
  const trailsHere = Boolean(m.author.id && !m.local);
  // Card or line (ADR doug-0046 addendum 2026-11-27): long work in a card, a quick reply's one quiet line.
  const workInput = {
    trails: trailsHere ? browserTrail.length + desktopTrail.length : 0,
    items: keptShown && keptSteps ? toolItemsLive(keptSteps, true) : null,
    meta: savedShown ? m.meta : undefined,
    skipScreens: onCards,
  };
  const delivered = m.local ? 0 : (calm ? calmProofOf : proofOf)(m.meta).length;
  const look =
    m.author.type === "agent"
      ? replyLook(org, {
          ...workInput,
          longWork: m.longWork && !m.local ? m.longWork : null,
          durationMs: replyDurationMs(m.meta),
          delivered,
          stopped: Boolean(stopped.canceled || atLimit || providerCut),
          showsFiles: replyShowsFiles(m.meta),
        })
      : "none";
  // The run's own steps under a card's "Passos" or the line: a background work's card shows its plan instead.
  const workFolded = look === "line" || (look === "card" && !m.longWork);
  const stepCount = replySteps(workInput) || workInput.trails;
  const hasRealWork = Boolean(
    m.author.type === "agent" &&
      replyRun &&
      !m.local &&
      !readOnly &&
      !live &&
      !stopped.canceled &&
      !card &&
      !m.meta?.consultation &&
      stepCount >= 1 &&
      actions?.saveSkill,
  );
  const showInlineSaveSkill = hasRealWork && (stepCount >= 2 || delivered > 0);
  const saveThisRun = replyRun ? () => actions?.saveSkill?.(replyRun) : undefined;
  const [menuActivated, setMenuActivated] = useState(false);
  const menuStoreRef = useRef<RowMenuStore | null>(null);
  const pendingContextRef = useRef<ReactMouseEvent | null>(null);
  const getMenuStore = useCallback((): RowMenuStore => {
    if (!menuStoreRef.current) menuStoreRef.current = { current: null, listeners: new Set() };
    return menuStoreRef.current;
  }, []);
  const activateMenu = useCallback(() => setMenuActivated(true), []);
  const activateRow = useCallback(() => setActive(true), []);
  const handleContextMenu = useCallback(
    (e: ReactMouseEvent) => {
      const existing = menuStoreRef.current?.current;
      if (existing) {
        existing.onContextMenu(e);
        return;
      }
      if (e.defaultPrevented || !contextMenusOn() || keepsSystemMenu(e.target)) return;
      if ((e.nativeEvent as PointerEvent).pointerType === "touch" || matchesNow(TOUCH)) return;
      if (m.local) return;
      e.preventDefault();
      pendingContextRef.current = {
        defaultPrevented: false,
        target: e.target,
        currentTarget: e.currentTarget,
        clientX: e.clientX,
        clientY: e.clientY,
        nativeEvent: e.nativeEvent,
        preventDefault() {},
      } as unknown as ReactMouseEvent;
      getMenuStore();
      setMenuActivated(true);
    },
    [m.local, getMenuStore],
  );
  // A row with a bar has the same actions in a menu that a tap opens on touch (an agent's sticker gets a person's).
  const personBar = (m.author.type === "person" || mediaAfter) && !m.local;
  const agentCardBar = m.author.type === "agent" && Boolean(card) && !m.local && !live && !mediaAfter;
  const liveRunId = live?.runId;
  const liveCards = live?.cards;
  const liveAnswers = useMemo(
    () => (liveRunId !== undefined ? { runId: liveRunId, cards: liveCards ?? EMPTY_ANSWER_CARDS } : undefined),
    [liveRunId, liveCards],
  );
  const pinFrom = useMemo(
    () =>
      m.author.type === "agent" && m.author.id && !m.local && !readOnly
        ? { messageId: m.id, agentId: m.author.id }
        : null,
    [m.author.type, m.author.id, m.id, m.local, readOnly],
  );
  const barred = !readOnly && (feedback || personBar || agentCardBar);
  const trailCards = (
    <>
      {browserTrail.length > 0 && m.author.id && trailsHere && (
        <Suspense fallback={null}>
          <LazyBrowserTrailCard
            agentId={m.author.id}
            runId={m.agentRunId ?? null}
            name={name}
            steps={browserTrail}
            stopped={stopped.canceled ? stopped : null}
            recent={Date.now() - Date.parse(m.createdAt) < HELD_RECENT_MS}
          />
        </Suspense>
      )}
      {desktopTrail.length > 0 && m.author.id && trailsHere && (
        <Suspense fallback={null}>
          <LazyBrowserTrailCard
            agentId={m.author.id}
            runId={m.agentRunId ?? null}
            name={name}
            steps={desktopTrail}
            stopped={stopped.canceled ? stopped : null}
            screen="desktop"
          />
        </Suspense>
      )}
    </>
  );
  // What a card's "Passos" or a quick reply's line opens: the screens' trails and the run's own steps.
  const foldedSteps = workFolded ? (
    <>
      {trailCards}
      {keptShown && keptSteps ? (
        <Suspense fallback={null}>
          <LazyLiveTools
            work={keptSteps}
            agentName={name}
            color={colorOf(agent)}
            done
            stopped={stopped.canceled}
            inDetails
          />
        </Suspense>
      ) : null}
      {savedShown && replyRun && (
        <Suspense fallback={null}>
          <LazySavedTools
            runId={replyRun}
            meta={m.meta}
            agentName={agent?.name ?? name}
            color={colorOf(agent)}
            skipScreens={onCards}
            inDetails
          />
        </Suspense>
      )}
    </>
  ) : null;
  // What's in a `MessageText`, for the bubbles: the name opens the first, the time ends the last (a row with none keeps
  // them above its cards). At work, nothing: its words show whole once posted.
  const bodyShown = live
    ? false
    : !missionCard &&
      // A request says its action itself ("Pedido de aprovação: …" would repeat it).
      !approvalId &&
      // A secret request's card names the key itself: its fallback text ("Theo asked for a key") is for pushes.
      !secretRequest &&
      !issueWork &&
      !waitNotice &&
      !noAi &&
      !skillSuggestion &&
      !memoryReviewNotice &&
      !(actionCard && !weekCard) &&
      // A question's card already says it: its own text isn't repeated above.
      !(question && body.trim() === question.text.trim()) &&
      !(voice && !body.trim()) &&
      !choiceReply &&
      // Words, or a decision's head: a message with neither draws no bubble (an empty one reads as a broken row).
      Boolean(decided || body.trim());
  // People see name, time and text; the date, model and tokens wait behind the time. An agent's sticker after its
  // reply carries the reply's run: its model and tokens are the reply's, never said twice.
  const usage = m.author.type === "agent" && !mediaAfter ? messageUsage(m) : null;
  const responseTime = statusReplyTime(t, m);
  const details = [
    formatFullDate(i18n.language, m.createdAt),
    // The model and its tokens are for whoever chose the technical screens.
    usage && !simpleScreens(org)
      ? usageLine(t, i18n.language, usage, { modelLabel: modelLabels.get(usage.model) })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  // A message that is only a request (an approval, a question, a secret) says one time: when it was asked while it
  // waits, when it ended once it has, never both (ADR 0273, addendum of 2026-12-03). In bubbles it is a bubble of its
  // own: its name leads the card's top line and the asked time ends it. In the other looks its name line keeps the asked
  // time until the card ends with its own (request-card.css). A grouped row keeps its own times.
  const askOnly =
    !live &&
    !own &&
    !(grouped && !waiting && !pair) &&
    msgLook?.style !== "compact" &&
    !bodyShown &&
    !media &&
    !voice &&
    [approvalId, question, secretRequest].filter(Boolean).length === 1;
  const bubbled = msgLook?.style === "bubbles";
  const authorNode =
    m.author.type === "app" ? (
      <AppAuthorTags name={name} sender={app?.sender ?? null} />
    ) : m.author.id ? (
      <>
        <ProfileTrigger
          actor={{ type: m.author.type, id: m.author.id }}
          label={t("profile.of", { name })}
          className="profile-trigger--name"
        >
          {name}
        </ProfileTrigger>
        {/* A person's written status: its emoji, its words on hover (ADR 0084). An agent's row has none
          (docs/adr/doug-0055-redesign-vidro.md): its role and the time. */}
        {m.author.type === "person" && m.author.id && <AuthorStatus actor={{ type: "person", id: m.author.id }} />}
        {agent && namesShown && !live && (!askOnly || roleLine) && (
          <span className="vd-who">
            {askOnly ? roleLine : [roleLine, formatTime(i18n.language, m.createdAt)].filter(Boolean).join(" · ")}
          </span>
        )}
        {reminder && (
          <span className="msg-reminder">
            <Icon name="bell" size={14} />
            {t("channel.reminder")}
          </span>
        )}
        {routine && !routineParts && (
          <RoutineTag routine={routine} report={report} open={reportOpen} onToggle={() => setReportOpen((o) => !o)} />
        )}
        {via && <AppViaTag via={via} person={name} />}
        {talker && (
          <span
            className="msg-reminder msg-talker"
            title={t(talkerWaited(m.meta) ? "chat.notice.talkerWaitingTip" : "chat.notice.talkerTip")}
          >
            {t(talkerWaited(m.meta) ? "chat.notice.talkerWaiting" : "chat.notice.talker")}
          </span>
        )}
        {helping && !calm && <ConsultHelpingTag consultation={helping} />}
      </>
    ) : (
      name
    );
  const requestHead = useMemo(
    () =>
      askOnly
        ? {
            who: bubbled && namesShown ? authorNode : null,
            time: bubbled ? <time dateTime={m.createdAt}>{formatTime(i18n.language, m.createdAt)}</time> : null,
          }
        : null,
    [askOnly, bubbled, namesShown, authorNode, m.createdAt, i18n.language],
  );
  return (
    <>
      {pair}
      <Message
        agent={m.author.type === "agent"}
        data-message-id={live ? undefined : m.id}
        data-run-id={live?.runId}
        data-live={live?.status}
        // What someone else wrote (an agent's answer, a teammate's message): lands at its start when long, read
        // from the top (an answer shares its live block's id, so only once). Never your own message.
        data-read-id={
          m.local
            ? undefined
            : m.author.type === "agent"
              ? (replyRun ?? m.id)
              : m.author.type === "person" && m.author.id !== me.user.id
                ? m.id
                : undefined
        }
        grouped={grouped && !waiting && !pair}
        own={own}
        run={run}
        // Where the conversation names who speaks (a group), mine too, as the mock: "Você · 09:12" over my bubble.
        ownHead={
          own && namesShown && !live ? (
            <>
              <b>{t("shell.you")}</b>
              <time dateTime={m.createdAt}>{formatTime(i18n.language, m.createdAt)}</time>
            </>
          ) : undefined
        }
        bare={waiting || !bodyShown}
        cardHead={askOnly && bubbled}
        quote={
          quoted || liveRef || alertRef || page || googleFile || screen || (!calm && relay) ? (
            <>
              {quoted && <QuotedMessage reply={quoted} />}
              {!calm && relay && <RelayQuote relay={relay} />}
              {liveRef && <LiveRefLine liveRef={liveRef} />}
              {liveRef && comment && (
                <FileCommentMark channelId={m.channelId} messageId={m.id} comment={comment} readOnly={readOnly} />
              )}
              {alertRef && <AlertRefLine alertRef={alertRef} />}
              {page && <PageRefLine page={page} />}
              {googleFile && <GoogleFileRefLine file={googleFile} />}
              {screen && <ScreenRefLine screen={screen} />}
            </>
          ) : undefined
        }
        nameColor={dir.nameColorOf(m.author)}
        waiting={waiting}
        entering={entering}
        streaming={Boolean(live) && !liveFailed && !liveWaiting}
        className={cx(
          local && `ac-msg--local ac-msg--${local}`,
          contextMark && "msg--context",
          mentionsMe && "ac-msg--mentions-me",
          wide && "ac-msg--wide",
        )}
        onMouseEnter={feedback ? activateRow : undefined}
        onFocus={feedback ? activateRow : undefined}
        onContextMenu={live || readOnly ? undefined : handleContextMenu}
        avatar={
          m.author.type === "app" ? (
            <AppMark color={app?.color ?? "graphite"} name={name} />
          ) : m.author.id ? (
            <ProfileTrigger
              actor={{ type: m.author.type, id: m.author.id }}
              label={t("profile.of", { name })}
              decorative
            >
              {m.author.type === "agent" ? (
                // At work: thinking, then writing; a saved message: the agent at rest (one no longer in the team too).
                // A person's 👍/👎 on this message plays a face on it (`applyReactions`).
                // Both wear their presence badge (ADR 0084).
                <AgentAvatar
                  agentId={m.author.id}
                  name={name}
                  state={live ? agentStateOfRun(live) : "idle"}
                  parado={!live || undefined}
                  reactionKey={live ? undefined : m.id}
                  presence
                />
              ) : person ? (
                <PersonAvatar id={person.userId} name={name} presence />
              ) : (
                <Avatar kind="person" name={name} />
              )}
            </ProfileTrigger>
          ) : m.author.type === "agent" ? (
            <AgentAvatar name={name} />
          ) : (
            <Avatar kind="person" name={name} imageUrl={person?.image} />
          )
        }
        author={authorNode}
        via={whatsapp ? { mark: <WhatsAppMark size={14} />, tip: t("apps.whatsappTip", { person: name }) } : undefined}
        time={
          live ? <RunClock run={live} /> : <time dateTime={m.createdAt}>{formatTime(i18n.language, m.createdAt)}</time>
        }
        gutterTime={live ? undefined : <time dateTime={m.createdAt}>{formatClock(i18n.language, m.createdAt)}</time>}
        meta={m.local || live ? undefined : details}
        note={joinedTip ? { label: t("chat.joined.label"), tip: joinedTip } : undefined}
        // At work it says no clock and has no stop: the line under the last message says its step, its pane stops it
        // (docs/adr/doug-0055-redesign-vidro.md).
        status={
          liveWaiting
            ? { icon: "waiting", label: t("channel.waitingApproval") }
            : local === "pending"
              ? {
                  // "enviando" only past half a second (most sends never show it); offline it says when it goes.
                  mark: slowSend ? <PixelSpinner size={14} /> : undefined,
                  label: (
                    <span className={slowSend ? undefined : "ac-visually-hidden"}>
                      {queued ? t("channel.sendingOffline") : t("channel.sending")}
                    </span>
                  ),
                }
              : waitNotice
                ? {
                    label: (
                      <Suspense fallback={null}>
                        <LazyAwayPill notice={waitNotice} agentId={m.author.id ?? null} />
                      </Suspense>
                    ),
                  }
                : undefined
        }
        aside={
          receipted || seenSlot ? (
            <>
              {receipted && <MessageReceipts message={m} part="check" />}
              {seenSlot && <SeenMark personId={seen ? dmPersonId : undefined} />}
            </>
          ) : undefined
        }
        foot={receipted ? <MessageReceipts message={m} part="line" /> : undefined}
        menu={
          barred
            ? {
                label: t("channel.actions", { name }),
                items: <LazyTouchMenuItems onActivate={activateMenu} getStore={getMenuStore} />,
              }
            : undefined
        }
        stacked={Boolean(card)}
      >
        {live && waiting && liveDraft?.text.trim() ? (
          // Its reply as it is written (docs/adr/doug-0054-rich-answers.md): its message takes this place once posted.
          <Parts resetKey={m}>
            <StreamingDraftBody
              key="body"
              draft={liveDraft}
              resolveMention={dir.mentionName}
              mentionTone={dir.mentionTone}
              renderMention={renderMention}
              wikiLink={wikiLink}
              accent={chartColorOf(agent)}
              answers={liveAnswers}
            />
            {/* Keep the generation under the draft while its tool runs. */}
            {generation && (
              <Suspense fallback={null}>
                <LazyMediaMaking kind={generation} />
              </Suspense>
            )}
            <Suspense fallback={null}>
              <LazyRunBrowserCard run={live} name={name} />
            </Suspense>
            <span className="ac-visually-hidden">{t("channel.writing")}</span>
          </Parts>
        ) : live && waiting ? (
          <Parts resetKey={m}>
            {/* The Doug at work with nothing written yet: a little Doug walking (docs/adr/doug-0060-animations.md). */}
            {isRightHand(agent) && !isQuiet(live) && (
              <span className="run-walker">
                <DougWalker />
              </span>
            )}
            {/* While it works: a quiet line, then a card with Parar past a minute (ADR doug-0046 addendum 2026-11-27). */}
            <LiveWorkSummary run={live} name={name} color={colorOf(agent)} />
            <LiveRunStatus run={live} />
            {generation && (
              <Suspense fallback={null}>
                <LazyMediaMaking kind={generation} />
              </Suspense>
            )}
            <Suspense fallback={null}>
              <LazyRunBrowserCard run={live} name={name} />
            </Suspense>
            <span className="ac-visually-hidden">{t("channel.writing")}</span>
          </Parts>
        ) : live ? (
          // Ended badly while at work: what went wrong, how to fix it, and its tools as far as they got.
          <Parts resetKey={m}>
            {liveFailed && (
              <div className="ac-msg__error-row" role="alert">
                <p className="ac-msg__error ac-iconline">
                  <Icon name="alert" size={16} />
                  {/* A known code is said in words; the stored error (a computer's code) only on hover, unless the
                      words already say what it said. */}
                  <span
                    title={!simple && !refusal && !live.errorParams?.detail ? (live.error ?? undefined) : undefined}
                  >
                    {runFailureLine(t, name, { code: live.errorCode, params: live.errorParams }, i18n.language) ??
                      (runErrorWords(live.error)
                        ? t("channel.runFailed", { agent: name, reason: live.error })
                        : t("channel.runFailedNoReason", { agent: name }))}
                  </span>
                </p>
                {live.agentId && (
                  <Suspense fallback={null}>
                    <LazyFailedRunFix code={live.errorCode} agentId={live.agentId} />
                  </Suspense>
                )}
                {/* Doug: the copy button joins the close ×, both in the row's last column, 8 apart. */}
                <span className="ac-msg__error-acts">
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    icon="copy"
                    aria-label={t("channel.copyRunDetails")}
                    title={t("channel.copyRunDetails")}
                    onClick={() =>
                      void copyText(
                        failedRunDetails({
                          agent: name,
                          line:
                            runFailureLine(
                              t,
                              name,
                              { code: live.errorCode, params: live.errorParams },
                              i18n.language,
                            ) ?? t("channel.runFailedNoReason", { agent: name }),
                          ...(live.error ? { error: live.error } : {}),
                          ...(live.errorCode ? { code: live.errorCode } : {}),
                          runId: live.runId,
                          at: new Date(),
                        }),
                        () => toast.show(t("channel.runDetailsCopied")),
                      )
                    }
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    icon="close"
                    aria-label={t("common.close")}
                    onClick={() => dismissRun(live.runId)}
                  />
                </span>
                {/* A turn that failed can be tried again, on the same AI or (its owner) another model. Last, so the
                    grid places the actions above on the reason's line first. */}
                {!refusal && <RetryRunActions run={live} agent={agent} />}
              </div>
            )}
            {/* Calm chat (ADR doug-0046 addendum 2026-12-04): what went wrong, never its steps. */}
            {workShown && (
              <Suspense fallback={null}>
                <LazyLiveTools work={live.work ?? []} agentName={name} color={colorOf(agent)} stopped />
              </Suspense>
            )}
            {/* Last, after its tools: for the person still in control of its browser (they hand back from it). */}
            <Suspense fallback={null}>
              <LazyRunBrowserCard run={live} name={name} />
            </Suspense>
          </Parts>
        ) : (
          <RequestHeadContext.Provider value={requestHead}>
            <Parts resetKey={m}>
              {routine && report && reportOpen && <RoutineReport text={report} />}
              {bodyShown && (
                <MessageText key="body" style={workOver ? { opacity: 0.6 } : undefined}>
                  {responseTime && (
                    <span className="work-reply-time">
                      <Icon name="bolt" size={14} />
                      {responseTime}
                    </span>
                  )}
                  {decided && (
                    <Suspense fallback={null}>
                      <LazyReviewDecisionHead decision={decided} mention={renderMention} />
                    </Suspense>
                  )}
                  {(!decided || body.trim()) && (
                    <RewriteText key={m.id} message={m}>
                      <ClippedBody lead={talk?.lead} whole={Boolean(answers)}>
                        {(clip, lead) => (
                          <MessageBody
                            className={clip}
                            body={lead ?? body}
                            resolveMention={dir.mentionName}
                            mentionTone={dir.mentionTone}
                            renderMention={renderMention}
                            wikiLink={wikiLink}
                            channelRefs={channelRefsOf(m.meta)}
                            accent={chartColorOf(agent)}
                            answers={answers}
                            pinFrom={pinFrom}
                          />
                        )}
                      </ClippedBody>
                    </RewriteText>
                  )}
                </MessageText>
              )}
              {routine && routineParts && reported && (
                <Suspense fallback={null}>
                  <LazyRoutineReportCard
                    routineId={routine.id}
                    name={routine.name}
                    parts={routineParts}
                    text={reported.rest}
                    spoken={bodyShown}
                  />
                </Suspense>
              )}
              {sources.length > 0 && (
                <AnswerSources sources={sources} words={{ sources: t("channel.answers.sources") }} />
              )}
              {bodyShown && /youtu(?:\.be|be\.com)/i.test(body) && <YouTubeCards orgId={org.id} body={body} />}
              {bodyShown && body.includes("docs.google.com") && <GoogleDocCards orgId={org.id} body={body} />}
              {choiceReply && (
                <p className="choice-reply">
                  <Icon name="check" size={14} />
                  <b>{choiceReplyLine(body)}</b>
                </p>
              )}
              {media && <ChatMedia media={media} />}
              {voice && <ChatVoice message={m} voice={voice} />}
              {/* Which model answered and why is the technical view's (ADR doug-0046 addendum 2026-12-04). */}
              {!calm && m.author.type === "agent" && handoff && <HandoffLine handoff={handoff} />}
              {!calm && m.author.type === "agent" && meta.speedFallback === true && <SpeedFallbackLine agent={agent} />}
              {!calm && m.author.type === "agent" && standIn && (
                <Suspense fallback={null}>
                  <LazyModelStandInLine text={standIn} agent={agent} meta={meta} />
                </Suspense>
              )}
              {(stopped.canceled || atLimit || providerCut) && (
                <StoppedLine
                  runId={m.agentRunId}
                  byUserId={stopped.byUserId}
                  byAgentId={stopped.byAgentId}
                  code={stopped.code}
                  limit={providerCut ? "failed" : atLimit}
                  owner={
                    m.author.type === "agent" && m.author.id
                      ? {
                          agentId: m.author.id,
                          channelId: m.channelId,
                          threadId: m.threadId ?? null,
                          triggerMessageId:
                            (typeof meta.triggerMessageId === "string" ? meta.triggerMessageId : null) ??
                            replyContext?.messageId ??
                            replyOf(m.meta)?.messageId ??
                            null,
                          before: m.createdAt,
                          byUserId: stopped.byUserId,
                        }
                      : null
                  }
                  message={m}
                />
              )}
              {local === "failed" && (
                // Why it didn't go, then the one way out: the same text again, or back in the field when only a change
                // to it can make it go.
                <div className="ac-msg__unsent" role="alert">
                  <p className="ac-msg__error ac-iconline">
                    <Icon name="alert" size={16} />
                    <span>{sendFailureText(t, m.sendFailure, i18n.language)}</span>
                  </p>
                  <button
                    type="button"
                    className="ac-link"
                    onClick={() => (sendNeedsEdit(m.sendFailure) ? actions?.editUnsent(m) : actions?.retry(m))}
                  >
                    {t(sendNeedsEdit(m.sendFailure) ? "channel.editSend" : "channel.retrySend")}
                  </button>
                </div>
              )}
              {m.author.type === "agent" &&
                !m.local &&
                (Boolean(meta.strategies) || Boolean(m.actions?.some((a) => a.kind === "strategy.changed"))) && (
                  <StrategyCards message={m} />
                )}
              {/* The team's record (receipts, checks, what it learned) is the technical view's. */}
              {!calm && m.author.type === "agent" && !m.local && (m.actions?.length ?? 0) > 0 && (
                <AgentActionReceipts message={m} />
              )}
              {m.author.type === "agent" && !m.local && handedTasksOf(m.meta).length > 0 && (
                <HandedTaskChips message={m} />
              )}
              {!m.local &&
                (m.body?.includes("/review/") ||
                  Boolean((m.meta as { videoReview?: { id?: unknown } } | undefined)?.videoReview?.id)) && (
                  <Suspense fallback={null}>
                    <LazyReviewCards message={m} />
                  </Suspense>
                )}
              {!calm && m.author.type === "agent" && !m.local && teamChecksOf(m.meta).length > 0 && (
                <Suspense fallback={null}>
                  <LazyTeamChecks message={m} />
                </Suspense>
              )}
              {m.author.type === "agent" && !m.local && reachOf(m.meta).length > 0 && (
                <Suspense fallback={null}>
                  <LazyReachLines message={m} />
                </Suspense>
              )}
              {m.author.type === "agent" && !m.local && Boolean(meta.feedbackOffer) && <FeedbackOfferRow message={m} />}
              {agent &&
                !calm &&
                memoryUpdates
                  .filter((u) => u.action !== "proposed")
                  .map((u) => (
                    <Suspense key={`${u.action}-${u.itemId}`} fallback={null}>
                      <LazyMemoryChangeCard update={u} agentId={agent.id} />
                    </Suspense>
                  ))}
              {workShown && trailCards}
              {lastOfRun && m.author.type === "agent" && m.author.id && replyRun && !m.local && (
                <HeldBrowserGate
                  agentId={m.author.id}
                  runId={replyRun}
                  name={name}
                  enabled={Date.now() - Date.parse(m.createdAt) < HELD_RECENT_MS}
                />
              )}
              {missionPlan && (
                <Suspense fallback={null}>
                  <LazyMissionPlanCard plan={missionPlan} />
                </Suspense>
              )}
              {missionReview && (
                <Suspense fallback={null}>
                  <LazyMissionReviewCard message={missionReview} />
                </Suspense>
              )}
              {missionSetup && (
                <Suspense fallback={null}>
                  <LazyMissionSetupCard setup={missionSetup} threadId={m.threadId ?? null} />
                </Suspense>
              )}
              {missionReport && (
                <Suspense fallback={null}>
                  <LazyMissionReportExtras report={missionReport} message={m} />
                </Suspense>
              )}
              {missionStart && (
                <Suspense fallback={null}>
                  <LazyMissionStartLink message={m} />
                </Suspense>
              )}
              {missionLink && (
                <Suspense fallback={null}>
                  <LazyMissionLinkCard link={missionLink} />
                </Suspense>
              )}
              {issueWork && (
                <IssueWorkCard work={issueWork} authorId={m.author.type === "person" ? (m.author.id ?? null) : null} />
              )}
              {artifacts.length > 0 && <PickedFiles message={m} refs={artifacts} />}
              {/* What it is still making holds its place, then is the file (ADR doug-0011). */}
              {m.author.type === "agent" && Boolean(meta.generations) && <GenerationsInReply message={m} />}
              {/* What it delivered (docs/adr/doug-0040-proof-on-delivery.md): one line, under the files it shows. With the
                  work folded it ends the fold's line instead, after the tools (ADR doug-0046): one quiet line, never two. */}
              {m.author.type === "agent" && !m.local && (calm || look !== "card") && delivered > 0 && (
                <ProofLine message={m} />
              )}
              {/* Never folded away with the work: a warning the people read with the reply (ADR 0117, addendum). */}
              {m.author.type === "agent" && !m.local && Boolean(meta.hiddenInstructions) && (
                <HiddenInstructionsLine message={m} />
              )}
              {m.author.type === "agent" && !m.local && meta.houseAway === true && <HouseAwayLine message={m} />}
              {m.author.type === "agent" && !m.local && typeof meta.proactiveId === "string" && (
                <MessageInitiative orgId={org.id} message={m} />
              )}
              {/* Its tools after its words and what it changed: the same place live, kept and saved. */}
              {keptShown && keptSteps && seenLive && look !== "none" ? (
                <Suspense fallback={null}>
                  <LazyLiveTools
                    work={keptSteps}
                    agentName={name}
                    color={colorOf(agent)}
                    done
                    stopped={stopped.canceled}
                  />
                </Suspense>
              ) : null}
              {/* A question to another agent (in their DM) carries the asking run: its work shows on that run's reply. */}
              {workShown && savedShown && replyRun && look !== "none" && (
                <Suspense fallback={null}>
                  <LazySavedTools
                    runId={replyRun}
                    meta={m.meta}
                    agentName={agent?.name ?? name}
                    color={colorOf(agent)}
                    skipScreens={onCards}
                  />
                </Suspense>
              )}
              {/* Long work: one card with what it delivered and its steps folded; a quick reply: one quiet line opening
                its steps (ADR doug-0046 addendum 2026-11-27, doug-0040). A background work's card is its own. */}
              {look === "card" && m.longWork && !m.local ? (
                <Suspense fallback={null}>
                  <LazyMessageWorkLine
                    message={m}
                    replyCount={threadLine?.count ?? 0}
                    inThread={
                      !threadsView && (m.threadId ?? m.id) === (m.longWork.threadId ?? m.longWork.anchorMessageId)
                    }
                  />
                </Suspense>
              ) : look === "card" ? (
                <ReplyCard
                  tone="done"
                  title={replyCardDone(t, replyDurationMs(m.meta))}
                  chips={<ProofLine message={m} />}
                  stepsLabel={stepCount > 0 ? t("work.card.stepsAll", { count: stepCount }) : null}
                  steps={foldedSteps}
                  actions={
                    showInlineSaveSkill && saveThisRun ? (
                      <ReplyCardAction icon="bulb" onClick={saveThisRun}>
                        {t("skills.fromRun.action")}
                      </ReplyCardAction>
                    ) : undefined
                  }
                />
              ) : look === "line" ? (
                <div className="reply-line-row">
                  <ReplyLine label={replyLineText(t, { done: true, steps: stepCount })}>{foldedSteps}</ReplyLine>
                  {showInlineSaveSkill && saveThisRun && (
                    <button type="button" className="reply-skill-btn" onClick={saveThisRun}>
                      <Icon name="bulb" size={14} />
                      {t("skills.fromRun.action")}
                    </button>
                  )}
                </div>
              ) : look === "shown" && showInlineSaveSkill && saveThisRun ? (
                <div className="reply-line-row">
                  <button type="button" className="reply-skill-btn" onClick={saveThisRun}>
                    <Icon name="bulb" size={14} />
                    {t("skills.fromRun.action")}
                  </button>
                </div>
              ) : null}
              {/* What waits for a person's click comes last, after the words and the tools. */}
              {approvalId && (
                <MessageApproval messageId={m.id} approvalId={approvalId} agent={agent} members={dir.memberById} />
              )}
              {proposalId && (
                <Suspense fallback={null}>
                  <LazyInlineProposal proposalId={proposalId} />
                </Suspense>
              )}
              {agent &&
                memoryUpdates
                  .filter((u) => u.action === "proposed")
                  .map((u) => (
                    <Suspense key={`${u.action}-${u.itemId}`} fallback={null}>
                      <LazyMemoryChangeCard update={u} agentId={agent.id} />
                    </Suspense>
                  ))}
              {memoryReviewNotice && (
                <MemoryReviewNotice
                  message={m}
                  notice={memoryReviewNotice}
                  agentId={agent?.id ?? m.author.id ?? null}
                />
              )}
              {skillSuggestion && (agent?.id || m.author.id) && (
                <SkillSuggestionCard
                  message={m}
                  suggestion={skillSuggestion}
                  agentId={agent?.id ?? m.author.id ?? ""}
                  readOnly={readOnly}
                />
              )}
              {waitNotice && (
                <Suspense fallback={null}>
                  <LazyWaitingCard notice={waitNotice} agentId={m.author.id ?? null} />
                </Suspense>
              )}
              {m.author.type === "agent" && messageToolOff(meta) && (
                <Suspense fallback={null}>
                  <LazyWaitToolOffAction meta={meta} />
                </Suspense>
              )}
              {deviceWait && (
                <Suspense fallback={null}>
                  <LazyDeviceWaitCard wait={deviceWait} message={m} />
                </Suspense>
              )}
              {noAi && (
                <Suspense fallback={null}>
                  <LazyNoAiCard message={m} />
                </Suspense>
              )}
              {actionCard && (
                <Suspense fallback={null}>
                  <LazyActionCard message={m} />
                </Suspense>
              )}
              {filesFix && m.author.id && (
                <Suspense fallback={null}>
                  <LazyFailedRunFix code={filesFix} agentId={m.author.id} />
                </Suspense>
              )}
              {m.author.type === "agent" && !m.local && m.meta?.replyChips ? (
                <Suspense fallback={null}>
                  <LazyReplyChips message={m} />
                </Suspense>
              ) : null}
              {pushAsk?.messageId === m.id && !readOnly && <PushAskInline agent={agent} onClose={pushAsk.close} />}
              {usageWait?.closed ? (
                <Suspense fallback={null}>
                  <LazyUsageWaitClosed message={m} wait={{ ...usageWait, closed: usageWait.closed }} />
                </Suspense>
              ) : (
                usageWait &&
                !usageWait.canceled &&
                !usageWait.ended && (
                  <Suspense fallback={null}>
                    <LazyUsageWaitCancel message={m} wait={usageWait} />
                  </Suspense>
                )
              )}
              {question && (
                <Suspense fallback={null}>
                  <LazyQuestionCard question={question} />
                </Suspense>
              )}
              {secretRequest && (
                <Suspense fallback={null}>
                  <LazySecretCard request={secretRequest} runId={m.agentRunId} />
                </Suspense>
              )}
              {browserHandoff && (
                <Suspense fallback={null}>
                  <LazyBrowserHandoffCard handoff={browserHandoff} />
                </Suspense>
              )}
              {missionDecision && (
                <Suspense fallback={null}>
                  <LazyMissionDecisionCard message={missionDecision} />
                </Suspense>
              )}
              {missionDelivery && (
                <Suspense fallback={null}>
                  <LazyMissionDeliveryCard message={missionDelivery} />
                </Suspense>
              )}
              {missionCommand && (
                <Suspense fallback={null}>
                  <LazyMissionCommandCard command={missionCommand} />
                </Suspense>
              )}
              {missionSuggestion && (
                <Suspense fallback={null}>
                  <LazyMissionSuggestionBar message={m} suggestion={missionSuggestion} />
                </Suspense>
              )}
              {/* Everyone's reactions (👍/👎 on an agent's reply are its feedback, in the same pills). */}
              {!m.local && !readOnly && (
                <MessageReactionsSlot
                  messageId={m.id}
                  initial={m.reactions}
                  feedback={feedback}
                  load={feedback && active}
                />
              )}
              {/* A "Responder" thread went on from here: its line (opens the panel). A background-work anchor already
                opens that panel from its card (and shows the reply count there), so no second chip under it (ADR 0121
                addendum 2026-11-29). */}
              {threadLine &&
                !(look === "card" && m.longWork && !m.local) &&
                (closedByItself(threadLine.thread) ? (
                  <ClosedThreadLine thread={threadLine.thread} under />
                ) : (
                  <ThreadReplyLine
                    thread={threadLine.thread}
                    count={threadLine.count}
                    workShown={Boolean(m.longWork && !workOver)}
                  />
                ))}
              {/* Its agents answer in its thread (ADR 0214) and no reply is there yet: who is replying. */}
              {inChannel && !threadLine && !m.threadId && !m.local && !threadKnown && (
                <ThreadReplyingLine messageId={m.id} channelId={m.channelId} />
              )}
              {feedback && (
                <RowActionsBar
                  message={m}
                  authorName={agent?.name ?? t("channel.unknownAgent")}
                  feedback
                  onActivateMenu={activateMenu}
                  getMenuStore={getMenuStore}
                  onReactUse={activateRow}
                />
              )}
              {feedback && (active || menuActivated) && (
                <CorrectionAsk message={m} agentName={agent?.name ?? t("channel.unknownAgent")} />
              )}
              {(personBar || agentCardBar) && !(mediaAfter && readOnly) && !readOnly && (
                <RowActionsBar
                  message={m}
                  authorName={name}
                  onActivateMenu={activateMenu}
                  getMenuStore={getMenuStore}
                />
              )}
              {menuActivated && (
                <RowMenuController
                  message={m}
                  channelName={resolvedChannelName ?? ""}
                  feedback={feedback}
                  readOnly={readOnly}
                  agentName={agent?.name ?? t("channel.unknownAgent")}
                  onSaveSkill={hasRealWork && saveThisRun ? saveThisRun : undefined}
                  store={getMenuStore()}
                  pendingContextRef={pendingContextRef}
                />
              )}
            </Parts>
          </RequestHeadContext.Provider>
        )}
      </Message>
    </>
  );
});

function isSecretRequest(v: unknown): v is SecretRequest {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.id === "string" && typeof o.name === "string" && typeof o.requestedForUserId === "string";
}

function isQuestion(v: unknown): v is AgentQuestion {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.id === "string" && typeof o.text === "string" && typeof o.agentId === "string";
}

function isMemoryUpdate(v: unknown): v is MemoryUpdate {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.action === "string" && typeof o.itemId === "string" && typeof o.text === "string";
}

/**
 * The request of a message with `meta.approvalId`: from the approvals list, or fetched by id. Requests the agent
 * asked later in this conversation join the same card (`messageId`): then one card lists them all.
 */
function MessageApproval({
  messageId,
  approvalId,
  agent,
  members,
}: {
  messageId: string;
  approvalId: string;
  agent: Agent | undefined;
  members: Map<string, Member>;
}) {
  const { org } = useOrg();
  const approvals = useApprovals(org.id);
  const listed: Approval | undefined = approvals.data?.find((a) => a.id === approvalId);
  const one = useApproval(org.id, approvalId, !listed && approvals.isSuccess);
  // Older than the list reaches: its card's requests by the card (the list holds everything newer than the first).
  const card = useCardApprovals(org.id, messageId, !listed && approvals.isSuccess);
  const approval = listed ?? one.data;
  const items = approvalCardItems([...(approvals.data ?? []), ...(card.data ?? [])], messageId, approval);
  // Drawn again when the card's earliest deadline passes.
  useExpired(cardDeadline(items));
  if (!approval) return null;
  // One card, waiting or decided: several requests list on it, each row with how it ended.
  if (items.length > 1)
    return (
      <Suspense fallback={null}>
        <LazyApprovalGroupAsk items={items.map((a) => asOfNow(a))} agent={agent} members={members} />
      </Suspense>
    );
  return (
    <Suspense fallback={null}>
      <LazyApprovalAsk approval={approval} agent={agent} members={members} />
    </Suspense>
  );
}

/** Above this many members the channel details list gets a search field. */
const DETAILS_SEARCH_FROM = 8;

const ACCESS_LABEL = {
  public: "channel.visibilityPublic",
  private: "channel.visibilityPrivate",
  roles: "newChannel.roles",
} as const;

/** The channel settings' sections, for who manages it (ADR 0134). */
const SETTINGS_SECTIONS = [
  { id: "overview", icon: "settings" },
  { id: "permissions", icon: "shield" },
  { id: "members", icon: "members" },
] as const;
type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];

/**
 * "Detalhes do canal": the description edited in place under the name
 * (saves on blur, Enter or close), members grouped as agents and people, one "⋯" per row with how an
 * agent replies and "Tirar do canal".
 */
function ChannelDetails({
  open,
  onOpenChange,
  channel,
  startAdding = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  channel: Channel;
  /** Open on adding members (who manages the channel), with no details under it. */
  startAdding?: boolean;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const dir = useDirectory(org.id);
  const roster = useRoster(org.id, channel.id, open && channel.isMember);
  // What "on its own" means for my messages: who reads the ones that mention nobody.
  const routing = useAiStatus(org.id, open).data?.routing;
  const update = useUpdateChannel(org.id, channel.id);
  const editable = managesChannel(channel, me.user.id, org);
  const toast = useToast();
  const categories = useChannelCategories(org.id);
  const place = usePlaceChannel(org.id);
  const archive = useArchiveChannelWithUndo();
  const leaving = useLeaveChannelWithUndo();
  // Name: saved on blur or Enter, like the description.
  const [name, setName] = useState(channel.name);
  const [nameError, setNameError] = useState<string | undefined>();
  // The display name (free text, shown instead of the name) and the photo, like a group's.
  const [displayName, setDisplayName] = useState(channel.displayName ?? "");
  const [photoOpen, setPhotoOpen] = useState(false);
  const setIcon = useSetChannelIcon(org.id, channel.id);
  const categoryName =
    categories.data?.find((c) => c.id === channel.categoryId)?.name ?? t("channelCategories.noCategory");
  const [q, setQ] = useState("");
  const [topic, setTopic] = useState(channel.topic);
  const [saved, setSaved] = useState(false);
  const [addingHere, setAdding] = useState(false);
  const adding = addingHere || (startAdding && editable);
  const [section, setSection] = useState<SettingsSection>("overview");
  // Who can join (ADR 0125): saved on each change once it means something (a role picked under "Departamentos").
  const [access, setAccess] = useState<ChannelAccess>(() => accessOf(channel));
  const accessKey = `${channel.visibility}:${(channel.audienceRoleIds ?? []).join(",")}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `accessKey` stands for the channel's access
  useEffect(() => {
    if (open) setAccess(accessOf(channel));
  }, [open, accessKey]);
  const saveAccess = (next: ChannelAccess) => {
    setAccess(next);
    if (!accessValid(next)) return;
    update.mutate(accessInput(next), {
      onSuccess: () => setSaved(true),
      onError: (e) => toast.show(errorText(t, e), "error"),
    });
  };
  // Going public opens the whole history to the workspace: asked first, like a removal.
  const [goingPublic, setGoingPublic] = useState(false);
  const changeAccess = (next: ChannelAccess) => {
    if (next.mode === "public" && channel.visibility !== "public") setGoingPublic(true);
    else saveAccess(next);
  };
  // Who is about to be removed: asked first, in a dialog of its own.
  const [removing, setRemoving] = useState<{ kind: "person" | "agent"; id: string; name: string } | null>(null);
  // The last description sent: blur and close both save, and closing with the X does both.
  const sentTopic = useRef<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setName(channel.name);
    setNameError(undefined);
  }, [open, channel.name]);
  useEffect(() => {
    if (open) setDisplayName(channel.displayName ?? "");
  }, [open, channel.displayName]);
  useEffect(() => {
    if (!open) return;
    setTopic(channel.topic);
    sentTopic.current = null;
  }, [open, channel.topic]);
  useEffect(() => {
    if (!saved) return;
    const id = setTimeout(() => setSaved(false), 1800);
    return () => clearTimeout(id);
  }, [saved]);
  const saveTopic = () => {
    const next = topic.trim();
    if (!editable || next === channel.topic || next === sentTopic.current) return;
    sentTopic.current = next;
    update.mutate(
      { topic: next },
      {
        onSuccess: () => setSaved(true),
        onError: () => {
          sentTopic.current = null;
        },
      },
    );
  };
  const saveName = () => {
    if (!editable || name === channel.name) return;
    if (!name) {
      setName(channel.name);
      return;
    }
    if (!CHANNEL_NAME.test(name)) {
      setNameError(t("newChannel.nameInvalid"));
      return;
    }
    update.mutate(
      { name },
      {
        onSuccess: () => {
          setNameError(undefined);
          setSaved(true);
        },
        onError: (e) =>
          setNameError(e instanceof ApiError && e.status === 409 ? t("channel.nameTaken", { name }) : errorText(t, e)),
      },
    );
  };
  // Blank clears it: the name shows again.
  const saveDisplayName = () => {
    const next = displayName.trim();
    if (!editable || next === (channel.displayName ?? "")) return;
    update.mutate(
      { displayName: next || null },
      {
        onSuccess: () => setSaved(true),
        onError: (e) => toast.show(errorText(t, e), "error"),
      },
    );
  };
  // Inviting someone from Adicionar hands over to the invite dialog (ADR 0090): the details close as well, or they
  // would open again over it.
  const inviteInstead = () => {
    saveTopic();
    saveName();
    saveDisplayName();
    setAdding(false);
    onOpenChange(false);
  };
  const moveTo = (categoryId: string | null) =>
    place.mutate(
      { channelId: channel.id, categoryId },
      {
        onSuccess: () => setSaved(true),
        onError: (e) => toast.show(errorText(t, e), "error"),
      },
    );
  const archiveIt = () => archive.run(channel, () => onOpenChange(false));
  // While one of them runs, none of them can be pressed.
  const busy = leaving.pending || archive.pending;
  // Deleting is for owners and admins, never #general; archiving is also for whoever made the channel.
  const deletable = can(org, "manage_channels") && channel.name !== "general";
  const [deleting, setDeleting] = useState(false);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: keys.roster(org.id, channel.id) });
    void qc.invalidateQueries({ queryKey: keys.channelMembers(org.id, channel.id) });
  };
  const remove = useMutation({
    mutationFn: (r: { kind: "person" | "agent"; id: string }) =>
      api.chat.removeMember(org.id, channel.id, r.kind === "agent" ? { agentId: r.id } : { userId: r.id }),
    onSuccess: () => {
      refresh();
      setRemoving(null);
    },
  });
  const autoReply = useMutation({
    mutationFn: ({ agentId, on }: { agentId: string; on: boolean }) =>
      api.chat.setAutoReply(org.id, channel.id, agentId, on),
    onSuccess: refresh,
  });
  const leave = () => {
    saveTopic();
    saveName();
    saveDisplayName();
    onOpenChange(false);
  };
  const needle = q.trim().toLowerCase();
  const all = (roster.data ?? []).map((m) => ({
    key: `${m.type}-${m.id}`,
    kind: m.type,
    id: m.id,
    name: m.name,
    handle: m.handle ?? "",
    email: m.type === "person" ? (dir.memberById.get(m.id)?.email ?? "") : "",
    autoReply: Boolean(m.autoReply),
    setsReply: m.type === "agent" && setsAutoReply(channel, dir.agentById.get(m.id), me.user.id, org),
  }));
  const shown = all.filter((r) => !needle || `${r.name} ${r.handle} ${r.email}`.toLowerCase().includes(needle));
  const agents = shown.filter((r) => r.kind === "agent");
  const people = shown.filter((r) => r.kind === "person");
  const agentCount = all.filter((r) => r.kind === "agent").length;
  const memberPolicyAgents = all
    .filter((r) => r.kind === "agent")
    .map((r) => ({ id: r.id, name: r.name, handle: r.handle }));
  const rightHandAgent = dir.agents.find(isRightHand);
  const leadPolicyAgents =
    rightHandAgent && !memberPolicyAgents.some((a) => a.id === rightHandAgent.id)
      ? [{ id: rightHandAgent.id, name: rightHandAgent.name, handle: rightHandAgent.handle }, ...memberPolicyAgents]
      : memberPolicyAgents;
  const inChannel = new Set((roster.data ?? []).map((m) => `${m.type}:${m.id}` as PickKey));
  const group = (label: string, count: number) => (
    <p className="member-group">
      <span className="ac-eyebrow">{label}</span>
      <span className="member-group__count">{count}</span>
    </p>
  );
  const membersList = (
    <DialogSearchList
      query={q}
      onQueryChange={setQ}
      search={all.length > DETAILS_SEARCH_FROM}
      searchLabel={t("channel.detailsSearch")}
      searchPlaceholder={t("channel.detailsSearch")}
      isEmpty={roster.isSuccess && shown.length === 0 && Boolean(needle)}
      emptyText={t("channel.detailsEmpty", { q })}
    >
      <p className="member-caption">
        {t(channel.visibility === "public" ? "channelMembers.captionOpen" : "channelMembers.caption")}
      </p>
      {agents.length > 0 && group(t("channelMembers.agents"), agentCount)}
      {agents.map((r) => (
        <div key={r.key} className="member-row">
          <OpensAgent agentId={r.id} onOpen={leave}>
            <ActorAvatar actor={{ type: "agent", id: r.id }} size="sm" name={r.name} />
          </OpensAgent>
          <span className="list-col">
            <span style={{ fontWeight: 600 }}>{r.name}</span>
            <span className="small muted">
              {!r.autoReply
                ? t("channelMembers.mentionLine", { handle: r.handle })
                : !picksForMe(routing)
                  ? t(replyAloneKey(routing), agentGrammar(r.name))
                  : t("channelMembers.aloneLine", agentGrammar(r.name))}
            </span>
          </span>
          {r.setsReply && (
            <Menu
              align="end"
              label={t("channelMembers.actions", { name: r.name })}
              trigger={
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  icon="more"
                  aria-label={t("channelMembers.actions", { name: r.name })}
                  disabled={autoReply.isPending && autoReply.variables?.agentId === r.id}
                />
              }
            >
              <MenuRadioGroup
                label={t("channelMembers.replyHeading", agentGrammar(r.name))}
                value={r.autoReply ? "alone" : "mention"}
                onValueChange={(v) => autoReply.mutate({ agentId: r.id, on: v === "alone" })}
                options={[
                  {
                    value: "alone",
                    label: (
                      <>
                        {t("channelMembers.replyAlone", agentGrammar(r.name))}
                        <span className="ac-menu__desc">{t(replyAloneKey(routing), agentGrammar(r.name))}</span>
                      </>
                    ),
                  },
                  {
                    value: "mention",
                    label: (
                      <>
                        {t("channelMembers.replyMention")}
                        <span className="ac-menu__desc">
                          {t("channelMembers.replyMentionHelp", { handle: r.handle })}
                        </span>
                      </>
                    ),
                  },
                ]}
              />
              {editable && (
                <>
                  <MenuSeparator />
                  <MenuItem icon="close" danger onSelect={() => setRemoving({ kind: "agent", id: r.id, name: r.name })}>
                    {t("channelMembers.remove")}
                  </MenuItem>
                </>
              )}
            </Menu>
          )}
        </div>
      ))}
      {people.length > 0 && group(t("channelMembers.people"), all.length - agentCount)}
      {people.map((r) => (
        <div key={r.key} className="member-row">
          <ActorAvatar actor={{ type: "person", id: r.id }} size="sm" name={r.name} />
          <span className="list-col">
            <span style={{ fontWeight: 600 }}>
              {r.name}
              {r.id === me.user.id && <span className="member-row__you">{t("common.you")}</span>}
            </span>
            <span className="small muted">{r.email}</span>
          </span>
          {/* Not on my own row: removing myself from my own list reads as a mistake. */}
          {editable && r.id !== me.user.id && (
            <Menu
              align="end"
              label={t("channelMembers.actions", { name: r.name })}
              trigger={
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  icon="more"
                  aria-label={t("channelMembers.actions", { name: r.name })}
                />
              }
            >
              <MenuItem icon="close" danger onSelect={() => setRemoving({ kind: "person", id: r.id, name: r.name })}>
                {t("channelMembers.remove")}
              </MenuItem>
            </Menu>
          )}
        </div>
      ))}
      {editable && !needle && (
        <button type="button" className="member-row member-row--add" onClick={() => setAdding(true)}>
          <span className="member-row__plus" aria-hidden="true">
            <Icon name="plus" />
          </span>
          {t("channelMembers.addRow")}
        </button>
      )}
    </DialogSearchList>
  );
  return (
    <>
      <Dialog
        open={open && !adding && !removing && !goingPublic && !deleting && !photoOpen}
        width={editable ? 760 : 600}
        onOpenChange={(o) => (o ? onOpenChange(o) : leave())}
        subtitle={t("channel.detailsSub", {
          category: categoryName,
          visibility: t(ACCESS_LABEL[accessOf(channel).mode]),
        })}
        title={
          <>
            {/* Doug: a group with a shown name is titled by it, as its header is; `#name` otherwise. */}
            {channel.displayName?.trim() ? channelTitle(channel) : t("channel.detailsTitle", { channel: channel.name })}
            {editable && <SavedNote shown={saved} label={t("common.saved")} className="channel-topic__saved" />}
          </>
        }
        description={editable ? undefined : channel.topic || t("channel.noTopic")}
        closeLabel={t("common.close")}
      >
        {editable ? (
          // Discord's channel settings in our words (ADR 0134): a nav on the left, one section at a time.
          <div className="channel-settings">
            <nav className="channel-settings__nav" aria-label={t("channel.settingsNav.label")}>
              <ul>
                {SETTINGS_SECTIONS.map((s) => (
                  <li key={s.id}>
                    <button
                      type="button"
                      className="settings__link"
                      aria-current={section === s.id ? "page" : undefined}
                      onClick={() => setSection(s.id)}
                    >
                      <Icon name={s.icon} size={18} />
                      {t(`channel.settingsNav.${s.id}`)}
                    </button>
                  </li>
                ))}
              </ul>
              {/* Rows of the nav, as wide as it, the pressed one's spinner in its icon's place. */}
              {channel.name !== "general" && (
                <div className="channel-settings__danger">
                  {channel.isMember && (
                    <button
                      type="button"
                      className="settings__link channel-settings__act"
                      disabled={busy}
                      aria-busy={leaving.pending || undefined}
                      onClick={() => leaving.run(channel, () => onOpenChange(false))}
                    >
                      <Icon name={leaving.pending ? "spinner" : "arrowRight"} size={18} />
                      {t("channel.leave")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="settings__link channel-settings__act"
                    disabled={busy}
                    aria-busy={archive.pending || undefined}
                    onClick={archiveIt}
                  >
                    <Icon name={archive.pending ? "spinner" : "archive"} size={18} />
                    {t("channel.archive")}
                  </button>
                  {deletable && (
                    <button
                      type="button"
                      className="settings__link channel-settings__act"
                      disabled={busy}
                      onClick={() => {
                        saveTopic();
                        saveName();
                        saveDisplayName();
                        setDeleting(true);
                      }}
                    >
                      <Icon name="trash" size={18} />
                      {t("channel.delete")}
                    </button>
                  )}
                </div>
              )}
            </nav>
            <div className="channel-settings__pane">
              {section === "overview" && (
                <DialogBody className="channel-category__fields">
                  <Field
                    label={t("channel.nameLabel")}
                    id="channel-edit-name"
                    hint={{
                      name: t("common.about", { label: t("channel.nameLabel") }),
                      text: channel.name === "general" ? t("channel.generalName") : t("channel.nameHelp"),
                    }}
                    error={nameError}
                  >
                    <AffixInput
                      prefix="#"
                      value={name}
                      disabled={channel.name === "general"}
                      onChange={(e) => {
                        setName(toChannelName(e.target.value));
                        setNameError(undefined);
                      }}
                      onBlur={saveName}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                      }}
                      autoComplete="off"
                    />
                  </Field>
                  <Field
                    label={t("channel.displayNameLabel")}
                    id="channel-edit-display-name"
                    example={t("channel.displayNameHelp", { name: channel.name })}
                  >
                    <Input
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      onBlur={saveDisplayName}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                      }}
                      placeholder={channel.name}
                      maxLength={80}
                      autoComplete="off"
                    />
                  </Field>
                  <Field label={t("channel.photo.label")} id="channel-edit-photo" group>
                    <div className="channel-photo-field">
                      {channel.icon ? (
                        <ChannelPhoto icon={channel.icon} size={40} />
                      ) : (
                        <span className="channel-photo channel-photo--empty channel-photo--field" aria-hidden="true">
                          #
                        </span>
                      )}
                      <Button
                        size="sm"
                        onClick={() => {
                          saveDisplayName();
                          setPhotoOpen(true);
                        }}
                      >
                        {t(channel.icon ? "channel.photo.change" : "channel.photo.upload")}
                      </Button>
                      {channel.icon && (
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={setIcon.isPending}
                          onClick={() =>
                            setIcon.mutate(null, {
                              onSuccess: () => setSaved(true),
                              onError: (e) => toast.show(errorText(t, e), "error"),
                            })
                          }
                        >
                          {t("channel.photo.remove")}
                        </Button>
                      )}
                    </div>
                  </Field>
                  <Field label={t("newChannel.topic")} id="channel-edit-topic">
                    <Input
                      value={topic}
                      onChange={(e) => setTopic(e.target.value)}
                      onBlur={saveTopic}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                      }}
                      placeholder={t("channel.topicPlaceholder")}
                      maxLength={250}
                    />
                  </Field>
                  <Field label={t("channelCategories.category")} id="channel-edit-category">
                    <Suspense fallback={null}>
                      <LazyCategorySelect value={channel.categoryId ?? null} onChange={moveTo} canCreate={editable} />
                    </Suspense>
                  </Field>
                  <Suspense fallback={null}>
                    <LazyChannelPoliciesFields
                      channel={channel}
                      memberAgents={memberPolicyAgents}
                      leadAgents={leadPolicyAgents}
                      disabled={update.isPending}
                      onSave={(patch) =>
                        update.mutate(patch, {
                          onSuccess: () => setSaved(true),
                          onError: (e) => toast.show(errorText(t, e), "error"),
                        })
                      }
                    />
                  </Suspense>
                </DialogBody>
              )}
              {section === "permissions" && (
                <DialogBody className="channel-category__fields">
                  {channel.name !== "general" && (
                    <Suspense fallback={null}>
                      <LazyChannelAccessChoice
                        value={access}
                        onChange={changeAccess}
                        idPrefix="channel-edit"
                        showError
                      />
                    </Suspense>
                  )}
                  <Suspense fallback={null}>
                    <LazyChannelPermissions channelId={channel.id} />
                  </Suspense>
                </DialogBody>
              )}
              {section === "members" && membersList}
            </div>
          </div>
        ) : (
          <>
            {membersList}
            <DialogFooter note={t("channelMembers.readOnly")}>
              {leavesChannel(channel) && (
                <Button
                  variant="ghost"
                  icon="arrowRight"
                  loading={leaving.pending}
                  onClick={() => leaving.run(channel, () => onOpenChange(false))}
                >
                  {t("channel.leave")}
                </Button>
              )}
            </DialogFooter>
          </>
        )}
      </Dialog>
      {open && photoOpen && (
        <Suspense fallback={null}>
          <LazyChannelIconDialog open onClose={() => setPhotoOpen(false)} channel={channel} />
        </Suspense>
      )}
      {open && deleting && (
        <Suspense fallback={null}>
          <LazyDeleteChannelDialog
            channel={channel}
            onClose={() => setDeleting(false)}
            onDeleted={() => onOpenChange(false)}
          />
        </Suspense>
      )}
      <Dialog
        open={open && Boolean(removing)}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={t("channelMembers.removeTitle", { name: removing?.name ?? "", channel: channel.name })}
        description={t(
          removing?.kind === "agent" ? "channelMembers.removeAgentBody" : "channelMembers.removePersonBody",
          agentGrammar(removing?.name ?? ""),
        )}
        closeLabel={t("common.close")}
        width={440}
      >
        <DialogFooter>
          <Button onClick={() => setRemoving(null)}>{t("common.cancel")}</Button>
          <Button variant="danger" loading={remove.isPending} onClick={() => removing && remove.mutate(removing)}>
            {t("channelMembers.removeConfirm")}
          </Button>
        </DialogFooter>
      </Dialog>
      <Dialog
        open={open && goingPublic}
        onOpenChange={(o) => !o && setGoingPublic(false)}
        title={t("newChannel.publicTitle", { channel: channel.name })}
        description={t("newChannel.publicBody")}
        closeLabel={t("common.close")}
        width={440}
      >
        <DialogFooter>
          <Button onClick={() => setGoingPublic(false)}>{t("common.cancel")}</Button>
          <Button
            variant="danger"
            onClick={() => {
              setGoingPublic(false);
              saveAccess({ mode: "public", roleIds: [] });
            }}
          >
            {t("newChannel.publicConfirm")}
          </Button>
        </DialogFooter>
      </Dialog>
      <AddMembersDialog
        open={open && adding}
        onClose={() => {
          setAdding(false);
          if (startAdding) onOpenChange(false);
        }}
        onInvite={inviteInstead}
        channel={channel}
        exclude={inChannel}
        onAdded={refresh}
      />
    </>
  );
}

/** Adds people and agents to a channel (searchable, our checkboxes). */
function AddMembersDialog({
  open,
  onClose,
  onInvite,
  channel,
  exclude,
  onAdded,
}: {
  open: boolean;
  onClose: () => void;
  /** The invite dialog or a new agent's page takes over: this closes with what opened it. */
  onInvite: () => void;
  channel: Channel;
  exclude: Set<PickKey>;
  onAdded: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<Set<PickKey>>(new Set());
  useEffect(() => {
    if (open) {
      setQ("");
      setSelected(new Set());
    }
  }, [open]);
  const add = useMutation({
    mutationFn: async () => {
      for (const key of selected) await api.chat.addMember(org.id, channel.id, memberOf(key));
    },
    onSuccess: () => {
      onAdded();
      onClose();
    },
  });
  // Who was in before Adicionar, also while it closes: the ones being added keep their rows.
  const rows = useMemberRows(q, useHeldWhile(exclude, add.isPending || !open));
  // An address nobody here has: invite them to the workspace and this channel (ADR 0090).
  const invite = useInviteOffer(q);
  const inviteDialog = useInviteDialog();
  const newAgent = useNewAgent();
  const navigate = useNavigate();
  const creates = makesAgents(org);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t("channelMembers.addTitle", { channel: channel.name })}
      closeLabel={t("common.close")}
    >
      <Locked when={add.isPending}>
        <DialogSearchList
          query={q}
          onQueryChange={setQ}
          searchLabel={t("channelMembers.addSearch")}
          searchPlaceholder={t("channelMembers.addSearch")}
          isEmpty={false}
          emptyText=""
        >
          {rows.length === 0 && !invite && (
            <p className="ac-dialog__empty">
              {q.trim()
                ? t("channelMembers.addEmpty", { q: q.trim() })
                : t("channelMembers.addEveryone", { org: org.name, channel: channel.name })}
            </p>
          )}
          <MemberPickerRows
            rows={rows}
            selected={selected}
            onToggle={(key, on) =>
              setSelected((prev) => {
                const next = new Set(prev);
                if (on) next.add(key);
                else next.delete(key);
                return next;
              })
            }
          />
          {invite && (
            <Suspense fallback={null}>
              <InviteOfferRow email={invite} channel={channel} onPick={onInvite} />
            </Suspense>
          )}
          {!invite && inviteDialog && can(org, "invite_people") && (
            <button
              type="button"
              className="member-row member-row--add"
              onClick={() => {
                onInvite();
                inviteDialog.open({ channelId: channel.id });
              }}
            >
              <span className="member-row__plus" aria-hidden="true">
                <Icon name="mail" />
              </span>
              {t("shell.invite")}
            </button>
          )}
          {creates && (
            <button
              type="button"
              className="member-row member-row--add"
              onClick={() => {
                onInvite();
                // The new agent's dialog, starting it in this channel too (ADR 0164).
                if (newAgent) newAgent.open({ channelId: channel.id });
                else
                  void navigate({
                    to: "/org/$orgId/agents/new",
                    params: { orgId: org.id },
                    search: { channel: channel.id },
                  });
              }}
            >
              <span className="member-row__plus" aria-hidden="true">
                <Icon name="plus" />
              </span>
              {t("shell.createAgent")}
            </button>
          )}
        </DialogSearchList>
      </Locked>
      <DialogFooter bar>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button
          variant="primary"
          disabled={selected.size === 0 || add.isPending}
          loading={add.isPending}
          onClick={() => add.mutate()}
        >
          {t("channelMembers.addConfirm", { count: selected.size })}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** After "@" picks an agent that isn't in the channel: add it, or say who can. */
function AddToChannelOffer({ channelId, agentId, onDone }: { channelId: string; agentId: string; onDone: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const add = useAddChannelMember(org.id);
  const toast = useToast();
  const name = dir.agentById.get(agentId)?.name ?? t("channel.unknownAgent");
  const admin = can(org, "manage_channels");
  return (
    <div className="mention-offer" role="status">
      <span className="small">{t("mentions.offer", { name })}</span>
      {admin ? (
        <Button
          size="sm"
          disabled={add.isPending}
          loading={add.isPending}
          onClick={() =>
            add.mutate(
              { channelId, member: { agentId } },
              {
                onSuccess: () => {
                  toast.show(t("mentions.added", { name }));
                  onDone();
                },
              },
            )
          }
        >
          {t("mentions.add")}
        </Button>
      ) : (
        <AskAdminButton ask={{ what: "channel_agent", channelId, agentId }} />
      )}
      <Button size="sm" variant="ghost" onClick={onDone}>
        {t("mentions.dismiss")}
      </Button>
    </div>
  );
}

/** Doug: the composer names a group by its shown name when it has one ("Café Aurora"), else by `#name` as before. */
function composerName(c: { name: string; displayName?: string | null }) {
  return c.displayName?.trim() ? channelTitle(c) : `#${c.name}`;
}

function RewriteText({ message, children }: { message: MessageType; children: ReactNode }) {
  const content =
    message.author.type === "agent" && message.agentRunId ? (
      <FactSource message={message}>{children}</FactSource>
    ) : (
      children
    );
  const shown = message.rewrite ? <Revision message={message}>{content}</Revision> : content;
  return message.author.type === "agent" && !message.local ? (
    <>
      {shown}
      <CaptionCombine message={message} />
    </>
  ) : (
    shown
  );
}
function Revision({ message, children }: { message: MessageType; children: ReactNode }) {
  const { t } = useTranslation();
  const frame = useRewriteFrame(message, usePrefersReducedMotion());
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(-1);
  const [details, setDetails] = useState<string | null>(null);
  // The request that made this version: offered as "Faça assim daqui pra frente".
  const ask = message.rewrite?.versions.at(-1)?.ask;
  return (
    <>
      {frame ? (
        <>
          <span className="ac-visually-hidden">{message.body}</span>
          <span aria-hidden="true" style={{ whiteSpace: "pre-wrap" }}>
            {frame.left}
            <span style={{ background: "Highlight", color: "HighlightText" }}>{frame.marked}</span>▏{frame.right}
          </span>
        </>
      ) : (
        children
      )}
      <div>
        <button type="button" className="ac-link" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t("rewrite.edited")} · {message.rewrite?.versions.length}
        </button>
        {open &&
          message.rewrite?.versions
            .slice()
            .reverse()
            .map(({ id, body: text }, index) => (
              <blockquote key={id} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {text}
                <div className="ac-acts">
                  <Button
                    variant="ghost"
                    size="sm"
                    icon="copy"
                    onClick={() => void copyText(text, () => setCopied(index))}
                  >
                    {t(copied === index ? "common.copied" : "common.copy")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon="repeat"
                    aria-expanded={details === id}
                    onClick={() => setDetails(details === id ? null : id)}
                  >
                    {t("copyCraft.restore.title")}
                  </Button>
                </div>
                {details === id && <RevisionDetails message={message} before={text} />}
              </blockquote>
            ))}
        {ask && <StandingOffer key={message.id} message={message} ask={ask} />}
      </div>
    </>
  );
}
