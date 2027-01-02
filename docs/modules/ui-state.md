# UI and editor state architecture

This guide covers the production TypeScript under `src/ui`, `src/state`, and
`src/experimental`. It describes how React screens, imperative preview/canvas code,
and Zustand state cooperate; the type and media/engine implementations are outside
this module, but their observable inputs and effects are called out where relevant.

## Runtime hierarchy

`App` selects the hash-routed top-level screen and keeps global feedback mounted:

```text
App
├─ Home | Studio | Editor | Camera | CloudExplorer | Newsroom?
├─ ScreenRecorder           (capture and pending recording across routes)
├─ TaskPill                 (useEditor.task)
├─ Toasts                   (useEditor.toasts)
└─ DialogHost               (queued confirmations, prompts and menus)

Home
├─ header: ExperimentalButton? + SettingsButton
├─ update, backup-reminder, install, and codec notices
├─ project/clip actions: New project, Clip studio, Cloud files
├─ Projects: ProjectRow + canvas Cover
├─ Clips: ClipsLibrary
├─ BackupSheet?             (update reminder)
├─ home-dock                (the camera button, fixed at the bottom)
└─ SettingsButton > SettingsSheet > StorageAccountSheet | AppearanceSheet | BackupSheet

Studio
├─ source search or local-file selection
├─ YouTubePlayer | FilePlayer
├─ range/crop/background-removal controls
└─ progress, error, and saved-clip feedback

Camera
├─ .cam-stage: .cam-view (the live canvas) + Stage (touch layer, once ready)
├─ .cam-opening | .cam-problem      (opening status, or a problem with its way out)
├─ .cam-ui
│  ├─ header: TakeBar + close + Readout
│  ├─ .cam-rail: RailButton (flip, camera options, speed, timer, flash, mirror)
│  ├─ countdown
│  └─ .cam-bottom: color-pick hint | Tray + tabs + controls (undo, RecordButton, Next)
└─ .cam-busy                        (while the project is created)

CloudExplorer
├─ header: up/back, title, grid/list, refresh, storage account
├─ breadcrumbs, search, kind chips + "Include subfolders"
├─ body: connect | no-List | error | skeleton | empty | filter/sort row + Item list + "Load more files"
├─ .cx-bar: selection actions, or transfer progress with Cancel
└─ CloudFileSheet? + Cloud filters? + StorageAccountSheet?   (portaled)

Newsroom?                           (Experimental only; elsewhere the route shows Home)
├─ Desk: back + title, show menu + undo/redo, Record, rundown (Review + Record
│  per story), Add story, Scripts, Types, Graphics, Open show in editor
├─ Camera + kit                     (takes the whole screen while recording)
│  ├─ kit.Top: PrompterDock         (over the lens, outside the picture: never recorded)
│  ├─ kit.Strip: SegmentStrip       (the show's stories along the bottom)
│  └─ kit.overlays: news bug, lower third, ticker   (recorded)
└─ LayerSheet stack                 (story | scripts | types | review | prompter | graphics)

Editor
├─ TopBar
├─ Preview
├─ Transport
├─ Timeline
├─ Toolbar
└─ SheetHost
```

Hash routes are parsed as Home, `#/studio`, `#/camera`, `#/cloud`, `#/newsroom`,
or `#/p/<id>`. `#/newsroom` mounts the Newsroom only where the `Newsroom` slot is
set (see "Experimental gating"); everywhere else it shows Home.
`openProject` and `openStudio` push a Home entry so `goHome` can use browser
history. `openCamera`, `openCloud` and `openNewsroom` do the same. Sheets, dialogs
and screen handlers (`useBack`) share the stack in `lib/navigation/overlay.ts`.
Platform Back and Escape dismiss the top surface before anything underneath.
An asynchronous close can open a confirmation without losing its place.
Returning `false` keeps the surface open and restores its history level if
Back consumed it.

The camera exists only to make a project, so it starts one with
`openProject(id, { replace: true })`: the editor takes over its history entry and Back
lands on Home. Cloud files also closes its sheets and awaits `afterClosing()`, but it
pushes the project route and saves the folder/filter/scroll position in that Cloud files
history entry. Back from the editor therefore restores the exact browser position.
`afterClosing()` resolves once the closed sheets and dialogs have unmounted and given
their entries back.
`SettingsButton` does the same before it calls `openCloud` from the storage
sheet's "Browse files" button.

`ScreenRecorder` stops the capture tracks immediately but waits for
`whenBackStackClear` before handing the file to AssetAndy. This keeps an
active export and its finished-video sheet mounted. `openStudioSource`
passes a file and its origin in memory, once: `screen` starts in video mode,
while only `cloud` displays the temporary cloud source notice.

On Android, `ScreenRecorder` uses the `ReelForgeScreenRecording` plugin and
foreground `MediaProjection` service. The service keeps recording while another
app is in view; its notification can stop capture, and a completed cache file is
read through bounded bridge chunks before AssetAndy receives it.

A `reelforgeScreenshot` event reuses the same owner: a browser grabs one frame,
and the Android service waits 5 seconds and writes one PNG. Either result opens
`SnipSheet` rather than AssetAndy. Android measures the screen after the delay
and encodes the PNG off the UI thread. Its private screenshot remains available
until the snip is saved or dismissed, allowing recovery after process recreation.
The snip can be selected by dragging or with labeled percentage inputs; only
a zero-area selection falls back to the whole image. `SaveRecording` keeps its
cancellable job active through both conversion and the Android filesystem write.
On Android the snip sheet stays open until its PNG has been saved successfully.

## Stores and ownership

### `useEditor`

`src/state/editor/store.ts` owns the persistent editor session:

- `project` is the current normalized `Project`; `open` resets editor-local state,
  while `close` flushes saves before clearing it.
- `selectedId` identifies an existing main, overlay, text, or audio item. Every
  apply/undo/redo validates it with `findItem`; invalid selections become `null`.
- `sheet` and `sheetArg` route sheet UI. Root sheets remain open when selection
  changes only if they do not depend on an item; item sheets close.
- `past` and `future` contain at most 100 immutable project snapshots. `apply`
  always runs through Immer and normalization and clears redo for a new edit.
- `merge` coalesces repeated edits with the same key within 1.5 seconds. This is
  used for typing and slider sequences.
