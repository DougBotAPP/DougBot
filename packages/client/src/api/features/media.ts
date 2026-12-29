import { createLiveApi } from "../../live/api";
import type { MediaRef } from "../../media/types";
import { createScrollTestsApi } from "../../scroll-tests/api";
import type { VideoReviewNote } from "../../video-reviews/types";
import { enc } from "../http";
import type { ArtifactDetail, ArtifactFilters, ArtifactPage, TrashedArtifact } from "../types";
import { csv, type FeatureApiContract, type FeatureApiDeps, makeField, org } from "./shared";

const artifactQuery = (f: ArtifactFilters) => ({
  q: f.q,
  kind: f.kind,
  kinds: csv(f.kinds),
  channelId: f.channelId,
  channelIds: csv(f.channelIds),
  authorType: f.author?.type,
  authorId: f.author?.id,
  changed: f.changed && f.author ? "1" : undefined,
  authors: csv(f.authors?.map((a) => `${a.type}:${a.id}`)),
  who: f.who,
  folderId: f.folder === undefined ? undefined : (f.folder.id ?? "root"),
  deep: f.folder?.deep ? "1" : undefined,
  drafts: f.drafts ? "1" : undefined,
  sort: f.sort && f.sort !== "recent" ? f.sort : undefined,
});

