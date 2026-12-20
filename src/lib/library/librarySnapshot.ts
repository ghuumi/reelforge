import type { ClipFolder, ClipMeta, MediaAsset, Project } from '../../types';
import { isAsset, isClipMeta, isFolder, isProject, normalizeProjectMakeup, SETTING_KEYS } from '../backup/backup';
import { portableSetting } from '../cloud/authentication/connectionSettings';
import { bytesToHex } from '../shared/bytes';
import { NATIVE_LIBRARY_ALIAS_CHUNK_PREFIX, NATIVE_LIBRARY_CHUNK_PREFIX, NATIVE_LIBRARY_LEGACY_CHUNK_PREFIX } from '../platform/nativePaths';
import { normalizeFolderScopes } from './folderScopes';

export const LIBRARY_SNAPSHOT_VERSION = 2;
export const LIBRARY_MANIFEST_MAX_BYTES = 32 * 1024 * 1024;
export const LIBRARY_CHUNK_BYTES = 3 * 1024 * 1024;
export const LIBRARY_CHUNK_PREFIX = NATIVE_LIBRARY_CHUNK_PREFIX;
/**
 * Spare names a chunk can be written under when Android denies this app its canonical file. A file an earlier
 * build renamed into place can end up with no Android ownership record for this app, and the app can then
 * neither read, replace nor delete it.
 */
export const LIBRARY_CHUNK_SPARES = 3;
export const LIBRARY_CHANGED_EVENT = 'reelforge:library-changed';
const CHUNK_PREFIXES = [LIBRARY_CHUNK_PREFIX, NATIVE_LIBRARY_LEGACY_CHUNK_PREFIX, NATIVE_LIBRARY_ALIAS_CHUNK_PREFIX];
/** Any package's recovery chunk directory, or the legacy shared one, as written into manifests by every edition. */
const ANY_PACKAGE_CHUNK_PATH = /^ReelForge\/Library\/(?:[A-Za-z]\w*(?:\.[A-Za-z]\w*)+\/)?chunks\/([^/]+)$/;

/** The file name of one chunk: its canonical name, or spare `1`…`LIBRARY_CHUNK_SPARES`. */
export function libraryChunkName(sha256: string, spare = 0): string {
  return `${sha256}${spare ? `-${spare}` : ''}.bin`;
}

/** The path of one chunk in this package's recovery directory: its canonical name, or spare `1`…`LIBRARY_CHUNK_SPARES`. */
export function libraryChunkPath(sha256: string, spare = 0): string {
  return `${LIBRARY_CHUNK_PREFIX}${libraryChunkName(sha256, spare)}`;
}

export type LibraryKind = 'project' | 'media' | 'clip' | 'folder';

export interface LibraryVersion {
  clock: number;
  actor: string;
}

export interface LibraryChange {
  key: string;
  kind: LibraryKind;
  id: string;
  version: LibraryVersion;
  deleted: boolean;
}

interface LibraryRecordBase {
  kind: LibraryKind;
  id: string;
  version: LibraryVersion;
  deleted: false | true;
}

export type LibraryTombstone = LibraryRecordBase & { deleted: true };

export type LocalLibraryRecord =
  | LibraryTombstone
  | (LibraryRecordBase & { kind: 'project'; deleted: false; value: Project })
  | (LibraryRecordBase & { kind: 'folder'; deleted: false; value: ClipFolder })
  | (LibraryRecordBase & { kind: 'media'; deleted: false; value: MediaAsset; blob: Blob })
  | (LibraryRecordBase & { kind: 'clip'; deleted: false; value: ClipMeta; blob: Blob; poster: Blob | null });

export interface LibraryChunk {
  path: string;
  size: number;
  sha256: string;
}

export interface LibraryBlobRef {
  size: number;
  type: string;
  chunks: LibraryChunk[];
}

export type LibrarySnapshotRecord =
  | LibraryTombstone
  | (LibraryRecordBase & { kind: 'project'; deleted: false; value: Project })
  | (LibraryRecordBase & { kind: 'folder'; deleted: false; value: ClipFolder })
  | (LibraryRecordBase & { kind: 'media'; deleted: false; value: MediaAsset; file: LibraryBlobRef })
  | (LibraryRecordBase & { kind: 'clip'; deleted: false; value: ClipMeta; file: LibraryBlobRef; poster: LibraryBlobRef | null });

export interface LibrarySnapshotManifest {
  app: 'reelforge-library';
  format: number;
  writer: string;
  createdAt: number;
  build: string;
  recordsHash: string;
  records: LibrarySnapshotRecord[];
  settings: Record<string, string>;
}

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200;
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function validChunkName(name: string, sha256: string): boolean {
  for (let spare = 0; spare <= LIBRARY_CHUNK_SPARES; spare++) if (name === libraryChunkName(sha256, spare)) return true;
  return false;
}

