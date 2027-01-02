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
    expect(useApp.getState().androidUpdate.downloading).toBe(true);
    await vi.waitFor(() => expect(fake.install).toHaveBeenCalledTimes(1));
    expect(fake.install).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all([first, second]);
    expect(useApp.getState().androidUpdate.downloading).toBe(false);
  });

  it('queues different releases, deduplicates queued requests, and stays busy across refreshes and failures', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const firstRelease = useApp.getState().androidUpdate.latestRelease!;
    const secondRelease = { ...firstRelease, size: firstRelease.size + 1 };
    let rejectFirst!: (error: Error) => void;
    let finishSecond!: () => void;
    fake.install
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishSecond = resolve; }));
    const first = openAndroidReleaseDownload(firstRelease);
    const failure = expect(first).rejects.toThrow('offline');
    const second = openAndroidReleaseDownload(secondRelease);
    const duplicate = openAndroidReleaseDownload({ ...secondRelease });
    await vi.waitFor(() => expect(fake.install).toHaveBeenCalledTimes(1));
    await checkForAndroidReleaseUpdate(true);
    expect(useApp.getState().androidUpdate.downloading).toBe(true);

    rejectFirst(new Error('offline'));
    await failure;
    await vi.waitFor(() => expect(fake.install).toHaveBeenCalledTimes(2));
    expect(fake.install).toHaveBeenNthCalledWith(2, secondRelease);
    expect(useApp.getState().androidUpdate.downloading).toBe(true);
    finishSecond();
    await Promise.all([second, duplicate]);
    expect(fake.install).toHaveBeenCalledTimes(2);
    expect(useApp.getState().androidUpdate.downloading).toBe(false);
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
    expect(useApp.getState().androidUpdate.downloading).toBe(false);
    expect(useApp.getState().androidUpdate).toMatchObject({ status: 'error', latestRelease: null });
    expect(localStorage.getItem('rf-android-release-feed-v1')).toBeNull();
  });

  it('retains the available release on a network failure', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { nativeFetch } = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    const error = Object.assign(new Error('Offline'), { code: 'RELEASE_NETWORK' });
    fake.install.mockRejectedValueOnce(error);
    const fetches = vi.mocked(nativeFetch).mock.calls.length;

    await expect(openAndroidReleaseDownload(release)).rejects.toBe(error);
    expect(useApp.getState().androidUpdate.latestRelease).toEqual(release);
    expect(localStorage.getItem('rf-android-release-feed-v1')).not.toBeNull();
    expect(nativeFetch).toHaveBeenCalledTimes(fetches);
  });

  it('refreshes throttled metadata and retries a different newer compatible APK once', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { nativeFetch } = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    vi.mocked(nativeFetch).mockResolvedValueOnce(new Response(JSON.stringify({
      ...release, packageName: 'io.github.monicariverawork.reelforge', fileName: 'ReelForge.apk',
      versionCode: 125, versionName: '1.125', sha256: 'd'.repeat(64),
    })));
    fake.install.mockRejectedValueOnce(Object.assign(new Error('APK replaced'), { code: 'RELEASE_VALIDATION_FAILED' }));
    const fetches = vi.mocked(nativeFetch).mock.calls.length;

    await expect(openAndroidReleaseDownload(release)).resolves.toBeUndefined();
    expect(nativeFetch).toHaveBeenCalledTimes(fetches + 1);
    expect(fake.install).toHaveBeenCalledTimes(2);
    expect(fake.install).toHaveBeenLastCalledWith(expect.objectContaining({
      versionCode: 125, sha256: 'd'.repeat(64),
    }));
  });

  it('keeps changed same-version metadata available for a manual retry', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { nativeFetch } = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    vi.mocked(nativeFetch).mockResolvedValueOnce(new Response(JSON.stringify({
      ...release, packageName: 'io.github.monicariverawork.reelforge', fileName: 'ReelForge.apk',
      sha256: 'd'.repeat(64),
    })));
    const error = Object.assign(new Error('APK replaced'), { code: 'RELEASE_VALIDATION_FAILED' });
    fake.install.mockRejectedValueOnce(error);
    const fetches = vi.mocked(nativeFetch).mock.calls.length;

    await expect(openAndroidReleaseDownload(release)).rejects.toBe(error);
    expect(nativeFetch).toHaveBeenCalledTimes(fetches + 1);
    expect(fake.install).toHaveBeenCalledTimes(1);
    expect(useApp.getState().androidUpdate).toMatchObject({
      status: 'available',
      latestRelease: { versionCode: release.versionCode, sha256: 'd'.repeat(64) },
    });

    const refreshed = useApp.getState().androidUpdate.latestRelease!;
    await expect(openAndroidReleaseDownload(refreshed)).resolves.toBeUndefined();
    expect(fake.install).toHaveBeenCalledTimes(2);
    expect(fake.install).toHaveBeenLastCalledWith(refreshed);
  });

  it('keeps a changed lower-version release available when it is still newer than installed', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { nativeAppInfo, nativeFetch } = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    vi.mocked(nativeAppInfo).mockResolvedValueOnce({
      packageName: 'io.github.monicariverawork.reelforge',
      versionCode: 122,
      versionName: '1.122',
      certSha256: 'c'.repeat(64),
    });
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    vi.mocked(nativeFetch).mockResolvedValueOnce(new Response(JSON.stringify({
      ...release,
      packageName: 'io.github.monicariverawork.reelforge',
      fileName: 'ReelForge.apk',
      versionCode: 123,
      versionName: '1.123',
      sha256: 'd'.repeat(64),
    })));
    const error = Object.assign(new Error('APK replaced'), { code: 'RELEASE_VALIDATION_FAILED' });
    fake.install.mockRejectedValueOnce(error);
    const fetches = vi.mocked(nativeFetch).mock.calls.length;

    await expect(openAndroidReleaseDownload(release)).rejects.toBe(error);
    expect(nativeFetch).toHaveBeenCalledTimes(fetches + 1);
    expect(fake.install).toHaveBeenCalledTimes(1);
    expect(useApp.getState().androidUpdate).toMatchObject({
      status: 'available',
      installedVersionCode: 122,
      latestRelease: { versionCode: 123, sha256: 'd'.repeat(64) },
    });

    const refreshed = useApp.getState().androidUpdate.latestRelease!;
    await expect(openAndroidReleaseDownload(refreshed)).resolves.toBeUndefined();
    expect(fake.install).toHaveBeenCalledTimes(2);
    expect(fake.install).toHaveBeenLastCalledWith(refreshed);
  });

  it.each([
    { versionCode: 123, sha256: 'd'.repeat(64), certSha256: 'c'.repeat(64) },
    { versionCode: 124, sha256: 'b'.repeat(64), certSha256: 'c'.repeat(64) },
    { versionCode: 125, sha256: 'b'.repeat(64), certSha256: 'c'.repeat(64) },
    { versionCode: 125, sha256: 'd'.repeat(64), certSha256: 'e'.repeat(64) },
  ])('does not retry rejected or non-newer metadata: %j', async candidate => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { nativeFetch } = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    vi.mocked(nativeFetch).mockResolvedValueOnce(new Response(JSON.stringify({
      ...release, packageName: 'io.github.monicariverawork.reelforge', fileName: 'ReelForge.apk',
      ...candidate, versionName: `1.${candidate.versionCode}`,
    })));
    const error = Object.assign(new Error('Invalid APK'), { code: 'RELEASE_VALIDATION_FAILED' });
    fake.install.mockRejectedValueOnce(error);

    await expect(openAndroidReleaseDownload(release)).rejects.toBe(error);
    expect(fake.install).toHaveBeenCalledTimes(1);
    expect(useApp.getState().androidUpdate.latestRelease).toBeNull();
  });

  it('does not refresh or retry again when the replacement fails native validation', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { nativeFetch } = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    vi.mocked(nativeFetch).mockResolvedValueOnce(new Response(JSON.stringify({
      ...release, packageName: 'io.github.monicariverawork.reelforge', fileName: 'ReelForge.apk',
      versionCode: 125, versionName: '1.125', sha256: 'd'.repeat(64),
    })));
    const error = Object.assign(new Error('Invalid APK'), { code: 'RELEASE_VALIDATION_FAILED' });
    fake.install.mockRejectedValue(error);
    const fetches = vi.mocked(nativeFetch).mock.calls.length;

    await expect(openAndroidReleaseDownload(release)).rejects.toBe(error);
    expect(fake.install).toHaveBeenCalledTimes(2);
    expect(nativeFetch).toHaveBeenCalledTimes(fetches + 1);
    expect(useApp.getState().androidUpdate.latestRelease).toBeNull();
  });

  it('does not retry when the forced metadata refresh is offline', async () => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { nativeFetch } = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    vi.mocked(nativeFetch).mockRejectedValueOnce(new Error('offline'));
    const error = Object.assign(new Error('Invalid APK'), { code: 'RELEASE_VALIDATION_FAILED' });
    fake.install.mockRejectedValueOnce(error);

    await expect(openAndroidReleaseDownload(release)).rejects.toBe(error);
    expect(fake.install).toHaveBeenCalledTimes(1);
    expect(useApp.getState().androidUpdate.latestRelease).toBeNull();
    expect(localStorage.getItem('rf-android-release-feed-v1')).toBeNull();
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

  it.each(['success', 'network', 'validation'])('ignores stale refresh %s after a successful replacement retry', async outcome => {
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload } = await import('./releaseFeed');
    const { nativeFetch } = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    await checkForAndroidReleaseUpdate(true);
    const release = useApp.getState().androidUpdate.latestRelease!;
    let finishRefresh!: (response: Response) => void;
    let rejectRefresh!: (error: Error) => void;
    vi.mocked(nativeFetch).mockImplementationOnce(() => new Promise((resolve, reject) => {
      finishRefresh = resolve;
      rejectRefresh = reject;
    }));
    const staleRefresh = checkForAndroidReleaseUpdate(true);
    await vi.waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    vi.mocked(nativeFetch).mockResolvedValueOnce(new Response(JSON.stringify({
      ...release, packageName: 'io.github.monicariverawork.reelforge', fileName: 'ReelForge.apk',
      versionCode: 125, versionName: '1.125', sha256: 'd'.repeat(64),
    })));
    fake.install.mockRejectedValueOnce(Object.assign(new Error('APK replaced'), { code: 'RELEASE_VALIDATION_FAILED' }));
    await openAndroidReleaseDownload(release);
    const recovered = useApp.getState().androidUpdate;
    const cached = localStorage.getItem('rf-android-release-feed-v1');

    if (outcome === 'network') rejectRefresh(new Error('offline'));
    else finishRefresh(new Response(JSON.stringify(outcome === 'validation' ? {} : {
      ...release, packageName: 'io.github.monicariverawork.reelforge', fileName: 'ReelForge.apk',
    })));
    await expect(staleRefresh).resolves.toBe(false);
    expect(useApp.getState().androidUpdate).toEqual(recovered);
    expect(localStorage.getItem('rf-android-release-feed-v1')).toBe(cached);
    expect(recovered.latestRelease?.versionCode).toBe(125);
  });
});
