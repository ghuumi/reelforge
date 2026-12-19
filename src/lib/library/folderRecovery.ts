/**
 * User-initiated recovery from a folder chosen with Android's folder picker (Storage Access Framework).
 *
 * The automatic mirror (libraryMirror.ts) can only read the Documents files its own install created: on Android 11+
 * files another edition, the historical alias package or an uninstalled earlier install wrote are denied. Access the
 * user grants to a folder tree has no such restriction, so this reads every recovery copy found anywhere below the
 * chosen folder, whichever package wrote it, and adds the records this library lacks. It never replaces or deletes a
 * local record and ignores the settings recovery manifests carry.
 */
import { listLocalLibraryRecords, mergeLocalLibraryRecord } from '../db';
import { listNativeRecoveryFolder, pickNativeRecoveryFolder, readNativeRecoveryFolderRange } from '../platform/native';
import { isAbortError, throwIfAborted } from '../shared/abort';
import {
  LIBRARY_CHANGED_EVENT,
  LIBRARY_CHUNK_BYTES,
  LIBRARY_CHUNK_SPARES,
  LIBRARY_MANIFEST_MAX_BYTES,
  compareLibraryVersions,
  libraryChunkName,
  libraryRecordKey,
  parseForeignLibraryManifest,
  sha256Hex,
  type LibraryBlobRef,
  type LibraryChunk,
  type LibrarySnapshotRecord,
  type LocalLibraryRecord,
} from './librarySnapshot';
import { assembleRecoveryBlob, type RecoveryBlob } from './recoveryBlob';

/** One file below the chosen folder. */
export interface RecoveryFolderEntry {
  /** Names from the chosen folder down to the file, joined with `/`. */
  path: string;
  /** Opaque ID passed back to `read`. */
  id: string;
  /** Bytes, or -1 when unknown. */
  size: number;
  mtime: number;
}

/** A listed folder tree and ranged reads of its files; ranges are at most 3 MiB. */
export interface RecoveryFolder {
  entries: readonly RecoveryFolderEntry[];
  read(id: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
}

export interface FolderRecoveryOptions {
  signal?: AbortSignal;
  /** `fraction` runs from 0 to 1 and never goes back. */
  onProgress?: (fraction: number, label: string) => void;
}

export interface FolderRecoverySummary {
  /** Recovery copies found: folders holding a manifest or a `heads` directory. */
  sources: number;
  /** Records added to this library, by kind. */
  projects: number;
  media: number;
  clips: number;
  folders: number;
  /** Recovered records this library already has (or deleted), left unchanged. */
  alreadyHere: number;
  /** Records skipped because their media files are missing or damaged everywhere in the folder, or unusable. */
  unavailable: number;
  /** Manifest files that could not be read or failed validation. */
  damaged: number;
  /** Single-file backups (`*.rfbackup`) seen in the folder, relative to it, to restore with "Restore from a backup". */
  backupFiles: string[];
}

const READ_BYTES = LIBRARY_CHUNK_BYTES;
const MANIFEST_SHARE = 0.1;
const HEADS = 'heads';
const MANIFEST_NAME = /^manifest(?:-\d+)?\.json$/;
const CHUNK_NAME = /^[a-f0-9]{64}(?:-\d+)?\.bin$/;
/** A replaced JSON file can be left as `.previous`, or a new one as `.writing`, by an interrupted replacement. */
const LEFTOVER = /\.(?:previous|writing)$/;
const kindOrder: Record<LibrarySnapshotRecord['kind'], number> = { folder: 0, media: 1, clip: 2, project: 3 };
const RESTORING: Record<LibrarySnapshotRecord['kind'], string> = {
  folder: 'Restoring folders…',
  media: 'Restoring media…',
  clip: 'Restoring clips…',
  project: 'Restoring projects…',
};

class ChunkUnavailableError extends Error {
  constructor(chunk: LibraryChunk) {
    super(`No readable copy of recovery chunk ${chunk.sha256} is in the chosen folder.`);
    this.name = 'ChunkUnavailableError';
  }
}

const isQuotaError = (error: unknown) => (error as { name?: string } | null)?.name === 'QuotaExceededError';

function splitPath(path: string): { directory: string; name: string } {
  const at = path.lastIndexOf('/');
  return { directory: at < 0 ? '' : path.slice(0, at), name: path.slice(at + 1) };
}

interface ManifestFile {
  /** The directory holding the manifest, or the directory holding its `heads` directory. */
  group: string;
  /** The canonical file, then the leftovers of an interrupted replacement, in the order the mirror itself uses. */
  copies: RecoveryFolderEntry[];
}

/** Finds `manifest.json`, its spares and every head, below any directory: whichever folder level the user chose. */
function findManifests(entries: readonly RecoveryFolderEntry[]): ManifestFile[] {
  const files = new Map<string, { group: string; copies: Map<string, RecoveryFolderEntry> }>();
  for (const entry of entries) {
    const { directory, name } = splitPath(entry.path);
    const base = name.replace(LEFTOVER, '');
    let group: string | null = null;
    if (directory === HEADS || directory.endsWith(`/${HEADS}`)) {
      if (base.endsWith('.json')) group = directory.slice(0, Math.max(0, directory.length - HEADS.length - 1));
    } else if (MANIFEST_NAME.test(base)) {
      group = directory;
    }
    if (group === null) continue;
    const key = directory ? `${directory}/${base}` : base;
    const file = files.get(key) ?? { group, copies: new Map() };
    file.copies.set(name.slice(base.length), entry);
    files.set(key, file);
  }
  return [...files.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, file]) => ({
      group: file.group,
      copies: ['', '.previous', '.writing'].flatMap((suffix) => file.copies.get(suffix) ?? []),
    }));
}

