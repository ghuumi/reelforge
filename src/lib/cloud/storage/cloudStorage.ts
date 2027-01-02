import { abortError, isAbortError, throwIfAborted } from '../../shared/abort';
import { isNativeApp } from '../../shared/util';
import { MICROSOFT_SETTINGS_KEY, portableMicrosoftSettings } from '../authentication/connectionSettings';
import {
  keepMicrosoftSignIn,
  microsoftStorageHeaders,
  restoreMicrosoftSession,
  signInMicrosoft,
  signOutMicrosoft,
  supportsMicrosoftStorage,
  type MicrosoftStorageSettings,
} from '../authentication/azureIdentity';

export const CLOUD_STORAGE_KEY = 'rf-cloud-storage';
export const CLOUD_CONNECTION_CHANGED_EVENT = 'reelforge:cloud-connection-changed';

const AZURE_BLOB_SUFFIXES = [
  '.blob.core.windows.net',
  '.blob.core.usgovcloudapi.net',
  '.blob.core.chinacloudapi.cn',
  '.blob.core.cloudapi.de',
];
const BLOCK_BYTES = 3 * 1024 * 1024;
const MAX_BLOCKS = 50_000;
const API_VERSION = '2023-11-03';
/** Pauses before each new try of a request that failed on the way; a phone needs a few seconds to get its connection back. */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AzureSasConnection {
  provider: 'azure-blob';
  auth?: 'sas';
  containerUrl: string;
  account: string;
  container: string;
  connectedAt: number;
  expiresAt: number;
  remembered: boolean;
}

export interface AzureMicrosoftConnection extends Omit<AzureSasConnection, 'auth' | 'expiresAt' | 'remembered'> {
  auth: 'microsoft';
  tenantId: string;
  clientId: string;
  /** whether Android keeps this sign-in, encrypted, after Reelly? closes */
  remembered: boolean;
}

export type AzureBlobConnection = AzureSasConnection | AzureMicrosoftConnection;
let microsoftConnection: AzureMicrosoftConnection | null = null;
let browserSasConnection: AzureSasConnection | null = null;
/** Bumped by every connect and disconnect, so a slower restore can't bring back a session that was replaced. */
let epoch = 0;
let restoring: Promise<AzureBlobConnection | null> | null = null;
let connectionRevision = 0;

// Purge credentials written by older browser builds as soon as the updated app is loaded.
if (typeof window !== 'undefined' && !isNativeApp()) removeStoredSasBestEffort();

export function notifyCloudConnectionChanged(): void {
  connectionRevision++;
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(CLOUD_CONNECTION_CHANGED_EVENT));
  }
}

export const cloudConnectionRevision = (): number => connectionRevision;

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

export function subscribeCloudConnection(listener: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function' ||
    typeof window.removeEventListener !== 'function'
  ) {
    return () => {};
  }
  const stored = (event: StorageEvent) => {
    if (!isNativeApp()) return;
    if (event.key !== CLOUD_STORAGE_KEY && event.key !== null) return;
    if (!isLocalStorageEvent(event)) return;
    connectionRevision++;
    listener();
  };
  window.addEventListener(CLOUD_CONNECTION_CHANGED_EVENT, listener);
  window.addEventListener('storage', stored);
  return () => {
    window.removeEventListener(CLOUD_CONNECTION_CHANGED_EVENT, listener);
    window.removeEventListener('storage', stored);
  };
}

interface StoredConnection {
  version: 1;
  connection: AzureSasConnection;
}

export interface UploadProgress {
  uploaded: number;
  total: number;
  block: number;
  blocks: number;
}

export interface CloudUpload {
  blobName: string;
  size: number;
}

export interface UploadRetry {
  /** 1 for the first retry of a request */
  attempt: number;
  attempts: number;
  error: CloudStorageError;
}

interface UploadOptions {
  folder?: string;
  signal?: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
  /** Called before a request that failed on the way is sent again. */
  onRetry?: (retry: UploadRetry) => void;
}

/** What went wrong, for screens that explain a specific fix instead of showing the raw message. */
export type CloudErrorCode = 'no-list-permission' | 'denied' | 'cors' | 'not-found' | 'unavailable' | 'network' | 'signed-out';

export class CloudStorageError extends Error {
  readonly code?: CloudErrorCode;

  constructor(message: string, options?: ErrorOptions & { code?: CloudErrorCode }) {
    super(message, options);
    this.name = 'CloudStorageError';
    this.code = options?.code;
  }
}

/** Restricts all storage connections to HTTPS Azure Blob container endpoints. */
function containerEndpoint(raw: string): { url: URL; account: string; container: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new CloudStorageError('Paste a complete Azure Blob container URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new CloudStorageError('Use a secure Azure HTTPS container URL without embedded credentials.');
  }
  const host = url.hostname.toLowerCase();
  if (!AZURE_BLOB_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new CloudStorageError('This is not a supported Azure Blob Storage endpoint.');
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length !== 1) {
    throw new CloudStorageError('The URL must point to one container, not the whole account or a blob.');
  }
  const suffix = AZURE_BLOB_SUFFIXES.find((value) => host.endsWith(value))!;
  let container: string;
  try {
    container = decodeURIComponent(parts[0]);
  } catch {
    throw new CloudStorageError('The container name in this URL is not valid.');
  }
  return { url, account: host.slice(0, -suffix.length), container };
}