- `beginGesture` captures `gestureBase`. Gesture handlers can derive absolute
  values from that immutable start snapshot while the store applies each sample to
  the latest normalized draft. `endGesture` records one undo step only if the final
  project differs from the base. Undo/redo is blocked mid-gesture.
- `zoom` is timeline pixels per second, clamped to 8–800. Its initial value tries
  to fit about 80% of the viewport to project duration.
- `toasts` is a three-entry bounded queue with automatic dismissal. `task` is the
  single global progress operation rendered by `TaskPill`.

Project changes are debounced to IndexedDB for 600 ms. `flushSave`, visibility
changes, page hide, and editor teardown use the newest pending snapshot; failed
writes become error toasts. `useTime` is intentionally separate from `useEditor`
because preview time changes every frame. It stores `time` and `playing`, while
`src/state/editor/runtime.ts` bridges that reactive state to the currently mounted
`PreviewEngine`.

`selectedItem(state)` resolves selection to `{ item, kind, index }`. UI code uses
`useSelected` for a shallow, stable React result and `updateItem` for an undoable
item mutation. Both avoid retaining stale item objects after normalization.

### `useTheme`

`src/state/appearance/theme.ts` owns three values: the saved preference (`system`, `light`,
or `dark`), the resolved `theme`, and the validated `look` (`style`, `accent`,
`corners`). Theme/Look storage failures are non-fatal. Initial state is read once,
`initTheme` applies it at startup, and a media-query listener re-resolves System
changes.

DOM application updates `data-theme`, the `rf-look` style element, and browser
metadata. Native Android additionally updates system bars through a lazy native
import. The plain HTML pre-paint path has a serialized CSS/background copy in
storage; `refreshSavedLook` rebuilds it after app updates.

### `useApp`

`useApp` in `src/state/app.ts` intentionally holds only transient shell state:
service-worker refresh readiness, the browser install prompt, the update
callback, and validated Stable Android release-feed status. Module-level install
listeners preserve an event that occurs before Home mounts and clear it after
installation. Android release checks use actual package/version data and keep
Experimental out of the Stable update path.

## Editor and project lifecycle

1. `Editor` enters `loading` while `getProject` and referenced media assets load.
   Missing/corrupt storage moves to the `missing` recovery screen.
2. Assets trigger asynchronous thumbnail/peak generation. Playback state is reset,
   the normalized project is opened in `useEditor`, and the screen becomes ready.
3. A Home, camera, explorer, or library action can stage files with
   `setPendingImport`; `startProject` in `ui/editor/actions.ts` saves an empty project,
   stages the files (and a playback speed for each) and opens it. `Editor`
   consumes the entry exactly once and passes the speeds to `importAndInsert`. The
   first import's undo snapshots are pruned so a brand-new project cannot be
   undone to an unusable empty state.
4. Once overlays have closed, Android Back cancels pointer handlers, commits
   any active gesture and leaves without undoing edits. Escape never invokes
   this native-only guard. Leaving waits for history cleanup, flushes pending
   saves and routes Home. Editor effect cleanup also closes the store so no
   late load can publish into a later project.
5. Top-bar rename is a normal project edit. The resolution chip re-loads export
   preferences when the export sheet closes, and Save opens the export sheet with
   an auto-started run.

The editor's global keyboard hook ignores form fields and feedback controls,
and suppresses editor commands while `top()?.modal` is true. Buttons in an
idle compact panel keep plain keys such as Space and the arrows, but still
allow Ctrl/Cmd-Z to undo, Ctrl/Cmd-Shift-Z or Ctrl/Cmd-Y to redo, and Ctrl/Cmd-D
to duplicate. Elsewhere Space toggles playback, S splits, arrows seek by frame
or second, Home/End seek to duration bounds, and Delete/Backspace delete.
Escape clears selection only when `depth()` is zero (native-only guards do not
count).

## Selection, sheets, and action flow

`Toolbar` is the action dispatcher. With no selection it renders root tools; with a
selection, `useSelected` supplies the item type, track kind, and index used to build
the available command list. Tool buttons expose active sheets with `aria-expanded`
and binary modes such as keyframes/flip/fill with `aria-pressed`.

Root tools that mean "the clip" resolve `targetMain`: an explicitly selected main
clip, otherwise the main clip under the playhead. Root Media, Audio, Captions,
Stickers, Canvas, and Export sheets are track-independent. Type-specific sheets
are accepted only by `FITS` predicates in `SheetHost`. Transition and existing
text-edit sheets identify their item through `sheetArg`; `SheetHost` closes the
sheet if undo/deletion makes the target invalid.

`ui/editor/actions.ts` is the shared command layer used by toolbar, sheets, gestures, and
keyboard shortcuts:

- project/pending imports and main/overlay insertion;
- video/image/audio construction, library clip insertion, and color clips;
- split, delete, duplicate, rotate, flip, fit, keyframe, extract-audio, soundbite,
  replace, and freeze-frame commands;
- pose sampling/writing, where existing keyframes write at local playhead time and
  unkeyframed items update base transform/opacity;
- reusable-clip encoding and persistence;
- progress, cancellation identity, wake locks, and user feedback.

Commands read `useEditor.getState()` at invocation time so asynchronous callbacks
do not capture stale React state. Operations that load a library clip retain the
project ID and do not insert after the route changed. Destructive or storage-heavy
operations surface errors through toasts or the sheet's retry state rather than
throwing into React.

## Preview, timeline, and gesture semantics

### Preview

`Preview` mounts one `PreviewEngine` for the editor route and registers it in
`state/editor/runtime.ts`. The engine receives the latest project imperatively, reports
play time/state, and exposes frame-space visual `quads`. `Preview` converts quads
to CSS-space selection boxes, corner controls, and guides.

Tap hit testing prefers the current selection, then overlays/text, then main
media. Main taps can select/deselect, while a selected text item can open its
editor. Pointer movement:

- waits past drag slop before manipulating a free visual layer;
- captures the original item/pose/playhead-local time;
- translates movement into normalized frame deltas;
- maps pinch/corner motion to scale and rotation;
- snaps near frame-center axes and quarter-turn rotations with haptics;
- writes keyframed poses at the current local time when keyframes already exist;
- commits one `beginGesture`/`endGesture` history entry.

