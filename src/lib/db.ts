/**
 * IndexedDB persistence facade for Reelly?'s projects, source media, derived media caches, and
 * clip library.
 *
 * Records stay local to the browser/app origin. Public helpers serialize complete projects and
 * blobs without sharing database connections outside this module, and the schema upgrade keeps
 * version 1 data readable as version 2 clip stores, version 3 conflict metadata and version 4
 * asset-scoped folders are introduced.
 */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { ClipFolder, ClipMeta, FolderScope, MediaAsset, Project } from '../types';
import { allItems } from './editor/layout';
import {
  LIBRARY_CHANGED_EVENT,
  compareLibraryVersions,
  legacyLibraryVersion,
  libraryRecordKey,
  type LibraryChange,
  type LibraryKind,
  type LibraryVersion,
  type LocalLibraryRecord,
} from './library/librarySnapshot';
import { isNativeApp } from './shared/util';
import { bytesToHex } from './shared/bytes';
import { isFolderScope, normalizeFolderScopes } from './library/folderScopes';

/** Cached timeline thumbnail strip, keyed by the source media ID. */
export interface ThumbRecord {
  id: string;
  /** seconds between thumbnails */
  interval: number;
  blobs: Blob[];
}

/** Cached normalized waveform samples, keyed by the source media ID. */
export interface PeakRecord {
  id: string;
  /** peak values per second */
  rate: number;
  data: Uint8Array;
}

/** Exact object stores and key paths used by the versioned `reelforge` database. */
interface RFSchema extends DBSchema {
  projects: { key: string; value: Project };
  media: { key: string; value: { asset: MediaAsset; blob: Blob } };
  thumbs: { key: string; value: ThumbRecord };
  peaks: { key: string; value: PeakRecord };
  clips: { key: string; value: ClipRecord };
  folders: { key: string; value: ClipFolder };
  libraryChanges: { key: string; value: LibraryChange };
}

/** A complete saved clip: immutable bytes plus editable library metadata and optional video poster. */
export interface ClipRecord {
  meta: ClipMeta;
  blob: Blob;
  /** a JPEG frame for video clips */
  poster: Blob | null;
}

/** Shared lazy-open promise, preventing concurrent callers from opening duplicate connections. */
let dbp: Promise<IDBPDatabase<RFSchema>> | null = null;
const LIBRARY_REVISION_KEY = 'rf-library-revision';
const LIBRARY_CLOCK_KEY = 'rf-library-clock';
const LIBRARY_ACTOR_KEY = 'rf-library-actor';
const AUTO_BACKUP_ACTOR_KEY = 'rf-auto-backup-actor';
let memoryClock = 0;
let memoryActor = '';

function actor(): string {
  if (memoryActor) return memoryActor;
  try {
    const saved = localStorage.getItem(LIBRARY_ACTOR_KEY);
    if (saved) {
      memoryActor = saved;
      return saved;
    }
    const next = crypto.randomUUID();
    localStorage.setItem(LIBRARY_ACTOR_KEY, next);
    memoryActor = next;
  } catch {
    memoryActor = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
  return memoryActor;
}

export function currentLibraryActor(): string {
  return actor();
}

/**
 * Returns a dedicated cloud-backup identity only when localStorage proves it can survive a
 * reload. Keeping it separate prevents actor()'s synchronous library fallback from racing its
 * initialization; Web Locks serialize first creation across same-origin tabs.
 */
export async function currentDurableBackupActor(): Promise<string | null> {
  try {
    const saved = localStorage.getItem(AUTO_BACKUP_ACTOR_KEY);
    if (saved) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(saved)) return null;
      return saved;
    }

    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks || typeof locks.request !== 'function') return null;
    return await locks.request('reelforge-auto-backup-actor-identity', async () => {
      const current = localStorage.getItem(AUTO_BACKUP_ACTOR_KEY);
      if (current) {
        return /^[A-Za-z0-9_-]{1,128}$/.test(current) ? current : null;
      }
      const candidate = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
      localStorage.setItem(AUTO_BACKUP_ACTOR_KEY, candidate);
      if (localStorage.getItem(AUTO_BACKUP_ACTOR_KEY) !== candidate) return null;
      return candidate;
    });
  } catch {
    return null;
  }
}

