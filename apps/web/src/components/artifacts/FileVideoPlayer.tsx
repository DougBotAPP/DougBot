import { VideoPlayer, type VideoPlayerProps } from "@dougbot/ui";

/** Lazy-loaded wrapper around `VideoPlayer` so chats without video keep the player out of the first-screen chunk. */
export function FileVideoPlayer(props: VideoPlayerProps) {
  return <VideoPlayer {...props} />;
}