React refs update selection handles outside render. Engine/render/store effects
perform cleanup, remove the global engine registration, disconnect resize
observation, and dispose canvas resources. Focus mode hides manipulation controls
and makes taps toggle playback.

### Timeline

`Timeline` paints ruler, main track, free lanes, thumbnails, waveform peaks,
selection handles, keyframes, transition markers, reorder/drop feedback, and the
fixed center playhead onto one canvas. `timelinePalette` provides appearance-aware
canvas colors, cached by theme/style/accent/corners because CSS properties are not
available to 2-D drawing code.

Project time maps through:

```text
x = canvasWidth / 2 + (time - playheadTime) * zoom
```

Main-item visual spans allocate half of each transition overlap to each neighbor;
storage timing remains normalized and unchanged. Free items are grouped into
vertical lanes. Empty text/audio lanes draw actionable hints.

Gesture modes are mutually exclusive:

- horizontal drag: scrub with velocity-derived inertia;
- vertical drag over free lanes: vertical lane scroll;
- edge/body handle: trim or long-press move;
- main long press: reorder with an insertion bar;
- second pointer: pinch zoom;
- mouse wheel: time movement, zoom with Ctrl/Cmd, or vertical scrolling.

Trim starts from an immutable original item and snaps to nearby edges while
respecting source and lane bounds. It uses engine peek at the moved edge. Moving a
free item also derives a lane from pointer y; main reorder commits only on release.
Edge autoscroll continues the same gesture while the pointer is near a side. Every
continuous trim/move closes its editor gesture on release or unmount, and
cancellation does not lose the accumulated valid state.

The canvas is keyboard-focusable and acts as an ARIA slider: time updates set
`aria-valuetext`, `aria-valuenow`, and `aria-valuemax`. Thumbnail/wave updates,
window resize, editor store changes, and appearance changes all schedule one
coalesced animation-frame redraw. Listening/observer/animation cleanup is
performed on unmount.

## Sheets and heavy operations

`Sheet` uses the same `Modal` as confirmations, prompts and menus. Each layer
renders in a portal beside the app. Dialogs paint above sheets even if a sheet
mounts later. Idle compact panels leave the preview and transport interactive.
When busy, they block interaction without dimming the preview, so a presenter
can still see the video while recording a voiceover.

Tall sheets, busy sheets and dialogs make the screen and lower layers inert.
The top modal wraps Tab and Shift+Tab and recovers focus if the focused control
disappears. Changing busy state keeps focus on a surviving control. A stable
feedback portal moves into the active modal so live announcements, toast
dismissal and recording controls stay accessible.

The first enabled control receives focus unless the sheet specifies
`initialFocus`, as the text editor does to keep the iOS keyboard open.
Closing restores focus to the nearest surviving opener unless focus has
already moved outside a compact panel. The header, scrim, Escape and Back
all honor the same busy message or close veto.

`DialogHost` renders only the first request in a FIFO queue. Opening a second
dialog does not cancel the first, reset its input or take focus. A prompt
primes the keyboard only when it reaches the front. Only the active request
can advance the queue and resolve its promise. Cancel returns
`false` for `confirmDialog` and `null` for `promptDialog` and `menuDialog`.

- **BackupSheet** is a discriminated state machine for estimate, save, check,
  preview, restore, share, saved, restored, and error. One AbortController at a
  time owns a `holdWakeLock` (taken again after a trip to another app) and
  prevents a new job during cleanup. A backup upload shows "Reconnecting" while
  a dropped block waits to be retried. Its automatic-backup card persists a
  cadence and a currently available Android/Azure destination; the user is told
  that due jobs run only while Reelly? is open. A shared page/Web Lock claim
  keeps manual jobs from overlapping automatic writes in this tab or another
  same-origin tab. Android retains three marked automatic archives under the
  installed package's Documents backup directory; Azure uses three fixed overwrite
  slots under a durably stored per-install actor, so package variants and installs
  do not overwrite one another. The old shared Android backup folder and old
  unscoped Azure slots are not pruned. Only exact package-owned automatic
  `.writing` files at least one hour old are reclaimed; recent, future, or
  unknown-age writers are left alone and temporary files do not count toward
  the three completed archives. Partial restores are retained and Home is
  refreshed from `finally`.
- **CaptionsSheet** derives source eligibility from audible video/voice/music,
  generates locally with progress/cancel, and atomically adds or replaces
  caption text. Existing placement/style survives regeneration.
- **ExportSheet** probes the chosen dimensions, exports in a run generation,
  revokes finished object URLs, supports direct Save auto-start, and can render
  the current playhead as a still.
- **AudioSheet** serializes music/SFX/library insertion. Voiceover first primes
  microphone permission and a meter context, then records from the playhead,
  optionally plays the muted/unmuted preview, downmixes to WAV, and imports a
  voice item. Cleanup restores audio session, tracks, context, and preview mute.
- **Studio** saves full screen recordings to the reusable clip library in the
  Based Edition. Experimental additionally probes local sources, keeps a
  range/crop/background-removal model, and encodes selected ranges. Its
  YouTube iframe only accepts messages from the expected YouTube origin and
  matching content window; local players expose the same pause/time/range
  imperative contract.

Progress `null` means indeterminate. Global `task` covers editor import/export-like
work; sheet-local busy state owns controls and copy where the operation is tied to
a modal lifecycle. Wake locks and screen-on instructions protect long runs, and
abort is cooperative so native buffers and IndexedDB work can settle.

## Camera and cloud screens

Both are full-screen routes that exist to start a project. Neither writes to
`useEditor`: their state is local, and a project exists only once `startProject`
has saved it and the route has been replaced. The camera has one other way in:
another screen can use it through a kit (see "Camera kit"), and then the takes go
to that screen and no project is started.

### Camera

`Camera` makes every decision. The live engine and the child components only
report what happened and render what they are given.

- `LiveState` (look and strength, green screen, backdrop, frame, mirror, and the
  placed stickers and text) lives in `liveReducer` from `engine/camera/state.ts`.
  `useLiveSession` hands each new state to the session with `setState`. Where an
  item is drawn stays in a `QuadStore` outside React, so a drag redraws the
  selection box rather than the screen.
