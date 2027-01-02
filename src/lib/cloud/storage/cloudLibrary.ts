import { sha256 } from '@noble/hashes/sha2.js';
import { throwIfAborted } from '../../shared/abort';
import {
  keepMicrosoftSignIn, microsoftStorageHeaders, restoreMicrosoftSession,
  signInMicrosoft, signOutMicrosoft, supportsMicrosoftStorage,
} from '../authentication/azureIdentity';
import {
  cleanCloudFolderPath,
  CloudStorageError, suspendCloudStorage, downloadAzureBlob, notifyCloudConnectionChanged, signedBlobUrl,
  uploadAzureBlobAt, type AzureSasConnection, type CloudFile, type CloudListing,
  type CloudUpload, type DownloadOptions, type ListOptions, type UploadProgress, type UploadRetry,
} from './cloudStorage';
import { LIBRARY_SETTINGS_KEY, LIBRARY_TRUST_KEY } from '../authentication/connectionSettings';
import { base64ToBytes, bytesToHex } from '../../shared/bytes';
import { mimeFor } from '../transfers/cloudBrowse';
import { isNativeApp } from '../../shared/util';

export { LIBRARY_SETTINGS_KEY } from '../authentication/connectionSettings';
const PREFIX = 'streamstudio-cloud-v1:';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH_CHUNK = 3 * 1024 * 1024;
const MAX_FILE = 64 * 1024 ** 3;
const GRANT_EXPIRY_BUFFER = 30 * 1000;
const REMOVAL_PENDING_KEY = 'rf-shared-library-removal-pending';

export interface LibrarySettings {
  tenantId: string;
  clientId: string;
  serviceAddress: string;
}

export interface LibraryConnection extends LibrarySettings {
  provider: 'streamstudio-library';
  remembered: boolean;
}

export interface LibraryAsset {
  assetId: string;
  assetVersion: number;
  kind: 'video' | 'audio' | 'image' | 'file';
  role: 'reel' | 'recording' | 'clip' | 'sound' | 'artwork' | 'export' | 'file';
  name: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  state: 'pending' | 'committed';
  createdAt: string;
  readOnly?: boolean;
  /** Optional virtual directory below the asset's category, preserved by compatible brokers. */
  folderPath?: string;
}

interface Grant { assetId: string; assetVersion: number; url: string; expiresAt: string }
interface Listing { assets: LibraryAsset[]; usedBytes: number; limitBytes: number }
let current: LibraryConnection | null = null;
let generation = 0;
let disconnecting = false;
let removalPending = false;
let disconnectOperation: Promise<void> | null = null;
let restoring: Promise<LibraryConnection | null> | null = null;
const assets = new Map<string, LibraryAsset>();
const grants = new Map<string, { connection: AzureSasConnection; path: string; expiresAt: number; asset: LibraryAsset }>();

export function validateSettings(raw: LibrarySettings): LibrarySettings {
  if (typeof raw?.tenantId !== 'string' || typeof raw.clientId !== 'string' || typeof raw.serviceAddress !== 'string') {
    throw new CloudStorageError('Paste the complete StreamStudio cloud library setup code.');
  }
  const tenantId = raw.tenantId.trim();
  const clientId = raw.clientId.trim();
  if (!GUID.test(tenantId) || !GUID.test(clientId)) {
    throw new CloudStorageError('The setup code needs valid Directory and App IDs. Copy it again from StreamStudio setup.');
  }
  let url: URL;
  try { url = new URL(raw.serviceAddress.trim()); }
  catch { throw new CloudStorageError('The library address must be a complete HTTPS address.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new CloudStorageError('Use an HTTPS library address without credentials, a query or a fragment.');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
  return { tenantId, clientId, serviceAddress: url.toString() };
}

export function isLibrarySettingsTrusted(raw: LibrarySettings): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    const checked = validateSettings(raw);
    const trusted = validateSettings(JSON.parse(localStorage.getItem(LIBRARY_TRUST_KEY) ?? 'null'));
    return trusted.tenantId === checked.tenantId
      && trusted.clientId === checked.clientId
      && trusted.serviceAddress === checked.serviceAddress;
  } catch {
    return false;
  }
}

