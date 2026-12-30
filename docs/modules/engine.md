# Reelly? engine

The engine is the browser-side runtime that turns a project timeline into live
preview, encoded video, still images, captions, and standalone audio/video
clips. It also runs the in-app camera (`camera/`), which composes and records
through the same compositor. It deliberately keeps timeline semantics in
`rendering/scene.ts`, GPU behavior in `rendering/gl.ts`, and decode/mix/encode ownership in
specialized modules so preview and export share composition rules without
sharing mutable timing state.

## Responsibilities and boundaries

| File | Responsibility |
| --- | --- |
| [`rendering/scene.ts`](../../src/engine/rendering/scene.ts) | Resolve timeline/project state at one time into compositor layers and editor hit quads. |
| [`rendering/gl.ts`](../../src/engine/rendering/gl.ts) | Upload textures and execute the WebGL layer, blur, and transition shaders. |
| [`rendering/preview.ts`](../../src/engine/rendering/preview.ts) | Drive the editor at animation-frame cadence, coordinate video slots, and attach previews/cutouts. |
| [`audio/audio.ts`](../../src/engine/audio/audio.ts) | Decode source audio, mix timeline windows, schedule live playback, and encode AAC/WAV support data. |
| [`export/export.ts`](../../src/engine/export/export.ts) | Render a stable project snapshot sequentially into MP4 or a single image. |
| [`captions/captions.ts`](../../src/engine/captions/captions.ts) | Prepare speech audio, coordinate ASR, normalize/group words, style captions, and export SRT. |
| [`captions/captions.worker.ts`](../../src/engine/captions/captions.worker.ts) | Own the Whisper pipeline, segment PCM, and post timed words. |
| [`background/background.ts`](../../src/engine/background/background.ts) | Main-thread matte cache/status/cancellation coordinator and RGBA source sampler. |
| [`background/background.worker.ts`](../../src/engine/background/background.worker.ts) | Own the quantized segmentation model and serialize image inference. |
| [`export/clip.ts`](../../src/engine/export/clip.ts) | Transcode trimmed/cropped clips, packet-mux separate downloads, and create poster frames. |
| [`audio/soundbite.ts`](../../src/engine/audio/soundbite.ts) | Validate suggested ranges and encode extracted audio as M4A or WAV. |
| [`audio/sfx.ts`](../../src/engine/audio/sfx.ts) | Procedurally build effects, render offline audio, and import them through the media library. |
| [`camera/session.ts`](../../src/engine/camera/session.ts) | Own the camera and microphone, draw each live frame through `Compositor`, and record that canvas as takes. |
| [`camera/rendering/scene.ts`](../../src/engine/camera/rendering/scene.ts) | Pure: turn a `LiveState` and its textures into one compositor `FrameSpec` plus hit-test quads. |
| [`camera/state.ts`](../../src/engine/camera/state.ts) | Everything switched on in the camera as plain data and a reducer, plus the drag/pinch pose math, and a `LivePicture` a screen can keep and take on again. |
| [`camera/rendering/overlay.ts`](../../src/engine/camera/rendering/overlay.ts) | Pure: the `LiveOverlay` graphics a screen draws over the live picture, and where each one lands in the frame. |
| [`camera/effects/effects.ts`](../../src/engine/camera/effects/effects.ts), [`camera/effects/builtins.ts`](../../src/engine/camera/effects/builtins.ts) | The effect registry (`registerEffect`) and the looks, backdrops, stickers and frames registered through it. |
| [`camera/rendering/painted.ts`](../../src/engine/camera/rendering/painted.ts) | Keep one canvas per painted effect and repaint it only when it must. |
| [`camera/takes.ts`](../../src/engine/camera/takes.ts) | Playback durations, countdown and timer preferences, recorder format choice and take file naming. |
| [`camera/errors.ts`](../../src/engine/camera/errors.ts) | Classify why the camera cannot open into a problem the screen can show. |

## One frame: scene model to pixels

`rendering/scene.ts` does not issue WebGL work or read a clock, although its provider and
text cache may perform owned decoding/cache side effects. `buildFrame(project,
t, context)`:

1. Uses `activeMain` to select one active main item or two transition pages.
2. Resolves `restPose` and `itemPose` from keyframes, motion, and bounded
   entrance/exit animations.
