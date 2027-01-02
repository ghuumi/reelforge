/** Shared catalog access for the explorer; backup uploads deliberately keep their direct Azure path. */
import {
  canListCloudFiles, downloadAzureBlob, listAzureBlobs, notifyCloudConnectionChanged, readCloudConnection,
  restoreCloudConnection, signedBlobUrl, type AzureBlobConnection, type DownloadOptions, type ListOptions,
} from '../storage/cloudStorage';
import {
  downloadLibraryFile, listLibrary, readLibraryConnection, restoreLibraryConnection, signedLibraryUrl, type LibraryConnection,
} from '../storage/cloudLibrary';
import { CLOUD_BROWSE_SOURCE_KEY } from './connectionSettings';

export type CloudConnection = AzureBlobConnection | LibraryConnection;
export type CloudBrowseSource = 'direct' | 'library';
export { CLOUD_BROWSE_SOURCE_KEY } from './connectionSettings';
let selectedSource: CloudBrowseSource | null = null;

export function readCloudBrowseSource(): CloudBrowseSource | null {
  if (selectedSource) return selectedSource;
  try {
    const saved = localStorage.getItem(CLOUD_BROWSE_SOURCE_KEY);
    return saved === 'direct' || saved === 'library' ? saved : null;
  } catch {
    return null;
  }
}

export function selectCloudBrowseSource(source: CloudBrowseSource): void {
  selectedSource = source;
  try {
    localStorage.setItem(CLOUD_BROWSE_SOURCE_KEY, source);
  } catch {
    // The selection still applies for this run when browser storage is blocked.
  }
  notifyCloudConnectionChanged();
}

/** Legacy direct connections stay visible by default, even when a newer shared library is also connected. */
export function readBrowseConnection(): CloudConnection | null {
  const direct = readCloudConnection();
  const library = readLibraryConnection();
  return readCloudBrowseSource() === 'library' ? library ?? direct : direct ?? library;
}

export const availableBrowseConnections = () => ({ direct: readCloudConnection(), library: readLibraryConnection() });

export async function restoreBrowseConnection(): Promise<CloudConnection | null> {
  await restoreCloudConnection();
  await restoreLibraryConnection();
  return readBrowseConnection();
}

export const connectionLabel = (connection: CloudConnection | null): string => !connection ? ''
  : connection.provider === 'streamstudio-library' ? new URL(connection.serviceAddress).host : `${connection.account}/${connection.container}`;
export const canBrowse = (connection: CloudConnection) => connection.provider === 'streamstudio-library' || canListCloudFiles(connection);
export const listCloudFiles = (connection: CloudConnection, options?: ListOptions) =>
  connection.provider === 'streamstudio-library' ? listLibrary(connection, options) : listAzureBlobs(connection, options);
export const downloadCloudFile = (connection: CloudConnection, path: string, options?: DownloadOptions) =>
  connection.provider === 'streamstudio-library' ? downloadLibraryFile(connection, path, options) : downloadAzureBlob(connection, path, options);
export const signedCloudUrl = (connection: CloudConnection, path: string) =>
  connection.provider === 'streamstudio-library' ? null : signedBlobUrl(connection, path);

export async function previewCloudUrl(connection: CloudConnection, path: string, signal?: AbortSignal, refresh = false): Promise<string | null> {
  return connection.provider === 'streamstudio-library'
    ? signedLibraryUrl(connection, path, signal, refresh)
    : signedBlobUrl(connection, path);
}
