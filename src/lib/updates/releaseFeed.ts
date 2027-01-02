/**
 * Stable Android's public release feed.
 *
 * The workflow publishes ReelForge.json beside the APK at a fixed release-tag
 * URL. The feed validates that metadata, compares it with Android's installed
 * package information, and keeps only a short device-local cache.
 */
import { isNative, nativeAppInfo, nativeFetch, installNativeRelease, type NativeAppInfo } from '../platform/native';
import { useApp, type AndroidReleaseInfo, type AndroidUpdateState } from '../../state/app';

export const STABLE_ANDROID_PACKAGE = 'io.github.monicariverawork.reelforge';
export const ANDROID_RELEASE_URL = 'https://github.com/ghuumi/reelforge/releases/tag/android-latest';
export const ANDROID_RELEASE_DOWNLOAD_URL =
  'https://github.com/ghuumi/reelforge/releases/download/android-latest/ReelForge.apk';
export const ANDROID_RELEASE_FEED_URL =
  'https://github.com/ghuumi/reelforge/releases/download/android-latest/ReelForge.json';
export const ANDROID_RELEASE_CHECK_INTERVAL = 6 * 60 * 60 * 1000;

const CACHE_KEY = 'rf-android-release-feed-v1';
const CACHE_VERSION = 1;
const HASH = /^[0-9a-f]{64}$/i;
let memoryCache: CachedRelease | null = null;
let cacheRejected = false;
let rejectionGeneration = 0;

class ReleaseValidationError extends Error {}

type Request = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
interface CachedRelease {
  version: number;
  checkedAt: number;
  release: AndroidReleaseInfo;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function validMemoryCache(
  isCompatible: (release: AndroidReleaseInfo) => boolean,
): CachedRelease | null {
  if (memoryCache && memoryCache.checkedAt > Date.now() + 60_000) memoryCache = null;
  return memoryCache && isCompatible(memoryCache.release) ? memoryCache : null;
}

function validTimestamp(value: unknown): string | null {
  return typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
    ? value
    : null;
}

/**
 * Validates release metadata emitted by the Android workflow and returns only
 * fields that the feed uses. Download locations are canonical constants, never
 * URLs from the fetched document.
 */
export function parseAndroidReleaseMetadata(value: unknown): AndroidReleaseInfo {
  const data = object(value);
  if (!data) throw new TypeError('The Android release metadata is not an object.');
  const versionCode = nonNegativeInteger(data.versionCode);
  const size = nonNegativeInteger(data.size);
  const builtAt = validTimestamp(data.builtAt);
  const commit = data.commit;
  const sha256 = data.sha256;
  const certSha256 = data.certSha256;
  if (
    data.packageName !== STABLE_ANDROID_PACKAGE ||
    versionCode === null ||
    versionCode < 1 ||
    data.versionName !== `1.${versionCode}` ||
    data.fileName !== 'ReelForge.apk' ||
    !builtAt ||
    typeof commit !== 'string' ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit) ||
    size === null ||
    size < 1 ||
    typeof sha256 !== 'string' ||
    !HASH.test(sha256) ||
    typeof certSha256 !== 'string' ||
    !HASH.test(certSha256)
  ) {
    throw new TypeError('The Android release metadata is incomplete or describes a different package.');
  }
  return {
    versionCode,
    versionName: `1.${versionCode}`,
    builtAt,
    commit: commit.toLowerCase(),
    size,
    sha256: sha256.toLowerCase(),
    certSha256: certSha256.toLowerCase(),
    downloadUrl: ANDROID_RELEASE_DOWNLOAD_URL,
    releaseUrl: ANDROID_RELEASE_URL,
  };
}

/** Returns the parsed Stable Android release metadata from the public feed. */
export async function fetchLatestAndroidRelease(request: Request = nativeFetch): Promise<AndroidReleaseInfo> {
  const response = await request(ANDROID_RELEASE_FEED_URL, {
    cache: 'no-store',
    headers: {
      Accept: 'application/json',
      'Cache-Control': 'no-cache',
    },
  });
  if (!response.ok) throw new Error(`The Android release feed returned ${response.status}.`);
  let metadata: unknown;
  try {
    metadata = await response.json() as unknown;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ReleaseValidationError('The Android release metadata is not valid JSON.', { cause: error });
  }
  try {
    return parseAndroidReleaseMetadata(metadata);
  } catch (error) {
    throw new ReleaseValidationError('The Android release metadata failed validation.', { cause: error });
  }
}

