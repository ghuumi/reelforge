/**
 * Glue for the Android app (Capacitor), and for an app that hosts Reelly? and brings its own
 * networking (see hostNetwork.ts). In a browser every function here falls back to the web behavior,
 * so the same build runs everywhere.
 */
import { Capacitor, CapacitorHttp, registerPlugin, SystemBars, SystemBarsStyle } from '@capacitor/core';
import { throwIfAborted } from '../shared/abort';
import { base64ToBytes, bytesToBase64 } from '../shared/bytes';
import { hostNetwork, type HostNetwork, type HostResponse } from './hostNetwork';
import {
  NATIVE_LIBRARY_MANIFEST,
  NATIVE_STORAGE_ROOT,
} from './nativePaths';

export {
  NATIVE_LIBRARY_ALIAS_CHUNKS,
  NATIVE_LIBRARY_ALIAS_DIRECTORY,
  NATIVE_LIBRARY_ALIAS_HEADS,
  NATIVE_LIBRARY_ALIAS_MANIFEST,
  NATIVE_LIBRARY_ALIAS_PACKAGE,
  NATIVE_LIBRARY_CHUNKS,
  NATIVE_LIBRARY_DIRECTORY,
  NATIVE_LIBRARY_HEADS,
  NATIVE_LIBRARY_LEGACY_CHUNK_PREFIX,
  NATIVE_LIBRARY_LEGACY_CHUNKS,
  NATIVE_LIBRARY_LEGACY_DIRECTORY,
  NATIVE_LIBRARY_LEGACY_FILE,
  NATIVE_LIBRARY_LEGACY_HEADS,
  NATIVE_LIBRARY_LEGACY_MANIFEST,
  NATIVE_LIBRARY_MANIFEST,
  NATIVE_STORAGE_ROOT,
  nativeLegacyRecoveryPackage,
  nativeLibraryDirectoryForMode,
} from './nativePaths';
/** Backward-compatible name for callers that still refer to the automatic recovery pointer. */
export const NATIVE_LIBRARY_FILE = NATIVE_LIBRARY_MANIFEST;
export const NATIVE_MAX_RANGE_BYTES = 3 * 1024 * 1024;
const NATIVE_REPLACEMENT_MAX_BYTES = 32 * 1024 * 1024;
const NATIVE_INT32_MAX = 2_147_483_647;

interface NativeLibraryPlugin {
  indexFile(options: { path: string }): Promise<void>;
  readRange(options: { path: string; offset: number; length: number }): Promise<{ data: string }>;
  storageInfo(): Promise<{ available: number }>;
}

interface NativeHttpPlugin {
  getLimited(options: {
    url: string;
    headers: Record<string, string>;
    maxBytes: number;
  }): Promise<{ status: number; headers: Record<string, string>; url: string; data: string; tooLarge: boolean }>;
}

interface NativeSystemPlugin {
  openAppSettings(): Promise<void>;
  background(): Promise<void>;
  browseAssets(): Promise<{ url?: string }>;
  otherInstalls(): Promise<{ installs?: unknown }>;
  openInstall(options: { package: string }): Promise<{ opened?: boolean }>;
}

/** Another ReelForge or Reelly? edition installed on this phone, with its own separate projects. */
export interface NativeOtherInstall {
  package: string;
  /** The name Android shows under its icon. */
  label: string;
}

/** One file below a folder the user chose with Android's folder picker. */
export interface NativeRecoveryFolderEntry {
  /** Display names from the chosen folder down to the file, joined with `/`. */
  path: string;
  /** The provider's opaque document ID, passed back to readNativeRecoveryFolderRange. */
  id: string;
  /** Bytes, or -1 when the provider doesn't know. */
  size: number;
  mtime: number;
}

interface NativeFolderPlugin {
  pick(): Promise<{ uri?: string }>;
  list(options: { uri: string }): Promise<{ entries?: unknown }>;
  readRange(options: { uri: string; id: string; offset: number; length: number }): Promise<{ data: string }>;
}

const libraryPlugin = registerPlugin<NativeLibraryPlugin>('ReelForgeLibrary');
const httpPlugin = registerPlugin<NativeHttpPlugin>('ReelForgeHttp');
const systemPlugin = registerPlugin<NativeSystemPlugin>('ReelForgeSystem');
const folderPlugin = registerPlugin<NativeFolderPlugin>('ReelForgeFolder');

