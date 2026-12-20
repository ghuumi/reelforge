# `src/lib`: shared runtime services

## Scope and boundaries

`src/lib` connects serializable editor data to browser storage, media codecs, Android
capabilities, network adapters and pure timeline/display helpers. Files in this
directory do not own a React screen or the compositor itself. Most APIs either:

- transform plain project data without I/O;
- read/write origin-local IndexedDB and browser preferences;
- load or derive media locally; or
- provide a browser/Capacitor boundary for a device operation.

The APIs are consumed by `src/state`, `src/ui` and `src/engine`. Their source-level
JSDoc/TSDoc explains each exported contract and substantial helper; this guide
describes how those contracts cooperate.

## Subsystem map

| Subsystem | Files | Primary responsibility |
| --- | --- | --- |
| Timeline domain helpers | `editor/defaults.ts`, `editor/layout.ts`, `editor/clip.ts` | Construct projects/items and apply timing, lane, trim, split, crop and clip-range rules |
| Persistence | `db.ts`, `backup/backup.ts`, `backup/backupStore.ts`, `backup/backupReminder.ts`, `backup/autoBackupSettings.ts`, `backup/autoBackupRetention.ts`, `backup/backupActivity.ts`, `backup/autoBackup.ts`, `build.ts` | IndexedDB schema, portable backup container and merge restore, live preference adapter, update reminders, and foreground scheduled backups with bounded retention |
| Cloud storage | `cloud/storage/cloudStorage.ts`, `cloud/transfers/cloudBrowse.ts`, `cloud/transfers/cloudTransfer.ts`, `cloud/authentication/azureIdentity.ts` | Connect an Azure container through Android Microsoft sign-in or a limited SAS, manage opt-in storage lifetime, upload block blobs, list the container as folders and files, download with progress and prepare a selection for saving or a new project, all with cancellation |
| Media | `media.ts`, `library/library.ts` | Probe/import bytes, cache decoded resources, generate thumbnails/waveforms, capture frames and expose saved clips as project assets |
| Text/appearance | `editor/text.ts`, `effects/filters.ts`, `effects/color.ts`, `effects/background.ts` | Shared typography rasterization, presets/effects, WCAG color math and background-removal migration |
| Device/browser glue | `platform/device.ts`, `platform/native.ts`, `platform/backgroundDownload.ts`, `platform/haptics.ts`, `navigation/overlay.ts`, `navigation/back.ts` | File/share/filesystem, keyboard and wake-lock behavior, Capacitor networking, Android background downloads, tactile feedback and modal history |
| External media adapters | `youtube.ts`, `navigation/route.ts` | Parse/extract YouTube results (TikTok/Instagram and YouTube downloading are in `src/experimental`, only in Reelly? Experimental), and expose hash routes (home, Studio, editor, camera, cloud files, and the Newsroom, which only Reelly? Experimental has) |
| General utilities | `shared/util.ts`, `shared/abort.ts`, `shared/bytes.ts`, `shared/errors.ts`, `shared/format.ts` | IDs, math/easing, clocks, formatting, platform detection, local saves and safe names; plus the one shared way to cancel, encode bytes, read an error message and format percents and plurals |

## File and public-API index

### Project construction and timeline behavior

- **`editor/defaults.ts`** — `DEFAULT_ADJUST`, `DEFAULT_TEXT_STYLE`, `defaultProjectName`,
  `defaultVisual`, `newProject`, `videoItem`, `imageItem`, `colorItem`, `textItem`,
  `audioItem`, `aspectFor`. Factories create independent nested objects and
  stable client IDs; they do not persist the project.
- **`editor/layout.ts`** — `MIN_DUR`, `FREE_TRACKS`, `ALL_TRACKS`, `itemEnd`,
  `clonePlain`, `canvasSize`, `transitionOverlap`, `layoutMain`,
  `compactLanes`, `normalize`, `mainEnd`, `projectDuration`, `allItems`,
  `findItem`, `maxDuration`, `sourceTime`, `laneFree`, `pickLane`, `laneCount`,
  `ActiveMain`/`activeMain`, `mainIndexAt`, `mainInsertIndex`, `snapPoints`,
  `KeyValues`/`sampleKeyframes`, `splitItem`, `deleteItem`, `duplicateItem`,
  `moveMainItem`, `moveFreeItem`, `applyTrim`, `setSpeed`, `upsertKeyframe`.
  Editing functions mutate the supplied project, then normalize it.
- **`editor/clip.ts`** — `MIN_CLIP`, `RangeCheck`/`checkClipRange`,
  `CropRect`/`CropAspect`, `FULL_CROP`, `CROP_ASPECTS`, `aspectRatio`,
  `cropForAspect`, `moveCrop`, `resizeCrop`, `isFullCrop`, `cropPixels`,
  `parseYouTubeId`, `parseYouTubeStart`, `isDirectMediaUrl`, `looksLikeLink`,
  `KindFilter`, `FolderFilter`, `filterClips`, `uniqueName`, `clipSourceRange`,
  `timeStamp`.
  All operations are pure; network and encoding happen elsewhere.

### Local persistence and portable backups

- **`db.ts`** — `db`, `listProjects`, `getProject`, `saveProject`,
  `deleteProject`, `putMedia`, `getMedia`, `hasMedia`, `getThumbs`,
  `putThumbs`, `getPeaks`, `putPeaks`, `listClips`, `listClipIds`, `getClip`,
  `putClip`, `updateClipMeta`, `deleteClip`, `listFolders`, `putFolder`,
  `deleteFolder`, `projectMediaIds`, `gcMedia`, `storageInfo`,
  `requestPersistence`, `currentLibraryActor`, and `currentDurableBackupActor`
  (a separate identity initialized under Web Locks and verified in localStorage),
  plus `ThumbRecord`, `PeakRecord` and `ClipRecord`.
