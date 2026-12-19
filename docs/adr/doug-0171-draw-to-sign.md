# doug-0171: a file the person signs by drawing, placed by the server

Status: accepted. This instance's own. 2026-12-11. Extends doug-0039 (connect and continue) and ADR 0200 (documents).

## Context

An agent that writes or edits a contract, a term or a form ends at the step it can't do: the person's signature.
Until now it said "print it, sign it and send it back", and the work stopped outside the app. People asked for the
step every phone app has: a white box, draw the signature, send, and the file comes back signed.

## Decision

1. **A tool, a card, a wait.** `request_signature {file, why, next?, at? | page?, x, y, width, height}`
   (`packages/engine/src/signatures/requests.ts`) posts a Sign card (`meta.actionCard.kind = "sign_document"`) to the
   person behind the run and parks the run on `signature:<id>` (`waits.ts`, `run-hold.ts`), as a connection request
   does (doug-0039). Signed, declined or expired after a day (`signature.request_expired`), the run goes on with what
   happened, or, if the run already ended, the agent hears it in the conversation. A routine can't ask for one: there is
   no one to draw (`ELSEWHERE` in `run-policy.ts`). Only the person asked can sign or decline, and a member who isn't
   gets 404.
2. **Two kinds of file.** A PDF in the Drive or a live document (ADR 0200). A spreadsheet, a slide deck or an
   encrypted PDF is refused when the tool is called, never at the person's click: the agent hears why and exports a
   PDF or a document first.
3. **A PDF keeps its bytes.** The signature goes on as an incremental update (`signatures/pdf-stamp.ts`): the
   original bytes unchanged, then the new objects, an xref section of the file's own kind (a table or a stream) and a
   trailer with `/Prev`. The page's old content is wrapped in `q … Q` and the picture (with its soft mask) and a
   caption (the signer's name and the date in their time zone) are drawn in the box given in fractions of the page as
   seen, rotation included. No outside library: the server already writes PDFs, and an update that leaves the
   original as a prefix can be checked by anyone. An xref that doesn't parse is rebuilt by scanning, and the update
   then carries a full table.
4. **A document is not changed.** Signing a live document makes a PDF of it (`documentPdf`, which now draws its
   pictures) with the signature and its caption after the block `at` (or at the end). The live file stays as it was,
   so a signature never lands in something people go on editing.
5. **A new file, never a replacement.** The signed PDF is a new Drive file in the conversation, named with the word
   for "signed" in the signer's language ("Contrato (assinado).pdf"), made as the agent. The audit log records the
   request, the signature (with the signed file's SHA-256) and a refusal.
6. **The box.** The same on the web and the phone (`packages/client/src/lib/signature-pad.ts`): strokes as points,
   drawn as smooth SVG paths, white paper and dark ink in both themes, Enviar off until there is a real line, and the
   picture sent cut to its ink. A request answered twice gets `signature.closed`, and a `signing` state between the
   click and the file keeps two taps from making two files.
7. **Asked unasked.** Every agent asks for the signature on its own: a file it made or changed that the person signs
   (a contract, an agreement, a term, a form) goes to the Sign card as soon as it is ready, never left as "now just
   sign it". The rule is `signLine` in `packages/engine/src/capabilities.ts`, said in "What you can do" (and a CLI
   session's shorter text) wherever the run reaches `request_signature`. It is built from the tools, not from an
   agent's stored instructions, so the agents made later read it too. The tool itself waits in the Drive's group
   (`DRIVE_TOOLS_BY_NAME`): loaded with the files, otherwise a `use_tool` away, since its definition in every run would
   cost more than the DM's size ceiling allows.

## Not now

- A signature with legal weight (a certificate, ICP-Brasil, a PAdES signature dictionary). This is the drawn mark
  people ask for. A digital signature would be a second step on the same update, and its own decision.
- Several signers on one file, or a signer outside the workspace (the client portal could take it later).

## Addendum 2026-12-17: an uploaded picture, and a signature saved for next time

1. **An uploaded picture becomes written ink.** `POST …/organizations/{orgId}/signature-image` takes a PNG, JPEG or
   WebP up to 5 MB (`SIGNATURE_IMAGE_LIMITS`) and returns a clean PNG: dark ink on transparent, cut to its bounds
   (`signatures/image.ts`, `prepareSignatureImage`). The server compares each pixel with the brightness of the paper
   around it (a tile estimate dilated and smoothed), keeps what is darker as alpha and discards paper, shadows and
   noise; a picture that already has transparency keeps its alpha. A dark, blank or unreadable picture is refused
   with 400 `signature.bad_image`, and a picture over the limit with `signature.image_too_big`. Anyone active in the
   workspace may prepare one, rate-limited per person; nothing is stored by this call. The Sign card shows the
   returned preview before the person sends it through the same `sign` route, so the file only ever receives a PNG
   of the same kind the white box draws.
2. **A signature kept for next time.** A person can tick "Save this signature for next time" in the Sign dialog; the
   same `sign` request then carries `save: true` and the server keeps its PNG in `saved_signatures` (one row per
   workspace and person, the PNG as base64 text, `ON DELETE CASCADE` from both). `GET …/me/signature` returns the
   person's own saved signature (or `null`) and `DELETE …/me/signature` forgets it; both check active membership and
   touch only the caller's row. The next Sign card fetches it and opens with the saved signature ready: one more
   click on "Sign and send" uses it, without saving it again. The dialog still offers Draw and Use image; removing
   the saved signature returns to drawing. A workspace reset keeps `saved_signatures` (personal, like the Vault);
   deleting the person or workspace removes it.
3. **The card's words.** The Sign dialog has a segmented control (Saved signature when there is one · Draw · Use
   image), the save checkbox on Draw and Use image, and the same flow on the web and the phone (the phone uses a
   system-style segmented control and switch).