/** Reports whether Capacitor is running on a native platform rather than in the web build. */
export const isNative = (): boolean => Capacitor.isNativePlatform();

/** Opens Android's app-info page for this installed variant. */
export const openNativeAppSettings = (): Promise<void> => systemPlugin.openAppSettings();

/**
 * Other installed editions (Stable, Experimental, or the short-lived public-alias installs). Each keeps its own
 * projects, so they are opened to make a backup there; this app never reads their private storage.
 */
export async function nativeOtherInstalls(): Promise<NativeOtherInstall[]> {
  if (!isNative()) return [];
  const { installs } = await systemPlugin.otherInstalls();
  if (!Array.isArray(installs)) return [];
  return installs.flatMap((value: unknown) => {
    const item = value as Partial<NativeOtherInstall> | null;
    return item && typeof item.package === 'string' && item.package
      ? [{ package: item.package, label: typeof item.label === 'string' && item.label ? item.label : item.package }]
      : [];
  });
}

/** Opens another known edition. Android only launches the packages ReelForgeSystemPlugin knows, never this one. */
export async function openNativeInstall(packageName: string): Promise<boolean> {
  return isNative() && (await systemPlugin.openInstall({ package: packageName })).opened === true;
}

/** Leaves the app running in the background when Back is pressed on Home. */
export const backgroundNativeApp = (): Promise<void> => systemPlugin.background();

/** Opens an isolated browser and returns the page the user chose, if any. */
export const browseNativeAssets = (): Promise<{ url?: string }> => systemPlugin.browseAssets();

/**
 * Colors the status and navigation bar icons for the app's theme: light icons over the dark app,
 * dark icons over the light one. Left alone they follow the phone's own setting, which can disagree.
 */
export async function nativeSystemBars(theme: 'light' | 'dark'): Promise<void> {
  if (!isNative()) return;
  await SystemBars.setStyle({ style: theme === 'light' ? SystemBarsStyle.Light : SystemBarsStyle.Dark });
}

/** A request as plain data, for networking outside the web view. Bodies must be text (JSON, form data as a string). */
async function describe(input: RequestInfo | URL, init?: RequestInit) {
  const req = new Request(input, init);
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => (headers[k] = v));
  // A WebView Request quietly drops headers that browsers set themselves, like User-Agent and Referer.
  // Networking outside the web view can send them, and YouTube and TikTok check them. Cookies are left to
  // the cookie jar on that side, which keeps them between requests as a browser would.
  if (init?.headers)
    new Headers(init.headers).forEach((v, k) => {
      if (k !== 'cookie') headers[k] = v;
    });
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();
  return { url: req.url, method: req.method, headers, body: body || undefined, signal: req.signal };
}

/**
 * fetch() through the phone's own networking, which isn't limited by browser CORS rules.
 * Only used in the Android app; request bodies must be text (JSON, form data as a string).
 */
export async function nativeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { url, method, headers, body } = await describe(input, init);
  throwIfAborted(init?.signal, 'Aborted');
  const res = await CapacitorHttp.request({
    url,
    method,
    headers,
    data: body,
    responseType: 'arraybuffer',
    shouldEncodeUrlParams: false,
    connectTimeout: 20_000,
    readTimeout: 60_000,
    disableRedirects: init?.redirect === 'error' || init?.redirect === 'manual',
  });
  throwIfAborted(init?.signal, 'Aborted');
  // Asked for an arraybuffer, CapacitorHttp sends the body as base64, except error bodies and anything
  // labelled JSON: those come back as text, parsed when it is valid JSON. Some of YouTube's JSON starts
  // with ")]}'", so it stays text.
  const contentType = Object.entries(res.headers ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '';
  const text = res.status >= 400 || String(contentType).includes('application/json');
  const data: unknown = res.data;
  const bytes =
    typeof data === 'string'
      ? text
        ? new TextEncoder().encode(data)
        : base64ToBytes(data)
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new TextEncoder().encode(typeof data === 'object' ? JSON.stringify(data) : String(data ?? ''));
  const nullBody = res.status === 204 || res.status === 304 || method === 'HEAD';
  const response = new Response(nullBody ? null : bytes, { status: res.status, headers: res.headers });
  Object.defineProperty(response, 'url', { value: res.url || url });
  return response;
}