/** Records the exact configuration the user approved before it may receive a Microsoft bearer token. */
export function trustLibrarySettings(raw: LibrarySettings): LibrarySettings {
  const checked = validateSettings(raw);
  try {
    localStorage.setItem(LIBRARY_TRUST_KEY, JSON.stringify(checked));
  } catch (error) {
    throw new CloudStorageError('The browser blocked saving this library trust choice. Allow site storage and try again.', { cause: error });
  }
  return checked;
}

export function parseLibrarySetup(text: string): LibrarySettings {
  if (!text.trim() || text.length > 8192) throw new CloudStorageError('Paste the whole StreamStudio cloud library setup code (up to 8192 characters).');
  const start = text.indexOf(PREFIX);
  if (start >= 0) {
    try {
      const encoded = text.slice(start + PREFIX.length).split(/\s/)[0].replace(/-/g, '+').replace(/_/g, '/');
      const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
        base64ToBytes(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=')),
      ));
      if (raw.version !== 1) throw new CloudStorageError('This setup code version is not supported. Copy a version 1 StreamStudio code.');
      return validateSettings(raw);
    } catch (error) {
      if (error instanceof CloudStorageError) throw error;
      throw new CloudStorageError('This setup code is incomplete or invalid. Copy the whole StreamStudio code again.');
    }
  }
  const line = (label: string) => text.split(/\r?\n/).find((s) => s.trim().startsWith(label))?.trim().slice(label.length).trim() ?? '';
  return validateSettings({ tenantId: line('Directory ID:'), clientId: line('App ID:'), serviceAddress: line('Library address:') });
}

export function readLibrarySettings(): (LibrarySettings & { staySignedIn: boolean }) | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = JSON.parse(localStorage.getItem(LIBRARY_SETTINGS_KEY) ?? 'null');
    return { ...validateSettings(raw), staySignedIn: raw.staySignedIn === true };
  } catch { return null; }
}

const identitySettings = (settings: LibrarySettings) => ({
  tenantId: settings.tenantId, clientId: settings.clientId, containerUrl: settings.serviceAddress,
  audience: 'library' as const,
});
export const readLibraryConnection = () => current;
export const isLibraryRemovalPending = () => {
  if (removalPending) return true;
  try { return localStorage.getItem(REMOVAL_PENDING_KEY) !== null; }
  catch { return supportsMicrosoftStorage(); }
};

export function restoreLibraryConnection(): Promise<LibraryConnection | null> {
  if (disconnecting || isLibraryRemovalPending()) return Promise.resolve(null);
  if (current || !supportsMicrosoftStorage()) return Promise.resolve(current);
  if (restoring) return restoring;
  const started = generation;
  restoring = (async () => {
    try {
      const session = await restoreMicrosoftSession();
      if (session?.audience === 'library' && generation === started) {
        const settings = validateSettings({ ...session, serviceAddress: session.containerUrl });
        if (!isLibrarySettingsTrusted(settings)) {
          await signOutMicrosoft();
          return null;
        }
        current = {
          ...settings,
          provider: 'streamstudio-library', remembered: session.kept,
        };
        notifyCloudConnectionChanged();
      }
      return current;
    } finally { restoring = null; }
  })();
  return restoring;
}

export async function connectLibrary(settings: LibrarySettings, staySignedIn: boolean, signal?: AbortSignal): Promise<LibraryConnection> {
  if (disconnecting || isLibraryRemovalPending()) throw new CloudStorageError('Remove the previous Microsoft sign-in before connecting again.');
  const checked = validateSettings(settings);
  if (!isLibrarySettingsTrusted(checked)) {
    throw new CloudStorageError('Review and trust this exact library server before signing in with Microsoft.');
  }
  if (!supportsMicrosoftStorage()) throw new CloudStorageError('Shared library Microsoft sign-in is available in the Android app. Direct Azure SAS connections still work in this browser.');
  generation++;
  disconnecting = false;
  current = null;
  suspendCloudStorage();
  await signInMicrosoft(identitySettings(checked), signal);
  try {
    const connection: LibraryConnection = { ...checked, provider: 'streamstudio-library', remembered: false };
    const listing = await broker<Listing>(connection, 'library/assets', 'GET', undefined, signal);
    if (!listing || !Array.isArray(listing.assets) || !Number.isSafeInteger(listing.usedBytes) || !Number.isSafeInteger(listing.limitBytes)) {
      throw new CloudStorageError('This address did not return a StreamStudio library. Check the setup code and broker version.');
    }
    throwIfAborted(signal);
    connection.remembered = staySignedIn && await keepMicrosoftSignIn();
    throwIfAborted(signal);
    localStorage.setItem(LIBRARY_SETTINGS_KEY, JSON.stringify({ ...checked, staySignedIn }));
    current = connection;
    notifyCloudConnectionChanged();
    return connection;
  } catch (error) {
    await signOutMicrosoft();
    throw error;
  }
}