- **`backup/backupStore.ts`** — `appStore`, the production `BackupStore` bridge from
  abstract backup operations to IndexedDB and localStorage, with immediate
  application of restored theme/look preferences. Its `extras` is
  `experimental.BackupExtras`, read each time it is asked for rather than when
  the module loads, because a feature's code (the Newsroom's store) imports this
  module in turn.
- **`cloud/authentication/connectionSettings.ts`** — public setup whitelists for direct Microsoft and shared-library connections; it strips tokens and extra fields, preserves opt-in sign-in choices, and never exports shared-server trust or SAS credentials.
- **`cloud/authentication/cloudAccess.ts`** — chooses between direct Azure and the shared catalog. The legacy direct connection wins by default when present; an explicit `rf-cloud-browse-source` selection can switch to the shared library without deleting either connection.
- **`legacy/legacyExport.js`** — standalone browser-origin exporter. It reads the old `reelforge` IndexedDB without creating an absent database, writes the existing backup format, includes optional Newsroom data, reports counts through `onSummary`, and never exports SAS unless explicitly requested.
- **`legacy/legacyMovePage.js`** — standalone move page for the old origin, built into the `GhuumiRuma/ghuumiruma.github.io` site by `scripts/build-legacy-site.mjs`. It runs `legacyExport.js`, shows what the browser kept, and posts the backup to Reelly? or downloads it.
- **`legacy/legacyMove.ts`** — Reelly?'s side of that hand-off: `installLegacyMoveReceiver` (moved web origin only) accepts `reelforge-move` messages from the old origin alone, answers `ready`/`received`, and keeps the received file for `BackupSheet`, which opens it in the restore preview like a picked file. `openLegacyMovePage` opens the page with an opener link.
- **`cloud/storage/cloudStorage.ts`** — `AzureBlobConnection` discriminates Microsoft and SAS
  connections; validates container URLs, tests access with a `GET` and uploads
  cancellable block blobs. `discoverStorageTenant` reads the directory from the
  storage account's anonymous `WWW-Authenticate` challenge, so the tenant ID is
  optional. `connectMicrosoftStorage` takes `MicrosoftConnectOptions`
  (`rememberDetails`, `staySignedIn`) and keeps the sign-in on the phone only
  with `staySignedIn`; `readMicrosoftStorageSettings` returns that choice with the
  details, false for details saved before a sign-in could be kept.
  `restoreCloudConnection` brings a kept sign-in back at startup (and after a page reload),
  ignoring a restore that a connect or disconnect overtook. Uploads retry a block
  or commit that fails with a `network` or `unavailable` `CloudErrorCode` after a
  backoff, once the page is visible and online, reporting each through
  `UploadRetry`. Refusals become specific messages from Azure's error code, and
  an ended Microsoft sign-in becomes `signed-out`. Remembered setup details and
  SAS credentials are excluded from the backup settings whitelist. Browsing adds
  `CloudFolder`/`CloudFile`/`CloudEntry`/`CloudListing`, `ListOptions`,
  `DownloadOptions`/`DownloadProgress`, `canListCloudFiles`, `signedBlobUrl`,
  `containerLabel`, `parseBlobList`, `listAzureBlobs` and `downloadAzureBlob`.
  `cleanCloudFolderPath` retains slash-separated directory segments while
  sanitizing each one, so generated upload names do not flatten a caller's
  directory shape.
- **`cloud/transfers/cloudBrowse.ts`** — pure helpers behind the file explorer: `fileKind`,
  `mimeFor`, `isMedia`, `isVisual`, `displayName`, `breadcrumbs`,
  `relativeFolder`, `parentPrefix`, `filterEntries`, `sortEntries`,
  `mergeEntries`, `toggleSelected`, `selectedFiles`, `selectionSummary`,
  `saveNames`, `explainCloudError`, plus `FileKind`, `KindFilter`, `SortKey`,
  `Crumb` and `CloudProblem`. No I/O.
- **`cloud/transfers/cloudTransfer.ts`** — `downloadToDevice` saves a selection (Android:
  `Documents/ReelForge/Cloud`, never replacing an existing file; browsers: one
  download per file) and `fetchAsFiles` returns it as `File`s for a new project;
  `overallFraction`, `downloadSummary`, `TransferProgress`, `TransferOptions`,
  `DeviceDownload` and `FetchedFiles` describe progress and results.
- **`cloud/authentication/azureIdentity.ts`** — Android identity bridge. `ReelForgeIdentityPlugin`
  uses AppAuth's browser authorization-code/PKCE flow, keeps refresh tokens in
  native memory and supplies a fresh access token for verification, each upload
  block and commit. `keepMicrosoftSignIn` asks it to also keep the sign-in in a
  no-backup file, encrypted with an AES-GCM key from the Android Keystore, and
  `restoreMicrosoftSession` reads it back. A renewal rejects with `NETWORK` when
  Microsoft can't be reached or asks to try again later (a network failure, a
  gateway's non-JSON error page, `temporarily_unavailable` or `server_error`).
  Because AppAuth records an OAuth error on the `AuthState` itself, the plugin
  then puts back the copy from before the renewal. Any other refusal rejects
  with `SIGNED_OUT` and deletes a kept copy. Disconnect cancels pending sign-in and clears native
  tokens, kept or not.
- **`backup/backup.ts`** — `BACKUP_EXTENSION`, `BACKUP_MIME`, `SETTING_KEYS`,
  `BlobRef`, `BackupExtra`, `ExtraCount`, `ExtraEntry`, `ExtraGathered`,
  `ExtraFiles`, `BackupIndex`, `BackupStore`, `BackupSink`, `BlobSink`,
  `BackupProblem`/`BackupError`, `backupFileName`, `BackupOptions`,
  `BackupSummary`, `BackupEstimate`, `estimateBackup`, `writeBackup`,
  `OpenedBackup`, `openBackup`, `RestoreOptions`/`RestoreSummary`,
  `restoreBackup`.