/** A cookie-free native GET that bounds the response body while the platform reads it. */
export async function nativeFetchLimited(input: RequestInfo | URL, init: RequestInit | undefined, maxBytes: number): Promise<Response> {
  const { url, method, headers } = await describe(input, init);
  if (method !== 'GET' || !Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 4096) {
    throw new TypeError('A bounded native GET requires a response limit from 0 to 4096 bytes.');
  }
  throwIfAborted(init?.signal, 'Aborted');
  const res = await httpPlugin.getLimited({ url, headers, maxBytes });
  throwIfAborted(init?.signal, 'Aborted');
  const nullBody = res.tooLarge || res.status === 204 || res.status === 304;
  const response = new Response(nullBody ? null : res.data, { status: res.status, headers: res.headers });
  Object.defineProperty(response, 'url', { value: res.url || url });
  return response;
}

/**
 * fetch() through the app that hosts Reelly?. The body is read as it arrives, so a large download
 * isn't held in one piece on the way.
 */
async function hostFetch(host: HostNetwork, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { url, method, headers, body, signal } = await describe(input, init);
  throwIfAborted(signal, 'Aborted');
  const res = await host.request({ url, method, headers, body }, signal);
  return toResponse(res, url, method);
}

const lowerCased = (headers: Record<string, unknown>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = String(v);
  return out;
};

function toResponse(res: HostResponse, url: string, method: string): Response {
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    // Cookies stay with the host, as they stay with the phone, and a web page can't read them anyway.
    if (k.toLowerCase() === 'set-cookie') continue;
    try {
      headers.append(k, v);
    } catch {
      // A header that fetch can't carry is dropped.
    }
  }
  const nullBody = res.status === 204 || res.status === 205 || res.status === 304 || method === 'HEAD';
  if (nullBody) void res.body?.cancel().catch(() => undefined);
  // A status text with anything but printable characters would make the Response throw.
  const statusText = /^[\t\x20-\x7e\x80-\xff]*$/.test(res.statusText) ? res.statusText : '';
  const response = new Response(nullBody ? null : res.body, { status: res.status, statusText, headers });
  Object.defineProperty(response, 'url', { value: res.url || url });
  return response;
}

/**
 * Uploads a bounded binary body through Capacitor's native HTTP bridge. `dataType: file`
 * tells Android to decode base64 bytes instead of UTF-8 text, which is required for
 * Reelly? backups and source-media files.
 */
export async function nativePut(input: RequestInfo | URL, blob: Blob, init: RequestInit = {}): Promise<Response> {
  throwIfAborted(init.signal, 'Aborted');
  const url = input instanceof Request ? input.url : String(input);
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, key) => {
    headers[key] = value;
  });
  const data = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
  throwIfAborted(init.signal, 'Aborted');
  const res = await CapacitorHttp.request({
    url,
    method: 'PUT',
    headers,
    data,
    dataType: 'file',
    responseType: 'text',
    shouldEncodeUrlParams: false,
    connectTimeout: 20_000,
    readTimeout: 60_000,
  });
  throwIfAborted(init.signal, 'Aborted');
  return new Response(typeof res.data === 'string' ? res.data : '', { status: res.status, headers: res.headers });
}

/** fetch() that works for any http(s) link: native in the app, normal fetch in a browser. */
export function anyFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const host = hostNetwork();
  if (host) return hostFetch(host, input, init);
  return isNative() ? nativeFetch(input, init) : fetch(input, init);
}

