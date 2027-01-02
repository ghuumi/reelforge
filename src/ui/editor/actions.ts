/**
 * Editing commands shared by the toolbar, keyboard shortcuts and sheets.
 */
import { current, isDraft } from 'immer';
import {
  WATERMARK_DEFAULTS,
  type Aspect,
  type AudioItem,
  type BackgroundRemoval,
  type ClipMeta,
  type ImageItem,
  type Item,
  type MainItem,
  type MediaAsset,
  type Project,
  type TextItem,
  type TextStyle,
  type VideoItem,
  type Visual,
  type VisualItem,
} from '../../types';
import { ClipError, encodeClip, posterFrame } from '../../engine/export/clip';
import { hasBackgroundRemoval, readBackgroundRemoval, writeBackgroundRemoval } from '../../lib/effects/background';
import { clipSourceRange, timeStamp, uniqueName } from '../../lib/editor/clip';
import { recordCloudActivity } from '../../lib/cloud/transfers/cloudActivity';
import { listClips, listProjects, putClip, requestPersistence, saveProject } from '../../lib/db';
import { aspectFor, audioItem, colorItem, defaultProjectName, imageItem, newProject, textItem, videoItem } from '../../lib/editor/defaults';
import { acquireWakeLock, primeKeyboard } from '../../lib/platform/device';
import { haptic } from '../../lib/platform/haptics';
import {
  deleteItem,
  duplicateItem,
  findItem,
  itemEnd,
  mainEnd,
  mainIndexAt,
  mainInsertIndex,
  MIN_DUR,
  pickLane,
  sampleKeyframes,
  setSpeed,
  sourceTime,
  splitItem,
  upsertKeyframe,
  type KeyValues,
} from '../../lib/editor/layout';
import { importClip } from '../../lib/library/library';
import { captureFrame, getAsset, getBlob, getImage, importFiles, kindOf } from '../../lib/media';
import { afterClosing } from '../../lib/navigation/back';
import { openProject } from '../../lib/navigation/route';
import { clamp, formatClock, safeFileName, uid } from '../../lib/shared/util';
import { duration, now, pause, seek } from '../../state/editor/runtime';
import { selectedItem, toast, useEditor, type ApplyOptions } from '../../state/editor/store';
import { promptDialog } from '../shared/dialog';
import { chooseLibraryFolder } from '../library/folders';

/** Reads the latest editor store outside React without capturing a render's snapshot. */
const ed = () => useEditor.getState();

// ---------------------------------------------------------------------------
// Files picked on Home for a brand-new project, imported once the editor opens.

/** What a new project's editor imports as soon as it opens. */
interface PendingImport {
  files: File[];
  backgroundRemoval?: BackgroundRemoval;
  removals?: (BackgroundRemoval | undefined)[];
  /** playback speed of each file, in order (1 where missing) */
  speeds?: number[];
  /** Credential-free cloud identities, in picked-file order. */
  cloudActivityKeys?: string[];
}

const pendingImports = new Map<string, PendingImport>();

/**
 * Hands files selected before route transition to the editor that will own the
 * newly created project. A copy of removal settings avoids later mutation.
 */
export function setPendingImport(projectId: string, files: File[], backgroundRemoval?: BackgroundRemoval, speeds?: number[], cloudActivityKeys?: string[], removals?: StartProjectOptions['removals']) {
  pendingImports.set(projectId, {
    files,
    backgroundRemoval: backgroundRemoval ? { ...backgroundRemoval } : undefined,
    speeds: speeds ? [...speeds] : undefined,
    cloudActivityKeys: cloudActivityKeys ? [...cloudActivityKeys] : undefined,
    removals: removals?.map((value) => value && { ...value }),
  });
}

/** Atomically consumes a pending project import so a remount cannot insert it twice. */
export function takePendingImport(projectId: string): PendingImport | null {
  const f = pendingImports.get(projectId) ?? null;
  pendingImports.delete(projectId);
  return f;
}

export interface StartProjectOptions {
  /** the project's name; the default is "Video – <date>", made unique among the saved projects */
  name?: string;
  /** playback speed of each file, in order (1 where missing) */
  speeds?: number[];
  /** swap the current screen for the editor, so leaving it goes Home (for screens that only exist to make a project) */
  replace?: boolean;
  /** Credential-free cloud identities, in picked-file order, recorded only after insertion. */
  cloudActivityKeys?: string[];
  /** Removal settings from each reusable asset, in picked-file order. */
  removals?: (BackgroundRemoval | undefined)[];
}

