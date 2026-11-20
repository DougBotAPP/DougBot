# doug-0048. Live files live in our Drive's folders

- Status: Accepted
- Date: 2026-11-20
- Brings: the original project's ADR 0196 (live files), 0198 (Office files open in the apps), 0199 (a live file's
  conversation), 0200 (documents become live files) and the 2026-11-17 amendment of 0157 (a Drive file lives with its
  maker)
- Extends: doug-0036 (the Drive's folders and drafts), doug-0011 (media generation paid in credits)
- Code: the original's (`packages/live`, `packages/engine/src/live/*`, `packages/engine/src/office/*`,
  `apps/server/src/realtime/live.ts`, `apps/server/src/routes/app/live.ts`, `packages/client/src/live/*`,
  `apps/web/src/components/live/*`, `apps/mobile/src/features/live-files/*`); here `folder` and `draft` on
  `create_spreadsheet`, `create_presentation` and `create_canvas` (`made` → `fileLanded` in `live/tools.ts`),
  `folderId` on `POST …/live-files` (`routes/app/live.ts`) and on the web's `NewFileMenu`, the tables and the
  backfill in `EXTRA_COLUMNS` (`packages/db/src/client.ts`, `DRIVE_FILES_SHARED`)

## Context

The original project made spreadsheets, presentations, canvases and documents files people and agents edit together,
each a Yjs document kept in Postgres, with presence, versions as checkpoints and agent tools. Our Drive has folders and
drafts (doug-0036), and our pictures are made by Zim Mídia, paid in the workspace's credits (doug-0011), not through the
Model Gateway with a provider key.

## Decision

1. **A live file is a Drive file.** It has `folder_id` and `expires_at` like any other: it is filed, moved between
   folders, made a draft by the agent that made it, sent to the trash and restored with the same calls (`fileArtifacts`, `setDraft`,
   `deleteArtifact`, the Drive's drag and its Move dialog), and a draft gets its whole time back whenever a checkpoint
   writes a version (`insertVersion`). A folder's removal still lifts its files, live ones included, one level up.
2. **Where a new one goes.** "Novo" in the Drive makes it in the folder open (`folderId` on `POST …/live-files`, filed
   by `fileArtifacts` under the person's own check). An agent's `create_spreadsheet`, `create_presentation` and
   `create_canvas` take `folder` (a path, made when missing) and `draft` like `create_artifact`, so a document, the one
   live kind made with `create_artifact`, already did.
3. **Same rules as every agent tool.** The live tools are Tool Gateway tools under `drive:read` and `drive:write`, in
   the run policy's `drive` area, audited like the other Drive tools; who reads what follows `personCanRead`,
   `fileSeenSql` and `task-access.ts` (a file's conversation is read by who reads the file). An agent's copies in other
   workspaces (doug-0013) and a separate operation (doug-0035) carry only the craft, never a file, a document or a
   picture: nothing of `live_docs`, `live_doc_updates` or `live_assets` travels.
4. **Pictures.** The original's image generation through the gateway (its ADR 0197: `IMAGE_CATALOG`, the
   `live_image_requests` table, the `live.image` job, the image routes, the usage kind `image`, the
   `PLATFORM_OPENAI_API_KEY`/`PLATFORM_GEMINI_API_KEY`/`PLATFORM_OPENROUTER_API_KEY` keys) is not brought: `generate_image`
   stays Zim Mídia's, which saves its pictures to the Drive; an agent then places one with `add_image` by its file id
   (or starts a canvas with `create_canvas` `images`). SVGs it writes and pictures from the web (`image_search`) come as
   the original made them. The canvas's image placeholder kind stays in the document's shape (an older document may
   hold one) and is drawn as an empty picture.
5. **Tables.** `live_docs`, `live_doc_updates`, `live_assets`, the kinds `spreadsheet`, `slides`, `canvas` and the
   channel kind `file`, and `artifacts.conversation_channel_id`/`conversation_root_id` are made by `EXTRA_COLUMNS`. The
   original's 0301 backfill (every Drive file made before says it is shared with everyone) runs once, in the same step
   that adds the conversation columns, so a person's later choice is never undone at boot.
6. **Look.** The live screens use the kit's components and tokens, which `doug.css` sets; their own sheets are page
   sheets (unlayered, scoped to their classes), as every page's.

## Consequences

- Live files sit in folders and the trash beside the files that were already there, with nothing new to learn.
- Pictures cost credits, not budget: a workspace without Zim Mídia places SVGs and web pictures only.
- The original's later changes to its image generation don't apply here.
