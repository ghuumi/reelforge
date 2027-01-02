# Reelly? architecture

## Purpose and boundaries

Reelly? is a local-first React video editor packaged in two delivery modes:

- a PWA on GitHub Pages; and
- the same web application in an Android WebView through Capacitor.

The editor, speech recognition, matting, compositing and MP4 encoding run on the
device. JavaScript owns product state and orchestration; browser APIs provide media
decoding, WebCodecs, WebGL2, Web Audio, IndexedDB, file access and workers. Capacitor
adds Android-only file sharing, filesystem access and a native network path. There is
no application server and the persisted project model never needs an account or
upload service. The camera screen records through the same on-device compositor,
so effects, green screen and stickers are baked into each take before any project
exists. A creator can optionally connect one Azure Blob container from
Settings; direct uploads use Android Microsoft delegated sign-in or a limited
container SAS only after an explicit button press, and the same connection lists
and downloads files only while the creator is using the file explorer. Microsoft
authorization and refresh use native AppAuth with browser-based PKCE. Tokens stay
in native memory unless the creator chooses to stay signed in; then the sign-in is
also kept on the device, encrypted with an Android Keystore key. Uploads go in
3 MiB blocks, and a block that fails on the way is sent again once the app is back
on screen and online.

The main architectural boundary is between:

| Layer | Responsibility | Typical paths |
| --- | --- | --- |
| UI | Screens, sheets, controls, input gestures and feedback | `src/ui/`, `src/state/` |
| Domain model | Serializable project, timeline, media and clip shapes | `src/types.ts` |
| Shared services | Storage, import/download, layout, backups and platform adapters | `src/lib/` |
| Media engine | Deterministic preview, decoding, composition, effects, live camera capture, audio and export | `src/engine/` |
| Delivery shell | Vite/PWA and Capacitor/Android packaging | `vite.config.ts`, `capacitor.config.ts`, `android/` |

```mermaid
flowchart LR
    UI["React screens and sheets"]
    Store["Zustand editor store"]
    Layout["Layout normalization"]
    Project["Project snapshot"]
    DB[("IndexedDB: projects + media")]
    Preview["Preview scene and WebGL"]
    Export["Mediabunny export"]
    Native["Capacitor / native file & share APIs"]
    Cloud[("Optional Azure Blob container")]
    Camera["Live camera session"]

    UI -->|"actions / gestures"| Store
    Store -->|"Immer recipe"| Layout
    Layout --> Project
    Project -->|"autosave"| DB
    Project --> Preview
    Project --> Export
    Native --> DB
    Preview --> UI
    Export --> Native
    UI -->|"explicit file / backup upload"| Cloud
    Cloud -->|"explicit list / download"| UI
    UI -->|"effects and controls"| Camera
    Camera -->|"baked takes"| UI
```

## Startup and top-level lifecycle

`src/main.tsx` is the browser and WebView entry point. It initializes appearance and
keyboard tracking, registers the PWA update bridge only for browser builds and mounts
`App` into the root element.

`App` is intentionally small. It chooses one of five history-driven views:

- `Home`: project, clip, storage-account and appearance management, with entries
  to the camera and the cloud file explorer;
- `Studio`: local/screen-recording clipping, cropping and background removal, with
  YouTube playback and time marking but no platform-media download;
- `Editor`: one opened project and its interactive timeline;
- `Camera`: full-screen in-app recording that starts a project; and
- `Cloud`: the file explorer for the connected Azure container.

A sixth view, the `Newsroom`, belongs to Reelly? Experimental alone (see
"Newsroom" below): in every other build its route shows `Home`.

`Camera` and `Cloud` can end by starting a project. When they do they replace their
own history entry instead of pushing a new one, so leaving the editor goes Home
rather than back to a recording or a list that has been used up. A sheet's history
entry is the one a replace would take, so a screen that closes a sheet and then
navigates awaits `afterClosing()` first.

Task progress, toasts and dialogs are mounted once above the route so asynchronous
engine operations can report state regardless of which screen started them. Escape
uses history only when the back stack reports an open sheet or dialog.

## State and persistence

The serializable unit of editing is a `Project` from `src/types.ts`. It contains the
output aspect/FPS, background, and four tracks:

- `main`: a sequential visual spine;
- `overlays`: independently timed visual layers;
- `texts`: independently timed text/caption layers;
- `audios`: independently timed audio layers.

Items refer to imported binary files by `mediaId`; they do not embed blobs. This
separates compact, undoable project snapshots from larger media data and keeps
preview/export reads shared through the media service.

The editor Zustand store is the state coordinator:

1. an action receives an Immer draft of the current project;
2. the mutation is followed by layout normalization;
3. the immutable result enters bounded undo history and selection validation;
4. the new snapshot is queued for debounced IndexedDB persistence.

Continuous gestures use a separate gesture baseline. A slider or drag may produce
many intermediate immutable projects but only one history entry when the gesture
ends. Consecutive text-style edits can be coalesced by a merge key. Closing the
editor flushes any pending save before clearing the active project.

IndexedDB owns durable blobs and metadata. Projects, assets and saved clips are
therefore local browser data, including in the Capacitor origin
`https://localhost`. A backup converts that state to one portable `.rfbackup`
document; restore merges it instead of replacing unrelated current data. A
feature that keeps data of its own, as the Newsroom does in Reelly? Experimental,
adds a section to the same document through a `BackupExtra`, so the backup code
has nothing in it that is specific to a feature.

## Coordinate and timing model

Timeline time is measured in seconds and is distinct from source-media time:

```text
sourceTime = item.in + (projectTime - item.start) * item.speed
```

This applies to timed video and audio items. Item duration is a timeline duration,
so increasing speed consumes more of the source over the same timeline interval.
Images and text have no source `in` point; their start and duration only determine
visibility.

Main-track placement is sequential. Overlays, text and audio keep explicit start
times and may overlap. Normalization repairs ordering and visibility constraints
after every editor mutation, making action handlers and renderers consume one valid
project shape.

Visual geometry uses fractions of the canvas wherever possible:

- transform `x` and `y` are offsets from the canvas center as fractions of output
  width and height;
- text size, padding, stroke and wrapping use canvas-relative fractions;
- crop edges are source fractions removed from each side;
- keyframe `t` values are relative to the item's own start.

This lets one project be previewed at a CSS-sized canvas and exported at a larger
resolution without changing project coordinates.

## Preview and rendering path

```mermaid
sequenceDiagram
    participant Control as Transport / Timeline
    participant Preview as Preview controller
    participant Scene as Scene builder
    participant Media as Media decoder pool
    participant GL as WebGL compositor

    Control->>Preview: project snapshot + playhead time
    Preview->>Scene: find active items and source times
    Scene->>Media: decoded video frame / image / audio
    Media-->>Scene: frame data and readiness
    Scene->>GL: ordered textures, transforms, effects, masks
    GL-->>Preview: composed canvas frame
    Preview-->>Control: visible frame and playback synchronization
```

Preview and export share project types and rendering concepts but have different
clocks. Preview follows the browser animation/transport clock and can skip or reuse
frames to remain interactive. Export walks exact output timestamps, so scene
composition, transitions and audio scheduling are repeated for deterministic video
and audio tracks.

The visual stack is ordered by timeline role and layer:

1. background;
2. main-track frame;
3. picture-in-picture/other overlays;
4. styled text and captions.

The scene builder derives active items and source times, while the WebGL layer
handles fit/fill, crop, transforms, masks, blending, filters, adjustments,
transitions and opacity. Text is rasterized into textures and captions can switch
the active word from timing data without mutating the project.

## Audio path

Audio work is separate from visual frame composition. The audio engine maps project
timeline intervals to source time, speed and per-item volume/fades, then mixes the
result for preview or feeds scheduled PCM into the export encoder. Video-item audio
is treated as audio attached to that visual item; audio-track items can overlap it.
Mute and volume are applied at mix time so one source asset can be reused in many
projects without creating modified copies.

Workers keep expensive optional work away from the UI thread:

- the captions worker runs local speech recognition and reports segment/word
  progress;
- the background worker runs the on-device matting model and returns a matte for
  frame processing.

Workers, model assets and WebAssembly are runtime-cached only when used rather than
all being placed in the initial offline precache. Worker messages carry progress and
terminal errors back to task/toast state.

## Import, Studio and saved clips

Import and Studio both produce ordinary media assets; the remainder of the editor
does not depend on where footage came from. The flow is:

1. accept a local device/cloud file or a screen recording; YouTube can be opened
   separately for playback and time marking;
2. inspect container/track metadata and codec capability;
3. persist the original blob and a `MediaAsset` record;
4. construct a timed item referencing the asset, or save a clip range to the
   reusable clip library.

The clip library stores a clip metadata record and the corresponding encoded
binary. Saving from an editor or Studio creates a new file for the selected range;
the source `start`/`end` values are retained for provenance. Importing that saved
clip into a project then reuses the library binary under one stable `m_<clip id>`
asset ID instead of producing another copy per use. Import adapters report
user-cancelable or platform-specific failures at the UI boundary.

## Live camera path