/**
 * Saves an empty project, queues the files for the editor that opens it, and opens it.
 * Resolves to false, after telling the user, when the project could not be saved.
 *
 * Close any sheet before calling it with `replace`: a sheet's history entry is the one a replace would take.
 */
export async function startProject(files: File[], opts: StartProjectOptions = {}): Promise<boolean> {
  const taken = (await listProjects().catch(() => [])).map((p) => p.name);
  let folder;
  try {
    folder = await chooseLibraryFolder({ title: 'Add project to folder', currentId: null, scope: 'project' });
  } catch (error) {
    console.error('Could not choose a project folder', error);
    toast('Could not read folders. Please try again.', 'error');
    return false;
  }
  if (!folder) return false;
  const p = newProject(uniqueName(opts.name ?? defaultProjectName(), taken));
  p.folderId = folder.folderId;
  try {
    await saveProject(p);
  } catch {
    toast('Could not create the project: device storage may be full', 'error');
    return false;
  }
  void requestPersistence();
  await afterClosing();
  setPendingImport(p.id, files, undefined, opts.speeds, opts.cloudActivityKeys, opts.removals);
  openProject(p.id, { replace: opts.replace });
  return true;
}

// ---------------------------------------------------------------------------
// Text

const TEXT_STYLE_KEY = 'rf-text-style';

/** The look of the last text preset the user picked, reused for new text. */
export function lastTextStyle(): Partial<TextStyle> | undefined {
  try {
    const raw = localStorage.getItem(TEXT_STYLE_KEY);
    return raw ? (JSON.parse(raw) as Partial<TextStyle>) : undefined;
  } catch {
    return undefined;
  }
}

/** Best-effort persistence of a user's most recent text-style choices for new text. */
export function rememberTextStyle(style: Partial<TextStyle>) {
  try {
    localStorage.setItem(TEXT_STYLE_KEY, JSON.stringify(style));
  } catch {
    /* ignore */
  }
}

/** Opens the text editor for a new text. Call synchronously from a tap so the keyboard opens on iOS. */
export function addText() {
  primeKeyboard();
  pause();
  ed().openSheet('textEdit', 'new');
}

/** Creates a text item at the playhead and selects it; returns its id. */
export function createText(text: string, style?: Partial<TextStyle>, merge?: string): string {
  const it = textItem(text, now(), 3, style ?? lastTextStyle());
  ed().apply(
    (d) => {
      it.lane = pickLane(d.texts as Item[], it.start, itemEnd(it));
      d.texts.push(it);
    },
    { select: it.id, merge: merge ?? `text:${it.id}` },
  );
  return it.id;
}

/** Creates a short, transparent text item for an emoji at the current playhead. */
export function addSticker(emoji: string) {
  pause();
  const it: TextItem = textItem(emoji, now(), 3, { size: 0.16, shadowBlur: 0, strokeWidth: 0, bgOpacity: 0, highlightOn: false });
  ed().apply(
    (d) => {
      it.lane = pickLane(d.texts as Item[], it.start, itemEnd(it));
      d.texts.push(it);
    },
    { select: it.id },
  );
  haptic('light');
}

// ---------------------------------------------------------------------------
// Pose (position / scale / rotation / opacity) edits that respect keyframes

/** The item's pose at item-local time `local` (keyframed or base values). */
export function currentPose(it: VisualItem, local: number): KeyValues {
  return sampleKeyframes(it.keyframes, local) ?? { ...it.transform, opacity: it.opacity };
}

/**
 * Writes pose values computed from `base` (the item when the gesture began): as a keyframe at the
 * playhead when the item is keyframed, otherwise to its base transform.
 */
export function writePose(d: VisualItem, base: VisualItem, local: number, v: KeyValues, fps = 30) {
  if (base.keyframes.length) {
    const t = clamp(local, 0, base.duration);
    d.keyframes = upsertKeyframe(
      base.keyframes.map((k) => ({ ...k })),
      { t, ...v },
      0.5 / fps,
    );
  } else {
    d.transform = { x: v.x, y: v.y, scale: v.scale, rotation: v.rotation };
    d.opacity = v.opacity;
  }
}

