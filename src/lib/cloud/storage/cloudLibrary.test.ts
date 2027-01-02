import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  connectLibrary, disconnectLibrary, hashLibraryBlob, listLibrary, parseLibraryGrant, parseLibrarySetup,
  readLibraryConnection, restoreLibraryConnection, uploadLibraryReel, downloadLibraryFile, signedLibraryUrl,
  isLibraryRemovalPending, isLibrarySettingsTrusted, trustLibrarySettings,
  type LibraryAsset, type LibraryConnection,
} from './cloudLibrary';
import { microsoftStorageHeaders, restoreMicrosoftSession, signInMicrosoft, signOutMicrosoft, supportsMicrosoftStorage } from '../authentication/azureIdentity';
import { CLOUD_STORAGE_KEY, disconnectCloudStorage, parseAzureContainerUrl, readCloudConnection, restoreCloudConnection, saveCloudConnection } from './cloudStorage';

const harness = vi.hoisted(() => ({ native: false }));

vi.mock('../authentication/azureIdentity', () => ({
  supportsMicrosoftStorage: vi.fn(() => true),
  signInMicrosoft: vi.fn(async () => {}),
  signOutMicrosoft: vi.fn(async () => {}),
  keepMicrosoftSignIn: vi.fn(async () => true),
  restoreMicrosoftSession: vi.fn(async () => null),
  microsoftStorageHeaders: vi.fn(async () => ({ Authorization: 'Bearer broker-only-token' })),
}));
vi.mock('../../shared/util', async (original) => ({
  ...await original<typeof import('../../shared/util')>(),
  isNativeApp: () => harness.native,
}));
const settings = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  clientId: '22222222-2222-4222-8222-222222222222',
  serviceAddress: 'https://library.example.test/',
};
const connection: LibraryConnection = { ...settings, provider: 'streamstudio-library', remembered: false };
const digest = createHash('sha256').update('video').digest('hex');
const asset: LibraryAsset = {
  assetId: 'reel-1', assetVersion: 2, kind: 'video', role: 'reel', name: 'my video.mp4', mimeType: 'video/mp4',
  bytes: 5, sha256: digest, state: 'committed', createdAt: '2026-12-01T12:00:00Z',
};
const grant = {
  assetId: asset.assetId, assetVersion: 2, url: 'https://shared.blob.core.windows.net/library/assets/reel-1/v2.mp4?sig=temporary&sp=rcw',
  expiresAt: '2099-01-01T00:00:00Z',
};
const code = (raw: unknown) => `streamstudio-cloud-v1:${Buffer.from(JSON.stringify(raw)).toString('base64url')}`;
const json = (body: unknown, status = 200) => Response.json(body, { status });
const stored = new Map<string, string>();
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => { stored.set(key, value); },
  removeItem: (key: string) => { stored.delete(key); },
};
const http = vi.fn<typeof fetch>();
beforeEach(async () => {
  harness.native = false;
  vi.stubGlobal('localStorage', storage);
  const session = new Map<string, string>();
  const sessionStorage = { getItem: (key: string) => session.get(key) ?? null, setItem: (key: string, value: string) => { session.set(key, value); }, removeItem: (key: string) => { session.delete(key); } };
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('window', { localStorage: storage, sessionStorage });
  vi.stubGlobal('fetch', http);
  await disconnectLibrary();
  await disconnectCloudStorage();
  vi.clearAllMocks();
  stored.clear();
  http.mockReset();
  vi.mocked(supportsMicrosoftStorage).mockReturnValue(true);
});
afterEach(() => vi.unstubAllGlobals());