export function disconnectLibrary(): Promise<void> {
  if (disconnectOperation) return disconnectOperation;
  generation++;
  disconnecting = true;
  current = null;
  assets.clear();
  grants.clear();
  removalPending = true;
  let intentStored = false;
  try {
    localStorage.setItem(REMOVAL_PENDING_KEY, '1');
    intentStored = true;
  } catch {
    // Still attempt native removal when browser storage is unavailable.
  }
  notifyCloudConnectionChanged();
  disconnectOperation = (async () => {
    let signedOut = false;
    try {
      await signOutMicrosoft();
      signedOut = true;
      if (!intentStored) throw new Error('Browser storage is unavailable.');
      localStorage.removeItem(REMOVAL_PENDING_KEY);
      removalPending = false;
    } catch (error) {
      removalPending = true;
      if (signedOut) throw new CloudStorageError('The sign-in was removed, but the disconnect request could not be saved. Allow device storage and try again.', { cause: error });
      if (!intentStored) throw new CloudStorageError('Could not remove the saved sign-in or save the disconnect request. Allow device storage and try disconnecting again.', { cause: error });
      throw error instanceof CloudStorageError ? error : new CloudStorageError(
        error instanceof Error && error.message
          ? error.message
          : 'Microsoft sign-out did not finish. The library is disconnected; retry removing the saved sign-in.',
        { code: 'signed-out', cause: error },
      );
    } finally {
      disconnecting = false;
      disconnectOperation = null;
    }
  })();
  return disconnectOperation;
}