/** Runs an undoable edit and returns the recipe's result. */
export function run<T>(fn: (p: Project) => T, opts?: ApplyOptions): T {
  let out!: T;
  ed().apply((d) => {
    out = fn(d as Project);
  }, opts);
  return out;
}

/** The selected main-track clip, or the one under the playhead. */
export function targetMain(): MainItem | null {
  const s = ed();
  const p = s.project;
  if (!p) return null;
  const sel = selectedItem(s);
  if (sel?.kind === 'main') return sel.item as MainItem;
  const i = mainIndexAt(p.main, now());
  return i >= 0 ? p.main[i] : null;
}

/** For root tools that edit "the clip": selects the clip under the playhead so its sheet can open. */
export function selectTargetMain(): MainItem | null {
  const m = targetMain();
  if (!m) {
    toast('Move the playhead over a clip first');
    return null;
  }
  if (ed().selectedId !== m.id) ed().select(m.id);
  return m;
}

const VISUAL_KEYS: (keyof Visual)[] = [
  'transform',
  'opacity',
  'flipH',
  'flipV',
  'fit',
  'crop',
  'filter',
  'filterAmount',
  'adjust',
  'animIn',
  'animOut',
  'motion',
  'keyframes',
  'blend',
  'mask',
  'chroma',
];

/** Deep-copies every visual property while deliberately excluding timing and audio state. */
function copyVisual(from: VideoItem | ImageItem, to: VideoItem | ImageItem) {
  const visual = isDraft(from) ? current(from) : from;
  for (const k of VISUAL_KEYS) (to as unknown as Record<string, unknown>)[k] = structuredClone(visual[k]);
  to.makeup = structuredClone(visual.makeup);
}

// ---------------------------------------------------------------------------

/**
 * Splits the selected item, or the main clip under the playhead when nothing is
 * selected, after pausing and validating that the point is safely inside it.
 */
export function splitAtPlayhead() {
  const s = ed();
  const p = s.project;
  if (!p) return;
  pause();
  const t = now();
  const sel = selectedItem(s);
  let id: string | null = null;
  if (sel) {
    if (t <= sel.item.start || t >= itemEnd(sel.item)) {
      toast('Move the playhead over the selected clip to split it');
      return;
    }
    id = sel.item.id;
  } else {
    const i = mainIndexAt(p.main, t);
    if (i >= 0) id = p.main[i].id;
  }
  if (!id) {
    toast('Move the playhead over a clip to split it');
    return;
  }
  const target = id;
  const right = run((d) => splitItem(d, target, t));
  if (right) haptic('light');
  else toast('Too close to the edge of the clip to split');
}

/** Removes the current selection in one undoable edit and clears the selection. */
export function deleteSelected() {
  const s = ed();
  const sel = selectedItem(s);
  if (!sel) return;
  const id = sel.item.id;
  s.apply((d) => void deleteItem(d as Project, id), { select: null });
  haptic('light');
}

/** Duplicates the current selection and seeks to a duplicated main clip's start. */
export function duplicateSelected() {
  const s = ed();
  const sel = selectedItem(s);
  if (!sel) return;
  const id = sel.item.id;
  const copy = run((d) => duplicateItem(d, id));
  if (copy) {
    ed().select(copy);
    const it = findItem(ed().project!, copy)?.item;
    if (it && sel.kind === 'main') seek(it.start);
  }
}

/** Rotates the selected visual item and all its keyframes by one quarter turn. */
export function rotateSelected() {
  const sel = selectedItem(ed());
  if (!sel || sel.item.type === 'audio') return;
  const id = sel.item.id;
  run((p) => {
    const it = findItem(p, id)?.item as VisualItem | undefined;
    if (!it) return;
    const r = it.transform.rotation + 90;
    it.transform.rotation = ((((r + 180) % 360) + 360) % 360) - 180;
    for (const k of it.keyframes) k.rotation += 90;
  });
}

/** Toggles a selected visual item's horizontal or vertical mirror flag. */
export function flipSelected(axis: 'h' | 'v' = 'h') {
  const sel = selectedItem(ed());
  if (!sel || sel.item.type === 'audio') return;
  const id = sel.item.id;
  run((p) => {
    const it = findItem(p, id)?.item as VisualItem | undefined;
    if (!it) return;
    if (axis === 'h') it.flipH = !it.flipH;
    else it.flipV = !it.flipV;
  });
}