/**
 * A chunk path must name its own digest, canonically or as a spare, inside one of the known recovery directories.
 * `anyPackage` also accepts the directories of other editions, whose paths are only used to find chunks by name.
 */
function validChunkPath(path: string, sha256: string, anyPackage: boolean): boolean {
  if (anyPackage) {
    const match = ANY_PACKAGE_CHUNK_PATH.exec(path);
    return match !== null && validChunkName(match[1]!, sha256);
  }
  const prefix = CHUNK_PREFIXES.find((candidate) => path.startsWith(candidate));
  if (prefix === undefined) return false;
  return validChunkName(path.slice(prefix.length), sha256);
}

export function libraryRecordKey(kind: LibraryKind, recordId: string): string {
  return `${kind}\u0000${recordId}`;
}

export function compareLibraryVersions(left: LibraryVersion, right: LibraryVersion): number {
  if (left.clock !== right.clock) return left.clock < right.clock ? -1 : 1;
  return left.actor === right.actor ? 0 : left.actor < right.actor ? -1 : 1;
}

export function legacyLibraryVersion(clock: number): LibraryVersion {
  return { clock: Math.max(0, Math.trunc(clock)) * 1000, actor: 'legacy' };
}

/** SHA-256 for bounded manifest/chunk integrity checks. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', owned);
  return bytesToHex(new Uint8Array(digest));
}

const validVersion = (value: unknown): value is LibraryVersion =>
  object(value) && finite(value.clock) && Number.isSafeInteger(value.clock) && value.clock >= 0 && id(value.actor);

function validBlob(value: unknown, anyPackage: boolean): value is LibraryBlobRef {
  if (!object(value) || !Number.isSafeInteger(value.size) || (value.size as number) < 0 || typeof value.type !== 'string' || !Array.isArray(value.chunks)) return false;
  let bytes = 0;
  for (const raw of value.chunks) {
    if (
      !object(raw) ||
      typeof raw.path !== 'string' ||
      !Number.isSafeInteger(raw.size) ||
      (raw.size as number) < 0 ||
      (raw.size as number) > LIBRARY_CHUNK_BYTES ||
      !hash(raw.sha256)
    ) {
      return false;
    }
    if (!validChunkPath(raw.path, raw.sha256, anyPackage)) return false;
    bytes += raw.size as number;
  }
  return bytes === value.size;
}

function validRecord(value: unknown, anyPackage: boolean): value is LibrarySnapshotRecord {
  if (
    !object(value) ||
    !id(value.id) ||
    !validVersion(value.version) ||
    (value.kind !== 'project' && value.kind !== 'media' && value.kind !== 'clip' && value.kind !== 'folder') ||
    typeof value.deleted !== 'boolean'
  ) {
    return false;
  }
  if (value.deleted) return value.value === undefined && value.file === undefined && value.poster === undefined;
  if (value.kind === 'project') return isProject(value.value) && value.value.id === value.id;
  if (value.kind === 'folder') return isFolder(value.value) && value.value.id === value.id;
  if (value.kind === 'media') return isAsset(value.value) && value.value.id === value.id && validBlob(value.file, anyPackage);
  return (
    isClipMeta(value.value) &&
    value.value.id === value.id &&
    validBlob(value.file, anyPackage) &&
    (value.poster === null || validBlob(value.poster, anyPackage))
  );
}

/** Serializes records deterministically enough to integrity-check the manifest without trusting its JSON text. */
export async function createLibraryManifest(
  records: LibrarySnapshotRecord[],
  settings: Record<string, string>,
  options: { build: string; writer: string; createdAt?: number } = { build: 'dev', writer: 'unknown' },
): Promise<LibrarySnapshotManifest> {
  const recordsJson = new TextEncoder().encode(JSON.stringify({ records, settings }));
  return {
    app: 'reelforge-library',
    format: LIBRARY_SNAPSHOT_VERSION,
    writer: options.writer,
    createdAt: options.createdAt ?? Date.now(),
    build: options.build,
    recordsHash: await sha256Hex(recordsJson),
    records,
    settings,
  };
}
/** Validates and integrity-checks a future-versioned recovery manifest before any record reaches IndexedDB. */
export async function parseLibraryManifest(text: string): Promise<LibrarySnapshotManifest> {
  return (await readLibraryManifest(text, false)).manifest;
}

/**
 * Validates and integrity-checks a manifest that any edition or earlier install wrote, for recovery from a folder the
 * user chose. Unlike parseLibraryManifest it accepts chunk paths in any package's recovery directory (they only name
 * the chunk files to look for), drops records this version can't use instead of rejecting the whole file, and never
 * returns settings. The integrity hash still covers everything in the file. `invalid` holds the record keys
 * (libraryRecordKey) of dropped records that at least name a kind and an ID.
 */
