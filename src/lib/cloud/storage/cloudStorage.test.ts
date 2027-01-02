import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  keepMicrosoftSignIn,
  microsoftStorageHeaders,
  restoreMicrosoftSession,
  signInMicrosoft,
  signOutMicrosoft,
  supportsMicrosoftStorage,
  type MicrosoftSession,
} from '../authentication/azureIdentity';
import {
  CLOUD_STORAGE_KEY,
  CloudStorageError,
  canListCloudFiles,
  cloudBlobName,
  cloudConnectionRevision,
  connectMicrosoftStorage,
  disconnectCloudStorage,
  downloadAzureBlob,
  listAzureBlobs,
  parseAzureContainerUrl,
  parseBlobList,
  parseMicrosoftStorage,
  readCloudConnection,
  readMicrosoftStorageSettings,
  restoreCloudConnection,
  saveCloudConnection,
  signedBlobUrl,
  subscribeCloudConnection,
  testCloudConnection,
  uploadAzureBlob,
  uploadAzureBlobAt,
  type AzureMicrosoftConnection,
  type DownloadProgress,
  type UploadRetry,
} from './cloudStorage';
import { nativeFetch, nativePut } from '../../platform/native';

vi.mock('../authentication/azureIdentity', () => ({
  signInMicrosoft: vi.fn(async () => {}),
  signOutMicrosoft: vi.fn(async () => {}),
  microsoftStorageHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-access-token' })),
  keepMicrosoftSignIn: vi.fn(async () => false),
  restoreMicrosoftSession: vi.fn(async () => null),
  supportsMicrosoftStorage: vi.fn(() => false),
}));
vi.mock('../../platform/native', () => ({
  nativeFetch: vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 200 })),
  nativePut: vi.fn(async (_input: RequestInfo | URL, _body: Blob, _init?: RequestInit) => new Response(null, { status: 201 })),
}));

const FUTURE = '2099-01-02T03%3A04%3A05Z';
const SAS = `https://reelforge.blob.core.windows.net/backups?sv=2023-11-03&spr=https&st=2026-01-01T00%3A00%3A00Z&se=${FUTURE}&sr=c&sp=rcw&sig=fake-signature`;

class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

const native = () => ({ isNativePlatform: () => true });

beforeEach(() => {
  const sessionStorage = new MemoryStorage();
  const localStorage = new MemoryStorage();
  vi.stubGlobal('window', { sessionStorage, localStorage });
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('localStorage', localStorage);
});

