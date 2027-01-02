import { describe, expect, it, vi } from 'vitest';
import {
  ANDROID_RELEASE_DOWNLOAD_URL,
  ANDROID_RELEASE_FEED_URL,
  ANDROID_RELEASE_URL,
  STABLE_ANDROID_PACKAGE,
  fetchLatestAndroidRelease,
  isAndroidReleaseCertificateMatch,
  isAndroidReleaseNewer,
  parseAndroidReleaseMetadata,
} from './releaseFeed';

const COMMIT = 'a'.repeat(40);
const SHA256 = 'b'.repeat(64);
const CERT_SHA256 = 'c'.repeat(64);
const metadata = {
  packageName: STABLE_ANDROID_PACKAGE,
  versionCode: 123,
  versionName: '1.123',
  fileName: 'ReelForge.apk',
  commit: COMMIT,
  builtAt: '2027-01-01T12:00:00Z',
  size: 52_428_800,
  sha256: SHA256,
  certSha256: CERT_SHA256,
  runUrl: 'https://github.com/ghuumi/reelforge/actions/runs/123',
};

describe('the Stable Android release feed', () => {
  it('normalizes workflow metadata and uses fixed, repository-owned release URLs', () => {
    expect(parseAndroidReleaseMetadata(metadata)).toEqual({
      versionCode: 123,
      versionName: '1.123',
      builtAt: metadata.builtAt,
      commit: COMMIT,
      size: metadata.size,
      sha256: SHA256,
      certSha256: CERT_SHA256,
      downloadUrl: ANDROID_RELEASE_DOWNLOAD_URL,
      releaseUrl: ANDROID_RELEASE_URL,
    });
  });

  it.each([
    [{ ...metadata, packageName: `${STABLE_ANDROID_PACKAGE}.experimental` }, 'Experimental package'],
    [{ ...metadata, versionName: '1.122' }, 'version-name mismatch'],
    [{ ...metadata, fileName: 'other.apk' }, 'wrong file'],
    [{ ...metadata, versionCode: 0 }, 'zero version'],
    [{ ...metadata, sha256: 'not-a-digest' }, 'invalid APK digest'],
    [{ ...metadata, certSha256: 'd'.repeat(63) }, 'invalid certificate digest'],
    [{ ...metadata, commit: 'short' }, 'invalid commit'],
    [{ ...metadata, builtAt: 'not-a-date' }, 'invalid build time'],
  ])('rejects %s', (value) => {
    expect(() => parseAndroidReleaseMetadata(value)).toThrow(/metadata is incomplete/);
  });

  it('fetches the fixed latest-release metadata asset without credentials', async () => {
    const request = vi.fn(async () => new Response(JSON.stringify(metadata), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    await expect(fetchLatestAndroidRelease(request)).resolves.toMatchObject({
      versionCode: 123,
      downloadUrl: ANDROID_RELEASE_DOWNLOAD_URL,
    });
    expect(request).toHaveBeenCalledWith(ANDROID_RELEASE_FEED_URL, {
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
      },
    });
  });

  it('reports only a higher Android version code as an update', () => {
    const release = parseAndroidReleaseMetadata(metadata);
    expect(isAndroidReleaseNewer(release, 122)).toBe(true);
    expect(isAndroidReleaseNewer(release, 123)).toBe(false);
    expect(isAndroidReleaseNewer(release, 124)).toBe(false);
  });

  it('accepts only a complete release certificate match', () => {
    const release = parseAndroidReleaseMetadata(metadata);
    const info = {
      packageName: STABLE_ANDROID_PACKAGE,
      versionCode: 123,
      versionName: '1.123',
      certSha256: CERT_SHA256,
    };
    expect(isAndroidReleaseCertificateMatch(release, info)).toBe(true);
    expect(isAndroidReleaseCertificateMatch({ ...release, certSha256: 'd'.repeat(64) }, info)).toBe(false);
    expect(isAndroidReleaseCertificateMatch({ ...release, certSha256: 'd'.repeat(63) }, info)).toBe(false);
    expect(isAndroidReleaseCertificateMatch(release, { ...info, certSha256: '' })).toBe(false);
  });

  it('surfaces a failed feed response instead of treating it as current', async () => {
    await expect(fetchLatestAndroidRelease(async () => new Response(null, { status: 503 })))
      .rejects.toThrow('503');
  });
});
