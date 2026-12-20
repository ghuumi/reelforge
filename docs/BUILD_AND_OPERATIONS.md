# Build and operations

## Build modes

`vite.config.ts` produces two deployment shapes and two feature sets.

| Command | Web base | Feature adapter | Destination |
| --- | --- | --- | --- |
| `npm run dev` / `npm run build` | `/reelforge/` | `src/experimental/off.ts` | local Vite or GitHub Pages |
| `npm run dev:experimental` | `/reelforge/` | `src/experimental/index.ts` | local testing |
| `npm run build:android` | `/` | `src/experimental/off.ts` | Capacitor `dist` -> Android |
| `npm run build:android:experimental` | `/` | `src/experimental/index.ts` | Capacitor `dist` -> experimental Android build |

The `@experimental` alias is the only stable application entry into unreleased
code. For ordinary production builds the `rf-experimental-only` plugin fails if
any other file from `src/experimental/` reaches Vite's module graph. This prevents
an indirect import from bypassing the empty adapter.

The YouTube, TikTok and Instagram downloaders are not in this repository. They are
in the private `ghuumi/reelforge-private` repository and reach the app through
a second alias, `@experimental-private`. It resolves to
`src/experimental/private/index.ts` (cloned from that repository and ignored by Git)
only for `--mode experimental` when the folder exists, and to the all-null stub
`privateOff.ts` otherwise. `experimental.yml` clones it with the read-only deploy
key in the `PRIVATE_OVERLAY_KEY` secret of the `experimental` environment and fails
if the key is missing or the clone has no top-level `index.ts`. Actions logs are
public here, so the private tests and the web build write their output to a file and
the log shows only a verdict and Vitest's totals; Vitest's GitHub reporter is off so
it can't copy failures into the job summary. Reproduce a failure locally with the
clone in `src/experimental/private`. The clone's commit is recorded as `PRIVATE_SHA`
before its `.git` folder is removed. `buildId()` in `vite.config.ts` appends it to the
build ID (`<public commit, 12>+<private commit, 7>`), so an app update that changes
only the private code still gets the update backup reminder, and the uploaded details
JSON carries the full hash as `privateCommit` next to `commit`. Pull requests and
`upgrade-e2e` build Experimental without it, so neither compiles nor tests the
downloaders.

`rf-legal-files` emits the repository's license and third-party notices into every
bundle. The PWA's navigation fallback explicitly excludes those files, so they open
as plain legal documents instead of being rewritten to `index.html`.

## PWA

`vite-plugin-pwa` generates the manifest and Workbox service worker:

- the app shell, CSS, JavaScript and a bounded set of font files are precached;
- captions/background workers and large WebAssembly/model payloads are excluded
  from the eager cache;
- workers and fonts gain runtime `CacheFirst` entries when used;
- `registerType: 'prompt'` keeps a waiting update under user control; and
- browser builds poll an installed worker registration hourly.

Capacitor builds intentionally skip service-worker registration. Their web files
are packaged into the APK and updated with the APK itself.

## TypeScript

`tsconfig.json` uses strict TypeScript with `noEmit`. It targets ES2022 and checks
both `src` and the Vite configuration. The path mapping for `@experimental` points
at the full typed API during type-checking; Vite swaps the runtime implementation
to `off.ts` for stable builds. The compile-time contract therefore stays identical
for both adapters. `@experimental-private` maps to the cloned private folder first
and to `privateOff.ts` second, so type-checking works with or without the clone.

## Capacitor and Android

`capacitor.config.ts` fixes the Android WebView origin at
`https://localhost`. IndexedDB storage is origin-scoped, so this value is a
backward-compatibility guarantee rather than a cosmetic URL choice.

