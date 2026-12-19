import { isAbortError, throwIfAborted } from '../shared/abort';
import { BUILD_ID } from '../build';
import { appStore } from '../backup/backupStore';
import {
  isAsset,
  isFolder,
  isProject,
  normalizeClipMeta,
  normalizeProjectMakeup,
  SETTING_KEYS,
  type BlobRef,
} from '../backup/backup';
import { portableSetting } from '../cloud/authentication/connectionSettings';
import {
  currentLibraryActor,
  libraryRevision,
  listLocalLibraryRecords,
  mergeLocalLibraryRecord,
} from '../db';
import { errorMessage } from '../shared/errors';
import {
  LIBRARY_CHANGED_EVENT,
  LIBRARY_CHUNK_BYTES,
  LIBRARY_CHUNK_SPARES,
  LIBRARY_MANIFEST_MAX_BYTES,
  compareLibraryVersions,
  createLibraryManifest,
  legacyLibraryVersion,
  libraryChunkPath,
  libraryRecordKey,
  parseLibraryManifest,
  sha256Hex,
  type LibraryBlobRef,
  type LibraryChunk,
  type LibrarySnapshotManifest,
  type LibrarySnapshotRecord,
  type LocalLibraryRecord,
} from './librarySnapshot';
import {
  isNative,
  NATIVE_LIBRARY_ALIAS_HEADS,
  NATIVE_LIBRARY_ALIAS_MANIFEST,
  NATIVE_LIBRARY_ALIAS_PACKAGE,
  NATIVE_LIBRARY_CHUNKS,
  NATIVE_LIBRARY_LEGACY_DIRECTORY,
  NATIVE_LIBRARY_HEADS,
  NATIVE_LIBRARY_LEGACY_FILE,
  NATIVE_LIBRARY_LEGACY_HEADS,
  NATIVE_LIBRARY_LEGACY_MANIFEST,
  NATIVE_LIBRARY_MANIFEST,
  nativeDirectory,
  nativeFileInfo,
  nativeDocumentsPermission,
  nativeLibraryFreeBytes,
  nativeReadRange,
  nativeReadText,
  nativeRemoveFile,
  nativeReplaceText,
  nativeWriteFile,
  type NativeFileEntry,
} from '../platform/native';

const MIRRORED_REVISION_KEY = 'rf-library-mirror-revision-v2';
const IMPORTED_SNAPSHOT_KEY = 'rf-library-imported-snapshot-v2';
const IMPORTED_LEGACY_FILE_KEY = 'rf-library-imported-legacy-file-v3';
const DENIED_SINCE_KEY = 'rf-library-denied-since-v2';
const LEGACY_INDEX_MAX_BYTES = 64 * 1024 * 1024;
const LEGACY_HEAD = 12;
const LEGACY_TAIL = 12;
const LEGACY_MAGIC = new TextEncoder().encode('RFBACKUP');
const MAX_HEADS = 256;
const CLEANUP_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** How long a file Android denies in this package's own folder keeps unused chunks from being cleaned up. */
const DENIED_HOLD_MS = 90 * 24 * 60 * 60 * 1000;
const MIRROR_FREE_SPACE_RESERVE_BYTES = 64 * 1024 * 1024;
/** Spare names for the canonical manifest and this install's head, used when Android denies the app the original. */
const RECOVERY_FILE_SPARES = 3;

export const LIBRARY_SYNC_ERROR_EVENT = 'reelforge:library-sync-error';
export const LIBRARY_SYNC_PROGRESS_EVENT = 'reelforge:library-sync-progress';

export interface LibrarySyncProgress {
  phase: 'read' | 'restore' | 'write';
  progress: number;
  label: string;
}

export interface LibrarySyncOptions {
  signal?: AbortSignal;
  onProgress?: (progress: LibrarySyncProgress) => void;
}

export type LibraryMirrorPublication = 'not-attempted' | 'not-needed' | 'unchanged' | 'published' | 'failed';

export class LibraryMirrorPublicationError extends Error {
  readonly mirrored: boolean;
  readonly warning: string;

  constructor(
    cause: unknown,
    readonly recoveryComplete: boolean,
    readonly mirrorPublication: 'published' | 'failed',
    readonly restored: number,
    readonly records: number,
  ) {
    const warning = friendlyError(cause);
    super(warning);
    this.name = 'LibraryMirrorPublicationError';
    this.warning = warning;
    this.mirrored = mirrorPublication === 'published';
  }
}

export interface LibrarySyncResult {
  /** True when recovery passed the permission, completeness, and restore-failure guards. */
  recoveryComplete: boolean;
  /** The outcome of publishing this local view, independent of recovery completion. */
  mirrorPublication: LibraryMirrorPublication;
  restored: number;
  /** True only when this sync wrote a new mirror snapshot. */
  mirrored: boolean;
  records: number;
  permissionRequired?: boolean;
  /** Records that could not be restored this time; the recovery copy is left untouched so a later sync retries them. */
  skipped?: number;
  /** Why the recovery copy could not be refreshed, when restoring still succeeded. */
  warning?: string;
}

let syncing: Promise<LibrarySyncResult> | null = null;
let mirrorStarted = false;
let mirrorTimer: ReturnType<typeof setTimeout> | undefined;
let mirrorSyncing = false;
let mirrorRequested = false;
const verifiedChunks = new Map<string, string>();
let lastImportedLegacyFile: string | null = null;

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The recovery files still work; this marker only avoids repeating an identical merge.
  }
}

function rememberImportedLegacyFile(signature: string): void {
  try {
    localStorage.setItem(IMPORTED_LEGACY_FILE_KEY, signature);
    lastImportedLegacyFile = null;
  } catch {
    lastImportedLegacyFile = signature;
  }
}

function progress(options: LibrarySyncOptions, phase: LibrarySyncProgress['phase'], value: number, label: string): void {
  options.onProgress?.({ phase, progress: Math.min(1, Math.max(0, value)), label });
}

const errorText = errorMessage;
const RETRY_DELAYS_MS = [150, 600];

/** Retries a flaky Documents read (Android can briefly refuse to open a file another process is scanning). */
async function retried<T>(work: () => Promise<T>, signal?: AbortSignal, retryable: (error: unknown) => boolean = () => true): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (isAbortError(error) || attempt >= RETRY_DELAYS_MS.length || !retryable(error)) throw error;
      throwIfAborted(signal);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
  }
}

/** Keeps a message readable in a toast by shortening the long storage paths Android puts in errors. */
const friendlyError = (error: unknown): string =>
  isDocumentsPermissionError(error)
    ? 'Documents access is denied. On Android 11 or later, files from a previous installation may be inaccessible. Restore an exported backup instead.'
    : errorText(error).replace(/(?:file:\/\/)?\/storage\/[^\s'",]+\/(Documents\/ReelForge\/[^\s'",]*)/g, '$1').replace(/Documents\/ReelForge\/Library\/[^\s'",]*\//g, 'Documents/ReelForge/…/');

function isDocumentsPermissionError(error: unknown): boolean {
  const text = errorText(error);
  return /\bEACCES\b|permission denied|not allowed to access|external storage/i.test(text);
}
const recordKey = (record: LocalLibraryRecord | LibrarySnapshotRecord) => libraryRecordKey(record.kind, record.id);
const kindOrder: Record<LibrarySnapshotRecord['kind'], number> = { folder: 0, media: 1, clip: 2, project: 3 };

function sortedRecords(records: LibrarySnapshotRecord[]): LibrarySnapshotRecord[] {
  return records.sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || a.id.localeCompare(b.id));
}

