/**
 * Live files on the server (ADR 0196): spreadsheets, presentations and canvases people and agents edit together.
 * Who may open one is `liveFileAccess` (`artifacts.ts`); the documents a process holds are `createLiveDocs`.
 */
export { changeActorOf, originFor, originOfActor, personHides } from "./access";
export { askAgentAbout, cleanSelection, type LiveAskDeps, type LiveAskSelection } from "./ask";
export {
  type AssetSource,
  copyAssetFrom,
  getAsset,
  LIVE_ASSET_BYTES,
  LIVE_ASSET_MB,
  type LiveAsset,
  type LiveAssetFile,
  type LiveAssetOrigin,
  listAssets,
  type PictureFile,
  putAsset,
  readPictureFile,
} from "./assets";
export type { PresencePeer } from "./awareness";
export {
  agentCheckpointDue,
  type CheckpointOptions,
  idleDecision,
  LIVE_CHECKPOINTS,
  writeCheckpoint,
} from "./checkpoints";
export {
  type FileComment,
  type FileCommentState,
  fileCommentLine,
  fileCommentOf,
  OPEN_COMMENT,
  setFileComment,
  settleRunComments,
} from "./comments";
export {
  admitFileAgents,
  conversationFileId,
  ensureFileConversation,
  type FileConversationMeta,
  type FileConversationRef,
  type FileConversationSummary,
  fileConversationBrief,
  fileConversationOf,
  fileConversationSummaries,
  fileOfConversation,
  type LiveRef,
  liveRefFor,
  liveRefLine,
  liveRefOf,
  openFileConversation,
} from "./conversation";
export { createLiveFile } from "./create";
export {
  createLiveDocs,
  INLINE_BYTES,
  LIVE_TIMING,
  type LiveConn,
  type LiveDeps,
  type LiveDocs,
  type LiveEditOptions,
  type LiveLog,
  type LiveSession,
  type LiveTiming,
} from "./docs";
export { DOCUMENT_TOOL_LIMITS, documentTools, saveWholeDocument } from "./document-tools";
export {
  announceVersion,
  armIdleCheckpoint,
  checkpointWindow,
  compactLiveDoc,
  enqueueCompaction,
  idleCheckpoint,
  LIVE_CHECKPOINT_JOB,
  LIVE_COMPACT_JOB,
  LIVE_COMPACTION,
  type LiveJobDeps,
  liveJobHandlers,
} from "./jobs";

import type * as LiveOffice from "./office";

export type { LiveExportFormat, OfficePreview } from "./office";

let liveOfficePromise: Promise<typeof LiveOffice> | null = null;
const loadLiveOffice = () => (liveOfficePromise ??= import("./office"));

export const officePreview: typeof LiveOffice.officePreview = (...args) =>
  loadLiveOffice().then((m) => m.officePreview(...args));
export const openAsLive: typeof LiveOffice.openAsLive = (...args) =>
  loadLiveOffice().then((m) => m.openAsLive(...args));
export const writeLiveExport: typeof LiveOffice.writeLiveExport = (...args) =>
  loadLiveOffice().then((m) => m.writeLiveExport(...args));
export const exportLive: typeof LiveOffice.exportLive = (...args) =>
  loadLiveOffice().then((m) => m.exportLive(...args));
export const officeLiveExporter: typeof LiveOffice.officeLiveExporter = (input) =>
  loadLiveOffice().then((m) => m.officeLiveExporter(input));
export {
  bringMadePicture,
  type MadePicture,
  PICTURE_CHOICE,
  PICTURE_LIMITS,
  pictureProblem,
} from "./pictures";
export {
  documentFromMarkdown,
  LIVE_SNAPSHOT_TYPE,
  type LiveContent,
  liveContentOf,
  liveExcerpt,
  liveProblems,
  newLiveDoc,
  overLimit,
  replaceLiveDoc,
  snapshotContent,
  versionDoc,
} from "./preview";
export { type LiveChangeActor, loadHeadDoc, loadHeadState, type StoredChange } from "./store";
export {
  type CleanSvg,
  looksLikeSvg,
  rasterPicture,
  SVG_LIMITS,
  SVG_TYPE,
  type SvgRasterizer,
  sanitizeSvg,
  setSvgRasterizer,
} from "./svg";
export const enableSvgRasterizer = (): Promise<boolean> => import("./svg-raster").then((m) => m.enableSvgRasterizer());
export {
  carriesLiveFile,
  createLiveFileToolSource,
  LIVE_ACTIVITY,
  LIVE_TOOL_LIMITS,
  type LiveFileToolDeps,
} from "./tools";
export { fetchWebPicture, WEB_PICTURE_LIMITS, type WebPicture, type WebPictureDeps } from "./web-pictures";