/** Minimal transport request accepted by `nativeNet`. */
export interface HttpRequest {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** Normalized text response, after redirects and with cookie/header spelling made predictable. */
export interface HttpTextResponse {
  status: number;
  /** after redirects */
  url: string;
  /** lower-case names; repeated headers joined with ", " */
  headers: Record<string, string>;
  text: string;
}

/** Cookie-keeping network access for text pages and byte ranges, outside browser CORS. */
export interface NativeNet {
  /** a request whose body is read as text; cookies are kept between requests */
  text(url: string, init?: HttpRequest): Promise<HttpTextResponse>;
  /** a request whose body is read as bytes */
  bytes(url: string, init?: HttpRequest): Promise<Response>;
}

/**
 * Networking in the Android app, or through the app that hosts Reelly?, that isn't limited by browser
 * CORS. Both keep cookies between requests on their own, as a browser would (Android through the cookie
 * manager Capacitor installs).
 */
export const nativeNet: NativeNet = {
  /**
   * Reads a page/API response as text through Android networking.
   *
   * Redirected URLs and normalized headers are retained. Cookies stay in Capacitor's cookie jar;
   * the caller passes no credentials or token through Reelly? servers.
   */
  async text(url, init = {}) {
    const host = hostNetwork();
    if (host) {
      const res = await host.request({ url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body }, init.signal);
      const text = res.body ? await new Response(res.body).text() : '';
      return { status: res.status, url: res.url || url, headers: lowerCased(res.headers), text };
    }
    if (!isNative()) throw new TypeError('Only an app can reach this site, not a browser.');
    throwIfAborted(init.signal, 'Aborted');
    const res = await CapacitorHttp.request({
      url,
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      data: init.body,
      responseType: 'text',
      shouldEncodeUrlParams: false,
      connectTimeout: 20_000,
      readTimeout: 60_000,
    });
    throwIfAborted(init.signal, 'Aborted');
    const data: unknown = res.data;
    return { status: res.status, url: res.url || url, headers: lowerCased(res.headers ?? {}), text: typeof data === 'string' ? data : JSON.stringify(data ?? '') };
  },
  bytes: (url, init = {}) => {
    const request = { method: init.method, headers: init.headers, body: init.body, signal: init.signal };
    const host = hostNetwork();
    return host ? hostFetch(host, url, request) : nativeFetch(url, request);
  },
};

/** Bytes per write when handing files to the native side (base64 grows them by a third). */
const WRITE_CHUNK = 3 * 1024 * 1024;

/** For writes that can take minutes, like a backup of a whole library. */
export interface WriteOptions {
  /** called after each piece with the bytes written so far */
  onProgress?: (written: number) => void;
  /** stops the write and removes the part-written file */
  signal?: AbortSignal;
}

/**
 * Writes a blob incrementally into the Capacitor cache or Documents filesystem.
 *
 * Each 3 MiB chunk is base64-encoded to satisfy plugin APIs. Cancellation is checked around every
 * chunk; any stopped/failed write deletes its partial file so it cannot be mistaken for complete.
 */
async function writeNative(blob: Blob, path: string, directory: 'cache' | 'documents', opts: WriteOptions = {}): Promise<string> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const dir = directory === 'cache' ? Directory.Cache : Directory.Documents;
  try {
    throwIfAborted(opts.signal);
    if (blob.size === 0) {
      await Filesystem.writeFile({ path, data: '', directory: dir, recursive: true });
      opts.onProgress?.(0);
    } else {
      for (let off = 0; off < blob.size; off += WRITE_CHUNK) {
        throwIfAborted(opts.signal);
        const data = bytesToBase64(new Uint8Array(await blob.slice(off, off + WRITE_CHUNK).arrayBuffer()));
        if (off === 0) await Filesystem.writeFile({ path, data, directory: dir, recursive: true });
        else await Filesystem.appendFile({ path, data, directory: dir });
        opts.onProgress?.(Math.min(blob.size, off + WRITE_CHUNK));
      }
    }
    throwIfAborted(opts.signal);
  } catch (e) {
    // A file that stops part-way would sit there looking like a finished one. Android must finish indexing the
    // part first, or a scan still running could leave a record behind that blocks creating this name again.
    if (directory === 'documents') await settleNativeFile(path);
    await Filesystem.deleteFile({ path, directory: dir }).catch(() => undefined);
    throw e;
  }
  return (await Filesystem.getUri({ path, directory: dir })).uri;
}

/** Share copies older than this are removed the next time something is shared. */
const SHARE_COPY_KEEP_MS = 24 * 60 * 60 * 1000;

/**
 * The share sheet needs a copy of the file in the app's cache, and the app that receives it may still be
 * reading that copy long after the sheet closes, so it can't be deleted straight away. Old copies are
 * cleared before the next share instead, which matters because a backup can be gigabytes.
 */