async function readWhole(folder: RecoveryFolder, entry: RecoveryFolderEntry, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error(`The size of ${entry.path} is unknown.`);
  if (entry.size > LIBRARY_MANIFEST_MAX_BYTES) throw new Error('The recovery manifest is too large.');
  const bytes = new Uint8Array(entry.size);
  for (let offset = 0; offset < entry.size; offset += READ_BYTES) {
    throwIfAborted(signal);
    const length = Math.min(READ_BYTES, entry.size - offset);
    const part = await folder.read(entry.id, offset, length);
    if (part.byteLength !== length) throw new Error(`${entry.path} ended early.`);
    bytes.set(part, offset);
  }
  return bytes;
}

/**
 * Reads every recovery copy below `folder` and adds the records this library lacks. Per record the newest version
 * across all copies wins; records deleted there, or already present (or deleted) here, are left alone. Media and clips
 * are rebuilt from verified chunks found anywhere in the folder. Rejects with an AbortError when `signal` fires; the
 * records added until then stay.
 */
export async function recoverFromFolder(folder: RecoveryFolder, options: FolderRecoveryOptions = {}): Promise<FolderRecoverySummary> {
  const { signal } = options;
  let reported = 0;
  const report = (fraction: number, label: string) => {
    reported = Math.max(reported, Math.min(1, Math.max(0, fraction)));
    options.onProgress?.(reported, label);
  };
  const summary: FolderRecoverySummary = {
    sources: 0,
    projects: 0,
    media: 0,
    clips: 0,
    folders: 0,
    alreadyHere: 0,
    unavailable: 0,
    damaged: 0,
    backupFiles: folder.entries
      .filter((entry) => /\.rfbackup$/i.test(entry.path))
      .sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map((entry) => entry.path),
  };
  throwIfAborted(signal);
  report(0, 'Reading the recovery copies…');

  // A folder as broad as Documents can hold another app's manifest.json: only folders that look like a recovery copy
  // count as sources, and only their unreadable manifests count as damaged.
  const hinted = new Set<string>();
  for (const entry of folder.entries) {
    const { directory, name } = splitPath(entry.path);
    const parent = splitPath(directory);
    if ((parent.name === HEADS && name.replace(LEFTOVER, '').endsWith('.json')) || (parent.name === 'chunks' && CHUNK_NAME.test(name))) {
      hinted.add(parent.directory);
    }
  }
  const ours = (group: string) => hinted.has(group) || group.split('/').some((part) => /reelforge/i.test(part));
  const recognized = new Set<string>();
  const unreadable = new Map<string, number>();

  const manifests = findManifests(folder.entries);
  const winners = new Map<string, LibrarySnapshotRecord>();
  const invalid = new Set<string>();
  for (const [index, file] of manifests.entries()) {
    let parsed: Awaited<ReturnType<typeof parseForeignLibraryManifest>> | null = null;
    for (const copy of file.copies) {
      let text = '';
      try {
        text = new TextDecoder().decode(await readWhole(folder, copy, signal));
        parsed = await parseForeignLibraryManifest(text);
        break;
      } catch (error) {
        if (isAbortError(error)) throw error;
        if (text.includes('"reelforge-library"')) recognized.add(file.group);
        console.warn(`Skipping an unreadable recovery manifest: ${copy.path}`, error);
      }
    }
    if (!parsed) unreadable.set(file.group, (unreadable.get(file.group) ?? 0) + 1);
    else {
      recognized.add(file.group);
      for (const key of parsed.invalid) invalid.add(key);
      for (const record of parsed.manifest.records) {
        const key = libraryRecordKey(record.kind, record.id);
        const current = winners.get(key);
        if (!current || compareLibraryVersions(record.version, current.version) > 0) winners.set(key, record);
      }
    }
    report((MANIFEST_SHARE * (index + 1)) / manifests.length, 'Reading the recovery copies…');
  }
  for (const [group, count] of unreadable) {
    if (!recognized.has(group) && !ours(group)) continue;
    recognized.add(group);
    summary.damaged += count;
  }
  summary.sources = recognized.size;

  throwIfAborted(signal);
  const local = new Set((await listLocalLibraryRecords()).map((record) => libraryRecordKey(record.kind, record.id)));
  const missing: LibrarySnapshotRecord[] = [];
  for (const [key, record] of winners) {
    // Recovery only adds: a deletion recorded in the copy is not applied here.
    if (record.deleted) continue;
    if (local.has(key)) summary.alreadyHere++;
    else missing.push(record);
  }
  for (const key of invalid) if (!winners.has(key) && !local.has(key)) summary.unavailable++;
  missing.sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const chunkFiles = new Map<string, RecoveryFolderEntry[]>();
  for (const entry of folder.entries) {
    const { name } = splitPath(entry.path);
    if (!CHUNK_NAME.test(name)) continue;
    const copies = chunkFiles.get(name) ?? [];
    copies.push(entry);
    chunkFiles.set(name, copies);
  }
  const badCopies = new Set<string>();

  /** Reads a verified copy of a chunk: first where the manifest put it, then under any of its names anywhere. */
  const readChunk = async (chunk: LibraryChunk): Promise<Uint8Array<ArrayBuffer>> => {
    const candidates: RecoveryFolderEntry[] = [];
    for (let spare = 0; spare <= LIBRARY_CHUNK_SPARES; spare++) {
      for (const entry of chunkFiles.get(libraryChunkName(chunk.sha256, spare)) ?? []) {
        if ((entry.size === chunk.size || entry.size < 0) && !badCopies.has(entry.id)) candidates.push(entry);
      }
    }
    const own = (entry: RecoveryFolderEntry) => chunk.path === entry.path || chunk.path.endsWith(`/${entry.path}`);
    candidates.sort((a, b) => Number(own(b)) - Number(own(a)));
    for (const entry of candidates) {
      throwIfAborted(signal);
      try {
        const bytes = await folder.read(entry.id, 0, chunk.size);
        if (bytes.byteLength === chunk.size && (await sha256Hex(bytes)) === chunk.sha256) return bytes;
        console.warn(`The recovery chunk ${entry.path} failed its integrity check.`);
      } catch (error) {
        if (isAbortError(error)) throw error;
        console.warn(`Could not read the recovery chunk ${entry.path}`, error);
      }
      badCopies.add(entry.id);
    }
    throw new ChunkUnavailableError(chunk);
  };

  const blobBytes = (record: LibrarySnapshotRecord) =>
    record.deleted || record.kind === 'project' || record.kind === 'folder'
      ? 0
      : record.file.size + (record.kind === 'clip' ? record.poster?.size ?? 0 : 0);
  const units = (record: LibrarySnapshotRecord) => 1 + blobBytes(record) / LIBRARY_CHUNK_BYTES;
  const totalUnits = missing.reduce((sum, record) => sum + units(record), 0);
  let doneUnits = 0;
  const restoreProgress = (extra: number, label: string) =>
    report(MANIFEST_SHARE + ((1 - MANIFEST_SHARE) * (doneUnits + extra)) / Math.max(1, totalUnits), label);

  let added = 0;
  try {
    for (const record of missing) {
      throwIfAborted(signal);
      const label = RESTORING[record.kind];
      restoreProgress(0, label);
      const cleanups: RecoveryBlob['cleanup'][] = [];
      let copiedBefore = 0;
      const assemble = async (ref: LibraryBlobRef): Promise<RecoveryBlob> => {
        const prepared = await assembleRecoveryBlob(ref, readChunk, {
          signal,
          onCopied: (copied) => restoreProgress((copiedBefore + copied) / LIBRARY_CHUNK_BYTES, label),
        });
        cleanups.push(prepared.cleanup);
        copiedBefore += ref.size;
        return prepared;
      };
      try {
        let prepared: LocalLibraryRecord;
        if (record.deleted || record.kind === 'project' || record.kind === 'folder') {
          prepared = record;
        } else if (record.kind === 'media') {
          const file = await assemble(record.file);
          prepared = { kind: 'media', id: record.id, version: record.version, deleted: false, value: record.value, blob: file.blob };
        } else {
          const file = await assemble(record.file);
          let poster: RecoveryBlob | null = null;
          try {
            poster = record.poster ? await assemble(record.poster) : null;
          } catch (error) {
            // A clip is still worth having without its poster image.
            if (!(error instanceof ChunkUnavailableError)) throw error;
          }
          prepared = {
            kind: 'clip',
            id: record.id,
            version: record.version,
            deleted: false,
            value: record.value,
            blob: file.blob,
            poster: poster?.blob ?? null,
          };
        }
        throwIfAborted(signal);
        const result = await mergeLocalLibraryRecord(prepared, { onlyIfAbsent: true });
        if (result === 'added' || result === 'updated') {
          added++;
          if (record.kind === 'project') summary.projects++;
          else if (record.kind === 'media') summary.media++;
          else if (record.kind === 'clip') summary.clips++;
          else summary.folders++;
        } else {
          summary.alreadyHere++;
        }
      } catch (error) {
        if (isAbortError(error) || isQuotaError(error)) throw error;
        console.warn(`Could not recover ${record.kind} ${record.id}`, error);
        summary.unavailable++;
      } finally {
        for (const cleanup of cleanups.reverse()) await cleanup();
      }
      doneUnits += units(record);
    }
  } finally {
    if (added > 0 && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new Event(LIBRARY_CHANGED_EVENT));
    }
  }
  report(1, 'Recovery finished');
  return summary;
}

/**
 * Lets the user choose a folder (Documents/ReelForge, its Library folder or one package folder) with Android's folder
 * picker and recovers from it with recoverFromFolder. Resolves null when the user cancels the picker.
 */
export async function recoverFromNativeFolder(options: FolderRecoveryOptions = {}): Promise<FolderRecoverySummary | null> {
  throwIfAborted(options.signal);
  const uri = await pickNativeRecoveryFolder();
  if (!uri) return null;
  throwIfAborted(options.signal);
  options.onProgress?.(0, 'Looking through the folder…');
  const entries = await listNativeRecoveryFolder(uri);
  return recoverFromFolder(
    { entries, read: (id, offset, length) => readNativeRecoveryFolderRange(uri, id, offset, length) },
    options,
  );
}