/** Validates a limited SAS credential without logging or including it in backups. */
export function parseAzureContainerUrl(raw: string, now = Date.now()): AzureSasConnection {
  const { url, account, container } = containerEndpoint(raw);
  if (!url.searchParams.get('sig')) {
    throw new CloudStorageError('This URL is not signed. Copy the complete container SAS URL from Azure.');
  }
  const permissions = url.searchParams.get('sp')?.toLowerCase() ?? '';
  if (![...('rcw')].every((permission) => permissions.includes(permission))) {
    throw new CloudStorageError('Generate the container SAS with Read, Create and Write permissions.');
  }
  const resource = url.searchParams.get('sr')?.toLowerCase();
  const resourceTypes = url.searchParams.get('srt')?.toLowerCase();
  if ((resource && resource !== 'c') || (resourceTypes && !resourceTypes.includes('c'))) {
    throw new CloudStorageError('Use a container SAS URL, not a blob- or service-scoped token.');
  }
  const expires = Date.parse(url.searchParams.get('se') ?? '');
  if (!Number.isFinite(expires)) {
    throw new CloudStorageError('The container SAS must include an expiry time.');
  }
  if (expires <= now) throw new CloudStorageError('This container SAS has expired. Generate a new one in Azure.');

  return {
    provider: 'azure-blob',
    containerUrl: url.toString(),
    account,
    container,
    connectedAt: now,
    expiresAt: expires,
    remembered: false,
  };
}

/** Checks Microsoft sign-in details. An empty directory (tenant) ID means "find it from the storage account". */
function checkMicrosoftSettings(settings: MicrosoftStorageSettings): MicrosoftStorageSettings & { account: string; container: string } {
  const { url, account, container } = containerEndpoint(settings.containerUrl);
  if (url.search) throw new CloudStorageError('For Microsoft sign-in, use the container URL without a SAS or query string.');
  if (!url.hostname.endsWith('.blob.core.windows.net')) {
    throw new CloudStorageError('Microsoft sign-in currently supports Azure public-cloud storage only.');
  }
  const tenantId = settings.tenantId.trim();
  const clientId = settings.clientId.trim();
  if (!GUID.test(clientId)) throw new CloudStorageError('Enter the Application (client) ID from your Azure app registration.');
  if (tenantId && !GUID.test(tenantId)) {
    throw new CloudStorageError('The Directory (tenant) ID looks like 00000000-0000-0000-0000-000000000000. Leave it empty and Reelly? finds it.');
  }
  return { tenantId, clientId, containerUrl: url.toString(), account, container };
}

export function parseMicrosoftStorage(settings: MicrosoftStorageSettings): AzureMicrosoftConnection {
  const { tenantId, clientId, containerUrl, account, container } = checkMicrosoftSettings(settings);
  if (!tenantId) throw new CloudStorageError('Enter the Directory (tenant) ID, or leave it empty so Reelly? finds it when you connect.');
  return {
    provider: 'azure-blob', auth: 'microsoft', containerUrl,
    account, container, tenantId, clientId, connectedAt: Date.now(), remembered: false,
  };
}

/** Microsoft details saved for a one-tap sign-in, with whether the person chose to stay signed in. */
export interface RememberedMicrosoftSettings extends MicrosoftStorageSettings {
  /** False for details saved before Reelly? could keep a sign-in: that choice promised no tokens on disk. */
  staySignedIn: boolean;
}

/** Remembers only connection details. Microsoft tokens stay in Android, which encrypts any it keeps. */
export function readMicrosoftStorageSettings(): RememberedMicrosoftSettings | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(MICROSOFT_SETTINGS_KEY);
    if (!raw) return null;
    const stored = portableMicrosoftSettings(JSON.parse(raw));
    if (!stored) return null;
    const { tenantId, clientId, containerUrl } = checkMicrosoftSettings(stored);
    return { tenantId, clientId, containerUrl, staySignedIn: stored.staySignedIn === true };
  } catch {
    return null;
  }
}

/** "account/container" for a container URL, or null when it isn't one. */
export function containerLabel(containerUrl: string): string | null {
  try {
    const { account, container } = containerEndpoint(containerUrl);
    return `${account}/${container}`;
  } catch {
    return null;
  }
}

/**
 * Finds the Microsoft Entra directory (tenant) that signs people in to a storage account. Asked without
 * credentials, Azure answers 401 and names the directory in its WWW-Authenticate challenge.
 */
export async function discoverStorageTenant(containerUrl: string, signal?: AbortSignal): Promise<string | null> {
  const { url, account, container } = containerEndpoint(containerUrl);
  url.search = '';
  url.searchParams.set('restype', 'container');
  const response = await request(url, { method: 'GET', headers: { 'x-ms-version': API_VERSION }, signal });
  const challenge = response.headers.get('www-authenticate') ?? '';
  const tenant = /authorization_uri="?https:\/\/[^/\s"]+\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i.exec(challenge)?.[1];
  if (tenant) return tenant;
  // A firewall, a disabled account or a missing container refuses before asking anyone to sign in.
  if (!response.ok && response.status !== 401) {
    const probe: ConnectionKind = { auth: 'microsoft', account, container };
    throw explainAzureCode(await azureErrorCode(response), probe) ?? responseError(response.status, probe);
  }
  return null;
}

export interface MicrosoftConnectOptions {
  /** Saves the details, never a credential, so signing in again is one tap. */
  rememberDetails: boolean;
  /** Asks Android to keep the sign-in, encrypted, so Reelly? reconnects by itself after it closes. */
  staySignedIn: boolean;
}

/** Signs in, checks the container and only then exposes the connection. */
export async function connectMicrosoftStorage(
  settings: MicrosoftStorageSettings, options: MicrosoftConnectOptions, signal?: AbortSignal,
): Promise<AzureMicrosoftConnection> {
  const checked = checkMicrosoftSettings(settings);
  const tenantId = checked.tenantId || await discoverStorageTenant(checked.containerUrl, signal);
  throwIfAborted(signal);
  if (!tenantId) {
    throw new CloudStorageError('Reelly? couldn\u2019t find which Microsoft directory signs in to this storage account. Check the container URL, or enter the Directory (tenant) ID under Advanced.');
  }
  const connection = parseMicrosoftStorage({ ...checked, tenantId });
  epoch++;
  await signInMicrosoft(connection, signal);
  try {
    throwIfAborted(signal);
    await testCloudConnection(connection, signal);
    throwIfAborted(signal);
    clearSavedConnection();
    try {
      // An empty tenant is saved as typed, so a later container in another directory is looked up again.
      if (options.rememberDetails) localStorage.setItem(MICROSOFT_SETTINGS_KEY, JSON.stringify({
        tenantId: checked.tenantId, clientId: connection.clientId, containerUrl: connection.containerUrl,
        staySignedIn: options.staySignedIn,
      } satisfies RememberedMicrosoftSettings));
      else localStorage.removeItem(MICROSOFT_SETTINGS_KEY);
    } catch (error) {
      throw new CloudStorageError('The browser blocked saving connection details. Allow site storage and try again.', { cause: error });
    }
    connection.remembered = options.staySignedIn && await keepMicrosoftSignIn();
    throwIfAborted(signal);
    microsoftConnection = connection;
    notifyCloudConnectionChanged();
    return connection;
  } catch (error) {
    await signOutMicrosoft();
    throw error;
  }
}

