/**
 * Clip studio route. It resolves device/local/YouTube/social sources into a local
 * playable file, lets the user mark a range and crop, and encodes that source into
 * the reusable clip library without modifying the downloaded source itself.
 */
import {
  ArrowLeft,
  ClipboardPaste,
  Crop as CropIcon,
  Download,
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
  Smartphone,
  Video,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { BackgroundRemoval, ClipFolder, LibraryAssetKind } from '../types';
import { isAbortError } from '../lib/shared/abort';
import { DEFAULT_BACKGROUND_REMOVAL, hasBackgroundRemoval } from '../lib/effects/background';
import {
  canBackgroundDownload,
  cancelBackgroundDownload,
  discardBackgroundDownload,
  listBackgroundDownloads,
  readBackgroundDownload,
  startBackgroundDownload,
  type BackgroundDownloadJob,
  type BackgroundDownloadPlan,
} from '../lib/platform/backgroundDownload';
import { encodeClip, muxStreams, posterFrame } from '../engine/export/clip';
import { captureGif, captureImage, imagePoster } from '../engine/capture';
import {
  aspectRatio,
  checkClipRange,
  CROP_ASPECTS,
  cropForAspect,
  FULL_CROP,
  isDirectMediaUrl,
  isFullCrop,
  looksLikeLink,
  moveCrop,
  parseYouTubeId,
  parseYouTubeStart,
  resizeCrop,
  timeStamp,
  uniqueName,
  youtubeAbsoluteRange,
  youtubeBackgroundRange,
  youtubeOpenedRange,
  youtubeSectionRange,
  type CropAspect,
  type CropRect,
} from '../lib/editor/clip';
import { listClips, listFolders, putClip, requestPersistence } from '../lib/db';
import { acquireWakeLock, pickFiles } from '../lib/platform/device';
import { haptic } from '../lib/platform/haptics';
import { hasHostNetwork } from '../lib/platform/hostNetwork';
import { probe } from '../lib/media';
import { anyFetch, browseNativeAssets, isNative } from '../lib/platform/native';
import { goHome, takeStudioSource } from '../lib/navigation/route';
import { clamp, formatBytes, formatClock, formatDuration, formatFullClock, parseTime, safeFileName, uid } from '../lib/shared/util';
import { experimental, type SocialLink, type YouTubeDownloadedSection } from '@experimental';
import { canUseYouTubeApi, searchYouTube, youTubeDetails, type YtVideo } from '../lib/youtube';
import { toast } from '../state/editor/store';
import { readAppWarningPreference, subscribeAppWarnings } from '../state/appWarnings';
import { prettyName } from './editor/actions';
import { AppWarningChoice } from './shared/AppWarningChoice';
import { BackgroundRemovalControls } from './shared/BackgroundRemovalControls';
import { CameraSnippet } from './camera/CameraSnippet';
import { loadPrefs, Progress, savePrefs, Segmented } from './shared/common';
import { createLibraryFolder } from './library/folders';
import { SaveRecording } from './SaveRecording';

const PREFS_KEY = 'rf-studio';
const QUALITIES = [360, 720, 1080] as const;
const recordingOnly = import.meta.env.MODE !== 'experimental';
/** First guess for the clip length, in seconds. */

interface Prefs {
  quality: number;
  folderIds: Partial<Record<LibraryAssetKind, string | null>>;
  /** Preference field written by versions that shared one folder across every asset type. */
  folderId?: string | null;
}

function studioPrefs(): Prefs {
  const saved = loadPrefs<Prefs>(PREFS_KEY, { quality: hasHostNetwork() ? 1080 : 720, folderIds: {} });
  const folderIds = saved.folderIds && typeof saved.folderIds === 'object' ? { ...saved.folderIds } : {};
  if (saved.folderId && folderIds.video == null) folderIds.video = saved.folderId;
  return { quality: saved.quality, folderIds };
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
      youtubeId?: string;
      /** which download quality made it, so another quality can be fetched */
      quality?: number;
      /** the TikTok or Instagram post it came from */
      sourceUrl?: string;
      temporaryCloudFile?: boolean;
      screenRecording?: boolean;
      /** seconds of the original video that this file's zero corresponds to, for a section download */
      origin?: number;
    };

interface Busy {
  label: string;
  progress: number | null;
  ctl: AbortController;
  /** Native DownloadManager job; the JavaScript controller only owns final consumption. */
  nativeJobId?: string;
  finalizing?: boolean;
}

/**
 * Coordinates source discovery, asynchronous downloads, crop/range controls, and
 * library saving. Foreground saving owns a wake lock, while system downloads can outlive the
 * route. Source replacement revokes old object URLs, and saved preferences survive visits.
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
  // A computer has room for the best the downloader can get; a phone starts lower to spare its memory.
  const [prefs, setPrefs] = useState<Prefs>(studioPrefs);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ name: string; size: number; kind: LibraryAssetKind } | null>(null);
  const playerRef = useRef<PlayerHandle | null>(null);
  const finishDownloadRef = useRef<(job: BackgroundDownloadJob) => Promise<void>>(async () => undefined);
  const refusedDownloadIds = useRef(new Set<string>());
  const finishingDownloadIds = useRef(new Set<string>());
  const native = canUseYouTubeApi();
  // Only Reelly? Experimental can download from YouTube; every other build plays the link and marks times.
  const ytDownload = native ? experimental.YouTubeDownload : null;
  const socialDownload = experimental.SocialDownload;
  const [warningPreference, setWarningPreference] = useState(readAppWarningPreference);
  useEffect(
    () => subscribeAppWarnings(() => setWarningPreference(readAppWarningPreference())),
    [],
  );
  const downloadServices =
    experimental.YouTubeDownload && experimental.SocialDownload
      ? 'YouTube, TikTok, and Instagram'
      : experimental.YouTubeDownload
        ? 'YouTube'
        : 'TikTok and Instagram';
  const showWebDownloadWarning =
    !recordingOnly &&
    !native &&
    !source &&
    warningPreference !== 'hide' &&
    !!(experimental.YouTubeDownload || experimental.SocialDownload);

  useEffect(() => savePrefs(PREFS_KEY, prefs), [prefs]);

  // Free the previous file's memory when it's replaced.
  useEffect(() => {
    const url = source?.type === 'file' ? source.url : null;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [source]);

  // Foreground work stops on leave; system-owned downloads remain active.
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(
    () => () => {
      const work = busyRef.current;
      if (work && (!work.nativeJobId || work.finalizing)) work.ctl.abort();
    },
    [],
  );
  const aspectRef = useRef(aspect);
  aspectRef.current = aspect;

  const duration = source?.duration ?? 0;
  const check = duration > 0 ? checkClipRange(times.start, times.end, duration) : null;
  const origin = source?.type === 'file' ? (source.origin ?? 0) : 0;
  const wanted = youtubeAbsoluteRange(check, origin);
  const section = source ? youtubeSectionRange(wanted, source.duration, source.type === 'file' ? source.origin : undefined) : null;
  const foregroundDownload = !!section || !canBackgroundDownload();
  const isFile = source?.type === 'file';
  // A download from YouTube can be fetched again with the other part (picture or sound).
  const canRedownload = isFile && !!source.youtubeId;
  const effectiveKind: LibraryAssetKind =
    isFile && !canRedownload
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
    if (busy?.nativeJobId) {
      busy.ctl.abort();
      void cancelBackgroundDownload(busy.nativeJobId).catch((err) => {
        console.error('Could not cancel the previous background download', err);
        setError('Could not cancel the previous download. Try again.');
      });
      setBusy(null);
    } else busy?.ctl.abort();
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
   * Probes a blob for dimensions/streams, installs an owned object URL, and either
   * preserves the current range for a quality re-download or resets source controls.
   */
  const openFile = async (
    blob: Blob,
    title: string,
    { recorded, keepTimes, signal, ...extra }: { youtubeId?: string; quality?: number; sourceUrl?: string; origin?: number; keepTimes?: boolean; recorded?: { cutout: boolean }; signal?: AbortSignal; temporaryCloudFile?: boolean; screenRecording?: boolean } = {},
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
      if (keepTimes) {
        setSaved(null);
        setError(null);
        const a = aspectRef.current;
        setCrop(a === 'free' ? { x: 0.1, y: 0.1, w: 0.8, h: 0.8 } : cropForAspect(asset.width, asset.height, aspectRatio(a)));
      } else resetFor(asset.duration);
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
      if (recordingOnly && from !== 'screen') {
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
    void pickFiles(recordingOnly ? 'video/*' : 'video/*,audio/*,image/*', false).then((files) => {
      const f = files[0];
      if (f) void openFile(f, f.name, { screenRecording: recordingOnly });
    });
  };

  /** Hands a resolved plan to Android, cancelling the native job if the tap itself was cancelled. */
  const handoffToAndroid = async (plan: BackgroundDownloadPlan, ctl: AbortController) => {
    if (ctl.signal.aborted) return;
    const job = await startBackgroundDownload(plan);
    if (ctl.signal.aborted) {
      await cancelBackgroundDownload(job.id);
      return;
    }
    setBusy({ label: job.label, progress: job.progress, ctl, nativeJobId: job.id });
    toast('Downloading in the background. You can leave Reelly?.');
  };

  /** Opens, joins, and consumes a completed system download while retaining it after recoverable errors. */
  const finishBackgroundDownload = async (job: BackgroundDownloadJob) => {
    if (finishingDownloadIds.current.has(job.id) || refusedDownloadIds.current.has(job.id)) return;
    finishingDownloadIds.current.add(job.id);
    const ctl = new AbortController();
    setBusy({ label: 'Opening the downloaded file', progress: 0, ctl, nativeJobId: job.id, finalizing: true });
    try {
      const parts = await readBackgroundDownload(job, {
        signal: ctl.signal,
        onProgress: (read, total) => {
          if (!ctl.signal.aborted) setBusy({ label: 'Opening the downloaded file', progress: total ? clamp(read / total, 0, 1) : null, ctl, nativeJobId: job.id, finalizing: true });
        },
      });
      let blob: Blob | null = null;
      let fileName = job.title;
      let opened = false;
      const metadata = job.metadata;
      if (metadata.source === 'youtube') {
        const video = parts.video ?? null;
        const audio = parts.audio ?? null;
        if (!video && !audio) throw new Error('The completed download has no media.');
        if (video && audio) {
          setBusy({ label: 'Joining picture and sound', progress: null, ctl, nativeJobId: job.id, finalizing: true });
          blob = await muxStreams(video, audio, ctl.signal);
        } else blob = video ?? audio;
        const extension = video ? 'mp4' : blob!.type.includes('webm') ? 'webm' : 'm4a';
        fileName = `${job.title}.${extension}`;
        setKind(metadata.captureKind ?? metadata.kind);
        opened = await openFile(blob!, fileName, {
          youtubeId: metadata.youtubeId,
          quality: video ? metadata.quality : undefined,
          keepTimes: true,
        });
        if (opened) {
          setTimes(metadata.times ?? {
            start: formatFullClock(Math.max(0, metadata.start)),
            end: formatFullClock(Math.max(metadata.start + 0.1, metadata.end)),
          });
        }
      } else if (metadata.source === 'social') {
        blob = parts.video ?? null;
        if (!blob) throw new Error('The completed download has no video.');
        fileName = `${job.title}.mp4`;
        opened = await openFile(blob, fileName, { sourceUrl: metadata.sourceUrl });
      } else {
        blob = parts.media ?? Object.values(parts)[0] ?? null;
        if (!blob) throw new Error('The completed download has no media.');
        fileName = metadata.fileName;
        opened = await openFile(blob, fileName, { sourceUrl: metadata.sourceUrl });
      }
      if (ctl.signal.aborted) return;
      if (!opened) {
        refusedDownloadIds.current.add(job.id);
        return;
      }
      try {
        await discardBackgroundDownload(job.id);
      } catch (err) {
        console.error('Could not remove consumed download files', err);
        toast('The video is ready, but its temporary download could not be cleaned up.', 'error');
      }
      setResults(null);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      haptic('medium');
    } catch (err) {
      if (ctl.signal.aborted || isAbortError(err)) return;
      console.error('Opening the background download failed', err);
      refusedDownloadIds.current.add(job.id);
      setError((err as Error)?.message || 'The download is ready, but could not be opened.');
    } finally {
      finishingDownloadIds.current.delete(job.id);
      setBusy((current) => (current?.nativeJobId === job.id ? null : current));
    }
  };
  finishDownloadRef.current = finishBackgroundDownload;

  useEffect(() => {
    if (!canBackgroundDownload()) return;
    let live = true;
    let ticking = false;
    let reportedError = false;
    const sync = async () => {
      if (ticking || !live) return;
      ticking = true;
      try {
        const jobs = await listBackgroundDownloads();
        if (!live) return;
        const current = busyRef.current;
        if (current?.nativeJobId) {
          const changed = jobs.find((job) => job.id === current.nativeJobId);
          if (!changed) {
            setBusy((busy) => (busy?.nativeJobId === current.nativeJobId ? null : busy));
          } else if (changed.status === 'completed') {
            if (!current.finalizing) void finishDownloadRef.current(changed);
          } else if (changed.status === 'failed') {
            refusedDownloadIds.current.add(changed.id);
            setBusy(null);
            setError(changed.error || 'The background download could not finish.');
          } else {
            setBusy((busy) =>
              busy?.nativeJobId === changed.id
                ? { ...busy, label: changed.label, progress: changed.progress }
                : busy,
            );
          }
          return;
        }
        if (current) return;
        const running = jobs.find((job) => job.status === 'pending' || job.status === 'downloading');
        if (running) {
          setBusy({ label: running.label, progress: running.progress, ctl: new AbortController(), nativeJobId: running.id });
          return;
        }
        const completed = jobs.find(
          (job) => job.status === 'completed' && !refusedDownloadIds.current.has(job.id) && !finishingDownloadIds.current.has(job.id),
        );
        if (completed) {
          void finishDownloadRef.current(completed);
          return;
        }
        const failed = jobs.find((job) => job.status === 'failed' && !refusedDownloadIds.current.has(job.id));
        if (failed) {
          refusedDownloadIds.current.add(failed.id);
          setError(failed.error || 'The background download could not finish.');
        }
        reportedError = false;
      } catch (err) {
        if (!live || reportedError) return;
        reportedError = true;
        console.error('Could not check background downloads', err);
        setError('Could not check background downloads. Return to AssetAndy and try again.');
      } finally {
        ticking = false;
      }
    };
    const visible = () => {
      if (document.visibilityState === 'visible') void sync();
    };
    void sync();
    const timer = window.setInterval(() => void sync(), 1000);
    document.addEventListener('visibilitychange', visible);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, []);

  /** Cancels a native job or the current foreground preparation/encoding task. */
  const cancelBusy = () => {
    const work = busyRef.current;
    if (!work) return;
    if (work.nativeJobId) {
      void cancelBackgroundDownload(work.nativeJobId).then(
        () => {
          work.ctl.abort();
          setBusy((current) => (current?.nativeJobId === work.nativeJobId ? null : current));
          toast('Download cancelled');
        },
        (err) => {
          console.error('Could not cancel the background download', err);
          setError('Could not cancel the download. Try again.');
        },
      );
    } else work.ctl.abort();
  };

  /**
   * Dispatches a submitted value to YouTube ID/start parsing, social download, direct
   * media fetch, or native YouTube search and reports unsupported/browser cases.
   */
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
    const social = socialDownload?.parse(q);
    if (socialDownload && social) {
      if (!native) {
        setError(`Downloading from ${socialDownload.siteName(social.site)} works in the Android app. Browsers block it.`);
        return;
      }
      await downloadLink(social);
      return;
    }
    if (isDirectMediaUrl(q)) {
      await fetchLink(q);
      return;
    }
    if (/^https?:\/\//i.test(q) || looksLikeLink(q)) {
      setError(
        socialDownload
          ? 'That link isn’t a YouTube, TikTok or Instagram video, or a media file. Paste one of those, or a link ending in .mp4, .mp3 and so on.'
          : 'That link isn’t a YouTube video or a media file. Paste a YouTube link, or a link ending in .mp4, .mp3 and so on.',
      );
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

  /** Fetches a directly addressable media URL through the native/browser bridge. */
  const fetchLink = async (url: string) => {
    const ctl = new AbortController();
    setBusy({ label: 'Downloading', progress: null, ctl });
    try {
      const fileName = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'Linked video');
      if (canBackgroundDownload()) {
        await handoffToAndroid(
          {
            title: fileName,
            label: 'Downloading linked media',
            parts: [{ key: 'media', urls: [url], mime: 'application/octet-stream', range: 'none' }],
            metadata: { source: 'direct', sourceUrl: url, fileName },
          },
          ctl,
        );
        return;
      }
      const res = await anyFetch(url, { signal: ctl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      await openFile(blob, fileName);
    } catch (err) {
      if (ctl.signal.aborted) return;
      console.error(err);
      setError(
        native
          ? 'Couldn’t download that link. Check it opens in your browser.'
          : 'This site doesn’t let browsers download its files. Save the file to your device first, or use the Android app.',
      );
    } finally {
      setBusy((b) => (b?.ctl === ctl && !b.nativeJobId ? null : b));
    }
  };

  /** Downloads a supported TikTok/Instagram post with progress and cooperative cancel. */
  const downloadLink = async (link: SocialLink) => {
    if (!socialDownload) return;
    if (busy?.nativeJobId) await cancelBackgroundDownload(busy.nativeJobId);
    else busy?.ctl.abort();
    const ctl = new AbortController();
    setBusy({ label: `Opening the ${socialDownload.siteName(link.site)} post`, progress: null, ctl });
    playerRef.current?.pause();
    const lock = canBackgroundDownload() ? null : await acquireWakeLock();
    try {
      if (!canBackgroundDownload()) {
        const got = await socialDownload.download(link, {
          maxHeight: prefs.quality,
          signal: ctl.signal,
          onProgress: (p, label) => !ctl.signal.aborted && setBusy({ label, progress: p, ctl }),
        });
        if (ctl.signal.aborted) return;
        setResults(null);
        await openFile(got.blob, `${got.title}.mp4`, { sourceUrl: link.url });
        window.scrollTo({ top: 0, behavior: 'smooth' });
        haptic('medium');
        return;
      }
      const got = await socialDownload.prepare(link, {
        maxHeight: prefs.quality,
        signal: ctl.signal,
        onProgress: (p, label) => !ctl.signal.aborted && setBusy({ label, progress: p, ctl }),
      });
      await handoffToAndroid(
        {
          title: got.title,
          label: `Downloading from ${socialDownload.siteName(link.site)}`,
          parts: [
            {
              key: 'video',
              urls: got.videoUrls,
              headers: got.headers,
              mime: 'video/mp4',
              range: 'header',
            },
          ],
          metadata: { source: 'social', sourceUrl: link.url },
        },
        ctl,
      );
    } catch (err) {
      if (ctl.signal.aborted) return;
      console.error(err);
      setError(
        socialDownload.isError(err) ? err.message : `Couldn’t download from ${socialDownload.siteName(link.site)}. Check your connection and try again.`,
      );
    } finally {
      void lock?.release();
      setBusy((b) => (b?.ctl === ctl && !b.nativeJobId ? null : b));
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

  /** Downloads the YouTube video so it can be cropped and saved. */
  /**
   * Downloads the selected YouTube stream variant, joins separate picture/sound when
   * necessary, and reopens the result as a local crop-able file while retaining times.
   */
  const download = async () => {
    if (!ytDownload) return;
    if (source?.type !== 'youtube' && !(source?.type === 'file' && source.youtubeId)) return;
    const id = source.type === 'youtube' ? source.id : source.youtubeId!;
    const title = source.title;
    const want: 'audio' | 'video' = effectiveKind === 'audio' ? 'audio' : 'video';
    const ctl = new AbortController();
    setError(null);
    setBusy({ label: 'Connecting to YouTube', progress: null, ctl });
    playerRef.current?.pause();
    // Only a part of a long video is worth the extra requests; the whole video downloads in the background.
    const lock = foregroundDownload ? await acquireWakeLock() : null;
    try {
      if (section) {
        const opts = {
          kind: want,
          maxHeight: prefs.quality,
          signal: ctl.signal,
          onProgress: (p: number, label: string) => !ctl.signal.aborted && setBusy({ label, progress: p, ctl }),
        };
        let got: YouTubeDownloadedSection | null = null;
        try {
          got = await ytDownload.downloadSection(id, opts, section.start, section.end);
        } catch (err) {
          if (ctl.signal.aborted) return;
          console.warn('Section download unavailable; downloading the whole video', err);
        }
        if (got) {
          setBusy({ label: 'Preparing the section', progress: null, ctl });
          const blob = await muxStreams(got.video, got.audio, ctl.signal, got.origin);
          if (ctl.signal.aborted) return;
          const ext = got.video ? 'mp4' : 'm4a';
          const opened = await openFile(blob, `${got.title || title}.${ext}`, {
            youtubeId: id,
            quality: got.video ? prefs.quality : undefined,
            origin: got.origin,
            keepTimes: true,
          });
          if (opened) {
            setTimes({ start: formatFullClock(section.start - got.origin), end: formatFullClock(section.end - got.origin) });
            haptic('medium');
          }
          return;
        }
        setBusy({ label: 'Connecting to YouTube', progress: null, ctl });
      }
      if (!canBackgroundDownload()) {
        const got = await ytDownload.download(id, {
          kind: want,
          maxHeight: prefs.quality,
          signal: ctl.signal,
          onProgress: (p, label) => !ctl.signal.aborted && setBusy({ label, progress: p, ctl }),
        });
        let blob: Blob;
        if (got.video && got.audio) {
          setBusy({ label: 'Joining picture and sound', progress: null, ctl });
          blob = await muxStreams(got.video, got.audio, ctl.signal);
        } else blob = (got.video ?? got.audio)!;
        if (ctl.signal.aborted) return;
        const ext = got.video ? 'mp4' : blob.type.includes('webm') ? 'webm' : 'm4a';
        const opened = await openFile(blob, `${got.title || title}.${ext}`, { youtubeId: id, quality: got.video ? prefs.quality : undefined, keepTimes: true });
        if (opened) {
          const openedRange = youtubeOpenedRange(wanted);
          if (openedRange) setTimes(openedRange);
          haptic('medium');
        }
        return;
      }
      const got = await ytDownload.prepare(id, {
        kind: want,
        maxHeight: prefs.quality,
        signal: ctl.signal,
        onProgress: (p, label) => !ctl.signal.aborted && setBusy({ label, progress: p, ctl }),
      });
      const range = youtubeBackgroundRange(times, wanted, duration || got.duration);
      await handoffToAndroid(
        {
          title: got.title || title,
          label: want === 'audio' ? 'Downloading sound' : 'Downloading video',
          parts: [
            ...(got.video
              ? [{ key: 'video', urls: [got.video.url], mime: got.video.mime, bytes: got.video.bytes, range: 'query' as const }]
              : []),
            ...(got.audio
              ? [{ key: 'audio', urls: [got.audio.url], mime: got.audio.mime, bytes: got.audio.bytes, range: 'query' as const }]
              : []),
          ],
          metadata: { source: 'youtube', youtubeId: id, kind: want, captureKind: effectiveKind, quality: prefs.quality, ...range },
        },
        ctl,
      );
    } catch (err) {
      if (ctl.signal.aborted) return;
      console.error(err);
      setError((err as Error)?.message || 'Downloading failed.');
    } finally {
      void lock?.release();
      setBusy((b) => (b?.ctl === ctl && !b.nativeJobId ? null : b));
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
    if (source.type === 'file' && source.assetKind === 'image') return safeFileName(source.title, source.imageKind === 'gif' ? 'GIF' : 'Image');
    if (!check?.ok) return '';
    return `${safeFileName(source.title, 'Clip')} ${timeStamp(check.start)}-${timeStamp(check.end)}`;
  };

  /**
   * Encodes the checked time range and optional crop, creates poster/metadata, stores
   * a unique library record, and exposes quota/encoding failures without losing input.
   */
  const save = async () => {
    if (source?.type !== 'file' || busy || (source.assetKind !== 'image' && !check?.ok)) return;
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
      if (staticImage) {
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
      const itemStart = staticImage ? 0 : effectiveKind === 'image' ? captureTime + (source.origin ?? 0) : range!.start + (source.origin ?? 0);
      const itemEnd = staticImage || effectiveKind === 'image' ? itemStart : range!.end + (source.origin ?? 0);
      await putClip({
        meta: {
          id: uid('c_'),
          name: finalName,
          kind: effectiveKind,
          mime: res.file.type,
          fileName: res.file.name,
          size: res.file.size,
          duration: res.duration,
          width: res.width,
          height: res.height,
          folderId: folders.some((folder) => folder.id === selectedFolderId) ? selectedFolderId : null,
          source: source.title,
          youtubeId: source.youtubeId,
          sourceUrl: source.sourceUrl,
          backgroundRemoval: effectiveKind === 'video' && hasBackgroundRemoval(backgroundRemoval) ? { ...backgroundRemoval } : undefined,
          start: itemStart,
          end: itemEnd,
          createdAt: Date.now(),
        },
        blob: res.file,
        poster: res.poster,
      });
      void requestPersistence();
      setSaved({ name: finalName, size: res.file.size, kind: effectiveKind });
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

  const needsDownload =
    source?.type === 'youtube' ||
    (canRedownload && ((effectiveKind === 'audio' && !source.hasAudio) || (effectiveKind !== 'audio' && !source.hasVideo)));
  const fieldError = check && !check.ok ? check : null;
  const staticImage = source?.type === 'file' && source.assetKind === 'image';
  const captureKinds: LibraryAssetKind[] = staticImage
    ? []
    : source?.type === 'file' && !canRedownload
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
        {recordingOnly && source && (
          <button className="icon-btn" aria-label="Import a screen recording" disabled={!!busy} onClick={fromDevice}>
            <FolderOpen size={22} />
          </button>
        )}
        {!recordingOnly && (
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

      {!recordingOnly && <form className="studio-search" role="search" onSubmit={(e) => void submit(e)}>
        <Search size={18} aria-hidden />
        <input
          className="input"
          type="search"
          inputMode="search"
          enterKeyHint="search"
          autoComplete="off"
          aria-label={
            native ? (socialDownload ? 'Search YouTube or paste a YouTube, TikTok or Instagram link' : 'Search YouTube or paste a YouTube link') : 'Paste a YouTube or video link'
          }
          placeholder={native ? (socialDownload ? 'Search YouTube or paste a TikTok, Instagram link…' : 'Search YouTube or paste a link…') : 'Paste a YouTube or video link'}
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

      {showWebDownloadWarning && (
        <div className="notice" role="note">
          <Smartphone size={20} aria-hidden />
          <div className="body">
            <b>{downloadServices} downloads need the Android app</b>
            <p>
              You can still open a supported video link or choose a file from this device. Browsers cannot download directly from {downloadServices}. Open the Android app when you need those downloads.
            </p>
            {warningPreference === 'ask' && <AppWarningChoice />}
          </div>
        </div>
      )}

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

          {!staticImage && (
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

          {captureKinds.length > 1 && (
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

          {!staticImage && effectiveKind !== 'audio' && (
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
                <p className="note">
                  {source.type === 'youtube'
                    ? 'You can drag the crop box once the video is downloaded.'
                    : 'Drag the box to move it; drag its corner to resize.'}
                </p>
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
                      This choice is saved with the clip and applied when you add it to a Reelly? project. The downloaded source file stays untouched.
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

          {needsDownload ? (
            <>
              {effectiveKind !== 'audio' && (
                <div className="chips" role="group" aria-label="Download quality">
                  {QUALITIES.map((q) => (
                    <button
                      key={q}
                      className="chip"
                      aria-pressed={prefs.quality === q}
                      disabled={!!busy}
                      onClick={() => setPrefs((p) => ({ ...p, quality: q }))}
                    >
                      {q}p
                    </button>
                  ))}
                </div>
              )}
              <button className="primary-btn block" disabled={!!busy || !ytDownload} onClick={() => void download()}>
                <Download size={20} aria-hidden />
                {effectiveKind === 'audio' ? 'Download the sound to clip it' : `Download to save a ${libraryCaptureLabel(effectiveKind)}`}
              </button>
              <p className="note">
                {ytDownload
                  ? foregroundDownload
                    ? 'Keep AssetAndy open while downloading. If a section is unavailable, the whole video may be downloaded instead. Only download videos you own or have permission to use.'
                    : 'The download continues if you leave Reelly? or lock the screen. When it is ready, open AssetAndy to make your clip. Only download videos you own or have permission to use.'
                  : native
                    ? 'This version of Reelly? doesn’t download from YouTube. You can still watch it and mark the times, or open a file from your device.'
                    : 'Downloading from YouTube works only in Reelly? Experimental on Android. Here you can still watch and mark the times.'}
              </p>
            </>
          ) : (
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
              <button className="primary-btn block" disabled={!!busy || (!staticImage && !check?.ok)} onClick={() => void save()}>
                {effectiveKind === 'audio' ? <Music size={20} aria-hidden /> : effectiveKind === 'image' || effectiveKind === 'gif' ? <ImageIcon size={20} aria-hidden /> : <Scissors size={20} aria-hidden />}
                {saveCaptureLabel(effectiveKind, !!staticImage)}
              </button>
            </>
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

      {!recordingOnly && searching && (
        <p className="note" role="status">
          Searching…
        </p>
      )}
      {!recordingOnly && results && !searching && (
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
          {recordingOnly ? (
            <>
              <b>Collect an asset</b>
              <span>Record your screen to capture a video, then mark the moments you want to save. Only record material you own or have permission to use.</span>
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