- Everything else is local state: the recorded `takes` (mirrored in a ref for async
  callbacks), the saved preferences (`rf-camera`, read with `loadPrefs` and cleaned
  by `cleanPrefs`), speed, the open tray, the selection, the text draft, the
  countdown, color-pick mode, and the `leaving` and `starting` flags.
- `useLiveSession` builds one `LiveSession` per mount and opens the front camera.
  It returns `ready`, `facing`, `canFlip`, `canTorch`, `cutout`, `recording` and
  the quads. A failure to start becomes a `problem` classified by
  `classifyLiveError`, with a way out: Try again when a retry can help, Pick a
  video instead, and Use your takes when some exist. A missing microphone only
  toasts, since a take may be silent. Unmounting calls `dispose`, which stops the
  recorder, the camera and mic tracks, the matte loop and the wake lock.
- Effects live in trays: Looks, MagicMirror, Green screen, Stickers, Text and Frames on the tab
  bar, Speed and Timer from the side rail. The trays read the effect registry
  through `useEffects`, so an effect added with `registerEffect` appears without a
  screen change. `Stage` is only the touch layer: it hit-tests the quads and
  reports select, raise, move, remove, edit, and a tapped color.
- While recording or counting down the screen is `busy`. Speed, Timer and Delete
  last are disabled, but Flip, Flash, Mirror and every effect tray stay live, which
  is how the picture is edited while filming. `MAX_ITEMS` caps stickers and text.
  There is no total duration cap. `cleanPrefs` ignores the old `limit` field
  but keeps the countdown and optional `stopAfter` timer. The readout adds up
  playback time, and each segment of `TakeBar` tracks its share of that total.
- Color picking (the pipette in `GreenTray`) hands the session `pictureOnly(state)`
  in place of the state, so the person taps the cloth in the camera's own picture
  rather than the keyed result. The side rail is hidden so the whole frame can be
  tapped, and the pipette is disabled while filming, because a take records what
  the session draws. A tap calls `sampleColor` and sets the key color, which
  retunes the key's strength and softness (see "Live camera path" in `engine.md`).
- Back undoes the innermost thing first: color picking, the countdown, the
  recording (it stops the take), the open tray, the selected item, then a "Discard
  this recording?" confirmation when any take exists, and only then leaves with
  `goHome`. It is registered with `useBack(!leaving && !starting, back)`. The X
  button (`close`) is the short way out: it ends only a pick, a countdown or a take
  in progress, then goes straight to the same confirmation, or leaves at once when
  no take exists.
- Next calls `finish`: put the trays away, stop the take, then `launch` the take
  files with `takeSpeeds`, so a slow or fast take keeps its speed. `launch` awaits
  `afterClosing()` before `startProject(files, { speeds, replace: true })`, and
  clears `starting` if the project could not be created so the person can try
  again. "Pick a video instead" takes the same path with picked files and no speeds.

### Camera kit

`Camera({ kit })` lets another screen use the camera. `#/camera` passes no kit, so
the camera a person opens from Home is unchanged. A `CameraKit`
(`ui/camera/kit.ts`) is a few callbacks and parts: the camera still decides
everything about recording, and the kit only receives what happened.

- **Takes.** Each finished take goes to `kit.onTake` and the camera keeps nothing
  of it, so there is no `takes` list to take to a project. `kit.onBegin` runs in
  `beginTake` once `startTake` has succeeded. A take shorter than `MIN_TAKE`
  (0.5 s) is dropped by the session with a notice and never reaches `onTake`.
- **Leaving.** The button that says `kit.doneLabel` takes Next's place, and Back
  and the X unwind in the same order as the plain camera (a pick, the countdown, a
  recording, the tray, the selection). The last step is `handBack` rather than the
  "Discard this recording?" question, because the kit keeps its takes: put the
  trays away, stop a take in progress and await its file reaching `onTake`, await
  `afterClosing()`, then `kit.onExit`. In the problem state "Pick a video instead"
  reads "Close the camera", since there is no project to start from a picked file.
- **What goes.** The `TakeBar`, the Speed rail button and "Delete the last take",
  because the kit records at normal speed and keeps its own takes. The Readout,
  Timer, Flip, Options, Flash, Mirror and every effect tray stay.
- **`Top` and `Strip`.** Components given `{ recording, counting }`. `Top` is drawn
  in `.cam-top` under the close button and clock, which on a phone is where the
  lens is, and `Strip` at the top of `.cam-bottom`, above the tray and tabs. They sit
  over the camera but outside the picture, so nothing in them is ever recorded.
  They must be the same component every render or they remount, and they take
  touches with `pointer-events: auto`, because the camera's controls let touches
  through to the picture. Both are left out while the camera has a problem or a
  color is being picked.
- **`overlays`.** The kit's `LiveOverlay`s reach the session through the fourth
  argument of `useLiveSession`, which is `undefined` while a color is picked so the
  graphics step aside. Unlike `Top` and `Strip`, they are drawn into the picture,
  so they are in the preview and in every take (see "Live camera path" in
  `engine.md`).
- **`look`.** Each new `CameraKitLook` object dispatches a `preset` with its
  `LivePicture` once, replacing what was chosen before. The person can change the
  picture afterwards, the camera's saved settings (`rf-camera`) are untouched, and
  the mirror is left alone. `onPicture` receives `pictureOf(state)` when the camera
  opens and whenever the look and its strength, the makeup, the cutout, the
  backdrop, the frame or the zoom and framing change, so a kit can keep the picture
  as a look.

### Cloud explorer

`CloudExplorer` is read-only: it lists, previews and downloads, and never writes
to the container.

- The connection comes from `readCloudConnection` and is read again when
  `StorageAccountSheet` closes. On mount, with no connection yet, it also awaits
  `restoreCloudConnection`, because a cold start can open the explorer before
  Android has handed back a kept sign-in. If the account or container changed, the folder,
  scope, selection and search reset. Listing is attempted only when
  `canListCloudFiles` allows it; otherwise a no-List state explains how to make a
  SAS with Read and List.
- One effect lists whenever the connection, `prefix`, scope or a refresh counter
  changes, and aborts the previous request. A listing is one page: a `/`
  delimiter gives the folders and files of one level, "Include subfolders" passes
  `null` for a flat view, and "Load more files" follows `nextMarker` and merges the
  page with `mergeEntries`. Search, the kind chips and the sort order run over
  what has loaded, and the count says "so far" while more remains.