function mergeSnapshotRecords(manifests: LibrarySnapshotManifest[]): { records: LibrarySnapshotRecord[]; settings: Record<string, string>; token: string } {
  const records = new Map<string, LibrarySnapshotRecord>();
  const settings: Record<string, string> = {};
  const tokens: string[] = [];
  for (const manifest of [...manifests].sort((a, b) => a.writer.localeCompare(b.writer) || b.createdAt - a.createdAt)) {
    tokens.push(`${manifest.writer}:${manifest.recordsHash}`);
    for (const [key, value] of Object.entries(manifest.settings)) if (!(key in settings)) settings[key] = value;
    for (const record of manifest.records) {
      const current = records.get(recordKey(record));
      if (!current || compareLibraryVersions(record.version, current.version) > 0) records.set(recordKey(record), record);
    }
  }
  return { records: sortedRecords([...records.values()]), settings, token: tokens.join('|') };
}

interface RecoveryRead {
  records: LibrarySnapshotRecord[];
  settings: Record<string, string>;
  token: string;
  /** False when a recovery file was damaged or vanished while it was read: publishing then could hide its records. */
  complete: boolean;
  failure?: unknown;
  /** The first recovery file Android denies this app. Such files are left as they are (see holdCleanupFor for chunks). */
  denied?: unknown;
  deniedPaths?: string[];
  aliasWarning?: unknown;
}

/** A recovery JSON file's name, then the spare names its copy moves to when Android denies this app the file. */
function recoveryFileNames(path: string): string[] {
  return [path, ...Array.from({ length: RECOVERY_FILE_SPARES }, (_, index) => path.replace(/\.json$/, `-${index + 1}.json`))];
}

/**
 * Reads and merges the manifests at `manifestPaths` (absent ones are skipped) and every head in `headsPath`. A file
 * Android denies this app doesn't make the read incomplete: older builds could leave such files, and a fresh copy is
 * published under another name instead of stopping the mirror for good. For a read-only `fallback` source (the
 * historical alias or the legacy shared location), a heads directory Android won't list is treated the same way.
 */
