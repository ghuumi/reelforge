/**
 * Offers a backup the first time the Android app opens after it was updated.
 *
 * Android keeps an app's data when a newer build with the same signature is installed over it, so an
 * update normally loses nothing. The reminder is for the times it can go wrong (a different
 * signature, an uninstall, "clear storage") and costs a minute: it asks once per update, only when
 * there is something to lose and no recent backup.
 */
import { BUILD_ID } from '../build';
import { listClipIds, listProjects } from '../db';
import { isNativeApp } from '../shared/util';

/** Local-storage key that remembers the build seen during the previous native launch. */
export const LAST_BUILD_KEY = 'rf-last-build';
/** Local-storage key containing the timestamp of the last successful backup. */
export const LAST_BACKUP_KEY = 'rf-last-backup';
/** Local-storage key containing the timestamp of the last successful scheduled full backup. */
export const LAST_AUTO_BACKUP_KEY = 'rf-last-auto-backup';
/** Local-storage key describing the most recent scheduled archive with missing media. */
export const INCOMPLETE_AUTO_BACKUP_KEY = 'rf-incomplete-auto-backup';
const INCOMPLETE_AUTO_BACKUP_CHANGED_EVENT = 'reelforge:incomplete-auto-backup-changed';
/** Same-page event fired after a successful backup updates the shared timestamp. */
export const BACKUP_CHANGED_EVENT = 'reelforge:backup-changed';
/** A backup this recent is good enough: no need to ask again after an update. */
export const RECENT_BACKUP_MS = 7 * 24 * 60 * 60 * 1000;

/** Pure inputs used to decide whether an app-update backup reminder is appropriate. */
export interface ReminderInput {
  native: boolean;
  /** the build that last ran here, or null if none was noted (a first launch, or a build from before this existed) */
  previousBuild: string | null;
  currentBuild: string;
  lastBackupAt: number | null;
  hasData: boolean;
  now: number;
}

/**
 * Decides whether an update should offer a backup without performing storage I/O.
 *
 * Browser launches and native installs without user data do not qualify, and a backup from the
 * recent window suppresses the prompt. A missing previous build is treated as an older install.
 */
export function shouldRemind(i: ReminderInput): boolean {
  // A phone with nothing on it has nothing to lose; without a noted build, data means an older version ran here.
  if (!i.native || !i.hasData || i.previousBuild === i.currentBuild) return false;
  return i.lastBackupAt === null || i.now - i.lastBackupAt > RECENT_BACKUP_MS;
}

/** Injectable storage and database environment that makes reminder behavior deterministic in tests. */
export interface ReminderEnv {
  /** Whether this launch can use native-app update behavior. */
  native: boolean;
  /** Build identifier that is written as the newly observed launch. */
  build: string;
  /** Injected clock value used for recent-backup and persistence timestamps. */
  now: number;
  /** Reads a preference key, returning `null` when absent or inaccessible. */
  read(key: string): string | null;
  /** Best-effort write of an update-reminder preference. */
  write(key: string, value: string): void;
  /** Resolves true when the local database/library contains anything worth backing up. */
  hasData(): Promise<boolean>;
}

/**
 * Builds the production reminder environment.
 *
 * Local-storage failures become missing values, so blocked preference storage cannot prevent the
 * app from opening. Data presence comes from IndexedDB and counts either projects or saved clips.
 */
const liveEnv = (): ReminderEnv => ({
  native: isNativeApp(),
  build: BUILD_ID,
  now: Date.now(),
  read: (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  write: (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Blocked storage only means the reminder may come back next launch.
    }
  },
  hasData: async () => (await listProjects()).length > 0 || (await listClipIds()).length > 0,
});

let volatileLastBackupAt: number | null = null;
let volatileLastAutoBackupAt: number | null = null;
let volatileIncompleteAutoBackup: IncompleteAutoBackup | null | undefined;

export interface IncompleteAutoBackup {
  at: number;
  missing: number;
}

/** When the last backup was made on this phone, or null if there hasn't been one. */
export function readLastBackup(env?: Pick<ReminderEnv, 'read'>): number | null {
  const n = Number((env ?? liveEnv()).read(LAST_BACKUP_KEY));
  const stored = Number.isFinite(n) && n > 0 ? n : null;
  // If this run cannot persist localStorage, the in-memory success still prevents
  // the automatic scheduler from making the same backup once a minute.
  if (env === undefined && volatileLastBackupAt !== null) {
    return stored === null ? volatileLastBackupAt : Math.max(stored, volatileLastBackupAt);
  }
  return stored;
}

/** When the last scheduled full backup succeeded on this phone, or null if none has. */
export function readLastAutoBackup(env?: Pick<ReminderEnv, 'read'>): number | null {
  const n = Number((env ?? liveEnv()).read(LAST_AUTO_BACKUP_KEY));
  const stored = Number.isFinite(n) && n > 0 ? n : null;
  if (env === undefined && volatileLastAutoBackupAt !== null) {
    if (stored === null || stored > Date.now()) return volatileLastAutoBackupAt;
    return Math.max(stored, volatileLastAutoBackupAt);
  }
  return stored;
}

