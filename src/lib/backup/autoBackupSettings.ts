/** Device-local preferences for automatic portable backups. */
import type { AzureBlobConnection } from '../cloud/storage/cloudStorage';

export const AUTO_BACKUP_SETTINGS_KEY = 'rf-auto-backup';
export const AUTO_BACKUP_CHANGED_EVENT = 'reelforge:auto-backup-changed';
export const AUTO_BACKUP_DAY_MS = 24 * 60 * 60 * 1000;
export const AUTO_BACKUP_INTERVALS = [1, 3, 7, 14, 30] as const;

export type AutoBackupIntervalDays = typeof AUTO_BACKUP_INTERVALS[number];
export type AutoBackupDestination = 'device' | 'cloud';

export interface AutoBackupCloudTarget {
  /** Canonical Azure host including any non-default port. */
  host: string;
  /** Valid Azure container name, without URL parameters. */
  container: string;
}

export interface AutoBackupSettings {
  enabled: boolean;
  intervalDays: AutoBackupIntervalDays;
  destination: AutoBackupDestination;
  /** Approved Azure destination only; never a URL or credential. */
  cloudTarget?: AutoBackupCloudTarget;
}

export const DEFAULT_AUTO_BACKUP_SETTINGS: Readonly<AutoBackupSettings> = {
  enabled: false,
  intervalDays: 7,
  destination: 'device',
};

let revision = 0;

const isInterval = (value: unknown): value is AutoBackupIntervalDays =>
  typeof value === 'number' && (AUTO_BACKUP_INTERVALS as readonly number[]).includes(value);

const AZURE_BLOB_SUFFIXES = [
  '.blob.core.windows.net',
  '.blob.core.usgovcloudapi.net',
  '.blob.core.chinacloudapi.cn',
  '.blob.core.cloudapi.de',
];

function validCloudTarget(value: unknown): value is AutoBackupCloudTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const target = value as Record<string, unknown>;
  if (typeof target.host !== 'string' || typeof target.container !== 'string' ||
      !(['$root', '$web', '$logs', '$blobchangefeed'].includes(target.container) ||
        /^(?=.{3,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/.test(target.container))) return false;
  try {
    const url = new URL(`https://${target.host}/`);
    return url.host === target.host && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash &&
      AZURE_BLOB_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix));
  } catch {
    return false;
  }
}

/** Extracts a credential-free destination identity, including the Azure cloud endpoint. */
export function autoBackupCloudTarget(connection: AzureBlobConnection | null): AutoBackupCloudTarget | null {
  if (!connection) return null;
  try {
    const url = new URL(connection.containerUrl);
    const suffix = AZURE_BLOB_SUFFIXES.find((value) => url.hostname.toLowerCase().endsWith(value));
    const parts = url.pathname.split('/').filter(Boolean);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || !suffix ||
        parts.length !== 1 || url.hostname.toLowerCase().slice(0, -suffix.length) !== connection.account) return null;
    const container = decodeURIComponent(parts[0]);
    if (container !== connection.container) return null;
    const target = { host: url.host.toLowerCase(), container };
    if (!validCloudTarget(target)) return null;
    return target;
  } catch {
    return null;
  }
}

/** A schedule is authorized only for the target explicitly approved in its settings. */
export function isAutoBackupCloudApproved(
  settings: AutoBackupSettings,
  connection: AzureBlobConnection | null,
): boolean {
  const target = autoBackupCloudTarget(connection);
  return !!target && !!settings.cloudTarget && validCloudTarget(settings.cloudTarget) &&
    settings.cloudTarget.host === target.host && settings.cloudTarget.container === target.container;
}