/** Switches photo/video media between contain and cover framing with feedback. */
export function toggleFit() {
  const sel = selectedItem(ed());
  if (!sel || (sel.item.type !== 'video' && sel.item.type !== 'image')) return;
  const id = sel.item.id;
  const fill = sel.item.fit !== 'fill';
  run((p) => {
    const it = findItem(p, id)?.item as VideoItem | ImageItem | undefined;
    if (it) it.fit = fill ? 'fill' : 'fit';
  });
  toast(fill ? 'Fill: the clip covers the frame' : 'Fit: the whole clip is visible');
}

/** Adds or removes a keyframe for the selected visual item at the playhead. */
export function toggleKeyframe() {
  const sel = selectedItem(ed());
  if (!sel || sel.item.type === 'audio') return;
  const it = sel.item as VisualItem;
  pause();
  const local = now() - it.start;
  if (local < -1e-3 || local > it.duration + 1e-3) {
    toast('Move the playhead over the clip to add a keyframe');
    return;
  }
  const tol = 0.5 / (ed().project?.fps ?? 30);
  const existing = it.keyframes.some((k) => Math.abs(k.t - local) <= tol);
  const id = it.id;
  run((p) => {
    const d = findItem(p, id)?.item as VisualItem | undefined;
    if (!d) return;
    if (existing) {
      d.keyframes = d.keyframes.filter((k) => Math.abs(k.t - local) > tol);
      return;
    }
    const cur = sampleKeyframes(d.keyframes, local) ?? { ...d.transform, opacity: d.opacity };
    d.keyframes = upsertKeyframe(d.keyframes, { t: Math.max(0, Math.min(d.duration, local)), ...cur }, tol);
  });
  haptic('light');
  if (!existing && it.keyframes.length === 0) toast('Keyframe added. Move the playhead, then drag the clip to animate it');
}

// ---------------------------------------------------------------------------
// Media

export interface InsertOptions {
  /** append to the end of the main track instead of at the playhead */
  at?: 'end';
  /** match the project's format to the first clip (used when the timeline is empty) */
  autoAspect?: boolean;
  /** effect saved with a reusable library clip */
  backgroundRemoval?: BackgroundRemoval;
  removals?: (BackgroundRemoval | undefined)[];
  /**
   * Playback speed of each main-track clip, in order (1 where missing).
   * `importAndInsert` reads it per picked file; `insertMedia` per asset.
   */
  speeds?: number[];
  /** Credential-free cloud identities, in picked-file order. */
  cloudActivityKeys?: string[];
}

/** Imports one creator-owned image and attaches it as persistent project branding. */
export async function importWatermark(file: File): Promise<boolean> {
  if (kindOf(file.type, file.name) !== 'image') {
    toast('Choose an image file for your watermark', 'error');
    return false;
  }
  const projectId = ed().project?.id;
  if (!projectId) return false;
  ed().setTask({ label: 'Adding watermark…', progress: null });
  try {
    const { assets, errors } = await importFiles([file]);
    if (errors.length) {
      toast(`Could not add the watermark: ${errors[0]}`, 'error');
      return false;
    }
    const asset = assets[0];
    if (!asset || asset.kind !== 'image') {
      toast('Choose an image file for your watermark', 'error');
      return false;
    }
    await getImage(asset.id);
    if (ed().project?.id !== projectId) return false;
    ed().apply((d) => {
      d.watermark = {
        ...WATERMARK_DEFAULTS,
        ...(d.watermark ?? {}),
        mediaId: asset.id,
        enabled: true,
      };
    });
    haptic('light');
    toast('Watermark added');
    return true;
  } catch (e) {
    console.error('watermark import failed', e);
    toast('Could not read that image. Choose a different PNG, JPEG, or WebP file.', 'error');
    return false;
  } finally {
    ed().setTask(null);
  }
}

