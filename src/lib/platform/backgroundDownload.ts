/**
 * Android-only background download bridge.
 *
 * Android's DownloadManager owns the network request and survives the WebView process. Source files
 * stay in app-specific storage until Clip studio has read them, so completed jobs remain recoverable
 * after the phone or app was closed.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import type { LibraryAssetKind } from '../../types';
import { throwIfAborted } from '../shared/abort';
import { base64ToBytes } from '../shared/bytes';
import { uid } from '../shared/util';

export type BackgroundDownloadStatus = 'pending' | 'downloading' | 'completed' | 'failed';

export interface BackgroundDownloadPartPlan {
  key: string;
  urls: string[];
  headers?: Record<string, string>;
  mime: string;
  /** Number of bytes expected when the source exposes a content length. */
  bytes?: number;
  /** How a full-file byte range is expressed for servers that require one. */
  range?: 'none' | 'header' | 'query';
}

export type BackgroundDownloadMetadata =
  | {
      source: 'youtube';
      youtubeId: string;
      kind: 'video' | 'audio';
      /** Library output selected before a video-only or audio-only download. */
      captureKind?: LibraryAssetKind;
      quality: number;
      start: number;
      end: number;
      times?: { start: string; end: string };
    }
  | { source: 'social'; sourceUrl: string }
  | { source: 'direct'; sourceUrl: string; fileName: string };

export interface BackgroundDownloadPlan {
  title: string;
  label: string;
  parts: BackgroundDownloadPartPlan[];
  metadata: BackgroundDownloadMetadata;
}

export interface BackgroundDownloadPart {
  key: string;
  mime: string;
  size: number;
  state: 'pending' | 'downloading' | 'done' | 'failed';
}

export interface BackgroundDownloadJob {
  id: string;
  title: string;
  label: string;
  status: BackgroundDownloadStatus;
  error: string | null;
  progress: number | null;
  downloadedBytes: number;
  totalBytes: number;
  createdAt: number;
  updatedAt: number;
  parts: BackgroundDownloadPart[];
  metadata: BackgroundDownloadMetadata;
}

interface NativeDownloadPlugin {
  requestNotifications(): Promise<{ granted: boolean }>;
  start(plan: BackgroundDownloadPlan & { id: string }): Promise<BackgroundDownloadJob>;
  list(): Promise<{ jobs: BackgroundDownloadJob[] }>;
  cancel(options: { id: string }): Promise<void>;
  discard(options: { id: string }): Promise<void>;
  readChunk(options: {
    id: string;
    key: string;
    offset: number;
    length: number;
  }): Promise<{ data: string; size: number; mime: string; done: boolean }>;
}

const native = registerPlugin<NativeDownloadPlugin>('ReelForgeDownload');
const READ_CHUNK = 256 * 1024;

/** Reports whether this build can hand downloads to Android's system downloader. */
export const canBackgroundDownload = (): boolean => Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';

/**
 * Starts a persistent Android download and asks for a completion notification.
 *
 * Notification permission is optional for the transfer; declining it still permits the system
 * DownloadManager request, but prevents Reelly?'s "ready" banner from appearing in notifications.
 */
export async function startBackgroundDownload(plan: BackgroundDownloadPlan): Promise<BackgroundDownloadJob> {
  if (!canBackgroundDownload()) throw new Error('Background downloads require the Android app.');
  await native.requestNotifications();
  return native.start({ ...plan, id: uid('d_') });
}

/** Reconciles system download completion and returns jobs newest first. */
export async function listBackgroundDownloads(): Promise<BackgroundDownloadJob[]> {
  if (!canBackgroundDownload()) return [];
  const { jobs } = await native.list();
  return jobs.sort((a, b) => b.createdAt - a.createdAt);
}

/** Cancels an in-progress or not-yet-consumed native download and removes its files. */
export async function cancelBackgroundDownload(id: string): Promise<void> {
  if (!canBackgroundDownload()) return;
  await native.cancel({ id });
}

/** Removes completed native files after Clip studio has successfully consumed them. */
export async function discardBackgroundDownload(id: string): Promise<void> {
  if (!canBackgroundDownload()) return;
  await native.discard({ id });
}

/**
 * Reads a completed DownloadManager result in bounded bridge chunks.
 *
 * Reading chunks avoids passing a multi-megabyte base64 string through Capacitor. The resulting
 * Blobs are still source references in memory, matching the existing in-app download contract.
 */
export async function readBackgroundDownload(
  job: BackgroundDownloadJob,
  options: { signal?: AbortSignal; onProgress?: (read: number, total: number) => void } = {},
): Promise<Record<string, Blob>> {
  if (!canBackgroundDownload()) throw new Error('Background downloads require the Android app.');
  const output: Record<string, Blob> = {};
  const overall = job.parts.reduce((sum, part) => sum + part.size, 0);
  let finished = 0;
  for (const part of job.parts) {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let offset = 0;
    for (;;) {
      throwIfAborted(options.signal, 'Cancelled');
      const next = await native.readChunk({ id: job.id, key: part.key, offset, length: READ_CHUNK });
      if (next.data) {
        const bytes = base64ToBytes(next.data);
        // A chunk that reaches past the file means the bridge re-sent earlier bytes; stop rather than read on forever.
        if (offset + bytes.byteLength > next.size) throw new Error('The downloaded file changed while it was being opened.');
        chunks.push(bytes);
        offset += bytes.byteLength;
        options.onProgress?.(finished + offset, overall || Math.max(0, next.size));
      }
      if (next.done) {
        if (offset !== next.size) throw new Error('The downloaded file changed while it was being opened.');
        break;
      }
      if (!next.data) throw new Error('The downloaded file could not be read.');
    }
    output[part.key] = new Blob(chunks, { type: part.mime });
    finished += part.size;
  }
  options.onProgress?.(overall, overall);
  return output;
}
