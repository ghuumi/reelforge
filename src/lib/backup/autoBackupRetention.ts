import type { AutoBackupIntervalDays } from './autoBackupSettings';
import { AUTO_BACKUP_DAY_MS } from './autoBackupSettings';
import { bytesToHex } from '../shared/bytes';
import { backupFileName } from './backup';
import { NATIVE_BACKUP_DIRECTORY, NATIVE_STORAGE_ROOT } from '../platform/nativePaths';

/** Full automatic archives are kept to three; the archive that just succeeded is always one of them. */
export const AUTOMATIC_BACKUP_KEEP_COUNT = 3;
export const AUTOMATIC_BACKUP_FILE_PREFIX = 'ReelForge-automatic-backup-';

const MANUAL_BACKUP_FILE_PREFIX = 'ReelForge-backup-';
const AUTOMATIC_BACKUP_FILE = /^ReelForge-automatic-backup-\d{4}-\d{2}-\d{2}-\d{4}(?:-[0-9a-f]{32})?\.rfbackup$/;
const OWNED_AUTOMATIC_BACKUP_FILE = /^ReelForge-automatic-backup-\d{4}-\d{2}-\d{2}-\d{4}-[0-9a-f]{32}\.rfbackup$/;
const OWNED_AUTOMATIC_BACKUP_TEMPORARY_FILE = /^ReelForge-automatic-backup-\d{4}-\d{2}-\d{2}-\d{4}-[0-9a-f]{32}\.rfbackup\.writing$/;
const AUTOMATIC_CLOUD_BLOB_FILE = /^slot-[0-2]\.rfbackup$/;
export const AUTOMATIC_BACKUP_CLOUD_PREFIX = 'reelforge/backups/automatic/';
export const AUTOMATIC_BACKUP_NATIVE_DIRECTORY = NATIVE_BACKUP_DIRECTORY.slice(`${NATIVE_STORAGE_ROOT}/`.length);
/** A process-stopped write is safe to reclaim only after this much inactivity. */
export const AUTOMATIC_BACKUP_TEMP_STALE_AFTER_MS = 60 * 60 * 1000;

export type AutomaticBackupDestination = 'azure' | 'device';

export interface AutomaticBackupArchive {
  path: string;
  modified: number | null;
}

export interface AutomaticBackupRetentionIssue {
  operation: 'ownership' | 'list' | 'delete';
  path?: string;
  message: string;
  code?: string;
}

export interface AutomaticBackupRetentionResult {
  destination: AutomaticBackupDestination;
  protectedPath: string;
  complete: boolean;
  keptPaths: string[];
  deletedPaths: string[];
  issues: AutomaticBackupRetentionIssue[];
}

export interface AutomaticBackupTemporaryCleanupResult {
  destination: 'device';
  complete: boolean;
  deletedPaths: string[];
  issues: AutomaticBackupRetentionIssue[];
}

export interface AutomaticBackupRetentionPlan {
  keptPaths: string[];
  deletePaths: string[];
}

export interface AutomaticBackupRetentionOptions {
  now?: number;
}

export interface AutomaticBackupTemporaryCleanupOptions extends AutomaticBackupRetentionOptions {
  activePaths?: readonly string[];
}

/** Gives scheduled archives an ownership marker while retaining the ordinary backup date convention. */
export function automaticBackupFileName(at = new Date()): string {
  const suffix = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  return backupFileName(true, at)
    .replace(MANUAL_BACKUP_FILE_PREFIX, AUTOMATIC_BACKUP_FILE_PREFIX)
    .replace(/\.rfbackup$/, `-${suffix}.rfbackup`);
}

/**
 * Fixed Azure slots under a durable installation actor give each install a hard
 * rolling bound without requiring List or Delete permission. Block Blob commit is
 * atomic, so an overwrite only replaces the prior slot after the new archive completes.
 */
export function automaticBackupCloudPath(
  at: Date,
  intervalDays: AutoBackupIntervalDays,
  actor: string,
): string {
  const slot = Math.floor(at.getTime() / (intervalDays * AUTO_BACKUP_DAY_MS)) % AUTOMATIC_BACKUP_KEEP_COUNT;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(actor)) throw new Error('Automatic cloud backup needs a durable installation identity.');
  return `${AUTOMATIC_BACKUP_CLOUD_PREFIX}${actor}/slot-${slot}.rfbackup`;
}

export function isAutomaticBackupFileName(name: string): boolean {
  return !name.includes('/') && !name.includes('\\') && AUTOMATIC_BACKUP_FILE.test(name);
}

export function isAutomaticBackupTemporaryFileName(name: string): boolean {
  return !name.includes('/') && !name.includes('\\') && OWNED_AUTOMATIC_BACKUP_TEMPORARY_FILE.test(name);
}

/** Recognizes only paths this app creates for scheduled archives, never ordinary manual backups. */
export function isOwnedAutomaticBackupPath(destination: AutomaticBackupDestination, path: string): boolean {
  if (destination === 'device') {
    const prefix = `${NATIVE_BACKUP_DIRECTORY}/`;
    return path.startsWith(prefix) && OWNED_AUTOMATIC_BACKUP_FILE.test(path.slice(prefix.length));
  }
  return cloudActorScope(path) !== null;
}