3. Calls the supplied `FrameProvider` for synchronous frame lookup. A missing
   frame is represented by `null`; it does not block the scene builder.
4. Converts intrinsic dimensions, crop, fit, flip, masks, filters, chroma key,
   and optional subject matte into a `DrawLayer`.
5. Adds main pages first, then active overlays and text in lane order. Text is
   supplied by `TextCache`, whose appearance signature avoids repeated
   rasterization.
6. Returns `{ spec, quads }`. `spec` is GPU input; `quads` use frame-pixel
   geometry for editor hit tests. Selection quads use the stable rest pose
   during in/out animation.

`Compositor.render` then binds a reusable VAO and:

- renders each page to the canvas or to page framebuffers;
- creates an enlarged, low-resolution blurred background when a main item does
  not cover the frame;
- composites a transition in `TRANS_FS` when two pages are present;
- draws overlays/text after the transition; and
- periodically evicts long-unused textures.

`TexRef.version` is the invalidation contract. Preview video slots increment a
version whenever their canvas changes, `TextCache` increments one when a
signature changes, the live camera bumps one for every frame it draws and
`PaintedCache` one for every repaint, and export frame providers issue versions
as they advance. The compositor therefore avoids uploading unchanged browser
objects.

## Editor preview path

The normal interactive control flow is:

```text
PreviewEngine.play()
  -> AudioPlayback.start(t)                   (master clock and audio pump)
  -> renderNow()
       -> maybeDraw(slots)                     (copy ready video to canvases)
       -> buildFrame(... provider ...)
            -> videoFrame(item, sourceTime)  (record wants / read warm frames)
            -> imageFrame(item)               (media cache lookup)
       -> Compositor.render(spec)
       -> syncSlots(project, t)               (seek/play/preroll/evict)
  -> requestAnimationFrame(loop)
```

`PreviewEngine.loop` takes time from `AudioPlayback.now()` while playing. Audio
is consequently not slaved to frame cadence, and picture seeking/drift
correction follows the audio anchor. Paused playback, editor seeking, and
`setPeek` use the stored/temporary project time instead.

Video slots are keyed by timeline item id but can adopt an idle slot with the
same media id, preserving a warm decoder across split points. Ordinary playback
uses hidden muted `<video>` elements. Unsupported or extreme playback conditions
step by seeking; `SinkFallback` uses `CanvasSink.getCanvas` for codecs the element
cannot present. Slot count is bounded normally, while active frames are never
destroyed merely to satisfy the nominal cap.

`AudioPlayback.pump` stays roughly 1.2 seconds ahead of the clock and schedules
0.5-second `AudioMixer` windows. A generation counter invalidates asynchronous
mix results after stop/edit/seek operations. Live nodes are stopped when
invalidated; preview-only one-shot nodes have a separate generation and can be
replaced without changing the timeline clock.

## Export and still-render path

`exportVideo` first clones the project so later store edits cannot alter an
in-progress encode. It then:

1. probes the preferred video and audio codecs;
2. preloads referenced media, images, and fonts;
3. acquires a best-effort wake lock;
4. creates a preserved drawing-buffer canvas, `Compositor`, `TextCache`,
   `OfflineFrames`, `AudioMixer`, and Mediabunny output/sources; and
5. advances every video frame at `i / fps`.

For each frame, the exporter mixes audio at least one second ahead, calls
`OfflineFrames.prepare`, and then calls `buildFrame` a second time with
everything synchronously ready. `OfflineFrames` records requested frames in the
first pass, decodes each source in increasing time (falling back from WebCodecs
to a video element), and attaches cutout mattes when required. `prepare` releases
decoders after their items finish; the final `finally` releases anything that
remains and cancels an unfinished Mediabunny output.

Progress reports `prepare`, `cutout`, `render`, and `finalize`. Render progress
reserves the last two percent for mux finalization; ETA begins only after a
useful number of frames. Cancellation is checked between frames/audio windows
and is passed into matte requests. Output remains an in-memory `BufferTarget`
until every track closes and `finalize` succeeds.

`renderStill` uses the same scene/preparation/compositor path at one clamped
project time, but it does not create an audio mixer, wake lock, progress
callback, or sequence encoder.

## Captions path