afterEach(async () => {
  await disconnectCloudStorage();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const MICROSOFT = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  clientId: '22222222-2222-4222-8222-222222222222',
  containerUrl: 'https://reelforge.blob.core.windows.net/backups',
};
const SESSION_ONLY = { rememberDetails: false, staySignedIn: false };
const DETAILS_ONLY = { rememberDetails: true, staySignedIn: false };
const STAY_SIGNED_IN = { rememberDetails: true, staySignedIn: true };

describe('Microsoft storage connections', () => {
  it.each([
    [{ ...MICROSOFT, containerUrl: SAS }, /without a SAS/i],
    [{ ...MICROSOFT, clientId: 'not-an-application-id' }, /application \(client\) ID/i],
    [{ ...MICROSOFT, containerUrl: 'https://example.com/backups' }, /supported Azure/i],
    [{ ...MICROSOFT, containerUrl: MICROSOFT.containerUrl.replace('windows.net', 'usgovcloudapi.net') }, /public-cloud/i],
    [{ ...MICROSOFT, tenantId: 'contoso' }, /Leave it empty/i],
  ])('rejects invalid sign-in settings', (settings, message) => {
    expect(() => parseMicrosoftStorage(settings)).toThrow(message);
  });

  it('remembers only setup details and keeps the active connection in memory', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    const connection = await connectMicrosoftStorage(MICROSOFT, DETAILS_ONLY);

    expect(signInMicrosoft).toHaveBeenCalledWith(expect.objectContaining(MICROSOFT), undefined);
    expect(readCloudConnection()).toBe(connection);
    expect(readMicrosoftStorageSettings()).toEqual({ ...MICROSOFT, staySignedIn: false });
    expect(localStorage.getItem(CLOUD_STORAGE_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem('rf-microsoft-storage-settings')!)).toEqual({ ...MICROSOFT, staySignedIn: false });
    expect(keepMicrosoftSignIn).not.toHaveBeenCalled();

    await disconnectCloudStorage();
    expect(signOutMicrosoft).toHaveBeenCalled();
    expect(readCloudConnection()).toBeNull();
    expect(readMicrosoftStorageSettings()).toEqual({ ...MICROSOFT, staySignedIn: false });
  });

  it('treats details saved before staying signed in existed as a choice not to', () => {
    localStorage.setItem('rf-microsoft-storage-settings', JSON.stringify(MICROSOFT));
    expect(readMicrosoftStorageSettings()).toEqual({ ...MICROSOFT, staySignedIn: false });
  });

  it('keeps older direct setup that omitted the tenant and lets Azure discover it', () => {
    const legacy = { clientId: MICROSOFT.clientId, containerUrl: MICROSOFT.containerUrl };
    localStorage.setItem('rf-microsoft-storage-settings', JSON.stringify(legacy));
    expect(readMicrosoftStorageSettings()).toEqual({ ...MICROSOFT, tenantId: '', staySignedIn: false });
  });

  it('gets fresh authorization for verification, each block and the commit', async () => {
    for (let index = 0; index < 4; index++) {
      vi.mocked(microsoftStorageHeaders).mockResolvedValueOnce({ Authorization: `Bearer token-${index}` });
    }
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const connection = await connectMicrosoftStorage(MICROSOFT, SESSION_ONLY);
    await uploadAzureBlob(connection, new Blob([new Uint8Array(4 * 1024 * 1024)]), 'clip.mp4');

    expect(microsoftStorageHeaders).toHaveBeenCalledTimes(4);
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [index, [url, init]] of fetch.mock.calls.entries()) {
      expect(init?.headers).toMatchObject({ Authorization: `Bearer token-${index}` });
      expect(String(url)).not.toContain('sig=');
      expect(String(url)).not.toContain('test-access-token');
    }
    expect(readMicrosoftStorageSettings()).toBeNull();
  });

  it('authorizes native Android verification, binary blocks and the final commit', async () => {
    vi.stubGlobal('window', { ...window, Capacitor: { isNativePlatform: () => true } });
    const { nativeFetch, nativePut } = await import('../../platform/native');
    const connection = await connectMicrosoftStorage(MICROSOFT, SESSION_ONLY);
    const blob = new Blob(['video bytes'], { type: 'video/mp4' });
    await uploadAzureBlob(connection, blob, 'clip.mp4');

    expect(nativeFetch).toHaveBeenCalledWith(
      expect.any(URL), expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer test-access-token' }) }),
    );
    expect(nativePut).toHaveBeenCalledWith(
      expect.any(URL), expect.any(Blob), expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-access-token' }) }),
    );
    expect(nativeFetch).toHaveBeenLastCalledWith(
      expect.any(URL), expect.objectContaining({ method: 'PUT', headers: expect.objectContaining({ Authorization: 'Bearer test-access-token' }) }),
    );
  });

  it('clears native tokens and does not connect when storage denies the signed-in user', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 403 })));
    await expect(connectMicrosoftStorage(MICROSOFT, STAY_SIGNED_IN)).rejects.toThrow(/signed-in user or group has Storage Blob Data Contributor/i);
    expect(signOutMicrosoft).toHaveBeenCalled();
    expect(readCloudConnection()).toBeNull();
    expect(readMicrosoftStorageSettings()).toBeNull();
  });

  it('does not send an anonymous upload if refreshing a token fails', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    vi.mocked(microsoftStorageHeaders).mockRejectedValueOnce(new Error('Sign in again'));

    await expect(uploadAzureBlob(parseMicrosoftStorage(MICROSOFT), new Blob(['clip']), 'clip.mp4')).rejects.toThrow('Sign in again');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('clears tokens if cancelled after the browser returns', async () => {
    const controller = new AbortController();
    vi.mocked(signInMicrosoft).mockImplementationOnce(async () => { controller.abort(); });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    await expect(connectMicrosoftStorage(MICROSOFT, SESSION_ONLY, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(signOutMicrosoft).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(readCloudConnection()).toBeNull();
  });

  it('clears a kept sign-in if cancelled while Android saves it', async () => {
    const controller = new AbortController();
    let finishKeeping!: (kept: boolean) => void;
    vi.mocked(keepMicrosoftSignIn).mockReturnValueOnce(new Promise((resolve) => { finishKeeping = resolve; }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));

    const connecting = connectMicrosoftStorage(MICROSOFT, STAY_SIGNED_IN, controller.signal);
    await vi.waitFor(() => expect(keepMicrosoftSignIn).toHaveBeenCalledOnce());
    controller.abort();
    finishKeeping(true);

    await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
    expect(signOutMicrosoft).toHaveBeenCalled();
    expect(readCloudConnection()).toBeNull();
  });

  it('finds the directory (tenant) from Azure\u2019s sign-in challenge when it is left empty', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Headers(init?.headers).has('authorization')
      ? new Response(null, { status: 200 })
      : new Response('<Error><Code>NoAuthenticationInformation</Code></Error>', {
        status: 401,
        headers: { 'www-authenticate': `Bearer authorization_uri=https://login.microsoftonline.com/${MICROSOFT.tenantId}/oauth2/authorize resource_id=https://storage.azure.com` },
      }));
    vi.stubGlobal('fetch', fetch);

    const connection = await connectMicrosoftStorage({ ...MICROSOFT, tenantId: ' ' }, DETAILS_ONLY);

    expect(new URL(String(fetch.mock.calls[0][0])).search).toBe('?restype=container');
    expect(signInMicrosoft).toHaveBeenCalledWith(expect.objectContaining({ tenantId: MICROSOFT.tenantId }), undefined);
    expect(connection.tenantId).toBe(MICROSOFT.tenantId);
    // Saved as typed, so a container in another directory is looked up again next time.
    expect(readMicrosoftStorageSettings()).toEqual({ ...MICROSOFT, tenantId: '', staySignedIn: false });
  });

  it('explains when Azure doesn\u2019t name the directory, without opening sign-in', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    await expect(connectMicrosoftStorage({ ...MICROSOFT, tenantId: '' }, SESSION_ONLY)).rejects.toThrow(/Directory \(tenant\) ID under Advanced/);
    expect(signInMicrosoft).not.toHaveBeenCalled();
  });

  it('reports a storage firewall before opening sign-in', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 403, headers: { 'x-ms-error-code': 'AuthorizationFailure' } })));
    await expect(connectMicrosoftStorage({ ...MICROSOFT, tenantId: '' }, SESSION_ONLY)).rejects.toMatchObject({
      code: 'denied',
      message: expect.stringMatching(/Networking/),
    });
    expect(signInMicrosoft).not.toHaveBeenCalled();
  });

  it('keeps the sign-in on the phone only when asked to, and remembers that choice', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    vi.mocked(keepMicrosoftSignIn).mockResolvedValueOnce(true);
    expect(await connectMicrosoftStorage(MICROSOFT, STAY_SIGNED_IN)).toMatchObject({ remembered: true });
    expect(readMicrosoftStorageSettings()).toEqual({ ...MICROSOFT, staySignedIn: true });

    await disconnectCloudStorage();
    expect(await connectMicrosoftStorage(MICROSOFT, SESSION_ONLY)).toMatchObject({ remembered: false });
    expect(keepMicrosoftSignIn).toHaveBeenCalledOnce();
  });

  it('brings back a sign-in Android kept', async () => {
    vi.mocked(supportsMicrosoftStorage).mockReturnValueOnce(true);
    vi.mocked(restoreMicrosoftSession).mockResolvedValueOnce({ ...MICROSOFT, kept: true });

    const restored = await restoreCloudConnection();

    expect(restored).toMatchObject({ auth: 'microsoft', account: 'reelforge', container: 'backups', tenantId: MICROSOFT.tenantId, remembered: true });
    expect(readCloudConnection()).toBe(restored);
  });

  it('publishes a connection change when startup restores a kept sign-in', async () => {
    const events = new EventTarget();
    const sessionStorage = new MemoryStorage();
    const localStorage = new MemoryStorage();
    Object.assign(events, { sessionStorage, localStorage, Capacitor: { isNativePlatform: () => true } });
    vi.stubGlobal('window', events);
    vi.stubGlobal('sessionStorage', sessionStorage);
    vi.stubGlobal('localStorage', localStorage);
    vi.mocked(supportsMicrosoftStorage).mockReturnValueOnce(true);
    vi.mocked(restoreMicrosoftSession).mockResolvedValueOnce({ ...MICROSOFT, kept: true });
    const before = cloudConnectionRevision();
    const changed = vi.fn();
    const unsubscribe = subscribeCloudConnection(changed);

    try {
      await restoreCloudConnection();
      expect(cloudConnectionRevision()).toBeGreaterThan(before);
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it('doesn\u2019t let a slow restore bring back a sign-in that was disconnected meanwhile', async () => {
    vi.mocked(supportsMicrosoftStorage).mockReturnValueOnce(true);
    let finish!: (session: MicrosoftSession) => void;
    vi.mocked(restoreMicrosoftSession).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));

    const restoring = restoreCloudConnection();
    await disconnectCloudStorage();
    finish({ ...MICROSOFT, kept: true });

    expect(await restoring).toBeNull();
    expect(readCloudConnection()).toBeNull();
  });

  it('drops the connection when Android says the Microsoft sign-in has ended', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 201 })));
    const connection = await connectMicrosoftStorage(MICROSOFT, SESSION_ONLY);
    vi.mocked(microsoftStorageHeaders).mockRejectedValueOnce(Object.assign(new Error('ended'), { code: 'SIGNED_OUT' }));

    await expect(uploadAzureBlob(connection, new Blob(['clip']), 'clip.mp4')).rejects.toMatchObject({
      code: 'signed-out',
      message: expect.stringMatching(/Sign in again/),
    });
    expect(readCloudConnection()).toBeNull();
  });
});