- Opening a folder sets `prefix` and clears selection and search. One `useBack`
  entry stands for "inside a folder", so Back goes up a level before it leaves. In
  grid view the folders are a compact `.cx-folders` strip above the thumbnails, so
  the files keep the screen; in list view they are rows.
- Read state is the literal enum pair `read`/`unread`, stored in device-local cloud
  activity. Unseen files default to `unread`; successful downloads and accepted project
  starts mark them `read`. The filter icon's sheet combines **View Unread** with the
  date picker. The default checked state filters out read files without deleting them.
  Shared-library activity distinguishes asset versions, so a replacement appears unread.
  A record saved before versions were tracked keeps its Downloaded and Project created
  badges but stays unread, because it cannot be tied to one revision.
- Selection is a set of blob paths. The circle toggles a file. Once anything is
  selected a tap on any file toggles it; with nothing selected it opens
  `CloudFileSheet`. `Item` is memoised so transfer progress does not redraw a long
  listing. `Thumb` resolves a real image or first frame only near the screen: direct
  SAS links are used as-is, while shared-library files use a short-lived, asset-scoped
  grant. A failed shared-library preview can request a fresh grant and restore its playback
  position. Direct Microsoft sign-in alone falls back to an icon in the list.
- Transfers run through `cloudTransfer.ts` under one `AbortController`
  (`transferAbort`), which also aborts on unmount. The `.cx-bar` shows the
  selection's count and size with Start project and Download, or, during a
  transfer, the file name, its place in the set, the percentage and Cancel. A
  download that finds files gone from the container says so and refreshes the list.
- Start project accepts only videos and photos (`isVisual`) and confirms above
  1 GiB. It then closes any sheet, awaits `afterClosing()`, writes the current
  folder/filter/anchor/scroll state to `history.state`, and calls `startProject`
  without `replace`. An accepted start marks the retained files read; Back from the
  editor restores the Cloud files entry and its saved position.

## Appearance and theming

`appearance.ts` is the pure source of truth for style palettes, corners, accent
names, look validation, contrast adjustment, storage serialization, and override
CSS. `StyleDef` defines light/dark surfaces plus a contrast target. `accentSet`
preserves hue/saturation while moving lightness enough to satisfy text, filled
button, and selection contrast. The high-contrast style requests AAA contrast;
other styles request AA.

`themeTokens` and `sharedTokens` emit overrides only when a value differs from
the stylesheet. `lookCss` has a deliberately small character/literal vocabulary
because its serialized form can be read and applied by the pre-paint HTML path.
`SettingsButton` opens `SettingsSheet` in a body portal and routes its Azure
storage account, Appearance and Back up and restore rows into their sheets.
`StorageAccountSheet` offers Microsoft sign-in on Android and a container SAS
alternative. The Microsoft form asks for the container URL and application
(client) ID; the directory (tenant) ID sits under a disclosure and may stay empty
because `connectMicrosoftStorage` discovers it. Remembered details turn the form
into a one-tap reconnect card with "Use different details". On the full form,
"Stay signed in" both remembers the details and asks Android to keep the sign-in
encrypted. From the reconnect card the details stay remembered and the toggle only
decides whether to keep the sign-in. It starts on only when the remembered details
say the person chose it (`staySignedIn`): details saved by an earlier version,
whose toggle promised no tokens on disk, start it off. Access tokens stay
memory-only. Browser SAS storage is page-memory only, never local or session
storage: a reload or tab close drops it. Android SAS storage is app-session/device
opt-in. The sheet verifies
access, asks `restoreCloudConnection` on mount for a kept sign-in, and uploads
selected files sequentially under `holdWakeLock`. While a dropped block waits to
be retried, its busy text says "Reconnecting". A file that still fails keeps it
and the files after it as `pending`, so one button sends only those; a
`signed-out` failure returns to the sign-in form with the files still pending. Its optional `onBrowse` adds a "Browse
files" button, which `SettingsButton` wires to close the sheet, await
`afterClosing()` and call `openCloud`; the SAS hint asks for List as well as Read,
Create and Write so the explorer can list the container. `BackupSheet` uses
the same connection for explicit backup uploads. The appearance miniature and
style tiles call the same derivation functions as the live page. `CanvasSheet` is
a separate editor canvas/background control and should not be confused with app
appearance.

The camera is dark whatever theme the app is in, because it sits over a live
picture. The `.cam` rule redeclares the dark surface, text, line, scrim and shadow
tokens, so the shared sliders, segments, switches and buttons inside it follow
without changes. It points `--accent` at `--accent-bright` so a chosen accent
color still reads on black. Corner radii of 5px or more inside it are still
written `calc(Npx * var(--rs))`, since `corners.test.ts` checks the whole
stylesheet.

`timelineTheme.ts` converts the same `Look` into canvas-only colors, deriving grip,
surface, transition-marker, and drop colors while caching by all appearance
inputs. Corner scale applies to larger radii in both CSS and canvas.

## Newsroom

The Newsroom (`experimental/newsroom/`) is where a presenter plans a show and films
it story by story with a teleprompter. It is reached only through the `Newsroom`
slot of `@experimental` and films with the app's own camera, so the rest of the app
knows it only through a few generic seams: the camera kit, the engine's overlays and
`LivePicture`, `BackupExtras`, and the route. Its text, styles and data stay inside
its folder.

- **Screen.** `NewsroomScreen` is in one of two modes. The desk is a `.studio`
  page: a back button (`goHome`), the show's name (its menu switches, creates,
  renames and deletes shows), undo and redo, and a one-line count of stories and
  planned and recorded time. Below it are a Record button for the open story, the
  rundown, where a story opens its sheet and has its own Record and Review
  buttons, Add story, Scripts, Types and Graphics, and "Open show in editor" once
  something is recorded. Record switches to the camera mode, which renders
  `<Camera kit={kit} />` in place of the desk, so the desk can't be scrolled
  behind it. `kit.onExit` closes every sheet and puts the desk back where it was
  scrolled. "Open show in editor" builds the files with `assemble` and starts a
  project through `startProject` without `replace`, so Back from the editor lands
  on the desk.