async function readManifestGroup(
  manifestPaths: string[],
  headsPath: string,
  options: LibrarySyncOptions,
  fallback: boolean,
): Promise<RecoveryRead | null> {
  let listed: NativeFileEntry[] = [];
  let listingDenied: unknown = null;
  try {
    listed = await nativeDirectory(headsPath);
  } catch (error) {
    if (!fallback || !isDocumentsPermissionError(error)) throw error;
    listingDenied = error;
  }
  // Include replacement fallbacks, which otherwise do not end in `.json`.
  const headEntries = listed.filter((entry) => entry.type === 'file' && /\.json(?:\.(?:previous|writing))?$/.test(entry.name));
  const headNames = new Set(headEntries.map((entry) => entry.name.replace(/\.(?:previous|writing)$/, '')));
  const headFiles = new Set(headEntries.map((entry) => entry.name));
  const heads = [...headNames].map((name) => `${headsPath}/${name}`).sort();
  if (heads.length > MAX_HEADS) throw new Error('Too many recovery heads are present for this Reelly? installation.');
  const paths = [...manifestPaths, ...heads];

  const manifests: LibrarySnapshotManifest[] = [];
  const seen = new Map<string, number>();
  let failure: unknown = null;
  let denied: unknown = listingDenied;
  const deniedPaths = new Set<string>(listingDenied ? [headsPath] : []);
  for (let index = 0; index < paths.length; index++) {
    throwIfAborted(options.signal);
    const path = paths[index]!;
    try {
      // A denied file is skipped without waiting: it stays denied, and retrying would slow every sync.
      const text = await retried(
        () => nativeReadText(path, LIBRARY_MANIFEST_MAX_BYTES),
        options.signal,
        (error) => !isDocumentsPermissionError(error),
      );
      if (text === null) {
        const name = path.slice(headsPath.length + 1);
        if (index >= manifestPaths.length && (headFiles.has(name) || headFiles.has(`${name}.previous`))) {
          failure ??= new Error(`An enumerated recovery head could not be read: ${path}`);
        }
        continue;
      }
      const manifest = await parseLibraryManifest(text);
      const duplicate = `${manifest.writer}:${manifest.recordsHash}`;
      const previous = seen.get(duplicate);
      if (previous === undefined) {
        seen.set(duplicate, manifests.length);
        manifests.push(manifest);
      } else if (manifest.createdAt > manifests[previous]!.createdAt) {
        manifests[previous] = manifest;
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      // One unreadable or damaged head must not hide the others; they are merged by record version.
      console.warn(`Skipping an unreadable recovery manifest: ${path}`, error);
      if (isDocumentsPermissionError(error)) {
        deniedPaths.add(path);
        denied ??= error;
      } else failure ??= error;
    }
    progress(options, 'read', (index + 1) / paths.length, 'Reading the recovery directory…');
  }
  if (!manifests.length && !failure && !denied) return null;
  return {
    ...(manifests.length ? mergeSnapshotRecords(manifests) : { records: [], settings: {}, token: '' }),
    complete: failure === null,
    ...(failure ? { failure } : {}),
    ...(denied ? { denied } : {}),
    ...(deniedPaths.size ? { deniedPaths: [...deniedPaths] } : {}),
  };
}

const EMPTY_READ: RecoveryRead = { records: [], settings: {}, token: '', complete: true };

/**
 * Adds the records a read-only fallback source, the historical alias or the legacy shared location, has and `primary`
 * lacks. This app never changes those folders or cleans their chunks, and reads them again on every sync, so a damaged
 * or vanished file there only warns: blocking on it could stop this app's own copy from updating for good.
 */
function withAlias(primary: RecoveryRead, alias: RecoveryRead): RecoveryRead {
  const records = new Map(primary.records.map((record) => [recordKey(record), record]));
  for (const record of alias.records) if (!records.has(recordKey(record))) records.set(recordKey(record), record);
  const warning = primary.aliasWarning ?? (alias.complete ? undefined : alias.failure);
  return {
    records: sortedRecords([...records.values()]),
    settings: { ...alias.settings, ...primary.settings },
    token: [primary.token, alias.token].filter(Boolean).join('|'),
    complete: primary.complete,
    ...(primary.failure ? { failure: primary.failure } : {}),
    ...((primary.denied ?? alias.denied) ? { denied: primary.denied ?? alias.denied } : {}),
    ...(primary.deniedPaths?.length || alias.deniedPaths?.length
      ? { deniedPaths: [...new Set([...(primary.deniedPaths ?? []), ...(alias.deniedPaths ?? [])])] }
      : {}),
    ...(warning ? { aliasWarning: warning } : {}),
  };
}

/** Reads this package's recovery copy, then adds what the historical alias and the legacy shared location still hold. */
async function readRecoveryManifests(options: LibrarySyncOptions): Promise<RecoveryRead | null> {
  const current = await readManifestGroup(recoveryFileNames(NATIVE_LIBRARY_MANIFEST), NATIVE_LIBRARY_HEADS, options, false);
  let alias: RecoveryRead | null = null;
  let aliasWarning: unknown;
  try {
    const root = await nativeDirectory(NATIVE_LIBRARY_LEGACY_DIRECTORY);
    if (root.some((entry) => entry.name === NATIVE_LIBRARY_ALIAS_PACKAGE && entry.type === 'directory')) {
      alias = await readManifestGroup([NATIVE_LIBRARY_ALIAS_MANIFEST], NATIVE_LIBRARY_ALIAS_HEADS, options, true);
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
    aliasWarning = error;
  }
  const legacy = await readManifestGroup([NATIVE_LIBRARY_LEGACY_MANIFEST], NATIVE_LIBRARY_LEGACY_HEADS, options, true);
  if (!current && !alias && !legacy && !aliasWarning) return null;
  let read = current ?? EMPTY_READ;
  if (alias) read = withAlias(read, alias);
  if (legacy) read = withAlias(read, legacy);
  if (!current && !legacy && alias && alias.complete === false) {
    read = { ...read, complete: false };
  }
  return aliasWarning ? { ...read, aliasWarning } : read;
}

async function readBlobReference(ref: LibraryBlobRef, options: LibrarySyncOptions): Promise<{ blob: Blob; cleanup(): Promise<void> }> {
  const total = ref.size;
  let copied = 0;
  const storage = navigator.storage as (StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> }) | undefined;
  let directory: FileSystemDirectoryHandle | null = null;
  let name = '';
  let writable: FileSystemWritableFileStream | null = null;
  const chunks: Uint8Array<ArrayBuffer>[] = [];

  if (storage?.getDirectory) {
    try {
      const root = await storage.getDirectory();
      directory = await root.getDirectoryHandle('reelforge-recovery', { create: true });
      name = `${Date.now().toString(36)}-${crypto.randomUUID()}.bin`;
      const file = await directory.getFileHandle(name, { create: true });
      writable = await file.createWritable();
    } catch {
      directory = null;
      name = '';
      writable = null;
    }
  }

  try {
    for (const chunk of ref.chunks) {
      throwIfAborted(options.signal);
      let bytes: Uint8Array<ArrayBuffer>;
      let path: string | null = chunk.path;
      const excluded = new Set<string>();
      const denials: unknown[] = [];
      let firstError: unknown;
      for (;;) {
        try {
          bytes = await retried(() => nativeReadRange(path!, 0, chunk.size), options.signal);
          if (bytes.byteLength !== chunk.size || (await sha256Hex(bytes)) !== chunk.sha256) {
            throw new Error(`The recovery chunk ${path} failed its integrity check.`);
          }
          break;
        } catch (error) {
          if (isAbortError(error)) throw error;
          firstError ??= error;
          verifiedChunks.delete(path!);
          excluded.add(path!);
          path = await findChunk(chunk.sha256, chunk.size, excluded, denials);
          // With no readable copy left, a copy Android denies explains the loss better than a missing or damaged one.
          if (!path) throw isDocumentsPermissionError(firstError) ? firstError : denials[0] ?? firstError;
        }
      }
      if (writable) await writable.write(bytes);
      else chunks.push(bytes);
      copied += bytes.byteLength;
      progress(options, 'restore', copied / Math.max(1, total), 'Restoring recovery data…');
    }
    if (writable) {
      await writable.close();
      writable = null;
      const handle = await directory!.getFileHandle(name);
      const blob = new Blob([await handle.getFile()], { type: ref.type });
      return {
        blob,
        cleanup: async () => {
          await directory?.removeEntry(name).catch(() => undefined);
        },
      };
    }
    return { blob: new Blob(chunks, { type: ref.type }), cleanup: async () => undefined };
  } catch (error) {
    await writable?.abort().catch(() => undefined);
    if (directory && name) await directory.removeEntry(name).catch(() => undefined);
    throw error;
  }
}

async function mergeSnapshotRecord(record: LibrarySnapshotRecord, options: LibrarySyncOptions): Promise<boolean> {
  const cleanups: (() => Promise<void>)[] = [];
  try {
    let local: LocalLibraryRecord;
    if (record.deleted || record.kind === 'project' || record.kind === 'folder') {
      local = record;
    } else if (record.kind === 'media') {
      const prepared = await readBlobReference(record.file, options);
      cleanups.push(prepared.cleanup);
      local = { kind: 'media', id: record.id, version: record.version, deleted: false, value: record.value, blob: prepared.blob };
    } else {
      const file = await readBlobReference(record.file, options);
      cleanups.push(file.cleanup);
      const poster = record.poster ? await readBlobReference(record.poster, options) : null;
      if (poster) cleanups.push(poster.cleanup);
      local = {
        kind: 'clip',
        id: record.id,
        version: record.version,
        deleted: false,
        value: record.value,
        blob: file.blob,
        poster: poster?.blob ?? null,
      };
    }
    const result = await mergeLocalLibraryRecord(local, { onlyIfAbsent: true });
    return result === 'added' || result === 'updated';
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}

function rememberVerifiedChunk(path: string, expectedHash: string, info: { size: number; mtime: number }): void {
  verifiedChunks.set(path, `${expectedHash}:${info.size}:${info.mtime}`);
}

/**
 * Checks one chunk file. `blocked` means Android denies this app a file that is there: an earlier build's rename
 * could leave a chunk without this app's ownership record (see settleNativeFile), and then the app can neither read,
 * replace nor delete it.
 */
async function chunkState(
  path: string,
  size: number,
  expectedHash: string,
  onBlocked?: (error: unknown) => void,
): Promise<'valid' | 'missing' | 'invalid' | 'blocked'> {
  try {
    const info = await nativeFileInfo(path);
    if (!info || info.size !== size || size > LIBRARY_CHUNK_BYTES) {
      verifiedChunks.delete(path);
      return info ? 'invalid' : 'missing';
    }
    const identity = `${expectedHash}:${info.size}:${info.mtime}`;
    if (verifiedChunks.get(path) === identity) return 'valid';
    if ((await sha256Hex(await nativeReadRange(path, 0, size))) === expectedHash) {
      rememberVerifiedChunk(path, expectedHash, info);
      return 'valid';
    }
    verifiedChunks.delete(path);
    return 'invalid';
  } catch (error) {
    if (!isDocumentsPermissionError(error)) throw error;
    verifiedChunks.delete(path);
    onBlocked?.(error);
    return 'blocked';
  }
}

async function verifyExistingChunk(path: string, size: number, expectedHash: string): Promise<boolean> {
  return (await chunkState(path, size, expectedHash)) === 'valid';
}

/**
 * Finds a verified copy of a chunk, under its canonical name or a spare taken because the canonical file is blocked.
 * The errors of copies Android denies are added to `denials`.
 */
async function findChunk(
  sha256: string,
  size: number,
  excludedPaths: ReadonlySet<string> = new Set(),
  denials?: unknown[],
): Promise<string | null> {
  for (let spare = 0; spare <= LIBRARY_CHUNK_SPARES; spare++) {
    const path = libraryChunkPath(sha256, spare);
    if (excludedPaths.has(path)) continue;
    try {
      const state = await chunkState(path, size, sha256, (error) => denials?.push(error));
      if (state === 'valid') return path;
    } catch (error) {
      verifiedChunks.delete(path);
      if (isAbortError(error)) throw error;
    }
  }
  return null;
}

/**
 * Writes a chunk under the first name Android lets this app use and returns its path. Chunks are written in place,
 * not renamed into place: they are content-addressed and verified before use, so a torn write is only rewritten,
 * and a rename racing Android's media scan is what leaves files blocked.
 */
async function ensureChunk(bytes: Uint8Array<ArrayBuffer>, digest = ''): Promise<string> {
  digest ||= await sha256Hex(bytes);
  let failure: unknown = null;
  for (let spare = 0; spare <= LIBRARY_CHUNK_SPARES; spare++) {
    const path = libraryChunkPath(digest, spare);
    const state = await chunkState(path, bytes.byteLength, digest);
    if (state === 'valid') return path;
    if (state === 'blocked') continue;
    try {
      await nativeWriteFile(new Blob([bytes]), path);
      const info = await nativeFileInfo(path);
      if (info?.size === bytes.byteLength) {
        rememberVerifiedChunk(path, digest, info);
        return path;
      }
      verifiedChunks.delete(path);
      failure ??= new Error(`The recovery chunk ${path} was not written completely.`);
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (await verifyExistingChunk(path, bytes.byteLength, digest).catch(() => false)) return path;
      failure ??= error;
    }
  }
  throw failure ?? new Error(`Android denies access to every recovery copy of chunk ${digest}.`);
}

interface PendingChunk {
  sha256: string;
  size: number;
  blob: Blob;
  offset: number;
  /** Every reference to this chunk, each given the path it is finally written to. */
  refs: LibraryChunk[];
}

async function planBlobReference(
  blob: Blob,
  options: LibrarySyncOptions,
  pending: Map<string, PendingChunk>,
): Promise<LibraryBlobRef> {
  const chunks: LibraryChunk[] = [];
  for (let offset = 0; offset < blob.size; offset += LIBRARY_CHUNK_BYTES) {
    throwIfAborted(options.signal);
    const end = Math.min(blob.size, offset + LIBRARY_CHUNK_BYTES);
    const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    const sha256 = await sha256Hex(bytes);
    const chunk: LibraryChunk = { path: libraryChunkPath(sha256), size: bytes.byteLength, sha256 };
    chunks.push(chunk);
    const waiting = pending.get(sha256);
    if (waiting) {
      waiting.refs.push(chunk);
      continue;
    }
    const found = await findChunk(sha256, chunk.size);
    if (found) chunk.path = found;
    else pending.set(sha256, { sha256, size: chunk.size, blob, offset, refs: [chunk] });
  }
  return { size: blob.size, type: blob.type, chunks };
}

async function blobReferenceIsUsable(ref: LibraryBlobRef, blob: Blob): Promise<boolean> {
  if (ref.size !== blob.size || ref.type !== blob.type) return false;
  for (const chunk of ref.chunks) {
    if (!chunk.path.startsWith(`${NATIVE_LIBRARY_CHUNKS}/`) || !(await verifyExistingChunk(chunk.path, chunk.size, chunk.sha256))) return false;
  }
  return true;
}

async function snapshotRecord(
  record: LocalLibraryRecord,
  previous: LibrarySnapshotRecord | undefined,
  options: LibrarySyncOptions,
  pending: Map<string, PendingChunk>,
): Promise<LibrarySnapshotRecord> {
  if (record.deleted || record.kind === 'project' || record.kind === 'folder') return record;
  const sameVersion =
    previous &&
    !previous.deleted &&
    previous.kind === record.kind &&
    compareLibraryVersions(previous.version, record.version) === 0;
  const priorMedia = sameVersion && previous?.kind === 'media' ? previous : null;
  const priorClip = sameVersion && previous?.kind === 'clip' ? previous : null;
  if (record.kind === 'media') {
    if (priorMedia && (await blobReferenceIsUsable(priorMedia.file, record.blob))) {
      return { kind: record.kind, id: record.id, version: record.version, deleted: false, value: record.value, file: priorMedia.file };
    }
    return {
      kind: record.kind,
      id: record.id,
      version: record.version,
      deleted: false,
      value: record.value,
      file: await planBlobReference(record.blob, options, pending),
    };
  }
  const reusePoster =
    priorClip &&
    (record.poster === null
      ? priorClip.poster === null
      : priorClip.poster !== null && (await blobReferenceIsUsable(priorClip.poster, record.poster)));
  const reuseFile = priorClip && (await blobReferenceIsUsable(priorClip.file, record.blob));
  return {
    kind: 'clip',
    id: record.id,
    version: record.version,
    deleted: false,
    value: normalizeClipMeta(record.value) ?? record.value,
    file: reuseFile ? priorClip.file : await planBlobReference(record.blob, options, pending),
    poster:
      record.poster === null
        ? null
        : reusePoster && priorClip.poster
          ? priorClip.poster
          : await planBlobReference(record.poster, options, pending),
  };
}

async function readAllowedSettings(): Promise<Record<string, string>> {
  const settings: Record<string, string> = {};
  for (const key of SETTING_KEYS) {
    const value = await appStore.getSetting(key);
    const safe = value === null ? null : portableSetting(key, value);
    if (safe !== null) settings[key] = safe;
  }
  return settings;
}

/** Whether a recovery file is there but Android denies this app access to it. */
async function deniedFile(path: string): Promise<boolean> {
  try {
    const info = await nativeFileInfo(path);
    if (info && info.size > 0) await nativeReadRange(path, 0, 1);
    return false;
  } catch (error) {
    return isDocumentsPermissionError(error);
  }
}

/**
 * Publishes recovery JSON under the first of `paths` this app can still replace. An older build could leave a file
 * Android now denies this app (see settleNativeFile); it is left as it is and the next name is used instead.
 */
async function publishJson(paths: string[], text: string, excludedPaths: ReadonlySet<string> = new Set()): Promise<void> {
  let failure: unknown = null;
  for (const path of paths) {
    if (excludedPaths.has(path)) continue;
    if (await deniedFile(path)) continue;
    try {
      await nativeReplaceText(path, text);
      return;
    } catch (error) {
      if (isAbortError(error)) throw error;
      failure ??= error;
    }
  }
  throw failure ?? new Error(`Android denies this app every name for ${paths[0]}.`);
}

/**
 * Publishes the canonical manifest when it can. Heads alone are enough to recover from, and every canonical name can
 * end up denied after several reinstalls, so a canonical copy that can't be written doesn't fail the mirror.
 */
async function publishCanonical(text: string, excludedPaths: ReadonlySet<string> = new Set()): Promise<void> {
  try {
    await publishJson(recoveryFileNames(NATIVE_LIBRARY_MANIFEST), text, excludedPaths);
  } catch (error) {
    if (isAbortError(error)) throw error;
    console.warn('Could not publish the canonical recovery manifest.', error);
  }
}

async function requireRecoverySpace(required: number): Promise<void> {
  if (required <= 0) return;
  const available = await nativeLibraryFreeBytes();
  if (required + MIRROR_FREE_SPACE_RESERVE_BYTES <= available) return;
  const neededMiB = Math.ceil(required / (1024 * 1024));
  const freeMiB = Math.max(0, Math.floor(available / (1024 * 1024)));
  throw new Error(
    `The recovery copy needs ${neededMiB} MiB, but only ${freeMiB} MiB is free. Free some space and try again.`,
  );
}

async function publishSnapshot(
  records: LocalLibraryRecord[],
  previousRecords: LibrarySnapshotRecord[],
  options: LibrarySyncOptions,
  unrestored: LibrarySnapshotRecord[] = [],
  deniedPaths: ReadonlySet<string> = new Set(),
): Promise<{ manifest: LibrarySnapshotManifest; bytes: number }> {
  const previous = new Map(previousRecords.map((record) => [recordKey(record), record]));
  const pending = new Map<string, PendingChunk>();
  let copied = 0;
  const snapshot: LibrarySnapshotRecord[] = [];
  for (let index = 0; index < records.length; index++) {
    throwIfAborted(options.signal);
    const record = records[index]!;
    snapshot.push(await snapshotRecord(record, previous.get(recordKey(record)), options, pending));
  }
  // Records that could not be restored stay in the recovery copy as they were, so a later sync can try again.
  const local = new Set(snapshot.map(recordKey));
  for (const record of unrestored) {
    if (!local.has(recordKey(record))) snapshot.push(await repairCarriedChunkPaths(record));
  }
  // So do deletions with no local record: a denied head may hold the only other copy of one, and without it an older
  // readable head could bring the deleted record back. They are never applied to the local library.
  for (const record of previousRecords) {
    if (record.deleted && !local.has(recordKey(record))) snapshot.push(record);
  }
  const required = [...pending.values()].reduce((total, chunk) => total + chunk.size, 0);
  await requireRecoverySpace(required);
  for (const chunk of pending.values()) {
    throwIfAborted(options.signal);
    const bytes = new Uint8Array(await chunk.blob.slice(chunk.offset, chunk.offset + chunk.size).arrayBuffer());
    if ((await sha256Hex(bytes)) !== chunk.sha256) throw new Error('A library file changed while the recovery copy was being prepared.');
    const path = await ensureChunk(bytes, chunk.sha256);
    for (const ref of chunk.refs) ref.path = path;
    copied += chunk.size;
    progress(options, 'write', copied / Math.max(1, required), 'Updating the recovery copy…');
  }
  sortedRecords(snapshot);
  const settings = await readAllowedSettings();
  const actor = currentLibraryActor();
  const manifest = await createLibraryManifest(snapshot, settings, { build: BUILD_ID, writer: actor });
  const text = JSON.stringify(manifest);
  await publishJson(recoveryFileNames(`${NATIVE_LIBRARY_HEADS}/${actor}.json`), text, deniedPaths);
  await publishCanonical(text, deniedPaths);
  progress(options, 'write', 1, 'Recovery copy updated');
  return { manifest, bytes: new TextEncoder().encode(text).byteLength };
}

function legacyRef(value: unknown, dataEnd: number): value is BlobRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    Number.isSafeInteger((value as BlobRef).offset) &&
    Number.isSafeInteger((value as BlobRef).size) &&
    typeof (value as BlobRef).type === 'string' &&
    (value as BlobRef).offset >= LEGACY_HEAD &&
    (value as BlobRef).size >= 0 &&
    (value as BlobRef).offset + (value as BlobRef).size <= dataEnd
  );
}