async function removeOldShareCopies(): Promise<void> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  try {
    const { files } = await Filesystem.readdir({ path: 'share', directory: Directory.Cache });
    const cutoff = Date.now() - SHARE_COPY_KEEP_MS;
    await Promise.all(
      files
        .filter((f) => f.type === 'file' && f.mtime < cutoff)
        .map((f) => Filesystem.deleteFile({ path: `share/${f.name}`, directory: Directory.Cache }).catch(() => undefined)),
    );
  } catch {
    // Nothing has been shared yet, or the folder can't be listed. Sharing still works.
  }
}

/** Opens the Android share sheet for a file. */
export async function nativeShare(file: File, title: string, opts?: WriteOptions): Promise<'shared' | 'cancelled'> {
  const { Share } = await import('@capacitor/share');
  await removeOldShareCopies();
  const uri = await writeNative(file, `share/${file.name}`, 'cache', opts);
  try {
    await Share.share({ title, files: [uri], dialogTitle: title });
    return 'shared';
  } catch (e) {
    if (/cancel/i.test(String((e as Error)?.message ?? e))) return 'cancelled';
    throw e;
  }
}

/** Saves a file to Documents/ReelForge on the phone and returns where it went. */
export async function nativeSave(blob: Blob, name: string, opts?: WriteOptions): Promise<string> {
  await writeNative(blob, `${NATIVE_STORAGE_ROOT}/${name}`, 'documents', opts);
  return `Documents/${NATIVE_STORAGE_ROOT}/${name}`;
}

/** Publishes a completed Documents archive only after its temporary write has finished. */
export async function nativeSaveAtomic(blob: Blob, name: string, opts: WriteOptions = {}): Promise<string> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const path = `${NATIVE_STORAGE_ROOT}/${name}`;
  const temp = `${path}.writing`;
  try {
    await nativeWriteFile(blob, temp, opts);
    throwIfAborted(opts.signal);
    await Filesystem.rename({ from: temp, to: path, directory: Directory.Documents });
    try {
      await indexNativeFile(path);
    } catch (error) {
      try {
        const info = await nativeFileInfo(path);
        if (!info || info.size !== blob.size) throw error;
        if (info.size > 0 && (await nativeReadRange(path, 0, 1)).byteLength !== 1) throw error;
      } catch {
        throw error;
      }
    }
  } catch (error) {
    await Filesystem.deleteFile({ path: temp, directory: Directory.Documents }).catch(() => undefined);
    throw error;
  }
  return `Documents/${path}`;
}

/** Whether Documents/ReelForge/<name> is already there, so a save can pick another name instead of replacing it. */
export async function nativeSavedFileExists(name: string): Promise<boolean> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  try {
    await Filesystem.stat({ path: `${NATIVE_STORAGE_ROOT}/${name}`, directory: Directory.Documents });
    return true;
  } catch {
    return false;
  }
}

export interface NativeFileInfo {
  size: number;
  mtime: number;
}

export type NativeDocumentsPermission = 'granted' | 'prompt' | 'denied';

/** Checks public Documents access without opening Android's permission prompt. */
export async function nativeDocumentsPermission(): Promise<NativeDocumentsPermission> {
  if (!isNative()) return 'granted';
  const { Filesystem } = await import('@capacitor/filesystem');
  const status = await Filesystem.checkPermissions();
  if (status.publicStorage === 'granted') return 'granted';
  return status.publicStorage === 'denied' ? 'denied' : 'prompt';
}

/** Requests public Documents access in response to an explicit user action. */
export async function requestNativeDocumentsPermission(): Promise<boolean> {
  if (!isNative()) return true;
  const { Filesystem } = await import('@capacitor/filesystem');
  try {
    const status = await Filesystem.requestPermissions();
    return status.publicStorage === 'granted';
  } catch {
    return false;
  }
}

/** Bytes available on the shared storage volume containing Documents/ReelForge. */
export async function nativeLibraryFreeBytes(): Promise<number> {
  if (!isNative()) return Number.POSITIVE_INFINITY;
  const result = await libraryPlugin.storageInfo();
  if (!Number.isFinite(result.available) || result.available < 0) throw new Error('Could not check the recovery storage space.');
  return result.available;
}

const missingFile = (error: unknown) => /does not exist|not found|no such file/i.test(String((error as Error)?.message ?? error));

/** Reads one Documents file's identity, returning null only when the file is absent. */
export async function nativeFileInfo(path: string): Promise<NativeFileInfo | null> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  try {
    const info = await Filesystem.stat({ path, directory: Directory.Documents });
    return { size: info.size ?? 0, mtime: info.mtime ?? 0 };
  } catch (error) {
    if (missingFile(error)) return null;
    throw error;
  }
}

