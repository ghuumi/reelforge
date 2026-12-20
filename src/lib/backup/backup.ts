/**
 * Backup and restore. A backup is one `.rfbackup` file with everything Reelly? keeps on the phone:
 * projects, the video, photo and audio files they use, the clip library and a few settings.
 *
 * Layout, all numbers little-endian:
 *
 *   "RFBACKUP"  u32 format  [file data, back to back]  [index, UTF-8 JSON]  u32 index length  "RFBACKUP"
 *
 * The index goes last so a backup is written in one pass without holding the files in memory, and the
 * closing marker means a file that stopped part-way (full phone, app closed) is rejected instead of
 * being restored half-empty.
 *
 * Restoring merges. Whatever is already on the phone stays as it is; the backup only adds what's
 * missing, plus a newer copy of a project. So restoring can be repeated or resumed safely.
 *
 * A feature that keeps its own data (the Newsroom) adds a section of its own through a `BackupExtra`, so
 * this module never has to know what that data is. The section holds the feature's JSON and refs to its files.
 *
 * This module has no browser dependencies: it works against a `BackupStore`, which is IndexedDB and
 * localStorage in the app and a plain object in the tests.
 */
import {
  ASPECTS,
  WATERMARK_OPACITY_MIN,
  WATERMARK_POSITIONS,
  WATERMARK_SIZE_MAX,
  WATERMARK_SIZE_MIN,
  type ClipFolder,
  type ClipMeta,
  type MediaAsset,
  type Project,
} from '../../types';
import { throwIfAborted } from '../shared/abort';
import { isBackgroundRemoval } from '../effects/background';
import { projectMediaIds, type ClipRecord } from '../db';
import { isMakeup, MAKEUP_PRESETS_KEY, normalizeMakeup } from '../magicMirror/magicMirror';
import { CLOUD_BROWSE_SOURCE_KEY, LIBRARY_SETTINGS_KEY, MICROSOFT_SETTINGS_KEY, portableSetting } from '../cloud/authentication/connectionSettings';
import { isFolderScope, normalizeFolderScopes } from '../library/folderScopes';

/** File suffix recognized as Reelly?'s portable backup container. */
export const BACKUP_EXTENSION = '.rfbackup';
/** Generic binary MIME used for downloads and native writes of backup containers. */
export const BACKUP_MIME = 'application/octet-stream';

/** Preferences kept in localStorage that are worth carrying over to another install. */
export const SETTING_KEYS = [
  'rf-theme', 'rf-look', 'rf-text-style', 'rf-studio', 'rf-export', 'rf-captions', 'rf-camera', 'rf-cloud-view',
  CLOUD_BROWSE_SOURCE_KEY, MAKEUP_PRESETS_KEY, MICROSOFT_SETTINGS_KEY, LIBRARY_SETTINGS_KEY, 'rf-app-warnings',
] as const;

const MAGIC = new TextEncoder().encode('RFBACKUP');
/** Format 1 is the binary container layout. Additive JSON fields keep this version. */
const FORMAT = 1;
/** A feature's short, lowercase backup-section name. `__proto__` is never one. */
const EXTRA_ID = /^[a-z][a-z0-9-]{0,39}$/;
/** magic + format */
const HEAD = MAGIC.length + 4;
/** index length + magic */
const TAIL = 4 + MAGIC.length;
/** A real index is a few megabytes at most; anything bigger is a damaged file. */
const MAX_INDEX = 256 * 1024 * 1024;

/** A byte range inside a backup's binary payload, with the source blob's MIME hint. */
export interface BlobRef {
  offset: number;
  size: number;
  type: string;
}

/** How many of something a feature's section of a backup holds, as it is shown beside the projects and clips. */
export interface ExtraCount {
  label: string;
  count: number;
}

/** A feature's section of a backup: its own data, what it holds, and where its files are in the file. */
export interface ExtraEntry {
  data: unknown;
  counts: ExtraCount[];
  files: Record<string, BlobRef>;
}

/** What a feature has settled to put in a backup. */
export interface ExtraGathered {
  data: unknown;
  counts: ExtraCount[];
  /** the files that go beside the data, by id, with their size so progress can follow the bytes */
  files: { id: string; size: number }[];
}

/** The files of a feature's section in the backup being restored. */
export interface ExtraFiles {
  /** a file by id, or null when the backup doesn't have it */
  open(id: string): Blob | null;
}

/**
 * A feature that keeps its own data, such as the Newsroom, and so adds a section to a backup.
 *
 * The feature validates everything it reads back, because a backup can be damaged or made by another version. What it
 * restores must be a merge: add what is missing and never delete, as the rest of a restore does, so that restoring
 * can be repeated or resumed.
 */