- **Sheets.** The story, scripts, types, review, teleprompter and graphics sheets
  are the app's own `Sheet`, kept as a stack of `Layer`s that `NewsroomScreen`
  draws itself, outside the camera: the camera is a layer of its own, and a sheet
  inside it would be drawn under it. When a story opens its script, the portal
  hides the story sheet and its scrim without unmounting the sheet or dropping
  its Back entry. Over the camera, compact tools like the teleprompter can stay
  open under the Done button. The graphics sheet closes
  when a take starts, because a take is filed under the graphics it began with.
- **State.** `useNewsroom` (Zustand) holds the shows, scripts, take details,
  rundown types, prompter and graphics preferences, saved looks and the open show
  and story. All of it is saved to the Newsroom's own IndexedDB database,
  `reelforge-newsroom` (`db.ts`, version 1), kept apart from the editor's
  `reelforge` database so the editor's schema never changes: `shows`, `scripts`,
  `takes` (details, indexed by `showId` and `storyId`), `takeBlobs` (the video
  under the same id, so listing takes never reads a video) and `settings`. Writes
  go through one queue, and a change that spans records is one transaction. An
  edit to a show is saved a moment after the last one, and at once when the app is
  hidden (`flushSaves` on `visibilitychange` and `pagehide`). Undo and redo cover
  shows, scripts and types; looks and takes are not part of them.
- **Filming.** `newsroomKit` is the `CameraKit`: `Top` is the `PrompterDock`,
  `Strip` is the `SegmentStrip`, and `doneLabel` is "Done". `onBegin` calls
  `beginTake`, which captures the show, story and card the take is for, and
  `onTake` calls `finishTake`, which files the take under that binding, so the
  story can't change under a take. While recording or counting down the strip
  shrinks to "Story N of M" and the slug; between takes a tap on a story chooses
  what the prompter reads and which story the next take belongs to.
  `finishTake` makes a `TakeMeta` marked current, with a `StoryCard` of the story
  as it was filmed (graphics included), and keeps the file in memory as an
  `UnsavedTake` until IndexedDB has it, so a failed save can be retried
  (`retryTake`) or let go (`discardTake`) from the notice on the strip and the
  desk. A take that matches no story is dropped with a notice. Recording a story
  again keeps its earlier takes; Review chooses the current one
  (`setCurrentTake`), marks it refined (`setRefined`, which makes the story Ready)
  or deletes it. `assemble(show, takes)` gives the editor each story's current
  take in rundown order, named `NN slug.ext` so a gap shows in the numbering, and
  counts a take it cannot read as `missing`.
- **Teleprompter.** `PrompterDock` is a DOM overlay under the lens, drawn as
  `kit.Top`, so it is never in the picture. Its position and progress bar are refs
  moved by `requestAnimationFrame` because they change every frame, and
  `prompter.ts` turns the speed in words a minute into pixels a second from the
  height of the script and its word count. Starting a take or its countdown
  rewinds it, and it plays by itself when `autoStart` is set. A tap plays or
  pauses, a drag moves it by hand, and the wheel and the arrow, paging, Home, End
  and Space keys work too. With reduced motion it neither scrolls nor autoplays:
  Earlier lines and Later lines page it by hand.
- **Graphics.** `graphics.ts` is the data: `GraphicsPrefs` (the theme, Classic or
  Glomerulus, the bug's network name, a slogan, the ticker's tag, speed and
  headlines), `graphicsFor(story, prefs, show)` for a story's `GraphicsSnapshot`
  (bug, lower third and ticker), and `SavedLook`s. With no headlines typed, the
  ticker runs the headlines of the show's own stories. `graphicsPaint.ts` draws
  them as `LiveOverlay`s, in strips across the middle of the 720 by 1280 frame,
  clear of the edges where short-video apps put their own captions. `useOverlays`
  waits for the fonts, memoizes the bug, the lower third and the ticker
  separately, so typing a presenter's name leaves the ticker crawling, and returns
  a stable list for `kit.overlays`. `useStyleOverlays` draws all three with sample
  words for the Graphics sheet's preview. A look is a `LivePicture` saved with a
  name; a story with a look is filmed in it (`kit.look`), and one without leaves
  the camera as it was.
- **Backup.** `backup.ts` is the Newsroom's `BackupExtra` in
  `Experimental.BackupExtras` (see "Backup container and restore semantics" in
  `lib.md`): scripts, shows, takes with their video, and settings, restored by
  merging.

## Accessibility and cleanup assumptions

- Sliders, segmented controls, toggles, color swatches, progress bars, sheets,
  dialogs, and menus expose roles/pressed/checked/values as applicable.
- Hidden decorative icons use `aria-hidden`; purpose-bearing icon-only buttons
  have explicit labels. Sheet titles are linked with `aria-labelledby`.
- Pointer interactions have keyboard equivalents where selection/content is
  user-editable (slider arrows, crop-box arrows, global editor shortcuts).
- Native `<video>`/`<audio>` controls remain available for finished/source preview.
- The camera names its buttons for what they do now: the record button reads
  Start recording, Cancel countdown or Stop recording. Rail buttons expose
  `aria-pressed` and `aria-expanded`, and a tab points at its open tray with
  `aria-controls`. The take bar is decorative, so one polite live region says
  "Recording", the countdown and the take count. The explorer's folder path is a
  labelled `nav` that marks the current folder with `aria-current`, its select
  circles are pressed-state buttons named for the file, and the listing is
  `aria-busy` while it loads.
- The Newsroom's controls on the desk and while filming are at least 44 px high and
  wide; its sheets use the app's shared chips, segmented controls and sliders at
  their usual sizes. Every sheet is a `dialog` and closes on Escape. The segment
  strip marks the open story with `aria-current` and names each one for its place,
  type and status, such as "Story 2, Top story, Draft". The teleprompter is a
  labelled `section` with a labelled "Script" group that takes the keyboard, and
  its dots, progress bar and time left are `aria-hidden`. Notices are
  `role="status"` or `role="alert"`, toggles use `aria-pressed`, and `newsroom.css`
  has no animation or transition of its own. With reduced motion the
  teleprompter pages by hand instead of scrolling.
- Browser object URLs, resize/media listeners, history entries, wake locks, audio
  tracks/contexts, meters, animation frames, autoplay observers, and preview
  engines are owned by the effect or job that creates them and cleaned up on
  replacement, unmount, or abort. The same holds for the camera session (recorder,
  camera and mic tracks, matte loop) and for an explorer listing or transfer, and
  for the teleprompter's animation frame and the review sheet's video URL.