describe('Azure container connections', () => {
  it('notifies subscribers about remembered connection changes and clears in another tab', () => {
    const events = new EventTarget();
    const sessionStorage = new MemoryStorage();
    const localStorage = new MemoryStorage();
    Object.assign(events, { sessionStorage, localStorage, Capacitor: native() });
    vi.stubGlobal('window', events);
    vi.stubGlobal('sessionStorage', sessionStorage);
    vi.stubGlobal('localStorage', localStorage);
    const changed = vi.fn();
    const unsubscribe = subscribeCloudConnection(changed);

    try {
      const event = Object.assign(new Event('storage'), {
        key: CLOUD_STORAGE_KEY,
        storageArea: localStorage,
      });
      events.dispatchEvent(event);

      expect(changed).toHaveBeenCalledOnce();
      expect(cloudConnectionRevision()).toBeGreaterThan(0);

      events.dispatchEvent(Object.assign(new Event('storage'), {
        key: null,
        storageArea: localStorage,
      }));
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it('ignores unrelated and session storage events', () => {
    const events = new EventTarget();
    const sessionStorage = new MemoryStorage();
    const localStorage = new MemoryStorage();
    Object.assign(events, { sessionStorage, localStorage, Capacitor: native() });
    vi.stubGlobal('window', events);
    vi.stubGlobal('sessionStorage', sessionStorage);
    vi.stubGlobal('localStorage', localStorage);
    const changed = vi.fn();
    const unsubscribe = subscribeCloudConnection(changed);

    try {
      events.dispatchEvent(Object.assign(new Event('storage'), {
        key: 'another-setting',
        storageArea: localStorage,
      }));
      events.dispatchEvent(Object.assign(new Event('storage'), {
        key: CLOUD_STORAGE_KEY,
        storageArea: sessionStorage,
      }));
      events.dispatchEvent(Object.assign(new Event('storage'), {
        key: null,
        storageArea: sessionStorage,
      }));
      expect(changed).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('invalidates conservatively when local storage becomes inaccessible but ignores known session events', () => {
    const events = new EventTarget();
    const sessionStorage = new MemoryStorage();
    const localStorage = new MemoryStorage();
    Object.assign(events, { Capacitor: native() });
    Object.defineProperties(events, {
      localStorage: { configurable: true, get: () => { throw new Error('blocked'); } },
      sessionStorage: { configurable: true, value: sessionStorage },
    });
    vi.stubGlobal('window', events);
    const changed = vi.fn();
    const unsubscribe = subscribeCloudConnection(changed);

    try {
      events.dispatchEvent(Object.assign(new Event('storage'), {
        key: CLOUD_STORAGE_KEY,
        storageArea: sessionStorage,
      }));
      expect(changed).not.toHaveBeenCalled();
      events.dispatchEvent(Object.assign(new Event('storage'), {
        key: CLOUD_STORAGE_KEY,
        storageArea: localStorage,
      }));
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it('does not disturb a session-only Microsoft connection for remembered SAS storage events', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    const sessionStorage = new MemoryStorage();
    const localStorage = new MemoryStorage();
    vi.stubGlobal('window', { sessionStorage, localStorage });
    vi.stubGlobal('sessionStorage', sessionStorage);
    vi.stubGlobal('localStorage', localStorage);
    const connection = await connectMicrosoftStorage(MICROSOFT, SESSION_ONLY);
    const events = new EventTarget();
    Object.assign(events, {
      sessionStorage,
      localStorage,
      Capacitor: native(),
    });
    vi.stubGlobal('window', events);

    const changed = vi.fn();
    const unsubscribe = subscribeCloudConnection(changed);
    try {
      events.dispatchEvent(Object.assign(new Event('storage'), {
        key: CLOUD_STORAGE_KEY,
        storageArea: localStorage,
      }));
      expect(changed).toHaveBeenCalledOnce();
      expect(readCloudConnection()).toEqual(connection);
    } finally {
      unsubscribe();
    }
  });

  it('extracts an account and container from a limited container SAS', () => {
    const connection = parseAzureContainerUrl(SAS);

    expect(connection).toMatchObject({
      provider: 'azure-blob',
      account: 'reelforge',
      container: 'backups',
      remembered: false,
    });
    expect(connection.expiresAt).toBe(Date.parse('2099-01-02T03:04:05Z'));
    expect(connection.containerUrl).toContain('sig=fake-signature');
  });

  it.each([
    ['public URL', 'https://reelforge.blob.core.windows.net/backups', /not signed/i],
    ['HTTP URL', SAS.replace('https:', 'http:'), /secure Azure HTTPS/i],
    ['account URL', SAS.replace('/backups?', '?'), /one container/i],
    ['blob URL', SAS.replace('/backups?', '/backups/file.mp4?'), /one container/i],
    ['wrong scope', SAS.replace('sr=c', 'sr=b'), /container SAS/i],
    ['missing permission', SAS.replace('sp=rcw', 'sp=rw'), /Read, Create and Write/i],
    ['expired SAS', SAS.replace(FUTURE, '2020-01-01T00%3A00%3A00Z'), /expired/i],
  ])('rejects a %s', (_, url, message) => {
    expect(() => parseAzureContainerUrl(url)).toThrow(message);
  });

  it('stores Android session connections separately from explicitly remembered connections', async () => {
    const sessionStorage = new MemoryStorage();
    const localStorage = new MemoryStorage();
    vi.stubGlobal('window', { sessionStorage, localStorage, Capacitor: native() });
    vi.stubGlobal('sessionStorage', sessionStorage);
    vi.stubGlobal('localStorage', localStorage);
    const connection = parseAzureContainerUrl(SAS);

    saveCloudConnection(connection, false);
    expect(readCloudConnection()).toMatchObject({ remembered: false });
    expect(sessionStorage.getItem(CLOUD_STORAGE_KEY)).toContain('fake-signature');
    expect(localStorage.getItem(CLOUD_STORAGE_KEY)).toBeNull();

    saveCloudConnection(connection, true);
    expect(readCloudConnection()).toMatchObject({ remembered: true });
    expect(sessionStorage.getItem(CLOUD_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(CLOUD_STORAGE_KEY)).toContain('fake-signature');

    await disconnectCloudStorage();
    expect(readCloudConnection()).toBeNull();
  });

  it('keeps browser SAS credentials in memory only even when remember was requested', () => {
    const connection = parseAzureContainerUrl(SAS);

    const saved = saveCloudConnection(connection, true);

    expect(saved.remembered).toBe(false);
    expect(readCloudConnection()).toEqual(saved);
    expect(sessionStorage.getItem(CLOUD_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(CLOUD_STORAGE_KEY)).toBeNull();
  });

  it('does not read a SAS left by an older browser version', () => {
    localStorage.setItem(CLOUD_STORAGE_KEY, JSON.stringify({
      version: 1,
      connection: parseAzureContainerUrl(SAS),
    }));

    expect(readCloudConnection()).toBeNull();
    expect(localStorage.getItem(CLOUD_STORAGE_KEY)).toBeNull();
  });

  it('uses a saved SAS instead of a Microsoft connection restored first', async () => {
    vi.mocked(supportsMicrosoftStorage).mockReturnValueOnce(true);
    vi.mocked(restoreMicrosoftSession).mockResolvedValueOnce({ ...MICROSOFT, kept: true });
    const restored = await restoreCloudConnection();
    expect(restored?.auth).toBe('microsoft');

    const saved = saveCloudConnection(parseAzureContainerUrl(SAS), false);

    expect(readCloudConnection()).toEqual(saved);
    expect(readCloudConnection()?.auth).not.toBe('microsoft');
  });

  it('discards an expired remembered connection', () => {
    const sessionStorage = new MemoryStorage();
    const localStorage = new MemoryStorage();
    vi.stubGlobal('window', { sessionStorage, localStorage, Capacitor: native() });
    vi.stubGlobal('sessionStorage', sessionStorage);
    vi.stubGlobal('localStorage', localStorage);
    // Each clock is explicit so the test never depends on the date it runs on.
    const stored = {
      version: 1,
      connection: parseAzureContainerUrl(
        SAS.replace(FUTURE, '2027-01-01T00%3A00%3A00Z'),
        Date.parse('2026-06-01T00:00:00Z'),
      ),
    };
    localStorage.setItem(CLOUD_STORAGE_KEY, JSON.stringify(stored));

    expect(readCloudConnection(Date.parse('2026-12-01T00:00:00Z'))).toMatchObject({ remembered: true });
    expect(readCloudConnection(Date.parse('2028-01-01T00:00:00Z'))).toBeNull();
    expect(localStorage.getItem(CLOUD_STORAGE_KEY)).toBeNull();
  });
});

describe('Azure requests', () => {
  it('verifies the container with a signed read that a container SAS allows', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);

    await testCloudConnection(parseAzureContainerUrl(SAS));

    const [input, init] = fetch.mock.calls[0];
    const url = new URL(String(input));
    expect(url.pathname).toBe('/backups/reelforge/.connection-check');
    expect(url.searchParams.get('restype')).toBeNull();
    expect(url.searchParams.get('sig')).toBe('fake-signature');
    expect(init).toMatchObject({ method: 'GET' });
  });

  it('accepts a missing check blob as proof the SAS can read', async () => {
    const notFound = '<?xml version="1.0" encoding="utf-8"?><Error><Code>BlobNotFound</Code><Message>The specified blob does not exist.</Message></Error>';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(notFound, { status: 404 })));
    await expect(testCloudConnection(parseAzureContainerUrl(SAS))).resolves.toBeUndefined();
  });

  it('stays cancelled when the check is aborted while its 404 body is read', async () => {
    const controller = new AbortController();
    const response = new Response('<Error><Code>BlobNotFound</Code></Error>', { status: 404 });
    vi.spyOn(response, 'text').mockImplementation(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    vi.stubGlobal('fetch', vi.fn(async () => response));
    await expect(testCloudConnection(parseAzureContainerUrl(SAS), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it.each([
    ['body', () => new Response('<?xml version="1.0" encoding="utf-8"?><Error><Code>ContainerNotFound</Code></Error>', { status: 404 })],
    ['header', () => new Response(null, { status: 404, headers: { 'x-ms-error-code': 'ContainerNotFound' } })],
  ])('reports a missing container from the error %s', async (_, response) => {
    vi.stubGlobal('fetch', vi.fn(async () => response()));
    await expect(testCloudConnection(parseAzureContainerUrl(SAS))).rejects.toThrow(/no container named/i);
  });

  it('turns a rejected SAS into an actionable error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 403 })));
    await expect(testCloudConnection(parseAzureContainerUrl(SAS))).rejects.toThrow(CloudStorageError);
    await expect(testCloudConnection(parseAzureContainerUrl(SAS))).rejects.toThrow(/Read, Create and Write/i);
  });

  it('uploads large files as ordered blocks and commits only the completed blob', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(null, { status: 201 });
    }));
    const connection = parseAzureContainerUrl(SAS);
    const blob = new Blob([new Uint8Array(4 * 1024 * 1024 + 1)], { type: 'video/mp4' });
    const progress: number[] = [];

    const result = await uploadAzureBlob(connection, blob, 'finished-video.mp4', {
      folder: 'exports',
      onProgress: ({ uploaded }) => progress.push(uploaded),
    });

    expect(result.blobName).toMatch(/^reelforge\/exports\/\d{4}-\d{2}-\d{2}\//);
    expect(calls).toHaveLength(3);
    expect(calls.filter(({ url }) => url.includes('comp=block&'))).toHaveLength(2);
    expect(calls[2].url).toContain('comp=blocklist');
    expect(calls[2].init.body).toContain('<Latest>');
    expect(progress.at(-1)).toBe(blob.size);
  });

  it('uses disjoint block IDs for concurrent uploads to the same fixed blob', async () => {
    const calls: string[] = [];
    const randomUUID = vi.fn()
      .mockReturnValueOnce('00010203-0405-0607-0809-0a0b0c0d0e0f')
      .mockReturnValueOnce('10111213-1415-1617-1819-1a1b1c1d1e1f');
    vi.stubGlobal('crypto', { randomUUID });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(null, { status: 201 });
    }));
    const connection = parseAzureContainerUrl(SAS);
    await uploadAzureBlobAt(connection, new Blob(['first']), 'backups/shared.rfbackup');
    await uploadAzureBlobAt(connection, new Blob(['second']), 'backups/shared.rfbackup');
    const ids = calls
      .filter((url) => url.includes('comp=block&'))
      .map((url) => new URL(url).searchParams.get('blockid')!)
      .filter(Boolean);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids.map((id) => atob(id).length)).toEqual([8, 8]);
  });

  it('keeps fallback block IDs compatible with the legacy 8-byte width', async () => {
    const calls: string[] = [];
    vi.stubGlobal('crypto', {});
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(null, { status: 201 });
    }));

    await uploadAzureBlobAt(parseAzureContainerUrl(SAS), new Blob(['backup']), 'backups/shared.rfbackup');

    const ids = calls
      .filter((url) => url.includes('comp=block&'))
      .map((url) => atob(new URL(url).searchParams.get('blockid')!));
    expect(ids).toHaveLength(1);
    expect(ids[0]).toHaveLength(8);
    expect(ids[0].charCodeAt(0)).toBeGreaterThanOrEqual(0x80);
  });

  it('keeps every block ID in an upload at the same decoded width', async () => {
    const calls: string[] = [];
    vi.stubGlobal('crypto', { randomUUID: () => '00010203-0405-0607-0809-0a0b0c0d0e0f' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(null, { status: 201 });
    }));

    await uploadAzureBlobAt(
      parseAzureContainerUrl(SAS),
      new Blob([new Uint8Array(4 * 1024 * 1024 + 1)]),
      'backups/shared.rfbackup',
    );

    const ids = calls
      .filter((url) => url.includes('comp=block&'))
      .map((url) => atob(new URL(url).searchParams.get('blockid')!));
    expect(ids).toHaveLength(2);
    expect(ids.map((id) => id.length)).toEqual([8, 8]);
    expect(ids[0].slice(0, 6)).toBe(ids[1].slice(0, 6));
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('does not publish a blob when upload is cancelled between blocks', async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(null, { status: 201 });
    }));

    await expect(
      uploadAzureBlob(parseAzureContainerUrl(SAS), new Blob([new Uint8Array(5 * 1024 * 1024)]), 'clip.mp4', {
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(calls).toHaveLength(1);
    expect(calls.some((url) => url.includes('comp=blocklist'))).toBe(false);
  });

  it('creates safe, readable object names', () => {
    const name = cloudBlobName('clip/with?#chars.mp4', new Date('2026-08-03T14:09:08Z'), 'my/uploads');
    expect(name).toMatch(/^reelforge\/my\/uploads\/2026-08-03\/20260803/);
    expect(name).toContain('clip_with__chars.mp4');
  });
});