```text
transcribe(project, options)
  -> renderMix(project, 16000, 1)
  -> post CaptionRequest (transferred Float32Array)
  -> captions worker:
       load(model)
       -> segment(PCM) at 20 ms RMS boundaries
       -> ASR on sequential <=28 s regions
       -> result RawWord[]
  -> cleanWords
  -> groupWords / buildCaptions
  -> applyCaptionStyle and/or toSrt
```

The caption worker is cached for two idle minutes after a successful call.
Cancellation terminates it because the model invocation itself is not
interruptible. Download messages map to `CaptionProgress.phase = "download"`;
weighted non-silent segment progress maps to `"transcribe"`. Recognized network
and memory errors receive user-facing messages in `captions/captions.ts`.

`cleanWords` discards bracketed non-speech chunks, attaches punctuation to the
previous token, divides multi-word chunks into token intervals, and repairs
non-monotonic/short timestamps. `buildCaptions` groups phrases, chooses one
collision-free lane against existing text, and stores caption-local word
offsets for highlight rendering.

## Background-removal path

When `readBackgroundRemoval(item).mode` is `"subject"`:

1. preview/export creates a `subjectMatteKey` from model version, media id, and
   a six-samples-per-second video-time bucket (stills use `null`);
2. preview may reuse a nearby cached matte; export requests the exact frame key;
3. `subjectMatte` downscales the browser source to at most 512 px, normalizes it
   to RGBA, and transfers its pixel buffer to `background/background.worker.ts`;
4. the worker lazily loads full-precision `Xenova/modnet`, runs requests serially in WASM, and
   returns channel 3 as a compact `Uint8Array`;
5. `background/background.ts` expands that alpha plane into an RGBA canvas, remembers it
   in a 12-entry LRU cache, and resolves the pending promise; and
6. `rendering/scene.ts` supplies the matte as `DrawLayer.cutout`, and the fragment shader
   smoothsteps alpha at the configured feather width.

The worker protocol distinguishes global model `load` messages from
request-scoped `progress`, `result`, and `error` messages. `onProgress` is
request-local while `getBackgroundStatus`/`subscribeBackgroundStatus` expose a
process-wide snapshot. Cancellation removes a main-thread correlation and
rejects it, but already-running worker inference may finish harmlessly. The
coordinator starts a two-minute termination timer after requests settle so
model memory is released when the worker is no longer useful.

## Live camera path

`LiveSession` (`camera/session.ts`) is the whole engine of the in-app camera. The
React screen (`ui/camera/Camera.tsx`, through the `ui/camera/useLiveSession.ts` hook)
calls a few methods and receives callbacks; it never touches a stream or a
recorder. The session draws the picture and everything placed on it through the
same `Compositor` the editor uses, onto a 720 × 1280 canvas, and records that
canvas, so a take is exactly what the preview showed. Effects are baked into the
file; nothing is re-applied later.

Opening or flipping the camera requests an uncropped native feed (`resizeMode:
none`, with no portrait aspect-ratio constraint), preferring a 1280 × 720
mode with an optional 720-pixel floor, and resets supported lens zoom to its
minimum even when the device omits the current zoom setting. The advanced floor
is ignored on devices whose only mode is smaller. Portrait framing happens in
the compositor, not in the capture request.

Per animation frame (capped near 30 fps):

1. The screen keeps its `LiveState` (look and strength, green-screen settings,
   backdrop, frame, mirror, stickers and text) in `useReducer(liveReducer)` and
   hands the latest value to the session through `setState`. `liveReducer` in
   `camera/state.ts` is the only thing that changes it, and it clamps every pose.