async function broker<T>(connection: LibraryConnection, path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  const checked = validateSettings(connection);
  if (!isLibrarySettingsTrusted(checked)) {
    if (current === connection) {
      current = null;
      notifyCloudConnectionChanged();
    }
    throw new CloudStorageError('This library server is no longer trusted. Reconnect and review its exact address before signing in.');
  }
  let headers: Record<string, string>;
  try { headers = await microsoftStorageHeaders(identitySettings(checked)); }
  catch (error) {
    const signedOut = (error as { code?: string })?.code === 'SIGNED_OUT';
    if (signedOut && current === connection) { current = null; notifyCloudConnectionChanged(); }
    throw new CloudStorageError(signedOut ? 'Your library sign-in has ended. Sign in with Microsoft again.' : 'Could not renew Microsoft sign-in. Check the connection and try again.', {
      code: signedOut ? 'signed-out' : 'network', cause: error,
    });
  }
  const init: RequestInit = {
    method, redirect: 'error', signal, credentials: 'omit', cache: 'no-store',
    headers: { ...headers, 'Content-Type': 'application/json', 'X-StreamStudio-Library-Capabilities': 'reels' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  let response: Response;
  try {
    const url = new URL(path, checked.serviceAddress);
    response = isNativeApp() ? await (await import('../../platform/native')).nativeFetch(url, init) : await fetch(url, init);
  } catch (error) {
    throwIfAborted(signal);
    throw new CloudStorageError('Could not reach the shared library. Check its address and your connection, then try again.', { code: 'network', cause: error });
  }
  throwIfAborted(signal);
  if (!response.ok) {
    const code = response.status === 401 ? 'signed-out' : response.status === 403 ? 'denied'
      : response.status === 404 ? 'not-found' : response.status >= 500 ? 'unavailable' : undefined;
    if (code === 'signed-out' && current === connection) {
      generation++;
      current = null;
      await signOutMicrosoft();
      notifyCloudConnectionChanged();
    }
    // Error text is deliberately local: a misconfigured server must not echo credentials or signed URLs into UI.
    const message = response.status === 401 ? 'Sign in with Microsoft again to open this library.'
      : response.status === 403 ? 'This Microsoft account cannot use the library. Sign in with the library owner account.'
      : response.status === 404 ? 'This library file or endpoint was not found. Refresh the list or check the setup code.'
      : response.status === 507 ? 'The shared library is full. Free space in StreamStudio before uploading.'
      : response.status === 409 ? 'This file is not ready yet. Wait for its upload to finish, then try again.'
      : `The library could not finish this request (${response.status}). Check the setup and try again.`;
    throw new CloudStorageError(message, { code });
  }
  if (response.status === 204) throw new CloudStorageError('The library returned an empty reply. Check the broker version and try again.');
  try { return await response.json() as T; }
  catch { throw new CloudStorageError('The library returned an unreadable reply. Check the broker version and try again.'); }
}

export async function hashLibraryBlob(blob: Blob, signal?: AbortSignal): Promise<string> {
  const hash = sha256.create();
  for (let offset = 0; offset < blob.size; offset += HASH_CHUNK) {
    throwIfAborted(signal);
    hash.update(new Uint8Array(await blob.slice(offset, offset + HASH_CHUNK).arrayBuffer()));
  }
  throwIfAborted(signal);
  return bytesToHex(hash.digest());
}

export const libraryCategory = (asset: LibraryAsset): string => ({
  reel: 'Reels', recording: 'Recordings', clip: 'Clips', sound: 'Audio',
  artwork: 'Images', export: 'Exports', file: 'Files',
})[asset.role] ?? 'Files';
const assetKey = (connection: LibraryConnection, id: string) => `${connection.serviceAddress}|${id}`;
function assetFolderPath(asset: LibraryAsset): string {
  if (asset.folderPath === undefined) return '';
  if (
    typeof asset.folderPath !== 'string'
    || !asset.folderPath
    || asset.folderPath.length > 1024
    || asset.folderPath.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(asset.folderPath)
    || asset.folderPath.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new CloudStorageError('The library returned an invalid folder path. Refresh or check the broker version.');
  }
  return asset.folderPath;
}

const libraryFilePath = (asset: LibraryAsset) => [
  libraryCategory(asset),
  ...(assetFolderPath(asset) ? assetFolderPath(asset).split('/') : []),
  encodeURIComponent(asset.assetId),
].join('/');

export async function listLibrary(connection: LibraryConnection, options: ListOptions = {}): Promise<CloudListing> {
  const listing = await broker<Listing>(connection, 'library/assets', 'GET', undefined, options.signal);
  if (!listing || !Array.isArray(listing.assets)) throw new CloudStorageError('The library returned an invalid file list. Check the broker version.');
  const files: CloudFile[] = [];
  for (const asset of listing.assets) {
    if (!asset || (asset.state !== 'pending' && asset.state !== 'committed')) {
      throw new CloudStorageError('The library returned invalid file details. Refresh or check the broker version.');
    }
    if (asset.state !== 'committed') continue;
    if (typeof asset.assetId !== 'string' || !asset.assetId || typeof asset.name !== 'string'
      || typeof asset.mimeType !== 'string' || typeof asset.createdAt !== 'string'
      || !Number.isInteger(asset.assetVersion) || !Number.isSafeInteger(asset.bytes) || asset.bytes < 0
      || (!asset.readOnly && (typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(asset.sha256)))) {
      throw new CloudStorageError('The library returned invalid file details. Refresh or check the broker version.');
    }
    const path = libraryFilePath(asset);
    assets.set(assetKey(connection, asset.assetId), asset);
    files.push({
      kind: 'file', name: asset.name, path,
      contentType: asset.mimeType, size: asset.bytes,
      modified: Number.isFinite(Date.parse(asset.createdAt)) ? Date.parse(asset.createdAt) : null,
      assetVersion: asset.assetVersion,
    });
  }
  const prefix = options.prefix ?? '';
  const matching = files.filter((file) => file.path.startsWith(prefix));
  if (options.delimiter !== null) {
    const direct: CloudFile[] = [];
    const folders = new Map<string, { kind: 'folder'; name: string; path: string }>();
    for (const file of matching) {
      const relative = file.path.slice(prefix.length);
      const slash = relative.indexOf('/');
      if (slash < 0) {
        direct.push(file);
        continue;
      }
      const name = relative.slice(0, slash);
      const path = `${prefix}${name}/`;
      folders.set(path, { kind: 'folder', name, path });
    }
    return {
      prefix,
      files: direct,
      folders: [...folders.values()].sort((a, b) => a.path.localeCompare(b.path)),
      nextMarker: null,
    };
  }
  return { prefix, files: matching, folders: [], nextMarker: null };
}

/** Grant credentials are scoped to one Azure object and never receive the broker Bearer token. */
export function parseLibraryGrant(grant: Grant, asset: LibraryAsset): { connection: AzureSasConnection; path: string } {
  let url: URL;
  try { url = new URL(grant.url); }
  catch { throw new CloudStorageError('The library returned an invalid transfer address.'); }
  const parts = url.pathname.split('/').filter(Boolean);
  if (grant.assetId !== asset.assetId || grant.assetVersion !== asset.assetVersion
    || url.protocol !== 'https:' || !/^[a-z0-9]+\.blob\.core\.windows\.net$/i.test(url.hostname)
    || url.username || url.password || url.port || url.hash || parts.length < 2 || !url.searchParams.get('sig')
    || !Number.isFinite(Date.parse(grant.expiresAt)) || Date.parse(grant.expiresAt) <= Date.now()) {
    throw new CloudStorageError('The library returned an invalid or expired Azure transfer grant. Refresh and try again.');
  }
  const path = parts.slice(1).map(decodeURIComponent).join('/');
  url.pathname = `/${parts[0]}`;
  return {
    connection: {
      provider: 'azure-blob', auth: 'sas', account: url.hostname.split('.')[0], container: decodeURIComponent(parts[0]),
      containerUrl: url.toString(), expiresAt: Date.parse(grant.expiresAt), connectedAt: Date.now(), remembered: false,
    }, path,
  };
}

function throwIfLibraryConnectionChanged(startedGeneration: number, startedDuringDisconnect: boolean): void {
  if (startedDuringDisconnect || disconnecting || generation !== startedGeneration) {
    throw new CloudStorageError('The library connection changed while this transfer was loading. Refresh and try again.');
  }
}

export async function downloadLibraryFile(connection: LibraryConnection, path: string, options: DownloadOptions = {}): Promise<Blob> {
  const startedGeneration = generation;
  const startedDuringDisconnect = disconnecting;
  const { connection: targetConnection, path: targetPath, asset } = await libraryTransferTarget(connection, path, options.signal, false);
  throwIfLibraryConnectionChanged(startedGeneration, startedDuringDisconnect);
  const blob = await downloadAzureBlob(targetConnection, targetPath, { ...options, size: asset.bytes, contentType: asset.mimeType });
  if (blob.size !== asset.bytes || (!asset.readOnly && (!/^[0-9a-f]{64}$/.test(asset.sha256) || await hashLibraryBlob(blob, options.signal) !== asset.sha256))) {
    throw new CloudStorageError('The downloaded file did not match the library. Refresh and download it again.');
  }
  return blob;
}

async function libraryTransferTarget(connection: LibraryConnection, path: string, signal?: AbortSignal, usePreviewCache = true, refresh = false) {
  throwIfAborted(signal);
  const id = decodeURIComponent(path.split('/').at(-1) ?? '');
  const asset = assets.get(assetKey(connection, id));
  if (!asset) throw new CloudStorageError('Refresh the library before downloading this file.', { code: 'not-found' });
  const startedGeneration = generation;
  const startedDuringDisconnect = disconnecting;
  const key = `${startedGeneration}|${assetKey(connection, id)}|${asset.assetVersion}`;
  if (usePreviewCache && !refresh) {
    const cached = grants.get(key);
    if (cached && cached.expiresAt - Date.now() > GRANT_EXPIRY_BUFFER) {
      return cached;
    }
  }
  const grant = await broker<Grant>(connection, `library/assets/${encodeURIComponent(id)}/download-grant`, 'POST', undefined, signal);
  const target = parseLibraryGrant(grant, asset);
  throwIfLibraryConnectionChanged(startedGeneration, startedDuringDisconnect);
  const cachedTarget = { ...target, expiresAt: target.connection.expiresAt, asset };
  if (usePreviewCache) grants.set(key, cachedTarget);
  return cachedTarget;
}

/** Short-lived, asset-scoped Azure URL used only for native image/video previews. */
export async function signedLibraryUrl(connection: LibraryConnection, path: string, signal?: AbortSignal, refresh = false): Promise<string> {
  const startedGeneration = generation;
  const startedDuringDisconnect = disconnecting;
  const target = await libraryTransferTarget(connection, path, signal, true, refresh);
  throwIfLibraryConnectionChanged(startedGeneration, startedDuringDisconnect);
  const url = signedBlobUrl(target.connection, target.path);
  if (!url) throw new CloudStorageError('The library did not return a preview address.');
  return url;
}

interface UploadOptions {
  folderPath?: string;
  signal?: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
  onRetry?: (retry: UploadRetry) => void;
}

export async function uploadLibraryReel(connection: LibraryConnection, blob: Blob, name: string, options: UploadOptions = {}): Promise<CloudUpload> {
  const mimeType = mimeFor(name, blob.type);
  if (!mimeType.startsWith('video/')) throw new CloudStorageError('Reels accepts videos only. Choose a video file; backups still use a direct Azure connection.');
  if (mimeType !== 'video/mp4' || !/\.mp4$/i.test(name)) {
    throw new CloudStorageError('The shared library accepts MP4 video. Export this video as MP4 in Reelly? first, then upload it to Reels.');
  }
  if (!name.trim() || name.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
    throw new CloudStorageError('Rename this video using 200 characters or fewer and no control characters, then upload it again.');
  }
  const folderPath = options.folderPath ? cleanCloudFolderPath(options.folderPath) : '';
  if (options.folderPath && (!folderPath || folderPath.length > 1024)) {
    throw new CloudStorageError('Choose a folder path shorter than 1024 characters, then upload this video again.');
  }
  if (blob.size <= 0 || blob.size > MAX_FILE) throw new CloudStorageError('Choose a non-empty video no larger than 64 GiB.');
  const digest = await hashLibraryBlob(blob, options.signal);
  const result = await broker<{ asset: LibraryAsset; grant: Grant | null }>(connection, 'library/uploads', 'POST', {
    kind: 'video', role: 'reel', name, mimeType, bytes: blob.size, sha256: digest,
    ...(folderPath ? { folderPath } : {}),
  }, options.signal);
  if (!result || !result.asset || typeof result.asset.assetId !== 'string' || !Number.isInteger(result.asset.assetVersion)
    || result.asset.bytes !== blob.size || result.asset.sha256 !== digest || result.asset.kind !== 'video'
    || result.asset.role !== 'reel' || result.asset.readOnly) {
    throw new CloudStorageError('The library did not reserve the requested Reel. Check the broker version and try again.');
  }
  assetFolderPath(result.asset);
  if (result.grant) {
    const send = async (grant: Grant) => {
      const target = parseLibraryGrant(grant, result.asset);
      return uploadAzureBlobAt(target.connection, blob.slice(0, blob.size, mimeType), target.path, options);
    };
    try { await send(result.grant); }
    catch (error) {
      if (!(error instanceof CloudStorageError) || error.code !== 'denied') throw error;
      throwIfAborted(options.signal);
      const refreshed = await broker<Grant>(connection, `library/assets/${encodeURIComponent(result.asset.assetId)}/upload-grant`, 'POST', undefined, options.signal);
      await send(refreshed);
    }
    const complete = await broker<LibraryAsset>(connection, `library/assets/${encodeURIComponent(result.asset.assetId)}/complete`, 'POST', undefined, options.signal);
    if (complete.state !== 'committed' || complete.assetId !== result.asset.assetId
      || complete.assetVersion !== result.asset.assetVersion || complete.bytes !== blob.size || complete.sha256 !== digest) {
      throw new CloudStorageError('The library has not confirmed this upload. Refresh before trying again.');
    }
    result.asset = complete;
  } else if (result.asset.state !== 'committed') {
    throw new CloudStorageError('The library returned an unfinished file without an upload grant.');
  }
  throwIfAborted(options.signal);
  options.onProgress?.({ uploaded: blob.size, total: blob.size, block: 1, blocks: 1 });
  return { blobName: ['Reels', assetFolderPath(result.asset) || folderPath, name].filter(Boolean).join('/'), size: blob.size };
}