The GitHub Pages host also moved from `ghuumiruma.github.io` to
`ghuumi.github.io` when the account was renamed, and browsers keep each
origin's storage separately. The `GhuumiRuma` organization now holds the old
name, and its Pages repository `GhuumiRuma/ghuumiruma.github.io` serves the
move page built by `scripts/build-legacy-site.mjs` at `/`, `/reelforge/` and
`404.html` (old deep links). The page inlines `legacyExport.js` and
`legacyMovePage.js` behind a CSP that allows only their hashes, so the old
origin runs no other code. It sits outside the `/reelforge/` scope too, so an
old service worker still cached in a browser can't hide it there. It builds the
usual `.rfbackup` in the old origin and hands it to
`https://ghuumi.github.io/reelforge/` with `postMessage` (protocol
`reelforge-move` v1). Whichever window opened the other first announces itself:
the page sends `hello` to an opener, Reelly? answers `ready` (also sent to its
own opener at start-up), the page posts `backup` (a Blob) and Reelly? replies
`received`. Both sides name the other origin as the target and check the
sender's origin. `src/lib/legacy/legacyMove.ts` receives the backup only on the
moved origin and only opens the restore preview. If nothing answers, the page
downloads the file instead. `legacyExport.js` is still emitted as
`reelforge-legacy-export.js` for a manual DevTools export. Neither path copies
Microsoft tokens or shared server trust; only the DevTools export can include a
saved SAS, when explicitly requested, and the backup sheet asks separately
before importing it.

The Capacitor sync step copies `dist` into Android assets and updates generated
plugin configuration. `android/app/src/main/.../MainActivity.java` forwards Android
Back to React's history-backed navigation; React remains the only UI implementation.

`android/app/build.gradle` creates:

- `release`: the public Reelly? package; and
- `experimental`: the same native shell with an
  `.experimental` application ID suffix, name override and version suffix.

The package IDs stay fixed at their original release identities so Android updates
replace the matching install. Both build types start from one WebView and signing
setup; their `.experimental` suffix keeps the two active IndexedDB data spaces
independent. On Android, `Documents/ReelForge/Library` remains only the common
parent directory. Each build writes below its full
Android package ID, so Stable and Experimental own separate recovery snapshots.
That is required on Android 11+, where Capacitor `Directory.Documents` exposes
only files owned by the calling package; older Android versions also benefit
because concurrent packages cannot replace the same manifest or chunk.
`manifest.json` is published atomically, `heads/*.json` is one versioned view
per WebView actor, and `chunks/*.bin` holds content-addressed blobs of at most
3 MiB. Every head and chunk is integrity checked. IndexedDB stores a logical
version per project/media/clip/folder plus deletion tombstones. Shared recovery
files are additive only: missing records may be restored, but an external
update or tombstone can never replace or delete an existing local record. A
normal same-package update keeps access to its snapshot. Another package's folder,
or this package's after a reinstall, is read only through explicit folder recovery:
the user picks `Documents/ReelForge` with the Storage Access Framework
(`ReelForgeFolder`), which grants read access to every file below it whichever
package wrote it, and `library/folderRecovery.ts` adds the missing records.
The short-lived `io.github.ghuumiruma.reelforge` and `.experimental` packages
are read-only fallback sources for their matching current edition when their
recovery directory is accessible. Alias chunks are copied into the current
package before publishing, never referenced in place or deleted. Android also
declares package visibility for all four Stable, Experimental and alias packages
(`ReelForgeSystem.otherInstalls`/`openInstall`), so the backup sheet can open
any other one still installed and its WebView data can be exported there.
Capacitor's native byte-range API migrates the earlier
`ReelForge-library.rfbackup` without loading the whole backup into the WebView.
Mirror updates reuse version-matched chunks after integrity checking them once
and preflight shared storage with a 64 MiB reserve before writing new chunks.
Projects whose referenced media is unavailable still restore as incomplete
documents instead of stopping the rest of the library.