function observeLibraryVersion(version: LibraryVersion): void {
  memoryClock = Math.max(memoryClock, version.clock);
  try {
    const saved = Number(localStorage.getItem(LIBRARY_CLOCK_KEY) ?? '0');
    localStorage.setItem(LIBRARY_CLOCK_KEY, String(Math.max(Number.isSafeInteger(saved) ? saved : 0, memoryClock)));
  } catch {
    // A process-local logical clock still keeps multiple writes in this install ordered.
  }
}

function nextLibraryVersion(): LibraryVersion {
  let saved = 0;
  try {
    const raw = Number(localStorage.getItem(LIBRARY_CLOCK_KEY) ?? '0');
    saved = Number.isSafeInteger(raw) ? raw : 0;
  } catch {
    // Use the process-local clock when browser storage is unavailable.
  }
  const version = { clock: Math.max(Date.now() * 1000, memoryClock, saved) + 1, actor: actor() };
  observeLibraryVersion(version);
  return version;
}

function changeOf(kind: LibraryKind, id: string, deleted: boolean, version = nextLibraryVersion()): LibraryChange {
  return { key: libraryRecordKey(kind, id), kind, id, version, deleted };
}

const legacyVersionOf = (kind: LibraryKind, value: Project | ClipRecord | ClipFolder | { asset: MediaAsset; blob: Blob }): LibraryVersion => {
  if (kind === 'project') return legacyLibraryVersion((value as Project).updatedAt);
  if (kind === 'clip') return legacyLibraryVersion((value as ClipRecord).meta.createdAt);
  if (kind === 'media') return legacyLibraryVersion((value as { asset: MediaAsset }).asset.createdAt);
  return legacyLibraryVersion((value as ClipFolder).createdAt);
};

/** Marks durable library changes so the native recovery mirror can avoid rewriting unchanged media. */
export function markLibraryChanged(): void {
  if (!isNativeApp()) return;
  try {
    const current = Number.parseInt(localStorage.getItem(LIBRARY_REVISION_KEY) ?? '0', 10);
    localStorage.setItem(LIBRARY_REVISION_KEY, String(Number.isFinite(current) ? current + 1 : 1));
  } catch {
    // Browser storage is optional; startup still refreshes the native mirror when it cannot compare revisions.
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(LIBRARY_CHANGED_EVENT));
  }
}

/** Current in-app library revision, or null when local comparison storage is unavailable. */
export function libraryRevision(): string | null {
  try {
    return localStorage.getItem(LIBRARY_REVISION_KEY);
  } catch {
    return null;
  }
}

/**
 * Opens the local `reelforge` database once and applies in-order schema upgrades.
 *
 * Version 1 establishes projects, media, thumbnails, and waveforms; version 2 adds clip and folder
 * stores; version 3 adds per-record recovery versions/tombstones; version 4 scopes existing folder
 * records to the asset types that reference them. Callers receive the same promise
 * connection. IndexedDB/open errors reject and are left for the caller or backup UI to present.
 */
export function db(): Promise<IDBPDatabase<RFSchema>> {
  dbp ??= openDB<RFSchema>('reelforge', 4, {
    upgrade(d, oldVersion) {
      if (oldVersion < 1) {
        d.createObjectStore('projects', { keyPath: 'id' });
        d.createObjectStore('media');
        d.createObjectStore('thumbs', { keyPath: 'id' });
        d.createObjectStore('peaks', { keyPath: 'id' });
      }
      if (oldVersion < 2) {
        d.createObjectStore('clips', { keyPath: 'meta.id' });
        d.createObjectStore('folders', { keyPath: 'id' });
      }
      if (oldVersion < 3) d.createObjectStore('libraryChanges', { keyPath: 'key' });
    },
  }).then(async (database) => {
    await migrateFolderScopes(database);
    return database;
  });
  return dbp;
}