/** Compares two Android version codes without treating version names as semantic versions. */
export function isAndroidReleaseNewer(release: AndroidReleaseInfo, installedVersionCode: number): boolean {
  return Number.isSafeInteger(installedVersionCode) &&
    installedVersionCode > 0 &&
    release.versionCode > installedVersionCode;
}

function readCache(isCompatible: (release: AndroidReleaseInfo) => boolean): CachedRelease | null {
  if (cacheRejected) return null;
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return validMemoryCache(isCompatible);
    const value = object(JSON.parse(raw) as unknown);
    const checkedAt = nonNegativeInteger(value?.checkedAt);
    if (!value || value.version !== CACHE_VERSION || checkedAt === null || checkedAt > Date.now() + 60_000) {
      return validMemoryCache(isCompatible);
    }
    const release = object(value.release);
    if (!release) return validMemoryCache(isCompatible);
    const normalized = parseAndroidReleaseMetadata({
      packageName: STABLE_ANDROID_PACKAGE,
      versionCode: release.versionCode,
      versionName: release.versionName,
      fileName: 'ReelForge.apk',
      builtAt: release.builtAt,
      commit: release.commit,
      size: release.size,
      sha256: release.sha256,
      certSha256: release.certSha256,
    });
    if (
      release.downloadUrl !== ANDROID_RELEASE_DOWNLOAD_URL ||
      release.releaseUrl !== ANDROID_RELEASE_URL
    ) return validMemoryCache(isCompatible);
    if (!isCompatible(normalized)) return validMemoryCache(isCompatible);
    const persisted: CachedRelease = { version: CACHE_VERSION, checkedAt, release: normalized };
    const inMemory = validMemoryCache(isCompatible);
    memoryCache = inMemory && inMemory.checkedAt >= persisted.checkedAt ? inMemory : persisted;
    return memoryCache;
  } catch (error) {
    console.warn('Ignored invalid cached Android release metadata', error);
    return validMemoryCache(isCompatible);
  }
}

function writeCache(checkedAt: number, release: AndroidReleaseInfo) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ version: CACHE_VERSION, checkedAt, release }));
  } catch (error) {
    console.warn('Could not cache the Android release feed', error);
  }
}

function rejectCachedRelease() {
  rejectionGeneration++;
  checking = null;
  memoryCache = null;
  cacheRejected = true;
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch (error) {
    console.warn('Could not remove rejected Android release metadata', error);
  }
  updateState({ status: 'error', latestRelease: null, checkedAt: null });
}

function updateState(patch: Partial<AndroidUpdateState>) {
  const current = useApp.getState().androidUpdate;
  useApp.setState({ androidUpdate: { ...current, ...patch } });
}

function stableState(info: NativeAppInfo, release: AndroidReleaseInfo | null, checkedAt: number | null): AndroidUpdateState {
  return {
    supported: true,
    downloading: useApp.getState().androidUpdate.downloading,
    status: release
      ? isAndroidReleaseNewer(release, info.versionCode) ? 'available' : 'current'
      : 'idle',
    installedVersionCode: info.versionCode,
    installedVersionName: info.versionName,
    latestRelease: release,
    checkedAt,
  };
}

/** A release is usable only if it has the installed Stable package's signing certificate. */
export function isAndroidReleaseCertificateMatch(release: AndroidReleaseInfo, info: NativeAppInfo): boolean {
  return typeof release.certSha256 === 'string' &&
    typeof info.certSha256 === 'string' &&
    /^[0-9a-f]{64}$/i.test(release.certSha256) &&
    /^[0-9a-f]{64}$/i.test(info.certSha256) &&
    release.certSha256.toLowerCase() === info.certSha256.toLowerCase();
}

let identity: Promise<NativeAppInfo | null> | null = null;
let checking: Promise<boolean> | null = null;

/** Reads the actual Android package info so Experimental never receives Stable updates. */
async function stableIdentity(): Promise<NativeAppInfo | null> {
  if (!isNative()) return null;
  if (!identity) {
    identity = nativeAppInfo().then((info) =>
      info?.packageName === STABLE_ANDROID_PACKAGE && info.versionCode > 0 ? info : null,
    );
  }
  return identity;
}

/**
 * Refreshes the release feed unless a recent validated cache already exists.
 * Manual checks pass `true` to bypass that throttle.
 */