export interface BackupExtra {
  /**
   * A short lowercase name that keys the section in a backup, such as `newsroom`.
   * Additive data belongs in the same section; an incompatible data schema needs a new ID
   * so a reader without that schema reports the section as unsupported instead of restoring it.
   */
  id: string;
  /** names the feature in progress text, such as `Newsroom` */
  label: string;
  /** Settles what goes in. Without `files` only the small data is wanted. */
  gather(files: boolean, check: () => void): Promise<ExtraGathered>;
  /** One of the files that `gather` listed, or undefined when it has gone. */
  file(id: string): Promise<Blob | undefined>;
  /** Merges the section into what is on the phone. The feature validates and migrates its own data schema. */
  restore(
    data: unknown,
    files: ExtraFiles,
    run: { check(): void; step(bytes: number): void },
  ): Promise<{ counts: ExtraCount[]; dropped: number }>;
}

/** The versioned JSON directory written at the end of a backup file. */
export interface BackupIndex {
  app: 'reelforge';
  format: number;
  createdAt: number;
  /** which build of the app wrote it, for support */
  build: string;
  /** false when videos, photos and clips were left out */
  files: boolean;
  settings: Record<string, string>;
  folders: ClipFolder[];
  projects: Project[];
  media: { asset: MediaAsset; file: BlobRef }[];
  clips: { meta: ClipMeta; file: BlobRef; poster: BlobRef | null }[];
  /** the sections of features that keep their own data, by `BackupExtra.id`. Absent when there are none. */
  extras?: Record<string, ExtraEntry>;
}

/** Everything a backup reads and a restore writes. */
/**
 * Persistence boundary used by backup/restore.
 *
 * Production supplies IndexedDB/localStorage methods through `appStore`; keeping the protocol
 * abstract makes validation and merge behavior independent of browser storage and native I/O.
 */
export interface BackupStore {
  /** Reads a portable setting, returning `null` when absent. */
  getSetting(key: string): Promise<string | null>;
  /** Restores a setting and any live behavior associated with it. */
  setSetting(key: string, value: string): Promise<void>;
  /** Lists all saved projects. */
  listProjects(): Promise<Project[]>;
  /** Reads one project by stable ID. */
  getProject(id: string): Promise<Project | undefined>;
  /** Writes or replaces a complete project document. */
  saveProject(p: Project): Promise<void>;
  /** Lists all asset-scoped folders. */
  listFolders(): Promise<ClipFolder[]>;
  /** Writes or replaces a folder. */
  putFolder(f: ClipFolder): Promise<void>;
  /** Checks media presence without loading its blob. */
  hasMedia(id: string): Promise<boolean>;
  /** Reads source metadata and bytes. */
  getMedia(id: string): Promise<{ asset: MediaAsset; blob: Blob } | undefined>;
  /** Writes source metadata and bytes. */
  putMedia(asset: MediaAsset, blob: Blob): Promise<void>;
  /** Lists saved clip IDs without transferring clip bodies. */
  clipIds(): Promise<string[]>;
  /** Reads a full clip record. */
  getClip(id: string): Promise<ClipRecord | undefined>;
  /** Writes a full clip record. */
  putClip(rec: ClipRecord): Promise<void>;
  /** Features that keep their own data and add a section to a backup. None in a build without such a feature. */
  readonly extras?: readonly BackupExtra[];
}

/**
 * Streaming destination for backup bytes.
 *
 * Each call appends exactly one part in order. `onBytes` reports incremental progress while a
 * large part is being copied by a sink that can stream rather than retain the complete backup.
 */
export interface BackupSink {
  /** Appends one binary part and optionally reports partial bytes written. */
  write(part: Blob | Uint8Array<ArrayBuffer>, onBytes?: (n: number) => void): Promise<void>;
}

/** Collects a backup in memory as a Blob. The pieces stay references to the stored files, not copies. */
export class BlobSink implements BackupSink {
  private parts: BlobPart[] = [];

  /** Retains a blob/byte reference and immediately reports the complete part as written. */
  async write(part: Blob | Uint8Array<ArrayBuffer>, onBytes?: (n: number) => void): Promise<void> {
    this.parts.push(part);
    onBytes?.(part instanceof Blob ? part.size : part.byteLength);
  }

  /** Produces the complete in-memory backup with the canonical binary MIME type. */
  toBlob(): Blob {
    return new Blob(this.parts, { type: BACKUP_MIME });
  }
}

/** Machine-readable categories used by restore UI to choose a useful error message. */
export type BackupProblem = 'not-backup' | 'incomplete' | 'newer' | 'damaged';

/**
 * Typed restore error that distinguishes unsupported/new containers from incomplete or damaged
 * data. The human-readable message is safe to display directly in backup UI.
 */
export class BackupError extends Error {
  /** Creates a display-safe error with a stable machine-readable restore category. */
  constructor(
    readonly problem: BackupProblem,
    message: string,
  ) {
    super(message);
    this.name = 'BackupError';
  }
}