describe('shared library setup', () => {
  it('keeps a failed sign-out disconnected and permits retry before reconnecting', async () => {
    vi.mocked(signOutMicrosoft).mockRejectedValueOnce(new Error('Removal failed'));
    await expect(disconnectLibrary()).rejects.toThrow('Removal failed');
    expect(isLibraryRemovalPending()).toBe(true);
    expect(readLibraryConnection()).toBeNull();
    expect(await restoreLibraryConnection()).toBeNull();
    expect(restoreMicrosoftSession).not.toHaveBeenCalled();
    await expect(connectLibrary(settings, true)).rejects.toThrow(/Remove the previous/);
    await disconnectLibrary();
    expect(isLibraryRemovalPending()).toBe(false);
  });
  it('retains the disconnect request across a module restart until removal succeeds', async () => {
    let rejectSignOut!: (error: Error) => void;
    vi.mocked(signOutMicrosoft).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectSignOut = reject; }));
    const disconnect = disconnectLibrary();
    expect(stored.get('rf-shared-library-removal-pending')).toBe('1');
    rejectSignOut(new Error('Removal failed'));
    await expect(disconnect).rejects.toThrow('Removal failed');

    vi.resetModules();
    const restarted = await import('./cloudLibrary');
    expect(restarted.isLibraryRemovalPending()).toBe(true);
    await expect(restarted.restoreLibraryConnection()).resolves.toBeNull();
    expect(restoreMicrosoftSession).not.toHaveBeenCalled();
    await expect(restarted.connectLibrary(settings, true)).rejects.toThrow(/Remove the previous/);
    await restarted.disconnectLibrary();
    expect(restarted.isLibraryRemovalPending()).toBe(false);
    expect(stored.has('rf-shared-library-removal-pending')).toBe(false);
    await disconnectLibrary();
  });
  it('fails closed and reports storage failure when removal also fails', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('Storage blocked'); },
      setItem: () => { throw new Error('Storage blocked'); },
      removeItem: () => { throw new Error('Storage blocked'); },
    });
    vi.mocked(signOutMicrosoft).mockRejectedValueOnce(new Error('Removal failed'));
    await expect(disconnectLibrary()).rejects.toThrow(/save the disconnect request/);
    expect(isLibraryRemovalPending()).toBe(true);
    await expect(restoreLibraryConnection()).resolves.toBeNull();
    vi.stubGlobal('localStorage', storage);
    await disconnectLibrary();
  });
  it('does not restore a library when the persisted intent cannot be read after restart', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('Storage blocked'); },
      setItem: () => { throw new Error('Storage blocked'); },
      removeItem: () => { throw new Error('Storage blocked'); },
    });
    vi.resetModules();
    const restarted = await import('./cloudLibrary');
    expect(restarted.isLibraryRemovalPending()).toBe(true);
    await expect(restarted.restoreLibraryConnection()).resolves.toBeNull();
    expect(restoreMicrosoftSession).not.toHaveBeenCalled();
  });
  it('retains the request when clearing the persisted intent fails', async () => {
    vi.stubGlobal('localStorage', { ...storage, removeItem: () => { throw new Error('Storage blocked'); } });
    await expect(disconnectLibrary()).rejects.toThrow(/sign-in was removed/);
    expect(isLibraryRemovalPending()).toBe(true);
    expect(stored.get('rf-shared-library-removal-pending')).toBe('1');
    vi.stubGlobal('localStorage', storage);
    await disconnectLibrary();
  });
  it('reads the same base64url, padded and older labelled setup formats as StreamStudio', () => {
    const payload = { version: 1, ...settings };
    expect(parseLibrarySetup(`Setup:\n${code(payload)}\nCopy this code`)).toEqual(settings);
    expect(parseLibrarySetup(`streamstudio-cloud-v1:${Buffer.from(JSON.stringify(payload)).toString('base64')}`)).toEqual(settings);
    expect(parseLibrarySetup(`Directory ID: ${settings.tenantId}\r\nApp ID: ${settings.clientId}\r\nLibrary address: ${settings.serviceAddress}`)).toEqual(settings);
  });
  it.each([
    { ...settings, version: 2 }, { ...settings, tenantId: 'bad', version: 1 },
    ...['http://library.test/', 'https://user:pass@library.test/', 'https://library.test/?sig=secret', 'https://library.test/#fragment']
      .map((serviceAddress) => ({ version: 1, ...settings, serviceAddress })),
  ])('rejects invalid or credential-bearing setup: %j', (raw) => {
    expect(() => parseLibrarySetup(code(raw))).toThrow();
  });
  it('signs into the broker audience, validates access, and remembers no credentials', async () => {
    trustLibrarySettings(settings);
    http.mockResolvedValueOnce(json({ assets: [], usedBytes: 0, limitBytes: 100 }));
    await connectLibrary(settings, true);
    expect(signInMicrosoft).toHaveBeenCalledWith({
      tenantId: settings.tenantId, clientId: settings.clientId, containerUrl: settings.serviceAddress, audience: 'library',
    }, undefined);
    expect(microsoftStorageHeaders).toHaveBeenCalledWith(expect.objectContaining({ audience: 'library', containerUrl: settings.serviceAddress }));
    expect(http).toHaveBeenCalledTimes(1);
    expect(String(http.mock.calls[0][0])).toBe(`${settings.serviceAddress}library/assets`);
    expect(http.mock.calls[0][1]).toMatchObject({
      method: 'GET', redirect: 'error', credentials: 'omit',
      headers: { Authorization: 'Bearer broker-only-token', 'X-StreamStudio-Library-Capabilities': 'reels' },
    });
    expect([...stored.values()].join('')).not.toMatch(/broker-only-token|temporary|accessToken|refreshToken/);
    expect(readLibraryConnection()).toMatchObject({ remembered: true });
  });
  it('does not pretend browser Microsoft sign-in is supported', async () => {
    trustLibrarySettings(settings);
    vi.mocked(supportsMicrosoftStorage).mockReturnValue(false);
    await expect(connectLibrary(settings, false)).rejects.toThrow(/Android/);
    expect(signInMicrosoft).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
  });
  it('keeps an older direct SAS available when a shared library connects and disconnects', async () => {
    harness.native = true;
    const sas = 'https://old.blob.core.windows.net/backups?se=2099-01-01T00%3A00%3A00Z&sr=c&sp=rcwl&sig=old';
    const direct = saveCloudConnection(parseAzureContainerUrl(sas), true);
    trustLibrarySettings(settings);
    http.mockResolvedValueOnce(json({ assets: [], usedBytes: 0, limitBytes: 100 }));

    await connectLibrary(settings, true);

    expect(readCloudConnection()).toEqual(direct);
    expect(localStorage.getItem(CLOUD_STORAGE_KEY)).toContain('sig=old');
    expect(signOutMicrosoft).not.toHaveBeenCalled();
    await disconnectLibrary();
    expect(readCloudConnection()).toEqual(direct);
  });
  it('restores a kept library sign-in without the legacy Azure restorer signing it out', async () => {
    trustLibrarySettings(settings);
    vi.mocked(restoreMicrosoftSession).mockResolvedValue({
      tenantId: settings.tenantId, clientId: settings.clientId, containerUrl: settings.serviceAddress,
      audience: 'library', kept: true,
    });
    expect(await restoreCloudConnection()).toBeNull();
    expect(signOutMicrosoft).not.toHaveBeenCalled();
    expect(await restoreLibraryConnection()).toMatchObject({ ...settings, remembered: true });
    vi.mocked(restoreMicrosoftSession).mockResolvedValue(null);
  });
  it('does not restore a kept library session while disconnect sign-out is pending', async () => {
    trustLibrarySettings(settings);
    let resolveSignOut!: () => void;
    vi.mocked(signOutMicrosoft).mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSignOut = resolve; }));
    vi.mocked(restoreMicrosoftSession).mockClear();
    const disconnect = disconnectLibrary();
    const anotherDisconnect = disconnectLibrary();
    expect(anotherDisconnect).toBe(disconnect);
    await expect(connectLibrary(settings, true)).rejects.toThrow(/Remove the previous/);
    await expect(restoreLibraryConnection()).resolves.toBeNull();
    expect(restoreMicrosoftSession).not.toHaveBeenCalled();
    resolveSignOut();
    await disconnect;
    expect(signOutMicrosoft).toHaveBeenCalledOnce();
  });
  it('reports a signed-out state when Microsoft sign-out fails after the local disconnect', async () => {
    trustLibrarySettings(settings);
    http.mockResolvedValueOnce(json({ assets: [], usedBytes: 0, limitBytes: 100 }));
    await connectLibrary(settings, false);
    vi.mocked(signOutMicrosoft).mockRejectedValueOnce(new Error('sign-out failed'));

    await expect(disconnectLibrary()).rejects.toMatchObject({
      name: 'CloudStorageError', code: 'signed-out',
    });
    expect(readLibraryConnection()).toBeNull();
  });
  it('does not request a Microsoft token for setup details the user has not trusted', async () => {
    await expect(connectLibrary(settings, false)).rejects.toThrow(/Review and trust/);
    expect(signInMicrosoft).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
  });
  it('does not hand a token to an untrusted fabricated connection', async () => {
    await expect(listLibrary(connection)).rejects.toThrow(/no longer trusted/);
    expect(microsoftStorageHeaders).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
  });
  it('binds trust to the exact directory, application and service address', () => {
    trustLibrarySettings(settings);
    expect(isLibrarySettingsTrusted({ ...settings, serviceAddress: settings.serviceAddress.slice(0, -1) })).toBe(true);
    expect(isLibrarySettingsTrusted({ ...settings, tenantId: '33333333-3333-4333-8333-333333333333' })).toBe(false);
    expect(isLibrarySettingsTrusted({ ...settings, clientId: '44444444-4444-4444-8444-444444444444' })).toBe(false);
    expect(isLibrarySettingsTrusted({ ...settings, serviceAddress: 'https://attacker.example.test/' })).toBe(false);
  });
  it('discards a kept token from setup details that predate the explicit trust choice', async () => {
    vi.mocked(restoreMicrosoftSession).mockResolvedValue({
      tenantId: settings.tenantId, clientId: settings.clientId, containerUrl: settings.serviceAddress,
      audience: 'library', kept: true,
    });
    await expect(restoreLibraryConnection()).resolves.toBeNull();
    expect(signOutMicrosoft).toHaveBeenCalledOnce();
    expect(microsoftStorageHeaders).not.toHaveBeenCalled();
  });
});