export async function parseForeignLibraryManifest(text: string): Promise<{ manifest: LibrarySnapshotManifest; invalid: string[] }> {
  return readLibraryManifest(text, true);
}

function normalizeSnapshotFolders(records: LibrarySnapshotRecord[]): LibrarySnapshotRecord[] {
  const folderRecords = records.filter(
    (record): record is Extract<LibrarySnapshotRecord, { kind: 'folder'; deleted: false }> =>
      record.kind === 'folder' && !record.deleted,
  );
  const projectRecords = records.filter(
    (record): record is Extract<LibrarySnapshotRecord, { kind: 'project'; deleted: false }> =>
      record.kind === 'project' && !record.deleted,
  );
  const clipRecords = records.filter(
    (record): record is Extract<LibrarySnapshotRecord, { kind: 'clip'; deleted: false }> =>
      record.kind === 'clip' && !record.deleted,
  );
  const normalized = normalizeFolderScopes(
    folderRecords.map((record) => record.value),
    projectRecords.map((record) => record.value),
    clipRecords.map((record) => record.value),
  );
  const projects = new Map(normalized.projects.map((project) => [project.id, project]));
  const clips = new Map(normalized.clips.map((clip) => [clip.id, clip]));
  const copies = new Map<string, ClipFolder[]>();
  for (const folder of normalized.folders) {
    const sourceId = normalized.sourceFolderIds.get(folder.id) ?? folder.id;
    copies.set(sourceId, [...(copies.get(sourceId) ?? []), folder]);
  }

  return records.flatMap((record): LibrarySnapshotRecord[] => {
    if (record.kind === 'folder' && !record.deleted) {
      return (copies.get(record.id) ?? []).map((folder) => ({
        ...record,
        id: folder.id,
        value: folder,
      }));
    }
    if (record.kind === 'project' && !record.deleted) {
      const project = projects.get(record.id);
      return project ? [{ ...record, value: project }] : [record];
    }
    if (record.kind === 'clip' && !record.deleted) {
      const clip = clips.get(record.id);
      return clip ? [{ ...record, value: clip }] : [record];
    }
    return [record];
  });
}

async function readLibraryManifest(text: string, foreign: boolean): Promise<{ manifest: LibrarySnapshotManifest; invalid: string[] }> {
  if (new TextEncoder().encode(text).byteLength > LIBRARY_MANIFEST_MAX_BYTES) throw new Error('The recovery manifest is too large.');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('The recovery manifest is damaged.');
  }
  if (
    !object(raw) ||
    raw.app !== 'reelforge-library' ||
    raw.format !== LIBRARY_SNAPSHOT_VERSION ||
    !id(raw.writer) ||
    !finite(raw.createdAt) ||
    typeof raw.build !== 'string' ||
    !hash(raw.recordsHash) ||
    !Array.isArray(raw.records) ||
    !object(raw.settings)
  ) {
    throw new Error('The recovery manifest is not compatible with this Reelly? version.');
  }
  const records = raw.records.filter((record): record is LibrarySnapshotRecord => validRecord(record, foreign));
  const settings: Record<string, string> = {};
  const invalid: string[] = [];
  let hashed: unknown;
  if (foreign) {
    const valid = new Set<unknown>(records);
    for (const record of raw.records) {
      if (valid.has(record) || !object(record) || !id(record.id)) continue;
      if (record.kind === 'project' || record.kind === 'media' || record.kind === 'clip' || record.kind === 'folder') {
        invalid.push(libraryRecordKey(record.kind, record.id));
      }
    }
    hashed = { records: raw.records, settings: raw.settings };
  } else {
    if (records.length !== raw.records.length) throw new Error('The recovery manifest contains an invalid record.');
    for (const [key, value] of Object.entries(raw.settings)) {
      if (!SETTING_KEYS.some((allowed) => allowed === key) || typeof value !== 'string') continue;
      const safe = portableSetting(key, value);
      if (safe !== value) throw new Error('The recovery manifest contains an invalid setting.');
      settings[key] = value;
    }
    if (Object.keys(settings).length !== Object.keys(raw.settings).length) throw new Error('The recovery manifest contains an invalid setting.');
    hashed = { records, settings };
  }
  const actualHash = await sha256Hex(new TextEncoder().encode(JSON.stringify(hashed)));
  if (actualHash !== raw.recordsHash) throw new Error('The recovery manifest integrity check failed.');
  return {
    manifest: {
      app: 'reelforge-library',
      format: LIBRARY_SNAPSHOT_VERSION,
      writer: raw.writer,
      createdAt: raw.createdAt,
      build: raw.build,
      recordsHash: raw.recordsHash,
      records: normalizeSnapshotFolders(records.map((record) => record.kind === 'project' && !record.deleted
        ? { ...record, value: normalizeProjectMakeup(record.value) }
        : record)),
      settings,
    },
    invalid,
  };
}
