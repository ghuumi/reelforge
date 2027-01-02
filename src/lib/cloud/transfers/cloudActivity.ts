import type { CloudConnection } from '../authentication/cloudAccess';
import type { CloudFile } from '../storage/cloudStorage';

const KEY_PREFIX = 'rf-cloud-activity:';
export const CloudReadState = { Read: 'read', Unread: 'unread' } as const;
export type CloudReadState = typeof CloudReadState[keyof typeof CloudReadState];
export type CloudActivityAction = 'downloadedAt' | 'projectCreatedAt';

export interface CloudActivity {
  readState?: CloudReadState;
  downloadedAt?: number;
  projectCreatedAt?: number;
}

/** Source identity deliberately excludes SAS tokens and other connection credentials. */
export function cloudActivityKey(connection: CloudConnection, file: CloudFile): string {
  const library = connection.provider === 'streamstudio-library';
  const url = new URL(library ? connection.serviceAddress : connection.containerUrl);
  return `${KEY_PREFIX}${JSON.stringify([
    connection.provider, url.origin, url.pathname.replace(/\/+$/, ''),
    library ? connection.tenantId : '', file.path, file.size, file.modified,
    ...(library && file.assetVersion !== undefined ? [file.assetVersion] : []),
  ])}`;
}

function legacyLibraryActivityKey(key: string): string | null {
  if (!key.startsWith(KEY_PREFIX)) return null;
  try {
    const identity: unknown = JSON.parse(key.slice(KEY_PREFIX.length));
    if (!Array.isArray(identity) || identity.length !== 8
      || identity[0] !== 'streamstudio-library' || !Number.isInteger(identity[7])) return null;
    return `${KEY_PREFIX}${JSON.stringify(identity.slice(0, 7))}`;
  } catch {
    return null;
  }
}

/** A versionless record can't be tied to one revision: it keeps its badges but never marks a revision read. */
function migrateLegacyLibraryActivity(key: string, saved: string | null): string | null {
  const legacyKey = legacyLibraryActivityKey(key);
  if (legacyKey === null) return saved;
  const legacy = localStorage.getItem(legacyKey);
  if (legacy === null) return saved;
  const migrated = saved ?? JSON.stringify({ ...parseCloudActivity(legacy), readState: CloudReadState.Unread });
  if (saved === null) localStorage.setItem(key, migrated);
  localStorage.removeItem(legacyKey);
  return migrated;
}

function parseCloudActivity(saved: string): CloudActivity {
  const value: unknown = JSON.parse(saved);
  if (typeof value !== 'object' || value === null) throw new Error('Invalid local cloud activity');
  const readState = 'readState' in value ? value.readState : undefined;
  const downloadedAt = 'downloadedAt' in value ? value.downloadedAt : undefined;
  const projectCreatedAt = 'projectCreatedAt' in value ? value.projectCreatedAt : undefined;
  const activity: CloudActivity = {};
  if (readState !== undefined) {
    if (readState !== CloudReadState.Read && readState !== CloudReadState.Unread) throw new Error('Invalid local cloud activity');
    activity.readState = readState;
  }
  if (downloadedAt !== undefined) {
    if (typeof downloadedAt !== 'number' || !Number.isFinite(downloadedAt)) throw new Error('Invalid local cloud activity');
    activity.downloadedAt = downloadedAt;
  }
  if (projectCreatedAt !== undefined) {
    if (typeof projectCreatedAt !== 'number' || !Number.isFinite(projectCreatedAt)) throw new Error('Invalid local cloud activity');
    activity.projectCreatedAt = projectCreatedAt;
  }
  if (activity.readState === undefined && (activity.downloadedAt !== undefined || activity.projectCreatedAt !== undefined)) {
    activity.readState = CloudReadState.Read;
  }
  return activity;
}

export function readCloudActivity(key: string): CloudActivity {
  const saved = migrateLegacyLibraryActivity(key, localStorage.getItem(key));
  return saved === null ? {} : parseCloudActivity(saved);
}

function saveCloudActivity(key: string, activity: CloudActivity): CloudActivity {
  localStorage.setItem(key, JSON.stringify(activity));
  return activity;
}

/** The explicit state for display and filtering; old timestamp-only records are already read. */
export function cloudReadState(activity: CloudActivity | undefined): CloudReadState {
  return activity?.readState
    ?? (activity?.downloadedAt !== undefined || activity?.projectCreatedAt !== undefined ? CloudReadState.Read : CloudReadState.Unread);
}

/** Marks a file read as soon as a project has been accepted, without claiming import completion. */
export function markCloudActivityRead(key: string): CloudActivity {
  const activity = readCloudActivity(key);
  return cloudReadState(activity) === CloudReadState.Read
    ? activity
    : saveCloudActivity(key, { ...activity, readState: CloudReadState.Read });
}

export function recordCloudActivity(key: string, action: CloudActivityAction): CloudActivity {
  const activity = { ...readCloudActivity(key), readState: CloudReadState.Read, [action]: Date.now() };
  return saveCloudActivity(key, activity);
}
