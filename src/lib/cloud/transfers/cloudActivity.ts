import type { CloudConnection } from '../authentication/cloudAccess';
import type { CloudFile } from '../storage/cloudStorage';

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
  return `rf-cloud-activity:${JSON.stringify([
    connection.provider, url.origin, url.pathname.replace(/\/+$/, ''),
    library ? connection.tenantId : '', file.path, file.size, file.modified,
    ...(library && file.assetVersion !== undefined ? [file.assetVersion] : []),
  ])}`;
}

export function readCloudActivity(key: string): CloudActivity {
  const saved = localStorage.getItem(key);
  if (saved === null) return {};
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