/** Imports picked files and puts visual media on the main track or as overlays; audio becomes music. */
export async function importAndInsert(files: File[], target: 'main' | 'overlay', opts: InsertOptions = {}) {
  if (!files.length) return;
  const s = ed();
  const projectId = s.project?.id;
  s.setTask({ label: files.length > 1 ? `Importing 1 of ${files.length}…` : 'Importing…', progress: 0 });
  try {
    const { assets, errors, sources } = await importFiles(files, (done, total) => {
      if (done < total) ed().setTask({ label: total > 1 ? `Importing ${done + 1} of ${total}…` : 'Importing…', progress: done / total });
    });
    if (errors.length === 1) toast(`Couldn't import ${errors[0]}`, 'error');
    else if (errors.length > 1) toast(`${errors.length} files couldn't be imported`, 'error');
    if (!projectId || ed().project?.id !== projectId) return;
    const visual = assets.filter((a) => a.kind !== 'audio');
    const audio = assets.filter((a) => a.kind === 'audio');
    // A skipped file shifts the assets, so each keeps the speed of the file it came from.
    const visualSources = assets.flatMap((asset, index) => asset.kind === 'audio' ? [] : [sources[index]]);
    const speeds = opts.speeds && visualSources.map((source) => opts.speeds?.[source] ?? 1);
    const removals = opts.removals && visualSources.map((source) => opts.removals?.[source]);
    if (visual.length) insertMedia(visual, target, { ...opts, speeds, removals });
    for (const a of audio) addAudio(a, 'music');
    for (const source of sources) {
      const key = opts.cloudActivityKeys?.[source];
      if (!key) continue;
      try {
        recordCloudActivity(key, 'projectCreatedAt');
      } catch (error) {
        console.error('Could not save local cloud activity', error);
        toast('The action succeeded, but its history could not be saved on this device.', 'error');
      }
    }
    if (assets.some((a) => a.kind === 'video' && !a.canDecodeVideo)) {
      toast('Some video uses a format this device may not export. If saving fails, convert it to H.264 MP4.', 'error');
    }
  } finally {
    ed().setTask(null);
  }
}

/**
 * Builds media items and inserts them either into normalized main-track sequence
 * space or consecutive non-overlapping overlay lanes, then moves/sets selection.
 */
export function insertMedia(assets: MediaAsset[], target: 'main' | 'overlay', opts: InsertOptions = {}) {
  const p = ed().project;
  if (!p || !assets.length) return;
  pause();
  const t = now();
  if (target === 'main') {
    const idx = opts.at === 'end' ? p.main.length : mainInsertIndex(p.main, t);
    const items = assets.map((a, i) => {
      const it = a.kind === 'video' ? videoItem(a) : imageItem(a);
      const removal = opts.removals?.[i] ?? opts.backgroundRemoval;
      if (removal) writeBackgroundRemoval(it, removal);
      return it;
    });
    let aspect: Aspect | null = null;
    if (opts.autoAspect && !p.main.length) {
      const first = assets.find((a) => a.width > 0 && a.height > 0);
      if (first) aspect = aspectFor(first.width, first.height);
    }
    ed().apply((d) => {
      d.main.splice(idx, 0, ...(items as MainItem[]));
      items.forEach((it, i) => {
        const speed = opts.speeds?.[i];
        if (it.type === 'video' && speed && speed !== 1) setSpeed(d as Project, it.id, speed, assets[i]);
      });
      if (aspect) d.aspect = aspect;
    });
    const first = ed().project!.main.find((m) => m.id === items[0].id);
    if (first) seek(first.start);
    return;
  }
  let start = t;
  let last = '';
  const added: MainItem[] = [];
  for (const [i, a] of assets.entries()) {
    const it = a.kind === 'video' ? videoItem(a, start, true) : imageItem(a, start, 3, true);
    const removal = opts.removals?.[i] ?? opts.backgroundRemoval;
    if (removal) writeBackgroundRemoval(it, removal);
    added.push(it);
    start += it.duration;
  }
  ed().apply((d) => {
    for (const it of added) {
      it.lane = pickLane(d.overlays as Item[], it.start, itemEnd(it));
      d.overlays.push(it);
      last = it.id;
    }
  });
  if (last) ed().select(last);
}

/** Adds a three-second solid clip to the main sequence or a free overlay lane. */
export function addColorClip(color: string, target: 'main' | 'overlay') {
  const p = ed().project;
  if (!p) return;
  pause();
  const t = now();
  if (target === 'main') {
    const it = colorItem(color, 0, 3);
    const idx = mainInsertIndex(p.main, t);
    ed().apply((d) => void d.main.splice(idx, 0, it));
    const added = ed().project!.main.find((m) => m.id === it.id);
    if (added) seek(added.start);
  } else {
    const it = colorItem(color, t, 3, true);
    ed().apply(
      (d) => {
        it.lane = pickLane(d.overlays as Item[], it.start, itemEnd(it));
        d.overlays.push(it);
      },
      { select: it.id },
    );
  }
}