export function isOwnedAutomaticBackupTemporaryPath(destination: AutomaticBackupDestination, path: string): boolean {
  if (destination !== 'device') return false;
  const prefix = `${NATIVE_BACKUP_DIRECTORY}/`;
  return path.startsWith(prefix) && OWNED_AUTOMATIC_BACKUP_TEMPORARY_FILE.test(path.slice(prefix.length));
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function namedBackupTime(path: string): number {
  const match = /ReelForge-automatic-backup-(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(?:-[0-9a-f]{32})?\.rfbackup$/.exec(path);
  if (!match) return Number.NEGATIVE_INFINITY;
  return new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
  ).getTime();
}

function modifiedTime(archive: AutomaticBackupArchive): number {
  return archive.modified !== null && Number.isFinite(archive.modified) && archive.modified > 0
    ? archive.modified
    : namedBackupTime(archive.path);
}

function newestFirst(left: AutomaticBackupArchive, right: AutomaticBackupArchive): number {
  const difference = modifiedTime(right) - modifiedTime(left);
  return difference || compareText(left.path, right.path);
}

function oldestFirst(left: AutomaticBackupArchive, right: AutomaticBackupArchive): number {
  const difference = modifiedTime(left) - modifiedTime(right);
  return difference || compareText(left.path, right.path);
}

function cloudActorScope(path: string): string | null {
  if (!path.startsWith(AUTOMATIC_BACKUP_CLOUD_PREFIX)) return null;
  const relative = path.slice(AUTOMATIC_BACKUP_CLOUD_PREFIX.length);
  const separator = relative.indexOf('/');
  if (separator <= 0 || !AUTOMATIC_CLOUD_BLOB_FILE.test(relative.slice(separator + 1))) return null;
  const actor = relative.slice(0, separator);
  return /^[A-Za-z0-9_-]{1,128}$/.test(actor) ? actor : null;
}

/**
 * Keeps the protected archive plus the newest owned archives. The timestamp portion of a name is
 * the fallback for a missing mtime; ties and cleanup order use the path for a stable sequence.
 */
export function planAutomaticBackupRetention(
  destination: AutomaticBackupDestination,
  archives: AutomaticBackupArchive[],
  protectedPath: string,
): AutomaticBackupRetentionPlan {
  if (!isOwnedAutomaticBackupPath(destination, protectedPath)) {
    return { keptPaths: [], deletePaths: [] };
  }
  const protectedActor = destination === 'azure' ? cloudActorScope(protectedPath) : null;

  const unique = new Map<string, AutomaticBackupArchive>();
  for (const archive of archives) {
    if (!isOwnedAutomaticBackupPath(destination, archive.path)
      || (destination === 'azure' && cloudActorScope(archive.path) !== protectedActor)
      || archive.path === protectedPath) continue;
    const current = unique.get(archive.path);
    if (!current || modifiedTime(archive) > modifiedTime(current)) unique.set(archive.path, archive);
  }

  const owned = [...unique.values()].sort(newestFirst);
  const otherKept = owned.slice(0, AUTOMATIC_BACKUP_KEEP_COUNT - 1);
  return {
    keptPaths: [protectedPath, ...otherKept.map(({ path }) => path)],
    deletePaths: owned.slice(AUTOMATIC_BACKUP_KEEP_COUNT - 1).sort(oldestFirst).map(({ path }) => path),
  };
}

/** Selects only owned, sufficiently inactive temporary files; they never count toward completed retention. */
export function planAutomaticBackupTemporaryCleanup(
  destination: AutomaticBackupDestination,
  archives: AutomaticBackupArchive[],
  options: AutomaticBackupTemporaryCleanupOptions = {},
): string[] {
  if (destination !== 'device') return [];
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now)) return [];
  const activePaths = new Set(options.activePaths ?? []);
  const cutoff = now - AUTOMATIC_BACKUP_TEMP_STALE_AFTER_MS;
  const unique = new Map<string, number>();
  for (const archive of archives) {
    if (!isOwnedAutomaticBackupTemporaryPath(destination, archive.path)
      || activePaths.has(archive.path)
      || archive.modified === null
      || !Number.isFinite(archive.modified)
      || archive.modified <= 0) continue;
    const current = unique.get(archive.path);
    if (current === undefined || archive.modified > current) unique.set(archive.path, archive.modified);
  }
  return [...unique]
    .filter(([, modified]) => modified <= cutoff)
    .sort(([leftPath, leftModified], [rightPath, rightModified]) =>
      leftModified - rightModified || compareText(leftPath, rightPath))
    .map(([path]) => path);
}

function describeError(error: unknown): { message: string; code?: string } {
  if (error && typeof error === 'object') {
    const value = error as { message?: unknown; code?: unknown };
    return {
      message: typeof value.message === 'string' && value.message ? value.message : String(error),
      ...(typeof value.code === 'string' ? { code: value.code } : {}),
    };
  }
  return { message: String(error) };
}

interface AutomaticBackupRetentionStore {
  list: () => Promise<AutomaticBackupArchive[]>;
  remove: (path: string) => Promise<void>;
}