/** Reads at most one bounded range from a public Documents file through the native file plugin. */
export async function nativeReadRange(path: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > NATIVE_MAX_RANGE_BYTES) {
    throw new RangeError('The native file range is invalid.');
  }
  if (length === 0) return new Uint8Array();
  if (!isNative()) throw new TypeError('Ranged Documents reads are only available in the Android app.');
  // Capacitor Filesystem's offset is an Android Int. V2 snapshots read chunks from offset zero,
  // but a legacy one-file backup can exceed 2 GiB, so only those long offsets need the native bridge.
  if (offset > NATIVE_INT32_MAX) {
    const result = await libraryPlugin.readRange({ path, offset, length });
    return base64ToBytes(result.data);
  }
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const result = await Filesystem.readFile({ path, directory: Directory.Documents, offset, length });
  return result.data instanceof Blob ? new Uint8Array(await result.data.arrayBuffer()) : base64ToBytes(String(result.data));
}

/**
 * Opens Android's folder picker, starting in Documents/ReelForge where the device allows it, and returns the chosen
 * folder's document-tree URI, or null when the user cancels. The read access it grants lasts only while the app runs.
 */
export async function pickNativeRecoveryFolder(): Promise<string | null> {
  if (!isNative()) throw new TypeError('Choosing a recovery folder is only available in the Android app.');
  const { uri } = await folderPlugin.pick();
  return typeof uri === 'string' && uri.length > 0 ? uri : null;
}

/** Lists every file below a folder from pickNativeRecoveryFolder (Android bounds the depth and the number of files). */
export async function listNativeRecoveryFolder(uri: string): Promise<NativeRecoveryFolderEntry[]> {
  if (!isNative()) throw new TypeError('Recovery folders are only available in the Android app.');
  const { entries } = await folderPlugin.list({ uri });
  if (!Array.isArray(entries)) throw new Error('Could not list the chosen folder.');
  const out: NativeRecoveryFolderEntry[] = [];
  for (const raw of entries as unknown[]) {
    const entry = raw as Partial<NativeRecoveryFolderEntry> | null;
    if (typeof entry?.path !== 'string' || !entry.path || typeof entry.id !== 'string' || !entry.id) continue;
    const size = Number.isSafeInteger(entry.size) && entry.size! >= 0 ? entry.size! : -1;
    const mtime = typeof entry.mtime === 'number' && Number.isFinite(entry.mtime) ? entry.mtime : 0;
    out.push({ path: entry.path, id: entry.id, size, mtime });
  }
  return out;
}

/** Reads exactly `length` bytes (at most NATIVE_MAX_RANGE_BYTES) of one file listed by listNativeRecoveryFolder. */
export async function readNativeRecoveryFolderRange(uri: string, id: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > NATIVE_MAX_RANGE_BYTES) {
    throw new RangeError('The native file range is invalid.');
  }
  if (length === 0) return new Uint8Array();
  if (!isNative()) throw new TypeError('Recovery folders are only available in the Android app.');
  const bytes = base64ToBytes((await folderPlugin.readRange({ uri, id, offset, length })).data);
  if (bytes.byteLength !== length) throw new Error('The recovery file ended early.');
  return bytes;
}

/** Reads a bounded text file as independent chunks, never materializing a larger recovery snapshot. */
export async function nativeReadText(path: string, maxBytes: number): Promise<string | null> {
  await recoverInterruptedTextReplacement(path, maxBytes);
  return readNativeTextFile(path, maxBytes);
}

/**
 * Writes one bounded blob to Documents for the recovery mirror and returns once Android has finished indexing it,
 * so the file can safely be renamed or deleted next (see settleNativeFile).
 */
export async function nativeWriteFile(blob: Blob, path: string, opts: WriteOptions = {}): Promise<string> {
  const uri = await writeNative(blob, path, 'documents', opts);
  await settleNativeFile(path);
  return uri;
}