/**
 * Brings back the sign-in Android still holds: one kept from an earlier run, or this run's after the page
 * reloaded. Screens read the connection synchronously, so the app asks at startup and the storage sheet
 * asks again in case it opened first.
 */
export function restoreCloudConnection(): Promise<AzureBlobConnection | null> {
  const current = readCloudConnection();
  if (current || !supportsMicrosoftStorage()) return Promise.resolve(current);
  if (restoring) return restoring;
  const started = epoch;
  restoring = (async () => {
    try {
      const session = await restoreMicrosoftSession();
      if (session?.audience === 'library') return null;
      if (session && started === epoch && !microsoftConnection) {
        try {
          microsoftConnection = { ...parseMicrosoftStorage(session), remembered: session.kept };
        } catch {
          await signOutMicrosoft().catch(() => undefined);
        }
      }
    } catch {
      // Android couldn't read a kept sign-in; the person signs in again.
    } finally {
      restoring = null;
    }
    notifyCloudConnectionChanged();
    return readCloudConnection();
  })();
  return restoring;
}

/** Reads a remembered or session connection, discarding invalid and expired credentials. */
export function readCloudConnection(now = Date.now()): AzureBlobConnection | null {
  if (microsoftConnection) return microsoftConnection;
  if (typeof window === 'undefined') return null;
  if (!isNativeApp()) {
    removeStoredSasBestEffort();
    if (!browserSasConnection) return null;
    try {
      const parsed = parseAzureContainerUrl(browserSasConnection.containerUrl, now);
      return { ...parsed, connectedAt: browserSasConnection.connectedAt, remembered: false };
    } catch {
      browserSasConnection = null;
      return null;
    }
  }
  for (const [storageName, remembered] of [['sessionStorage', false], ['localStorage', true]] as const) {
    try {
      const storage = window[storageName];
      const raw = storage.getItem(CLOUD_STORAGE_KEY);
      if (!raw) continue;
      const stored = JSON.parse(raw) as StoredConnection;
      if (stored.version !== 1 || typeof stored.connection?.containerUrl !== 'string') throw new Error('invalid');
      const parsed = parseAzureContainerUrl(stored.connection.containerUrl, now);
      return { ...parsed, connectedAt: stored.connection.connectedAt || now, remembered };
    } catch {
      try {
        window[storageName].removeItem(CLOUD_STORAGE_KEY);
      } catch {
        // A blocked store cannot retain or remove a connection.
      }
    }
  }
  return null;
}

/** Keeps a browser connection in memory, or persists it in Android for this app session/device. */
export function saveCloudConnection(connection: AzureSasConnection, remember: boolean): AzureSasConnection {
  epoch++;
  const persist = isNativeApp() && remember;
  const parsed = {
    ...parseAzureContainerUrl(connection.containerUrl),
    connectedAt: connection.connectedAt,
    remembered: persist,
  };
  try {
    clearStoredSas();
    if (isNativeApp()) {
      const payload = JSON.stringify({ version: 1, connection: parsed } satisfies StoredConnection);
      (persist ? localStorage : sessionStorage).setItem(CLOUD_STORAGE_KEY, payload);
      browserSasConnection = null;
    } else {
      browserSasConnection = parsed;
    }
    microsoftConnection = null;
    notifyCloudConnectionChanged();
  } catch (e) {
    throw new CloudStorageError('The browser blocked storage, so the connection could not be saved.', { cause: e });
  }
  return parsed;
}

/** Removes the stored SAS URL from both storage lifetimes without touching Azure data. */
function clearSavedConnection(): void {
  browserSasConnection = null;
  clearStoredSas();
}

function clearStoredSas(): void {
  let blocked = false;
  try {
    sessionStorage.removeItem(CLOUD_STORAGE_KEY);
  } catch {
    blocked = true;
  }
  try {
    localStorage.removeItem(CLOUD_STORAGE_KEY);
  } catch {
    blocked = true;
  }
  if (blocked) throw new CloudStorageError('The browser blocked removal of the connection. Clear site data to revoke it on this device.');
}

function removeStoredSasBestEffort(): void {
  try {
    sessionStorage.removeItem(CLOUD_STORAGE_KEY);
  } catch {
    // The credential is never read in a browser even when an older store cannot be cleared.
  }
  try {
    localStorage.removeItem(CLOUD_STORAGE_KEY);
  } catch {
    // The credential is never read in a browser even when an older store cannot be cleared.
  }
}

export async function disconnectCloudStorage(): Promise<void> {
  epoch++;
  await signOutMicrosoft();
  microsoftConnection = null;
  clearSavedConnection();
  notifyCloudConnectionChanged();
}

/** Gives a shared-library sign-in the native token slot without deleting the old direct SAS or setup. */
export function suspendCloudStorage(): void {
  epoch++;
  microsoftConnection = null;
  notifyCloudConnectionChanged();
}

/** What error messages need to know about a connection. */
type ConnectionKind = Pick<AzureBlobConnection, 'auth' | 'account' | 'container'>;