/** Best-effort cleanup: list/delete failures are reported, never thrown after a successful archive. */
export async function enforceAutomaticBackupRetention(
  destination: AutomaticBackupDestination,
  protectedPath: string,
  store: AutomaticBackupRetentionStore,
  options: AutomaticBackupRetentionOptions = {},
): Promise<AutomaticBackupRetentionResult> {
  const base = { destination, protectedPath };
  if (!isOwnedAutomaticBackupPath(destination, protectedPath)) {
    return {
      ...base,
      complete: false,
      keptPaths: [],
      deletedPaths: [],
      issues: [{
        operation: 'ownership',
        path: protectedPath,
        message: 'Automatic backup cleanup refused an archive without its automatic ownership marker.',
      }],
    };
  }

  let archives: AutomaticBackupArchive[];
  try {
    archives = await store.list();
  } catch (error) {
    const issue = describeError(error);
    return {
      ...base,
      complete: false,
      keptPaths: [protectedPath],
      deletedPaths: [],
      issues: [{ operation: 'list', ...issue }],
    };
  }

  const plan = planAutomaticBackupRetention(destination, archives, protectedPath);
  const temporaryDeletePaths = planAutomaticBackupTemporaryCleanup(destination, archives, {
    now: options.now,
    activePaths: [`${protectedPath}.writing`],
  });
  const cleanup = await removeAutomaticBackupPaths([...plan.deletePaths, ...temporaryDeletePaths], store.remove);
  return {
    ...base,
    complete: cleanup.issues.length === 0,
    keptPaths: plan.keptPaths,
    ...cleanup,
  };
}

async function removeAutomaticBackupPaths(
  paths: string[],
  remove: (path: string) => Promise<void>,
): Promise<{ deletedPaths: string[]; issues: AutomaticBackupRetentionIssue[] }> {
  const deletedPaths: string[] = [];
  const issues: AutomaticBackupRetentionIssue[] = [];
  for (const path of paths) {
    try {
      await remove(path);
      deletedPaths.push(path);
    } catch (error) {
      issues.push({ operation: 'delete', path, ...describeError(error) });
    }
  }
  return { deletedPaths, issues };
}

/** Reclaims stale interrupted device writes without touching a completed archive. */
export async function cleanupStaleNativeAutomaticBackupTemps(
  options: AutomaticBackupRetentionOptions = {},
): Promise<AutomaticBackupTemporaryCleanupResult> {
  const destination = 'device' as const;
  const directory = NATIVE_BACKUP_DIRECTORY;
  try {
    const { nativeDirectory, nativeRemoveFile } = await import('../platform/native');
    const entries = (await nativeDirectory(directory))
      .filter((entry) => entry.type === 'file' && isAutomaticBackupTemporaryFileName(entry.name))
      .map((entry) => ({ path: `${directory}/${entry.name}`, modified: entry.mtime }));
    const cleanup = await removeAutomaticBackupPaths(
      planAutomaticBackupTemporaryCleanup(destination, entries, options),
      nativeRemoveFile,
    );
    return {
      destination,
      complete: cleanup.issues.length === 0,
      ...cleanup,
    };
  } catch (error) {
    const issue = describeError(error);
    return {
      destination,
      complete: false,
      deletedPaths: [],
      issues: [{ operation: 'list', ...issue }],
    };
  }
}

function failureResult(
  destination: AutomaticBackupDestination,
  protectedPath: string,
  issues: AutomaticBackupRetentionIssue[],
): AutomaticBackupRetentionResult {
  return {
    destination,
    protectedPath,
    complete: false,
    keptPaths: isOwnedAutomaticBackupPath(destination, protectedPath) ? [protectedPath] : [],
    deletedPaths: [],
    issues,
  };
}

/** Prunes only marked archives in this edition's package-scoped Documents directory. */
export async function retainNativeAutomaticBackups(
  fileName: string,
  options: AutomaticBackupRetentionOptions = {},
): Promise<AutomaticBackupRetentionResult> {
  const destination = 'device' as const;
  const directory = NATIVE_BACKUP_DIRECTORY;
  const protectedPath = `${directory}/${fileName}`;
  if (!isOwnedAutomaticBackupPath(destination, protectedPath)) {
    return failureResult(destination, protectedPath, [{
      operation: 'ownership',
      path: protectedPath,
      message: 'Automatic backup cleanup refused a filename without its automatic ownership marker.',
    }]);
  }
  try {
    const { nativeDirectory, nativeRemoveFile } = await import('../platform/native');
    return await enforceAutomaticBackupRetention(destination, protectedPath, {
      list: async () => (await nativeDirectory(directory))
        .filter((entry) => entry.type === 'file' &&
          (isAutomaticBackupFileName(entry.name) || isAutomaticBackupTemporaryFileName(entry.name)))
        .map((entry) => ({ path: `${directory}/${entry.name}`, modified: entry.mtime })),
      remove: nativeRemoveFile,
    }, options);
  } catch (error) {
    return failureResult(destination, protectedPath, [{ operation: 'list', ...describeError(error) }]);
  }
}
