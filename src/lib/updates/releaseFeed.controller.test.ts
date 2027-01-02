import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  info: {
    packageName: 'io.github.monicariverawork.reelforge',
    versionCode: 123,
    versionName: '1.123',
    certSha256: 'c'.repeat(64),
  },
  requests: 0,
}));

const metadata = {
  packageName: 'io.github.monicariverawork.reelforge',
  versionCode: 124,
  versionName: '1.124',
  fileName: 'ReelForge.apk',
  commit: 'a'.repeat(40),
  builtAt: '2027-01-01T12:00:00Z',
  size: 52_428_800,
  sha256: 'b'.repeat(64),
  certSha256: 'c'.repeat(64),
};

vi.mock('../platform/native', () => ({
  isNative: () => true,
  nativeAppInfo: vi.fn(async () => ({ ...fake.info })),
  nativeFetch: vi.fn(async () => {
    fake.requests++;
    return new Response(JSON.stringify(metadata), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }),
  installNativeRelease: vi.fn(async (_release: { sha256: string; size: number; versionCode: number; certSha256: string }) => undefined),
}));

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => Array.from(values.keys())[index] ?? null,
    removeItem: (key) => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

function stubSchedulerGlobals() {
  let visibilityChange: (() => void) | undefined;
  const setInterval = vi.fn((callback: TimerHandler, delay?: number) =>
    globalThis.setInterval(callback, delay),
  );
  const clearInterval = vi.fn((timer: ReturnType<typeof globalThis.setInterval>) =>
    globalThis.clearInterval(timer),
  );
  vi.stubGlobal('window', { setInterval, clearInterval });
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: vi.fn((_type: string, listener: EventListenerOrEventListenerObject) => {
      visibilityChange = () => {
        const event = new Event('visibilitychange');
        if (typeof listener === 'function') listener(event);
        else listener.handleEvent(event);
      };
    }),
    removeEventListener: vi.fn(),
  });
  return { setInterval, clearInterval, visibilityChange: () => visibilityChange?.() };
}