async function readRangeText(path: string, offset: number, size: number): Promise<string> {
  if (size > LEGACY_INDEX_MAX_BYTES) throw new Error('The legacy recovery index is too large to migrate safely.');
  const decoder = new TextDecoder();
  const parts: string[] = [];
  for (let at = 0; at < size; at += LIBRARY_CHUNK_BYTES) {
    const end = Math.min(size, at + LIBRARY_CHUNK_BYTES);
    parts.push(decoder.decode(await nativeReadRange(path, offset + at, end - at), { stream: end < size }));
  }
  return parts.join('');
}

interface LegacyPlannedChunk {
  sha256: string;
  size: number;
  offset: number;
  missing: boolean;
  /** Every reference to this chunk, each given the path it is finally written to. */
  refs: LibraryChunk[];
}

async function planLegacyBlob(
  path: string,
  ref: BlobRef,
  options: LibrarySyncOptions,
  planned: Map<string, LegacyPlannedChunk>,
): Promise<LibraryBlobRef> {
  const chunks: LibraryChunk[] = [];
  for (let offset = 0; offset < ref.size; offset += LIBRARY_CHUNK_BYTES) {
    throwIfAborted(options.signal);
    const size = Math.min(LIBRARY_CHUNK_BYTES, ref.size - offset);
    const sourceOffset = ref.offset + offset;
    const bytes = await nativeReadRange(path, sourceOffset, size);
    if (bytes.byteLength !== size) throw new Error('The previous recovery file is incomplete.');
    const sha256 = await sha256Hex(bytes);
    const chunk: LibraryChunk = { path: libraryChunkPath(sha256), size, sha256 };
    const existing = planned.get(sha256);
    if (existing && existing.size !== size) throw new Error('The previous recovery file contains a chunk hash collision.');
    if (existing) {
      chunk.path = existing.refs[0]!.path;
      existing.refs.push(chunk);
    } else {
      const found = await findChunk(sha256, size);
      if (found) chunk.path = found;
      planned.set(sha256, { sha256, size, offset: sourceOffset, missing: !found, refs: [chunk] });
    }
    chunks.push(chunk);
    progress(options, 'read', (offset + size) / Math.max(1, ref.size), 'Migrating the previous recovery file…');
  }
  return { size: ref.size, type: ref.type, chunks };
}