Permissions are constrained to Internet, camera, microphone/audio configuration,
notifications and legacy storage access through Android 10. Settings > Android
permissions opens the installed variant's Android app-info page, where permissions
can be managed. Android 7–10 checks legacy storage permissions
without prompting at launch; Home offers an explicit action to enable the
Documents recovery copy. FileProvider grants temporary access to files selected
for native sharing; it is not publicly exported. Release WebView debugging is
disabled, including for Android Stable and Experimental builds. The temporary
upgrade-E2E Experimental APK opts in explicitly so its DevTools recovery test
can inspect the WebView; that flag is absent from publish workflows.

## Shared StreamStudio cloud library

Settings > Cloud storage now starts with StreamStudio's setup-code-first flow:
paste `streamstudio-cloud-v1:` followed by base64url UTF-8 JSON with
`version: 1`, `tenantId`, `clientId` and `serviceAddress`, then choose Microsoft
sign-in. Padded base64 and the earlier `Directory ID:`, `App ID:` and
`Library address:` output are also accepted. Use the existing StreamStudio
library and its existing owner account, not another storage account.
Before Reelly? requests a Microsoft token for a new exact combination of
directory, application and library address, it asks the user to verify and
trust that server. The approved public details are kept locally with the other
connection settings; no token is requested for unapproved setup input, and a
kept sign-in from before a trust choice is discarded.

The Android public client requests `api://{clientId}/Library.ReadWrite` and
`offline_access` from the setup tenant. It uses the **same app registration**
as the broker. Operators must add the native redirect URIs
`io.github.monicariverawork.reelforge://oauth2redirect` and
`io.github.monicariverawork.reelforge.experimental://oauth2redirect` to that
registration's mobile/desktop authentication configuration, retaining
StreamStudio's existing desktop redirect. Stream Studio's
`build/azure-cloud-library.ps1` registers both for new libraries; run it with
`-Name <name> -Update` to add them to an existing library (that also redeploys
the broker). No client secret, Azure Storage token
or Microsoft Graph permission is used for broker access. Do not change the app
package IDs to work around a missing registration.