/** Where the picture ends (main clips, overlays and text). */
/** Last visible time of main media, overlays, or text, excluding audio-only tails. */
function visualEnd(p: Project): number {
  let e = mainEnd(p);
  for (const it of [...p.overlays, ...p.texts]) e = Math.max(e, itemEnd(it));
  return e;
}

/** Start time for new audio: the playhead, or the beginning when the playhead is at the very end. */
export function audioStart(): number {
  const t = now();
  return t >= duration() - 0.1 ? 0 : t;
}

/**
 * Creates an audio item on the first non-overlapping lane. Music added from the
 * project end is trimmed to the picture, while explicit offsets and selection are
 * retained for library, voiceover, and sound-effect callers.
 */
export function addAudio(asset: MediaAsset, role: AudioItem['role'], start = now(), name?: string, select = false) {
  const it = audioItem(asset, start, role, name ?? prettyName(asset.name));
  const p = ed().project;
  // A long song shouldn't stretch the video with black frames: end it with the picture.
  const room = role === 'music' && p ? visualEnd(p) - start : 0;
  const trimmed = room >= 1 && it.duration > room + 0.05;
  if (trimmed) {
    it.duration = room;
    it.fadeOut = Math.min(1, room / 4);
  }
  ed().apply(
    (d) => {
      it.lane = pickLane(d.audios as Item[], it.start, itemEnd(it));
      d.audios.push(it);
    },
    select ? { select: it.id } : undefined,
  );
  if (trimmed) toast('Music trimmed to end with your video. Drag its edge to change.');
  return it.id;
}

/** Produces a compact display/source name by removing common extensions and underscores. */
export function prettyName(file: string): string {
  return file.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[_]+/g, ' ').trim() || 'Audio';
}

/** Moves a selected video's audible range to an audio track and mutes its source. */
export function extractAudio() {
  const sel = selectedItem(ed());
  if (!sel || sel.item.type !== 'video') return;
  const v = sel.item as VideoItem;
  const asset = getAsset(v.mediaId);
  if (!asset?.hasAudio) {
    toast('This clip has no sound');
    return;
  }
  const a = audioItem(asset, v.start, 'extracted', `${prettyName(asset.name)} audio`);
  a.in = v.in;
  a.speed = v.speed;
  a.duration = v.duration;
  a.volume = v.volume;
  a.fadeIn = v.fadeIn;
  a.fadeOut = v.fadeOut;
  ed().apply(
    (d) => {
      a.lane = pickLane(d.audios as Item[], a.start, itemEnd(a));
      d.audios.push(a);
      const vv = findItem(d as Project, v.id)?.item as VideoItem | undefined;
      if (vv) vv.muted = true;
    },
    { select: a.id },
  );
  toast('Sound moved to its own track', 'success');
}

/** Adds `start`–`end` (seconds into the clip's video) of a clip's sound at the playhead. The clip keeps its own sound. */
export function addSoundbite(v: VideoItem, start: number, end: number) {
  const asset = getAsset(v.mediaId);
  if (!asset?.hasAudio) {
    toast('This clip has no sound');
    return;
  }
  const a = audioItem(asset, now(), 'extracted', `${prettyName(asset.name)} ${formatClock(start)}–${formatClock(end)}`);
  a.in = start;
  a.duration = end - start;
  ed().apply(
    (d) => {
      a.lane = pickLane(d.audios as Item[], a.start, itemEnd(a));
      d.audios.push(a);
    },
    { select: a.id },
  );
  toast('Soundbite added to the audio track', 'success');
}