/**
 * Migrates the single-file backup older builds wrote. Media and clips whose keys are `represented` locally or in the
 * recovery copy are skipped before their bytes are read: those copies win anyway, and rewriting their chunks could
 * recreate gigabytes of deleted media.
 */
async function migrateLegacyRecovery(options: LibrarySyncOptions, represented: ReadonlySet<string>): Promise<LibrarySnapshotManifest | null> {
  const info = await nativeFileInfo(NATIVE_LIBRARY_LEGACY_FILE);
  if (!info) return null;
  if (info.size < LEGACY_HEAD + LEGACY_TAIL) throw new Error('The previous recovery file is incomplete.');
  const head = await nativeReadRange(NATIVE_LIBRARY_LEGACY_FILE, 0, LEGACY_HEAD);
  const tail = await nativeReadRange(NATIVE_LIBRARY_LEGACY_FILE, info.size - LEGACY_TAIL, LEGACY_TAIL);
  if (!LEGACY_MAGIC.every((byte, index) => head[index] === byte) || !LEGACY_MAGIC.every((byte, index) => tail[index + 4] === byte)) {
    throw new Error('The previous recovery file is damaged.');
  }
  const format = new DataView(head.buffer).getUint32(LEGACY_MAGIC.length, true);
  const indexLength = new DataView(tail.buffer).getUint32(0, true);
  if (format !== 1 || !Number.isSafeInteger(indexLength) || indexLength <= 0 || indexLength > LEGACY_INDEX_MAX_BYTES) {
    throw new Error('The previous recovery format is not supported.');
  }
  const dataEnd = info.size - LEGACY_TAIL - indexLength;
  if (dataEnd < LEGACY_HEAD) throw new Error('The previous recovery index is damaged.');
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await readRangeText(NATIVE_LIBRARY_LEGACY_FILE, dataEnd, indexLength)) as Record<string, unknown>;
  } catch (error) {
    if (isAbortError(error) || isDocumentsPermissionError(error)) throw error;
    throw new Error('The previous recovery index cannot be read.');
  }
  if (!raw || typeof raw.app !== 'string' || !['reelforge', 'reelly', 'reelly?'].includes(raw.app.toLowerCase()) || !Array.isArray(raw.projects) || !Array.isArray(raw.folders)) {
    throw new Error('The previous recovery index is not a Reelly? backup.');
  }
  if (raw.format !== format) throw new Error('The previous recovery format is not supported.');
  const records: LibrarySnapshotRecord[] = [];
  const planned = new Map<string, LegacyPlannedChunk>();
  for (const value of raw.projects) {
    if (isProject(value)) {
      const project = normalizeProjectMakeup(value);
      records.push({ kind: 'project', id: project.id, version: legacyLibraryVersion(project.updatedAt), deleted: false, value: project });
    }
  }
  for (const value of raw.folders) {
    if (isFolder(value)) records.push({ kind: 'folder', id: value.id, version: legacyLibraryVersion(value.createdAt), deleted: false, value });
  }
  if (Array.isArray(raw.media)) {
    for (const entry of raw.media) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        isAsset((entry as { asset?: unknown }).asset) &&
        legacyRef((entry as { file?: unknown }).file, dataEnd)
      ) {
        const { asset, file } = entry as { asset: NonNullable<typeof entry.asset>; file: BlobRef };
        if (represented.has(libraryRecordKey('media', asset.id))) continue;
        records.push({
          kind: 'media',
          id: asset.id,
          version: legacyLibraryVersion(asset.createdAt),
          deleted: false,
          value: asset,
          file: await planLegacyBlob(NATIVE_LIBRARY_LEGACY_FILE, file, options, planned),
        });
      }
    }
  }
  if (Array.isArray(raw.clips)) {
    for (const entry of raw.clips) {
      const meta = typeof entry === 'object' && entry !== null
        ? normalizeClipMeta((entry as { meta?: unknown }).meta)
        : null;
      if (
        typeof entry === 'object' &&
        entry !== null &&
        meta &&
        legacyRef((entry as { file?: unknown }).file, dataEnd) &&
        ((entry as { poster?: unknown }).poster === null || legacyRef((entry as { poster?: unknown }).poster, dataEnd))
      ) {
        const { file, poster } = entry as { file: BlobRef; poster: BlobRef | null };
        if (represented.has(libraryRecordKey('clip', meta.id))) continue;
        records.push({
          kind: 'clip',
          id: meta.id,
          version: legacyLibraryVersion(meta.createdAt),
          deleted: false,
          value: meta,
          file: await planLegacyBlob(NATIVE_LIBRARY_LEGACY_FILE, file, options, planned),
          poster: poster ? await planLegacyBlob(NATIVE_LIBRARY_LEGACY_FILE, poster, options, planned) : null,
        });
      }
    }
  }
  const missing = [...planned.values()].filter((chunk) => chunk.missing);
  const requiredBytes = missing.reduce((total, chunk) => total + chunk.size, 0);
  await requireRecoverySpace(requiredBytes);
  let copied = 0;
  for (const chunk of missing) {
    throwIfAborted(options.signal);
    const bytes = await nativeReadRange(NATIVE_LIBRARY_LEGACY_FILE, chunk.offset, chunk.size);
    if (bytes.byteLength !== chunk.size || (await sha256Hex(bytes)) !== chunk.sha256) {
      throw new Error('A previous recovery file changed while its chunks were being prepared.');
    }
    const path = await ensureChunk(bytes, chunk.sha256);
    for (const ref of chunk.refs) ref.path = path;
    copied += chunk.size;
    progress(options, 'write', copied / Math.max(1, requiredBytes), 'Migrating the previous recovery file…');
  }
  const settings: Record<string, string> = {};
  if (typeof raw.settings === 'object' && raw.settings !== null) {
    for (const key of SETTING_KEYS) {
      const value = (raw.settings as Record<string, unknown>)[key];
      if (typeof value === 'string') {
        const safe = portableSetting(key, value);
        if (safe !== null) settings[key] = safe;
      }
    }
  }
  sortedRecords(records);
  const actor = currentLibraryActor();
  const manifest = await createLibraryManifest(records, settings, { build: BUILD_ID, writer: actor });
  return manifest;
}