- Async effects use live/alive/project-ID/run-ID checks before publishing to
  avoid stale route, file-picker, model, or export responses.

## Experimental gating

`src/experimental` is shape-compatible in both builds:

- Experimental builds resolve `@experimental` to `index.ts`, which exposes
  `ExperimentalButton`, the Newsroom and the Newsroom's backup data.
- Public/non-experimental builds resolve it to `off.ts`, where `HomeButton` and
  `Newsroom` are `null` and `BackupExtras` is empty.
- The `Experimental` and `ExperimentalFeature` interfaces keep the alias contract
  identical. `FEATURES` is curated in `features.ts` and should list only behavior
  that is ready to try.
- The `Newsroom` slot is `{ Screen, HomeButton }` or `null`. Home draws
  `Newsroom.HomeButton` among its actions and `App` mounts `Newsroom.Screen` for
  `#/newsroom`, so where the slot is `null` there is no button and the route shows
  Home. `BackupExtras` is the list of `BackupExtra`s (see `lib.md`) that a backup
  carries and a restore merges back; `backupStore` reads it when a backup starts,
  not when the module loads, because the slot's code may import `backupStore`
  back. The rest of the app takes the Newsroom's needs through generic seams
  only: the camera kit, the engine's overlays and `LivePicture`, and
  `BackupExtras`. Only `index.ts` may import the Newsroom's code, and
  `rf-experimental-only` fails any other build that loads it, `off.ts` aside.
- `ExperimentalButton` portals `ExperimentalSheet` to `document.body`, explains
  build/project isolation, lists the available features, and reports the build ID.

## File, component, and action index

### State

| File | Main exports and responsibilities |
| --- | --- |
| `state/app.ts` | `useApp`, install/PWA/Android update shell state, `BeforeInstallPromptEvent` |
| `state/editor/store.ts` | `useEditor`, `useTime`, `SheetId`, project history/selection/sheet/zoom/toast/task actions, `flushSave`, `selectedItem`, imperative `toast` |
| `state/editor/runtime.ts` | `setEngine`, `getEngine`, `duration`, `seek`, `now`, `togglePlay`, `pause` |
| `state/appearance/appearance.ts` | `Look`, style/corner definitions, look parsing/merging/serialization, accent contrast, token/CSS generation |
| `state/appearance/theme.ts` | `useTheme`, preference resolution, storage, DOM/native appearance commit, `initTheme` |

### Screens, shared UI, and canvas components

| File | Main exports and responsibilities |
| --- | --- |
| `ui/home/Home.tsx` | `Home`, update/install/backup notices, project rows/covers, new-project handoff, Cloud files tile, bottom camera dock |
| `ui/editor/Editor.tsx` | `Editor`, `leave`, top bar/transport/time, editor keyboard shortcuts |
| `ui/Studio.tsx` | `Studio`, local source discovery, crop/range/save, plus YouTube playback and time marking |
| `ui/camera/Camera.tsx` | `Camera` (with an optional `kit`), recording/effect/take state, tray and back handling, finish and project launch, or hand-back to a kit |
| `ui/cloud/explorer/CloudExplorer.tsx` | `CloudExplorer`, paged folder listing, search/filter/sort, selection, cancellable download and start-project transfers |
| `ui/cloud/explorer/CloudFileSheet.tsx` | `CloudFileSheet`, file details, on-demand preview, download and start-project actions |
| `ui/editor/Preview.tsx` | `Preview`, engine lifecycle, frame hit testing, selection overlay and pose gestures |
| `ui/editor/timeline/Timeline.tsx` | `Timeline`, canvas drawing, scrub/zoom/scroll, trim/move/reorder and cleanup |
| `ui/editor/Toolbar.tsx` | `Toolbar`, root/item tool descriptors and shared command dispatch |
| `ui/editor/actions.ts` | import/insert, selection-edit, audio/pose/keyframe, freeze/replace/library/save commands; `startProject`, `setPendingImport`, `takePendingImport` |
| `ui/library/Clips.tsx` | `ClipsLibrary`, folder/search/filter management, clip preview/share/save/new-project actions |
| `ui/settings/BackupSheet.tsx` | `BackupSheet`, cancellable save/check/share/restore state machine |
| `ui/cloud/accounts/StorageAccountSheet.tsx` | `StorageAccountSheet`, Azure container connection, optional Browse files entry and explicit file uploads |
| `ui/settings/AppearanceSheet.tsx` | `AppearanceSheet`, style/accent/corner previews and controls |
| `ui/shared/BackgroundRemovalControls.tsx` | controlled color/subject cutout settings and model progress |
| `ui/settings/SettingsButton.tsx` | header settings entry point, storage status, body-portal settings flows, and the hand-off to Cloud files |
| `ui/shared/Modal.tsx` | Shared portal, focus handling, background isolation, scrim and overlay registration |
| `ui/shared/common.tsx` | `useSelected`, `updateItem`, `Sheet`, `Slider`, segmented/swatch/toggle/progress controls, preference persistence |
| `ui/shared/dialog.tsx` | `confirmDialog`, `promptDialog`, `menuDialog`, `DialogHost` |
| `ui/editor/timeline/timelineTheme.ts` | canvas palette and contrast/corner derivation |

### Camera components