The camera screen is a recorder assembled from the editor's own parts rather than a
second pipeline. A `LiveSession` in `src/engine/camera/` opens the camera and
microphone, draws every frame through the editor's WebGL compositor onto a
720 x 1280 canvas and records that canvas, with the microphone track, in a
`MediaRecorder`. What the creator sees is what is recorded: the grade, green
screen, backdrop, stickers, text and frame are baked into each take, and an effect
changed mid-take is in the take from that moment.

```mermaid
flowchart LR
    Cam["Camera and microphone"]
    Live["LiveSession"]
    Comp["WebGL compositor (shared with the editor)"]
    Matte["subjectMatte (on-device model)"]
    Rec["MediaRecorder"]
    Takes["Take files + speeds"]
    Editor["New project in the editor"]

    Cam --> Live
    Matte -->|"cutout matte"| Live
    Live -->|"layers per frame"| Comp
    Comp -->|"captureStream"| Rec
    Rec --> Takes
    Takes -->|"startProject"| Editor
```

Three boundaries keep it extensible and safe:

- The React screen (`src/ui/camera/Camera.tsx` and `src/ui/camera/`) holds the controls and
  a `LiveState` that only a pure reducer changes, and hands the latest state to the
  session. It never touches a stream or a recorder, and a pure scene builder turns
  any state into the frame to draw.
- Looks, backdrops, stickers and frames live in a registry
  (`src/engine/camera/effects/effects.ts`). The trays list whatever is registered and the
  compositor draws it, so a new effect is one `registerEffect` call, and the shipped
  set is registered through that same call. Effects paint with the 2D canvas API into
  canvases that are uploaded as textures only when they change.
- Green screen is the editor's chroma key and Auto cutout is the editor's on-device
  background-removal model, so filming gives the result the editor would. The cutout
  is sampled a few times a second and trails the picture by a beat.

There is no overall recording limit. A take ends when the creator stops it, an
optional per-take timer expires, the page is hidden, the GL context is lost or
the camera ends. Only takes shorter than half a second or without data are
dropped, with a notice. Finishing hands the takes to `startProject`, which saves an empty
project and queues the files as its pending import together with each take's playback
speed (kept beside the file and applied by the project, never recorded into the
picture). The editor imports them like any other footage, so takes need no storage of
their own and nothing downstream knows a camera was involved.

## Newsroom (Reelly? Experimental)

The Newsroom (`src/experimental/newsroom/`) is a presenter's desk built on the camera
rather than beside it. A presenter plans a show as a rundown of stories, each with a
type (Open, Top story, Weather, Close and so on) and a script, films it story by
story, and opens the result in the editor. It is reached only through the
`@experimental` alias, so the public build holds the route and a few empty slots
but none of its screens or text.

```mermaid
flowchart LR
    Desk["Desk: shows, rundown, scripts"]
    Kit["CameraKit: teleprompter, segment strip, graphics"]
    Live["LiveSession (the camera's own)"]
    Own[("reelforge-newsroom IndexedDB")]
    Assemble["assemble: current takes in rundown order"]
    Editor["New project in the editor"]
    Backup["BackupExtra"]

    Desk -->|"Record"| Kit
    Kit -->|"overlays and look"| Live
    Live -->|"baked take"| Kit
    Kit -->|"take filed under its story"| Own
    Desk <--> Own
    Own --> Assemble
    Assemble -->|"startProject"| Editor
    Own <--> Backup
```

The rest of the app knows the Newsroom only through three generic seams, each of
which does nothing when it is not used:

- **The camera kit.** `Camera` accepts an optional `CameraKit`
  (`src/ui/camera/kit.ts`): a component for the top of the screen, one for the strip
  above the record button, graphics to draw over the picture, a look to film in, and
  what starting a take, finishing one and leaving do. Without a kit the camera is
  the one every build ships. With one, the camera hands each take to the kit instead
  of gathering them into a project, hides the take bar, the speed control and
  "Delete the last take", and makes its Next button the kit's Done. Leaving waits
  for a running take to stop and reach the kit first, so none is lost.
- **Graphics over the picture.** `LiveSession.setOverlays` draws a list of
  `LiveOverlay`s (a box and a painter, `src/engine/camera/rendering/overlay.ts`) onto the same
  canvas that is recorded, so the Newsroom's bug, lower third and ticker are baked
  into each take like any other effect. The engine knows nothing about news. A look
  is a `LivePicture`: the part of the camera's state that is how the picture looks,
  which the Newsroom saves by name and the camera takes on again.
- **Data of its own.** Shows, scripts, takes and their videos live in the Newsroom's
  own IndexedDB database, `reelforge-newsroom`, so the editor's schema and migrations
  never change. A backup carries them as a `BackupExtra` and a restore only adds what
  is missing.

