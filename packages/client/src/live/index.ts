/**
 * Live files in the apps (ADR 0196, 0197, 0198), the same on the web, the desktop app and the phone:
 *
 * - `useLiveRoom(orgId, fileId, { socketFactory, baseUrl, me, textFrames? })` opens a file (its state over HTTP, then
 *   its socket) as a `LiveRoom`, shared by every screen that shows it (`acquireLiveRoom`). Editors read `room.doc`
 *   with `@dougbot/live` and write in `room.doc.transact(fn, LOCAL)`, which `room.undo` takes back; presence goes
 *   with `room.setLocal(...)` and comes with `useLivePeers(room)`; `useLiveDocVersion` and `useLiveSelector` redraw
 *   from the document. The web calls `room.checkAlive()` when the page shows again or the network comes back; the
 *   phone passes `textFrames`, pauses in the background (`room.pause()`, `room.resume()`) and keeps unsent changes
 *   across restarts (`room.unsentUpdate()`, `room.restoreUnsent(update)`).
 * - `api.live` (`LiveApi`) and the query hooks around it: making a file, versions, who is in which file, pictures,
 *   asking an agent, image models and requests, Office previews; `applyLiveEvent` hears `live.presence`.
 * - Tests: `@dougbot/client/live/testing` serves files in memory over the same protocol (`FakeLiveServer`).
 */
export {
  createLiveApi,
  LIVE_PRESENCE_BATCH,
  type LiveApi,
  type LiveLoadedState,
  type LiveUpload,
  loadLiveState,
  officePreviewOf,
} from "./api";
export {
  LIVE_BACKOFF_JITTER,
  LIVE_BACKOFF_MS,
  LIVE_MAX_FRAME_BYTES,
  LIVE_RESTORED,
  LIVE_SEND_RATE,
  LIVE_SOCKET_PATH,
  LIVE_TIMING,
  LiveConnection,
  type LiveConnectionOptions,
  type LiveConnectionState,
  type LiveTiming,
  liveSocketUrl,
} from "./connection";
export { applyLiveEvent, LIVE_PRESENCE } from "./events";
export {
  LIVE_PEERS_THROTTLE_MS,
  type LiveRoomView,
  type UseLiveRoomOptions,
  useLiveDocVersion,
  useLivePeers,
  useLiveRoom,
  useLiveSelector,
} from "./hooks";
export {
  LIVE_PRESENCE_REFRESH_MS,
  liveKeys,
  useCreateLiveFile,
  useDuplicateLiveFile,
  useLivePresence,
  useOfficePreview,
  useOpenAs,
  useRenameLiveFile,
  useRestoreLiveVersion,
  useSaveLiveVersion,
  useUploadAsset,
} from "./queries";
export { LIVE_UNDO_CAPTURE_MS, LiveRoom, type LiveRoomOptions } from "./room";
export {
  acquireLiveRoom,
  closeAllLiveRooms,
  LIVE_ROOM_RELEASE_MS,
  liveRoomKey,
  liveRoomsOpen,
  peekLiveRoom,
  releaseLiveRoom,
} from "./rooms";
export { type LiveSchedule, nextFrame, type Signal, scheduleSignal, throttleSignal } from "./signals";
export {
  type AskAgentInput,
  type AskAgentResult,
  type CreateLiveFileInput,
  type FileComment,
  type FileConversationRoot,
  fileCommentOf,
  fileConversationOf,
  IMAGE_ASPECTS,
  type ImageAspect,
  type ImageFailure,
  type ImageModelOption,
  type ImageRequestResult,
  type ImageRequestStatus,
  isLiveFileKind,
  type LiveAsset,
  type LiveAssetSource,
  type LiveFileState,
  type LiveFileStatus,
  type LiveKind,
  type LiveMode,
  type LivePresent,
  type LiveRef,
  type LiveRefInput,
  type LiveRoomError,
  type LiveSelection,
  type LiveVersionSaved,
  liveRefOf,
  liveSelectionOf,
  MAX_IMAGES_PER_REQUEST,
  messageLiveRef,
  type OfficePreview,
  type PresenceSummary,
} from "./types";