| File | Main exports and responsibilities |
| --- | --- |
| `ui/camera/useLiveSession.ts` | `useLiveSession`, `LiveCamera`, `QuadStore`: one `LiveSession` per mount, open/flip/torch/retry, problem classification, disposal; hands the session a kit's overlays |
| `ui/camera/kit.ts` | `CameraKit`, `CameraKitState`, `CameraKitLook`: how another screen uses the camera (its `Top` and `Strip` parts, overlays, look, take and exit callbacks) |
| `ui/camera/controls/Stage.tsx` | `Stage`: touch layer for drag, pinch, raise, remove, edit and color pick over the live picture |
| `ui/camera/controls/Controls.tsx` | `TakeBar`, `Readout`, `RecordButton`, `RailButton`, `TabButton`, `TRAY_ID` |
| `ui/camera/controls/Tray.tsx` | `Tray`, `Tiles`, `Tile`: the shared tray frame and effect tiles |
| `ui/camera/effects/EffectTrays.tsx` | `useEffects` (registry as external store), `LooksTray`, `FramesTray`, `StickersTray` |
| `ui/camera/effects/GreenTray.tsx` | `GreenTray`: Off, Green screen or Auto cutout, key color with an eyedropper (off while filming), backdrop tiles (and a photo or video of your own), fine-tune sliders |
| `ui/camera/effects/TextTray.tsx` | `TextTray`, `TextDraft`, `EMPTY_DRAFT`: type text, pick a preset from the editor's `TEXT_PRESETS`, change placed text; an unplaced draft survives closing the tray |
| `ui/camera/controls/TimerTray.tsx` | `TimerTray`, `SpeedTray`: countdown, stop-after and per-take speed |
| `ui/camera/preview.ts` | `tileArt`: the swatch or art each effect tile shows |

### Editor sheets

| File | Main exports and responsibilities |
| --- | --- |
| `ui/editor/SheetHost.tsx` | `SheetHost`, target predicates, invalid-target closure and sheet routing |
| `ui/editor/media/MediaSheet.tsx` | project/library/fresh media and color insertion for main/overlay |
| `ui/editor/audio/AudioSheet.tsx` | music, saved/SFX audio, original sound toggle, microphone voiceover |
| `ui/editor/canvas/CanvasSheet.tsx` | project aspect, all-main-clip fit, background blur/color |
| `ui/editor/text/CaptionsSheet.tsx` | local transcription, caption options/style/replacement, SRT export/delete |
| `ui/editor/media/CropSheet.tsx` | source still loading, color picking, fractional crop geometry/pointer and keyboard edit |
| `ui/editor/export/ExportSheet.tsx` | `resolutionLabel`, `shareOrDownload`, `ExportSheet`, capability/progress/export/still states |
| `ui/editor/audio/SoundbiteSheet.tsx` | source-range validation, audio-track insertion, encoded-file sharing/download |
| `ui/editor/media/ClipSheets.tsx` | speed, volume, animation, filter previews, adjust, motion, mask, opacity, background removal, color, transition |
| `ui/editor/text/TextSheets.tsx` | `presetStyle`, `PresetTiles`, `TextEditSheet`, `TextStyleSheet`, `StickerSheet` |

### Experimental

| File | Main exports and responsibilities |
| --- | --- |
| `experimental/types.ts` | `ExperimentalFeature` and build-neutral `Experimental` contract, including the `Newsroom` and `BackupExtras` slots |
| `experimental/features.ts` | ordered feature list |
| `experimental/ExperimentalSheet.tsx` | `ExperimentalButton` and portal feature sheet |
| `experimental/index.ts` | experimental build implementation of the alias; sets `Newsroom` and `BackupExtras` |
| `experimental/off.ts` | public/off build implementation of the alias; `Newsroom` is null and `BackupExtras` is empty |
| `experimental/newsroom/NewsroomScreen.tsx` | `NewsroomScreen`: desk and camera modes, the sheet stack (`Layer`), the kit it gives the camera, and looks taken on and saved |
| `experimental/newsroom/NewsroomButton.tsx` | `NewsroomButton`: Home's button, through `openNewsroom` |
| `experimental/newsroom/Desk.tsx` | `Desk`: the show menu, the rundown (Record and Review per story), Add story, Scripts, Types, Graphics, "Open show in editor" |
| `experimental/newsroom/recording/newsroomKit.ts` | `newsroomKit`: the `CameraKit` with the prompter, the segment strip, `onBegin`/`onTake` into the store |
| `experimental/newsroom/recording/SegmentStrip.tsx` | `SegmentStrip`: the stories along the bottom of the camera, locked to a line while a take runs |
| `experimental/newsroom/prompter/PrompterDock.tsx` | `PrompterDock`: the teleprompter over the camera and outside the picture |
| `experimental/newsroom/prompter/prompter.ts` | `PrompterPrefs`, `WPM`, and the pure scroll, speed and paging math |
| `experimental/newsroom/scripts/StorySheet.tsx`, `experimental/newsroom/graphics/StoryGraphics.tsx` | `StorySheet`: a story's details, script and look; `StoryGraphics`: its bug, lower third and ticker toggles |
| `experimental/newsroom/scripts/ScriptsSheet.tsx`, `experimental/newsroom/scripts/TypesSheet.tsx`, `experimental/newsroom/prompter/PrompterSheet.tsx` | the script library, the rundown types, and the teleprompter's settings |
| `experimental/newsroom/recording/ReviewSheet.tsx` | `ReviewSheet`: watch a story's takes, choose the current one, mark it ready, delete, open one in the editor |
| `experimental/newsroom/graphics/GraphicsSheet.tsx` | `GraphicsSheet`: theme, names, ticker and saved looks, over a preview drawn by the recording's painters |
| `experimental/newsroom/parts.tsx`, `context.ts`, `useReducedMotion.ts` | shared pieces (`StatusChip`, `UndoRedo`, `UnsavedNotice`, `NameField`), the actions context, the reduced-motion hook |
| `experimental/newsroom/store.ts` | `useNewsroom`, `flushSaves`, `refreshFromStorage`, `activeShow`, `activeStory`: state, undo, the save queue, the take lifecycle |
| `experimental/newsroom/storage/db.ts` | the `reelforge-newsroom` IndexedDB (`shows`, `scripts`, `takes`, `takeBlobs`, `settings`) and its transactions |
| `experimental/newsroom/model.ts` | pure data: shows, stories, scripts, rundown types, takes, `LIMITS`, `statusOf`, sanitizers |
| `experimental/newsroom/graphics/graphics.ts`, `experimental/newsroom/graphics/graphicsPaint.ts`, `experimental/newsroom/graphics/useOverlays.ts` | graphics data and looks; the painters and their strips as `LiveOverlay`s; the stable overlay lists |
| `experimental/newsroom/recording/assemble.ts` | `assemble`, `assembleTake`: a show's current takes as the files the editor takes |
| `experimental/newsroom/storage/backup.ts` | `newsroomBackup`: the Newsroom's `BackupExtra` |
| `experimental/newsroom/newsroom.css` | the Newsroom's styles, kept out of the core stylesheet |