The teleprompter is deliberately not part of the picture. It is a DOM overlay at the
top of the camera, under the lens, drawn by the kit and never given to the
compositor, so it is on the presenter's screen and absent from the recording. Its
scroll is pure arithmetic (`prompter.ts`): a speed in words a minute becomes pixels a
second from the script's height and word count. It rewinds when a take starts and
can play by itself, and with reduced motion it pages by hand instead of scrolling.

A take is bound to a story when it begins, not when it ends, so changing the open
story cannot misfile a take that is running. A take that can't be saved stays in
memory with a way to try again or let it go. Recording a story again keeps the
earlier takes, and Review chooses the current one. "Open show in editor" assembles
each story's current take, in rundown order, into the files and playback speeds that
`startProject` already imports, so the editor cannot tell a news show from any other
footage.

## Cloud file explorer

The Azure container that backs optional uploads can also be browsed. The explorer
(`src/ui/cloud/explorer/CloudExplorer.tsx`, with `CloudFileSheet.tsx` for one file's details) is a
read-only screen over three modules in `src/lib/cloud/`:

- `storage/cloudStorage.ts` talks to Azure. It lists one virtual folder, or everything below
  it, a page at a time with Azure's continuation marker, and downloads a blob with
  progress and cancellation. A Microsoft connection authorizes with a bearer token and
  a SAS connection carries its token in the URL. Browser SAS connections stay only in
  page memory; only Android may persist one for its explicit app-session/device choice.
- `transfers/cloudBrowse.ts` is pure logic with no I/O: file kinds, breadcrumbs, filtering,
  sorting, selection and the explanation shown for each kind of failure. `cloudActivity.ts`
  is the local `read`/`unread` state layer over those files.
- `transfers/cloudTransfer.ts` moves a selection. It saves the files to the device, or fetches
  them as `File`s that `startProject` opens as an ordinary import, so the editor does
  not know they came from the cloud. Only video and photos can start a project.

Listing needs Azure's List permission: a SAS must include it (`sp` contains `l`) and
a signed-in user's role must allow it. When it is missing, the explorer says what to
change instead of showing an empty container. Direct SAS connections expose self-contained
links; the shared broker can mint the same short-lived, asset-scoped grant for thumbnails
without downloading the file. A direct Microsoft connection still loads a small preview
on request in the details sheet. Nothing is listed, previewed or downloaded until the
creator opens the explorer, and nothing in the container is changed.

Files start `unread` and become `read` only after a successful download or after a project
start is accepted. The default explorer filter hides read files; the filter icon opens
one sheet for the **View Unread** checkbox and optional date filtering. Read state is
credential-free and device-local. Starting a project keeps the Cloud files history entry,
and its folder, filters and scroll position are restored when Back returns from the editor.

Downloads follow the platform. Browsers read the response as a stream and fold it into
a `Blob` every 8 MiB, so a large file is not held in the JavaScript heap, then start
one download per file. The Android bridge returns a response as one base64 string, so
files are requested in 4 MiB `Range` slices and saved under
`Documents/ReelForge/Cloud`, never replacing a file that is already there
(`clip (2).mp4`). A transfer can be cancelled, and a file that has since left the
container is reported instead of failing the rest.

## Export and sharing

Export creates an output stream at the chosen aspect, resolution and frame rate. For
each frame time it asks the scene compositor for a visual frame and samples/mixes
the corresponding audio. Mediabunny/WebCodecs encode the streams into an MP4 or the
best supported configured container. Progress is represented in the global task
pill, and failures are surfaced as user-visible errors rather than partial success.

After completion:

- browser builds download the resulting blob; and
- Capacitor builds can expose the output through the native share/filesystem
  bridge.

Export does not mutate the project, so cancelling or retrying cannot damage editing
state.

## PWA, Capacitor and offline behavior

Vite selects a base path of `/reelforge/` for GitHub Pages and `/` for Capacitor.
The two builds share source, with build-time aliases selecting the stable or
experimental feature adapter.

The PWA precaches the app shell, normal scripts, styles and selected font subsets.
Large AI workers and model/runtime files are excluded from the eager precache and
instead use runtime caches. Browser builds ask before applying a waiting service
worker update. Capacitor builds do not register that worker because APK updates
replace the packaged web bundle.

Stable Android additionally reads `ReelForge.json` from the public
`android-latest` release at launch, after returning to the foreground and on a
six-hour timer. It validates the package, version, and digests, compares the
release with Android's installed version code, and only offers the same
repository's signed APK. The installed app also exposes its signing-certificate
SHA-256, and metadata is usable only for an exact, well-formed match; missing
certificate data, signer mismatch and multiple signers fail closed. Experimental
is identified by its separate package and never receives Stable release prompts.
Downloads are bound to the advertised APK bytes: native Android verifies the
private cached file before handing its content URI to the installer. The download
deadline scales with the advertised size (an assumed 1 Mibit/s link plus five
minutes, never under ten minutes) and a connection that stalls for a minute times
out. Installs run one at a time, a repeat request for the same release shares the
running download, and the Home notice and Settings row stay disabled with a
"Downloading update" state until the installer opens. Android can silently block
an installer started from the background, so a download that finishes while the
app is paused waits for the activity to resume before handing off. Confirmed
metadata or APK validation failures clear cached availability; a body whose size
differs from the metadata counts as one, including a short body that ends cleanly
without a declared length. When a cached APK fails validation the app forces one
fresh metadata check and retries once only if the refreshed release is a
different, compatible and newer APK. Network failures preserve the last validated
notice.

Android's `MainActivity` is a `BridgeActivity` with no separate native editor. The
origin, package ID and app build variants are treated as persistence invariants:
changing the origin would isolate old IndexedDB data, and changing the package
identity would prevent in-place APK updates.
Because updates keep app data, `LegacyBackgroundDownloadMigration` runs at launch to cancel the
retired background downloader's jobs and remove their files and preferences.

## Privacy and failure boundaries

Media remains local. Network access is limited to app/model resources, the
public Stable Android release metadata, YouTube search/details, and explicit
cloud transfers chosen by the user. The release check sends no project data.
Captions and automatic subject
cutouts download model files but process the creator's frames locally. On the camera
screen the camera and microphone are in use only while it is open, and frames, sound
and takes stay on the device, as do the Newsroom's scripts and takes. Listing and
downloading from the connected container happen only while the creator is using the
file explorer, which never writes to it. The backup format is not encrypted, so
privacy moves to the physical security of any shared backup file.

Fallible boundaries are:

- codec probing, decoding and encoder support;
- model download/worker initialization;
- camera and microphone permission, `captureStream`/`MediaRecorder` support and
  GL context loss;
- native permissions and filesystem/share operations;
- quota exhaustion in IndexedDB or backup creation, including a Newsroom take that
  cannot be saved, which stays in memory until it is retried or let go;
- remote site/container changes, including a SAS without List permission and files
  that have left the container;
- Azure refusals, which carry a reason (`x-ms-error-code` or the XML `<Code>`) that
  becomes a specific fix, and dropped connections during uploads, which are retried.

These boundaries should report errors at their orchestration point, preserve the
last valid project, and clean up temporary workers, blobs, URLs or native caches. A
closing camera screen disposes its session, which stops the recorder, the camera and
microphone tracks, the cutout loop and the screen wake lock.

## Extension guide

Organize `src/` by layer, then feature, then subfeature where useful. For example,
camera effect trays live in `ui/camera/effects/` and the effect registry lives in
`engine/camera/effects/`. Keep tests next to the code they exercise. A feature
does not need a matching folder in every layer. Reserve `ui/shared/` and
`lib/shared/` for code used across features.

Keep feature CSS beside its UI and global tokens, resets and media rules in
`src/styles/`. List public styles as direct imports in `src/styles.css` in cascade
order so the app and CSS tests see the same rules. Experimental styles stay in
`src/experimental/` and load only through the experimental entry point.

When adding a feature:

1. extend `src/types.ts` only for genuinely persisted domain state;
2. normalize or migrate old project values at the layout/state boundary;
3. put reusable platform or persistence behavior in `src/lib/`;
4. keep frame/audio algorithms in `src/engine/`;
5. let `src/ui/` orchestrate actions without duplicating engine logic;
6. preserve local processing and add no media-upload dependency;
7. add direct edge-case tests for the new state or engine behavior; and
8. document the module and every non-trivial public/mutating method.

To add a camera look, backdrop, sticker or frame, call `registerEffect` from
`src/engine/camera/effects/effects.ts` with a definition (a painter draws with the 2D canvas API
at the size it is given); the trays and the compositor pick it up with no other change.
Shipped effects belong in `src/engine/camera/effects/builtins.ts`, which registers them through
the same call.

A feature that is not ready for everyone goes in `src/experimental/` and is reached
only through the `@experimental` alias, which is empty in the public build. The core
gets a narrow, generic seam for what the feature needs (the camera kit, an overlay
list, a `BackupExtra`) and never the feature's own code, text or data, so the
feature can be tried, changed or removed without touching the editor.