/** Swaps the media of the selected video/photo, keeping its timing and look. */
export async function replaceSelected(files: File[]) {
  const sel = selectedItem(ed());
  const file = files[0];
  if (!sel || !file || (sel.item.type !== 'video' && sel.item.type !== 'image')) return;
  const id = sel.item.id;
  ed().setTask({ label: 'Importing…', progress: null });
  try {
    const { assets, errors } = await importFiles([file]);
    const asset = assets[0];
    if (!asset) {
      toast(errors[0] ? `Couldn't import ${errors[0]}` : 'Could not import that file', 'error');
      return;
    }
    if (asset.kind === 'audio') {
      toast('Choose a video or photo to replace this clip', 'error');
      return;
    }
    run((p) => {
      const f = findItem(p, id);
      if (!f) return;
      const old = f.item as VideoItem | ImageItem;
      let n: VideoItem | ImageItem;
      if (asset.kind === 'video') {
        const vi = videoItem(asset, old.start, f.kind !== 'main');
        vi.duration = Math.min(old.duration, Math.max(MIN_DUR, asset.duration));
        if (old.type === 'video') {
          vi.volume = old.volume;
          vi.muted = old.muted;
          vi.fadeIn = old.fadeIn;
          vi.fadeOut = old.fadeOut;
        }
        n = vi;
      } else {
        n = imageItem(asset, old.start, old.duration, f.kind !== 'main');
      }
      copyVisual(old, n);
      n.crop = { l: 0, t: 0, r: 0, b: 0 };
      n.id = old.id;
      n.lane = old.lane;
      if (old.transition) n.transition = { ...old.transition };
      (p[f.kind] as Item[])[f.index] = n;
    });
    toast('Clip replaced', 'success');
  } finally {
    ed().setTask(null);
  }
}

/** Inserts a 2-second still of the current frame, splitting the video at the playhead. */
export async function freezeFrame() {
  const sel = selectedItem(ed());
  if (!sel || sel.kind !== 'main' || sel.item.type !== 'video') return;
  const v = sel.item as VideoItem;
  pause();
  const t = now();
  if (t < v.start || t > itemEnd(v)) {
    toast('Move the playhead over the clip first');
    return;
  }
  const asset = getAsset(v.mediaId);
  if (!asset) return;
  ed().setTask({ label: 'Capturing frame…', progress: null });
  try {
    const st = Math.min(sourceTime(v, t), Math.max(0, asset.duration - 0.05));
    const blob = await captureFrame(asset, st);
    const { assets } = await importFiles([new File([blob], `${prettyName(asset.name)} frame.jpg`, { type: 'image/jpeg' })]);
    const img = assets[0];
    if (!img) throw new Error('import failed');
    const still = imageItem(img, 0, 2);
    copyVisual(v, still);
    const kv = sampleKeyframes(v.keyframes, t - v.start);
    if (kv) {
      still.transform = { x: kv.x, y: kv.y, scale: kv.scale, rotation: kv.rotation };
      still.opacity = kv.opacity;
    }
    still.keyframes = [];
    still.animIn = { type: 'none', duration: 0.5 };
    still.animOut = { type: 'none', duration: 0.5 };
    still.motion = 'none';
    run(
      (p) => {
        const local = t - v.start;
        let at: number;
        if (local < MIN_DUR) at = p.main.findIndex((m) => m.id === v.id);
        else {
          splitItem(p, v.id, t);
          at = p.main.findIndex((m) => m.id === v.id) + 1;
        }
        p.main.splice(Math.max(0, at), 0, still);
      },
      { select: still.id },
    );
    const added = ed().project!.main.find((m) => m.id === still.id);
    if (added) seek(added.start);
    toast('Freeze frame added', 'success');
  } catch (e) {
    console.error(e);
    toast('Could not capture this frame', 'error');
  } finally {
    ed().setTask(null);
  }
}

// ---------------------------------------------------------------------------
// Reusable clips: bits saved to the clip library can be added to any project.

/** Adds a clip from the library: video at the playhead (or on top as an overlay), audio as music. */
export async function insertLibraryClip(clip: ClipMeta, target: 'main' | 'overlay' = 'main'): Promise<boolean> {
  const projectId = ed().project?.id;
  if (!projectId) return false;
  // The clip lands at the playhead, so stop playback before the first await: it must not move while the clip loads.
  pause();
  // The user can leave while the clip loads (the task is only a status pill): never add it to another project.
  /** Guards every post-await insert/task change against project-route replacement. */
  const stillOpen = () => ed().project?.id === projectId;
  ed().setTask({ label: 'Adding clip…', progress: null });
  try {
    const asset = await importClip(clip.id);
    if (!stillOpen()) return false;
    if (!asset) {
      toast('That clip is no longer in your library', 'error');
      return false;
    }
    if (asset.kind === 'audio') addAudio(asset, 'music', audioStart(), clip.name, true);
    else insertMedia([asset], target, { autoAspect: target === 'main', backgroundRemoval: clip.backgroundRemoval });
    return true;
  } catch (e) {
    console.error(e);
    toast('Couldn’t add that clip', 'error');
    return false;
  } finally {
    // Leaving the editor already cleared the task, and a project opened since may have its own.
    if (stillOpen()) ed().setTask(null);
  }
}

