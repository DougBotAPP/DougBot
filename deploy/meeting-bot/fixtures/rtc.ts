/** Real loopback RTP, including unmuted playout. A muted audio element does not reliably update totalAudioEnergy. */
export async function connectPeers() {
  const local = new RTCPeerConnection();
  const remote = new RTCPeerConnection();
  const getMic = async () => (await navigator.mediaDevices.getUserMedia({ audio: true })).getAudioTracks()[0]!;
  const first = await getMic();
  first.stop();
  const next = await getMic();
  const mic = next.clone();
  next.stop();
  const display = (window as unknown as { meet: { display(): MediaStream } }).meet.display();
  const video = document.createElement("video");
  local.onicecandidate = (e) => {
    if (e.candidate) void remote.addIceCandidate(e.candidate);
  };
  remote.onicecandidate = (e) => {
    if (e.candidate) void local.addIceCandidate(e.candidate);
  };
  remote.ontrack = (e) => {
    const player = e.track.kind === "video" ? video : document.createElement("audio");
    player.autoplay = true;
    player.muted = false;
    player.srcObject = new MediaStream([e.track]);
    document.body.append(player);
    void player.play();
  };
  local.addTrack(mic);
  local.addTrack(display.getAudioTracks()[0]!);
  local.addTrack(display.getVideoTracks()[0]!);
  const offer = await local.createOffer();
  await local.setLocalDescription(offer);
  await remote.setRemoteDescription(offer);
  const answer = await remote.createAnswer();
  await remote.setLocalDescription(answer);
  await local.setRemoteDescription(answer);
  const sample = document.createElement("canvas");
  sample.width = 1280;
  sample.height = 720;
  const ctx = sample.getContext("2d", { willReadFrequently: true })!;
  Object.assign(window, {
    rtcEnergy: async () =>
      Promise.all(
        remote
          .getTransceivers()
          .filter((t) => t.receiver.track.kind === "audio")
          .map(async (t) => {
            const stats = await t.receiver.getStats();
            const inbound = [...stats.values()].find((s) => s.type === "inbound-rtp");
            return inbound?.totalAudioEnergy ?? -1;
          }),
      ),
    decoded: () => {
      if (video.readyState < 2) return null;
      ctx.drawImage(video, 0, 0);
      return {
        width: video.videoWidth,
        height: video.videoHeight,
        pixels: [60, 1130].map((x) => Array.from(ctx.getImageData(x, 630, 1, 1).data.slice(0, 3))),
      };
    },
    tracks: () => display.getTracks().map((t) => t.readyState),
    closePeers: () => {
      local.close();
      remote.close();
      mic.stop();
    },
  });
  return { hint: display.getVideoTracks()[0]?.contentHint, mic: mic.readyState };
}

/** Deterministic JPEG fixtures for the four supported source shapes. Probe both sides after decoding. */
export function renderFrame(source: string, colors: string[], frame: number) {
  const c = document.createElement("canvas");
  c.width = 1280;
  c.height = 720;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = colors[0]!;
  ctx.fillRect(0, 0, 1280, 720);
  ctx.fillStyle = colors[1]!;
  ctx.fillRect(640, 0, 640, 720);
  ctx.fillStyle = "white";
  ctx.font = "40px sans-serif";
  ctx.fillText(source, 80, 85);
  if (source === "Dashboard") {
    for (let i = 0; i < 9; i++) ctx.fillRect(80 + i * 120, 550 - i * 40, 90, 40 * i + 20);
  } else if (source === "Rosa") {
    for (let i = 0; i < 9; i++) {
      ctx.beginPath();
      ctx.ellipse(640, 340, 240, 54, i * 0.35, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else if (source === "Sony") {
    ctx.fillRect(40 + frame * 160, 200, 260, 300);
  } else {
    ctx.fillRect(110 + frame * 70, 130, 720, 430);
    ctx.fillStyle = "#333";
    ctx.fillRect(110 + frame * 70, 130, 720, 45);
    ctx.fillText("Desktop", 200 + frame * 70, 260);
  }
  return c.toDataURL("image/jpeg", 0.88).split(",")[1];
}