function responseError(status: number, connection: ConnectionKind): CloudStorageError {
  if (status === 401 || status === 403) {
    if (connection.auth === 'microsoft') {
      return new CloudStorageError('Azure denied storage access. Confirm your signed-in user or group has Storage Blob Data Contributor on this container, then disconnect and sign in again. Access assigned only to the app service principal is not enough.', { code: 'denied' });
    }
    return new CloudStorageError('Azure rejected the SAS. Check its expiry and grant Read, Create and Write permissions.', { code: 'denied' });
  }
  if (status === 404) {
    return new CloudStorageError(
      connection.auth === 'microsoft'
        ? 'Azure could not find this container. Check the container URL.'
        : 'Azure could not find this container. Generate a SAS URL for an existing container.',
      { code: 'not-found' },
    );
  }
  if (status === 408 || status === 429 || status >= 500) {
    return new CloudStorageError('Azure Storage is busy or temporarily unavailable. Try the upload again.', { code: 'unavailable' });
  }
  return new CloudStorageError(`Azure Storage returned HTTP ${status}. Check the container permissions and CORS settings.`);
}

/** Azure names a failure in a header and, for anything but HEAD, in the XML body; a browser may see only the body. */
async function azureErrorCode(response: Response): Promise<string> {
  const header = response.headers.get('x-ms-error-code');
  if (header) return header.trim();
  try {
    return /<Code>\s*([^<\s]+)\s*<\/Code>/.exec(await response.text())?.[1] ?? '';
  } catch {
    return '';
  }
}

/** The specific fix for the refusals Azure explains, or null to fall back on what the status says. */
function explainAzureCode(reason: string, connection: ConnectionKind): CloudStorageError | null {
  const sas = connection.auth !== 'microsoft';
  switch (reason) {
    case 'KeyBasedAuthenticationNotPermitted':
      return new CloudStorageError('This storage account has Shared Key access turned off, so it refuses SAS URLs signed with an account key. Use Microsoft sign-in, or generate a user delegation SAS (Signing method: User delegation key).', { code: 'denied' });
    case 'AuthorizationFailure':
      return new CloudStorageError('Azure refused requests from this network. Check Networking on the storage account: its firewall must allow the network you are on.', { code: 'denied' });
    case 'AuthorizationSourceIPMismatch':
      return new CloudStorageError('This SAS only works from certain IP addresses, and this network isn\u2019t one of them. Generate one without an IP restriction.', { code: 'denied' });
    case 'AccountIsDisabled':
      return new CloudStorageError('This storage account is disabled in Azure.', { code: 'denied' });
    case 'ContainerNotFound':
      return new CloudStorageError(`${connection.account} has no container named \u201c${connection.container}\u201d. Check the URL, or create the container in Azure first.`, { code: 'not-found' });
    case 'AuthenticationFailed':
      return sas
        ? new CloudStorageError('Azure couldn\u2019t verify this SAS. It may have expired, or part of the URL was lost when it was copied. Generate a new one and paste the whole URL.', { code: 'denied' })
        : null;
    case 'AuthorizationPermissionMismatch':
      return sas
        ? new CloudStorageError('This SAS doesn\u2019t allow that. Generate the container SAS with Read, Create and Write, plus List to browse files.', { code: 'denied' })
        : null;
    case 'InvalidAuthenticationInfo':
      return sas
        ? null
        : new CloudStorageError('Azure didn\u2019t accept this Microsoft sign-in for the storage account. Disconnect, leave the Directory (tenant) ID empty so Reelly? finds it, and sign in again.', { code: 'denied' });
    default:
      return null;
  }
}

/** Turns a refused request into the most specific explanation Azure's answer allows. */
async function azureFailure(response: Response, connection: AzureBlobConnection, action: 'connect' | 'upload' | 'list' | 'download'): Promise<CloudStorageError> {
  const explained = explainAzureCode(await azureErrorCode(response), connection);
  if (explained) return explained;
  return action === 'list' || action === 'download' ? transferError(response.status, connection, action) : responseError(response.status, connection);
}

async function request(url: URL, init: RequestInit = {}): Promise<Response> {
  throwIfAborted(init.signal);
  try {
    if (isNativeApp()) {
      const { nativeFetch } = await import('../../platform/native');
      return await nativeFetch(url, init);
    }
    return await fetch(url, init);
  } catch (e) {
    if (isAbortError(e)) throw e;
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (!isNativeApp() && e instanceof TypeError && !offline) {
      throw new CloudStorageError(
        `The browser blocked the Azure request. Add ${window.location.origin} to this container's CORS origins with GET, PUT and OPTIONS allowed, and allow all headers.`,
        { cause: e, code: 'cors' },
      );
    }
    // Android names the Java exception; a host it can't look up is usually a mistyped account name.
    if ((e as { code?: unknown } | null)?.code === 'UnknownHostException') {
      throw new CloudStorageError(
        `Reelly? couldn\u2019t find ${url.hostname}. Check the storage account name in the URL, and that this phone is online.`,
        { cause: e, code: 'network' },
      );
    }
    throw new CloudStorageError('Could not reach Azure Blob Storage. Check the connection and try again.', { cause: e, code: 'network' });
  }
}

const CONNECTION_CHECK_BLOB = 'reelforge/.connection-check';

/**
 * Verifies that Azure accepts the current credentials and the container is reachable.
 * It reads a blob that normally doesn't exist: Get Container Properties only accepts an account SAS,
 * while Get Blob works with any container SAS that has Read and with a signed-in user. GET, not HEAD,
 * so the error code survives (Android's Capacitor HTTP gives a refused HEAD no status).
 */