/** `ReelForge-backup-2026-07-14-1530.rfbackup`; the time keeps two backups on one day apart. */
export function backupFileName(files: boolean, at = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const day = `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
  return `ReelForge-backup-${day}-${p(at.getHours())}${p(at.getMinutes())}${files ? '' : '-projects-only'}${BACKUP_EXTENSION}`;
}

// ---------------------------------------------------------------------------
// Writing

/** Controls which data are copied and how writing can report progress or be cancelled. */
export interface BackupOptions {
  /** also copy videos, photos and clips; without it the backup holds only projects and settings */
  files: boolean;
  build?: string;
  signal?: AbortSignal;
  /** `progress` goes from 0 to 1 */
  onProgress?: (progress: number, label: string) => void;
}

/** Counts and bytes returned after a completed write. */
export interface BackupSummary {
  projects: number;
  folders: number;
  media: number;
  clips: number;
  /** what features that keep their own data put in, such as the Newsroom's shows */
  extras: ExtraCount[];
  /** project media plus gathered extra files that were unavailable */
  missing: number;
  /** size of the whole backup, in bytes */
  bytes: number;
  files: boolean;
}

/** Serializes an unsigned 32-bit file field in the format's little-endian byte order. */
const u32 = (n: number): Uint8Array<ArrayBuffer> => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};

/** Measures a sink part without reading or copying its contents. */
const sizeOf = (part: Blob | Uint8Array): number => (part instanceof Blob ? part.size : part.byteLength);

/** Reads only the allow-listed portable preferences into the backup index. */
async function readSettings(store: BackupStore): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const key of SETTING_KEYS) {
    const v = await store.getSetting(key);
    const value = v === null ? null : portableSetting(key, v);
    if (value !== null) out[key] = value;
  }
  return out;
}

/** Snapshot of IDs and sizes settled before any bytes are written. */
interface Gathered {
  projects: Project[];
  folders: ClipFolder[];
  settings: Record<string, string>;
  mediaIds: string[];
  clipIds: string[];
  extras: (ExtraGathered & { extra: BackupExtra })[];
  /** project media that were unavailable while gathering */
  missing: number;
  /** what the files add up to, in bytes */
  bytes: number;
}

/**
 * Settles what a backup holds. Only files that a saved project uses are copied, which is also what the
 * app keeps when it cleans up after a delete; the clip library is copied whole.
 */
async function gather(store: BackupStore, files: boolean, check: () => void): Promise<Gathered> {
  const projects = await store.listProjects();
  const folders = await store.listFolders();
  const settings = await readSettings(store);
  const mediaIds: string[] = [];
  const clipIds: string[] = [];
  const extras: Gathered['extras'] = [];
  const extraIds = new Set<string>();
  let missing = 0;
  let bytes = 0;
  if (files) {
    for (const id of new Set(projects.flatMap(projectMediaIds))) {
      check();
      const rec = await store.getMedia(id);
      if (!rec) {
        missing++;
        continue;
      }
      mediaIds.push(id);
      bytes += rec.blob.size;
    }
    for (const id of await store.clipIds()) {
      check();
      const rec = await store.getClip(id);
      if (!rec) continue;
      clipIds.push(id);
      bytes += rec.blob.size + (rec.poster?.size ?? 0);
    }
  }
  // A feature that can't be read stops the backup, as a backup that quietly left it out would look like it had worked.
  for (const extra of store.extras ?? []) {
    check();
    if (!EXTRA_ID.test(extra.id)) throw new TypeError(`Invalid backup extra ID "${extra.id}".`);
    if (extraIds.has(extra.id)) throw new TypeError(`Duplicate backup extra ID "${extra.id}".`);
    extraIds.add(extra.id);
    const got = await extra.gather(files, check);
    if (got.data === undefined) throw new TypeError(`Backup extra "${extra.id}" has no data.`);
    const fileIds = new Set<string>();
    for (const file of got.files) {
      if (typeof file.id !== 'string' || !isId(file.id)) throw new TypeError(`Backup extra "${extra.id}" has an invalid file ID.`);
      if (fileIds.has(file.id)) throw new TypeError(`Backup extra "${extra.id}" has a duplicate file ID "${file.id}".`);
      fileIds.add(file.id);
    }
    bytes += got.files.reduce((n, f) => n + f.size, 0);
    extras.push({ ...got, extra });
  }
  return { projects, folders, settings, mediaIds, clipIds, extras, missing, bytes };
}

/** Dry-run counts and data bytes for a potential backup. */
export interface BackupEstimate {
  projects: number;
  media: number;
  clips: number;
  /** what features that keep their own data would put in, such as the Newsroom's shows */
  extras: ExtraCount[];
  /** project media that were not on the phone any more */
  missing: number;
  /** size of the files; the projects and settings add a little on top */
  bytes: number;
}

/** What a backup would hold right now, without writing anything. */
export async function estimateBackup(store: BackupStore, files: boolean, signal?: AbortSignal): Promise<BackupEstimate> {
  const g = await gather(store, files, () => {
    throwIfAborted(signal);
  });
  return {
    projects: g.projects.length,
    media: g.mediaIds.length,
    clips: g.clipIds.length,
    extras: g.extras.flatMap((e) => e.counts),
    missing: g.missing,
    bytes: g.bytes,
  };
}

/**
 * Streams one complete backup into `sink`.
 *
 * The header, referenced source blobs, clips, JSON index, index length, and closing marker are
 * appended in order. Cancellation is checked between records and propagated to the sink/filesystem
 * caller; a stopped sink may leave an incomplete file, which `openBackup` will reject.
 */
export async function writeBackup(store: BackupStore, sink: BackupSink, opts: BackupOptions): Promise<BackupSummary> {
  const { signal, onProgress } = opts;
  const check = () => {
    throwIfAborted(signal);
  };

  check();
  onProgress?.(0, 'Reading your projects…');
  // What goes in is settled first, with sizes, so progress can follow the bytes.
  const gathered = await gather(store, opts.files, check);
  const { projects, folders, settings, mediaIds, clipIds, bytes: total } = gathered;
  let missing = gathered.missing;
  let offset = 0;
  let copied = 0;
  const append = async (part: Blob | Uint8Array<ArrayBuffer>, label?: string): Promise<BlobRef> => {
    const ref: BlobRef = { offset, size: sizeOf(part), type: part instanceof Blob ? part.type : '' };
    await sink.write(part, (n) => {
      copied += n;
      if (label) onProgress?.(Math.min(0.99, copied / Math.max(1, total)), label);
    });
    offset += ref.size;
    return ref;
  };

  await append(MAGIC.slice());
  await append(u32(FORMAT));

  const media: BackupIndex['media'] = [];
  for (const id of mediaIds) {
    check();
    const rec = await store.getMedia(id);
    if (!rec) {
      missing++;
      continue;
    }
    media.push({ asset: rec.asset, file: await append(rec.blob, 'Copying videos and photos…') });
  }

  const clips: BackupIndex['clips'] = [];
  for (const id of clipIds) {
    check();
    const rec = await store.getClip(id);
    if (!rec) continue;
    const file = await append(rec.blob, 'Copying clips…');
    const poster = rec.poster ? await append(rec.poster, 'Copying clips…') : null;
    clips.push({ meta: rec.meta, file, poster });
  }

  const extras: Record<string, ExtraEntry> = {};
  for (const g of gathered.extras) {
    const files: Record<string, BlobRef> = Object.create(null);
    for (const { id } of g.files) {
      check();
      const blob = await g.extra.file(id);
      if (!blob) {
        missing++;
        continue;
      }
      files[id] = await append(blob, `Copying ${g.extra.label}…`);
    }
    extras[g.extra.id] = { data: g.data, counts: g.counts, files };
  }

  check();
  onProgress?.(0.99, 'Finishing up…');
  const index: BackupIndex = {
    app: 'reelforge',
    format: FORMAT,
    createdAt: Date.now(),
    build: opts.build ?? 'dev',
    files: opts.files,
    settings,
    folders,
    projects,
    media,
    clips,
    // left out when there are none, so a build without such a feature writes the same backup as ever
    ...(Object.keys(extras).length ? { extras } : {}),
  };
  const json = new TextEncoder().encode(JSON.stringify(index));
  await append(json);
  await append(u32(json.byteLength));
  await append(MAGIC.slice());
  onProgress?.(1, 'Done');

  return {
    projects: projects.length,
    folders: folders.length,
    media: media.length,
    clips: clips.length,
    extras: gathered.extras.flatMap((e) => e.counts),
    missing,
    bytes: offset,
    files: opts.files,
  };
}

// ---------------------------------------------------------------------------
// Reading

/** Validates ordinary non-array JSON objects without accepting null/prototypes as data. */
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** Accepts only primitive JSON strings. */
const isStr = (v: unknown): v is string => typeof v === 'string';
/** Accepts finite JSON numbers, excluding overflow and NaN values. */
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** Accepts primitive booleans. */
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
/** Bounds stable IDs so corrupt indexes cannot create pathological storage keys. */
const isId = (v: unknown): v is string => isStr(v) && v.length > 0 && v.length <= 200;
/** Accepts an absent legacy string field or a valid string. */
const optStr = (v: unknown) => v === undefined || isStr(v);

/** Validates the fields needed to restore a folder without trusting arbitrary index objects. */
export function isFolder(v: unknown): v is ClipFolder {
  return isObj(v)
    && isId(v.id)
    && isStr(v.name)
    && isNum(v.createdAt)
    && (v.scope === undefined || isFolderScope(v.scope));
}

/** Validates every required media-metadata field before it can enter IndexedDB. */
export function isAsset(v: unknown): v is MediaAsset {
  return (
    isObj(v) &&
    isId(v.id) &&
    isStr(v.name) &&
    (v.kind === 'video' || v.kind === 'image' || v.kind === 'audio') &&
    isStr(v.mime) &&
    isNum(v.size) &&
    isNum(v.duration) &&
    isNum(v.width) &&
    isNum(v.height) &&
    isBool(v.hasAudio) &&
    isBool(v.canDecodeVideo) &&
    isBool(v.canDecodeAudio) &&
    isNum(v.createdAt)
  );
}

/** Validates clip metadata, including optional legacy/source fields and bounded background settings. */
export function isClipMeta(v: unknown): v is ClipMeta {
  return (
    isObj(v) &&
    isId(v.id) &&
    isStr(v.name) &&
    (v.kind === 'video' || v.kind === 'audio' || v.kind === 'gif' || v.kind === 'image') &&
    isStr(v.mime) &&
    isStr(v.fileName) &&
    isNum(v.size) &&
    isNum(v.duration) &&
    isNum(v.width) &&
    isNum(v.height) &&
    (v.folderId === null || isId(v.folderId)) &&
    isNum(v.start) &&
    isNum(v.end) &&
    isNum(v.createdAt) &&
    optStr(v.source) &&
    optStr(v.youtubeId) &&
    optStr(v.sourceUrl) &&
    (v.backgroundRemoval === undefined || isBackgroundRemoval(v.backgroundRemoval))
  );
}

/**
 * Reads clip metadata from current and legacy backups. A missing folder came from an early or
 * partially migrated library record; it is safe to treat it as unfiled while retaining every
 * unknown compatible field for a newer reader.
 */
export function normalizeClipMeta(v: unknown): ClipMeta | null {
  if (!isObj(v)) return null;
  if (v.folderId !== undefined) return isClipMeta(v) ? v : null;
  const migrated = { ...v, folderId: null };
  return isClipMeta(migrated) ? migrated : null;
}

/** Item kinds the current backup format understands. */
const ITEM_TYPES = ['video', 'image', 'color', 'text', 'audio'];
/** Item kinds that must carry a stable media asset reference. */
const USES_MEDIA = ['video', 'image', 'audio'];

/** Checks the parts of an item that listing and storing projects rely on. */
function isItem(v: unknown): boolean {
  if (!isObj(v) || !isId(v.id) || !isStr(v.type) || !ITEM_TYPES.includes(v.type)) return false;
  if (!isNum(v.start) || !isNum(v.duration)) return false;
  if (v.backgroundRemoval !== undefined && !isBackgroundRemoval(v.backgroundRemoval)) return false;
  if (v.makeup !== undefined) {
    if (v.type !== 'video' && v.type !== 'image') return false;
    if (!normalizeMakeup(v.makeup)) return false;
  }
  return !USES_MEDIA.includes(v.type) || isId(v.mediaId);
}

/** Preserve unknown fields while normalized known values take precedence. */
function mergeMakeupFields(source: unknown, normalized: unknown): unknown {
  if (!isObj(source) || !isObj(normalized)) return normalized;
  const merged: Record<string, unknown> = { ...source };
  for (const [key, value] of Object.entries(normalized)) {
    Object.defineProperty(merged, key, {
      value: mergeMakeupFields(source[key], value), enumerable: true, writable: true, configurable: true,
    });
  }
  return merged;
}

/** Migrates legacy makeup without changing the validated source used for integrity hashing. */
export function normalizeProjectMakeup(project: Project): Project {
  const track = (items: Project['main']) => items.map((item) => {
    if ((item.type !== 'video' && item.type !== 'image') || item.makeup === undefined || isMakeup(item.makeup)) return item;
    const makeup = normalizeMakeup(item.makeup);
    return makeup ? { ...item, makeup: mergeMakeupFields(item.makeup, makeup) as typeof makeup } : item;
  });
  const main = track(project.main);
  const overlays = track(project.overlays);
  return main.every((item, index) => item === project.main[index])
    && overlays.every((item, index) => item === project.overlays[index])
    ? project
    : { ...project, main, overlays };
}

/** Validates the optional image branding attached to a project document. */
function isWatermark(v: unknown): boolean {
  return (
    isObj(v) &&
    isId(v.mediaId) &&
    isBool(v.enabled) &&
    isStr(v.position) &&
    (WATERMARK_POSITIONS as readonly string[]).includes(v.position) &&
    isNum(v.size) &&
    v.size >= WATERMARK_SIZE_MIN &&
    v.size <= WATERMARK_SIZE_MAX &&
    isNum(v.opacity) &&
    v.opacity >= WATERMARK_OPACITY_MIN &&
    v.opacity <= 1
  );
}

/**
 * Validates the project fields needed to store, list, and render restored documents.
 * Deep visual/style fields are restored as data; only schema-critical keys and tracks are checked.
 * Unknown optional fields stay on the object so a later compatible reader can still use them.
 */
export function isProject(v: unknown): v is Project {
  if (!isObj(v) || !isId(v.id) || !isStr(v.name) || !isNum(v.createdAt) || !isNum(v.updatedAt) || !isNum(v.fps)) return false;
  if (v.version !== 1 || !ASPECTS.some((a) => a.id === v.aspect) || !isObj(v.background)) return false;
  if (v.folderId !== undefined && v.folderId !== null && !isId(v.folderId)) return false;
  if (v.watermark !== undefined && !isWatermark(v.watermark)) return false;
  return (['main', 'overlays', 'texts', 'audios'] as const).every((k) => {
    const list = v[k];
    return Array.isArray(list) && list.every(isItem);
  });
}

/** Validates that a blob reference stays inside the payload region before the JSON directory. */
function isRef(v: unknown, dataEnd: number): v is BlobRef {
  return (
    isObj(v) &&
    Number.isInteger(v.offset) &&
    Number.isInteger(v.size) &&
    isStr(v.type) &&
    v.type.length <= 255 &&
    (v.offset as number) >= HEAD &&
    (v.size as number) >= 0 &&
    (v.offset as number) + (v.size as number) <= dataEnd
  );
}

/** The opt-in legacy export can carry a SAS; ordinary backups and native recovery never write one. */
function legacySas(value: unknown): OpenedBackup['legacySas'] {
  if (!isObj(value) || !isStr(value.url) || value.url.length > 8192 || !isBool(value.remembered)) return undefined;
  try {
    const url = new URL(value.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || !url.searchParams.get('sig')
      || !['.blob.core.windows.net', '.blob.core.usgovcloudapi.net', '.blob.core.chinacloudapi.cn', '.blob.core.cloudapi.de'].some((suffix) => url.hostname.endsWith(suffix))
      || url.pathname.split('/').filter(Boolean).length !== 1) return undefined;
  } catch {
    return undefined;
  }
  return { url: value.url, remembered: value.remembered, ...(isNum(value.connectedAt) ? { connectedAt: value.connectedAt } : {}) };
}

/** Parsed, validated backup index and its original lazily sliced source blob. */
export interface OpenedBackup {
  index: BackupIndex;
  source: Blob;
  /** entries in the file that couldn't be read and are left out */
  dropped: number;
  /** An explicitly exported legacy SAS. Ordinary backups never write it; the UI must ask before restoring it. */
  legacySas?: { url: string; remembered: boolean; connectedAt?: number };
}

/** Produces the shared typed error for malformed indexes and out-of-range data. */
const damaged = () => new BackupError('damaged', 'This backup file is damaged and can’t be restored.');

/** Accepts a label and a whole, non-negative count, which is all a count is shown with. */
const isCount = (v: unknown): v is ExtraCount =>
  isObj(v) && isStr(v.label) && v.label.length > 0 && v.label.length <= 80 && Number.isInteger(v.count) && (v.count as number) >= 0;

/** A feature's section of a backup, or null when it can't be read. The data is for the feature to check. */
function readExtra(v: unknown, dataEnd: number): ExtraEntry | null {
  if (!isObj(v) || !('data' in v)) return null;
  return {
    data: v.data,
    counts: (Array.isArray(v.counts) ? v.counts : []).filter(isCount).slice(0, 20).map(({ label, count }) => ({ label, count })),
    // fromEntries makes plain own properties, so a file called `__proto__` can't change what the object inherits
    files: isObj(v.files)
      ? Object.fromEntries(Object.entries(v.files).filter((entry): entry is [string, BlobRef] => isId(entry[0]) && isRef(entry[1], dataEnd)))
      : {},
  };
}

/** Reads one clip entry and migrates its legacy folder field without rebuilding the other metadata. */
function readClip(
  v: unknown,
  dataEnd: number,
): BackupIndex['clips'][number] | null {
  if (!isObj(v) || !isRef(v.file, dataEnd) || (v.poster !== null && !isRef(v.poster, dataEnd))) return null;
  const meta = normalizeClipMeta(v.meta);
  if (!meta) return null;
  const entry = meta === v.meta ? v : { ...v, meta };
  return { ...entry, file: v.file, poster: v.poster, meta };
}

/**
 * Parses and validates a backup directory without loading binary payloads into memory.
 *
 * Header format, terminal marker, bounded index size, JSON shape, IDs, and every blob range are
 * checked. Invalid optional entries are counted/dropped; a structurally unusable source rejects
 * with a categorized `BackupError` before restore performs persistence writes.
 */
export async function openBackup(source: Blob): Promise<OpenedBackup> {
  const bytes = async (from: number, to: number) => new Uint8Array(await source.slice(from, to).arrayBuffer());
  const hasMagic = (b: Uint8Array, at: number) => MAGIC.every((c, i) => b[at + i] === c);

  if (source.size < HEAD + TAIL) throw new BackupError('not-backup', 'This isn’t a Reelly? backup file.');
  const head = await bytes(0, HEAD);
  if (!hasMagic(head, 0)) throw new BackupError('not-backup', 'This isn’t a Reelly? backup file.');
  const format = new DataView(head.buffer).getUint32(MAGIC.length, true);
  const newer = () => new BackupError('newer', 'This backup was made by a newer version of Reelly?. Update the app, then try again.');
  if (format > FORMAT) throw newer();
  if (format < 1) throw damaged();

  const tail = await bytes(source.size - TAIL, source.size);
  if (!hasMagic(tail, 4)) {
    throw new BackupError('incomplete', 'This backup file is incomplete. It may not have finished saving or copying. Try making the backup again.');
  }
  const indexLength = new DataView(tail.buffer).getUint32(0, true);
  const dataEnd = source.size - TAIL - indexLength;
  if (indexLength === 0 || indexLength > MAX_INDEX || dataEnd < HEAD) throw damaged();

  let raw: unknown;
  try {
    raw = JSON.parse(await source.slice(dataEnd, source.size - TAIL).text());
  } catch {
    throw damaged();
  }
  if (!isObj(raw) || !isStr(raw.app) || !['reelforge', 'reelly', 'reelly?'].includes(raw.app.toLowerCase())) throw damaged();
  const indexFormat = raw.format;
  if (!isNum(indexFormat) || !Number.isInteger(indexFormat)) throw damaged();
  if (indexFormat > FORMAT) throw newer();
  if (indexFormat !== format) throw damaged();
  if (
    !isNum(raw.createdAt) ||
    !isBool(raw.files) ||
    !isObj(raw.settings) ||
    !Array.isArray(raw.folders) ||
    !Array.isArray(raw.projects) ||
    !Array.isArray(raw.media) ||
    !Array.isArray(raw.clips)
  ) throw damaged();

  let dropped = 0;
  const keep = <T>(list: unknown, ok: (v: unknown) => v is T): T[] => {
    if (!Array.isArray(list)) return [];
    const good = list.filter(ok);
    dropped += list.length - good.length;
    return good;
  };
  const keepMapped = <T>(list: unknown, read: (v: unknown) => T | null): T[] => {
    if (!Array.isArray(list)) return [];
    const good: T[] = [];
    for (const value of list) {
      const item = read(value);
      if (item === null) dropped++;
      else good.push(item);
    }
    return good;
  };
  const settings: Record<string, string> = {};
  if (isObj(raw.settings)) for (const k of SETTING_KEYS) {
    if (!Object.hasOwn(raw.settings, k)) continue;
    if (!isStr(raw.settings[k])) {
      dropped++;
      continue;
    }
    const value = portableSetting(k, raw.settings[k]);
    if (value === null) dropped++;
    else settings[k] = value;
  }
  const sas = legacySas(raw.legacySas);
  const extras: Record<string, ExtraEntry> = {};
  if (isObj(raw.extras)) {
    for (const [id, v] of Object.entries(raw.extras)) {
      const entry = EXTRA_ID.test(id) ? readExtra(v, dataEnd) : null;
      if (entry) extras[id] = entry;
      else dropped++;
    }
  }

  const index: BackupIndex = {
    app: 'reelforge',
    format,
    createdAt: raw.createdAt,
    build: isStr(raw.build) ? raw.build : '',
    files: raw.files,
    settings,
    folders: keep(raw.folders, isFolder),
    projects: keep(raw.projects, isProject),
    media: keep(raw.media, (v): v is BackupIndex['media'][number] => isObj(v) && isAsset(v.asset) && isRef(v.file, dataEnd)),
    clips: keepMapped(raw.clips, (v) => readClip(v, dataEnd)),
    ...(Object.keys(extras).length ? { extras } : {}),
  };
  return { index, source, dropped, ...(sas ? { legacySas: sas } : {}) };
}

// ---------------------------------------------------------------------------
// Restoring

/** Cancellation and progress hooks for an incremental restore. */
export interface RestoreOptions {
  signal?: AbortSignal;
  onProgress?: (progress: number, label: string) => void;
}

/** Merge outcomes returned after every allowed backup entry has been processed. */
export interface RestoreSummary {
  projects: { added: number; updated: number; kept: number };
  media: { added: number; kept: number };
  clips: { added: number; kept: number };
  folders: number;
  settings: number;
  /** what features that keep their own data added, such as the Newsroom's shows */
  extras: ExtraCount[];
  /** sections of the backup from a feature this build doesn't have, so they were left alone */
  unsupported: number;
  /** projects added that use videos or photos the backup doesn't have */
  incomplete: number;
  dropped: number;
}

/**
 * Merges a validated backup into a store without deleting existing user data.
 *
 * Folders and missing media/clips are added first so project references become resolvable; the sections of
 * features that keep their own data (see `BackupExtra`) follow the clips.
 * Same-ID media/clips/folders are kept, while projects update only when the backup is newer and has
 * all referenced media. Settings are written only when absent. Cancellation can leave a partial
 * but referentially safe merge that can be resumed by restoring again.
 */
export async function restoreBackup(opened: OpenedBackup, store: BackupStore, opts: RestoreOptions = {}): Promise<RestoreSummary> {
  const { index, source } = opened;
  const { signal, onProgress } = opts;
  const check = () => {
    throwIfAborted(signal);
  };
  const summary: RestoreSummary = {
    projects: { added: 0, updated: 0, kept: 0 },
    media: { added: 0, kept: 0 },
    clips: { added: 0, kept: 0 },
    folders: 0,
    settings: 0,
    extras: [],
    unsupported: 0,
    incomplete: 0,
    dropped: opened.dropped,
  };

  check();
  onProgress?.(0, 'Checking what’s already here…');
  const existingFolders = await store.listFolders();
  const normalized = normalizeFolderScopes(
    index.folders,
    index.projects,
    index.clips.map((entry) => entry.meta),
    existingFolders,
  );
  const metas = new Map(normalized.clips.map((meta) => [meta.id, meta]));
  const clips = index.clips.map((entry) => ({ ...entry, meta: metas.get(entry.meta.id) ?? entry.meta }));
  const folderIds = new Set(existingFolders.map((folder) => folder.id));
  const clipIds = new Set(await store.clipIds());
  const newMedia: BackupIndex['media'] = [];
  for (const m of index.media) {
    if (await store.hasMedia(m.asset.id)) summary.media.kept++;
    else newMedia.push(m);
  }
  const newClips = clips.filter((c) => !clipIds.has(c.meta.id));
  summary.clips.kept = clips.length - newClips.length;
  // Reading the file front to back is the fastest way through it.
  newMedia.sort((a, b) => a.file.offset - b.file.offset);
  newClips.sort((a, b) => a.file.offset - b.file.offset);

  // Only the sections this build has a feature for can be restored; the rest stay in the file.
  const sections = index.extras ?? {};
  const wanted = (store.extras ?? []).flatMap((extra) => (Object.hasOwn(sections, extra.id) ? [{ extra, entry: sections[extra.id] }] : []));
  summary.unsupported = Object.keys(sections).length - wanted.length;

  const total = Math.max(
    1,
    newMedia.reduce((n, m) => n + m.file.size, 0) +
      newClips.reduce((n, c) => n + c.file.size + (c.poster?.size ?? 0), 0) +
      wanted.reduce((n, w) => n + Object.values(w.entry.files).reduce((m, f) => m + f.size, 0), 0),
  );
  let copied = 0;
  const step = (bytes: number, label: string) => {
    copied += bytes;
    onProgress?.(Math.min(0.99, copied / total), label);
  };
  const slice = (r: BlobRef) => source.slice(r.offset, r.offset + r.size, r.type);

  // Folders, then files, then the projects that use them: stopping at any point leaves nothing
  // pointing at a file that isn't there.
  for (const f of normalized.folders) {
    if (folderIds.has(f.id)) continue;
    await store.putFolder(f);
    folderIds.add(f.id);
    summary.folders++;
  }

  for (const m of newMedia) {
    check();
    await store.putMedia(m.asset, slice(m.file));
    summary.media.added++;
    step(m.file.size, 'Restoring videos and photos…');
  }

  for (const c of newClips) {
    check();
    const meta = c.meta.folderId && !folderIds.has(c.meta.folderId) ? { ...c.meta, folderId: null } : c.meta;
    await store.putClip({ meta, blob: slice(c.file), poster: c.poster ? slice(c.poster) : null });
    summary.clips.added++;
    step(c.file.size + (c.poster?.size ?? 0), 'Restoring clips…');
  }

  // The features' own data has nothing to do with projects, so it can go in before them.
  for (const { extra, entry } of wanted) {
    check();
    const done = await extra.restore(
      entry.data,
      { open: (id) => (Object.hasOwn(entry.files, id) ? slice(entry.files[id]) : null) },
      { check, step: (bytes) => step(bytes, `Restoring ${extra.label}…`) },
    );
    summary.extras.push(...done.counts);
    summary.dropped += done.dropped;
  }

  const hasAllMedia = async (p: Project) => {
    for (const id of projectMediaIds(p)) if (!(await store.hasMedia(id))) return false;
    return true;
  };
  onProgress?.(0.99, 'Restoring projects…');
  for (const p of normalized.projects) {
    check();
    const migrated = normalizeProjectMakeup(p);
    const restored = p.folderId && !folderIds.has(p.folderId) ? { ...migrated, folderId: null } : migrated;
    const existing = await store.getProject(restored.id);
    if (!existing) {
      await store.saveProject(restored);
      summary.projects.added++;
      if (!(await hasAllMedia(restored))) summary.incomplete++;
    } else if (restored.updatedAt > existing.updatedAt && (await hasAllMedia(restored))) {
      // A newer copy replaces the older one, but never with one that would be missing its files.
      await store.saveProject(restored);
      summary.projects.updated++;
    } else {
      summary.projects.kept++;
    }
  }

  for (const key of SETTING_KEYS) {
    const value = index.settings[key];
    if (value === undefined || (await store.getSetting(key)) !== null) continue;
    await store.setSetting(key, value);
    summary.settings++;
  }

  onProgress?.(1, 'Done');
  return summary;
}