- **`backup/backupReminder.ts`** — `LAST_BUILD_KEY`, `LAST_BACKUP_KEY`, `LAST_AUTO_BACKUP_KEY`,
  `RECENT_BACKUP_MS`, `ReminderInput`/`ReminderEnv`, `shouldRemind`,
  `readLastBackup`, `markBackedUp`, `readLastAutoBackup`, `markAutoBackedUp`, backup-change subscriptions,
  `checkReminder`, `reminderForThisLaunch`, `answerReminder`.
- **`backup/autoBackupSettings.ts`** — the versioned device-local automatic
  schedule, supported cadence and destination types, validation, storage/events,
  and the shared due-date calculation. The preference is deliberately absent
  from portable backup `SETTING_KEYS`, so restoring an archive cannot enable an
  automatic external upload on a different device.
- **`backup/backupActivity.ts`** — a manual/automatic owner for backup,
  restore and share jobs, coordinated across tabs where Web Locks are available
  and page-local otherwise.
- **`backup/autoBackup.ts`** — validates a due schedule before building a full
  `BlobSink` backup, first awaiting pending editor and Android recovery-library
  writes, saves to a package-scoped `Documents/ReelForge/Backups/<package>` folder
  on Android or uploads to three direct-Azure slots scoped by the durably persisted
  installation actor, records scheduled success independently of manual backups, and starts
  one foreground scheduler. Cross-tab Web Locks serialize work, active runs
  abort when destinations change, and recovery merge completion is checked
  separately from mirror-publication maintenance. `autoBackupRetention.ts`
  keeps three marked Android archives with collision-resistant per-run names,
  publishing them only after a temporary write completes, and uses three fixed
  atomic Azure overwrite slots, without requiring List or Delete permission.
  Legacy/unscoped Android archives and Azure slots are preserved. Before a
  device write, and again after successful publication, retention reclaims only
  exact package-owned automatic `.writing` names whose mtime is at least one
  hour old. Recent, future, or unknown-age temporary files are left alone and
  never count toward the three completed archives. Startup,
  resume, connectivity, cloud-connection and setting changes can trigger a
  check; hidden pages and unavailable destinations wait, and failures back off
  without silently retrying in a loop.
- **`build.ts`** — build-time `BUILD_ID`, falling back to `dev` for local and
  unbuilt environments. The Experimental release appends `+` and the first
  seven characters of the private downloaders' commit to the public commit.

### Media and saved clips