function referencedChunkPaths(records: LibrarySnapshotRecord[]): Set<string> {
  const paths = new Set<string>();
  const add = (ref: LibraryBlobRef | null) => {
    for (const chunk of ref?.chunks ?? []) {
      paths.add(chunk.path);
      // A carried alias/legacy reference can still have a verified copy in this package's spare set.
      for (let spare = 0; spare <= LIBRARY_CHUNK_SPARES; spare++) {
        paths.add(libraryChunkPath(chunk.sha256, spare));
      }
    }
  };
  for (const record of records) {
    if (record.deleted) continue;
    if (record.kind === 'media') add(record.file);
    if (record.kind === 'clip') {
      add(record.file);
      add(record.poster);
    }
  }
  return paths;
}

async function repairCarriedChunkPaths(record: LibrarySnapshotRecord): Promise<LibrarySnapshotRecord> {
  if (record.deleted || (record.kind !== 'media' && record.kind !== 'clip')) return record;
  const repair = async (ref: LibraryBlobRef): Promise<LibraryBlobRef> => {
    let changed = false;
    const chunks: LibraryChunk[] = [];
    for (const chunk of ref.chunks) {
      try {
        const spare = await verifyExistingChunk(chunk.path, chunk.size, chunk.sha256)
          ? null
          : await findChunk(chunk.sha256, chunk.size);
        if (spare && spare !== chunk.path) {
          chunks.push({ ...chunk, path: spare });
          changed = true;
        } else chunks.push(chunk);
      } catch (error) {
        if (isAbortError(error)) throw error;
        // A best-effort carry must not fail merely because an inaccessible chunk could not be inspected.
        chunks.push(chunk);
      }
    }
    return changed ? { ...ref, chunks } : ref;
  };
  const file = await repair(record.file);
  if (record.kind === 'media') return file === record.file ? record : { ...record, file };
  const poster = record.poster ? await repair(record.poster) : null;
  return file === record.file && poster === record.poster ? record : { ...record, file, poster };
}

/**
 * Whether unused chunks must stay because a denied manifest or head in this package's own folder may still refer to
 * them. Each such file holds cleanup for DENIED_HOLD_MS after it is first seen: Android doesn't give these files back,
 * so holding on for good would only pile up deleted media until the recovery copy runs out of space. Legacy and alias
 * files refer to chunks in their own folders, which cleanup never lists, and the single-file backup holds its media
 * inline, so their denials never hold cleanup.
 */