/** Adds independent folder scopes while preserving every currently used legacy reference. */
async function migrateFolderScopes(d: IDBPDatabase<RFSchema>): Promise<void> {
  const tx = d.transaction(['projects', 'clips', 'folders', 'libraryChanges'], 'readwrite');
  const projectsStore = tx.objectStore('projects');
  const clipsStore = tx.objectStore('clips');
  const foldersStore = tx.objectStore('folders');
  const changes = tx.objectStore('libraryChanges');
  const folders = await foldersStore.getAll();
  if (folders.every((folder) => isFolderScope(folder.scope))) {
    await tx.done;
    return;
  }
  const projects = await projectsStore.getAll();
  const clipMetas: ClipMeta[] = [];
  let clipCursor = await clipsStore.openCursor();
  while (clipCursor) {
    clipMetas.push(clipCursor.value.meta);
    clipCursor = await clipCursor.continue();
  }
  const next = normalizeFolderScopes(folders, projects, clipMetas);
  let changed = next.folders.length !== folders.length;
  const oldFolders = new Map(folders.map((folder) => [folder.id, folder]));
  for (const folder of next.folders) {
    const previous = oldFolders.get(folder.id);
    if (previous && previous.scope === folder.scope && previous.name === folder.name && previous.createdAt === folder.createdAt) continue;
    await foldersStore.put(folder);
    await changes.put(changeOf('folder', folder.id, false));
    changed = true;
  }

  const projectsById = new Map(projects.map((project) => [project.id, project]));
  for (const project of next.projects) {
    const previous = projectsById.get(project.id);
    if (previous && previous.folderId !== project.folderId) {
      await projectsStore.put(project);
      await changes.put(changeOf('project', project.id, false));
      changed = true;
    }
  }
  const clipsById = new Map(clipMetas.map((meta) => [meta.id, meta]));
  for (const meta of next.clips) {
    const previous = clipsById.get(meta.id);
    if (previous && previous.folderId !== meta.folderId) {
      const record = await clipsStore.get(meta.id);
      if (!record) continue;
      await clipsStore.put({ ...record, meta });
      await changes.put(changeOf('clip', meta.id, false));
      changed = true;
    }
  }
  await tx.done;
  if (changed) markLibraryChanged();
}

function checkFolderScope(folder: ClipFolder | undefined, id: string | null | undefined, scope: FolderScope): void {
  if (id == null) return;
  if (!folder || folder.scope !== scope) throw new Error(`Folder "${id}" does not belong to the ${scope} asset type`);
}