**Quicker connect (Experimental).** Reelly? Experimental's connect sheet also takes Stream Studio's **Use this
library in Reelly?** QR code (it holds the raw setup code text; scanning uses
the WebView's `BarcodeDetector` and is hidden where that is missing) and the
library address alone (trimmed, `https://`, nothing after the name). For an
address, Reelly? sends an anonymous `GET {serviceAddress}/library/connection`
(no cookies, no Authorization, no redirects), reads at most 4 KB of
`{"version":1,"tenantId":"<guid>","clientId":"<guid>"}` and ignores unknown
fields. The connection is the typed address plus those IDs, the same as that
library's setup code. Only brokers set up or updated with `-Update` have the
endpoint: a 404 or another version asks for that update or the whole setup
code, which always works. The path is `LIBRARY_SETUP_PATH` in
`src/experimental/library/libraryConnect.ts`.

The existing broker must include the companion StreamStudio Reels changes.
Reelly? sends `X-StreamStudio-Library-Capabilities: reels`, lists
`GET library/assets`, starts `POST library/uploads` with kind `video` and role
`reel`, uploads bounded Azure blocks through the returned per-object SAS, then
calls `POST library/assets/{id}/complete`. Compatible brokers also retain the
optional `folderPath` sent with an exported project's group and return it on the
asset. Reelly? exposes those paths as nested virtual folders below `Reels`
without changing older flat listings. Grants are restricted to HTTPS
public-cloud Azure Blob hosts and the expected asset/version. Broker Bearer
tokens never go to Blob Storage; authenticated broker requests do not follow
redirects. Incremental SHA-256 avoids loading a whole large video into the
JavaScript heap while hashing. Managed downloads verify the catalog hash and
length before device save or project import. Legacy raw files have no catalog
hash to verify, so only their length is checked.

Cloud files uses the shared catalog categories and the existing explicit
download/start-project workflow. Existing `reelforge/uploads/**` videos are
shown by the broker as read-only Reels; download grants resolve their original
paths. No files are moved or migrated. Upload videos in the connection sheet,
or tap **Upload to Reels** after exporting a video. Saving/exporting alone
never uploads it. The shared broker accepts MP4 video; other source formats
must first be imported/exported as MP4 in Reelly?. Files must be non-empty,
at most 64 GiB, and have a name no longer than 200 characters.
A cancelled upload can leave a pending broker reservation;
retrying the same file uses the broker's existing deduplication/reservation
behavior. Broker space limits and permission failures are shown explicitly.

Shared library Microsoft sign-in is currently supported only in Android.
Web/iOS do not claim this connection works; direct Azure container SAS remains
available. Direct Azure Microsoft sign-in also remains available on Android.
Switching to the shared library does not delete a saved direct SAS; when both
are present, Cloud files offers an explicit source switch and defaults to the
old direct connection. Backups keep their existing direct Azure path and are
never categorized as Reels. Android has one active native
Microsoft token, so direct Microsoft setup remains saved for one-tap
reconnection if the shared library takes that token slot. Public setup details
can move through backups, but tokens, SAS credentials and shared server trust
are excluded from ordinary backups.

These changes do **not** deploy the broker, modify the Entra registration, or
change storage CORS. Android uses native HTTP. Any future browser sign-in would
also require broker CORS for the exact app origin, GET/POST/OPTIONS, Authorization,
Content-Type and `X-StreamStudio-Library-Capabilities`, plus Blob CORS for the
existing block/range transfer headers. Live owner sign-in and cross-app transfers
must be checked against the deployed broker after operator setup.

## Stable Android workflow

`.github/workflows/android.yml` runs for pushes and manual dispatches:

1. install Node 24, Java 21 and npm dependencies;
2. run the tests and Android web build;
3. assemble the release APK;
4. inspect the finished APK's signer with `apksigner`;
5. upload the APK as a workflow artifact;
6. on `main`, replace the `android-latest` release; and
7. on `main`, upload the APK and its JSON details to the private Azure Blob
   container used for Experimental (`storage` job, `experimental` environment),
   as `ReelForge-1.<run>.apk`/`.json` plus the fixed `ReelForge.apk` and
   `ReelForge.json` latest aliases. Without the Azure secrets it warns and skips.

APK version code/name come from the Actions run number. Public releases require the
permanent signing key because Android's package updater accepts only the same
certificate. A fingerprint check reads the final package instead of trusting the
input keystore. Forks can create a one-off key for testing, but that APK cannot
update an installed Reelly? copy.

Every Android workflow run also runs `upgrade-e2e` on a real emulator. It builds
the current candidate and the legacy commit
`b91cbc4827c4312674438d2bc19157e4de6a3867` with one temporary test key, installs
the legacy Experimental APK, seeds IndexedDB with a trimmed video project and saved clip,
installs the candidate with `adb install -r`, and verifies the retained records.
It then clears only the WebView origin storage and verifies that the chunked
recovery directory restores the same project and files. Finally a fresh Stable
install uses Android's folder picker to grant access to `Documents/ReelForge`
and recover Experimental's copy. The test checks Stable's new recovery copy,
restarts Stable, compares both files byte for byte, finds the clip in the library,
opens the project from Home and checks that the preview shows the green frame
after the trim, not the red lead-in of `scripts/upgrade.webm`. When a system
dialog such as "Pixel Launcher isn't responding" covers the picker or dims the
preview, the test taps Wait and looks again (while the launcher stays stuck,
Android shows that dialog again a few seconds after each Wait). Use a disposable
emulator only: this test uninstalls its baseline package. Every DevTools wait in
`scripts/android-upgrade-e2e.mjs` has a time limit, and the socket is reopened
if the WebView drops it, so a lost connection is retried instead of ending the
run (a wait that never settled made Node exit with code 13). Maven Central
rate limits GitHub's runners, so the job restores the `apk` job's Gradle cache
read-only (it never replaces that cache), and a Gradle init script in
`~/.gradle/init.d` resolves Maven Central through Google's mirror,
`maven-central.storage-download.googleapis.com`, with Maven Central itself added
right after the mirror as a fallback. The script reaches the legacy worktree too,
without changing that commit. Like the `apk` job, the Gradle builds still retry
up to three times when Maven Central answers `429 Too Many Requests`.

When `android-latest` is replaced, the workflow carries its previous counted
downloads into an invisible `rf-banked-downloads` release-note marker. That marker
and the live asset count together preserve the cumulative statistic.

## Experimental Android workflow

`.github/workflows/experimental.yml` is private-by-construction around release
distribution:

- the source and build workflow are public, but the APK is not an artifact or
  GitHub release;
- signing, package ID and certificate are checked before upload;
- the APK and its metadata are retained under versioned names in a private
  Azure Blob container, then uploaded again under the fixed names used as latest
  aliases; and
- its JSON metadata is written only after the APK upload.

If signing or Azure settings are absent, the workflow deliberately reports a
warning and skips the corresponding stage. The original `.experimental` package
prevents experimental APKs from replacing stable Reelly? while allowing each
Experimental build to update the Experimental install already on the phone.

## GitHub Pages workflow

`.github/workflows/deploy.yml` runs the tests and normal production build on
`main`, uploads `dist` as a Pages artifact, then deploys that artifact through the
`github-pages` environment. Build and deploy are separate jobs so the deployment
environment receives only a validated package.

## Private release dispatch

`.github/workflows/trigger-private-release.yml` makes one API request after each
non-deleted push to `main`, including a direct commit or a pull request merge. It
sends the `reelforge-main` event to `ghuumi/reelforge-private` and puts the exact
pushed commit SHA in `client_payload.reelforge_ref`. Pull requests and other
branches do not trigger the sender.

Create an Actions repository secret named `REELFORGE_PRIVATE_DISPATCH_TOKEN` in
`ghuumi/reelforge`. Use a fine-grained personal access token whose repository
access is limited to `ghuumi/reelforge-private` and whose only repository
permission is `Contents: Read and write`; no organization permissions are needed.
That permission is required by GitHub's repository dispatch endpoint. A classic
personal access token would require the broader `repo` scope, so it is not the
recommended setup. The workflow's own `GITHUB_TOKEN` cannot dispatch into the
private repository, and the credential must never be committed to the repository.

## Download statistics

`scripts/download-stats.mjs` is a dependency-free command-line module used by
`.github/workflows/download-stats.yml` and by `npm run downloads`.

The ledger on the separate `download-stats` branch stores:

- raw and adjusted running totals;
- UTC snapshot timestamps;
- release-replacement adjustments; and
- a monotonically non-decreasing series.

Each daily workflow snapshots GitHub's release assets. A drop can occur while a
release is being replaced, so `recordSnapshot` adds the lost count to an offset and
records the adjustment. Daily and weekly reports derive from interpolation between
those snapshots, while the Android workflow's release-note marker prevents normal
replacement drops from occurring.

The workflow serializes access with one concurrency group, writes a separate stats
worktree, and posts only the first missing weekly issue. Keeping data on another
branch prevents generated reports from triggering the application build.

## Icon generation

`node scripts/icons.mjs` generates PWA PNGs, the SVG favicon and Android launcher
icons from one signed-distance shape renderer. It writes binary PNG chunks directly
with Node's zlib module, so no image design dependency is required.

## Operational invariants

Do not change these independently:

- Android application ID, package signing certificate and release fingerprint;
- Capacitor WebView origin and existing on-device storage;
- stable/experimental build aliases and the experimental-only load guard;
- PWA base, manifest scope/start URL and deployed Pages path;
- `rf-banked-downloads` format and the stats ledger schema;
- license/notices emission and service-worker denylist.

Changes to one member of an invariant require explicit migration or coordinated
workflow, signing and deployment updates.