const LIST_SAS = SAS.replace('sp=rcw', 'sp=racwl');

/** What a signed-in connection really looks like: a plain container URL with no SAS. */
const signedIn = (): AzureMicrosoftConnection => ({
  provider: 'azure-blob',
  auth: 'microsoft',
  containerUrl: MICROSOFT.containerUrl,
  account: 'reelforge',
  container: 'backups',
  connectedAt: 0,
  tenantId: MICROSOFT.tenantId,
  clientId: MICROSOFT.clientId,
  remembered: false,
});

const listXml = (blobs: string, marker = '') =>
  `<?xml version="1.0" encoding="utf-8"?><EnumerationResults ServiceEndpoint="https://reelforge.blob.core.windows.net/" ContainerName="backups"><Blobs>${blobs}</Blobs>${marker ? `<NextMarker>${marker}</NextMarker>` : '<NextMarker />'}</EnumerationResults>`;

const blobXml = (name: string, size: number, type = 'video/mp4', modified = 'Mon, 03 Aug 2026 14:09:08 GMT') =>
  `<Blob><Name>${name}</Name><Properties><Last-Modified>${modified}</Last-Modified><Content-Length>${size}</Content-Length><Content-Type>${type}</Content-Type><Content-Encoding /></Properties></Blob>`;