describe('shared catalog navigation and transfer', () => {
  beforeEach(() => trustLibrarySettings(settings));

  it('groups managed and existing raw uploads in Reels, without moving or uploading anything', async () => {
    http.mockImplementation(async () => json({ assets: [
      asset, { ...asset, assetId: 'old', readOnly: true, sha256: '' },
      { ...asset, assetId: 'recording', role: 'recording' }, { ...asset, assetId: 'waiting', state: 'pending' },
    ] }));
    const listing = await listLibrary(connection);
    expect(listing.folders.map((folder) => folder.name)).toEqual(['Recordings', 'Reels']);
    const page = await listLibrary(connection, { prefix: 'Reels/' });
    expect(page.files).toHaveLength(2);
    expect(page.files.map((file) => file.name)).toEqual([asset.name, asset.name]);
    expect(page.files.map((file) => file.assetVersion)).toEqual([asset.assetVersion, asset.assetVersion]);
    expect(http.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });
  it('keeps managed asset folder paths as navigable virtual directories', async () => {
    http.mockImplementation(async () => json({ assets: [
      { ...asset, folderPath: 'Campaigns/2026' },
    ] }));

    expect((await listLibrary(connection)).folders.map((folder) => folder.path)).toEqual(['Reels/']);
    expect((await listLibrary(connection, { prefix: 'Reels/' })).folders.map((folder) => folder.path)).toEqual(['Reels/Campaigns/']);
    expect((await listLibrary(connection, { prefix: 'Reels/Campaigns/' })).folders.map((folder) => folder.path)).toEqual(['Reels/Campaigns/2026/']);
    const file = (await listLibrary(connection, { prefix: 'Reels/Campaigns/2026/' })).files[0];
    expect(file.path).toBe(`Reels/Campaigns/2026/${encodeURIComponent(asset.assetId)}`);
  });
  it('rejects traversal or empty segments in a managed asset folder path', async () => {
    http.mockResolvedValueOnce(json({ assets: [{ ...asset, folderPath: 'Campaigns/../private' }] }));
    await expect(listLibrary(connection)).rejects.toThrow(/invalid folder path/i);
  });
  it('downloads an existing read-only upload through its original signed grant, never broker Bearer', async () => {
    http.mockResolvedValueOnce(json({ assets: [{ ...asset, readOnly: true, sha256: '' }] }))
      .mockResolvedValueOnce(json(grant))
      .mockResolvedValueOnce(new Response('video'));
    const file = (await listLibrary(connection, { delimiter: null })).files[0];
    expect(await (await downloadLibraryFile(connection, file.path)).text()).toBe('video');
    const [target, init] = http.mock.calls[2];
    expect(String(target)).toContain('/library/assets/reel-1/v2.mp4?sig=temporary');
    expect(new Headers(init?.headers).get('authorization')).toBeNull();
    expect(http.mock.calls).toHaveLength(3);
  });
  it('resolves a shared-library thumbnail through an asset-scoped grant without downloading the file', async () => {
    http.mockResolvedValueOnce(json({ assets: [asset] })).mockResolvedValueOnce(json(grant));
    const file = (await listLibrary(connection, { delimiter: null })).files[0];
    const url = await signedLibraryUrl(connection, file.path);
    expect(url).toContain('/library/assets/reel-1/v2.mp4?sig=temporary');
    expect(http.mock.calls).toHaveLength(2);
    expect(http.mock.calls[1][1]).toMatchObject({ method: 'POST' });
  });
  it('replaces a failed cached preview grant when a refresh is requested', async () => {
    http.mockResolvedValueOnce(json({ assets: [asset] }))
      .mockResolvedValueOnce(json(grant))
      .mockResolvedValueOnce(json({ ...grant, url: `${grant.url}&renewed=1` }));
    const file = (await listLibrary(connection, { delimiter: null })).files[0];
    await signedLibraryUrl(connection, file.path);
    expect(await signedLibraryUrl(connection, file.path, undefined, true)).toContain('renewed=1');
    expect(await signedLibraryUrl(connection, file.path)).toContain('renewed=1');
    expect(http).toHaveBeenCalledTimes(3);
  });
  it('requests a fresh grant for a full transfer even when a preview grant is cached', async () => {
    http.mockResolvedValueOnce(json({ assets: [asset] }))
      .mockResolvedValueOnce(json(grant))
      .mockResolvedValueOnce(json({ ...grant, url: `${grant.url}&purpose=full` }))
      .mockResolvedValueOnce(new Response('video'));
    const file = (await listLibrary(connection, { delimiter: null })).files[0];
    await signedLibraryUrl(connection, file.path);
    expect(await (await downloadLibraryFile(connection, file.path)).text()).toBe('video');
    expect(http.mock.calls).toHaveLength(4);
    expect(http.mock.calls[2][1]).toMatchObject({ method: 'POST' });
    expect(String(http.mock.calls[3][0])).toContain('purpose=full');
  });
  it('rejects a grant response that finishes after the library disconnect generation changes', async () => {
    http.mockResolvedValueOnce(json({ assets: [asset] }));
    const file = (await listLibrary(connection, { delimiter: null })).files[0];
    let resolveGrant!: (response: Response) => void;
    http.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveGrant = resolve; }));
    const pending = signedLibraryUrl(connection, file.path);
    await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(2));
    await disconnectLibrary();
    resolveGrant(json(grant));
    await expect(pending).rejects.toThrow(/connection changed/);
  });
  it('rejects a cached preview result if disconnect starts before it resolves', async () => {
    http.mockResolvedValueOnce(json({ assets: [asset] })).mockResolvedValueOnce(json(grant));
    const file = (await listLibrary(connection, { delimiter: null })).files[0];
    await signedLibraryUrl(connection, file.path);

    const pending = signedLibraryUrl(connection, file.path);
    const disconnect = disconnectLibrary();

    await expect(pending).rejects.toThrow(/connection changed/);
    await disconnect;
    expect(http).toHaveBeenCalledTimes(2);
  });
  it('rejects a grant started while disconnect sign-out is pending', async () => {
    http.mockResolvedValueOnce(json({ assets: [asset] }));
    const file = (await listLibrary(connection, { delimiter: null })).files[0];
    let resolveSignOut!: () => void;
    vi.mocked(signOutMicrosoft).mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSignOut = resolve; }));
    const disconnect = disconnectLibrary();
    await expect(signedLibraryUrl(connection, file.path)).rejects.toThrow(/Refresh/);
    expect(http).toHaveBeenCalledTimes(1);
    resolveSignOut();
    await disconnect;
  });
  it('requires a new broker grant after reconnecting with the same library asset', async () => {
    trustLibrarySettings(settings);
    http.mockResolvedValueOnce(json({ assets: [asset] }))
      .mockResolvedValueOnce(json(grant))
      .mockResolvedValueOnce(json({ assets: [asset], usedBytes: 5, limitBytes: 100 }))
      .mockResolvedValueOnce(json({ assets: [asset], usedBytes: 5, limitBytes: 100 }))
      .mockResolvedValueOnce(json({ ...grant, url: `${grant.url}&session=next` }));
    const file = (await listLibrary(connection, { delimiter: null })).files[0];
    await signedLibraryUrl(connection, file.path);
    await disconnectLibrary();
    const reconnected = await connectLibrary(settings, false);
    const reconnectedFile = (await listLibrary(reconnected, { delimiter: null })).files[0];
    await signedLibraryUrl(reconnected, reconnectedFile.path);
    const brokerCalls = http.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(brokerCalls).toHaveLength(2);
    expect(String(brokerCalls[1][0])).toContain('reel-1/download-grant');
  });
  it('rejects a corrupt managed file rather than importing or saving it', async () => {
    http.mockResolvedValueOnce(json({ assets: [asset] })).mockResolvedValueOnce(json(grant)).mockResolvedValueOnce(new Response('wrong'));
    const file = (await listLibrary(connection, { delimiter: null })).files[0];
    await expect(downloadLibraryFile(connection, file.path)).rejects.toThrow(/did not match/);
  });
  it.each([
    'https://evil.test/blob?sig=x', 'https://shared.blob.core.windows.net.evil.test/blob?sig=x',
    'http://shared.blob.core.windows.net/a/b?sig=x', 'https://user@shared.blob.core.windows.net/a/b?sig=x',
    'https://shared.blob.core.windows.net:1234/a/b?sig=x',
  ])('rejects an unsafe transfer address: %s', (url) => {
    expect(() => parseLibraryGrant({ ...grant, url }, asset)).toThrow(/invalid/);
  });
  it('hashes files in bounded chunks with cancellation before any upload', async () => {
    const bytes = new Uint8Array(7 * 1024 * 1024).fill(42);
    const blob = new Blob([bytes]);
    const slice = vi.spyOn(blob, 'slice');
    expect(await hashLibraryBlob(blob)).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(slice).toHaveBeenCalledTimes(3);
    const abort = new AbortController();
    abort.abort();
    await expect(uploadLibraryReel(connection, blob, 'x.mp4', { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(http).not.toHaveBeenCalled();
  });
  it('uploads explicit video selections as Reels, commits the exact object, then completes the broker record', async () => {
    http.mockResolvedValueOnce(json({ asset: { ...asset, state: 'pending' }, grant }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(json(asset));
    const result = await uploadLibraryReel(connection, new Blob(['video']), asset.name, { folderPath: 'Campaigns/2026' });
    expect(result).toEqual({ blobName: `Reels/Campaigns/2026/${asset.name}`, size: 5 });
    const request = JSON.parse(String(http.mock.calls[0][1]?.body));
    expect(request).toMatchObject({
      kind: 'video', role: 'reel', folderPath: 'Campaigns/2026',
      bytes: 5, sha256: digest, mimeType: 'video/mp4',
    });
    const storageCalls = http.mock.calls.slice(1, 3);
    for (const [url, init] of storageCalls) {
      expect(String(url)).toContain('/library/assets/reel-1/v2.mp4?');
      expect(new Headers(init?.headers).get('authorization')).toBeNull();
    }
    expect(new Headers(storageCalls[1][1]?.headers).get('x-ms-blob-content-type')).toBe('video/mp4');
    expect(String(http.mock.calls[3][0])).toBe(`${settings.serviceAddress}library/assets/reel-1/complete`);
  });
  it('deduplicates an already committed Reel without uploading any bytes', async () => {
    http.mockResolvedValueOnce(json({ asset, grant: null }));
    await uploadLibraryReel(connection, new Blob(['video'], { type: 'video/mp4' }), asset.name);
    expect(http).toHaveBeenCalledTimes(1);
  });
  it('does not reclassify backup files or non-videos as Reels', async () => {
    await expect(uploadLibraryReel(connection, new Blob(['backup']), 'library.rfbackup')).rejects.toThrow(/videos only/);
    expect(http).not.toHaveBeenCalled();
  });
  it('explains non-MP4 video and unusable file names before reserving broker space', async () => {
    await expect(uploadLibraryReel(connection, new Blob(['video'], { type: 'video/webm' }), 'take.webm')).rejects.toThrow(/Export this video as MP4/);
    await expect(uploadLibraryReel(connection, new Blob(['video']), `${'a'.repeat(200)}.mp4`)).rejects.toThrow(/200 characters/);
    expect(http).not.toHaveBeenCalled();
  });
  it('refreshes an expired upload grant and never sends broker tokens to the replacement blob URL', async () => {
    http.mockResolvedValueOnce(json({ asset: { ...asset, state: 'pending' }, grant }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(json({ ...grant, url: `${grant.url}&renewed=1` }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(json(asset));
    await uploadLibraryReel(connection, new Blob(['video']), asset.name);
    expect(String(http.mock.calls[2][0])).toContain('library/assets/reel-1/upload-grant');
    expect(String(http.mock.calls[3][0])).toContain('renewed=1');
    expect(new Headers(http.mock.calls[3][1]?.headers).get('authorization')).toBeNull();
  });
  it('clears revoked native authorization rather than restoring the same rejected connection', async () => {
    trustLibrarySettings(settings);
    http.mockResolvedValueOnce(json({ assets: [], usedBytes: 0, limitBytes: 100 }));
    const active = await connectLibrary(settings, false);
    vi.mocked(signOutMicrosoft).mockClear();
    http.mockResolvedValueOnce(json({ kind: 'signInRequired' }, 401));
    await expect(listLibrary(active)).rejects.toMatchObject({ code: 'signed-out' });
    expect(readLibraryConnection()).toBeNull();
    expect(signOutMicrosoft).toHaveBeenCalledOnce();
  });
  it('surfaces access denial without displaying untrusted broker secrets', async () => {
    http.mockResolvedValueOnce(json({ message: 'Bearer secret-sas-url' }, 403));
    await expect(listLibrary(connection)).rejects.toMatchObject({ code: 'denied', message: expect.not.stringContaining('secret-sas-url') });
  });
});