interface LibraryJob {
  kind: 'video' | 'audio';
  start: number;
  end: number;
  name: string;
  folderId: string | null;
  /** what it was cut from, shown in the library */
  source: string;
  backgroundRemoval?: BackgroundRemoval;
}

/** Cuts `start`–`end` out of `blob` and stores it in the clip library. */
async function saveToLibrary(blob: Blob, job: LibraryJob) {
  const lock = await acquireWakeLock();
  try {
    const res = await encodeClip(blob, {
      kind: job.kind,
      start: job.start,
      end: job.end,
      name: job.name,
      onProgress: (p) => ed().setTask({ label: 'Saving clip…', progress: p }),
    });
    const poster = job.kind === 'video' ? await posterFrame(res.file, Math.min(0.5, res.duration / 2)) : null;
    const name = uniqueName(job.name, (await listClips()).map((c) => c.meta.name));
    await putClip({
      meta: {
        id: uid('c_'),
        name,
        kind: job.kind,
        mime: res.file.type,
        fileName: res.file.name,
        size: res.file.size,
        duration: res.duration,
        width: res.width,
        height: res.height,
        folderId: job.folderId,
        source: job.source,
        backgroundRemoval: job.backgroundRemoval ? { ...job.backgroundRemoval } : undefined,
        start: job.start,
        end: job.end,
        createdAt: Date.now(),
      },
      blob: res.file,
      poster,
    });
    void requestPersistence();
  } finally {
    void lock?.release();
  }
}

let savingClip = false;

/** Saves the selected source range, keeping background removal but not speed or other visual effects. */
export async function saveSelectedAsClip() {
  const item = selectedItem(ed())?.item;
  if (savingClip || !item || (item.type !== 'video' && item.type !== 'audio')) return;
  const asset = getAsset(item.mediaId);
  if (!asset) {
    toast('This clip’s file is missing', 'error');
    return;
  }
  const range = clipSourceRange(item, asset.duration);
  if (!range) {
    toast('That piece is too short to save as a clip');
    return;
  }
  const { start, end } = range;
  const suggestion = item.type === 'audio' ? item.name : `${prettyName(asset.name)} ${timeStamp(start)}-${timeStamp(end)}`;
  savingClip = true;
  try {
    // First await, straight from the tap, so the iOS keyboard can open.
    const answer = await promptDialog({ title: 'Save clip', value: safeFileName(suggestion, 'Clip'), placeholder: 'Clip name', confirm: 'Save' });
    if (answer === null) return;
    const folder = await chooseLibraryFolder({ title: 'Add saved asset to folder', currentId: null, scope: item.type });
    if (!folder) return;
    const blob = await getBlob(item.mediaId);
    if (!blob) {
      toast('This clip’s file is missing', 'error');
      return;
    }
    ed().setTask({ label: 'Saving clip…', progress: 0 });
    try {
      const removal = item.type === 'video' ? readBackgroundRemoval(item) : undefined;
      await saveToLibrary(blob, {
        kind: item.type,
        start,
        end,
        name: safeFileName(answer, 'Clip'),
        folderId: folder.folderId,
        source: prettyName(asset.name),
        backgroundRemoval: hasBackgroundRemoval(removal) ? removal : undefined,
      });
      toast(item.speed === 1 ? 'Saved to your library' : 'Saved to your library at normal speed', 'success');
      haptic('medium');
    } catch (err) {
      console.error('Saving the clip failed', err);
      toast(
        (err as Error)?.name === 'QuotaExceededError'
          ? 'The phone is out of space for clips. Delete some and try again.'
          : err instanceof ClipError
            ? err.message
            : 'Saving the clip failed.',
        'error',
      );
    } finally {
      ed().setTask(null);
    }
  } finally {
    savingClip = false;
  }
}