function holdCleanupFor(deniedPaths: Iterable<string>): boolean {
  const canonical = recoveryFileNames(NATIVE_LIBRARY_MANIFEST);
  const own = [...new Set(deniedPaths)].filter((path) => canonical.includes(path) || path.startsWith(`${NATIVE_LIBRARY_HEADS}/`));
  let seen: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(stored(DENIED_SINCE_KEY) ?? '{}');
    if (typeof parsed === 'object' && parsed !== null) seen = parsed as Record<string, unknown>;
  } catch {
    // A damaged marker only restarts the hold.
  }
  const now = Date.now();
  const since: Record<string, number> = {};
  for (const path of own) {
    const first = seen[path];
    since[path] = typeof first === 'number' && Number.isFinite(first) ? first : now;
  }
  remember(DENIED_SINCE_KEY, JSON.stringify(since));
  return Object.values(since).some((first) => first > now - DENIED_HOLD_MS);
}

/** Temporary chunk files earlier builds wrote before renaming them into place; chunks are now written in place. */
const leftoverChunkWrite = (entry: NativeFileEntry) =>
  entry.type === 'file' && (entry.name.startsWith('.') || entry.name.endsWith('.writing'));

/**
 * Removes leftover temporary files and, unless `keepUnused`, unused chunks older than CLEANUP_AGE_MS. Repairing a
 * content-addressed chunk in place can give it a newer mtime than an unreadable manifest that uses it, so a denied
 * manifest's age can't tell which chunks it may use (see holdCleanupFor).
 */
async function cleanupOldChunks(records: LibrarySnapshotRecord[], keepUnused: boolean): Promise<void> {
  const entries = await nativeDirectory(NATIVE_LIBRARY_CHUNKS);
  const cutoff = Date.now() - CLEANUP_AGE_MS;
  const used = referencedChunkPaths(records);
  await Promise.all(
    entries
      .filter(
        (entry) =>
          leftoverChunkWrite(entry) ||
          (entry.type === 'file' && !keepUnused && entry.mtime < cutoff && !used.has(`${NATIVE_LIBRARY_CHUNKS}/${entry.name}`)),
      )
      .map((entry) => nativeRemoveFile(`${NATIVE_LIBRARY_CHUNKS}/${entry.name}`).catch(() => undefined)),
  );
}