beforeEach(() => {
  vi.resetModules();
  fake.info = {
    packageName: 'io.github.monicariverawork.reelforge',
    versionCode: 123,
    versionName: '1.123',
    certSha256: 'c'.repeat(64),
  };
  fake.requests = 0;
  vi.stubGlobal('localStorage', memoryStorage());
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the Android release controller', () => {
  it('does not restore state after rejection while package identity is pending', async () => {
    const { nativeAppInfo, installNativeRelease } = await import('../platform/native');
    const { useApp } = await import('../../state/app');
    const { checkForAndroidReleaseUpdate, openAndroidReleaseDownload, parseAndroidReleaseMetadata } = await import('./releaseFeed');
    let finishIdentity!: (info: typeof fake.info) => void;
    vi.mocked(nativeAppInfo).mockImplementationOnce(() => new Promise(resolve => { finishIdentity = resolve; }));
    const check = checkForAndroidReleaseUpdate(true);
    const error = Object.assign(new Error('Invalid APK'), { code: 'RELEASE_VALIDATION_FAILED' });
    vi.mocked(installNativeRelease).mockRejectedValueOnce(error);
    const install = openAndroidReleaseDownload(parseAndroidReleaseMetadata(metadata));
    const rejectedInstall = expect(install).rejects.toBe(error);
    await vi.waitFor(() => expect(useApp.getState().androidUpdate.status).toBe('error'));

    finishIdentity({ ...fake.info });
    await expect(check).resolves.toBe(false);
    await rejectedInstall;
    expect(fake.requests).toBe(1);
    expect(useApp.getState().androidUpdate).toMatchObject({
      status: 'error', latestRelease: null, checkedAt: null,
    });
  });

  it('publishes an available release and reuses a fresh cache', async () => {
    const { useApp } = await import('../../state/app');
    const { checkForAndroidReleaseUpdate } = await import('./releaseFeed');

    await expect(checkForAndroidReleaseUpdate(true)).resolves.toBe(true);
    expect(useApp.getState().androidUpdate).toMatchObject({
      supported: true,
      status: 'available',
      installedVersionCode: 123,
      latestRelease: { versionCode: 124, versionName: '1.124' },
    });
    expect(fake.requests).toBe(1);

    await expect(checkForAndroidReleaseUpdate()).resolves.toBe(true);
    expect(fake.requests).toBe(1);
  });

  it('does not query or cache Stable updates for Experimental', async () => {
    fake.info = {
      packageName: 'io.github.monicariverawork.reelforge.experimental',
      versionCode: 123,
      versionName: '1.123-experimental',
      certSha256: 'c'.repeat(64),
    };
    const { useApp } = await import('../../state/app');
    const { checkForAndroidReleaseUpdate } = await import('./releaseFeed');

    await expect(checkForAndroidReleaseUpdate(true)).resolves.toBe(false);
    expect(fake.requests).toBe(0);
    expect(useApp.getState().androidUpdate.status).toBe('unsupported');
  });

  it('keeps a fetched update usable when cache persistence fails', async () => {
    const { useApp } = await import('../../state/app');
    const { checkForAndroidReleaseUpdate } = await import('./releaseFeed');
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('Storage quota exceeded');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(checkForAndroidReleaseUpdate(true)).resolves.toBe(true);
    expect(useApp.getState().androidUpdate).toMatchObject({
      status: 'available',
      latestRelease: { versionCode: 124 },
    });

    await expect(checkForAndroidReleaseUpdate()).resolves.toBe(true);
    expect(fake.requests).toBe(1);
  });

  it('retains a stale persisted release when the refresh is offline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    const { nativeFetch } = await import('../platform/native');
    const { ANDROID_RELEASE_CHECK_INTERVAL, checkForAndroidReleaseUpdate } = await import('./releaseFeed');
    const { useApp } = await import('../../state/app');

    await expect(checkForAndroidReleaseUpdate(true)).resolves.toBe(true);
    const checkedAt = useApp.getState().androidUpdate.checkedAt;
    await vi.advanceTimersByTimeAsync(ANDROID_RELEASE_CHECK_INTERVAL);
    vi.mocked(nativeFetch).mockImplementationOnce(async () => {
      fake.requests++;
      throw new Error('offline');
    });

    await expect(checkForAndroidReleaseUpdate()).resolves.toBe(false);
    expect(useApp.getState().androidUpdate).toMatchObject({
      status: 'error',
      latestRelease: { versionCode: 124 },
      checkedAt,
    });
    expect(fake.requests).toBe(2);
  });

  it('prefers the newest certificate-matching cache and rejects memory timestamps after a clock rollback', async () => {
    vi.useFakeTimers();
    const { checkForAndroidReleaseUpdate } = await import('./releaseFeed');
    const { useApp } = await import('../../state/app');

    await expect(checkForAndroidReleaseUpdate(true)).resolves.toBe(true);
    const state = useApp.getState().androidUpdate;
    const checkedAt = state.checkedAt!;
    localStorage.setItem('rf-android-release-feed-v1', JSON.stringify({
      version: 1,
      checkedAt: checkedAt + 1_000,
      release: { ...state.latestRelease, certSha256: 'd'.repeat(64) },
    }));

    await expect(checkForAndroidReleaseUpdate()).resolves.toBe(true);
    expect(fake.requests).toBe(1);

    localStorage.setItem('rf-android-release-feed-v1', JSON.stringify({
      version: 1,
      checkedAt,
      release: { ...state.latestRelease, versionCode: 125, versionName: '1.125' },
    }));
    await expect(checkForAndroidReleaseUpdate()).resolves.toBe(true);
    expect(useApp.getState().androidUpdate.latestRelease?.versionCode).toBe(124);
    expect(fake.requests).toBe(1);

    vi.setSystemTime(checkedAt - 60_001);
    await expect(checkForAndroidReleaseUpdate()).resolves.toBe(true);
    expect(fake.requests).toBe(2);
    expect(useApp.getState().androidUpdate.checkedAt).toBe(checkedAt - 60_001);
  });

  it('uses the six-hour interval despite fetch latency and failed cache writes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    const { nativeFetch } = await import('../platform/native');
    const { ANDROID_RELEASE_CHECK_INTERVAL, startAndroidReleaseFeed } = await import('./releaseFeed');
    const scheduler = stubSchedulerGlobals();
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('Storage quota exceeded');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(nativeFetch).mockImplementation(async () => {
      fake.requests++;
      if (fake.requests === 1) {
        await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 30 * 60 * 1000));
      }
      return new Response(JSON.stringify(metadata), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const stop = startAndroidReleaseFeed();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.requests).toBe(1);
    expect(scheduler.setInterval).toHaveBeenCalledWith(
      expect.any(Function),
      ANDROID_RELEASE_CHECK_INTERVAL,
    );

    scheduler.visibilityChange();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.requests).toBe(1);

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(ANDROID_RELEASE_CHECK_INTERVAL * 3 / 4);
    scheduler.visibilityChange();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.requests).toBe(1);

    await vi.advanceTimersByTimeAsync(ANDROID_RELEASE_CHECK_INTERVAL / 4);
    expect(fake.requests).toBe(2);
    stop?.();
  });

  it('does not resume scheduled checks after cleanup while a fetch is in flight', async () => {
    vi.useFakeTimers();
    const { nativeFetch } = await import('../platform/native');
    const { startAndroidReleaseFeed } = await import('./releaseFeed');
    const scheduler = stubSchedulerGlobals();
    let finishFetch: (() => void) | undefined;
    vi.mocked(nativeFetch).mockImplementation(async () => {
      fake.requests++;
      await new Promise<void>((resolve) => { finishFetch = resolve; });
      return new Response(JSON.stringify(metadata), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const stop = startAndroidReleaseFeed();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.requests).toBe(1);
    stop?.();
    finishFetch?.();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);

    expect(fake.requests).toBe(1);
    expect(scheduler.clearInterval).toHaveBeenCalledTimes(1);
  });
});