/** Validates persisted or restored-looking values before they can schedule work. */
export function parseAutoBackupSettings(raw: string | null): AutoBackupSettings | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const stored = value as Record<string, unknown>;
    if (
      stored.version !== 1 ||
      typeof stored.enabled !== 'boolean' ||
      !isInterval(stored.intervalDays) ||
      (stored.destination !== 'device' && stored.destination !== 'cloud') ||
      (stored.cloudTarget !== undefined && !validCloudTarget(stored.cloudTarget))
    ) {
      return null;
    }
    return {
      enabled: stored.enabled,
      intervalDays: stored.intervalDays,
      destination: stored.destination,
      ...(validCloudTarget(stored.cloudTarget) ? { cloudTarget: { host: stored.cloudTarget.host, container: stored.cloudTarget.container } } : {}),
    };
  } catch {
    return null;
  }
}

/** Reads the current preference, treating blocked or corrupt storage as automatic backups being off. */
export function readAutoBackupSettings(): AutoBackupSettings {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_AUTO_BACKUP_SETTINGS };
    return parseAutoBackupSettings(localStorage.getItem(AUTO_BACKUP_SETTINGS_KEY)) ?? { ...DEFAULT_AUTO_BACKUP_SETTINGS };
  } catch {
    return { ...DEFAULT_AUTO_BACKUP_SETTINGS };
  }
}

function notifyChanged(): void {
  revision++;
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(AUTO_BACKUP_CHANGED_EVENT));
  }
}

/** Persists a complete validated schedule and notifies this page's scheduler and settings. */
export function saveAutoBackupSettings(settings: AutoBackupSettings): void {
  if (settings.cloudTarget !== undefined && !validCloudTarget(settings.cloudTarget)) {
    throw new TypeError('Invalid automatic backup cloud target.');
  }
  const raw = JSON.stringify({
    version: 1,
    enabled: settings.enabled,
    intervalDays: settings.intervalDays,
    destination: settings.destination,
    ...(settings.cloudTarget ? { cloudTarget: { host: settings.cloudTarget.host, container: settings.cloudTarget.container } } : {}),
  });
  if (!parseAutoBackupSettings(raw)) throw new TypeError('Invalid automatic backup settings.');
  if (typeof localStorage === 'undefined') throw new Error('Site storage is unavailable.');
  localStorage.setItem(AUTO_BACKUP_SETTINGS_KEY, raw);
  notifyChanged();
}

/** Stable React subscription snapshot for setting changes in this or another tab. */
export const autoBackupSettingsRevision = (): number => revision;

function isLocalStorageEvent(event: StorageEvent): boolean {
  if (!event.storageArea) return true;
  try {
    return event.storageArea === window.localStorage;
  } catch {
    try {
      return event.storageArea !== window.sessionStorage;
    } catch {
      return true;
    }
  }
}

/** Subscribes to schedule changes made here and through browser storage events. */
export function subscribeAutoBackupSettings(listener: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function' ||
    typeof window.removeEventListener !== 'function'
  ) {
    return () => {};
  }
  const changed = (event: StorageEvent) => {
    if (event.key !== AUTO_BACKUP_SETTINGS_KEY && event.key !== null) return;
    if (!isLocalStorageEvent(event)) return;
    revision++;
    listener();
  };
  window.addEventListener(AUTO_BACKUP_CHANGED_EVENT, listener);
  window.addEventListener('storage', changed);
  return () => {
    window.removeEventListener(AUTO_BACKUP_CHANGED_EVENT, listener);
    window.removeEventListener('storage', changed);
  };
}

/** Whether the elapsed interval has made an enabled schedule ready to run. */
export function autoBackupDue(
  settings: AutoBackupSettings,
  lastBackupAt: number | null,
  now: number,
): boolean {
  if (!settings.enabled) return false;
  if (lastBackupAt === null) return true;
  if (lastBackupAt > now) return true;
  return now - lastBackupAt >= settings.intervalDays * AUTO_BACKUP_DAY_MS;
}

/** User-facing cadence text shared by settings summaries and controls. */
export function autoBackupIntervalLabel(intervalDays: AutoBackupIntervalDays): string {
  if (intervalDays === 1) return 'Every day';
  return `Every ${intervalDays} days`;
}