export function createMediaFeatures({ request, files, base }: FeatureApiDeps) {
  const field = makeField(request);
  return {
    live: createLiveApi(request, { upload: files.upload, base }),
    studio: {
      list: (orgId) => request(`${org(orgId)}/video-studio`),
      get: (orgId, id) => request(`${org(orgId)}/video-studio/${enc(id)}`),
      create: (orgId, input) => request(`${org(orgId)}/video-studio`, { json: input }),
      act: (orgId, id, revision, action) =>
        request(`${org(orgId)}/video-studio/${enc(id)}`, { json: { revision, action } }),
    },
    videoReviews: {
      list: (orgId) => request(`${org(orgId)}/video-reviews`),
      get: (orgId, reviewId) => request(`${org(orgId)}/video-reviews/${enc(reviewId)}`),
      addNote: (orgId, reviewId, input) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/notes`, { json: input }),
      addVoiceNote: (orgId, reviewId, input) => {
        // `append`, never `set`: React Native's FormData has only `append`, and the phone records notes too.
        const form = new FormData();
        form.append("file", input.file, input.fileName);
        form.append("version", String(input.version));
        form.append("atMs", input.atMs === null ? "" : String(Math.round(input.atMs)));
        if (input.endMs != null) form.append("endMs", String(Math.round(input.endMs)));
        if (input.page != null) form.append("page", String(input.page));
        if (input.kind) form.append("kind", input.kind);
        if (input.x != null && input.y != null) {
          form.append("x", String(input.x));
          form.append("y", String(input.y));
          if (input.areaWidth != null && input.areaHeight != null) {
            form.append("areaWidth", String(input.areaWidth));
            form.append("areaHeight", String(input.areaHeight));
          }
        }
        if (input.attachments?.length) form.append("attachments", JSON.stringify(input.attachments));
        if (input.language) form.append("language", input.language);
        return files.upload<VideoReviewNote>(`${org(orgId)}/video-reviews/${enc(reviewId)}/notes/voice`, form);
      },
      deleteNote: (orgId, reviewId, noteId) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/notes/${enc(noteId)}`, { method: "DELETE" }),
      dismiss: (orgId, reviewId, input) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/dismissal`, { json: input }),
      updateScenes: (orgId, reviewId, { version, ...input }) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/scenes`, {
          method: "PUT",
          json: input,
        }),
      decide: (orgId, reviewId, input) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/decision`, { json: input }),
      source: async (orgId, reviewId, version) =>
        (await files.blob(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/source`)).text(),
      saveDesign: (orgId, reviewId, input) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/design`, { json: input }),
      taskVideo: (orgId, issueId) => request(`${org(orgId)}/issues/${enc(issueId)}/video-delivery`),
      sendTaskVideo: (orgId, issueId, input) =>
        request(`${org(orgId)}/issues/${enc(issueId)}/video-delivery`, { json: input }),
      sendWork: (orgId, input) => request(`${org(orgId)}/video-reviews`, { json: input }),
      setPost: (orgId, reviewId, patch) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/post`, { method: "PATCH", json: patch }),
      sendToClient: (orgId, reviewId) => request(`${org(orgId)}/video-reviews/${enc(reviewId)}/send`, { json: {} }),
      whatsappTargets: (orgId) => request(`${org(orgId)}/review-whatsapp`),
      setWhatsappTarget: (orgId, userId, target) =>
        request(`${org(orgId)}/review-whatsapp/${enc(userId)}`, {
          method: "PUT",
          json: target,
        }),
      retryFinal: (orgId, reviewId) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/final/retry`, { json: {} }),
      timeline: (orgId, reviewId, version) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/timeline`),
      updateTimeline: (orgId, reviewId, version, timeline) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/timeline`, {
          method: "PUT",
          json: { timeline },
        }),
      templates: (orgId) => request(`${org(orgId)}/video-templates`),
    },
    media: {
      overview: (orgId) => request(`${org(orgId)}/media`),
      generations: (orgId, mine) =>
        field("generations", `${org(orgId)}/media/generations`, {
          query: mine ? { mine: "1" } : {},
        }),
      generation: (orgId, id) => field("generation", `${org(orgId)}/media/generations/${enc(id)}`),
      uploadRef: async (orgId, file) => {
        const form = new FormData();
        form.append("file", file, file instanceof File ? file.name : "ref");
        return files.upload<MediaRef>(`${org(orgId)}/media/refs`, form);
      },
      driveRef: (orgId, artifactId) => request(`${org(orgId)}/media/refs/drive`, { json: { artifactId } }),
      quote: (orgId, input) => field("credits", `${org(orgId)}/media/quote`, { json: input }),
      generate: (orgId, input) =>
        request(`${org(orgId)}/media/generations`, {
          json: input,
        }),
      topup: (orgId, pack, returnTo) =>
        request(`${org(orgId)}/media/topups`, {
          json: { pack, ...(returnTo ? { returnTo } : {}) },
        }),
      topupStatus: (orgId, id) => request(`${org(orgId)}/media/topups/${enc(id)}`),
    },
    scrollTests: createScrollTestsApi(request),
    gifs: {
      search: (orgId, query) =>
        request(`${org(orgId)}/gifs`, {
          query: {
            q: query.q?.trim() || undefined,
            category: query.category ?? undefined,
            offset: query.offset || undefined,
            limit: query.limit,
            lang: query.lang,
          },
        }),
    },
    artifacts: {
      list: async (orgId, filters = {}) =>
        (await request<ArtifactPage>(`${org(orgId)}/artifacts`, { query: artifactQuery(filters) })).artifacts,
      page: (orgId, filters = {}, cursor) =>
        request(`${org(orgId)}/artifacts`, { query: { ...artifactQuery(filters), cursor } }),
      week: (orgId, who, tz) => field("days", `${org(orgId)}/artifacts/week`, { query: { who, tz } }),
      get: (orgId, id, version) => request(`${org(orgId)}/artifacts/${enc(id)}`, { query: { version } }),
      conversation: (orgId, id) => request(`${org(orgId)}/artifacts/${enc(id)}/conversation`, { method: "POST" }),
      keep: (orgId, id) => request(`${org(orgId)}/artifacts/${enc(id)}/keep`, { method: "POST" }),
      reply: (orgId, id, text, clientId, opening) =>
        request(`${org(orgId)}/artifacts/${enc(id)}/reply`, {
          json: { text, clientId, opening },
        }),
      blockState: (orgId, id, version) => request(`${org(orgId)}/blocks/${enc(id)}/state`, { query: { version } }),
      blockPipelinePlan: (orgId, id, input) =>
        request(`${org(orgId)}/blocks/${enc(id)}/pipeline/plan`, { json: input ?? {} }),
      blockPipelineApprove: (orgId, id, input) =>
        request(`${org(orgId)}/blocks/${enc(id)}/pipeline/approve`, { json: input }),
      blockPipelineExecute: (orgId, id, input) =>
        request(`${org(orgId)}/blocks/${enc(id)}/pipeline/execute`, { json: input }),
      blockAct: (orgId, id, act) => request(`${org(orgId)}/blocks/${enc(id)}/acts/${enc(act)}`, { method: "POST" }),
      setBlockState: (orgId, id, version, values) =>
        request(`${org(orgId)}/blocks/${enc(id)}/state`, { method: "PUT", json: { version, values } }),
      drawBlock: (orgId, id, version, name, options) =>
        request(`${org(orgId)}/blocks/${enc(id)}/draw`, { json: { version, name, options } }),
      exportPanorama: (orgId, id, version, name) =>
        request(`${org(orgId)}/blocks/${enc(id)}/panorama`, { json: { version, name } }),
      pressBlock: (orgId, id, input) =>
        request(`${org(orgId)}/blocks/${enc(id)}/press`, {
          json: input,
        }),
      poll: (orgId, id) => request(`${org(orgId)}/polls/${enc(id)}`),
      vote: (orgId, id, options) =>
        request(`${org(orgId)}/polls/${enc(id)}/vote`, { method: "PUT", json: { options } }),
      choices: (orgId, id) => request(`${org(orgId)}/choices/${enc(id)}`),
      answerChoices: (orgId, id, picks, clientId, others) =>
        request(`${org(orgId)}/choices/${enc(id)}/answer`, {
          json: { picks, clientId, ...(others ? { others } : {}) },
        }),
      versions: (orgId, id) => field("versions", `${org(orgId)}/artifacts/${enc(id)}/versions`),
      download: (orgId, id, version) =>
        request(`${org(orgId)}/artifacts/${enc(id)}/download`, {
          query: { version },
        }),
      upload: (orgId, file, options = {}) => {
        const form = new FormData();
        form.append("file", file, file.name);
        if (options.title) form.append("title", options.title);
        if (options.channelId) form.append("channelId", options.channelId);
        if (options.threadId) form.append("threadId", options.threadId);
        if (options.reviewId) form.append("reviewId", options.reviewId);
        return files.upload<ArtifactDetail>(`${org(orgId)}/artifacts/files`, form, "POST", options);
      },
      uploadBatch: (orgId, list, options = {}) => {
        const form = new FormData();
        for (const file of list) form.append("file", file, file.name);
        if (options.channelId) form.append("channelId", options.channelId);
        if (options.threadId) form.append("threadId", options.threadId);
        if (options.reviewId) form.append("reviewId", options.reviewId);
        return files.upload<{ artifacts: ArtifactDetail[] }>(
          `${org(orgId)}/artifacts/files/batch`,
          form,
          "POST",
          options,
        );
      },
      sameFile: async (orgId, channelId, input) => {
        const res = await request<{ file: { id: string; version: number; title: string } | null }>(
          `${org(orgId)}/channels/${enc(channelId)}/files/same`,
          { json: input },
        );
        return res.file ?? null;
      },
      approvals: (orgId, id) => field("approvals", `${org(orgId)}/artifacts/${enc(id)}/approvals`),
      approve: (orgId, id, version, approved) =>
        field("approvals", `${org(orgId)}/artifacts/${enc(id)}/approvals/${enc(String(version))}`, {
          method: approved ? "PUT" : "DELETE",
          json: {},
        }),
      approvedDeliveries: (orgId, channelId) => request(`${org(orgId)}/channels/${enc(channelId)}/approved-deliveries`),
      uploadVersion: (orgId, id, file, options = {}) => {
        const form = new FormData();
        form.append("file", file, file.name);
        if (options.note) form.append("note", options.note);
        return files.upload<ArtifactDetail>(`${org(orgId)}/artifacts/${enc(id)}/files`, form);
      },
      fileBlob: (orgId, id, version) =>
        files.blob(`${org(orgId)}/artifacts/${enc(id)}/file${version ? `?version=${version}` : ""}`),
      create: (orgId, input) => request(`${org(orgId)}/artifacts`, { json: input }),
      update: (orgId, id, input) => request(`${org(orgId)}/artifacts/${enc(id)}/versions`, { json: input }),
      setSharing: (orgId, id, sharing) =>
        request(`${org(orgId)}/artifacts/${enc(id)}/sharing`, { method: "PUT", json: sharing }),
      remove: (orgId, id) => request(`${org(orgId)}/artifacts/${enc(id)}`, { method: "DELETE" }),
      trash: async (orgId) => {
        // The server answers `{ files }`.
        const res = await request<{ files?: TrashedArtifact[]; artifacts?: TrashedArtifact[] } | TrashedArtifact[]>(
          `${org(orgId)}/artifacts-trash`,
        );
        return Array.isArray(res) ? res : (res.files ?? res.artifacts ?? []);
      },
      restore: (orgId, id) => request(`${org(orgId)}/artifacts/${enc(id)}/restore`, { json: {} }),
      purge: (orgId, id) => request(`${org(orgId)}/artifacts-trash/${enc(id)}`, { method: "DELETE" }),
      folders: (orgId) => request(`${org(orgId)}/drive-folders`),
      createFolder: (orgId, input) => request(`${org(orgId)}/drive-folders`, { json: input }),
      updateFolder: (orgId, id, patch) =>
        request(`${org(orgId)}/drive-folders/${enc(id)}`, { method: "PATCH", json: patch }),
      removeFolder: (orgId, id) => request(`${org(orgId)}/drive-folders/${enc(id)}`, { method: "DELETE" }),
      file: (orgId, ids, folderId) => field("artifacts", `${org(orgId)}/drive/file`, { json: { ids, folderId } }),
      keepDraft: (orgId, id) => request(`${org(orgId)}/artifacts/${enc(id)}/draft`, { method: "DELETE" }),
    },
  } satisfies FeatureApiContract;
}