async function readNativeTextFile(path: string, maxBytes: number): Promise<string | null> {
  const info = await nativeFileInfo(path);
  if (!info) return null;
  if (info.size > maxBytes) throw new Error(`The recovery file ${path} is too large.`);
  const decoder = new TextDecoder();
  const parts: string[] = [];
  for (let offset = 0; offset < info.size; offset += NATIVE_MAX_RANGE_BYTES) {
    const length = Math.min(NATIVE_MAX_RANGE_BYTES, info.size - offset);
    parts.push(decoder.decode(await nativeReadRange(path, offset, length), { stream: offset + length < info.size }));
  }
  return parts.join('');
}

async function indexNativeFile(path: string): Promise<void> {
  // Capacitor scans writes, but not the final name after our atomic temp-file rename.
  if (isNative()) await libraryPlugin.indexFile({ path });
}

/**
 * Waits until Android has finished indexing a Documents file this app just wrote. Capacitor starts a media scan
 * after every Documents write without waiting for it. If the file is renamed while that scan is still running, the
 * scan can point Android's record of the file back at the old name. The renamed file is then left without this
 * app's ownership record, and opening it fails with EACCES from then on. Android runs an app's scans one at a time
 * on a shared background thread, so our own scan of the same file finishes only after Capacitor's has. The wait is
 * what matters here; an indexing failure doesn't stop the file from being used.
 */
async function settleNativeFile(path: string): Promise<void> {
  await indexNativeFile(path).catch(() => undefined);
}

/**
 * Repairs the gap between two renames after a process stop. A previous canonical file is known to
 * have been complete, while an initial `.writing` file is promoted only when it is valid JSON.
 */
async function recoverInterruptedTextReplacement(path: string, maxBytes: number): Promise<void> {
  if (await nativeFileInfo(path)) return;
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const directory = Directory.Documents;
  const previous = `${path}.previous`;
  if (await nativeFileInfo(previous)) {
    await Filesystem.rename({ from: previous, to: path, directory });
    await indexNativeFile(path);
    return;
  }
  const writing = `${path}.writing`;
  const info = await nativeFileInfo(writing);
  if (!info || info.size === 0 || info.size > maxBytes) return;
  const text = await readNativeTextFile(writing, maxBytes);
  try {
    if (!text) return;
    JSON.parse(text);
  } catch {
    return;
  }
  // The process that wrote it may have stopped before Android finished indexing it (see settleNativeFile).
  await settleNativeFile(writing);
  await Filesystem.rename({ from: writing, to: path, directory });
  await indexNativeFile(path);
}

/** Atomically publishes recovery JSON while leaving recoverable copies if the process stops. */
export async function nativeReplaceText(path: string, text: string): Promise<void> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const temp = `${path}.writing`;
  const previous = `${path}.previous`;
  const directory = Directory.Documents;
  const remove = (target: string) => Filesystem.deleteFile({ path: target, directory }).catch(() => undefined);
  await recoverInterruptedTextReplacement(path, NATIVE_REPLACEMENT_MAX_BYTES);
  await remove(temp);
  let movedOld = false;
  try {
    await nativeWriteFile(new Blob([text]), temp);
    await remove(previous);
    try {
      await Filesystem.rename({ from: path, to: previous, directory });
      movedOld = true;
    } catch (error) {
      if (!missingFile(error)) throw error;
    }
    try {
      await Filesystem.rename({ from: temp, to: path, directory });
    } catch (error) {
      if (movedOld) await Filesystem.rename({ from: previous, to: path, directory });
      throw error;
    }
    await indexNativeFile(path);
    if (movedOld) await remove(previous);
  } catch (error) {
    await remove(temp);
    throw error;
  }
}

export interface NativeFileEntry {
  name: string;
  type: 'file' | 'directory';
  size?: number;
  mtime: number;
}

/** Lists one Documents directory for cleanup and resumable recovery work. */
export async function nativeDirectory(path: string): Promise<NativeFileEntry[]> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  try {
    const { files } = await Filesystem.readdir({ path, directory: Directory.Documents });
    return files.map((file) => ({ name: file.name, type: file.type, size: file.size, mtime: file.mtime }));
  } catch (error) {
    if (missingFile(error)) return [];
    throw error;
  }
}

/** Removes a known Documents file; absence is a successful idempotent cleanup. */
export async function nativeRemoveFile(path: string): Promise<void> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  await Filesystem.deleteFile({ path, directory: Directory.Documents }).catch((error) => {
    if (!missingFile(error)) throw error;
  });
}