/** Lists complete saved project documents, ordered by descending update time. */
export async function listProjects(): Promise<Project[]> {
  const all = await (await db()).getAll('projects');
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Reads a project by stable ID; missing records resolve to `undefined`. */
export async function getProject(id: string): Promise<Project | undefined> {
  return (await db()).get('projects', id);
}

/** Reads a project and its recovery version atomically for editor optimistic concurrency. */
export async function getProjectSnapshot(id: string): Promise<{ project: Project; version: LibraryVersion } | undefined> {
  const d = await db();
  const tx = d.transaction(['projects', 'libraryChanges'], 'readonly');
  const [project, change] = await Promise.all([
    tx.objectStore('projects').get(id),
    tx.objectStore('libraryChanges').get(libraryRecordKey('project', id)),
  ]);
  await tx.done;
  return project
    ? { project, version: change?.version ?? legacyLibraryVersion(project.updatedAt) }
    : undefined;
}

/** Inserts or replaces a complete project document using its `id` key path. */
export async function saveProject(p: Project): Promise<void> {
  await writeProject(p);
}

/** Replaces a project only if its durable version still matches the editor's snapshot. */
export async function saveProjectIfVersion(p: Project, expectedVersion: LibraryVersion): Promise<LibraryVersion> {
  return writeProject(p, expectedVersion);
}

class ProjectSaveConflictError extends Error {
  constructor(readonly deleted: boolean) {
    super(deleted ? 'Project was deleted in another context' : 'Project changed in another context');
    this.name = 'ProjectSaveConflictError';
  }
}

export { ProjectSaveConflictError };

async function writeProject(p: Project, expectedVersion?: LibraryVersion): Promise<LibraryVersion> {
  const d = await db();
  const tx = d.transaction(['projects', 'folders', 'libraryChanges'], 'readwrite');
  const projectStore = tx.objectStore('projects');
  const changes = tx.objectStore('libraryChanges');
  if (p.folderId != null) checkFolderScope(await tx.objectStore('folders').get(p.folderId), p.folderId, 'project');
  if (expectedVersion) {
    const key = libraryRecordKey('project', p.id);
    const [existing, change] = await Promise.all([projectStore.get(p.id), changes.get(key)]);
    const currentVersion = change?.version ?? (existing ? legacyLibraryVersion(existing.updatedAt) : null);
    if (!currentVersion || compareLibraryVersions(currentVersion, expectedVersion) !== 0) {
      await tx.done;
      throw new ProjectSaveConflictError(!!change?.deleted);
    }
  }
  const change = changeOf('project', p.id, false);
  await projectStore.put(p);
  await changes.put(change);
  await tx.done;
  markLibraryChanged();
  return change.version;
}

/**
 * Deletes a project and then garbage-collects unreferenced source-media records and their caches.
 * Errors from either transaction reject to the caller.
 */
export async function deleteProject(id: string): Promise<void> {
  const d = await db();
  const tx = d.transaction(['projects', 'libraryChanges'], 'readwrite');
  await tx.objectStore('projects').delete(id);
  await tx.objectStore('libraryChanges').put(changeOf('project', id, true));
  await tx.done;
  markLibraryChanged();
  await gcMedia();
}

/** Stores source bytes with a metadata snapshot under `asset.id`. */
export async function putMedia(asset: MediaAsset, blob: Blob): Promise<void> {
  const d = await db();
  const tx = d.transaction(['media', 'libraryChanges'], 'readwrite');
  await tx.objectStore('media').put({ asset, blob }, asset.id);
  await tx.objectStore('libraryChanges').put(changeOf('media', asset.id, false));
  await tx.done;
  markLibraryChanged();
}

/** Reads source metadata and its blob, or `undefined` if the ID is no longer stored. */
export async function getMedia(id: string): Promise<{ asset: MediaAsset; blob: Blob } | undefined> {
  return (await db()).get('media', id);
}

/** Checks media existence without transferring the source blob from IndexedDB. */
export async function hasMedia(id: string): Promise<boolean> {
  return (await (await db()).getKey('media', id)) !== undefined;
}

/** Reads a previously generated thumbnail strip, if available. */
export async function getThumbs(id: string): Promise<ThumbRecord | undefined> {
  return (await db()).get('thumbs', id);
}

/** Inserts or replaces the cached thumbnail strip for a media ID. */
export async function putThumbs(rec: ThumbRecord): Promise<void> {
  await (await db()).put('thumbs', rec);
}

/** Reads cached normalized waveform data, if available. */
export async function getPeaks(id: string): Promise<PeakRecord | undefined> {
  return (await db()).get('peaks', id);
}

/** Inserts or replaces the cached waveform for a media ID. */
export async function putPeaks(rec: PeakRecord): Promise<void> {
  await (await db()).put('peaks', rec);
}

// ---------------------------------------------------------------------------
// Clip library

/** Every clip's details, without loading the files. */
/**
 * Reads every clip's editable metadata and poster by cursor.
 *
 * Clip blobs are intentionally omitted to keep library listing responsive and memory-bounded.
 */
export async function listClips(): Promise<{ meta: ClipMeta; poster: Blob | null }[]> {
  const d = await db();
  const out: { meta: ClipMeta; poster: Blob | null }[] = [];
  let cur = await d.transaction('clips').store.openCursor();
  while (cur) {
    out.push({ meta: cur.value.meta, poster: cur.value.poster });
    cur = await cur.continue();
  }
  return out;
}

/** The id of every clip in the library, without loading the files. */
export async function listClipIds(): Promise<string[]> {
  return (await db()).getAllKeys('clips');
}

/** Reads a complete clip record, including its potentially large source blob. */
export async function getClip(id: string): Promise<ClipRecord | undefined> {
  return (await db()).get('clips', id);
}

/** Inserts or replaces a complete clip record, keyed by `meta.id`. */
export async function putClip(rec: ClipRecord): Promise<void> {
  const d = await db();
  const tx = d.transaction(['clips', 'folders', 'libraryChanges'], 'readwrite');
  if (rec.meta.folderId != null) {
    checkFolderScope(await tx.objectStore('folders').get(rec.meta.folderId), rec.meta.folderId, rec.meta.kind);
  }
  await tx.objectStore('clips').put(rec);
  await tx.objectStore('libraryChanges').put(changeOf('clip', rec.meta.id, false));
  await tx.done;
  markLibraryChanged();
}

/**
 * Atomically patches one clip's metadata while preserving its blobs.
 * The stored ID is forced to match `id`, and a missing record is a no-op.
 */
export async function updateClipMeta(id: string, patch: Partial<ClipMeta>): Promise<void> {
  const d = await db();
  const tx = d.transaction(['clips', 'folders', 'libraryChanges'], 'readwrite');
  const clips = tx.objectStore('clips');
  const rec = await clips.get(id);
  if (rec) {
    const meta = { ...rec.meta, ...patch, id };
    if (meta.folderId != null) checkFolderScope(await tx.objectStore('folders').get(meta.folderId), meta.folderId, meta.kind);
    await clips.put({ ...rec, meta });
    await tx.objectStore('libraryChanges').put(changeOf('clip', id, false));
  }
  await tx.done;
  if (rec) markLibraryChanged();
}

/** Deletes a saved clip record without affecting source media used by projects. */
export async function deleteClip(id: string): Promise<void> {
  const d = await db();
  const tx = d.transaction(['clips', 'libraryChanges'], 'readwrite');
  await tx.objectStore('clips').delete(id);
  await tx.objectStore('libraryChanges').put(changeOf('clip', id, true));
  await tx.done;
  markLibraryChanged();
}

/** Lists folders in locale-aware ascending name order, optionally restricted to one asset type. */
export async function listFolders(scope?: FolderScope): Promise<ClipFolder[]> {
  const d = await db();
  await migrateFolderScopes(d);
  const all = await d.getAll('folders');
  return all
    .filter((folder) => !scope || folder.scope === scope)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Inserts or replaces a clip folder, keyed by its ID. */
export async function putFolder(f: ClipFolder): Promise<void> {
  if (!isFolderScope(f.scope)) throw new TypeError('A folder must belong to one asset type');
  const d = await db();
  const tx = d.transaction(['folders', 'libraryChanges'], 'readwrite');
  await tx.objectStore('folders').put(f);
  await tx.objectStore('libraryChanges').put(changeOf('folder', f.id, false));
  await tx.done;
  markLibraryChanged();
}

/** Deletes one scoped folder and unfills only records from that asset type. */
export async function deleteFolder(id: string): Promise<void> {
  const d = await db();
  const tx = d.transaction(['folders', 'projects', 'clips', 'libraryChanges'], 'readwrite');
  const folders = tx.objectStore('folders');
  const folder = await folders.get(id);
  if (!folder || !isFolderScope(folder.scope)) {
    await tx.done;
    throw new Error('This folder no longer exists');
  }
  await folders.delete(id);
  await tx.objectStore('libraryChanges').put(changeOf('folder', id, true));
  if (folder.scope === 'project') {
    let project = await tx.objectStore('projects').openCursor();
    while (project) {
      if (project.value.folderId === id) {
        const next = { ...project.value, folderId: null };
        await project.update(next);
        await tx.objectStore('libraryChanges').put(changeOf('project', next.id, false));
      }
      project = await project.continue();
    }
  }
  let cur = await tx.objectStore('clips').openCursor();
  while (cur) {
    if (cur.value.meta.folderId === id && cur.value.meta.kind === folder.scope) {
      await cur.update({ ...cur.value, meta: { ...cur.value.meta, folderId: null } });
      await tx.objectStore('libraryChanges').put(changeOf('clip', cur.value.meta.id, false));
    }
    cur = await cur.continue();
  }
  await tx.done;
  markLibraryChanged();
}

/**
 * Collects every media ID referenced anywhere in a project's tracks.
 * A set de-duplicates repeated uses without depending on track kind.
 */
export function projectMediaIds(p: Project): string[] {
  const ids = new Set<string>();
  if (p.watermark?.mediaId) ids.add(p.watermark.mediaId);
  for (const it of allItems(p)) if ('mediaId' in it) ids.add(it.mediaId);
  return [...ids];
}

/** Removes media that no saved project references. */
export async function gcMedia(keep: string[] = []): Promise<void> {
  const d = await db();
  const projects = await d.getAll('projects');
  const used = new Set<string>(keep);
  for (const p of projects) for (const id of projectMediaIds(p)) used.add(id);
  const keys = await d.getAllKeys('media');
  const tx = d.transaction(['media', 'thumbs', 'peaks', 'libraryChanges'], 'readwrite');
  let changed = false;
  for (const k of keys) {
    if (used.has(k)) continue;
    await tx.objectStore('media').delete(k);
    await tx.objectStore('thumbs').delete(k);
    await tx.objectStore('peaks').delete(k);
    await tx.objectStore('libraryChanges').put(changeOf('media', k, true));
    changed = true;
  }
  await tx.done;
  if (changed) markLibraryChanged();
}

/** Materializes every active record and deletion tombstone needed by the native recovery mirror. */
export async function listLocalLibraryRecords(): Promise<LocalLibraryRecord[]> {
  const d = await db();
  await migrateFolderScopes(d);
  const changes = new Map((await d.getAll('libraryChanges')).map((change) => [change.key, change]));
  const active = new Set<string>();
  const out: LocalLibraryRecord[] = [];

  for (const value of await d.getAll('projects')) {
    const key = libraryRecordKey('project', value.id);
    const version = changes.get(key)?.version ?? legacyVersionOf('project', value);
    active.add(key);
    out.push({ kind: 'project', id: value.id, version, deleted: false, value });
  }
  for (const value of await d.getAll('folders')) {
    const key = libraryRecordKey('folder', value.id);
    const version = changes.get(key)?.version ?? legacyVersionOf('folder', value);
    active.add(key);
    out.push({ kind: 'folder', id: value.id, version, deleted: false, value });
  }
  for (const recordId of await d.getAllKeys('media')) {
    const value = await d.get('media', recordId);
    if (!value) continue;
    const key = libraryRecordKey('media', recordId);
    const version = changes.get(key)?.version ?? legacyVersionOf('media', value);
    active.add(key);
    out.push({ kind: 'media', id: recordId, version, deleted: false, value: value.asset, blob: value.blob });
  }
  for (const value of await d.getAll('clips')) {
    const key = libraryRecordKey('clip', value.meta.id);
    const version = changes.get(key)?.version ?? legacyVersionOf('clip', value);
    active.add(key);
    out.push({ kind: 'clip', id: value.meta.id, version, deleted: false, value: value.meta, blob: value.blob, poster: value.poster });
  }
  for (const change of changes.values()) {
    if (change.deleted && !active.has(change.key)) {
      out.push({ kind: change.kind, id: change.id, version: change.version, deleted: true });
    }
  }
  return out;
}

/**
 * Applies one recovery record only when its logical version is newer than the active IndexedDB record/tombstone.
 * `onlyIfAbsent` makes the existence check and insert atomic for untrusted recovery snapshots.
 * The value write and imported version are one transaction, so a crash cannot replay an old body with a new head.
 */
export async function mergeLocalLibraryRecord(
  record: LocalLibraryRecord,
  options: { onlyIfAbsent?: boolean } = {},
): Promise<'added' | 'updated' | 'deleted' | 'kept'> {
  const d = await db();
  const tx = d.transaction(['projects', 'media', 'thumbs', 'peaks', 'clips', 'folders', 'libraryChanges'], 'readwrite');
  const key = libraryRecordKey(record.kind, record.id);
  const priorChange = await tx.objectStore('libraryChanges').get(key);
  let existing: Project | ClipRecord | ClipFolder | { asset: MediaAsset; blob: Blob } | undefined;
  switch (record.kind) {
    case 'project':
      existing = await tx.objectStore('projects').get(record.id);
      break;
    case 'folder':
      existing = await tx.objectStore('folders').get(record.id);
      break;
    case 'media':
      existing = await tx.objectStore('media').get(record.id);
      break;
    case 'clip':
      existing = await tx.objectStore('clips').get(record.id);
      break;
  }
  const priorVersion = priorChange?.version ?? (existing ? legacyVersionOf(record.kind, existing) : null);
  if ((options.onlyIfAbsent && (record.deleted || priorVersion)) || (priorVersion && compareLibraryVersions(record.version, priorVersion) <= 0)) {
    await tx.done;
    return 'kept';
  }

  switch (record.kind) {
    case 'project':
      if (record.deleted) await tx.objectStore('projects').delete(record.id);
      else await tx.objectStore('projects').put(record.value);
      break;
    case 'folder':
      if (record.deleted) await tx.objectStore('folders').delete(record.id);
      else await tx.objectStore('folders').put(record.value);
      break;
    case 'media':
      if (record.deleted) {
        await tx.objectStore('media').delete(record.id);
        await tx.objectStore('thumbs').delete(record.id);
        await tx.objectStore('peaks').delete(record.id);
      } else {
        await tx.objectStore('media').put({ asset: record.value, blob: record.blob }, record.id);
      }
      break;
    case 'clip':
      if (record.deleted) await tx.objectStore('clips').delete(record.id);
      else await tx.objectStore('clips').put({ meta: record.value, blob: record.blob, poster: record.poster });
      break;
  }
  await tx.objectStore('libraryChanges').put(changeOf(record.kind, record.id, record.deleted, record.version));
  await tx.done;
  observeLibraryVersion(record.version);
  markLibraryChanged();
  return record.deleted ? 'deleted' : existing ? 'updated' : 'added';
}

/**
 * Requests origin storage quota information and persistence status from the browser.
 *
 * Unsupported or denied StorageManager APIs resolve to zeros/false instead of failing the app.
 * Values are estimates supplied by the browser, not a sum of IndexedDB records.
 */
export async function storageInfo(): Promise<{ usage: number; quota: number; persisted: boolean }> {
  try {
    const est = await navigator.storage?.estimate?.();
    const persisted = (await navigator.storage?.persisted?.()) ?? false;
    return { usage: est?.usage ?? 0, quota: est?.quota ?? 0, persisted };
  } catch {
    return { usage: 0, quota: 0, persisted: false };
  }
}

/**
 * Best-effort request for persistent storage protection on browsers that support it.
 * User-agent denial and unsupported APIs are intentionally swallowed.
 */
export async function requestPersistence(): Promise<void> {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch {
    /* not supported */
  }
}
