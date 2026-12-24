# HPA-1046 — Publish Drive-backed song ZIPs from the cloud

[Linear HPA-1046](https://linear.app/cwchanap/issue/HPA-1046/dtxweb-publish-drive-backed-song-zips-from-the-cloud) · [Implementation plan](../plans/2026-12-21-hpa-1046-cloud-drive-zip-publisher.md) · Builds on [HPA-1191](2026-12-10-hpa-1191-drive-backup-linkage-design.md). Baseline `fd204db0`.

## Problem

Publishing a song today zips the local folder in Rust and uploads it with a second, desktop-only Google grant. It stops when the app closes, only includes top-level files, and is coupled to Save. HPA-1191 already gives the API an owner-scoped, encrypted Drive grant and a link from each song to its private backup folder, so the server can do this work.

## Goal and scope

"Publish to Google Drive" starts a durable cloud job. It packages the linked backup folder, uploads the ZIP to a public share folder, and writes the public link to `simfiles.download_url`. It continues after the desktop closes and writes nothing to R2.

In scope:

- Publishing consent, public destination setup and legacy-archive authorization on the web account page.
- One Workflow, one small container and one job table for packaging, upload and binding.
- Separate Save and Publish actions in the desktop app, with progress, failure and retry.
- Drive-only songs that work in the public catalog without R2 assets.
- Removal of the native Drive publisher and of manual song ZIP export.

### Non-goals

- Cloud editing, writing to the backup, sync or conflict resolution, archive history, a general job framework, and migration or deletion of existing R2 content.
- A sync monitor or checksum gate. The UI says that only the current Drive backup is published.
- Shared-drive destinations, cancelling a job, scheduled retries, push progress and upload-byte percentages.
- Bulk migration of legacy ZIP links. Adoption is explicit and per song.
- Compatibility shims for the removed native commands, mutations or settings.
- Revoking Google grants or changing the production OAuth configuration.

## Architecture

```text
Desktop ── publishSimfile ──> API Worker ── insert job row, start ──> PublishDriveZipWorkflow
   └──── simfilePublication (poll) ──> D1 <── status ────────────────────┤
                                                                         ├─ Drive: list, validate, verify
                                                                         └─ DriveZipPublisherContainer
                                                                            download → ZIP on disk → upload
```

The Worker owns identity, validation, the manifest and the database. The container only moves bytes: it gets a validated file list and a short-lived access token, and never sees D1, the refresh token or song metadata beyond the archive name.

| Module (`packages/dtx-api`)                 | Responsibility                                                      |
| ------------------------------------------- | ------------------------------------------------------------------- |
| `src/auth/driveToken.ts`                    | One allowed-scope policy, plus "publishing allowed" on a grant      |
| `src/services/driveBackup.ts`               | Existing Drive reads, plus recursive file listing and public checks |
| `src/services/songManifest.ts` (new, pure)  | Filter, path safety, reference checks, catalog match, fingerprint   |
| `src/services/drivePublication.ts` (new)    | Job steps, called by the Workflow with injectable dependencies      |
| `src/schema/drivePublication.ts` (new)      | Owner-only GraphQL operations                                       |
| `src/workflows/publishDriveZip.ts` (new)    | Step order, retries and terminal failure only                       |
| `src/containers/driveZipPublisher.ts` (new) | Container class with Internet access                                |
| `container/drive-zip-publisher/` (new)      | `/package` and `/upload` HTTP server                                |

HPA-1044 can reuse `songManifest.ts` and the recursive listing. Nothing else is generalized for it.

## Google authorization

### Scopes

`drive.file` is rejected today in four places: the stored-scope check in `runWithDriveToken`, the returned-scope check in `attemptDirectRefresh`, `getAccountFields` in `auth/options.ts`, and `driveConsentGateResponse` in `index.ts`. All four move to one exported allowed set, `{drive.readonly, drive.file}`. Any other Drive scope is still rejected.

The app sets `includeGrantedScopes: false`, so enabling publishing must request **both** scopes in one consent with `prompt=consent` and offline access. Otherwise it would replace the backup grant. Reconnect requests both whenever `drive.file` is already stored or a destination is configured. The consent gate accepts exactly readonly, or readonly plus file. The existing consent flag covers both; there is no second flag.

The consent callback returns to the same account page with `authorizeArchive` kept in the URL, so a link opened before consent still reaches the Picker. Grants in Testing mode expire weekly, so this is a normal path.

People can deselect individual scopes on Google's consent screen, so the stored scope is checked after the callback. A missing `drive.file` shows "publishing permission needed" and leaves backup linking usable. Expired or revoked grants, including the seven-day expiry in Testing mode, show Reconnect and then Retry.

### Picker

`drive.file` is granted per file. The account page uses Google Picker to select the destination folder, and an existing ZIP when that ZIP needs authorization. Picker requires an OAuth token in the browser, so an owner-only `createDrivePickerToken(accountId)` mutation returns a short-lived access token for the selected account:

- It accepts cookie sessions only: any request with an `Authorization` header is rejected in the resolver. `index.ts` sets `Cache-Control: no-store` on every `/graphql` response, so no per-resolver header support is needed.
- It requires both scopes to be stored for that owned account.
- The page keeps the token in a local variable for one Picker session. It is never logged or stored, and no refresh token is ever returned.

This token can also read Drive, because it carries both scopes. That exposure is limited to the authenticated setup page. A browser-side Google token client would avoid it, but could silently select a different account.

Picker needs a browser API key and the Cloud project number, as `PUBLIC_GOOGLE_PICKER_API_KEY` and `PUBLIC_GOOGLE_CLOUD_PROJECT_NUMBER` in the web configuration. Both are public values, restricted in the Google console by origin and API.

**Authorization is proven, not inferred.** `isAppAuthorized` must be true on the selected folder or ZIP; `canEdit` or ownership is not enough. Google does not document whether picking a folder allows an app to create files in it, or grants access to its existing children. The plan therefore starts with a live check. The design assumes that creation works and that children are _not_ authorized.

### Destination

`drive_backup_settings` gains a nullable `publish_folder_id`. `setDrivePublishFolder(accountId, folderId)` saves it only when the folder:

1. is a readable, untrashed folder on the configured account, app-authorized, with `canAddChildren`;
2. has an `anyone` permission with role reader, commenter or writer and no `view` value (the native `Permission::is_public` rule, paginated);
3. is not the backup root, an ancestor of it, or a descendant of it.

Changing the backup account or root clears `publish_folder_id` in the same statement, so a stale destination can never be used with a new source. The native app's old destination is not imported; the user picks a folder once. The app never changes permissions.

## Publication state

One new table holds the latest publication of each song. It is the job state, the lock and the retry memory.

`drive_publications`

| Column                                                                                        | Purpose                                                                                      |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `simfile_id` PK, FK                                                                           | One row, so at most one active job per song                                                  |
| `job_id`, `user_id`                                                                           | Workflow instance ID and owner                                                               |
| `status`                                                                                      | `PREPARING`, `UPLOADING`, `PUBLISHED`, `FAILED`                                              |
| `google_account_row_id`, `backup_root_folder_id`, `source_folder_id`, `destination_folder_id` | Snapshot checked before upload and at bind                                                   |
| `previous_drive_file_id`, `previous_download_url`                                             | Target the owner approved, compared null-safely before upload and at bind                    |
| `archive_file_id`                                                                             | Existing archive, or an ID reserved before the first create                                  |
| `source_fingerprint`, `pending_md5`, `archive_md5`                                            | Fingerprint and digest of the latest upload attempt, and digest of the last confirmed upload |
| `make_visible`                                                                                | Show the song when a first publication commits                                               |
| `published_at`, `error_code`, `error_paths`, `created_at`, `updated_at`                       | Result, safe error details and staleness                                                     |

Starting a job is one conditional upsert that succeeds only if no row exists or the row is `PUBLISHED` or `FAILED`. A concurrent request changes nothing and returns `CONFLICT`. If the Workflow cannot be created, the row becomes `FAILED`.

If a Workflow ends without recording a result, the row would stay active. Reading the status of an active row that has not changed for two minutes therefore checks the Workflow instance. An errored, terminated, complete or missing instance marks the row `FAILED` with `JOB_LOST`. That update applies only while the same `job_id` is still active, so it cannot overwrite a result that has just been committed. The same helper runs before a new publish, relink or delete is refused. No scheduler is needed.

`linkBackupFolder` with replacement and `unlinkBackupFolder` carry a "no active publication" condition in their write and return `CONFLICT`. Account, root and destination changes are allowed; the job detects them before upload and again at bind, and fails.

`deleteSimfile` needs more care, because today it deletes R2 objects before the database rows. The new order is: check for an active publication, list the R2 keys, run the guarded D1 batch, then delete the R2 objects. A refused delete therefore changes nothing. The guard is on **every** `DELETE` in the batch, since guarding only the last one would still remove charts and scores. The batch also deletes the `drive_publications` row explicitly, because D1 cascade behaviour is not relied on here. Failed R2 deletions are still reported as a partial deletion.

## Publish job

Workflow input is `{ jobId, simfileId, userId }`. Step results are small status values, and a failed step also returns the safe paths its failure names, which are recorded as `error_paths`. Tokens and upload session URIs are never step inputs or outputs.

1. **Prepare.** Revalidate the owner, source ancestry, account, grant, destination and archive. Read SET.def and chart files in the Worker, one at a time, limited to 5 MiB each and 32 MiB in total. Build the manifest and its fingerprint.
2. **Inspect the archive.** Compare any existing archive with the digests on the row, as described under "Retrying a first archive". If it already holds this source, go to step 6. This covers a lost create response and a failed bind.
3. **Package.** The container downloads each file, verifies its MD5 and size, and writes the ZIP to its disk. It returns the ZIP's MD5 and size.
4. **Recheck.** The Worker lists the source again. A changed fingerprint fails with `SOURCE_CHANGED` before any archive is touched. This detects changes, but is not an atomic Drive snapshot.
5. **Upload.** Run the pre-upload check below, save the fingerprint and pending MD5, set `UPLOADING`, then run a resumable upload. Record the confirmed MD5 when it succeeds.
6. **Verify and bind.** Repeat the pre-upload check except its destination folder check, verify the archive's MD5, ZIP type, trash state and public reader permission, then commit.

Steps 1 to 5 run inside **one** Workflow step, and verify and bind is the second. A completed Workflow step is never run again, so a separate upload step could not rebuild a ZIP lost with its container. A retry of the first step starts again from Prepare, and the archive inspection prevents a second upload. The bind step retries alone, so a D1 failure never repeats an upload.

**Pre-upload check.** Uploading in place cannot be undone by a refused bind, so everything is checked against current state first: the job is still active, the song has the approved archive ID and URL, the settings still match the account, root and destination snapshot, the grant is current, the source is still inside the root, the destination folder still passes the publish-folder check, and the archive is in the destination folder. A mismatch fails the job with no Drive write. It reuses the settings and credential predicates in `db/queries.ts`. A change made while bytes are uploading can only be caught at bind; that short window remains. A destination folder moved in that window is not caught at bind; the next publish reports it.

Each step has three attempts and a 30-minute limit. The first step sets one absolute deadline, 25 minutes after the attempt starts, and passes it to both container calls. It covers queueing, packaging and upload, and the container aborts all work when it passes, so a timed-out attempt cannot overlap its retry. Known permanent errors are non-retryable. A final step records `FAILED`.

### First archive, republish and adoption

- **First archive:** reserve an ID with `files.generateIds`, save it on the row, then create with that ID. A later job reuses an unbound reserved ID, unless the destination changed or the owner's link names that file. Only `REPLACE_LINKED` may write a manually linked ZIP.
- **Retrying a first archive:** after a timeout, a `409` or an earlier failed job, inspect that exact ID. If it is absent, create it. If it is in the expected folder and its MD5 equals `pending_md5` or `archive_md5`, it is our upload: bind it when the source is unchanged, or update the same file when the source has changed. Before `pending_md5` is replaced, a matching value is copied to `archive_md5`, so the evidence is never lost. Any other content or folder fails without writing.
- **Republish:** update the bound `google_drive_file_id` in place, so its link is stable. Drive replaces the content only when the upload completes. The archive must be app-authorized, public and in the configured destination. If it is elsewhere, `ARCHIVE_OUTSIDE_DESTINATION` asks the owner to select its folder again or move the ZIP.
- **Manual Drive ZIP link without a file ID:** publishing returns `ARCHIVE_CHOICE_REQUIRED`. The user chooses to replace that ZIP or create a new one. Replacing requires that exact file to be an app-authorized ZIP in the destination folder. Files are never matched by title.
- **Approved target:** every publish request carries the `downloadUrl` that the user was shown. If the stored URL differs, the job does not start and returns `TARGET_CHANGED`, so another device's newer link is never replaced unseen.
- **Any other URL:** it stays in place until the new archive is ready.
- **Archive not authorized for this app (bound or linked):** `ARCHIVE_NOT_AUTHORIZED` links to the account page, where Picker shows only that file. The page reads the file ID from `simfilePublication.archiveFileId`, which the server sets only for this error, so a manual ZIP link can be authorized before any bind. The URL carries the song ID only.
- **New ZIP after a gone archive:** a bound song whose ZIP is gone (`ARCHIVE_GONE`) may publish a new ZIP with `CREATE_NEW`. The bind moves the song to that file, so its download link changes. Only this explicit choice changes a bound song's link; without `ARCHIVE_GONE`, `CREATE_NEW` is ignored and the bound ZIP is updated in place.
- **Start after `ARCHIVE_CONFLICT`:** the next start the owner makes (Publish or Retry) never reuses the reserved ID. An unbound song gets a new ID unless it has a manual ZIP link, where the owner chooses again; a bound song returns to its bound ZIP. The conflicting reserved file is never written.

### Final bind

One D1 batch commits the result. The first statement marks the row `PUBLISHED`, and only if every condition holds: the same active `job_id`, owner, source folder, approved archive ID and URL, and current settings and grant. The second updates `simfiles`, and only if the first one just matched, using this attempt's `published_at` value. Checking for the archive ID on the song would not be enough, because a republish already has it.

The song update sets only `google_drive_file_id`, `download_url`, `updated_at` and, when `make_visible` is true, `is_published = 1`. If the row is already `PUBLISHED` for this job, a repeated bind succeeds without writing. If neither applies, the job fails.

`make_visible` is true when the song has no bound archive and no `published_at`. Republishing therefore never reveals a hidden song. If the owner explicitly hides the song while a job is active, `updateSimfile` clears `make_visible` in the same D1 batch, so publishing does not show it again.

A legacy draft that already has a native-uploaded archive also stays hidden; its result says "Archive updated. This chart is hidden." next to the visibility control.

## Song manifest

The listing recurses through real folders with full pagination, and fails if a page limit is reached. A pure function turns it into the archive manifest.

- **Include** the extensions in native `VALID_DTX_FILE_EXTENSIONS`, moved to this module. Also include `.avi .mp4 .m4v .mpg .mpeg .wmv .webm` files that a chart references.
- **Exclude** hidden names and folders, system files, ZIPs, DAW projects and everything else. Shortcuts are never followed.
- **Reject** absolute paths, `.` or `..` segments, separators or control characters inside a Drive name, and paths that collide after NFC normalization and case folding. Drive allows duplicate names, so this is a real case.
- **Decode** with one small `decodeChartText` helper added to `@dtx/common/encoding`: strict `decodeArrayBufferWithBomDetection`, then Shift_JIS if that rejects the bytes. The existing function alone cannot read Shift_JIS, which many charts use. This is deliberately stricter than the native decoder, which can accept the wrong encoding and garble file names.
- **Check references** from SET.def files, `#WAV`, `#BMP`, `#AVI`, preview, image and background directives, honouring `#PATH_WAV`. A pure reference parser is extracted from `DTXFile` into `@dtx/common/encoding` and used by both, so directive and path rules are not duplicated. Match the exact path first, then a unique NFC and case-insensitive path. All missing or unsupported references are reported together.
- **Read every SET.def file entry.** `parseSetDefDocumentLevels` keeps only the last entry for a repeated level and drops entries without a label, so it is used for catalog matching only. A new `listSetDefFileReferences` in the same module returns every `#LnFILE` value for reference checks.
- **Match the catalog.** Chart file names, passed through `sanitizeFilename`, must equal the basenames in `dtxFiles.r2Key`; labels and levels must match too. Rows without a key match by unique label and level. A stored label containing U+FFFD was garbled by the native decoder, so it is matched by file name and level only. A mismatch is `CATALOG_MISMATCH`, and no chart or score row is changed.
- **Fingerprint** is a SHA-256 over sorted path, file ID, version, MD5 and size.

The ZIP keeps nested paths, original names and original bytes, with entries at the archive root. This is the layout the current ZIP import reads.

Treating every declared reference as required follows the ticket literally. Charts sometimes declare sounds they never play, so such a song must be cleaned up before it can be published.

## Container

`DriveZipPublisherContainer` uses the existing Bun image pattern, port 8080, `enableInternet = true`, and instance type `basic` (1 GiB memory, 4 GB disk). Jobs use two fixed container names, chosen by `simfileId % 2`, with two instances at most. Names per job would let idle containers block new jobs. Each container runs one operation at a time. The BGM transcoder keeps `enableInternet = false`.

- `POST /package` streams files one at a time from Drive into a ZIP on disk with `@zip.js/zip.js`, which is maintained and supports streaming, Zip64 and UTF-8 names. No complete file or archive is held in memory.
- `POST /upload` streams the ZIP through one resumable session in chunks that are multiples of 256 KiB. After an interruption it queries the session and continues. The session URI stays in memory.
- Limits are 2,000 files and 1 GiB of source data, checked from the listing and again while streaming.
- Each attempt has its own work directory. The Worker requests its deletion in a `finally` block; a container restart removes anything left.
- Hosts are fixed to the Google API. Only local and E2E configuration can point to the Drive fixture.
- Errors are codes and safe relative paths. The Worker stores at most 20 paths of 200 characters each, plus the total count, without control characters. Workflow errors contain only the code. Tokens, session URIs and Google response bodies are never logged.

A token is resolved before each container call. The existing accessor reuses a token until five seconds before it expires, so it gains a minimum-lifetime option. The job asks for the time left until its deadline plus a margin, and the accessor refreshes through its existing path when needed.

## GraphQL contract

| Operation                                                 | Notes                                                                                                                                                                  |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `driveBackupStatus`                                       | Adds `hasDriveFileScope`, `publishFolderId`, `publishFolderName` and `publishStatus`                                                                                   |
| `createDrivePickerToken(accountId)`                       | Cookie session only                                                                                                                                                    |
| `setDrivePublishFolder(accountId, folderId)`              | Returns the updated status                                                                                                                                             |
| `publishSimfile(id, expectedDownloadUrl, archive)`        | `expectedDownloadUrl` is required but may be null. `archive` is optional: `CREATE_NEW` or `REPLACE_LINKED`                                                             |
| `simfilePublication(id)`                                  | `status`, `errorCode`, `errorPaths`, `errorPathCount`, `publishedAt`, `archiveFileId` (owner-only; set only for `ARCHIVE_NOT_AUTHORIZED`), `canPublish`, `isRepublish` |
| `createLinkedDraft`                                       | Adds optional `publishDate`, `downloadUrl` and `videoPreviewUrl`, validated as in `updateSimfile`                                                                      |
| `DtxFile.fileSizeBytes`, `DtxFile.fileEncoding`           | Become nullable                                                                                                                                                        |
| `updateSimfileDriveFile`, `updateSimfileDriveFileGuarded` | Removed; only the job binds archives                                                                                                                                   |

All new operations are owner-only and closed to public projections. `errorCode` is an enum that lists only the codes a job stores, and clients translate it.

The nullable fields and removed mutations are breaking changes for external API consumers. The PR description and release notes must say so.

## Desktop

`SongDetails` gets a `SimfilePublicationPanel` and loses all native Drive upload state.

- **Save** creates or updates metadata only. New songs with a chosen backup folder use `createLinkedDraft`. Songs without one still use the catalog-only create command, and cannot publish until linked. Creation never uploads previews and is always unpublished. Updates omit `isPublished`, and omit `downloadUrl` when an archive is bound, so a stale form cannot undo a publication.
- **Visibility** is a separate, explicit control. Hiding a song does not revoke its Drive link, and the UI says so.
- **Publish / Republish** saves pending edits first, then calls `publishSimfile` with the URL from the saved record that the user sees. A failed save stops there. The panel states: "Publishes the current Google Drive backup. Local changes that have not synced are not included."
- **Progress** is read by polling `simfilePublication` every three seconds while the selected song's job is active, and once on selection. Closing the app needs no handling. Results are applied only to the same owner, workspace and song.
- Setup, permission and archive-authorization errors open the account page. Other failures offer Retry, and list the affected files when the job reports them.

Two typed native commands, `publish_simfile` and `simfile_publication`, follow the existing Drive-backup IPC pattern.

## Web

The account page adds an "Archive publishing" section after backup setup: enable publishing, choose the public folder, and authorize an existing ZIP.

Catalog controls already depend on `hasUploadedFiles`, so a Drive-only song shows its external download link and no preview or editor link. The owner page `/app/chart/[id]` shows its Preview button for any published song, so it changes to the shared `isPreviewable` check.

Direct visits to `/preview/[id]` show the existing error state, and `getPreviewSimfile` already drops levels without a file URL. `/editor/[id]` already returns 404 in production when `set.def` is missing. Its development-only fallback, a toast and a new chart, stays as it is.

## Removals

- `src-tauri/src/google_drive/`, its tests, commands, state, build configuration, feature flag, environment variables, CI steps, crash-recovery harness and unused crates.
- `googleDriveService`, `googleDriveStore`, `GoogleDriveSettings`, `GoogleDriveUploadStatus` and their translations.
- Manual song ZIP export: UI, palette entry, `exportService`, `export_song_to_zip`, `settingsStore`, its directory setting and the default-downloads command. Settings then contains only the link to web Drive setup.
- Preview uploads during native song creation.

Browser workspace ZIP import and export, DTX, MIDI and MusicXML exports, and R2 asset downloads stay.

Old native credentials are deleted locally by a small `legacy_drive_cleanup` module. It runs for the signed-in user and removes the keychain entry, `google-drive-settings.json`, `google-drive-pending-bindings.json` and the `google-drive-uploads` cache folder, without following links. Missing items count as success. Other errors are logged without values and never block sign-in, and Google is never contacted. E2E builds skip the keychain call, which can open a dialog or hang in CI. This module is the only remaining use of `keyring`.

## Trade-offs

| Decision                                    | Reason                                                         | Cost                                                |
| ------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------- |
| One latest-state row, no history            | It provides the lock, progress and retry memory in one place   | Previous errors are overwritten                     |
| Container for ZIP work                      | Worker memory cannot hold archives; the pattern already exists | A second image to build and deploy                  |
| Polling                                     | Survives restarts with no new transport                        | Status can be three seconds late                    |
| Clear destination on root or account change | Removes a class of stale-destination errors                    | The user picks the folder again                     |
| No R2 staging                               | Required by the ticket, and avoids cleanup                     | A failed upload repeats packaging                   |
| 1 GiB source limit                          | Fits the smallest suitable instance                            | Larger songs fail clearly until the limit is raised |

## Risks

- **Folder grant behaviour is undocumented.** Task 0 of the plan proves it first. If creation in a picked folder fails, implementation stops and the destination design returns for a decision.
- **Production rollout** still depends on Google's restricted-scope verification, as in HPA-1191. Live acceptance uses the isolated pre-production account and is reported as blocked if that is unavailable.
- **Long container requests** could meet the inactivity timeout. Only a real Cloudflare container enforces it, so a request longer than `sleepAfter` is tested in pre-production, not in the local smoke script.
- **Size.** This is a large PR, mostly deletions. The ticket requires one PR, so the plan orders it into commits that each pass on their own.