export async function testCloudConnection(connection: AzureBlobConnection, signal?: AbortSignal): Promise<void> {
  const headers = await authorizationHeaders(connection);
  const response = await request(blobUrl(connection, CONNECTION_CHECK_BLOB), {
    method: 'GET',
    headers: { ...headers, 'x-ms-version': API_VERSION, 'x-ms-range': 'bytes=0-0' },
    signal,
  });
  if (response.ok) {
    await response.body?.cancel().catch(() => {});
    throwIfAborted(signal);
    return;
  }
  const code = await azureErrorCode(response);
  // A cancelled body read leaves no code, which must not pass as an authorized 404.
  throwIfAborted(signal);
  // Any other 404 means Azure authorized the read and simply has no such blob.
  if (response.status === 404 && code !== 'ContainerNotFound') return;
  throw explainAzureCode(code, connection) ?? responseError(response.status, connection);
}

async function authorizationHeaders(connection: AzureBlobConnection): Promise<Record<string, string>> {
  if (connection.auth !== 'microsoft') return {};
  try {
    return await microsoftStorageHeaders();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'NETWORK') {
      throw new CloudStorageError('Couldn\u2019t reach Microsoft to renew your sign-in. Check the connection and try again.', { cause: error, code: 'network' });
    }
    if (code === 'SIGNED_OUT') {
      // The sign-in ended (expired, revoked or disconnected), so screens offer to sign in again.
      if (microsoftConnection === connection) {
        microsoftConnection = null;
        notifyCloudConnectionChanged();
      }
      throw new CloudStorageError('Your Microsoft sign-in has ended. Sign in again in Settings \u203a Storage account.', { cause: error, code: 'signed-out' });
    }
    throw error;
  }
}

function cleanFileName(name: string): string {
  const clean = name.replace(/[\\/#?%:*|"<>\u0000-\u001f\u007f]/g, '_').trim().replace(/\s+/g, ' ');
  return Array.from(clean || 'file').slice(0, 180).join('');
}

/** Sanitizes a slash-separated cloud directory without flattening its hierarchy. */
export function cleanCloudFolderPath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part !== '' && part !== '.' && part !== '..')
    .map((part) => cleanFileName(part))
    .join('/');
}

/** Creates a collision-resistant, human-readable object name under the fixed Reelly? prefix. */
export function cloudBlobName(name: string, now = new Date(), folder = 'uploads'): string {
  const day = now.toISOString().slice(0, 10);
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const random = Math.random().toString(36).slice(2, 8);
  return `reelforge/${cleanCloudFolderPath(folder) || 'uploads'}/${day}/${stamp}-${random}-${cleanFileName(name)}`;
}

