/**
 * The parts every conversation draws, each run for the first time while nothing else is going on. A module runs when it
 * is first used (`inlineRequires` in metro.config.js), so the first conversation opened after the app starts used to run
 * them all between the tap and its screen.
 */
const PARTS: readonly (() => Promise<unknown>)[] = [
  () => import("./ChatScreen"),
  () => import("@legendapp/list/keyboard"),
  () => import("react-native-keyboard-controller"),
  () => import("@/ui/Composer"),
  () => import("./MessageRow"),
  () => import("./MessageMenu"),
  () => import("./ChatBackdrop"),
  () => import("./ChatSkeleton"),
  () => import("./ChatTitle"),
  () => import("./ClippedMessage"),
  () => import("./ConversationSwitcher"),
  () => import("./DatePill"),
  () => import("./EdgePicker"),
  () => import("./EndPull"),
  () => import("./EventLine"),
  () => import("./LiveRows"),
  () => import("./MediaPickerSheet"),
  () => import("./MentionPicker"),
  () => import("./AttachmentStrip"),
  () => import("./NoAiBanner"),
  () => import("./PinsSheet"),
  () => import("./QuoteLine"),
  () => import("./ReachLines"),
  () => import("./Returns"),
  () => import("./SessionsSheet"),
  () => import("./SwipeReply"),
  () => import("./WorkLine"),
  () => import("./ReplyCard"),
  () => import("./sheets"),
  () => import("../agents/AgentInfoSheet"),
  () => import("../agents/setup/SetupCard"),
  () => import("../browser/BrowserCard"),
  () => import("../call/CallButton"),
  () => import("../missions/cards"),
  () => import("../queue/parts"),
  () => import("../search/ConversationSearch"),
  () => import("../voice/useDictation"),
];

/** The list is on screen and still for this long before the first part runs. */
const WARM_AFTER_MS = 1500;

let next = 0;

/** Runs the parts one an idle moment, once in the app's life; the function returned stops it where it is. */
export function warmConversation(): () => void {
  let idle: number | null = null;
  const step = () => {
    idle = null;
    const part = PARTS[next];
    if (!part) return;
    next += 1;
    // A part that fails to run fails again, with its error on screen, where it is used.
    part().catch(() => {});
    idle = requestIdleCallback(step);
  };
  const timer = setTimeout(() => {
    idle = requestIdleCallback(step);
  }, WARM_AFTER_MS);
  return () => {
    clearTimeout(timer);
    if (idle !== null) cancelIdleCallback(idle);
  };
}
