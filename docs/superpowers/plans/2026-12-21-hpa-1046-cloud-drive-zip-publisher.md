# HPA-1046 — Implementation plan

[Design](../specs/2026-12-21-hpa-1046-cloud-drive-zip-publisher-design.md) · [Linear HPA-1046](https://linear.app/cwchanap/issue/HPA-1046/dtxweb-publish-drive-backed-song-zips-from-the-cloud) · Baseline `fd204db0`.

One implementation PR, with commits in task order that each pass on their own. Any commit that changes GraphQL or IPC contracts (Tasks 1, 4, 5, 6 and 7) also regenerates and commits the API schema, web client and native types. Recheck `main` before starting. The new publisher lands before the native one is removed.

## Task 0 — Prove the Google grant (gate)

Use the isolated pre-production environment and throwaway account from the [HPA-1191 runbook](../hpa-1191-drive-oauth-runbook.md). Never record token values.

- [ ] Enable the Picker API and create a browser key restricted to the pre-production origin. Do not change production OAuth configuration.
- [ ] With a temporary probe, consent to `drive.readonly` and `drive.file` together. Confirm that both scopes and offline refresh are stored, encrypted, and survive a forced refresh.
- [ ] Pick a public folder. Record `isAppAuthorized` for the folder and an existing child, then create a small file inside with a pre-generated ID and update it.
- [ ] Repeat the same create to observe the `409`. Confirm that the new file inherits public read access.
- [ ] Remove the probe and test files. Add sanitized results to the runbook.

**Stop and ask** if a file cannot be created in a picked folder. If the environment or account is unavailable, mark this gate blocked; do not treat fixture results as proof.

## Task 1 — Scopes, destination and Picker

Files: API `auth/{driveToken,options}.ts`, `index.ts`, `services/driveBackup.ts`, `schema/driveBackup.ts`, `db/{schema,queries}.ts`; web account page, `lib/api/driveBackup.ts`, `operations/driveBackup.graphql`, both Wrangler configs.

- [ ] Replace the four readonly-only checks with one allowed-scope set. Keep rejecting every other Drive scope. The consent gate accepts readonly, or readonly plus file.
- [ ] Add nullable `publish_folder_id` to `drive_backup_settings`. Clear it in `upsertDriveBackupSettings` when the account or root changes.
- [ ] Add `drive_publications` from the design in the same migration. Run `migrations:generate` (expected Drizzle `0003`, Wrangler `0011`), extend the mapping in `check-migrations.ts`, and add the table to `APP_TABLES`.
- [ ] Add paginated `isPubliclyReadable` and `validatePublishFolder`: type, trash, app authorization, `canAddChildren`, public access, and no overlap with the backup root in either direction.
- [ ] Add `setDrivePublishFolder`, the new status fields, and `createDrivePickerToken`. The token mutation rejects any `Authorization` header and needs an owned account with both scopes. Set `Cache-Control: no-store` on `/graphql` responses in `index.ts`.
- [ ] Move `folderIsReadable` and `checkSourceAncestry` from `schema/driveBackup.ts` to `services/driveBackup.ts`, so the job can use them.
- [ ] Add `PUBLIC_GOOGLE_PICKER_API_KEY` and `PUBLIC_GOOGLE_CLOUD_PROJECT_NUMBER` to the web environments.
- [ ] Add "Archive publishing" to the account page: enable or reconnect with both scopes, Picker folder selection, and the saved destination. Load the Picker script only when used, and drop the token when Picker closes.
- [ ] Test all four scope checks, partial consent, refresh keeping both scopes and the refresh token, Bearer rejection, another user's account, and each invalid destination: same, ancestor, descendant, private, trashed and unauthorized.

## Task 2 — Listing and song manifest

Files: API `services/driveBackup.ts`, new `services/songManifest.ts`; `packages/common/src/lib/{encoding.ts,chart/encoding-utils.ts,chart/dtx.ts}` and a new pure reference parser beside them.

- [ ] Add recursive file listing with ID, name, MIME type, parent, size, MD5, version and modified time. Do not follow shortcuts. An incomplete listing is an error.
- [ ] Write the pure manifest function: allowlist, referenced video, exclusions, path safety, collisions, reference checks, catalog match and fingerprint.
- [ ] Add `decodeChartText` (strict BOM, UTF-16 and UTF-8 detection, then Shift_JIS). Test Shift_JIS decoding in the Workers runtime as well as Vitest.
- [ ] Extract the pure DTX reference parser, including `#PATH_WAV` containment, and make `DTXFile` use it. Existing `DTXFile` tests must pass unchanged.
- [ ] Add `listSetDefFileReferences` beside the SET.def parser, sharing its directive parsing. Use it for reference checks and keep the folded view for catalog matching.
- [ ] Reuse `parseSetDefDocumentLevels`, `normalizeSetDefFileName` and `sanitizeFilename`. Do not import Phaser, Svelte or the browser chart classes into the Worker.
- [ ] Test nested samples, Shift_JIS and UTF-16 names, `#PATH_WAV`, a hidden file, a DAW project, an old ZIP, duplicate names, a shortcut, unsafe names, missing and unsupported references, two `#TITLE` sections that reuse a level where only the first chart is missing, a file entry without a label, limits, and a chart mismatch.

## Task 3 — Packaging container

Files: `container/drive-zip-publisher/{Dockerfile,server.ts,package.json,smoke.sh}` with tests, `src/containers/driveZipPublisher.ts`, `src/{env,index}.ts`, `wrangler.jsonc`, API `package.json`.

- [ ] Implement `/package` and `/upload` with validated bodies. Stream each file through size and MD5 checks into a ZIP on disk with `@zip.js/zip.js`, pinned and installed in the image.
- [ ] Implement resumable create and update, session status queries, continuation, and restart on an expired session.
- [ ] Enforce the file and byte limits, one operation at a time, the absolute deadline from the request (including time spent queued), a cleanup endpoint, and cleanup at startup.
- [ ] Fix hosts to Google, with an override only in local and E2E configuration. Return codes, never Google response bodies.
- [ ] Add the container, Durable Object binding and new migration tag `drive-zip-publisher-v1` to local, `production` and `pre-prod`. Use `basic`, two instances at most, and Internet access. Use two fixed container names. Leave the BGM container unchanged.
- [ ] Keep `enable_containers: false` in the default local configuration. Add a script that derives a temporary Wrangler config with containers enabled and the Drive fixture URL, for the Docker-backed E2E only.
- [ ] Test ZIP bytes, nested and Japanese names with JSZip (the importer's library), MD5 mismatch, limits, an interrupted upload, an expired deadline while queued and while uploading, and cleanup. The smoke script covers the HTTP server only; `sleepAfter` is checked in live acceptance.

## Task 4 — Publication job

Files: new `services/drivePublication.ts`, `schema/drivePublication.ts`, `workflows/publishDriveZip.ts`; `db/queries.ts`, `schema/{index,simfile,driveBackup}.ts`, `env.ts`, `index.ts`, `wrangler.jsonc`.

- [ ] Add the conditional job start with `expectedDownloadUrl`, stale-job check, status updates, and guarded bind batch. Mark the row `PUBLISHED` first, and update the song only if that matched. The bind is safe to repeat.
- [ ] Add one pre-upload check for the approved target, current settings including the root, grant, source ancestry and archive folder. Use it before upload and at bind.
- [ ] Clear `make_visible` in the same batch when `updateSimfile` explicitly hides a song.
- [ ] Add a minimum token lifetime to `runWithDriveToken`, and one absolute deadline for each packaging attempt.
- [ ] Store bounded, sanitized `error_paths` from inside the failing step, and return them through the owner-only status.
- [ ] Add the no-active-publication condition to relink and unlink.
- [ ] Reorder `deleteSimfile`: active-job check, R2 listing, guarded D1 batch, then R2 deletion. Guard every `DELETE`, and delete the publication row explicitly. Test that a refused delete, including one that races a new publication, leaves R2, charts and scores untouched.
- [ ] Implement two durable steps, prepare to upload and then verify and bind, plus failure recording. Request container cleanup in `finally`. Get tokens only inside a step through `runWithDriveToken`, and pass only job, song and owner IDs through the Workflow.
- [ ] Implement reserved IDs, ambiguous-create inspection, in-place republish, `REPLACE_LINKED`, and retry of an earlier upload using both stored digests.
- [ ] Add `publishSimfile` and `simfilePublication`, and the optional draft fields on `createLinkedDraft`. Share the download URL and publish date validation with `schema/simfile.ts`. Add the account page's exact-file Picker for `ARCHIVE_NOT_AUTHORIZED`.
- [ ] Test with real local D1 and a Drive protocol fixture: concurrent starts, lost create response, lost bind response, failed bind retry without upload, source change, permission failure, revoked grant, destination or account change before bind, a lost container before upload, a lost Workflow, a Workflow that completes without a result, first-publication visibility, and a hidden song staying hidden.
- [ ] Test these races, each asserting the exact Drive writes:
    - The URL changes before confirmation, and during packaging: no write, and the newer URL stays.
    - The destination or root changes after packaging: **zero** Drive writes, also when the same destination is selected again under a new root.
    - A song that is public through a manual link is hidden during its first job: it stays hidden. Test separately from republishing a hidden song.
    - A create succeeds, its bind fails, and the backup changes: one file, one create, one update, and the new bytes.
    - The reserved ID holds unexpected bytes: the job fails without writing.
    - A republish whose guard no longer matches is not marked `PUBLISHED`.
    - Packaging is slow or the token is nearly expired: the token is refreshed first, and no write happens after the deadline.

## Task 5 — Catalog without R2 assets

Files: API `schema/simfile.ts` and its tests, web preview and editor entry points, generated clients.

- [ ] Make `fileSizeBytes` and `fileEncoding` nullable, using the non-throwing chart lookup. Replace the tests that expect an error.
- [ ] Check that public lists include Drive-only songs, and that play, preview and editor controls stay absent. Gate the Preview button on `/app/chart/[id]` with `isPreviewable`.
- [ ] Test that `/preview/[id]` shows its error state, and that the editor server load returns 404 when `set.def` is missing. Leave the development-only editor fallback unchanged.
- [ ] Test list and detail queries that select `fileUrl`, `fileSizeBytes` and `fileEncoding` for a Drive-only song and a metadata-only draft.

## Task 6 — Desktop Save and Publish

Files: native `api.rs`, `api_contracts.rs`, `simfile.rs`, `lib.rs`, `graphql/drive-backup/`; renderer `services/{desktopHost,songDetailsActions}.ts`, `components/{SongDetails,Settings}.svelte`, new `components/SimfilePublicationPanel.svelte`, locales.

- [ ] Add typed `publish_simfile` and `simfile_publication` commands.
- [ ] Make Save metadata-only through `createLinkedDraft` or the catalog-only create command. Remove preview uploads. Omit `isPublished`, and omit `downloadUrl` when an archive is bound.
- [ ] Add the panel: Drive-backup notice, Publish or Republish, preparing, uploading, published, hidden, failed with Retry and affected files, changed target, archive choice, and links to setup. Status changes use an `aria-live` region, and all controls work by keyboard.
- [ ] Add a separate visibility control that explains that the Drive link stays public.
- [ ] Poll only while the selected song's job is active. Ignore results after an account, workspace or song change.
- [ ] Test save-then-publish order, failed save, visibility-only change on a published song, every panel state, reload during a job, and stale results. Add English and Japanese strings.

## Task 7 — Remove the old publisher and song export

- [ ] Delete `src-tauri/src/google_drive/`, its tests and commands, and its hooks in `lib.rs`, `auth.rs` and `e2e.rs`. Reduce `build.rs` to `tauri_build::build()`.
- [ ] Add `legacy_drive_cleanup.rs` for the old keychain entry, two JSON files and the `google-drive-uploads` cache folder. Test that missing items succeed, that keychain errors do not block sign-in, and that links are not followed. E2E builds use a no-op keychain deleter.
- [ ] Keep `keyring`; remove the `google-drive` feature and every crate left without a consumer. Check whether the direct `security-framework` pin is still needed.
- [ ] Remove Drive build variables, validation and stubs from package scripts, `desktop-build-deploy.yml` and `tauri-rust-ci.yml`.
- [ ] Delete the renderer Drive service, store, settings and upload-status files, and their translations.
- [ ] Delete song ZIP export: `SongDetails` and palette controls, `exportService`, `settingsStore`, native export and default-downloads commands, host wrappers and E2E helpers. Keep extension and charset code that parsing still uses.
- [ ] Remove both `updateSimfileDriveFile*` mutations, their queries, web wrapper and tests.
- [ ] Replace the native upload spec and crash-recovery script with the new publish spec. Search for leftover names and unused exports.
- [ ] Update the runbook, and `CLAUDE.md` where it describes the removed parts.

## E2E acceptance criteria (MCP)

An agent runs every check through MCP tools and attaches sanitized evidence to the implementation PR. Desktop checks use one platform. There are no human sign-off steps.

**Environments**

- _Deterministic:_ desktop app, local API with D1, the real Workflow and container, and a Drive protocol fixture. Seed an encrypted token that is valid for several hours, so that no Google request is made. Docker is required.
- _Live:_ deployed pre-production API, Workflow and container with the isolated Google account. If it is unavailable, report the live checks as **blocked**, never as passed.

### Backend, deterministic

- [ ] **Content:** publish a nested multi-chart song whose local files differ from Drive. The ZIP has the Drive bytes, paths and names, and the web importer opens it.
- [ ] **Filtering:** hidden files, DAW projects, an old ZIP and an unreferenced shortcut are absent. Duplicate names and a missing reference fail, and the desktop still lists the affected files after it is reopened.
- [ ] **Catalog mismatch:** changed chart names or metadata fail, and chart IDs and scores are unchanged.
- [ ] **Durability:** close the desktop during upload. The job completes, and the reopened app shows Published.
- [ ] **Republish:** change a Drive file and republish. The file ID and link stay the same, and the content is new.
- [ ] **Recovery:** drop the response after the first create, and after the bind. One archive exists, and the job succeeds.
- [ ] **Bind retry:** fail the bind, then retry. The fixture records no second upload.
- [ ] **Failure safety:** a permission failure and a source change during packaging leave the previous archive, link and visibility unchanged. An unrelated external URL survives a failure.
- [ ] **Adoption:** a manual Drive ZIP needs an explicit choice. The authorized file is replaced under the same ID. If another client changes the link first, neither ZIP is modified.
- [ ] **Concurrency:** a second publish, a relink and a delete are refused while a job is active. A destination change after packaging fails the job with zero Drive writes.
- [ ] **Isolation:** R2 objects and inventory are unchanged by publishing. Another user cannot start or read a publication.
- [ ] **Visibility:** hiding a song during its first publication keeps it hidden after the job succeeds.
- [ ] **Save:** saving metadata and changing visibility on a published song start no job and upload nothing.

### Backend, live Google

- [ ] Incremental consent keeps readonly access and offline refresh. A forced refresh keeps the encrypted refresh token.
- [ ] Picker saves a valid destination. The same folder as the root, an ancestor, a descendant, a private folder, a trashed folder and a wrong account are rejected.
- [ ] Publishing creates a ZIP that a signed-out browser can open from the stored link, while the source folder stays private.
- [ ] A container request longer than `sleepAfter` completes on Cloudflare.
- [ ] A legacy ZIP cannot be updated before Picker authorizes it, and can be afterwards.
- [ ] After access is revoked, publishing asks for reconnection, and Retry then succeeds.
- [ ] Database, log, Workflow and browser-storage checks find no plaintext token.

### UI, by screenshot

The ticket has no mock-up. Capture the current screens first, then compare at the same theme and window size. An agent inspects each image for clipping, overlap, contrast and wrong labels.

- [ ] Desktop: draft, ready to publish, preparing, uploading, published, hidden, failed with Retry, archive choice, and Settings.
- [ ] Desktop: local-folder upload and song ZIP export are gone from Song Details, Settings and the command palette.
- [ ] Web: account page before consent, with permission missing, and with a destination saved.
- [ ] Web: a public Drive-only row has a working download link and no preview, play or editor link. A direct preview visit shows its error state. The owner chart page has no Preview button.
- [ ] Workspace ZIP import and export, MIDI and MusicXML export still work.

### Repository checks

- [ ] Tests, checks and lint for the API, web, common and desktop packages, including `lint:codegen` and `migrations:check`.
- [ ] `cargo test`, `cargo fmt --check` and `cargo clippy`, with regenerated native types unchanged.
- [ ] Container smoke test, Wrangler dry-run for both environments, web Playwright, desktop E2E and required CI.

## Rollout notes

- Deploy the API, with its migration, before the web app and desktop release.
- Older desktop versions lose native publishing when the removed mutation is deployed. No compatibility path is added.
- Production publishing stays off until Google approves the restricted scope. That approval is outside this PR.
- List the nullable `DtxFile` fields and removed mutations as breaking API changes in the PR description.
