import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AzureBlobConnection } from '../storage/cloudStorage';
import type { LibraryConnection } from '../storage/cloudLibrary';

const fake = vi.hoisted(() => ({
  direct: null as AzureBlobConnection | null,
  library: null as LibraryConnection | null,
  notify: vi.fn(),
  restoreDirect: vi.fn(),
  restoreLibrary: vi.fn(),
}));

vi.mock('../storage/cloudStorage', () => ({
  readCloudConnection: () => fake.direct,
  restoreCloudConnection: async () => { fake.restoreDirect(); return fake.direct; },
  notifyCloudConnectionChanged: fake.notify,
  canListCloudFiles: () => true,
  listAzureBlobs: vi.fn(),
  downloadAzureBlob: vi.fn(),
  signedBlobUrl: vi.fn(() => null),
}));
vi.mock('../storage/cloudLibrary', () => ({
  readLibraryConnection: () => fake.library,
  restoreLibraryConnection: async () => { fake.restoreLibrary(); return fake.library; },
  listLibrary: vi.fn(),
  downloadLibraryFile: vi.fn(),
  signedLibraryUrl: vi.fn(async () => 'https://shared.blob.core.windows.net/library/video.mp4?sig=preview'),
}));

const direct: AzureBlobConnection = {
  provider: 'azure-blob', account: 'account', container: 'backups', containerUrl: 'https://account.blob.core.windows.net/backups?sig=old',
  connectedAt: 1, expiresAt: 2, remembered: true,
};
const library: LibraryConnection = {
  provider: 'streamstudio-library', tenantId: 'tenant', clientId: 'client', serviceAddress: 'https://library.example.test/', remembered: true,
};

const memory = () => {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
};

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  fake.direct = null;
  fake.library = null;
  vi.stubGlobal('localStorage', memory());
});

describe('legacy and shared cloud browsing', () => {
  it('prefers the existing direct container when both providers are available', async () => {
    fake.direct = direct;
    fake.library = library;
    const access = await import('./cloudAccess');
    expect(access.readBrowseConnection()).toBe(direct);
    expect(access.availableBrowseConnections()).toEqual({ direct, library });
  });

  it('selects the shared library explicitly and persists that choice', async () => {
    fake.direct = direct;
    fake.library = library;
    const access = await import('./cloudAccess');
    access.selectCloudBrowseSource('library');
    expect(access.readBrowseConnection()).toBe(library);
    expect(localStorage.getItem(access.CLOUD_BROWSE_SOURCE_KEY)).toBe('library');
    expect(fake.notify).toHaveBeenCalledOnce();
    vi.resetModules();
    expect((await import('./cloudAccess')).readBrowseConnection()).toBe(library);
  });

  it('falls back to an available provider and still selects direct when storage is blocked', async () => {
    fake.library = library;
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    const access = await import('./cloudAccess');
    expect(access.readBrowseConnection()).toBe(library);
    access.selectCloudBrowseSource('direct');
    expect(access.readCloudBrowseSource()).toBe('direct');
    expect(access.readBrowseConnection()).toBe(library);
    fake.direct = direct;
    expect(access.readBrowseConnection()).toBe(direct);
  });

  it('restores both providers so a remembered SAS never hides a native shared sign-in', async () => {
    fake.direct = direct;
    fake.library = library;
    const access = await import('./cloudAccess');
    await expect(access.restoreBrowseConnection()).resolves.toBe(direct);
    expect(fake.restoreDirect).toHaveBeenCalledOnce();
    expect(fake.restoreLibrary).toHaveBeenCalledOnce();
    access.selectCloudBrowseSource('library');
    expect(access.readBrowseConnection()).toBe(library);
  });

  it('resolves a scoped preview link for shared library assets', async () => {
    fake.library = library;
    const access = await import('./cloudAccess');
    await expect(access.previewCloudUrl(library, 'Reels/id')).resolves.toContain('sig=preview');
  });
});
