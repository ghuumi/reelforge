import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CERT_SHA256 = 'c'.repeat(64);
const OTHER_CERT_SHA256 = 'd'.repeat(64);

const fake = vi.hoisted(() => ({
  certSha256: 'c'.repeat(64),
  fetches: 0,
}));

const metadata = (certSha256: string) => ({
  packageName: 'io.github.monicariverawork.reelforge',
  versionCode: 124,
  versionName: '1.124',
  fileName: 'ReelForge.apk',
  commit: 'a'.repeat(40),
  builtAt: '2027-01-01T12:00:00Z',
  size: 52_428_800,
  sha256: 'b'.repeat(64),
  certSha256,
});

vi.mock('../platform/native', () => ({
  isNative: () => true,
  nativeAppInfo: vi.fn(async () => ({
    packageName: 'io.github.monicariverawork.reelforge',
    versionCode: 123,
    versionName: '1.123',
    certSha256: fake.certSha256,
  })),
  nativeFetch: vi.fn(async () => {
    fake.fetches++;
    return new Response(JSON.stringify(metadata(fake.certSha256)), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }),
  openNativeRelease: vi.fn(async () => undefined),
  installNativeRelease: vi.fn(async () => undefined),
}));

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => Array.from(values.keys())[index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}

beforeEach(() => {
  vi.resetModules();
  fake.certSha256 = CERT_SHA256;
  fake.fetches = 0;
  vi.stubGlobal('localStorage', memoryStorage());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the Android release signer boundary', () => {
  it.each(['signer', 'metadata'])('clears cached availability after confirmed %s rejection', async (kind) => {
    const native = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    await expect(checkForAndroidReleaseUpdate(true)).resolves.toBe(true);
    const oldRelease = useApp.getState().androidUpdate.latestRelease!;
    vi.spyOn(localStorage, 'removeItem').mockImplementation(() => { throw new Error('storage blocked'); });
    vi.mocked(native.nativeFetch).mockResolvedValueOnce(new Response(JSON.stringify(
      kind === 'signer' ? metadata(OTHER_CERT_SHA256) : { versionCode: 124 },
    )));
    await expect(checkForAndroidReleaseUpdate(true)).resolves.toBe(false);
    expect(useApp.getState().androidUpdate.latestRelease).toBeNull();
    await expect(openAndroidReleaseDownload(oldRelease)).rejects.toThrow(/rejected/);
    vi.mocked(native.nativeFetch).mockRejectedValueOnce(new Error('offline'));
    await expect(checkForAndroidReleaseUpdate()).resolves.toBe(false);
    expect(useApp.getState().androidUpdate.latestRelease).toBeNull();
  });

  it('keeps compatible cached availability after a network failure', async () => {
    const native = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    const { checkForAndroidReleaseUpdate } = await import('./releaseFeed');
    await checkForAndroidReleaseUpdate(true);
    vi.mocked(native.nativeFetch).mockRejectedValueOnce(new Error('offline'));
    await expect(checkForAndroidReleaseUpdate(true)).resolves.toBe(false);
    expect(useApp.getState().androidUpdate.latestRelease?.certSha256).toBe(CERT_SHA256);
  });

  it('keeps offline fallback if reading a response body is interrupted', async () => {
    const native = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    const { checkForAndroidReleaseUpdate } = await import('./releaseFeed');
    await checkForAndroidReleaseUpdate(true);
    const response = new Response('{}');
    vi.spyOn(response, 'json').mockRejectedValueOnce(new TypeError('Network interrupted'));
    vi.mocked(native.nativeFetch).mockResolvedValueOnce(response);
    await expect(checkForAndroidReleaseUpdate(true)).resolves.toBe(false);
    expect(useApp.getState().androidUpdate.latestRelease?.certSha256).toBe(CERT_SHA256);
  });

  it('passes the advertised bytes to the native verifier and clears a replaced APK', async () => {
    const native = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    await openAndroidReleaseDownload(release);
    expect(native.installNativeRelease).toHaveBeenCalledWith(release);
    vi.mocked(native.installNativeRelease).mockRejectedValueOnce(
      Object.assign(new Error('APK replaced'), { code: 'RELEASE_VALIDATION_FAILED' }),
    );
    await expect(openAndroidReleaseDownload(release)).rejects.toThrow('APK replaced');
    expect(useApp.getState().androidUpdate.latestRelease).toBeNull();
  });

  it('does not offer a mismatched release cache', async () => {
    localStorage.setItem('rf-android-release-feed-v1', JSON.stringify({
      version: 1,
      checkedAt: Date.now(),
      release: {
        ...metadata(OTHER_CERT_SHA256),
        downloadUrl: 'https://github.com/ghuumi/reelforge/releases/download/android-latest/ReelForge.apk',
        releaseUrl: 'https://github.com/ghuumi/reelforge/releases/tag/android-latest',
      },
    }));
    const { useApp } = await import('../../state/app');
    const { checkForAndroidReleaseUpdate } = await import('./releaseFeed');

    await expect(checkForAndroidReleaseUpdate()).resolves.toBe(true);
    expect(fake.fetches).toBe(1);
    expect(useApp.getState().androidUpdate).toMatchObject({
      status: 'available',
      latestRelease: { certSha256: CERT_SHA256 },
    });
  });

  it('fails closed when a fetched release is signed by another certificate', async () => {
    fake.certSha256 = CERT_SHA256;
    const native = await import('../platform/native');
    vi.mocked(native.nativeFetch).mockResolvedValueOnce(new Response(JSON.stringify(metadata(OTHER_CERT_SHA256)), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { useApp } = await import('../../state/app');
    const { checkForAndroidReleaseUpdate } = await import('./releaseFeed');

    await expect(checkForAndroidReleaseUpdate(true)).resolves.toBe(false);
    expect(useApp.getState().androidUpdate).toMatchObject({
      status: 'error',
      latestRelease: null,
    });
  });
});