async function sync(options: LibrarySyncOptions, passes = 0, previousIncomplete = false): Promise<LibrarySyncResult> {
  if (!isNative()) {
    return { recoveryComplete: true, mirrorPublication: 'not-needed', restored: 0, mirrored: false, records: 0 };
  }
  if ((await nativeDocumentsPermission()) !== 'granted') {
    return {
      recoveryComplete: false,
      mirrorPublication: 'not-attempted',
      restored: 0,
      mirrored: false,
      records: 0,
      permissionRequired: true,
    };
  }
  let recoveryRead: Awaited<ReturnType<typeof readRecoveryManifests>>;
  try {
    recoveryRead = await readRecoveryManifests(options);
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (isDocumentsPermissionError(error)) {
      return {
        recoveryComplete: false,
        mirrorPublication: 'not-attempted',
        restored: 0,
        mirrored: false,
        records: 0,
        permissionRequired: true,
        warning: friendlyError(error),
      };
    }
    throw error;
  }
  if (recoveryRead?.complete !== false) {
    const interrupted = await nativeDirectory(NATIVE_LIBRARY_CHUNKS);
    await Promise.all(
      interrupted
        .filter(leftoverChunkWrite)
        .map((entry) => nativeRemoveFile(`${NATIVE_LIBRARY_CHUNKS}/${entry.name}`).catch(() => undefined)),
    );
  }
  let recovery = recoveryRead;
  const incomplete = recoveryRead?.complete === false;
  let denied = recoveryRead?.denied;
  const deniedPaths = new Set(recoveryRead?.deniedPaths ?? []);
  let importedLegacyFile: string | null = null;
  let migrationFailed = false;
  let migrationFailure: unknown = null;
  if (!incomplete) {
    try {
      const info = await nativeFileInfo(NATIVE_LIBRARY_LEGACY_FILE);
      const signature = info ? `${info.size}:${info.mtime}` : null;
      // The in-memory signature is kept only when storing it failed, so it is newer than a stored one.
      if (signature && signature !== (lastImportedLegacyFile ?? stored(IMPORTED_LEGACY_FILE_KEY))) {
        const represented = new Set([...(recovery?.records ?? []), ...(await listLocalLibraryRecords())].map(recordKey));
        const legacy = await migrateLegacyRecovery(options, represented);
        const after = await nativeFileInfo(NATIVE_LIBRARY_LEGACY_FILE);
        if (legacy && after && `${after.size}:${after.mtime}` === signature) {
          const legacyRead = { ...mergeSnapshotRecords([legacy]), complete: true };
          recovery = recovery ? withAlias(recovery, legacyRead) : legacyRead;
          importedLegacyFile = signature;
        } else if (legacy) {
          throw new Error('The previous recovery file changed during migration.');
        } else {
          migrationFailed = true;
        }
      }
    } catch (error) {
      // An older build's single-file copy that Android denies this app is left where it is, like other denied files.
      if (isAbortError(error)) throw error;
      migrationFailed = true;
      if (isDocumentsPermissionError(error)) {
        denied ??= error;
        deniedPaths.add(NATIVE_LIBRARY_LEGACY_FILE);
      } else if (!recovery?.token) throw error;
      else {
        // Current records still mirror, and the migration is retried on the next sync.
        console.warn('Could not migrate the previous recovery file.', error);
        migrationFailure = error;
      }
    }
  }

  let restored = 0;
  const unrestored: LibrarySnapshotRecord[] = [];
  let firstSkip: unknown = null;
  if (recovery) {
    const local = new Map((await listLocalLibraryRecords()).map((record) => [recordKey(record), record]));
    for (const record of recovery.records) {
      throwIfAborted(options.signal);
      const current = local.get(recordKey(record));
      if (current || record.deleted) continue;
      try {
        if (await mergeSnapshotRecord(record, options)) restored++;
      } catch (error) {
        if (isAbortError(error)) throw error;
        // A damaged or unreadable file costs only its own record; everything else is still restored.
        console.warn(`Could not restore ${record.kind} ${record.id}`, error);
        unrestored.push(record);
        firstSkip ??= error;
        if (isDocumentsPermissionError(error)) denied ??= error;
      }
    }
    for (const [key, value] of Object.entries(recovery.settings)) {
      if ((await appStore.getSetting(key)) === null) await appStore.setSetting(key, value);
    }
  }
  const skipped = unrestored.length;
  const skippedResult = skipped > 0 ? { skipped, warning: friendlyError(firstSkip) } : {};

  if (incomplete) {
    // A readable subset can be restored, but publishing it could erase records hidden by unreadable heads.
    const localRecords = await listLocalLibraryRecords();
    const records = localRecords.length;
    // Damaged/vanished manifests are a stronger reason not to publish than a separate denied file:
    // the readable subset may be missing records even when one inaccessible file is tolerated.
    const hasActiveRecords = localRecords.some((record) => !record.deleted);
    const refused = hasActiveRecords ? recoveryRead?.failure ?? denied : denied ?? recoveryRead?.failure;
    if (!hasActiveRecords && isDocumentsPermissionError(refused)) {
      return {
        recoveryComplete: false,
        mirrorPublication: 'not-attempted',
        restored,
        mirrored: false,
        records,
        ...(skipped > 0 ? { skipped } : {}),
        permissionRequired: true,
        warning: friendlyError(refused),
      };
    }
    return {
      recoveryComplete: false,
      mirrorPublication: 'not-attempted',
      restored,
      mirrored: false,
      records,
      ...skippedResult,
      warning: recoveryRead?.failure
        ? friendlyError(recoveryRead.failure)
        : recoveryRead?.aliasWarning
          ? friendlyError(recoveryRead.aliasWarning)
          : 'Some recovery manifests could not be read.',
    };
  }

  let recoveryComplete = !previousIncomplete && !incomplete && !recoveryRead?.failure &&
    !recoveryRead?.aliasWarning && !denied && deniedPaths.size === 0 && !migrationFailed && skipped === 0;
  const revision = libraryRevision();
  const records = (await listLocalLibraryRecords()).sort((a, b) => recordKey(a).localeCompare(recordKey(b)));
  const token = recovery?.token ?? '';
  if (passes < 2 && libraryRevision() !== revision) return sync(options, passes + 1, !recoveryComplete);
  // Problems with older read-only sources are reported without stopping the current copy from updating.
  const fallbackProblem = migrationFailure ?? recoveryRead?.aliasWarning;
  const aliasWarning = fallbackProblem ? { warning: friendlyError(fallbackProblem) } : {};
  // Denied files don't stop the mirror. They are explained only while nothing local could be kept safe, which is
  // when they probably hold the only copy, typically after a reinstall.
  const hasActiveRecords = records.some((record) => !record.deleted);
  const deniedResult = denied && !hasActiveRecords ? { permissionRequired: true, warning: friendlyError(denied) } : {};
  const legacyRecoveryDenied = [...deniedPaths].some(
    (path) =>
      path === NATIVE_LIBRARY_LEGACY_FILE ||
      path === NATIVE_LIBRARY_LEGACY_MANIFEST ||
      path === NATIVE_LIBRARY_LEGACY_HEADS ||
      path.startsWith(`${NATIVE_LIBRARY_LEGACY_HEADS}/`),
  );
  // An unreadable legacy source may be the only copy; don't publish an empty current snapshot in its place.
  if (legacyRecoveryDenied && !hasActiveRecords) {
    return { recoveryComplete, mirrorPublication: 'not-attempted', restored, mirrored: false, records: records.length, ...aliasWarning, ...skippedResult, ...deniedResult };
  }
  const unchanged =
    !importedLegacyFile && stored(IMPORTED_SNAPSHOT_KEY) === token && stored(MIRRORED_REVISION_KEY) === (revision ?? 'untracked') && token !== '';
  if (records.length > 0 && unchanged) {
    return { recoveryComplete, mirrorPublication: 'unchanged', restored, mirrored: false, records: records.length, ...aliasWarning, ...skippedResult, ...deniedResult };
  }
  if (records.length === 0 && recovery === null) return { recoveryComplete, mirrorPublication: 'not-needed', restored, mirrored: false, records: 0, ...deniedResult };

  let published: Awaited<ReturnType<typeof publishSnapshot>>;
  try {
    // Unrestored records are carried into the new copy, so they neither stop it updating nor lose their chunks.
    published = await publishSnapshot(records, recovery?.records ?? [], options, unrestored, deniedPaths);
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (restored === 0) {
      if (recoveryComplete) throw new LibraryMirrorPublicationError(error, true, 'failed', restored, records.length);
      if (skipped === 0) throw error;
    }
    console.error('Could not refresh the recovery copy after restoring from it.', error);
    return {
      recoveryComplete,
      mirrorPublication: 'failed',
      restored,
      mirrored: false,
      records: records.length,
      ...(skipped > 0 ? { skipped } : {}),
      warning: friendlyError(error),
    };
  }
  remember(MIRRORED_REVISION_KEY, revision ?? 'untracked');
  if (importedLegacyFile) rememberImportedLegacyFile(importedLegacyFile);
  let latest: Awaited<ReturnType<typeof readRecoveryManifests>>;
  try {
    latest = await readRecoveryManifests(options);
    if (latest?.complete === false || latest?.failure || latest?.aliasWarning || latest?.denied || latest?.deniedPaths?.length) {
      recoveryComplete = false;
    }
    if (latest?.complete !== false) {
      remember(IMPORTED_SNAPSHOT_KEY, latest?.token ?? `${published.manifest.writer}:${published.manifest.recordsHash}`);
      if (latest) {
        await cleanupOldChunks(latest.records, holdCleanupFor([...deniedPaths, ...(latest.deniedPaths ?? [])]));
      }
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (recoveryComplete) throw new LibraryMirrorPublicationError(error, true, 'published', restored, records.length);
    throw error;
  }
  if (passes < 2 && libraryRevision() !== revision) return sync(options, passes + 1, !recoveryComplete);
  return {
    recoveryComplete,
    mirrorPublication: 'published',
    restored,
    mirrored: true,
    records: records.length,
    ...aliasWarning,
    ...skippedResult,
    ...deniedResult,
  };
}

/** Serializes concurrent sync requests and exposes bounded progress. */
export function syncNativeLibrary(options: LibrarySyncOptions = {}): Promise<LibrarySyncResult> {
  syncing ??= sync(options).finally(() => {
    syncing = null;
  });
  return syncing;
}

/** Starts startup recovery and debounced mirror refreshes after durable Android library writes. */
export function startNativeLibraryMirror(): void {
  if (mirrorStarted || typeof window === 'undefined' || !isNative()) return;
  mirrorStarted = true;
  const run = () => {
    mirrorTimer = undefined;
    if (mirrorSyncing) return;
    mirrorSyncing = true;
    mirrorRequested = false;
    void syncNativeLibrary({
      onProgress: (progress) => window.dispatchEvent(new CustomEvent(LIBRARY_SYNC_PROGRESS_EVENT, { detail: progress })),
    })
      .then((result) => {
        window.dispatchEvent(new CustomEvent(LIBRARY_SYNC_PROGRESS_EVENT, { detail: null }));
        if (result.warning) window.dispatchEvent(new CustomEvent(LIBRARY_SYNC_ERROR_EVENT, { detail: result.warning }));
      })
      .catch((error) => {
        console.error('Could not synchronize the Reelly? recovery library.', error);
        window.dispatchEvent(new CustomEvent(LIBRARY_SYNC_PROGRESS_EVENT, { detail: null }));
        window.dispatchEvent(new CustomEvent(LIBRARY_SYNC_ERROR_EVENT, { detail: friendlyError(error) }));
      })
      .finally(() => {
        mirrorSyncing = false;
        if (mirrorRequested && !mirrorTimer) mirrorTimer = setTimeout(run, 1200);
      });
  };
  const queue = () => {
    mirrorRequested = true;
    if (mirrorSyncing) return;
    clearTimeout(mirrorTimer);
    mirrorTimer = setTimeout(run, 1200);
  };
  window.addEventListener(LIBRARY_CHANGED_EVENT, queue);
  window.addEventListener('online', queue);
  queue();
}
