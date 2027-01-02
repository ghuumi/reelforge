import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  info: {
    packageName: 'io.github.monicariverawork.reelforge',
    versionCode: 123,
    versionName: '1.123',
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
  openNativeRelease: vi.fn(async () => undefined),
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

beforeEach(() => {
  vi.resetModules();
  fake.info = {
    packageName: 'io.github.monicariverawork.reelforge',
    versionCode: 123,
    versionName: '1.123',
  };
  fake.requests = 0;
  vi.stubGlobal('localStorage', memoryStorage());
});

afterEach(() => vi.unstubAllGlobals());

describe('the Android release controller', () => {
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
    };
    const { useApp } = await import('../../state/app');
    const { checkForAndroidReleaseUpdate } = await import('./releaseFeed');

    await expect(checkForAndroidReleaseUpdate(true)).resolves.toBe(false);
    expect(fake.requests).toBe(0);
    expect(useApp.getState().androidUpdate.status).toBe('unsupported');
  });
});