/** Returns persistent details for the latest incomplete scheduled full backup. */
export function readIncompleteAutoBackup(env?: Pick<ReminderEnv, 'read'>): IncompleteAutoBackup | null {
  const raw = (env ?? liveEnv()).read(INCOMPLETE_AUTO_BACKUP_KEY);
  let stored: IncompleteAutoBackup | null = null;
  if (raw) {
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value === 'object' && value !== null) {
        const candidate = value as Record<string, unknown>;
        if (typeof candidate.at === 'number' && Number.isFinite(candidate.at) && candidate.at > 0 &&
            typeof candidate.missing === 'number' && Number.isFinite(candidate.missing) && candidate.missing > 0) {
          stored = { at: candidate.at, missing: Math.floor(candidate.missing) };
        }
      }
    } catch {
      stored = null;
    }
  }
  if (env === undefined && volatileIncompleteAutoBackup !== undefined) {
    return volatileIncompleteAutoBackup;
  }
  return stored;
}

/** Records the current time as the most recent successful backup, on a best-effort basis. */
export function markBackedUp(env?: Pick<ReminderEnv, 'write' | 'now'>): void {
  const target = env ?? liveEnv();
  target.write(LAST_BACKUP_KEY, String(target.now));
  if (env === undefined) volatileLastBackupAt = target.now;
  answerReminder();
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(BACKUP_CHANGED_EVENT));
  }
}

/**
 * Records an incomplete scheduled archive without treating it as a backup.
 * The status remains visible and the successful-backup timestamps stay unchanged.
 */
export function markAutoBackupIncomplete(
  missing: number,
  env?: Pick<ReminderEnv, 'write' | 'now'>,
): void {
  const target = env ?? liveEnv();
  const count = Math.floor(missing);
  if (!Number.isFinite(missing) || count < 1) throw new TypeError('Missing-file count must be positive.');
  const incomplete = { at: target.now, missing: count };
  if (env) {
    target.write(INCOMPLETE_AUTO_BACKUP_KEY, JSON.stringify(incomplete));
  } else {
    try {
      localStorage.setItem(INCOMPLETE_AUTO_BACKUP_KEY, JSON.stringify(incomplete));
      volatileIncompleteAutoBackup = undefined;
    } catch {
      volatileIncompleteAutoBackup = incomplete;
    }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(INCOMPLETE_AUTO_BACKUP_CHANGED_EVENT));
  }
}

/**
 * Records a successful scheduled full backup and clears any previous incomplete attempt.
 */
export function markAutoBackedUp(
  env?: Pick<ReminderEnv, 'write' | 'now'>,
  missing = 0,
): void {
  if (missing > 0) {
    markAutoBackupIncomplete(missing, env);
    return;
  }
  const target = env ?? liveEnv();
  target.write(LAST_BACKUP_KEY, String(target.now));
  target.write(LAST_AUTO_BACKUP_KEY, String(target.now));
  target.write(INCOMPLETE_AUTO_BACKUP_KEY, '');
  answerReminder();
  if (env === undefined) {
    volatileLastBackupAt = target.now;
    volatileLastAutoBackupAt = target.now;
    volatileIncompleteAutoBackup = null;
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(BACKUP_CHANGED_EVENT));
    window.dispatchEvent(new Event(INCOMPLETE_AUTO_BACKUP_CHANGED_EVENT));
  }
}

let backupRevision = 0;
let incompleteRevision = 0;

export const incompleteAutoBackupRevision = (): number => incompleteRevision;

export function subscribeIncompleteAutoBackup(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const changed = () => { incompleteRevision++; listener(); };
  const stored = (event: StorageEvent) => {
    if (event.key !== INCOMPLETE_AUTO_BACKUP_KEY && event.key !== null) return;
    volatileIncompleteAutoBackup = undefined;
    changed();
  };
  window.addEventListener(INCOMPLETE_AUTO_BACKUP_CHANGED_EVENT, changed);
  window.addEventListener('storage', stored);
  return () => {
    window.removeEventListener(INCOMPLETE_AUTO_BACKUP_CHANGED_EVENT, changed);
    window.removeEventListener('storage', stored);
  };
}

/** Exposes successful-backup changes to settings and the automatic scheduler. */
export function subscribeBackupChanges(listener: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function' ||
    typeof window.removeEventListener !== 'function'
  ) {
    return () => {};
  }
  const changed = () => {
    backupRevision++;
    listener();
  };
  const stored = (event: StorageEvent) => {
    if (event.key !== LAST_BACKUP_KEY && event.key !== LAST_AUTO_BACKUP_KEY) return;
    changed();
  };
  window.addEventListener(BACKUP_CHANGED_EVENT, changed);
  window.addEventListener('storage', stored);
  return () => {
    window.removeEventListener(BACKUP_CHANGED_EVENT, changed);
    window.removeEventListener('storage', stored);
  };
}

export const backupChangeRevision = (): number => backupRevision;

/** Notes this build as the one that ran, and says whether to offer a backup because it's new. */
export async function checkReminder(env: ReminderEnv = liveEnv()): Promise<boolean> {
  if (!env.native) return false;
  const previousBuild = env.read(LAST_BUILD_KEY);
  // Noted right away, so an update asks once however the notice is answered.
  env.write(LAST_BUILD_KEY, env.build);
  if (previousBuild === env.build) return false;
  return shouldRemind({
    native: env.native,
    previousBuild,
    currentBuild: env.build,
    lastBackupAt: readLastBackup(env),
    hasData: await env.hasData(),
    now: env.now,
  });
}

let decided: Promise<boolean> | null = null;

/** The answer for this launch. It is worked out once, so Home mounting again can't ask twice. */
export function reminderForThisLaunch(): Promise<boolean> {
  decided ??= checkReminder().catch(() => false);
  return decided;
}

/** The notice was answered, by dismissing it or by making a backup. */
export function answerReminder(): void {
  decided = Promise.resolve(false);
}
