/**
 * AssetAndy route. It opens local recordings and clips, and provides YouTube search,
 * playback and time marking without downloading platform media.
 */
import {
  ArrowLeft,
  ClipboardPaste,
  Crop as CropIcon,
  Eraser,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  LoaderCircle,
  Music,
  Pause,
  Play,
  Repeat,
  ScreenShare,
  Scissors,
  ScissorsLineDashed,
  Search,
  Video,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { BackgroundRemoval, ClipFolder, LibraryAssetKind } from '../types';
import { DEFAULT_BACKGROUND_REMOVAL, hasBackgroundRemoval } from '../lib/effects/background';
import { encodeClip, posterFrame } from '../engine/export/clip';
import { captureGif, captureImage, imagePoster } from '../engine/capture';
import {
  aspectRatio,
  checkClipRange,
  CROP_ASPECTS,
  cropForAspect,
  FULL_CROP,
  isFullCrop,
  looksLikeLink,
  moveCrop,
  parseYouTubeId,
  parseYouTubeStart,
  resizeCrop,
  timeStamp,
  uniqueName,
  type CropAspect,
  type CropRect,
} from '../lib/editor/clip';
import { listClips, listFolders, putClip, requestPersistence } from '../lib/db';
import { acquireWakeLock, pickFiles } from '../lib/platform/device';
import { haptic } from '../lib/platform/haptics';
import { probe } from '../lib/media';
import { browseNativeAssets, isNative } from '../lib/platform/native';
import { goHome, takeStudioSource } from '../lib/navigation/route';
import { clamp, formatBytes, formatClock, formatDuration, formatFullClock, parseTime, safeFileName, uid } from '../lib/shared/util';
import { canUseYouTubeApi, searchYouTube, youTubeDetails, type YtVideo } from '../lib/youtube';
import { toast } from '../state/editor/store';
import { prettyName } from './editor/actions';
import { BackgroundRemovalControls } from './shared/BackgroundRemovalControls';
import { CameraSnippet } from './camera/CameraSnippet';
import { loadPrefs, Progress, savePrefs, Segmented } from './shared/common';
import { createLibraryFolder } from './library/folders';
import { SaveRecording } from './SaveRecording';

const PREFS_KEY = 'rf-studio';
const basedEdition = import.meta.env.MODE !== 'experimental';
/** First guess for the clip length, in seconds. */

interface Prefs {
  folderIds: Partial<Record<LibraryAssetKind, string | null>>;
  /** Preference field written by versions that shared one folder across every asset type. */
  folderId?: string | null;
}

function studioPrefs(): Prefs {
  const saved = loadPrefs<Prefs>(PREFS_KEY, { folderIds: {} });
  const folderIds = saved.folderIds && typeof saved.folderIds === 'object' ? { ...saved.folderIds } : {};
  if (saved.folderId && folderIds.video == null) folderIds.video = saved.folderId;
  return { folderIds };
}

/** What's loaded in the player. */
type Source =
  | { type: 'youtube'; id: string; title: string; channel: string; duration: number; start: number }
  | {
      type: 'file';
      blob: Blob;
      url: string;
      mime: string;
      title: string;
      duration: number;
      width: number;
      height: number;
      assetKind: 'video' | 'audio' | 'image';
      imageKind?: 'gif' | 'image';
      hasVideo: boolean;
      hasAudio: boolean;
      temporaryCloudFile?: boolean;
      screenRecording?: boolean;
    };

interface Busy {
  label: string;
  progress: number | null;
  ctl: AbortController;
}

/**
 * Coordinates local source discovery and library saving. The Based Edition keeps full
 * recordings, while Experimental can crop and clip local/cloud sources.
 */
export function Studio() {
  const [query, setQuery] = useState('');
  const [camera, setCamera] = useState(false);
  const [results, setResults] = useState<YtVideo[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [source, setSource] = useState<Source | null>(null);
  const [times, setTimes] = useState({ start: '', end: '' });
  const [kind, setKind] = useState<LibraryAssetKind>('video');
  const [aspect, setAspect] = useState<CropAspect>('original');
  const [crop, setCrop] = useState<CropRect>(FULL_CROP);
  const [backgroundRemoval, setBackgroundRemoval] = useState<BackgroundRemoval>({ ...DEFAULT_BACKGROUND_REMOVAL });
  const [name, setName] = useState('');
  const [folders, setFolders] = useState<ClipFolder[]>([]);
  const [prefs, setPrefs] = useState<Prefs>(studioPrefs);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ name: string; size: number; kind: LibraryAssetKind } | null>(null);
  const playerRef = useRef<PlayerHandle | null>(null);
  const native = canUseYouTubeApi();

  useEffect(() => savePrefs(PREFS_KEY, prefs), [prefs]);

  // Free the previous file's memory when it's replaced.
  useEffect(() => {
    const url = source?.type === 'file' ? source.url : null;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [source]);

  // Work stops when the route is left.
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(
    () => () => {
      const work = busyRef.current;
      if (work) work.ctl.abort();
    },
    [],
  );
  const duration = source?.duration ?? 0;
  const check = duration > 0 ? checkClipRange(times.start, times.end, duration) : null;
  const isFile = source?.type === 'file';
  const effectiveKind: LibraryAssetKind =
    isFile
      ? source.assetKind === 'image'
        ? (source.imageKind ?? 'image')
        : !source.hasVideo
          ? 'audio'
          : !source.hasAudio && kind === 'audio'
            ? 'video'
            : kind
      : kind;
  const fixed = aspectRatio(aspect);
  const selectedFolderId = prefs.folderIds[effectiveKind] ?? null;

  useEffect(() => {
    let live = true;
    setFolders([]);
    void listFolders(effectiveKind).then(
      (next) => live && setFolders(next),
      (error) => {
        console.error(error);
        if (live) toast('Could not read folders for this asset type', 'error');
      },
    );
    return () => {
      live = false;
    };
  }, [effectiveKind]);

  /** Resets crop, removal, name, feedback, and the time fields (empty means the whole video) for a source. */
  const resetFor = (dur: number, start = 0) => {
    const s = clamp(start, 0, Math.max(0, dur - 0.1));
    setTimes({ start: start > 0 ? formatFullClock(s) : '', end: '' });
    setAspect('original');
    setCrop(FULL_CROP);
    setBackgroundRemoval({ ...DEFAULT_BACKGROUND_REMOVAL });
    setName('');
    setSaved(null);
    setError(null);
  };

  /**
   * Replaces the source with an embedded YouTube player and, when search metadata
   * lacked duration, fills its title/channel/duration without overwriting a newer source.
   */
  const openYouTube = (v: { id: string; title: string; channel: string; duration: number }, start = 0) => {
    busy?.ctl.abort();
    setSource({ type: 'youtube', ...v, start });
    resetFor(v.duration, start);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    if (!v.duration) {
      void youTubeDetails(v.id).then((d) => {
        if (!d) return;
        setSource((s) => (s?.type === 'youtube' && s.id === v.id ? { ...s, title: d.title, channel: d.channel, duration: d.duration } : s));
        if (d.duration) resetFor(d.duration, start);
      });
    }
  };

  /**
   * Probes a blob for dimensions/streams and installs an owned object URL.
   */
  const openFile = async (
    blob: Blob,
    title: string,
    { recorded, signal, ...extra }: { recorded?: { cutout: boolean }; signal?: AbortSignal; temporaryCloudFile?: boolean; screenRecording?: boolean } = {},
  ) => {
    try {
      const type = fileMime(blob.type, title);
      const asset = await probe(blob, title, type);
      if (signal?.aborted) return false;
      const imageKind = asset.kind === 'image' ? (/\.gif$/i.test(title) || type === 'image/gif' ? 'gif' : 'image') : undefined;
      setSource({
        type: 'file',
        blob,
        url: URL.createObjectURL(blob),
        mime: type,
        title: prettyName(title),
        duration: asset.duration,
        width: asset.width,
        height: asset.height,
        assetKind: asset.kind,
        imageKind,
        hasVideo: asset.kind === 'video',
        hasAudio: asset.hasAudio || asset.kind === 'audio',
        ...extra,
      });
      resetFor(asset.duration);
      if (asset.kind === 'audio') setKind('audio');
      else if (imageKind) setKind(imageKind);
      if (recorded) {
        setKind('video');
        setTimes({ start: '', end: '' });
        if (recorded.cutout) setBackgroundRemoval({ ...DEFAULT_BACKGROUND_REMOVAL, mode: 'subject' });
      }
      return true;
    } catch (e) {
      if (signal?.aborted) return false;
      console.error(e);
      setError('This file couldn’t be opened. Try a video, sound, image or GIF file supported by this phone.');
      return false;
    }
  };

  useEffect(() => {
    let active: AbortController | null = null;
    const receive = () => {
      const incoming = takeStudioSource();
      if (!incoming) return;
      const { file, from } = incoming;
      if (basedEdition && from !== 'screen') {
        toast('AssetAndy accepts screen recordings only. Import a recording from your device.', 'info');
        return;
      }
      active?.abort();
      const ctl = new AbortController();
      active = ctl;
      setBusy({ label: 'Opening file', progress: null, ctl });
      void openFile(file, file.name, {
        signal: ctl.signal,
        temporaryCloudFile: from === 'cloud',
        recorded: from === 'screen' ? { cutout: false } : undefined,
        screenRecording: from === 'screen',
      }).then(() => {
        setBusy((current) => (current?.ctl === ctl ? null : current));
      });
    };
    receive();
    window.addEventListener('reelforgeStudioSource', receive);
    return () => {
      window.removeEventListener('reelforgeStudioSource', receive);
      active?.abort();
    };
  }, []);

  /** Opens a local video/audio picker synchronously from the user gesture. */
  const fromDevice = () => {
    // The picker has to open synchronously inside the tap.
    void pickFiles(basedEdition ? 'video/*' : 'video/*,audio/*,image/*', false).then((files) => {
      const f = files[0];
      if (f) void openFile(f, f.name, { screenRecording: basedEdition });
    });
  };

  /** Cancels the current preparation or encoding task. */
  const cancelBusy = () => {
    const work = busyRef.current;
    if (!work) return;
    work.ctl.abort();
  };

  /** Opens a YouTube link or searches through the native/host network adapter. */
  const submit = async (e?: FormEvent, text = query) => {
    e?.preventDefault();
    const q = text.trim();
    if (!q) return;
    (document.activeElement as HTMLElement | null)?.blur();
    setError(null);
    const id = parseYouTubeId(q);
    if (id) {
      openYouTube({ id, title: 'YouTube video', channel: '', duration: 0 }, parseYouTubeStart(q));
      return;
    }
    if (/^https?:\/\//i.test(q) || looksLikeLink(q)) {
      setError('That link isn’t a YouTube video. Paste a YouTube link, or choose a file from this device.');
      return;
    }
    if (!native) {
      setError('Searching YouTube works in the Android app. Here, paste a YouTube link instead.');
      return;
    }
    setSearching(true);
    try {
      setResults(await searchYouTube(q));
    } catch (err) {
      console.error(err);
      setError('Couldn’t search YouTube. Check your connection and try again.');
    } finally {
      setSearching(false);
    }
  };

  /** Reads clipboard text in response to a tap, then feeds it through normal submit routing. */
  const paste = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) return toast('Nothing to paste');
      setQuery(text);
      void submit(undefined, text);
    } catch {
      toast('Long-press the search box and tap Paste');
    }
  };

  /** Copies the player's current time into one of the text range fields. */
  const markNow = (field: 'start' | 'end') => {
    const t = playerRef.current?.time() ?? 0;
    setTimes((s) => ({ ...s, [field]: formatFullClock(Math.round(t * 10) / 10) }));
    haptic('light');
  };

  /** Selects a crop shape and derives a centered/full normalized crop for local media. */
  const pickAspect = (a: CropAspect) => {
    setAspect(a);
    if (source?.type !== 'file') return;
    if (a === 'original') setCrop(FULL_CROP);
    else if (a === 'free') setCrop((c) => (isFullCrop(c) ? { x: 0.1, y: 0.1, w: 0.8, h: 0.8 } : c));
    else setCrop(cropForAspect(source.width, source.height, aspectRatio(a)));
  };

  /** Updates the saved folder preference, prompting to create a folder when selected. */
  const chooseFolder = async (value: string) => {
    if (value !== '__new') {
      setPrefs((p) => ({ ...p, folderIds: { ...p.folderIds, [effectiveKind]: value || null } }));
      return;
    }
    const created = await createLibraryFolder(effectiveKind, folders);
    if (!created) return;
    setFolders((current) => [...current.filter((folder) => folder.id !== created.id), created].sort((a, b) => a.name.localeCompare(b.name)));
    setPrefs((p) => ({ ...p, folderIds: { ...p.folderIds, [effectiveKind]: created.id } }));
  };

  /** Builds the source/time-stamped filename suggested for a valid save range. */
  const defaultName = () => {
    if (!source) return '';
    if (basedEdition) return safeFileName(source.title, 'Recording');
    if (source.type === 'file' && source.assetKind === 'image') return safeFileName(source.title, source.imageKind === 'gif' ? 'GIF' : 'Image');
    if (!check?.ok) return '';
    return `${safeFileName(source.title, 'Clip')} ${timeStamp(check.start)}-${timeStamp(check.end)}`;
  };

  /**
   * Saves full recordings in the Based Edition or encodes the checked range and crop
   * in Experimental, then stores a reusable library record.
   */
  const save = async () => {
    if (source?.type !== 'file' || busy || (!basedEdition && source.assetKind !== 'image' && !check?.ok)) return;
    const range = check?.ok ? check : null;
    const staticImage = source.assetKind === 'image';
    const ctl = new AbortController();
    setError(null);
    setSaved(null);
    const savingLabel = libraryCaptureLabel(effectiveKind);
    setBusy({ label: `Saving ${savingLabel}`, progress: 0, ctl });
    playerRef.current?.pause();
    const lock = await acquireWakeLock();
    try {
      const clipName = safeFileName(name.trim() || defaultName(), 'Clip');
      const captureTime = Math.max(0, Math.min(playerRef.current?.time() ?? range?.start ?? 0, Math.max(0, source.duration - 0.01)));
      let res;
      if (basedEdition) {
        const extension = videoExtension(source.mime);
        const file = new File([source.blob], `${clipName}.${extension}`, { type: source.mime });
        res = {
          file,
          width: source.width,
          height: source.height,
          duration: source.duration,
          poster: await posterFrame(file, Math.min(0.5, source.duration / 2)),
        };
      } else if (staticImage) {
        const extension = source.imageKind === 'gif' ? 'gif' : imageExtension(source.mime);
        const file = new File([source.blob], `${clipName}.${extension}`, { type: source.mime });
        res = { file, width: source.width, height: source.height, duration: 0, poster: await imagePoster(source.blob) };
      } else if (effectiveKind === 'image') {
        res = await captureImage(source.blob, captureTime, {
          name: clipName,
          crop: aspect !== 'original' ? crop : undefined,
          signal: ctl.signal,
        });
      } else if (effectiveKind === 'gif') {
        res = await captureGif(source.blob, range!.start, range!.end, {
          name: clipName,
          crop: aspect !== 'original' ? crop : undefined,
          signal: ctl.signal,
          onProgress: (progress) => !ctl.signal.aborted && setBusy({ label: `Saving ${savingLabel}`, progress, ctl }),
        });
      } else {
        const encoded = await encodeClip(source.blob, {
          kind: effectiveKind,
          start: range!.start,
          end: range!.end,
          crop: effectiveKind === 'video' && aspect !== 'original' ? crop : undefined,
          name: clipName,
          signal: ctl.signal,
          onProgress: (progress) => !ctl.signal.aborted && setBusy({ label: `Saving ${savingLabel}`, progress, ctl }),
        });
        res = {
          ...encoded,
          poster: effectiveKind === 'video' ? await posterFrame(encoded.file, Math.min(0.5, encoded.duration / 2)) : null,
        };
      }
      if (ctl.signal.aborted) return;
      const taken = (await listClips()).map((c) => c.meta.name);
      const finalName = uniqueName(clipName, taken);
      const itemStart = basedEdition || staticImage ? 0 : effectiveKind === 'image' ? captureTime : range!.start;
      const itemEnd = basedEdition ? source.duration : staticImage || effectiveKind === 'image' ? itemStart : range!.end;
      await putClip({
        meta: {
          id: uid('c_'),
          name: finalName,
          kind: basedEdition ? 'video' : effectiveKind,
          mime: res.file.type,
          fileName: res.file.name,
          size: res.file.size,
          duration: res.duration,
          width: res.width,
          height: res.height,
          folderId: folders.some((folder) => folder.id === selectedFolderId) ? selectedFolderId : null,
          source: source.title,
          backgroundRemoval: !basedEdition && effectiveKind === 'video' && hasBackgroundRemoval(backgroundRemoval) ? { ...backgroundRemoval } : undefined,
          start: itemStart,
          end: itemEnd,
          createdAt: Date.now(),
        },
        blob: res.file,
        poster: res.poster,
      });
      void requestPersistence();
      setSaved({ name: finalName, size: res.file.size, kind: basedEdition ? 'video' : effectiveKind });
      setName('');
      haptic('medium');
    } catch (err) {
      if (ctl.signal.aborted) return;
      console.error('Saving the clip failed', err);
      setError(
        (err as Error)?.name === 'QuotaExceededError'
          ? 'The phone is out of space for library assets. Delete some and try again.'
          : (err as Error)?.message || 'Saving failed.',
      );
    } finally {
      void lock?.release();
      setBusy((b) => (b?.ctl === ctl ? null : b));
    }
  };

  const fieldError = check && !check.ok ? check : null;
  const staticImage = source?.type === 'file' && source.assetKind === 'image';
  const captureKinds: LibraryAssetKind[] = basedEdition
    ? []
    : staticImage
    ? []
    : source?.type === 'file'
      ? source.hasVideo
        ? source.hasAudio
          ? ['video', 'audio', 'gif', 'image']
          : ['video', 'gif', 'image']
        : ['audio']
      : ['video', 'audio', 'gif', 'image'];

  return (
    <main className="studio">
      <header className="studio-head">
        <button className="icon-btn" aria-label="Back" onClick={goHome}>
          <ArrowLeft size={22} />
        </button>
        <h1>AssetAndy</h1>
        <button className="icon-btn" aria-label="Record screen" title="Record screen" disabled={!!busy} onClick={() => window.dispatchEvent(new Event('reelforgeRecordScreen'))}>
          <ScreenShare size={22} />
        </button>
        <button className="icon-btn" aria-label="Take screenshot" title="Take screenshot" disabled={!!busy} onClick={() => window.dispatchEvent(new Event('reelforgeScreenshot'))}>
          <ScissorsLineDashed size={22} />
        </button>
        {basedEdition && source && (
          <button className="icon-btn" aria-label="Import a screen recording" disabled={!!busy} onClick={fromDevice}>
            <FolderOpen size={22} />
          </button>
        )}
        {!basedEdition && (
          <>
            <button className="icon-btn" aria-label="Browse for assets" disabled={!!busy} onClick={() => {
              if (!isNative()) {
                window.open('https://duckduckgo.com/', '_blank', 'noopener,noreferrer');
                return;
              }
              void browseNativeAssets().then(({ url }) => {
                if (url) setQuery(url);
              }).catch((err) => {
                console.error('Could not open asset browser', err);
                setError('Could not open the asset browser. Try again.');
              });
            }}>
              <Globe size={22} />
            </button>
            <button className="icon-btn" aria-label="Record video snippet" disabled={!!busy} onClick={() => setCamera(true)}>
              <Video size={22} />
            </button>
            <button className="icon-btn" aria-label="Clip a file from this device" onClick={fromDevice}>
              <FolderOpen size={22} />
            </button>
          </>
        )}
      </header>
      {camera && <CameraSnippet onClose={() => setCamera(false)} onTake={(blob, cutout) => {
        setCamera(false);
        void openFile(blob, 'Camera snippet', { recorded: { cutout } });
      }} />}

      {!basedEdition && <form className="studio-search" role="search" onSubmit={(e) => void submit(e)}>
        <Search size={18} aria-hidden />
        <input
          className="input"
          type="search"
          inputMode="search"
          enterKeyHint="search"
          autoComplete="off"
          aria-label={native ? 'Search YouTube or paste a YouTube link' : 'Paste a YouTube link'}
          placeholder={native ? 'Search YouTube or paste a link…' : 'Paste a YouTube link'}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query ? (
          <button type="button" className="icon-btn" aria-label="Clear" onClick={() => setQuery('')}>
            <X size={18} />
          </button>
        ) : (
          <button type="button" className="icon-btn" aria-label="Paste link" onClick={() => void paste()}>
            <ClipboardPaste size={18} />
          </button>
        )}
      </form>}

      {source && !camera && (
        <section className="studio-stage" aria-label="Player">
          {source.type === 'youtube' ? (
            <YouTubePlayer key={source.id} id={source.id} start={source.start} handle={playerRef} />
          ) : source.assetKind === 'image' ? (
            <img className="studio-image" src={source.url} alt={source.title} />
          ) : (
            <FilePlayer
              key={source.url}
              src={source}
              crop={effectiveKind !== 'audio' && aspect !== 'original' ? crop : null}
              ratio={fixed}
              onCrop={setCrop}
              range={check?.ok ? check : null}
              handle={playerRef}
            />
          )}
        </section>
      )}

      {source && (
        <section className="studio-panel" aria-label="Clip">
          <div className="studio-title">
            <b>{source.title}</b>
            <small>
              {source.type === 'youtube'
                ? [source.channel, source.duration ? formatDuration(source.duration) : null].filter(Boolean).join(' · ') || 'YouTube'
                : [
                    source.assetKind === 'image' ? null : formatDuration(source.duration),
                    source.hasVideo || source.assetKind === 'image' ? `${source.width}×${source.height}` : 'Sound only',
                    formatBytes(source.blob.size),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
            </small>
          </div>

          {source.type === 'file' && source.temporaryCloudFile && <p className="note">Temporary cloud source. Only extracts you save are kept.</p>}

          {source.type === 'file' && source.screenRecording && source.assetKind === 'video' && <SaveRecording recording={source.blob} />}

          {!basedEdition && !staticImage && (
            <>
              <div className="time-fields">
                {(['start', 'end'] as const).map((field) => (
                  <div key={field} className="field">
                    <span className="field-label">{field === 'start' ? 'Start' : 'End'}</span>
                    <div className="time-row">
                      <input
                        className="input tnum"
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        spellCheck={false}
                        aria-label={field === 'start' ? 'Start time, hours minutes seconds' : 'End time, hours minutes seconds'}
                        aria-invalid={fieldError?.field === field || undefined}
                        value={times[field]}
                        disabled={!!busy}
                        onChange={(e) => setTimes((s) => ({ ...s, [field]: e.target.value }))}
                        placeholder="hh:mm:ss"
                        onBlur={(e) => {
                          const v = parseTime(e.target.value);
                          if (v !== null) setTimes((s) => ({ ...s, [field]: formatFullClock(duration ? Math.min(v, duration) : v) }));
                        }}
                      />
                      <button className="chip" disabled={!!busy} onClick={() => markNow(field)}>
                        Now
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              {fieldError ? (
                <p className="error-text" role="alert">
                  {fieldError.error}
                </p>
              ) : (
                <p className="note">
                  {check?.ok ? (
                    <>
                      Capture length <b>{formatClock(check.end - check.start)}</b>. Tap <b>Now</b> to use the player’s position.
                    </>
                  ) : (
                    'hh:mm:ss is hours, minutes, seconds. Leave start empty to begin at the start and end empty to go to the end. Tap Now to mark the player’s position, or type like 1:02.5.'
                  )}
                </p>
              )}
              {check?.ok && (
                <button className="secondary-btn" disabled={!!busy} onClick={() => playerRef.current?.playRange(check.start, check.end)}>
                  <Repeat size={18} aria-hidden />
                  Play the selection
                </button>
              )}
            </>
          )}

          {!basedEdition && source.type === 'file' && captureKinds.length > 1 && (
            <Segmented
              label="Save as"
              value={effectiveKind}
              onChange={(value) => setKind(value)}
              options={captureKinds.map((value) => ({
                value,
                label: libraryCaptureLabel(value),
              }))}
            />
          )}

          {!basedEdition && source.type === 'file' && !staticImage && effectiveKind !== 'audio' && (
            <>
              <h3 className="section-title">
                <CropIcon size={14} aria-hidden /> Crop
              </h3>
              <div className="chips" role="group" aria-label="Crop shape">
                {CROP_ASPECTS.map((a) => (
                  <button key={a.id} className="chip" aria-pressed={aspect === a.id} disabled={!!busy} onClick={() => pickAspect(a.id)}>
                    {a.label}
                  </button>
                ))}
              </div>
              {aspect !== 'original' && (
                <p className="note">Drag the box to move it; drag its corner to resize.</p>
              )}
              {effectiveKind === 'video' && (
                <>
                  <h3 className="section-title">
                    <Eraser size={14} aria-hidden /> Remove background
                  </h3>
                  <BackgroundRemovalControls
                    value={backgroundRemoval}
                    onChange={(patch) => setBackgroundRemoval((current) => ({ ...current, ...patch }))}
                    disabled={!!busy}
                  />
                  {backgroundRemoval.mode !== 'off' && (
                    <p className="note">
                      This choice is saved with the clip and applied when you add it to a Reelly? project. The source file stays untouched.
                    </p>
                  )}
                </>
              )}
              {effectiveKind === 'image' && (
                <p className="note">The still image is captured at the player’s current position. Scrub to the frame you want before saving.</p>
              )}
              {effectiveKind === 'gif' && (
                <p className="note">GIFs use the marked range, at 10 frames per second. Shorten selections longer than 8 seconds.</p>
              )}
            </>
          )}

          {source.type === 'file' ? (
            <>
              <label className="field">
                <span className="field-label">Name</span>
                <input
                  className="input"
                  type="text"
                  autoComplete="off"
                  placeholder={defaultName() || 'Asset name'}
                  value={name}
                  disabled={!!busy}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">Folder</span>
                <select
                  className="input"
                  value={folders.some((folder) => folder.id === selectedFolderId) ? (selectedFolderId ?? '') : ''}
                  disabled={!!busy}
                  onChange={(e) => void chooseFolder(e.target.value)}
                >
                  <option value="">No folder</option>
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                  <option value="__new">New folder…</option>
                </select>
              </label>
              <button className="primary-btn block" disabled={!!busy || (!basedEdition && !staticImage && !check?.ok)} onClick={() => void save()}>
                {effectiveKind === 'audio' ? <Music size={20} aria-hidden /> : effectiveKind === 'image' || effectiveKind === 'gif' ? <ImageIcon size={20} aria-hidden /> : <Scissors size={20} aria-hidden />}
                {basedEdition ? 'Save full recording' : saveCaptureLabel(effectiveKind, !!staticImage)}
              </button>
            </>
          ) : (
            <p className="note">
              You can watch this video and mark times for reference. AssetAndy saves clips only from files on this device, screen recordings, camera snippets or cloud imports.
            </p>
          )}

          {busy && (
            <div className="studio-busy" role="status" aria-live="polite">
              <div className="row">
                <LoaderCircle size={18} className="spin" aria-hidden />
                <span>
                  {busy.label}
                  {busy.progress !== null && ` ${Math.floor(busy.progress * 100)}%`}
                </span>
                <button className="text-btn" onClick={cancelBusy}>
                  Cancel
                </button>
              </div>
              <Progress value={busy.progress} label={busy.label} />
            </div>
          )}
          {saved && !busy && (
            <p className="note" role="status">
              Saved <b>{saved.name}</b> ({formatBytes(saved.size)}) to your {libraryTabLabel(saved.kind)}.
            </p>
          )}
        </section>
      )}

      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {!source && busy && (
        <div className="studio-busy" role="status" aria-live="polite">
          <div className="row">
            <LoaderCircle size={18} className="spin" aria-hidden />
            <span>{busy.label}</span>
            <button className="text-btn" onClick={cancelBusy}>
              Cancel
            </button>
          </div>
          <Progress value={busy.progress} label={busy.label} />
        </div>
      )}

      {!basedEdition && searching && (
        <p className="note" role="status">
          Searching…
        </p>
      )}
      {!basedEdition && results && !searching && (
        <section aria-label="Search results">
          {results.length === 0 ? (
            <p className="note">No videos found.</p>
          ) : (
            <ul className="yt-results" role="list">
              {results.map((v) => (
                <li key={v.id}>
                  <button className="yt-result" aria-current={source?.type === 'youtube' && source.id === v.id} onClick={() => openYouTube(v)}>
                    <span className="thumb">
                      <img src={v.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer" />
                      {v.live ? <small>LIVE</small> : v.duration > 0 && <small>{formatDuration(v.duration)}</small>}
                    </span>
                    <span className="meta">
                      <b>{v.title}</b>
                      <small>{v.channel}</small>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {!source && !results && !busy && (
        <div className="empty">
          <Scissors size={32} aria-hidden />
          {basedEdition ? (
            <>
              <b>Collect an asset</b>
              <span>Record your screen to capture a video, then save the full recording to your library. Only record material you own or have permission to use.</span>
              <button className="primary-btn" onClick={() => window.dispatchEvent(new Event('reelforgeRecordScreen'))}>
                <ScreenShare size={18} aria-hidden />
                Record screen
              </button>
              <button className="secondary-btn" onClick={() => window.dispatchEvent(new Event('reelforgeScreenshot'))}>
                <ScissorsLineDashed size={18} aria-hidden />
                Take screenshot
              </button>
              <button className="secondary-btn" onClick={fromDevice}>
                <FolderOpen size={18} aria-hidden />
                Import a screen recording
              </button>
            </>
          ) : (
            <>
              <b>Capture a library asset</b>
              <span>
                {native
                  ? 'Search or paste a source, record a snippet, or choose a video, sound, image or GIF from this device. Save the result into its matching library tab.'
                  : 'Paste a YouTube link to watch it, or choose a video, sound, image or GIF from this device.'}
              </span>
              <button className="secondary-btn" onClick={fromDevice}>
                <FolderOpen size={18} aria-hidden />
                Choose a file
              </button>
            </>
          )}
        </div>
      )}
    </main>
  );
}

function libraryCaptureLabel(kind: LibraryAssetKind): string {
  return kind === 'video' ? 'Video clip' : kind === 'audio' ? 'Sound' : kind === 'gif' ? 'GIF' : 'Image';
}

function saveCaptureLabel(kind: LibraryAssetKind, importedImage: boolean): string {
  if (kind === 'audio') return 'Save sound';
  if (kind === 'gif') return importedImage ? 'Save GIF' : 'Capture GIF';
  if (kind === 'image') return importedImage ? 'Save image' : 'Capture current frame';
  return 'Save video clip';
}

function libraryTabLabel(kind: LibraryAssetKind): string {
  return kind === 'video' ? 'Clips tab' : kind === 'audio' ? 'Sounds tab' : kind === 'gif' ? 'GIFs tab' : 'Images tab';
}

function imageExtension(mime: string): string {
  const subtype = mime.split('/')[1]?.toLowerCase();
  if (subtype === 'jpeg' || subtype === 'jpg') return 'jpg';
  if (subtype === 'svg+xml') return 'svg';
  if (['png', 'webp', 'avif', 'heic', 'heif', 'bmp'].includes(subtype ?? '')) return subtype!;
  return 'jpg';
}

function videoExtension(mime: string): string {
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('quicktime')) return 'mov';
  if (mime.includes('matroska')) return 'mkv';
  if (mime.includes('mpeg') || mime.includes('m4v')) return 'mp4';
  return 'mp4';
}

function fileMime(type: string, name: string): string {
  const extension = name.split('.').pop()?.toLowerCase();
  const known: Record<string, string> = {
    gif: 'image/gif',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    avif: 'image/avif',
    heic: 'image/heic',
    heif: 'image/heif',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    opus: 'audio/opus',
    flac: 'audio/flac',
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    mkv: 'video/x-matroska',
  };
  if (extension && known[extension]) return known[extension];
  return type && type !== 'application/octet-stream' ? type : 'video/mp4';
}

// ---------------------------------------------------------------------------
// Players

interface PlayerHandle {
  /** Reads the embedded player's current source time in seconds. */
  time(): number;
  /** Pauses preview without changing the marked range. */
  pause(): void;
  /** Starts at `start` and stops playback once `end` is crossed. */
  playRange(start: number, end: number): void;
}

const YT_ORIGIN = 'https://www.youtube-nocookie.com';

/** YouTube's own embedded player, controlled through its postMessage interface (no extra scripts). */
function YouTubePlayer({ id, start, handle }: { id: string; start: number; handle: { current: PlayerHandle | null } }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const time = useRef(start);
  const stopAt = useRef<number | null>(null);

  useEffect(() => {
    /** Sends one command with the privacy-enhanced YouTube origin as the target. */
    const post = (func: string, args: unknown[] = []) =>
      ref.current?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args }), YT_ORIGIN);
    /** Accepts only expected-origin, matching-player messages and enforces range end. */
    const onMsg = (e: MessageEvent) => {
      if (e.origin !== YT_ORIGIN || e.source !== ref.current?.contentWindow) return;
      let data: { event?: string; info?: { currentTime?: number } } | null = null;
      try {
        data = typeof e.data === 'string' ? JSON.parse(e.data) : e.data;
      } catch {
        return;
      }
      const t = data?.info?.currentTime;
      if (data?.event === 'infoDelivery' && typeof t === 'number') {
        time.current = t;
        if (stopAt.current !== null && t >= stopAt.current) {
          stopAt.current = null;
          post('pauseVideo');
        }
      }
    };
    window.addEventListener('message', onMsg);
    handle.current = {
      time: () => time.current,
      pause: () => post('pauseVideo'),
      playRange: (s, end) => {
        stopAt.current = end;
        post('seekTo', [s, true]);
        post('playVideo');
      },
    };
    return () => {
      window.removeEventListener('message', onMsg);
      handle.current = null;
    };
  }, [handle]);

  /** Subscribes this iframe to info delivery so range playback can observe its clock. */
  const listen = () => ref.current?.contentWindow?.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), YT_ORIGIN);
  const params = new URLSearchParams({ enablejsapi: '1', playsinline: '1', rel: '0', origin: location.origin, widget_referrer: location.origin });
  if (start > 0) params.set('start', String(Math.floor(start)));

  return (
    <div className="yt-frame">
      <iframe
        ref={ref}
        src={`${YT_ORIGIN}/embed/${id}?${params}`}
        title="YouTube video player"
        allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
        allowFullScreen
        referrerPolicy="strict-origin-when-cross-origin"
        onLoad={listen}
      />
    </div>
  );
}

interface FileSrc {
  url: string;
  width: number;
  height: number;
  duration: number;
  hasVideo: boolean;
}

/**
 * Native local-media player with fit-to-stage sizing, range playback, scrubbing,
 * and pointer crop movement. It publishes the same imperative handle as YouTube.
 */
function FilePlayer({
  src,
  crop,
  ratio,
  onCrop,
  range,
  handle,
}: {
  src: FileSrc;
  crop: CropRect | null;
  ratio: number | null;
  onCrop: (c: CropRect) => void;
  range: { start: number; end: number } | null;
  handle: { current: PlayerHandle | null };
}) {
  const video = useRef<HTMLVideoElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const stopAt = useRef<number | null>(null);
  const drag = useRef<{ mode: 'move' | 'size'; x: number; y: number; from: CropRect; id: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    handle.current = {
      time: () => video.current?.currentTime ?? 0,
      pause: () => video.current?.pause(),
      playRange: (s, end) => {
        const v = video.current;
        if (!v) return;
        stopAt.current = end;
        v.currentTime = s;
        void v.play().catch(() => undefined);
      },
    };
    return () => {
      handle.current = null;
    };
  }, [handle]);

  // Fit the frame inside the stage so the crop box lines up with the picture.
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    /** Fits the media's source aspect inside the measured stage for aligned crop controls. */
    const fit = () => {
      const r = el.getBoundingClientRect();
      const ar = src.hasVideo && src.width && src.height ? src.width / src.height : 16 / 9;
      const w = Math.min(r.width, r.height * ar);
      setBox({ w, h: w / ar });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [src]);

  /** Publishes clock updates and stops preview exactly when the requested range ends. */
  const onTime = () => {
    const v = video.current;
    if (!v) return;
    setT(v.currentTime);
    if (stopAt.current !== null && v.currentTime >= stopAt.current) {
      stopAt.current = null;
      v.pause();
    }
  };

  /** Toggles unrestricted user playback and cancels any prior range stop. */
  const toggle = () => {
    const v = video.current;
    if (!v) return;
    stopAt.current = null;
    if (v.paused) void v.play().catch(() => undefined);
    else v.pause();
  };

  /** Captures a crop-box or corner pointer and retains normalized drag-start geometry. */
  const down = (mode: 'move' | 'size') => (e: ReactPointerEvent) => {
    if (!crop) return;
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    drag.current = { mode, x: e.clientX, y: e.clientY, from: crop, id: e.pointerId };
    setDragging(true);
  };
  /** Converts CSS movement into normalized crop movement or ratio-constrained resizing. */
  const move = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId || !box.w) return;
    const dx = (e.clientX - d.x) / box.w;
    const dy = (e.clientY - d.y) / box.h;
    onCrop(d.mode === 'move' ? moveCrop(d.from, dx, dy) : resizeCrop(d.from, dx, dy, ratio, src.width, src.height));
  };
  /** Ends crop interaction only for the pointer that owns the current drag. */
  const up = (e: ReactPointerEvent) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
  };

  /** Converts normalized crop/range values to CSS percentages. */
  const pct = (v: number) => `${v * 100}%`;
  const dur = src.duration || 0;

  return (
    <>
      <div className="file-stage" ref={stage}>
        <div className="file-frame" style={{ width: box.w, height: box.h }}>
          <video
            ref={video}
            src={src.url}
            playsInline
            preload="auto"
            onClick={toggle}
            onTimeUpdate={onTime}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
          />
          {!src.hasVideo && (
            <span className="audio-only" aria-hidden onClick={toggle}>
              <Music size={40} />
            </span>
          )}
          {crop && (
            <div
              className="crop-box"
              data-drag={dragging}
              role="img"
              aria-label="Crop area"
              style={{ left: pct(crop.x), top: pct(crop.y), width: pct(crop.w), height: pct(crop.h) }}
              onPointerDown={down('move')}
              onPointerMove={move}
              onPointerUp={up}
              onPointerCancel={up}
            >
              <span
                className="h br"
                style={{ left: '100%', top: '100%' }}
                onPointerDown={down('size')}
                onPointerMove={move}
                onPointerUp={up}
                onPointerCancel={up}
              />
            </div>
          )}
        </div>
      </div>
      <div className="file-controls">
        <button className="icon-btn" aria-label={playing ? 'Pause' : 'Play'} onClick={toggle}>
          {playing ? <Pause size={22} /> : <Play size={22} />}
        </button>
        <span className="tnum time">{formatClock(t)}</span>
        <div className="scrub">
          {range && dur > 0 && <i className="range" style={{ left: pct(range.start / dur), width: pct((range.end - range.start) / dur) }} />}
          <input
            type="range"
            min={0}
            max={dur || 1}
            step={0.05}
            value={Math.min(t, dur || 1)}
            aria-label="Position"
            onChange={(e) => {
              const v = video.current;
              const nt = Number(e.target.value);
              if (v) v.currentTime = nt;
              setT(nt);
            }}
          />
        </div>
        <span className="tnum time dim">{formatClock(dur)}</span>
      </div>
    </>
  );
}