- **`media.ts`** — `mediaEvents`, `registerAsset`,
  `getAsset`, `loadAssets`, `getBlob`, `getObjectUrl`, `peekObjectUrl`;
  `kindOf`, `probe`, `importFiles` (returns `assets`, `errors` and `sources`, the
  index in the input of the file each asset came from, so per-file settings such
  as a take's speed survive a skipped file), `makeCanvas`, `canvasToBlob`,
  `loadVideoElement`, `seekElement`;
  `getImage`/`peekImage`; `ThumbStrip`, `getThumbStrip`, `ensureThumbs`;
  `PEAK_RATE`, `getPeaksSync`, `ensurePeaks`, `decodeWholeAudio`,
  `captureFrame`.
- **`library/library.ts`** — `clipFile`, `clipAssetId`, `importClip`. A saved clip is
  converted to a `File`, probed once if needed, and registered with the stable
  project-media ID `m_<clip id>`.

### Rendering support

- **`editor/text.ts`** — `FONTS`, `closestWeight`, `fontCss`, `fontEvents`,
  `ensureFont`, `isFontReady`, `TEXT_PRESETS`, `CAPTION_PRESETS`,
  `TextRenderOpts`,
  `renderTextCanvas`, `textCharCount`.
- **`effects/filters.ts`** — `FxParams`, `ADJUST_KEYS`, `ADJUST_DEFS`, `FilterDef`,
  `FILTERS`, `fxFromPreset`, `computeFx`. A `null` result tells the renderer
  that no effect pass is needed. `fxFromPreset` scales one preset by an amount
  and is what the live camera uses; `computeFx` adds a clip's manual adjustments
  on top of it.
- **`effects/color.ts`** — `RGB`, `HSL`, `parseHex`, `toRgb`, `toHex`, `toHsl`,
  `fromHsl`, `luminance`, `ratio`, `contrast`, `nearestLightness`. These
  routines are pure and use WCAG sRGB luminance.
- **`effects/background.ts`** — `DEFAULT_BACKGROUND_REMOVAL`, `isBackgroundRemoval`,
  `normalizeBackgroundRemoval`, `readBackgroundRemoval`,
  `writeBackgroundRemoval`, `hasBackgroundRemoval`. It keeps modern
  `backgroundRemoval` and legacy `chroma` representations in sync.

### Platform, routing and external services

- **`navigation/overlay.ts`** — `openOverlay`, `useOverlay`, `top`, `depth`, `closeTop`,
  `closeAll`, `handleEscape`, `afterClosed`; shared stack for browser Back and Escape.
  **`navigation/back.ts`** keeps `pushBack`, `useBack`, `backDepth`, `settled`,
  `afterClosing` and `whenBackStackClear` available to existing screens. Native-only
  guards are excluded from Escape depth and programmatic overlay dismissal.
- **`platform/device.ts`** — `trackKeyboard`, `primeKeyboard`, `focusOpener`, `restoreFocus`, `pickFiles`,
  `shareFile`, `canEncodeVideo`, `acquireWakeLock`, `holdWakeLock`.
- **`platform/native.ts`** — `isNative`, `nativeSystemBars`, `nativeFetch`, `nativePut`, `anyFetch`,
  `nativeNet`, `NativeNet`, `HttpRequest`, `HttpTextResponse`, `WriteOptions`, `nativeShare`, `nativeSave`, `nativeSavedFileExists`.
- **`platform/backgroundDownload.ts`** — `BackgroundDownloadPlan`,
  `BackgroundDownloadJob`, `startBackgroundDownload`,
  `listBackgroundDownloads`, `readBackgroundDownload`,
  `cancelBackgroundDownload`, `discardBackgroundDownload`. It hands resolved
  Android media URLs to the system downloader and recovers durable files later.
- **`platform/haptics.ts`** — `haptic`, using Vibration on Android and a hidden native
  switch compatibility path on iOS.
- **`navigation/route.ts`** — `Route`, `parseRoute`, `useRoute`, `openProject`, `openStudio`,
  `openStudioSource`, `takeStudioSource`, `openCamera`, `openCloud`,
  `openNewsroom`, `goHome`. Routing is hash based (`#/studio`, `#/camera`,
  `#/cloud`, `#/newsroom`, `#/p/<id>`) and uses `useSyncExternalStore`.
  `#/newsroom` is parsed in every build, but only Reelly? Experimental has a
  screen for it; elsewhere `App` shows Home.
- **`youtube.ts`** — `YtVideo`, `YouTubeError`, `canUseYouTubeApi`,
  `youTubeSession`, `searchYouTube`, `youTubeDetails`. Search and details only:
  it never fetches YouTube's player code and cannot download. Downloading
  (`downloadYouTube`, `downloadYouTubeSection`, `prepareYouTubeDownload`) is
  not in this repository: it is `youtubeDownload.ts` in the private
  `reelforge-private` repository, reached through `experimental.YouTubeDownload`,
  which is `null` outside Reelly? Experimental.
  TikTok and Instagram downloading (formerly `social.ts`) is likewise
  `socialDownload.ts` there, reached through `experimental.SocialDownload`.
- **`shared/util.ts`** — `uid`, `clamp`, `lerp`, `easeInOut`, `easeOut`, `backOut`,
  `formatTime`, `formatClock`, `parseTime`, `formatDuration`, `formatBytes`,
  `ago`, `hexToRgb`, `rgba`, `debounce`, `isIOS`, `isAndroid`,
  `isStandalone`, `nextFrame`, `sleep`, `even`, `deepClone`, `isNativeApp`,
  `downloadBlob`, `safeFileName`, `splitExtension`, `numberedName`.
- **`shared/abort.ts`** — `abortError(message = 'Cancelled')`, `throwIfAborted(signal, message?)`,
  `isAbortError(error)`. Use these instead of building `DOMException('…', 'AbortError')` or
  comparing `error.name` by hand; the name check works across realms and workers.
- **`shared/bytes.ts`** — `bytesToBase64`, `base64ToBytes` (throws on invalid input, like `atob`),
  `bytesToHex`. `bytesToBase64` fills one preallocated array instead of building a string per
  32 KiB slice, so a 3 MiB Capacitor chunk encodes in about 11 ms instead of about 210 ms.
- **`shared/errors.ts`** — `errorMessage(error, fallback?)`: an `Error`'s message, else the fallback,
  else the thrown value as text (`''` for `null`/`undefined`).
- **`shared/format.ts`** — `formatPercent(fraction)` and `plural(n, one, many?)`.

## Main data flows

### Import to timeline

```text
device picker / direct URL / native download
        |
        v
probe local bytes -> MediaAsset metadata
        |
        +----> db.putMedia(asset, blob)
        +----> media.registerAsset(asset, blob)
        +----> default item factory -> project item with mediaId
        `----> background ensureThumbs / ensurePeaks
```

`MediaAsset` remains small and serializable. Project items store its `id`, not
the blob. `loadAssets` and `getBlob` hydrate missing records from IndexedDB, and
object URLs plus decoded resources are session caches rather than durable
records.

### Editing to save

```text
UI gesture/action
    -> layout mutation (split, trim, lane, keyframe, speed)
    -> normalize(project)
    -> preview/export consume the normalized snapshot
    -> state layer debounces saveProject(project)
```

Main track items remain lane zero and are laid out sequentially; the incoming
clip's transition may overlap the outgoing clip, capped at half of each
duration. Free tracks allow independent starts, but lane selection avoids
overlap. Every split/duplicate/move/trim/speed operation ends by enforcing
these invariants.

### Media decode and derived caches

- `probe` first asks Mediabunny for tracks, duration, dimensions and WebCodecs
  capability. Timed media falls back to a browser media element; unsupported
  content rejects with an import-facing error.
- Derived decoding runs through one `enqueue` tail so thumbnail/waveform jobs do
  not compete for phone resources.
- Thumbnails are 96 px JPEG cover crops, sampled up to roughly 120 frames based
  on duration. WebCodecs `CanvasSink` is preferred; seeking a `<video>` is the
  compatibility fallback.
- Waveforms contain 50 normalized byte peaks per second. WebCodecs streaming
  decode is preferred; `decodeWholeAudio` uses `OfflineAudioContext` as a
  memory-heavier fallback.
- `captureFrame` first requests the timestamp through WebCodecs, then falls
  back to video-element seeking and a full-resolution canvas.
- Completion dispatches `mediaEvents` with the asset ID. Cache-generation
  failures are warnings rather than fatal media-import errors.

## IndexedDB schema and retention

The database is named `reelforge`, currently schema version 3.

| Store | Key | Value | Purpose |
| --- | --- | --- | --- |
| `projects` | `id` key path | `Project` | Complete serializable editor documents |
| `media` | out-of-line asset ID | `{ asset, blob }` | Original source bytes and probe metadata |
| `thumbs` | `id` key path | `ThumbRecord` | Derived JPEG strips and spacing |
| `peaks` | `id` key path | `PeakRecord` | Derived normalized waveform bytes |
| `clips` | `meta.id` key path | `ClipRecord` | Saved library file, metadata and optional poster |
| `folders` | `id` key path | `ClipFolder` | Organization scoped to Projects, Clips, Sounds, GIFs or Images |
| `libraryChanges` | `key` (`kind` + NUL + ID) | `{ kind, id, version, deleted }` | Conflict versions and deletion tombstones for Android recovery |

Version 1 created projects/media/derived stores. Version 2 added clips and
folders without removing existing records. Version 3 adds `libraryChanges`.
Version 4 assigns every folder a `scope`; one legacy global folder referenced by
several asset types is split into independent records and its references are
remapped. New folders can only be read, assigned or deleted within their own
scope.
`listClips` uses a cursor and returns metadata/posters only, avoiding transfer
of clip source blobs.

Deleting a project runs `gcMedia`. It scans all remaining saved projects through
`projectMediaIds`; media IDs that no project references (except explicit
temporary `keep` IDs) lose their `media`, `thumbs` and `peaks` records together.
Deleting a folder is different: in one transaction it removes the folder and
sets only matching project or asset `folderId` values to `null`. A same-named
folder in another tab is a different record and is unaffected.

Storage estimates and persistence permission are browser-owned and therefore
best-effort. Unsupported APIs or denied requests resolve to zero/false without
breaking the editor.

## Android recovery mirror

`library/libraryMirror.ts` is a merge-based recovery layer, not another editing
database. On Android it writes below a package-owned directory whose final
component is the Stable or Experimental Android package ID:

- `Documents/ReelForge/Library/<package>/manifest.json`, an atomically replaced canonical
  view;
- `Documents/ReelForge/Library/<package>/heads/<actor-id>.json`, one independently
  published view per Stable/Experimental install; and
- `Documents/ReelForge/Library/<package>/chunks/<sha256>.bin`, content-addressed binary
  slices of at most 3 MiB.

The manifest carries an integrity hash over all records/settings and each chunk
is checked again before IndexedDB use. Startup reconciles interrupted
`.writing`/`.previous` replacements before a manifest is parsed or a later
replacement deletes either fallback. Reads use Capacitor Filesystem's native
`offset`/`length` range API, and restored blobs are assembled through OPFS when
available so a complete multi-gigabyte library is not held in JavaScript at
once. Chunks are written in place rather than renamed into place: a torn write
fails its size or hash check and is written again. A stopped manifest rename is
recovered from `.previous` or, once Android has finished indexing it, a
complete initial `.writing` file. An
unpromotable writing-only head is ignored; a vanished enumerated canonical or
`.previous` head still makes the read incomplete.

Capacitor starts a media scan after every Documents write and doesn't wait for
it. On Android 11+, renaming a file while that scan still runs can point
MediaStore's row back at the old name. The renamed file then has no row owned by
the app, and every later open fails with `EACCES`. The app can't read, replace
or delete such a file. Recovery writes therefore wait for Android to finish
indexing a written file (`ReelForgeLibrary.indexFile`, which Android runs after
Capacitor's scan) before it is renamed or deleted. Older builds renamed files
into place without that wait, so a file Android now denies is left as it is and
its contents go under a spare name instead. Chunks become `<sha256>-1.bin` and
so on, the canonical manifest becomes `manifest-1.json` to `manifest-3.json`,
and this install's head becomes `heads/<actor-id>-1.json`. Reads include those
names. Chunk lookup checks every spare even when an earlier name is absent or
damaged. Restore and carry also resolve an inaccessible or damaged reference to
a verified same-digest spare when one exists, so equal-version manifests cannot
make a stale path win over a repaired copy.

Denied files, including an older build's shared-location manifest, heads or
single-file backup and the historical alias's files, don't stop the mirror,
and reads don't wait on them. Nor does a legacy or alias `heads` directory
Android won't list; it is retried on later syncs. A denied manifest or head in
this package's own folder may still refer to chunks no readable manifest uses,
so for 90 days after such a file is first seen, unused chunks stay. Its age
can't narrow that down: repairing a content-addressed chunk in place can give it
a newer modification time than the unreadable manifest that uses it. After 90
days cleanup resumes, because Android doesn't give such files back and keeping
everything would only pile up deleted media until the recovery copy runs out of
space. Denied legacy and alias files never hold cleanup: they refer to chunks in
their own folders, which cleanup never lists, and the single-file backup holds
its media inline. Chunks are written
before any manifest that refers to them. A denied chunk alone does not prevent
cleanup of unrelated chunks when its record is carried forward. The historical
alias and the legacy manifest and heads are read on every sync, even when a
current snapshot exists. This app never changes those folders or cleans their
chunks, so a damaged or vanished file there is reported and retried on the next
sync rather than stopping the mirror from publishing. A
single-file backup is retried until migrated, then its size and modification
time are cached to avoid repeated migration; clearing the cache retries it.
Media and clips it holds that are already present locally or in the recovery
copy are skipped before their bytes are read. Once a current snapshot exists,
a failed migration is reported and retried without stopping the mirror.
When a legacy source is denied and there are no active local records, no empty
current snapshot is published. If every canonical name is
denied, the heads alone carry the copy. Home explains denied
files only while the local library is empty: they then probably hold the only
copy, typically after a reinstall. A damaged or vanished file in this package's
own folder still keeps the mirror from publishing. A recovery record that
can't be restored, for example
because its chunk is denied, is reported and carried into the next published
copy, with any available same-digest chunk paths repaired. When no readable
copy of a chunk is left and one is denied, the denial is what gets reported.
The mirror keeps updating, and that record's chunks stay referenced.

Each project, folder, media record and clip has a logical `(clock, actor)`
version. Deletions have tombstones, including media collected after project
deletion. The mirror reads every actor head in its package directory, ignores
tombstones for restore, and adds only records whose key is absent locally.
Deletions read from the recovery copy that have no local record are carried
into each published copy without being applied locally, so an older head can't
bring a deleted record back once the head holding its deletion becomes
unreadable. A
writer's newest manifest supplies its settings first, while writer order still
determines precedence across writers. A
shared recovery file can therefore never update or delete an existing local
record, even when its hash is recomputed and its logical version is newer.
Stable and Experimental intentionally
do not read each other's current package directory: Android 11+ scoped
`Directory.Documents` does not guarantee that access. Transfer between those
apps uses folder recovery (below) or an explicit backup. The earlier package-shared manifest and single-file
`ReelForge-library.rfbackup` is migrated through bounded byte ranges. Normal
v2 reads use Capacitor Filesystem; the tiny `ReelForgeLibrary`
plugin supplies a 64-bit offset only when a legacy file is beyond the
Filesystem API's 2 GiB `Int` limit. A process-wide, debounced listener in
`main.tsx` refreshes the mirror after durable native library-change events, so
changes made while Home remains mounted are included. Version-matched media and
clip references reuse their content-addressed chunks instead of hashing every
blob after each project autosave. New chunks are planned first and written only
after the shared volume passes a free-space check that keeps 64 MiB in reserve;
`.writing` chunk files left by earlier builds are removed before each sync. A project is restored
even if one of its source media files is absent, and later records continue.
Android 7–10 defers its storage permission prompt until the user chooses the
Home recovery action, while Android 11+ does not need that permission.

`syncNativeLibrary` reports recovery and mirror publication separately:
`recoveryComplete` is false when access is required, a selected manifest/head
(including the historical package alias) is unreadable, or a record could not
be restored; `mirrorPublication` is
`not-attempted`, `not-needed`, `unchanged`, `published`, or `failed`. A
publication failure can therefore coexist with `recoveryComplete: true`.
`mirrored` remains true only when this call wrote a new snapshot; it is not a
recovery-completeness signal. To preserve the established rejection behavior,
a publication failure with no restored records rejects as
`LibraryMirrorPublicationError` (also carrying the recovery and publication
outcomes); when records were restored, the sync resolves with
the same separated status and warning. Since concurrent callers share the
same in-flight promise, this typed error is consistent for callers joining
either a recovery- or scheduler-started sync.

### Folder recovery

`library/folderRecovery.ts` reaches the recovery copies the mirror can't:
another edition's, the historical alias's, or this package's own after an
uninstall and reinstall. On Android 11+ those files are denied to
`Directory.Documents`, but the user can grant a folder tree through the Storage
Access Framework. `ReelForgeFolder.pick` opens the system folder picker at
`Documents/ReelForge`, `list` walks the granted tree (at most 20,000 entries,
8 levels deep) and `readRange` reads at most 3 MiB per call, so nothing large
crosses the bridge at once. Every folder holding a `manifest*.json` or a
`heads` directory is one source. Its manifests and heads are parsed with
`parseForeignLibraryManifest`, which checks their integrity like the mirror
does, and the newest version of each record across all sources wins. Only
records whose key is absent locally are added, through
`mergeLocalLibraryRecord`; tombstones are not applied and the recovery copies'
settings are ignored. Each chunk is checked against its digest, trying the
`-1`…`-N` spares, and blobs are assembled by `library/recoveryBlob.ts`,
through OPFS when available. A record whose chunks are missing or damaged is
counted as unavailable and the rest continue. `.rfbackup` files found in the
tree are listed, newest first, for an explicit restore. The backup sheet runs
it as **Recover from the ReelForge folder**, and Home opens the sheet straight
into it from the inaccessible-recovery notice and the empty native library.

## Backup container and restore semantics

An `.rfbackup` is a versioned, single-pass binary container:

```text
"RFBACKUP" | u32 format (little endian)
| referenced media/clip/poster blobs
| UTF-8 JSON index
| u32 index length | "RFBACKUP"
```

The index contains build/time metadata, settings, asset-scoped folders, projects,
media descriptors and clips, and optionally `extras`: a section for each feature
that keeps its own data (see below). Blob descriptors carry offsets, lengths and
MIME hints. Folder scope is additive format-1 data; legacy global folders are
split using project and clip references as they are restored. The terminal marker
allows a stopped/native write or truncated copy to be
identified as `incomplete`.

Format 1 describes the physical envelope, and the header and JSON index must
both say 1. Additive JSON fields, new portable settings, and new feature sections
do not change the envelope version. A future envelope that changes the header,
payload framing, directory location or blob-reference interpretation must use a
new format and is rejected as `newer` by this reader before any restore writes.
The required format-1 index collections must still be present with their existing
shapes; omitting or changing one is `damaged`, not an empty collection.

Important write behavior:

- `estimateBackup` and `writeBackup` first settle the same data snapshot.
- A full backup copies only source media referenced by saved projects, but
  copies the complete saved clip library, including current names, folders and
  other clip edits, whether or not a project references a clip. Scheduled
  backups are full backups. A projects-only backup copies no binary data.
- Allow-listed settings are `rf-theme`, `rf-look`, `rf-text-style`,
  `rf-studio`, `rf-export`, `rf-captions`, `rf-camera`, the cloud browsing
  choice, MagicMirror makeup presets, and sanitized Microsoft/shared-library
  public setup. Credentials, server trust, unrelated localStorage and the
  automatic-backup schedule are not copied.
- A feature that keeps its own data adds a section through a `BackupExtra` (`id`,
  `label`, `gather`, `file`, `restore`), so `backup/backup.ts` never learns what the data
  is. `store.extras` lists them, and the Newsroom is the only one so far. After the
  media and clips, each extra's `gather` returns its data, what it holds for the
  summary and the files it wants copied. The size of those files is added to
  `estimateBackup` and to the progress total, and a projects-only backup asks for
  the data without the files. Each file is then read through the extra's `file`
  and copied, and the section is written to the index under the extra's `id` as
  `{ data, counts, files }`: the feature's own JSON, what it holds for the
  summary, and refs to its files. An extra that can't be read stops the backup, as
  one that quietly left it out would look like it had worked. With no extras the
  index has no `extras` key, so a build without such a feature writes the same
  backup as ever, and the format stays 1.
- `BlobSink` retains pieces for an in-memory blob. Android writes can instead
  consume an incremental sink so progress and cancellation are available.
- Offset sizes and the closing marker are validated before restore reads any
  file slice.

`openBackup` classifies errors as `not-backup`, `incomplete`, `newer` or
`damaged`. Unknown format-1 top-level fields and unknown optional fields on valid
records are tolerated. Validation retains the original core record, and
migrations/repairs preserve its unknown fields by spreading the existing object.
Known settings still use the explicit portable allow-list, while unrelated,
credential, and device-local schedule settings are ignored without replacing a
local value. Invalid optional entries may be dropped and counted rather than
preventing valid siblings from being restored, but an
incompatible project schema version, item kind, media kind, clip kind or
unreadable blob range drops that whole entry instead of partially interpreting
or rewriting it. Schema-critical index data and required root collections must
pass validation. A section of `extras` is read the same way: one under a key that
isn't a short lowercase name (`__proto__` included), or without `data`, is
dropped and counted, and malformed counts and file refs inside it are left out.
The feature validates and version-migrates its own `data`; an incompatible
replacement of a feature's data must use a different section ID so older readers
do not interpret it.

Restore is a safe merge:

1. detect existing folders, clips and media;
2. scope legacy folders and write missing folders first;
3. add missing source files and clips;
4. hand each section whose feature this build has to that `BackupExtra.restore`,
   with a way to open its files; a section from a feature this build lacks stays
   in the file and is counted as `unsupported`;
5. save an absent project, or update a same-ID project only when the backup copy
   is newer and all media it references are present;
6. restore settings only when the local setting is absent.

Therefore repeated restoration is idempotent for existing binary records, does
not replace unrelated local data, and can be resumed after cancellation. An
extra's `restore` has to merge as well: add what is missing, never delete, and
check everything it reads, since a backup can be damaged or from another
version. Its files count toward the restore's progress, the counts it returns
become `RestoreSummary.extras`, and what it dropped is added to `dropped`.
A projects-only backup may add a project that references unavailable bytes;
the summary records it as `incomplete`. Old `ReelForge` and `Reelly?` backups
use the same accepted clip envelope; a legacy clip with no folder field is
migrated to the unfiled library rather than discarded. Existing same-ID clip
metadata and bytes are never replaced by restore, so a newer local edit wins.
Backup files are not encrypted and
contain the selected source/project data, so their filesystem/share destination
should be treated as sensitive.

The Newsroom's extra (`id` `newsroom`) puts in its shows, scripts, settings and,
in a full backup, each take with its video. A take whose story has gone (after an
undo) is left out. Its restore saves scripts, then shows, then takes, so
stopping part way never leaves a take without its story. A show or script is
saved when it isn't here or the backup's copy was touched more recently. A take
is added only when it isn't here yet and its story is; it becomes the story's
current take only if the story has no current take yet, so a story never has two,
and the backup's own current take of a story goes in first, then the newest. Of the
settings, the prompter and graphics preferences come over only when the phone
has none, and the rundown types and saved looks only for ids the phone lacks.
Which show and story were open and whether the first-run note was read are never
carried over. Once it has run, whether it finished or not, the Newsroom reloads
what is saved.

## Native, network and external adapters

`platform/native.ts` handles Capacitor networking, files and sharing.
`platform/backgroundDownload.ts` delegates long-running downloads to Android's
`DownloadManager` so they can continue after the WebView closes.

The top-level `native.ts` and `abort.ts` re-export `platform/native.ts` and
`shared/abort.ts` for the separately versioned Experimental downloaders.
`youtube.ts` uses that same `native.ts` entry so both sides share one network boundary.
Existing desktop hosts can still register through `hostNetwork.ts`, which re-exports
`platform/hostNetwork.ts` without creating a second network registry.

- `nativeFetch` translates a `Request` into `CapacitorHttp`, reproduces the
  response as a standards `Response`, honors abort checks around the native
  request and handles Capacitor's inconsistent base64/text/JSON return forms.
  It is used for external download requests, not for Reelly? persistence.
- `nativePut` sends bounded, base64-encoded file blocks with Capacitor's
  `dataType: file` mode so Azure receives binary bytes rather than UTF-8 text.
- A refused request keeps its status, headers and body through `nativeFetch`
  only when the response has a body. Android turns a refused `HEAD` into a bare
  exception, so Azure checks use `GET`. A Java exception's class name arrives as
  the rejection's `code`; `UnknownHostException` names the storage host that
  couldn't be found.
- `nativeNet` (a `NativeNet`, with `HttpRequest` and `HttpTextResponse`) supplies
  text and binary requests outside browser CORS; the Android
  cookie manager retains cookies between calls so the public-site pages behave
  like a browser session. Only the experimental TikTok/Instagram downloader uses it.
- Filesystem writes use 3 MiB chunks. Cancellation/error removes a partial
  native file. Sharing writes to cache and the next share removes cache copies
  older than 24 hours; retention avoids racing a receiving app that still reads
  the shared URI. `nativeSave` writes under `Documents/ReelForge`, and
  `nativeSavedFileExists` reports whether a name there is taken so cloud downloads
  can pick `clip (2).mp4` instead of replacing an earlier file.
- `readBackgroundDownload` reads a finished system download through
  `ReelForgeDownload.readChunk` in 256 KiB steps at explicit byte offsets, and
  throws if a chunk would reach past the size the plugin reported, so a bridge
  that re-sends earlier bytes fails instead of reading forever. Android plugins
  take numeric call arguments such as an offset from `call.getData().opt(...)`
  and check for a `Number`: `PluginCall.getLong` only accepts a `Long`, while
  JSON integers below 2 GiB arrive as `Integer`, so it silently returns its
  default of 0.
- Cloud downloads (`downloadAzureBlob`) stream in browsers into a `Blob` that is
  folded together every 8 MiB, so a large file is not held in the heap. The
  Android bridge returns a response as one base64 string, so there a file is
  requested in 4 MiB `Range` slices; a server that ignores the range ends the loop
  with the whole file. Listing responses are read by hand rather than with a DOM
  parser, which is not available in workers and tests.
- `SystemBars`, share and filesystem imports are dynamic so browser builds do
  not initialize native-only packages.

YouTube search is intentionally Android-only because browser CORS
blocks the needed requests. `youTubeSession` caches a session and retries
creation after failure; without an `evaluate` callback the session never
fetches YouTube's player. Only the experimental downloader passes one:
signature code returned by the YouTube player then runs in
a zero-size iframe with `sandbox="allow-scripts"`: it has no same-origin
permission to inspect Reelly? storage, DOM state or pages. Client formats
are tried in compatibility order, and prefix/suffix probes reject streams that
allow only an initial fragment. Cancellation propagates as `AbortError`.

`socialDownload.ts` in the private `reelforge-private` repository supports public TikTok/Instagram posts only,
reached through `experimental.SocialDownload` (`null` outside Reelly?
Experimental). It removes tracking
parameters where safe, follows short/share pages, extracts site-provided video
URLs, retries ranged byte requests and tries alternate URL candidates. There
is no Reelly? proxy and no explicit sign-in flow. Site pages may change;
schema/rate-limit/login/private/deleted cases become `SocialError` messages,
while unexpected formats remain errors at the caller boundary.

## Browser behavior, routing and UI helpers

`navigation/route.ts` stores route snapshots in a tiny external store. `openProject`,
`openStudio`, `openCamera`, `openCloud` and `openNewsroom` append hash entries
and mark them as eligible for a one-step history return; routes opened directly
fall back to hash replacement. `openProject(id, { replace: true })` swaps the
current entry instead. The camera and the cloud explorer use it because they
exist only to make a project, so leaving the editor goes Home rather than back
to a used-up recording or list. The Newsroom's desk is worth coming back to, so
it opens its show in the editor without `replace`. A sheet's history entry is the
one a replace would take, so callers close sheets and await `afterClosing()`
before navigating.

`navigation/overlay.ts` keeps one history marker per stack level, independent of
route hashes. Dialogs sit above sheets, sheets above screen handlers and screen
handlers above native Back guards, even when effects register out of order.
A programmatic close rewinds one level at a time, reconciling the
latest stack depth after each `popstate` before pushing any new markers.
`afterClosed` (`afterClosing` in `navigation/back.ts`) waits for React cleanup
and those rewinds. A close handler returning or resolving to `false` keeps its
place below any confirmation it opened; a released entry is never re-registered.
Escape requests dismissal before rewinding, so a busy sheet can decline without
consuming a history entry. On reload or Forward, orphaned markers are unwound
before new targets are armed, even if a guard mounts during cleanup. If Back is
unavailable or no `popstate` arrives within 1.5 seconds, the stack checks the
current entry and removes only `rfBack` if the entry is still stranded.
`whenBackStackClear` defers a callback until all targets
have closed and history has settled, without closing anything itself. Its
return value cancels the pending callback.

`platform/device.ts` adapts viewport keyboard height to CSS, primes iOS keyboard focus
inside the original tap, exposes hidden file input results and chooses
native/Web Share where available. Wake locks and haptics are best-effort.
The browser drops a screen wake lock whenever the page is hidden, so
`holdWakeLock` asks for it again each time the page becomes visible, until the
job releases it.
`downloadBlob` never uploads data: it uses a Documents write in Capacitor or an
ephemeral browser download object URL that is revoked after one minute.

## Text, filters, backgrounds and privacy/failure invariants

`renderTextCanvas` is the shared text rasterizer for preview/export. It:

1. measures normalized paragraph/token layout;
2. wraps to a caller-supplied pixel width;
3. computes backgrounds, stroke/shadow padding and canvas dimensions;
4. downsizes over-4096 px textures and returns the upscale factor;
5. draws word highlighting and a character-reveal budget;
6. clears or preserves the canvas consistently for re-use.

Font loading is deduplicated and failures intentionally fall through to CSS
fallback fonts. `fontEvents` asks renderers to retry after an attempt.

`fxFromPreset` scales one filter preset by an amount; `computeFx` delegates to it
(multiplying preset parameters by `filterAmount`) and adds manual adjustments.
The live camera calls `fxFromPreset` directly because it has no adjustments.
`effects/background.ts` validates untrusted persisted settings, clamps
renderer ranges and translates older chroma-only projects without mutating
them on read. `writeBackgroundRemoval` makes modern and legacy persisted shapes
consistent.

Across the subsystem:

- pure utility failures are represented by `null`, `false`, a typed error or a
  clamped fallback rather than silently changing the public input contract;
- file imports and derived-cache jobs isolate per-file failures;
- cancellation points use `DOMException(..., 'AbortError')`;
- blocked localStorage, unavailable storage persistence, denied wake locks,
  missing haptics and unavailable fonts do not prevent core editing;
- project/media/backup contents stay on the local origin unless the user opens
  an external URL or explicitly downloads/shares the result. Android social
  and YouTube adapters send only the network requests needed for that selected
  public source and rely on the platform cookie jar rather than a Reelly?
  service. Container listing, previews and downloads are requested only by the
  explorer, after the person opens it and asks.