describe('Azure file listing', () => {
  it('lists files only when the connection can list', () => {
    expect(canListCloudFiles(parseAzureContainerUrl(SAS))).toBe(false);
    expect(canListCloudFiles(parseAzureContainerUrl(LIST_SAS))).toBe(true);
    expect(canListCloudFiles(signedIn())).toBe(true);
  });

  it('explains the missing List permission without sending a request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(listAzureBlobs(parseAzureContainerUrl(SAS))).rejects.toMatchObject({
      name: 'CloudStorageError',
      code: 'no-list-permission',
      message: expect.stringMatching(/List permission/i),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('asks Azure for one folder with the signed request and reads folders and files', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(listXml(
      `<BlobPrefix><Name>reelforge/exports/</Name></BlobPrefix>${blobXml('reelforge/final.mp4', 2048)}`,
      'next-page',
    ), { status: 200 }));
    vi.stubGlobal('fetch', fetch);

    const listing = await listAzureBlobs(parseAzureContainerUrl(LIST_SAS), { prefix: 'reelforge/', marker: 'abc' });

    const [input, init] = fetch.mock.calls[0];
    const url = new URL(String(input));
    expect(url.searchParams.get('restype')).toBe('container');
    expect(url.searchParams.get('comp')).toBe('list');
    expect(url.searchParams.get('prefix')).toBe('reelforge/');
    expect(url.searchParams.get('delimiter')).toBe('/');
    expect(url.searchParams.get('marker')).toBe('abc');
    expect(url.searchParams.get('maxresults')).toBe('200');
    expect(url.searchParams.get('sig')).toBe('fake-signature');
    expect(init?.headers).toMatchObject({ 'x-ms-version': expect.any(String) });
    expect(listing).toEqual({
      prefix: 'reelforge/',
      folders: [{ kind: 'folder', name: 'exports', path: 'reelforge/exports/' }],
      files: [{ kind: 'file', name: 'final.mp4', path: 'reelforge/final.mp4', size: 2048, modified: Date.UTC(2026, 7, 3, 14, 9, 8), contentType: 'video/mp4' }],
      nextMarker: 'next-page',
    });
  });

  it('lists every file below a folder without grouping when the delimiter is dropped', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) => new Response(listXml(blobXml('a/b/c.mp4', 1)), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    await listAzureBlobs(parseAzureContainerUrl(LIST_SAS), { delimiter: null, pageSize: 50 });
    const url = new URL(String(fetch.mock.calls[0][0]));
    expect(url.searchParams.has('delimiter')).toBe(false);
    expect(url.searchParams.has('prefix')).toBe(false);
    expect(url.searchParams.get('maxresults')).toBe('50');
  });

  it('sends the signed-in user\u2019s token instead of a SAS', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    const connection = await connectMicrosoftStorage(MICROSOFT, SESSION_ONLY);
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(listXml(''), { status: 200 }));
    vi.stubGlobal('fetch', fetch);

    await listAzureBlobs(connection);

    expect(String(fetch.mock.calls[0][0])).not.toContain('sig=');
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer test-access-token' });
  });

  it.each([
    [403, 'sas', 'denied', /Read and List/],
    [403, 'microsoft', 'denied', /Storage Blob Data Reader/],
    [404, 'sas', 'not-found', /could not find/],
    [503, 'sas', 'unavailable', /busy or temporarily unavailable/],
  ] as const)('maps HTTP %i for a %s connection to a specific error', async (status, auth, code, message) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })));
    const connection = auth === 'sas' ? parseAzureContainerUrl(LIST_SAS) : signedIn();
    await expect(listAzureBlobs(connection)).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
  });

  it('names the origin to allow when the browser blocks the request', async () => {
    vi.stubGlobal('window', { ...window, location: { origin: 'https://app.example' } });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await expect(listAzureBlobs(parseAzureContainerUrl(LIST_SAS))).rejects.toMatchObject({
      code: 'cors',
      message: expect.stringContaining('https://app.example'),
    });
  });

  it('stops before the request when already cancelled', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    controller.abort();
    await expect(listAzureBlobs(parseAzureContainerUrl(LIST_SAS), { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('Azure list parsing', () => {
  it('decodes names, escapes and percent-encoded names', () => {
    const { files, folders } = parseBlobList(listXml(
      `<BlobPrefix><Name>caf&#233;/</Name></BlobPrefix>`
      + `<Blob><Name>Tom &amp; Jerry &lt;1&gt;.mp4</Name><Properties><Content-Length>5</Content-Length></Properties></Blob>`
      + `<Blob><Name Encoded="true">odd%01name%20here.mp4</Name><Properties><Content-Length>6</Content-Length></Properties></Blob>`
      + `<Blob><Name>&amp;lt;.txt</Name></Blob>`,
    ));
    expect(folders).toEqual([{ kind: 'folder', name: 'caf\u00e9', path: 'caf\u00e9/' }]);
    expect(files.map((file) => file.name)).toEqual(['Tom & Jerry <1>.mp4', 'odd\u0001name here.mp4', '&lt;.txt']);
    expect(files[2]).toMatchObject({ size: 0, modified: null, contentType: '' });
  });

  it('skips the folder marker blobs that other tools create', () => {
    const { files } = parseBlobList(listXml(
      `${blobXml('reelforge/exports/', 0)}${blobXml('reelforge/exports', 0, 'application/octet-stream')}${blobXml('reelforge/exports/a.mp4', 9)}`,
    ), 'reelforge/exports');
    expect(files.map((file) => file.path)).toEqual(['reelforge/exports/a.mp4']);
  });

  it('treats an empty or missing NextMarker as the last page', () => {
    expect(parseBlobList(listXml(blobXml('a.mp4', 1))).nextMarker).toBeNull();
    expect(parseBlobList('<EnumerationResults><Blobs /></EnumerationResults>')).toEqual({ folders: [], files: [], nextMarker: null });
  });

  it('keeps the file name\u2019s last segment for a nested path', () => {
    const [file] = parseBlobList(listXml(blobXml('reelforge/exports/2026-08-03/clip.mp4', 3))).files;
    expect(file).toMatchObject({ name: 'clip.mp4', path: 'reelforge/exports/2026-08-03/clip.mp4' });
  });
});

describe('Azure downloads', () => {
  const stream = (chunks: Uint8Array<ArrayBuffer>[], headers: Record<string, string> = {}) => new Response(
    new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    { status: 200, headers },
  );

  it('builds a signed link only for a SAS connection', async () => {
    const url = signedBlobUrl(parseAzureContainerUrl(LIST_SAS), 'reelforge/my clip #1.mp4');
    expect(url).toContain('/backups/reelforge/my%20clip%20%231.mp4?');
    expect(url).toContain('sig=fake-signature');
    expect(signedBlobUrl(signedIn(), 'a.mp4')).toBeNull();
  });

  it('streams a browser download with progress and keeps the content type', async () => {
    const chunks = [new Uint8Array(5 * 1024 * 1024).fill(1), new Uint8Array(5 * 1024 * 1024).fill(2), new Uint8Array(10).fill(3)];
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      stream(chunks, { 'content-type': 'video/mp4', 'content-length': String(total) }));
    vi.stubGlobal('fetch', fetch);
    const progress: DownloadProgress[] = [];

    const blob = await downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'reelforge/my clip.mp4', {
      onProgress: (update) => progress.push(update),
    });

    expect(String(fetch.mock.calls[0][0])).toContain('/backups/reelforge/my%20clip.mp4?');
    expect(blob.size).toBe(total);
    expect(blob.type).toBe('video/mp4');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect([bytes[0], bytes[5 * 1024 * 1024], bytes[total - 1]]).toEqual([1, 2, 3]);
    expect(progress.map((update) => update.received)).toEqual([5 * 1024 * 1024, 10 * 1024 * 1024, total]);
    expect(progress.every((update) => update.total === total)).toBe(true);
  });

  it('falls back to the listed size and type when Azure omits them', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => stream([new Uint8Array(4)])));
    const progress: DownloadProgress[] = [];
    const blob = await downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'a.mp4', {
      size: 4, contentType: 'video/mp4', onProgress: (update) => progress.push(update),
    });
    expect(blob.type).toBe('video/mp4');
    expect(progress).toEqual([{ received: 4, total: 4 }]);
  });

  it('does not ask Azure for an empty file', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const blob = await downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'empty.txt', { size: 0, contentType: 'text/plain' });
    expect(blob.size).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops and keeps nothing when cancelled mid-download', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => stream([new Uint8Array(8), new Uint8Array(8), new Uint8Array(8)])));
    const controller = new AbortController();
    const seen: number[] = [];
    await expect(downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'a.mp4', {
      signal: controller.signal,
      onProgress: ({ received }) => {
        seen.push(received);
        controller.abort();
      },
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(seen).toEqual([8]);
  });

  it.each([
    [404, 'not-found', /no longer in the container/],
    [403, 'denied', /Read and List/],
  ] as const)('explains HTTP %i for a file', async (status, code, message) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })));
    await expect(downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'gone.mp4')).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
  });

  describe('on Android', () => {
    afterEach(() => vi.mocked(nativeFetch).mockReset());

    const native = () => vi.stubGlobal('window', { ...window, Capacitor: { isNativePlatform: () => true } });

    it('asks for 4 MiB ranges and joins them in order', async () => {
      native();
      const source = new Uint8Array(4 * 1024 * 1024 + 100).map((_, i) => i % 251);
      const ranges: string[] = [];
      const conditions: (string | null)[] = [];
      vi.mocked(nativeFetch).mockImplementation(async (_input, init) => {
        const [, from, to] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range') ?? '')!;
        ranges.push(`${from}-${to}`);
        conditions.push(new Headers(init?.headers).get('if-match'));
        const end = Math.min(Number(to), source.length - 1);
        return new Response(source.slice(Number(from), end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${from}-${end}/${source.length}`, etag: '"stable"' },
        });
      });
      const progress: DownloadProgress[] = [];

      const blob = await downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'reelforge/clip.mp4', {
        size: source.length, contentType: 'video/mp4', onProgress: (update) => progress.push(update),
      });

      expect(ranges).toEqual([`0-${4 * 1024 * 1024 - 1}`, `${4 * 1024 * 1024}-${source.length - 1}`]);
      expect(conditions).toEqual([null, '"stable"']);
      expect(blob.type).toBe('video/mp4');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      expect(bytes.length).toBe(source.length);
      expect(bytes.every((value, index) => value === source[index])).toBe(true);
      expect(progress.at(-1)).toEqual({ received: source.length, total: source.length });
    });

    it('learns the size from Content-Range when the listing has none', async () => {
      native();
      const source = new Uint8Array(6 * 1024 * 1024).fill(7);
      const ranges: string[] = [];
      vi.mocked(nativeFetch).mockImplementation(async (_input, init) => {
        const [, from, to] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range') ?? '')!;
        ranges.push(`${from}-${to}`);
        const end = Math.min(Number(to), source.length - 1);
        return new Response(source.slice(Number(from), end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${from}-${end}/${source.length}`, etag: '"stable"' },
        });
      });
      const blob = await downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'a.mp4');
      expect(blob.size).toBe(source.length);
      expect(ranges).toHaveLength(2);
    });

    it('continues partial range responses and pins each later request', async () => {
      native();
      const source = new Uint8Array([1, 2, 3, 4, 5, 6]);
      const ranges: string[] = [];
      const conditions: (string | null)[] = [];
      vi.mocked(nativeFetch).mockImplementation(async (_input, init) => {
        const headers = new Headers(init?.headers);
        const [, from, to] = /bytes=(\d+)-(\d+)/.exec(headers.get('range') ?? '')!;
        ranges.push(`${from}-${to}`);
        conditions.push(headers.get('if-match'));
        const end = Number(from) === 0 ? 1 : Number(to);
        return new Response(source.slice(Number(from), end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${from}-${end}/${source.length}`, etag: '"stable"' },
        });
      });

      const blob = await downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'a.bin', { size: source.length });

      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(source);
      expect(ranges).toEqual(['0-5', '2-5']);
      expect(conditions).toEqual([null, '"stable"']);
    });

    it('restarts from the beginning after an ETag precondition fails', async () => {
      native();
      const oldBytes = new Uint8Array([1, 1, 1, 1, 1]);
      const newBytes = new Uint8Array([2, 2, 2, 2, 2]);
      let call = 0;
      vi.mocked(nativeFetch).mockImplementation(async () => {
        call++;
        if (call === 1) {
          return new Response(oldBytes.slice(0, 2), {
            status: 206,
            headers: { 'content-range': 'bytes 0-1/5', etag: '"old"' },
          });
        }
        if (call === 2) return new Response(null, { status: 412 });
        if (call === 3) {
          return new Response(newBytes.slice(0, 3), {
            status: 206,
            headers: { 'content-range': 'bytes 0-2/5', etag: '"new"' },
          });
        }
        return new Response(newBytes.slice(3), {
          status: 206,
          headers: { 'content-range': 'bytes 3-4/5', etag: '"new"' },
        });
      });
      const progress: DownloadProgress[] = [];

      const blob = await downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'a.bin', {
        size: 5, onProgress: (update) => progress.push(update),
      });

      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(newBytes);
      const calls = vi.mocked(nativeFetch).mock.calls;
      expect(calls.map(([, init]) => new Headers(init?.headers).get('if-match'))).toEqual([
        null, '"old"', null, '"new"',
      ]);
      expect(calls.map(([, init]) => new Headers(init?.headers).get('range'))).toEqual([
        'bytes=0-4', 'bytes=2-4', 'bytes=0-4', 'bytes=3-4',
      ]);
      expect(progress).toEqual([
        { received: 2, total: 5 },
        { received: 0, total: 5 },
        { received: 3, total: 5 },
        { received: 5, total: 5 },
      ]);
    });

    it.each([
      ['missing', null],
      ['weak', 'W/"weak"'],
    ])('rejects a %s ETag before requesting another range', async (_kind, etag) => {
      native();
      vi.mocked(nativeFetch).mockImplementation(async () => new Response(new Uint8Array([1, 2]), {
        status: 206,
        headers: {
          'content-range': 'bytes 0-1/5',
          ...(etag ? { etag } : {}),
        },
      }));

      await expect(downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'a.bin', { size: 5 }))
        .rejects.toThrow(/strong ETag/i);
      expect(nativeFetch).toHaveBeenCalledOnce();
    });

    it('retries a dropped range without adding duplicate bytes or progress', async () => {
      vi.useFakeTimers();
      try {
        native();
        vi.mocked(nativeFetch)
          .mockImplementationOnce(async () => new Response(new Uint8Array([1, 2]), {
            status: 206,
            headers: { 'content-range': 'bytes 0-1/5', etag: '"stable"' },
          }))
          .mockRejectedValueOnce(Object.assign(new Error('Software caused connection abort'), { code: 'SocketException' }))
          .mockImplementationOnce(async () => new Response(new Uint8Array([3, 4, 5]), {
            status: 206,
            headers: { 'content-range': 'bytes 2-4/5', etag: '"stable"' },
          }));
        const progress: DownloadProgress[] = [];

        const download = downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'a.bin', {
          size: 5, onProgress: (update) => progress.push(update),
        });
        await vi.runAllTimersAsync();
        const blob = await download;

        expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
        expect(nativeFetch).toHaveBeenCalledTimes(3);
        expect(vi.mocked(nativeFetch).mock.calls.map(([, init]) => new Headers(init?.headers).get('if-match'))).toEqual([
          null, '"stable"', '"stable"',
        ]);
        expect(progress).toEqual([{ received: 2, total: 5 }, { received: 5, total: 5 }]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('honours cancellation from a ranged download progress callback', async () => {
      native();
      vi.mocked(nativeFetch).mockImplementation(async () => new Response(new Uint8Array([1, 2]), {
        status: 206,
        headers: { 'content-range': 'bytes 0-1/2' },
      }));
      const controller = new AbortController();
      const progress: DownloadProgress[] = [];

      await expect(downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'a.bin', {
        size: 2,
        signal: controller.signal,
        onProgress: (update) => {
          progress.push(update);
          controller.abort();
        },
      })).rejects.toMatchObject({ name: 'AbortError' });
      expect(progress).toEqual([{ received: 2, total: 2 }]);
    });

    it('takes the whole body when the server ignores the range', async () => {
      native();
      vi.mocked(nativeFetch).mockImplementation(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
      const blob = await downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'a.bin', { contentType: 'application/octet-stream' });
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
      expect(vi.mocked(nativeFetch)).toHaveBeenCalledTimes(1);
    });

    it('ends cleanly when the range starts past the end', async () => {
      native();
      vi.mocked(nativeFetch).mockImplementation(async () => new Response(null, { status: 416 }));
      expect((await downloadAzureBlob(parseAzureContainerUrl(LIST_SAS), 'a.bin')).size).toBe(0);
    });

    it('sends the signed-in user\u2019s token with every range', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
      const connection = await connectMicrosoftStorage(MICROSOFT, SESSION_ONLY);
      native();
      vi.mocked(nativeFetch).mockImplementation(async () => new Response(new Uint8Array(2), { status: 206, headers: { 'content-range': 'bytes 0-1/2' } }));
      await downloadAzureBlob(connection, 'a.bin', { size: 2 });
      expect(vi.mocked(nativeFetch).mock.calls[0][1]?.headers).toMatchObject({
        Authorization: 'Bearer test-access-token',
        Range: 'bytes=0-1',
      });
    });
  });
});

describe('Azure refusals', () => {
  afterEach(() => vi.mocked(nativeFetch).mockReset());

  it.each([
    [
      'Shared Key turned off, named only in the body',
      () => new Response('<?xml version="1.0"?><Error><Code>KeyBasedAuthenticationNotPermitted</Code><Message>Key based authentication is not permitted on this storage account.</Message></Error>', { status: 403 }),
      'denied',
      /Shared Key access turned off/,
    ],
    ['a storage firewall', () => new Response(null, { status: 403, headers: { 'x-ms-error-code': 'AuthorizationFailure' } }), 'denied', /Networking/],
    ['a missing container', () => new Response(null, { status: 404, headers: { 'x-ms-error-code': 'ContainerNotFound' } }), 'not-found', /no container named \u201cbackups\u201d/],
    ['a damaged SAS', () => new Response(null, { status: 403, headers: { 'x-ms-error-code': 'AuthenticationFailed' } }), 'denied', /paste the whole URL/],
  ] as const)('explains %s when connecting', async (_, response, code, message) => {
    vi.stubGlobal('fetch', vi.fn(async () => response()));
    await expect(testCloudConnection(parseAzureContainerUrl(SAS))).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
  });

  it('points a Microsoft sign-in from another directory at the tenant ID', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401, headers: { 'x-ms-error-code': 'InvalidAuthenticationInfo' } })));
    await expect(testCloudConnection(signedIn())).rejects.toThrow(/Directory \(tenant\) ID empty/);
  });

  it('names a storage account Android can\u2019t find', async () => {
    vi.stubGlobal('window', { ...window, Capacitor: { isNativePlatform: () => true } });
    vi.mocked(nativeFetch).mockRejectedValueOnce(Object.assign(new Error('Unable to resolve host'), { code: 'UnknownHostException' }));
    await expect(testCloudConnection(parseAzureContainerUrl(SAS))).rejects.toThrow(/couldn\u2019t find reelforge\.blob\.core\.windows\.net/);
  });
});

describe('Azure upload retries', () => {
  const native = () => vi.stubGlobal('window', { ...window, Capacitor: { isNativePlatform: () => true } });
  const dropped = () => Object.assign(new Error('Software caused connection abort'), { code: 'SocketException' });
  const created = async () => new Response(null, { status: 201 });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(nativePut).mockReset();
    vi.mocked(nativeFetch).mockReset();
  });

  it('sends a dropped block again and finishes the upload', async () => {
    native();
    vi.mocked(nativePut).mockRejectedValueOnce(dropped()).mockImplementation(created);
    vi.mocked(nativeFetch).mockImplementation(created);
    const retries: UploadRetry[] = [];

    const upload = uploadAzureBlob(parseAzureContainerUrl(SAS), new Blob([new Uint8Array(4 * 1024 * 1024)]), 'clip.mp4', {
      onRetry: (retry) => retries.push(retry),
    });
    await vi.runAllTimersAsync();

    await expect(upload).resolves.toMatchObject({ size: 4 * 1024 * 1024 });
    const blocks = vi.mocked(nativePut).mock.calls.map(([url]) => new URL(String(url)).searchParams.get('blockid'));
    expect(blocks).toHaveLength(3);
    expect(new Set(blocks).size).toBe(2);
    expect(blocks).not.toContain(btoa('00000000'));
    expect(blocks.map((id) => atob(id!)).every((id) => id.length === 8)).toBe(true);
    expect(retries).toEqual([expect.objectContaining({ attempt: 1, error: expect.objectContaining({ code: 'network' }) })]);
    const [commitUrl, commit] = vi.mocked(nativeFetch).mock.calls.at(-1)!;
    expect(String(commitUrl)).toContain('comp=blocklist');
    expect(String(commit?.body).match(/<Latest>/g)).toHaveLength(2);
  });

  it('gives up when the connection stays down', async () => {
    native();
    vi.mocked(nativePut).mockImplementation(async () => { throw dropped(); });
    const retries: UploadRetry[] = [];

    const upload = uploadAzureBlob(parseAzureContainerUrl(SAS), new Blob(['clip']), 'clip.mp4', { onRetry: (retry) => retries.push(retry) });
    const failed = expect(upload).rejects.toMatchObject({ code: 'network', message: expect.stringMatching(/dropped/) });
    await vi.runAllTimersAsync();

    await failed;
    expect(retries.map(({ attempt }) => attempt)).toEqual([1, 2, 3, 4, 5]);
    expect(nativePut).toHaveBeenCalledTimes(6);
  });

  it('waits out a busy server before committing again', async () => {
    let commits = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('comp=blocklist') && commits++ === 0 ? new Response(null, { status: 503 }) : new Response(null, { status: 201 })));
    const retries: UploadRetry[] = [];

    const upload = uploadAzureBlob(parseAzureContainerUrl(SAS), new Blob(['clip']), 'clip.mp4', { onRetry: (retry) => retries.push(retry) });
    await vi.runAllTimersAsync();

    await expect(upload).resolves.toMatchObject({ size: 4 });
    expect(commits).toBe(2);
    expect(retries).toEqual([expect.objectContaining({ error: expect.objectContaining({ code: 'unavailable' }) })]);
  });

  it('tries again when Microsoft can\u2019t be reached to renew access', async () => {
    vi.stubGlobal('fetch', vi.fn(created));
    vi.mocked(microsoftStorageHeaders).mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'NETWORK' }));
    const onRetry = vi.fn();

    const upload = uploadAzureBlob(signedIn(), new Blob(['clip']), 'clip.mp4', { onRetry });
    await vi.runAllTimersAsync();

    await expect(upload).resolves.toMatchObject({ size: 4 });
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('doesn\u2019t repeat a request Azure refused', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 403 }));
    vi.stubGlobal('fetch', fetch);
    const onRetry = vi.fn();

    await expect(uploadAzureBlob(parseAzureContainerUrl(SAS), new Blob(['clip']), 'clip.mp4', { onRetry })).rejects.toMatchObject({ code: 'denied' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('stops at once when cancelled while waiting to retry', async () => {
    native();
    vi.mocked(nativePut).mockImplementation(async () => { throw dropped(); });
    const controller = new AbortController();

    await expect(uploadAzureBlob(parseAzureContainerUrl(SAS), new Blob(['clip']), 'clip.mp4', {
      signal: controller.signal,
      onRetry: () => controller.abort(),
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(nativePut).toHaveBeenCalledOnce();
  });

  it('treats a browser failure after a block went through as a dropped connection, not CORS', async () => {
    vi.stubGlobal('window', { ...window, location: { origin: 'https://app.example' } });
    let blocks = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('comp=block&') && ++blocks === 2) throw new TypeError('Failed to fetch');
      return new Response(null, { status: 201 });
    }));
    const onRetry = vi.fn();

    const upload = uploadAzureBlob(parseAzureContainerUrl(SAS), new Blob([new Uint8Array(4 * 1024 * 1024)]), 'clip.mp4', { onRetry });
    await vi.runAllTimersAsync();

    await expect(upload).resolves.toBeDefined();
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ error: expect.objectContaining({ code: 'network' }) }));
  });

  it('reports CORS when a browser can\u2019t send the first block', async () => {
    vi.stubGlobal('window', { ...window, location: { origin: 'https://app.example' } });
    const fetch = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    vi.stubGlobal('fetch', fetch);

    await expect(uploadAzureBlob(parseAzureContainerUrl(SAS), new Blob(['clip']), 'clip.mp4')).rejects.toMatchObject({ code: 'cors' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not mislabel or retry a CORS refusal on the final block-list commit', async () => {
    vi.stubGlobal('window', { ...window, location: { origin: 'https://app.example' } });
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('comp=blocklist')) throw new TypeError('Failed to fetch');
      return new Response(null, { status: 201 });
    });
    vi.stubGlobal('fetch', fetch);
    const onRetry = vi.fn();

    await expect(
      uploadAzureBlob(parseAzureContainerUrl(SAS), new Blob(['clip']), 'clip.mp4', { onRetry }),
    ).rejects.toMatchObject({ code: 'cors', message: expect.stringMatching(/browser blocked the Azure request/i) });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(onRetry).not.toHaveBeenCalled();
  });
});
