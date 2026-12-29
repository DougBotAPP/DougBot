import {
  type ApiClient,
  newClientId,
  type ReviewWords,
  type VideoReview,
  type VideoReviewNote,
  type VideoReviewVersion,
} from "@dougbot/client";

// A message carries ten files. Keep one for the data, including requests outside the pictured sample.
export const MAX_PAIRS = 9;
export type Pair = [VideoReviewVersion, VideoReviewVersion];

export function pageImage(api: ApiClient, orgId: string, reviewId: string, version: VideoReviewVersion, page: number) {
  const id = version.pages[page - 1];
  if (!id || version.missingPages?.includes(page)) return null;
  return (
    api.videoReviews?.pageUrl?.(orgId, reviewId, version.version, page, { w: 1200 }) ?? api.artifacts.fileUrl(orgId, id)
  );
}

/** Seconds stay absolute, including when a cut got shorter. Never compare a pin with a different time or slide. */
export function samplePlaces(
  requests: VideoReviewNote[],
  video: boolean,
  current: number,
  end: number,
  missing: number[] = [],
) {
  const pins = requests.flatMap((n) => {
    const place = video ? n.atMs : n.page;
    return place === null ? [] : [place];
  });
  const ends = video ? requests.flatMap((n) => (n.endMs === null ? [] : [n.endMs])) : [];
  const all = video ? [0, Math.floor(end / 2), end - 1] : Array.from({ length: end }, (_, i) => i + 1);
  // A chosen pin outside the first batch can always be checked on the next pass.
  const places = [current, ...pins, ...ends, ...all].filter((n) =>
    video ? n >= 0 && n < end : n >= 1 && n <= end && !missing.includes(n),
  );
  return [...new Set(places)].slice(0, MAX_PAIRS);
}

type Picture = HTMLVideoElement | HTMLImageElement;

async function atTime(video: HTMLVideoElement, ms: number) {
  if (!video.seeking && video.readyState >= 2 && Math.abs(video.currentTime * 1000 - ms) < 1) return;
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      video.removeEventListener("seeked", finish);
      video.removeEventListener("error", finish);
      if (video.readyState >= 2 && !video.seeking && !video.error && Math.abs(video.currentTime * 1000 - ms) < 50)
        resolve();
      else reject(new Error("Frame unavailable"));
    };
    const timer = setTimeout(finish, 10000);
    video.addEventListener("seeked", finish);
    video.addEventListener("error", finish);
    video.currentTime = ms / 1000;
  });
}

/** Two equal cells per picture, without cropping or stretching either version. */
async function still(sources: Picture[], name: string) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No canvas");
  const sizes = sources.map((pic) => {
    const [width, height] =
      "videoWidth" in pic ? [pic.videoWidth, pic.videoHeight] : [pic.naturalWidth, pic.naturalHeight];
    if (!width || !height) throw new Error("Image unavailable");
    const scale = 1024 / Math.max(width, height);
    return { pic, w: Math.round(width * scale), h: Math.round(height * scale) };
  });
  const cell = Math.max(...sizes.map((s) => s.w));
  canvas.width = cell * 2;
  canvas.height = Math.max(...sizes.map((s) => s.h));
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  sizes.forEach(({ pic, w, h }, i) => {
    ctx.drawImage(pic, i * cell + (cell - w) / 2, (canvas.height - h) / 2, w, h);
  });
  return new Promise<File>((resolve, reject) =>
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(new File([blob], name, { type: blob.type }));
        else reject(new Error("No picture"));
      },
      "image/jpeg",
      0.9,
    ),
  );
}

export interface ComparisonInput {
  api: ApiClient;
  orgId: string;
  review: VideoReview;
  pair: Pair;
  requests: VideoReviewNote[];
  current: number;
  players: HTMLVideoElement[];
  agentId: string;
  words: ReviewWords;
}

export async function askForComparison({
  api,
  orgId,
  review,
  pair,
  requests,
  current,
  players,
  agentId,
  words,
}: ComparisonInput) {
  const video = review.medium === "video";
  const end = video
    ? Math.floor(Math.min(...players.map((v) => v.duration)) * 1000)
    : Math.min(...pair.map((v) => v.pages.length));
  if (!Number.isFinite(end) || (video && players.length !== 2)) throw new Error("Missing version");
  const places = samplePlaces(
    requests,
    video,
    current,
    end,
    pair.flatMap((v) => v.missingPages ?? []),
  );
  let pictures: File[];
  if (video) {
    pictures = [];
    try {
      for (const n of places) {
        await Promise.all(players.map((v) => atTime(v, n)));
        pictures.push(await still(players, `${n}ms.jpg`));
      }
    } finally {
      for (const v of players) v.currentTime = Math.min(v.duration, current / 1000);
    }
  } else {
    // Design slides have independent images and canvases: decode & encode all sampled pairs concurrently.
    const built = await Promise.all(
      places.map(async (n) => {
        const urls = pair.map((v) => pageImage(api, orgId, review.id, v, n));
        if (urls.some((url) => !url)) return null;
        const sources = await Promise.all(
          urls.map(async (url) => {
            const image = new Image();
            image.src = url ?? "";
            await image.decode();
            return image;
          }),
        );
        return still(sources, `slide-${n}.jpg`);
      }),
    );
    pictures = built.filter((file): file is File => file !== null);
  }
  if (!pictures.length) throw new Error("No comparable frames");
  // Only fixed words and version numbers go in the person's message. read_artifact encloses every
  // outside word (including a client's note) in untrustedBlock. Never forward a link or the source DM.
  const data = {
    title: review.title,
    medium: review.medium,
    versions: pair.map(({ version, note, pages }, i) => ({
      version,
      note,
      ...(video ? { durationMs: Math.round((players[i]?.duration ?? 0) * 1000) } : { slides: pages.length }),
    })),
    samples: pictures.map((file) => file.name),
    requests: requests.map(({ atMs, endMs, page, x, y, areaWidth, areaHeight, body, kind, attachments }) => ({
      atMs,
      endMs,
      page,
      x,
      y,
      areaWidth,
      areaHeight,
      body,
      kind,
      attachmentCount: attachments.length,
    })),
  };
  const files = [new File([JSON.stringify(data, null, 2)], "review.json", { type: "application/json" }), ...pictures];
  const { channelId } = await api.dms.open(orgId, { agentId });
  const uploaded = api.artifacts.uploadBatch
    ? (await api.artifacts.uploadBatch(orgId, files, { channelId })).artifacts
    : await Promise.all(files.map((file) => api.artifacts.upload(orgId, file, { channelId })));
  if (uploaded.length !== files.length) throw new Error("Incomplete comparison");
  return api.chat.post(orgId, channelId, {
    clientId: newClientId(),
    attachments: uploaded.map((a) => a.id),
    body: words.compare.prompt(pair[0].version, pair[1].version),
  });
}
