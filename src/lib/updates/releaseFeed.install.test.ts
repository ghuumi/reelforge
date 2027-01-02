import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  versionCode: 124,
  install: vi.fn(),
}));

vi.mock('../platform/native', () => ({
  isNative: () => true,
  nativeAppInfo: vi.fn(async () => ({
    packageName: 'io.github.monicariverawork.reelforge',
    versionCode: 123,
    versionName: '1.123',
    certSha256: 'c'.repeat(64),
  })),
  nativeFetch: vi.fn(async () => new Response(JSON.stringify({
    packageName: 'io.github.monicariverawork.reelforge',
    versionCode: fake.versionCode,
    versionName: `1.${fake.versionCode}`,
    fileName: 'ReelForge.apk',
    commit: 'a'.repeat(40),
    builtAt: '2027-01-01T12:00:00Z',
    size: 52_428_800,
    sha256: 'b'.repeat(64),
    certSha256: 'c'.repeat(64),
  }), { status: 200 })),
  installNativeRelease: fake.install,
}));

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => Array.from(values.keys())[index] ?? null,
    removeItem: key => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
}

beforeEach(() => {
  vi.resetModules();
  fake.versionCode = 124;
  fake.install.mockReset();
  vi.stubGlobal('localStorage', memoryStorage());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('installing a Stable Android release', () => {
  it('shares an in-flight download across repeated taps', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    let finish!: () => void;
    fake.install.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = openAndroidReleaseDownload(release);
    const second = openAndroidReleaseDownload(release);
    expect(fake.install).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all([first, second]);
  });

  it('passes validated metadata to the native installer', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;

    await openAndroidReleaseDownload(release);
    expect(fake.install).toHaveBeenCalledWith(release);
  });

  it('removes a release rejected by native validation', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    const error = Object.assign(new Error('Invalid APK'), { code: 'RELEASE_VALIDATION_FAILED' });
    fake.install.mockRejectedValueOnce(error);

    await expect(openAndroidReleaseDownload(release)).rejects.toBe(error);
    expect(useApp.getState().androidUpdate).toMatchObject({ status: 'error', latestRelease: null });
    expect(localStorage.getItem('rf-android-release-feed-v1')).toBeNull();
  });

  it('retains the available release on a network failure', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    const error = Object.assign(new Error('Offline'), { code: 'RELEASE_NETWORK' });
    fake.install.mockRejectedValueOnce(error);

    await expect(openAndroidReleaseDownload(release)).rejects.toBe(error);
    expect(useApp.getState().androidUpdate.latestRelease).toEqual(release);
    expect(localStorage.getItem('rf-android-release-feed-v1')).not.toBeNull();
  });

  it('does not discard a newer release when an older installation fails validation', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const oldRelease = useApp.getState().androidUpdate.latestRelease!;
    let rejectInstall!: (error: Error) => void;
    fake.install.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectInstall = reject; }));
    const install = openAndroidReleaseDownload(oldRelease);
    fake.versionCode = 125;
    await checkForAndroidReleaseUpdate(true);
    const error = Object.assign(new Error('Invalid APK'), { code: 'RELEASE_VALIDATION_FAILED' });
    rejectInstall(error);

    await expect(install).rejects.toBe(error);
    expect(useApp.getState().androidUpdate.latestRelease?.versionCode).toBe(125);
    expect(JSON.parse(localStorage.getItem('rf-android-release-feed-v1')!).release.versionCode).toBe(125);
  });

  it('does not restore a rejected release from an already pending refresh', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { nativeFetch } = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    let finishRefresh!: (response: Response) => void;
    vi.mocked(nativeFetch).mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
    const refresh = checkForAndroidReleaseUpdate(true);
    await vi.waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    fake.install.mockRejectedValueOnce(Object.assign(new Error('Invalid APK'), { code: 'RELEASE_VALIDATION_FAILED' }));
    await expect(openAndroidReleaseDownload(release)).rejects.toThrow('Invalid APK');
    finishRefresh(new Response(JSON.stringify({
      ...release,
      packageName: 'io.github.monicariverawork.reelforge',
      fileName: 'ReelForge.apk',
    })));
    await expect(refresh).resolves.toBe(false);
    expect(useApp.getState().androidUpdate.latestRelease).toBeNull();
    expect(localStorage.getItem('rf-android-release-feed-v1')).toBeNull();
  });
});
