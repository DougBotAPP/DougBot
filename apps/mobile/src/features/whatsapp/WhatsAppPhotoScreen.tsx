import { whatsappFileUrl } from "@dougbot/client";
import { useState } from "react";
import { useSharedValue } from "react-native-reanimated";
import { usePane } from "@/ui/pane";
import { ZoomableImage } from "../files/ZoomableImage";
import { useOrgId } from "../shared/hooks";
import { ownFile } from "./logic";
import { closeMedia, MediaFrame } from "./MediaFrame";

/**
 * A WhatsApp photo full screen over its conversation, as WhatsApp opens one: black, who sent it and when on top,
 * pinch or double tap to zoom, drag down to close. A tap hides and shows the bar.
 */
export function WhatsAppPhotoScreen({
  accountId,
  messageId,
  title,
  sub,
}: {
  accountId: string;
  messageId: string;
  title: string;
  sub: string;
}) {
  const orgId = useOrgId();
  const { width, height } = usePane();
  const drag = useSharedValue(0);
  const [chrome, setChrome] = useState(true);
  const file = ownFile((base) => whatsappFileUrl(orgId, accountId, messageId, base));
  return (
    <MediaFrame title={title} sub={sub} drag={drag} chrome={chrome} height={height} single>
      <ZoomableImage
        uri={file.uri}
        headers={file.headers}
        cacheKey={`whatsapp:${messageId}`}
        width={width}
        height={height}
        drag={drag}
        onZoomChange={() => {}}
        onTap={() => setChrome((v) => !v)}
        onDismiss={closeMedia}
      />
    </MediaFrame>
  );
}