export async function checkForAndroidReleaseUpdate(force = false): Promise<boolean> {
  if (checking) return checking;
  const operation = (async () => {
    const generation = rejectionGeneration;
    let info: NativeAppInfo | null;
    try {
      info = await stableIdentity();
    } catch (error) {
      identity = null;
      console.warn('Could not read Android app version information', error);
      return false;
    }
    if (!info || generation !== rejectionGeneration) return false;

    const usableCached = readCache((release) => isAndroidReleaseCertificateMatch(release, info));
    const previous = usableCached ? stableState(info, usableCached.release, usableCached.checkedAt) : stableState(info, null, null);
    useApp.setState({ androidUpdate: previous });
    if (!force && usableCached && Date.now() - usableCached.checkedAt < ANDROID_RELEASE_CHECK_INTERVAL) return true;

    updateState({ status: 'checking' });
    try {
      const release = await fetchLatestAndroidRelease();
      if (!isAndroidReleaseCertificateMatch(release, info)) {
        throw new ReleaseValidationError('The Android release is signed with a different certificate.');
      }
      if (generation !== rejectionGeneration) return false;
      const checkedAt = Date.now();
      memoryCache = { version: CACHE_VERSION, checkedAt, release };
      cacheRejected = false;
      writeCache(checkedAt, release);
      useApp.setState({ androidUpdate: stableState(info, release, checkedAt) });
      return true;
    } catch (error) {
      console.warn('Could not refresh the Android release feed', error);
      if (generation !== rejectionGeneration) return false;
      if (error instanceof ReleaseValidationError) rejectCachedRelease();
      else updateState({ status: 'error' });
      return false;
    }
  })();
  checking = operation;
  try {
    return await operation;
  } finally {
    if (checking === operation) checking = null;
  }
}

let installing: Promise<void> | null = null;
const pendingInstalls = new Map<string, Promise<void>>();

function rejectInstalledRelease(release: AndroidReleaseInfo): boolean {
  const current = useApp.getState().androidUpdate.latestRelease;
  if (current && (
    current.sha256 !== release.sha256 || current.versionCode !== release.versionCode ||
    current.certSha256 !== release.certSha256 || current.size !== release.size
  )) return false;
  rejectCachedRelease();
  return true;
}

/** Verifies the advertised APK, refreshing replaced metadata for at most one newer-APK retry. */
export async function openAndroidReleaseDownload(release: AndroidReleaseInfo): Promise<void> {
  if (release.downloadUrl !== ANDROID_RELEASE_DOWNLOAD_URL) throw new TypeError('This is not the Stable Android release.');
  if (cacheRejected) throw new ReleaseValidationError('The Android release was rejected. Check for updates again.');
  const requested = { ...release };
  const key = JSON.stringify([requested.versionCode, requested.sha256, requested.certSha256, requested.size]);
  const pending = pendingInstalls.get(key);
  if (pending) return pending;
  const operation = (installing ?? Promise.resolve()).catch(() => undefined).then(async () => {
    try {
      await installNativeRelease(requested);
    } catch (error) {
      if (object(error)?.code !== 'RELEASE_VALIDATION_FAILED' || !rejectInstalledRelease(requested)) throw error;
      if (!await checkForAndroidReleaseUpdate(true)) throw error;
      const state = useApp.getState().androidUpdate;
      const refreshed = state.latestRelease;
      if (
        !refreshed ||
        refreshed.sha256 === requested.sha256 ||
        !isAndroidReleaseNewer(refreshed, state.installedVersionCode ?? 0)
      ) {
        rejectCachedRelease();
        throw error;
      }
      if (refreshed.versionCode <= requested.versionCode) throw error;
      try {
        await installNativeRelease(refreshed);
      } catch (retryError) {
        if (object(retryError)?.code === 'RELEASE_VALIDATION_FAILED') rejectInstalledRelease(refreshed);
        throw retryError;
      }
    }
  });
  const tracked = operation.finally(() => {
    pendingInstalls.delete(key);
    if (pendingInstalls.size === 0) {
      installing = null;
      updateState({ downloading: false });
    }
  });
  pendingInstalls.set(key, tracked);
  installing = tracked;
  updateState({ downloading: true });
  return tracked;
}

let started = false;

/**
 * Checks Stable Android on launch, on return to the foreground, and every six
 * hours. A browser build or Experimental package exits without starting work.
 */
export function startAndroidReleaseFeed() {
  if (started || typeof window === 'undefined') return;
  started = true;
  if (!isNative()) return;
  let active = true;
  const timer = window.setInterval(() => {
    if (active) void checkForAndroidReleaseUpdate(true);
  }, ANDROID_RELEASE_CHECK_INTERVAL);
  void checkForAndroidReleaseUpdate();
  const onVisible = () => {
    if (active && document.visibilityState === 'visible') void checkForAndroidReleaseUpdate();
  };
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    active = false;
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
    started = false;
  };
}