/** Builds an Azure blob URL while preserving the SAS query string. */
function blobUrl(connection: AzureBlobConnection, name: string): URL {
  const url = new URL(connection.containerUrl);
  const path = name.split('/').map(encodeURIComponent).join('/');
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${path}`;
  return url;
}

function uniqueUploadBlockPrefix(): Uint8Array {
  let value: string;
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    value = crypto.randomUUID().replace(/-/g, '');
  } else {
    value = `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`.slice(-32);
  }
  const hex = value.padStart(32, '0').slice(0, 32);
  const prefix = Uint8Array.from({ length: 6 }, (_, index) => parseInt(hex.slice(index * 2, index * 2 + 2), 16));
  // Legacy IDs were eight ASCII digits. Keep the decoded width at eight bytes while making
  // namespaced IDs unable to collide with a block staged by that older upload format.
  prefix[0] = 0x80 | (prefix[0] & 0x7f);
  return prefix;
}

function blockId(prefix: Uint8Array, index: number): string {
  const bytes = new Uint8Array(8);
  bytes.set(prefix);
  bytes[6] = index >>> 8;
  bytes[7] = index;
  return btoa(String.fromCharCode(...bytes));
}

const DROPPED = 'The connection to Azure dropped and didn\u2019t come back. Check the connection and try again.';

async function putBlock(connection: AzureBlobConnection, url: URL, chunk: Blob, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const headers = {
    ...await authorizationHeaders(connection),
    'Content-Type': chunk.type || 'application/octet-stream', 'x-ms-version': API_VERSION,
  };
  let response: Response;
  try {
    if (isNativeApp()) {
      const { nativePut } = await import('../../platform/native');
      response = await nativePut(url, chunk, { headers, signal });
    } else {
      response = await request(url, { method: 'PUT', headers, body: chunk, signal });
    }
  } catch (e) {
    if (isAbortError(e) || e instanceof CloudStorageError) throw e;
    // Reading the picked file failed (it was moved, or access to it ended); sending it again can't help.
    if (e instanceof DOMException) throw new CloudStorageError('Reelly? could not read this file any more. Choose it again and retry.', { cause: e });
    throw new CloudStorageError(DROPPED, { cause: e, code: 'network' });
  }
  throwIfAborted(signal);
  if (!response.ok) throw await azureFailure(response, connection, 'upload');
}

const isTransient = (error: unknown) =>
  error instanceof CloudStorageError && (error.code === 'network' || error.code === 'unavailable');

/** Resolves after `ms`, or rejects with an AbortError as soon as the signal fires. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

/**
 * Resolves once Reelly? is on screen and online. Android suspends an app whose screen is off, and a
 * request sent while it is away or offline would only fail again, so a retry waits for both.
 */
function whenReachable(signal?: AbortSignal): Promise<void> {
  if (typeof document === 'undefined' || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return Promise.resolve();
  }
  const away = () => document.visibilityState === 'hidden' || (typeof navigator !== 'undefined' && navigator.onLine === false);
  if (!away()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (away()) return;
      cleanup();
      resolve();
    };
    const stop = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => {
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('online', check);
      signal?.removeEventListener('abort', stop);
    };
    document.addEventListener('visibilitychange', check);
    window.addEventListener('online', check);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

/** Runs one request again after a dropped connection or a busy server. */
async function withRetries<T>(
  work: () => Promise<T>,
  options: Pick<UploadOptions, 'signal' | 'onRetry'>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!isTransient(error) || attempt > RETRY_DELAYS_MS.length) throw error;
      options.onRetry?.({ attempt, attempts: RETRY_DELAYS_MS.length, error: error as CloudStorageError });
      await pause(RETRY_DELAYS_MS[attempt - 1], options.signal);
      await whenReachable(options.signal);
    }
  }
}

/**
 * Uploads one file as an Azure Block Blob. Three-MiB blocks keep Android bridge
 * payloads bounded and expose useful progress; cancellation leaves only
 * uncommitted blocks, so no partial visible file is published. A block that fails on
 * the way is sent again, after the app is back on screen and online, so a dropped
 * connection or a phone that slept for a moment doesn't lose the upload.
 */
export async function uploadAzureBlob(
  connection: AzureBlobConnection,
  blob: Blob,
  fileName: string,
  options: UploadOptions = {},
): Promise<CloudUpload> {
  const name = cloudBlobName(fileName, new Date(), options.folder);
  return uploadAzureBlobAt(connection, blob, name, options);
}

/** Stages blocks at an exact granted blob path; never generates or moves a library object name. */
export async function uploadAzureBlobAt(
  connection: AzureBlobConnection,
  blob: Blob,
  name: string,
  options: UploadOptions = {},
): Promise<CloudUpload> {
  const blocks = Math.max(1, Math.ceil(blob.size / BLOCK_BYTES));
  if (blocks > MAX_BLOCKS) throw new CloudStorageError('This file is too large to upload as one Azure blob.');
  const target = blobUrl(connection, name);
  const ids: string[] = [];
  const uploadPrefix = uniqueUploadBlockPrefix();
  let uploaded = 0;
  let sent = 0;
  const send = (work: () => Promise<void>, corsCanMeanDropped: boolean) => withRetries(async () => {
    try {
      await work();
      sent++;
    } catch (error) {
      // Repeated block PUTs use the same request shape, so a later browser-level failure can be a dropped connection.
      // The final block-list commit has an extra x-ms-blob-content-type header and its CORS preflight is independent.
      if (corsCanMeanDropped && sent > 0 && error instanceof CloudStorageError && error.code === 'cors') {
        throw new CloudStorageError(DROPPED, { cause: error, code: 'network' });
      }
      throw error;
    }
  }, options);

  for (let index = 0; index < blocks; index++) {
    throwIfAborted(options.signal);
    const chunk = blob.slice(index * BLOCK_BYTES, Math.min(blob.size, (index + 1) * BLOCK_BYTES));
    const id = blockId(uploadPrefix, index);
    ids.push(id);
    const blockUrl = new URL(target);
    blockUrl.searchParams.set('comp', 'block');
    blockUrl.searchParams.set('blockid', id);
    await send(() => putBlock(connection, blockUrl, chunk, options.signal), true);
    uploaded += chunk.size;
    options.onProgress?.({ uploaded, total: blob.size, block: index + 1, blocks });
  }

  throwIfAborted(options.signal);
  const body = `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids.map((id) => `<Latest>${id}</Latest>`).join('')}</BlockList>`;
  const commitUrl = new URL(target);
  commitUrl.searchParams.set('comp', 'blocklist');
  await send(async () => {
    const response = await request(commitUrl, {
      method: 'PUT',
      headers: {
        ...await authorizationHeaders(connection),
        'Content-Type': 'application/xml',
        'x-ms-blob-content-type': blob.type || 'application/octet-stream',
        'x-ms-version': API_VERSION,
      },
      body,
      signal: options.signal,
    });
    if (!response.ok) throw await azureFailure(response, connection, 'upload');
  }, false);
  return { blobName: name, size: blob.size };
}

// ---------------------------------------------------------------------------
// Browsing and downloading

const LIST_PAGE = 200;
const DOWNLOAD_CHUNK = 4 * 1024 * 1024;
const DOWNLOAD_VERSION_RETRIES = 2;
/** Streamed bytes are folded into a Blob this often, so a big file isn't held in the JavaScript heap. */
const FLUSH_BYTES = 8 * 1024 * 1024;

/** A folder in the container. Azure has no real folders: these are shared name prefixes ending in "/". */
export interface CloudFolder {
  kind: 'folder';
  /** last segment, e.g. "exports" */
  name: string;
  /** full prefix, e.g. "reelforge/exports/" */
  path: string;
}

export interface CloudFile {
  kind: 'file';
  /** last segment of the blob name */
  name: string;
  /** full blob name, e.g. "reelforge/exports/2026-08-03/clip.mp4" */
  path: string;
  size: number;
  /** milliseconds since the epoch, or null when Azure sent no date */
  modified: number | null;
  contentType: string;
  /** Broker asset revision for shared-library activity identity. */
  assetVersion?: number;
}

export type CloudEntry = CloudFolder | CloudFile;

export interface CloudListing {
  /** the folder that was listed; "" is the container root */
  prefix: string;
  folders: CloudFolder[];
  files: CloudFile[];
  /** pass back as `marker` for the next page; null on the last page */
  nextMarker: string | null;
}

export interface ListOptions {
  /** folder to list, ending in "/"; "" or undefined is the container root */
  prefix?: string;
  /** "/" (the default) groups names into folders; null lists every blob below the prefix */
  delimiter?: '/' | null;
  marker?: string;
  pageSize?: number;
  signal?: AbortSignal;
}

export interface DownloadProgress {
  received: number;
  /** 0 when Azure didn't say how large the file is */
  total: number;
}

export interface DownloadOptions {
  /** size from the listing; gives progress and tells Android how many ranges to ask for */
  size?: number;
  contentType?: string;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
}

function reportDownloadProgress(options: DownloadOptions, received: number, total: number): void {
  throwIfAborted(options.signal);
  options.onProgress?.({ received, total });
  throwIfAborted(options.signal);
}

/** Listing needs Azure's List permission. A SAS says so in `sp`; a signed-in user's role is checked by Azure. */
export function canListCloudFiles(connection: AzureBlobConnection): boolean {
  if (connection.auth === 'microsoft') return true;
  return (new URL(connection.containerUrl).searchParams.get('sp')?.toLowerCase() ?? '').includes('l');
}

/** A direct, signed link for previews. Microsoft sign-in has no link form (it needs a header), so it gives null. */
export function signedBlobUrl(connection: AzureBlobConnection, name: string): string | null {
  return connection.auth === 'microsoft' ? null : blobUrl(connection, name).toString();
}

function transferError(status: number, connection: AzureBlobConnection, action: 'list' | 'download'): CloudStorageError {
  if (status === 401 || status === 403) {
    const listing = action === 'list';
    return connection.auth === 'microsoft'
      ? new CloudStorageError(
          `Azure would not let your signed-in user ${listing ? 'list this container' : 'read this file'}. Give your user or group Storage Blob Data Reader (or Contributor) on the container, then sign in again.`,
          { code: 'denied' },
        )
      : new CloudStorageError(
          `Azure rejected the SAS. It may have expired, or it may not allow ${listing ? 'listing' : 'reading'}. Generate a new container SAS with Read and List permissions.`,
          { code: 'denied' },
        );
  }
  if (status === 404) {
    return new CloudStorageError(
      action === 'list' ? 'Azure could not find this container or folder.' : 'This file is no longer in the container. Refresh the list.',
      { code: 'not-found' },
    );
  }
  if (status === 408 || status === 429 || status >= 500) {
    return new CloudStorageError('Azure Storage is busy or temporarily unavailable. Try again in a moment.', { code: 'unavailable' });
  }
  return new CloudStorageError(`Azure Storage returned HTTP ${status}. Check the container permissions and CORS settings.`);
}

async function requestHeaders(connection: AzureBlobConnection): Promise<Record<string, string>> {
  return { ...await authorizationHeaders(connection), 'x-ms-version': API_VERSION };
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Decodes the five XML entities and numeric references in one pass, so "&amp;lt;" stays "&lt;". */
function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
    if (body[0] !== '#') return XML_ENTITIES[body];
    const code = body[1] === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Reads the first `<tag>`: its decoded text, and whether Azure percent-encoded it (`Encoded="true"`). */
function readTag(xml: string, tag: string): { text: string; encoded: boolean } | null {
  const match = new RegExp(`<${tag}(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</${tag}>)`).exec(xml);
  if (!match) return null;
  return { text: decodeXml(match[2] ?? ''), encoded: /\bEncoded\s*=\s*["']true["']/.test(match[1] ?? '') };
}

function readName(xml: string): string | null {
  const name = readTag(xml, 'Name');
  if (!name) return null;
  if (!name.encoded) return name.text;
  try {
    return decodeURIComponent(name.text);
  } catch {
    return name.text;
  }
}

const lastSegment = (path: string) => path.replace(/\/$/, '').split('/').pop() ?? path;

/**
 * Reads an Azure "List Blobs" response. The XML is read by hand: Azure sends a flat, regular shape,
 * and a DOM parser isn't available everywhere this runs (workers, tests).
 */
export function parseBlobList(xml: string, prefix = ''): Omit<CloudListing, 'prefix'> {
  const folders: CloudFolder[] = [];
  const files: CloudFile[] = [];

  for (const [, inner] of xml.matchAll(/<BlobPrefix>([\s\S]*?)<\/BlobPrefix>/g)) {
    const path = readName(inner);
    if (path && path !== prefix) folders.push({ kind: 'folder', name: lastSegment(path), path });
  }

  for (const [, inner] of xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
    const path = readName(inner);
    // Tools that make "empty folders" leave a zero-byte blob named like the folder itself.
    if (!path || path === prefix || path.endsWith('/')) continue;
    const props = /<Properties>([\s\S]*?)<\/Properties>/.exec(inner)?.[1] ?? '';
    const modified = Date.parse(readTag(props, 'Last-Modified')?.text ?? '');
    files.push({
      kind: 'file',
      name: lastSegment(path),
      path,
      size: Number(readTag(props, 'Content-Length')?.text) || 0,
      modified: Number.isFinite(modified) ? modified : null,
      contentType: readTag(props, 'Content-Type')?.text ?? '',
    });
  }

  return { folders, files, nextMarker: readTag(xml, 'NextMarker')?.text || null };
}

/**
 * Lists one page of a folder. Azure returns blobs and, with the "/" delimiter, the folders directly
 * below the prefix. The caller pages through `nextMarker`.
 */
export async function listAzureBlobs(connection: AzureBlobConnection, options: ListOptions = {}): Promise<CloudListing> {
  throwIfAborted(options.signal);
  if (!canListCloudFiles(connection)) {
    throw new CloudStorageError(
      'This connection can\u2019t list files yet. Generate the container SAS with the List permission too, then reconnect.',
      { code: 'no-list-permission' },
    );
  }
  const prefix = options.prefix ?? '';
  const delimiter = options.delimiter === undefined ? '/' : options.delimiter;
  const url = new URL(connection.containerUrl);
  url.searchParams.set('restype', 'container');
  url.searchParams.set('comp', 'list');
  if (prefix) url.searchParams.set('prefix', prefix);
  if (delimiter) url.searchParams.set('delimiter', delimiter);
  if (options.marker) url.searchParams.set('marker', options.marker);
  url.searchParams.set('maxresults', String(options.pageSize ?? LIST_PAGE));

  const response = await request(url, { headers: await requestHeaders(connection), signal: options.signal });
  if (!response.ok) throw await azureFailure(response, connection, 'list');
  return { prefix, ...parseBlobList(await response.text(), prefix) };
}

/** Browsers stream the response into a Blob; each finished stretch is folded in so memory stays flat. */
async function streamBlob(connection: AzureBlobConnection, url: URL, options: DownloadOptions): Promise<Blob> {
  const response = await request(url, { headers: await requestHeaders(connection), signal: options.signal });
  if (!response.ok) throw await azureFailure(response, connection, 'download');
  const type = response.headers.get('content-type') || options.contentType || 'application/octet-stream';
  const total = Number(response.headers.get('content-length')) || options.size || 0;
  if (!response.body) {
    const whole = await response.blob();
    reportDownloadProgress(options, whole.size, whole.size);
    return new Blob([whole], { type });
  }

  const reader = response.body.getReader();
  let saved = new Blob([], { type });
  let queued: Uint8Array<ArrayBuffer>[] = [];
  let queuedBytes = 0;
  let received = 0;
  try {
    for (;;) {
      throwIfAborted(options.signal);
      const { done, value } = await reader.read();
      if (done) break;
      queued.push(value);
      queuedBytes += value.byteLength;
      received += value.byteLength;
      if (queuedBytes >= FLUSH_BYTES) {
        saved = new Blob([saved, ...queued], { type });
        queued = [];
        queuedBytes = 0;
      }
      reportDownloadProgress(options, received, total);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return queued.length ? new Blob([saved, ...queued], { type }) : saved;
}

function strongETag(value: string | null): string | null {
  const tag = value?.trim() ?? '';
  return tag.length >= 2 && tag.startsWith('"') && tag.endsWith('"') && !tag.slice(1, -1).includes('"')
    ? tag
    : null;
}

interface ContentRange {
  start: number;
  end: number;
  total: number | null;
}

function parseContentRange(value: string | null): ContentRange | null {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(value?.trim() ?? '');
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  if (total !== null && (!Number.isSafeInteger(total) || total <= end)) return null;
  return { start, end, total };
}

const DOWNLOAD_CHANGED =
  'This file changed while it was downloading. Refresh the list and try again.';
const DOWNLOAD_RANGE_INVALID =
  'Azure returned inconsistent byte ranges while downloading this file. Try again.';
const DOWNLOAD_ETAG_MISSING =
  'Azure did not provide a strong ETag for this file, so it cannot be safely downloaded in ranges. Refresh the list and try again.';

/**
 * The Android bridge returns a whole response as one base64 string, so a big file is asked for in
 * 4 MiB ranges. A server that ignores the range sends the whole file with a 200, which ends the loop.
 */
async function fetchRanges(connection: AzureBlobConnection, url: URL, options: DownloadOptions): Promise<Blob> {
  const type = options.contentType || 'application/octet-stream';
  for (let versionRetry = 0; ; versionRetry++) {
    let saved = new Blob([], { type });
    let received = 0;
    let total = options.size ?? 0;
    let etag: string | null = null;
    let changed = false;
    for (;;) {
      throwIfAborted(options.signal);
      const last = (total > 0 ? Math.min(total, received + DOWNLOAD_CHUNK) : received + DOWNLOAD_CHUNK) - 1;
      const conditionalETag: string | null = etag;
      const response = await withRetries(async () => {
        const headers: Record<string, string> = {
          ...await requestHeaders(connection),
          Range: `bytes=${received}-${last}`,
        };
        if (conditionalETag) headers['If-Match'] = conditionalETag;
        const result = await request(url, { headers, signal: options.signal });
        if (!result.ok && result.status !== 416 && !(conditionalETag && result.status === 412)) {
          throw await azureFailure(result, connection, 'download');
        }
        return result;
      }, options);

      if (conditionalETag && response.status === 412) {
        await response.body?.cancel().catch(() => undefined);
        changed = true;
        break;
      }
      // A range starting at or past the end of the file: an empty file, or we already have all of it.
      if (response.status === 416) {
        if (received > 0 && total > received) throw new CloudStorageError(DOWNLOAD_RANGE_INVALID);
        return saved;
      }
      if (!response.ok) throw await azureFailure(response, connection, 'download');

      const responseETag = strongETag(response.headers.get('etag'));
      if (conditionalETag && responseETag && responseETag !== conditionalETag) {
        await response.body?.cancel().catch(() => undefined);
        changed = true;
        break;
      }

      if (response.status === 200) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        throwIfAborted(options.signal);
        saved = new Blob([bytes], { type });
        reportDownloadProgress(options, bytes.byteLength, bytes.byteLength);
        return saved;
      }

      const range = parseContentRange(response.headers.get('content-range'));
      if (response.status !== 206 || !range || range.start !== received || range.end - range.start + 1 === 0) {
        throw new CloudStorageError(DOWNLOAD_RANGE_INVALID);
      }
      if (conditionalETag && total > 0 && range.total !== null && range.total !== total) {
        throw new CloudStorageError(DOWNLOAD_RANGE_INVALID);
      }
      const completesDownload = range.total !== null && range.end + 1 >= range.total;
      if (!etag && !completesDownload) {
        if (!responseETag) throw new CloudStorageError(DOWNLOAD_ETAG_MISSING);
        etag = responseETag;
      }
      if (range.total !== null) total = range.total;

      const bytes = new Uint8Array(await response.arrayBuffer());
      throwIfAborted(options.signal);
      if (bytes.byteLength !== range.end - range.start + 1) throw new CloudStorageError(DOWNLOAD_RANGE_INVALID);
      saved = new Blob([saved, bytes], { type });
      received += bytes.byteLength;
      reportDownloadProgress(options, received, total);
      if (completesDownload) return saved;
    }

    if (!changed) break;
    if (versionRetry >= DOWNLOAD_VERSION_RETRIES) throw new CloudStorageError(DOWNLOAD_CHANGED);
    reportDownloadProgress(options, 0, total);
  }
  throw new CloudStorageError(DOWNLOAD_CHANGED);
}

/** Downloads one blob with progress. Cancelling rejects with an `AbortError` and keeps nothing. */
export async function downloadAzureBlob(connection: AzureBlobConnection, name: string, options: DownloadOptions = {}): Promise<Blob> {
  throwIfAborted(options.signal);
  if (options.size === 0) {
    reportDownloadProgress(options, 0, 0);
    return new Blob([], { type: options.contentType || 'application/octet-stream' });
  }
  const url = blobUrl(connection, name);
  return isNativeApp() ? fetchRanges(connection, url, options) : streamBlob(connection, url, options);
}