2. `draw` gathers `LiveAssets`: the camera `<video>`, the cutout matte (Auto
   cutout only), the look's grade values, the backdrop, the frame overlay, the
   textures of any overlay graphics and a per-item texture lookup. With
   MagicMirror on, `MakeupFrames` captures the
   video once, detects faces on a downsized copy of that snapshot and paints
   the same snapshot before mirroring or cropping. The makeup is drawn through
   soft per-face masks (`magicMirror/makeupMasks.ts`, a port of StreamStudio's `FaceMasks`)
   and blended with canvas composite modes that follow StreamStudio's makeup
   shader. Camera, editor preview and
   export share this renderer. Landmarks are never reused across frame versions.
3. `buildLiveFrame` (`camera/rendering/scene.ts`, pure) turns them into a `FrameSpec`. The
   camera defaults to **Full view** (`cameraSize`), keeping the whole feed visible
   with blurred fill behind any open edges. **Fill frame** deliberately crops it;
   digital zoom applies to either framing mode. The picture is mirrored through
   its UVs and graded by `fxFromPreset`. In **Green screen** mode it carries a `chroma` key;
   in **Auto cutout** mode it carries a `cutout` matte with a feather. A color
   or painted backdrop is a layer under the picture; "Blur my room" (Auto
   cutout only) is instead the compositor's blurred page background, made from a
   copy of the camera picture. The frame overlay, then any overlay graphics (see
   below), then stickers and text in list order, go over the page. It also
   returns each item's frame-pixel quad for hit
   testing (`hitTopmost` reuses the editor's `hitTest`) and the selection
   outline.
4. `Compositor.render` draws the spec. `PaintedCache` and `TextCache` are swept
   once per frame.

The key is the editor's own shader, which measures distance from the key color in
the CbCr plane, and gray, black and white sit `chromaReach(color)` from any key.
That is why the camera does not start at the editor's 0.4 / 0.08, which suit a pure
`#00ff00` but key out nearly everything in front of a cloth like `#00b140`.
`keyTolerance(color)` sets strength to half the reach and softness to a quarter, so
gray, black, white and skin stay fully opaque, and `mergeGreen` retunes both
whenever the key color changes (a patch that names a value wins, and the same color
sent again keeps a slider the person moved). While a color is being picked the screen
hands the session `pictureOnly(state)`: the camera's own picture, with no look, key
or backdrop, because `sampleColor` reads the raw `<video>` and the tap should land
on the cloth. A take records what the session draws, so the screen never offers a
pick while filming.

A take records `canvas.captureStream(30)` together with the live microphone
track in a `MediaRecorder` (`startTake`). `pickRecorderMime` prefers MP4
(H.264/AAC), then WebM (VP9, then VP8, with Opus), and `recorderFor` retries
without the bitrates and then with the browser's defaults if the options are
rejected. Because the canvas is what is recorded, a look, sticker, backdrop,
frame or green-screen change made mid-take is in the take as it happened.
`flip` shows the new camera in a second element and swaps only once it has a
picture, so a recording does not go dark, and the microphone track keeps
running. If the microphone cannot open, the camera alone still works and
`hasAudio` is false.

A take ends when the person stops it, when an optional timer expires, when the
page is hidden, when the GL context is lost, or when the camera track ends.
`startTake(speed, stopAfter)` schedules no timer by default. A positive
`stopAfter` is in seconds of finished video, so the timer runs for
`stopAfter * speed` real seconds, independently of previous takes.
The take is kept in every case; only one under `MIN_TAKE` (0.5 s) or with
no data is dropped, with a notice. `dispose` abandons a take still in progress.
Speed is not recorded into the picture: filming always runs in real time, and
the speed travels beside the file so the project can apply it.

In Auto cutout mode `startMatte` sends the live video to `subjectMatte` (the
same on-device model, worker and cache as the editor's background removal), up
to `SUBJECT_SAMPLE_RATE` (six) times a second, and keeps the latest matte. The
cutout therefore trails the picture by a beat. A failure is reported through
`onCutout` and stops cutting out without stopping the camera; leaving the mode
aborts the loop and releases the matte texture.

Effects live in the registry in `camera/effects/effects.ts`. `registerEffect(def)` accepts
a `LookEffect`, `BackdropEffect`, `StickerEffect` or `FrameEffect`, replaces an
entry with the same kind and id in the same place in the list, and returns a
function that removes it again. The trays list whatever is registered (they
re-read it through `effectsVersion` and `onEffectsChanged`) and the compositor
draws it, so a new effect needs no change to either. A backdrop gives a `paint`
function, a `color` or `blurred`; stickers and frames give a `paint` function
and may be `animated`. A `Painter` is `(ctx, w, h, t)`: it draws with the plain
2D canvas API at whatever size it is given, and `t` is seconds, for animation.
`camera/effects/builtins.ts` registers the shipped effects through that same call, and
`installBuiltins` is idempotent. `PaintedCache` keeps one canvas per effect,
paints a still effect once and an animated one once per frame, and so uploads
nothing for an unchanged canvas, because the compositor re-uploads a texture
only when its `TexRef.version` changes. A painter that throws is skipped from
then on and logged, so one broken effect cannot stop the camera. Animated
backdrops are painted at 0.75 scale and scaled up to the frame; stickers are
painted 512 px on their longer side. Canvases unused for a while are released by
`sweep`. Text uses the editor's `textItem`, `TEXT_PRESETS` and `TextCache`, so
camera text looks like editor text.

A screen can also draw graphics of its own over the picture; the Newsroom uses
this for its news bug, lower third and ticker. `LiveSession.setOverlays(list)`
takes `LiveOverlay`s (`camera/rendering/overlay.ts`): an `id`, a `box` in fractions of the
output frame, a `Painter`, and whether it is `animated`. `draw` paints each into
its own `PaintedCache` texture, only as big as its box lands in the frame
(`overlayPlace` rounds to whole pixels and trims to the frame, and gives null
when nothing is left), so a thin ticker strip costs a strip of canvas rather than
a second full frame. `buildLiveFrame` adds them after the frame overlay and under
stickers and text, so they are never selectable, and since they are drawn into
the canvas that is recorded they are in the preview and in every take, like
everything else. `uniqueOverlays` keeps the first of a repeated `id`. The cache
keys a texture by its painter function, so a new function means a new canvas and
restarts an animated overlay's clock: a caller keeps the same list, and the same
painters in it, for as long as what they draw is the same. The camera screen
hands the session no overlays while a color is picked, as it hands it
`pictureOnly(state)`. The module is pure and touches neither the DOM nor the GPU.

`LivePicture` (`camera/state.ts`) is the part of a `LiveState` that is how the
picture looks: look and strength, makeup, green screen, backdrop, frame, and
camera zoom and framing. It leaves out the stickers, the text and the mirror,
which follows the camera in use. `pictureOf(state)` takes one and the reducer's
`preset` action puts a whole one back in a single step, so a look can be kept and
taken on again. Both go through the same validation: anything missing or
unusable falls back to where the camera starts, so a look names the whole
picture and never inherits what was on before it, a cutout always has a backdrop
and a backdrop always has a cutout, and a photo or video backdrop, which exists
only in the session, reads as no backdrop. `readPicture(raw)` applies it to a
value read from storage or a backup, and gives null for anything that isn't an
object.

The constructor throws a `LiveError` (`unsupported`, `insecure` or `webgl`) when
the device cannot run the camera at all. `open` rejects with the browser's own
error, or with a `busy` `LiveError` if no picture arrives within eight seconds.
`classifyLiveError` turns any of these into a title, a message and whether
trying again can help. `LiveSession` holds a screen wake lock while open and
re-acquires it when the page returns to the front. Frames, audio and takes stay
on the device; the only network use is the cutout model's download, as in the
editor.

## Audio ownership and mixing

`AudioMixer` is pull-based. It selects active, audible main/overlay video and
audio items, converts timeline overlap to source time using speed and in-point,
then applies volume, fades, and transition crossfades per destination sample.
It interpolates PCM for resampling and averages a wider box when downsampling
at high item speed. The result is hard-clipped to `[-1, 1]`.

`SinkReader` retains streaming audio chunks and serializes iterator advancement.
`WholeReader` is the fallback for files WebCodecs cannot decode and shares a
four-entry full-buffer cache. Reader instances are retained per timeline item
and garbage-collected after 40 unused mix calls. `renderMix` adds ten-second
production windows and always disposes its mixer.

Live `AudioPlayback` owns an `AudioContext`, master gain, scheduled timeline
nodes, and the optional one-shot preview node. Offline mixing/export owns no
live audio nodes. `canEncodeAac` registers the WASM encoder once if native AAC
is unavailable; `encodeWav` is a side-effect-free RIFF/PCM-16 serializer used
by procedural effects and soundbite fallback paths.

## Other file workflows

- `encodeClip` trims and transcodes video or audio, applying video crop and
  available video/audio codecs (or WAV audio fallback).
- `encodeSoundbite` creates a one-track project around an extracted audio item,
  so it can reuse `AudioMixer` and preserve normal source-time behavior.
- `renderSfx` schedules a definition into an `OfflineAudioContext`; `importSfx`
  persists a generated WAV once per id for the current session.
- `posterFrame` owns a temporary object URL/video/canvas and returns a 320 px
  JPEG, or `null` after warning on failure.

## Resource ownership and cleanup

| Resource | Owner | Release point |
| --- | --- | --- |
| Preview hidden video/slots | `PreviewEngine` | `destroySlot` / `dispose` |
| Live audio nodes/context | `AudioPlayback` | stop/preview replacement/dispose |
| Streaming PCM decoders | `AudioMixer` readers | GC or mixer disposal |
| Exact export decoders | `OfflineFrames`/`SeqSource` | finished item or export `finally` |
| Text canvases | `TextCache` | stale sweep or engine disposal |
| WebGL textures/FBOs/context | `Compositor` | reference release, GC, or `dispose` |
| Cutout/ASR workers and models | respective main-thread coordinators | idle timeout, abort, or fatal worker error |
| Camera and microphone tracks, hidden `<video>` elements, screen wake lock | `LiveSession` | `flip` (the replaced camera), `dispose`; the browser also drops the wake lock when the page is hidden |
| Take recorder and its canvas capture track | `LiveSession` | `finish` once the recorder stops, or `dispose` |
| Painted effect canvases and text textures | `PaintedCache`, `TextCache` | `sweep` once unused for a while, `clear` on `dispose` |
| Live matte texture, backdrop photo/video and its object URL | `LiveSession` | `stopMatte`, `dropMedia`, `dispose` |
| Mediabunny encoders/outputs | clip/soundbite/export function | Finalization; input/listener cleanup; output cancellation where the API owns a partial stream |
| Temporary poster URL/video/canvas | `posterFrame` in `export/clip.ts` | function `finally` / element unload |

Failures in a single source read are generally logged and skipped so the rest
of a mix/preview continues. The live camera follows the same rule for a frame
that fails to draw, and reports `onFail` only after 30 in a row; failures to
open it are typed (`LiveError`, `classifyLiveError`) so the screen can say what
went wrong. Export, transcription, soundbite, and clip jobs instead reject their
public operation; owned resources are released by the relevant `finally` blocks
and cleanup paths. Worker failures cross a typed `error` message, are converted
to friendly errors where applicable, and reach the caller through progress/error
state or a rejected promise.

## Navigable API index

### Scene and compositor

- [`rendering/scene.ts`](../../src/engine/rendering/scene.ts): `FrameSource`, `FrameProvider`,
  `SceneContext`, `HitQuad`, `Pose`, `restPose`, `itemPose`, `TextCache`,
  `buildFrame`, `hitTest`
- [`rendering/gl.ts`](../../src/engine/rendering/gl.ts): `TexRef`, `DrawLayer`, `Page`,
  `FrameSpec`, `TRANSITION_CODES`, `Compositor` (`render`,
  `releaseTexture`, `dispose`)

### Timeline media and export

- [`rendering/preview.ts`](../../src/engine/rendering/preview.ts): `PreviewOptions`,
  `PreviewEngine` (`setViewport`, `projectChanged`, `seek`, `setPeek`, `play`,
  `pause`, `toggle`, `requestRender`, `renderNow`, `dispose`)
- [`audio/audio.ts`](../../src/engine/audio/audio.ts): `MixOptions`, `AudioMixer`
  (`mix`, `dispose`), `renderMix`, `AudioPlayback` (`setMuted`, `now`, `start`,
  `stop`, `invalidate`, `preview`, `stopPreview`, `dispose`), `canEncodeAac`,
  `encodeWav`
- [`export/export.ts`](../../src/engine/export/export.ts): `ExportResolution`,
  `ExportQuality`, `ExportSettings`, `ExportProgress`, `ExportResult`,
  `exportDims`, `videoBitrate`, `estimateSize`, `canExport`, `exportVideo`,
  `renderStill`

### Captions and background

- [`captions/captions.ts`](../../src/engine/captions/captions.ts): `CAPTION_MODELS`,
  `CAPTION_LANGUAGES`, `CaptionOptions`, `DEFAULT_CAPTION_OPTIONS`,
  `CaptionProgress`, `TimedWord`, `transcribe`, `cleanWords`, `groupWords`,
  `captionStyle`, `buildCaptions`, `applyCaptionStyle`, `toSrt`
- [`captions/captions.worker.ts`](../../src/engine/captions/captions.worker.ts): `CaptionModel`,
  `RawWord`, `CaptionRequest`, `CaptionWorkerMessage`
- [`background/background.ts`](../../src/engine/background/background.ts): `BACKGROUND_MODEL`,
  `BACKGROUND_MODEL_VERSION`, `SUBJECT_SAMPLE_RATE`, `SubjectMatte`,
  `BackgroundStatus`, `getBackgroundStatus`, `subscribeBackgroundStatus`,
  `subjectMatteKey`, `peekSubjectMatte`, `peekRecentSubjectMatte`,
  `subjectMatteBusy`, `subjectMatte`
- [`background/background.worker.ts`](../../src/engine/background/background.worker.ts):
  `BackgroundRequest`, `BackgroundWorkerMessage`

### Live camera

- [`camera/session.ts`](../../src/engine/camera/session.ts): `OUTPUT_W`,
  `OUTPUT_H`, `Facing`, `CutoutStatus`, `RecordingInfo`, `TakeResult`,
  `LiveCallbacks`, `LiveSession` (`open`, `setState`, `setOverlays`, `flip`,
  `setTorch`, `sampleColor`, `setBackdropMedia`, `startTake`, `stopTake`,
  `dispose`)
- [`camera/rendering/scene.ts`](../../src/engine/camera/rendering/scene.ts): `LiveBackdrop`, `LiveTex`,
  `LiveOverlayTex`, `LiveAssets`, `LiveQuad`, `CLEAR`, `STICKER_SIZE`,
  `coverSize`, `itemSize`, `buildLiveFrame`, `hitTopmost`, `frameToSource`
- [`camera/state.ts`](../../src/engine/camera/state.ts): `GreenMode`, `GreenState`,
  `DEFAULT_GREEN`, `chromaReach`, `keyTolerance`, `pictureOnly`, `LivePicture`,
  `pictureOf`, `readPicture`, `StickerLive`, `TextLive`, `LiveItem`,
  `LiveState`, `MAX_ITEMS`, `MIN_SCALE`, `MAX_SCALE`, `initialLiveState`,
  `ItemPatch`, `LiveAction`, `liveReducer`, `spawnPosition`, `newSticker`,
  `newText`, `wrapDegrees`, `Gesture`, `Point`, `applyGesture`, `pinchDelta`
- [`camera/rendering/overlay.ts`](../../src/engine/camera/rendering/overlay.ts): `OverlayBox`,
  `LiveOverlay`, `OverlayPlace`, `overlayPlace`, `uniqueOverlays`
- [`camera/effects/effects.ts`](../../src/engine/camera/effects/effects.ts): `Painter`, `LookEffect`,
  `BackdropEffect`, `StickerEffect`, `FrameEffect`, `EffectDef`, `EffectKind`,
  `EffectOf`, `registerEffect`, `effectsOf`, `getEffect`, `onEffectsChanged`,
  `effectsVersion`
- [`camera/effects/builtins.ts`](../../src/engine/camera/effects/builtins.ts): `installBuiltins`
- [`camera/rendering/painted.ts`](../../src/engine/camera/rendering/painted.ts): `PaintedCache` (`get`,
  `sweep`, `clear`)
- [`camera/takes.ts`](../../src/engine/camera/takes.ts): `SPEEDS`,
  `MIN_TAKE`, `COUNTDOWNS`, `STOP_AFTERS`, `CameraPrefs`, `DEFAULT_PREFS`,
  `cleanPrefs`, `Take`, `outputSeconds`, `totalDuration`,
  `takeSpeeds`, `formatSpeed`, `pickRecorderMime`, `baseMime`,
  `extensionFor`, `takeFile`
- [`camera/errors.ts`](../../src/engine/camera/errors.ts): `LiveErrorCode`,
  `LiveProblem`, `LiveError`, `LiveEnvironment`, `unsupportedReason`,
  `classifyLiveError`

### Standalone media utilities

- [`export/clip.ts`](../../src/engine/export/clip.ts): `ClipJob`, `ClipResult`, `ClipError`,
  `encodeClip`, `posterFrame`
- [`audio/soundbite.ts`](../../src/engine/audio/soundbite.ts): `SoundbiteCheck`,
  `checkSoundbite`, `tidyTime`, `suggestSoundbite`, `NoSoundError`,
  `encodeSoundbite`
- [`audio/sfx.ts`](../../src/engine/audio/sfx.ts): `SFX`, `renderSfx`, `importSfx`
