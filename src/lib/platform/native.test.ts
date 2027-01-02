import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NATIVE_LIBRARY_DIRECTORY,
  NATIVE_LIBRARY_FILE,
  NATIVE_MAX_RANGE_BYTES,
  nativeLibraryDirectoryForEdition,
  nativeLegacyRecoveryPackage,
  nativeAppInfo,
  nativeOtherInstalls,
  openNativeInstall,
  openNativeRelease,
  installNativeRelease,
  nativeFetch,
  nativeFetchLimited,
  nativeFileInfo,
  nativeDocumentsPermission,
  nativeLibraryFreeBytes,
  nativePut,
  nativeReadRange,
  nativeReadText,
  nativeReplaceText,
  nativeSaveAtomic,
  nativeSavedFileExists,
  nativeShare,
  nativeWriteFile,
  requestNativeDocumentsPermission,
} from './native';
import { NATIVE_BACKUP_DIRECTORY } from './nativePaths';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// The plugins only exist on a phone. These stand in for them and note what was asked, in order.
const fake = vi.hoisted(() => ({
  log: [] as string[],
  files: [] as { name: string; type: 'file' | 'directory'; mtime: number }[],
  saved: [] as string[],
  contents: {} as Record<string, string>,
  longRanges: [] as { path: string; offset: number; length: number }[],
  indexedPaths: [] as string[],
  listFails: false,
  deleteFails: false,
  renameFails: false,
  permission: 'granted' as 'granted' | 'prompt' | 'denied',
  permissionRequestResult: 'granted' as 'granted' | 'prompt' | 'denied',
  permissionRequests: 0,
  available: 10 * 1024 * 1024,
  installs: [] as unknown[],
  opened: [] as string[],
  openedReleases: [] as string[],
  releaseInstalls: [] as { sha256: string; certSha256: string; size: number; versionCode: number }[],
  releaseError: null as null | Error,
  appInfo: {
    packageName: 'io.github.monicariverawork.reelforge',
    versionCode: 123,
    versionName: '1.123',
    certSha256: 'c'.repeat(64),
  } as { packageName: unknown; versionCode: unknown; versionName: unknown; certSha256: unknown },
  requests: [] as { url: string; headers: Record<string, string>; method?: string; data?: unknown; dataType?: string; disableRedirects?: boolean }[],
  limitedRequests: [] as { url: string; headers: Record<string, string>; maxBytes: number }[],
  limitedReply: null as null | { status: number; headers: Record<string, string>; url: string; data: string; tooLarge: boolean },
  reply: null as null | { status: number; headers: Record<string, string>; data: unknown },
  indexGate: null as null | Promise<void>,
  indexFailurePath: null as string | null,
  unreadablePath: null as string | null,
}));

vi.mock('@capacitor/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@capacitor/core')>()),
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => ({
    getLimited: async (o: { url: string; headers: Record<string, string>; maxBytes: number }) => {
      fake.limitedRequests.push(o);
      return fake.limitedReply ?? { status: 200, headers: {}, url: o.url, data: '', tooLarge: false };
    },
    indexFile: async ({ path }: { path: string }) => {
      fake.log.push(`index ${path}`);
      fake.indexedPaths.push(path);
      if (fake.indexGate) await fake.indexGate;
      if (fake.indexFailurePath === path) throw new Error('Could not index');
    },
    readRange: async (options: { path: string; offset: number; length: number }) => {
      fake.longRanges.push(options);
      return { data: btoa('wide') };
    },
    storageInfo: async () => ({ available: fake.available }),
    appInfo: async () => fake.appInfo,
    openRelease: async ({ url }: { url: string }) => {
      fake.openedReleases.push(url);
    },
    installRelease: async (metadata: { sha256: string; certSha256: string; size: number; versionCode: number }) => {
      fake.releaseInstalls.push(metadata);
      if (fake.releaseError) throw fake.releaseError;
    },
    otherInstalls: async () => ({ installs: fake.installs }),
    openInstall: async ({ package: name }: { package: string }) => {
      fake.opened.push(name);
      return { opened: true };
    },
  }),
  CapacitorHttp: {
    request: async (o: { url: string; headers: Record<string, string> }) => {
      fake.requests.push(o);
      return { url: o.url, ...(fake.reply ?? { status: 200, headers: {}, data: '' }) };
    },
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Cache: 'CACHE', Documents: 'DOCUMENTS' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: {
    checkPermissions: async () => ({ publicStorage: fake.permission }),
    requestPermissions: async () => {
      fake.permissionRequests++;
      fake.permission = fake.permissionRequestResult;
      return { publicStorage: fake.permission };
    },
    readdir: async ({ path }: { path: string }) => {
      fake.log.push(`list ${path}`);
      if (fake.listFails) throw new Error('Folder does not exist');
      return { files: fake.files };
    },
    deleteFile: async ({ path }: { path: string }) => {
      fake.log.push(`delete ${path}`);
      if (fake.deleteFails) throw new Error('Could not delete');
      fake.saved = fake.saved.filter((item) => item !== path);
      delete fake.contents[path];
    },
    writeFile: async ({ path, data }: { path: string; data: string }) => {
      fake.log.push(`write ${path}`);
      fake.saved.push(path);
      fake.contents[path] = data;
    },
    appendFile: async () => undefined,
    stat: async ({ path }: { path: string }) => {
      if (!fake.saved.includes(path)) throw new Error('File does not exist');
      const data = fake.contents[path] ?? '';
      const size = /^[A-Za-z0-9+/]*={0,2}$/.test(data) && data.length % 4 === 0 ? atob(data).length : new TextEncoder().encode(data).length;
      return { type: 'file', size, mtime: 0, uri: `file:///documents/${path}` };
    },
    readFile: async ({ path, offset = 0, length = -1 }: { path: string; offset?: number; length?: number }) => {
      if (fake.unreadablePath === path) throw new Error('Permission denied');
      if (!fake.saved.includes(path)) throw new Error('File does not exist');
      const bytes = Uint8Array.from(atob(fake.contents[path] ?? ''), (char) => char.charCodeAt(0));
      const end = length > 0 ? Math.min(bytes.byteLength, offset + length) : bytes.byteLength;
      let binary = '';
      for (const byte of bytes.subarray(offset, end)) binary += String.fromCharCode(byte);
      return { data: btoa(binary) };
    },
    rename: async ({ from, to }: { from: string; to: string }) => {
      fake.log.push(`rename ${from} ${to}`);
      if (fake.renameFails) throw new Error('Could not rename');
      if (!fake.saved.includes(from)) throw new Error('File does not exist');
      fake.saved = fake.saved.filter((item) => item !== from && item !== to);
      fake.saved.push(to);
      fake.contents[to] = fake.contents[from] ?? '';
      delete fake.contents[from];
    },
    getUri: async ({ path }: { path: string }) => ({ uri: `file:///cache/${path}` }),
  },
}));

vi.mock('@capacitor/share', () => ({
  Share: { share: async ({ files }: { files: string[] }) => void fake.log.push(`share ${files[0]}`) },
}));

describe('publishing an automatic backup', () => {
  const name = `${NATIVE_BACKUP_DIRECTORY.slice('ReelForge/'.length)}/ReelForge-automatic-backup-2026-12-18-2305-0123456789abcdef0123456789abcdef.rfbackup`;
  const path = `ReelForge/${name}`;
  const temp = `${path}.writing`;

  beforeEach(() => {
    fake.log.length = 0;
    fake.saved = [];
    fake.contents = {};
    fake.indexGate = null;
    fake.indexFailurePath = null;
    fake.unreadablePath = null;
    fake.deleteFails = false;
    fake.renameFails = false;
  });
  afterEach(() => {
    fake.renameFails = false;
    fake.indexFailurePath = null;
    fake.unreadablePath = null;
  });

  it('indexes the temporary file before publishing the complete archive', async () => {
    let finish!: () => void;
    fake.indexGate = new Promise<void>((resolve) => { finish = resolve; });
    const saving = nativeSaveAtomic(new Blob(['backup']), name);
    await vi.waitFor(() => expect(fake.log).toContain(`index ${temp}`));
    expect(fake.saved).toContain(temp);
    expect(fake.saved).not.toContain(path);
    finish();
    await expect(saving).resolves.toBe(`Documents/${path}`);
    expect(fake.log.indexOf(`index ${temp}`)).toBeLessThan(fake.log.indexOf(`rename ${temp} ${path}`));
    expect(fake.saved).toContain(path);
    expect(fake.saved).not.toContain(temp);
    expect(atob(fake.contents[path]!)).toBe('backup');
    expect(fake.log).toContain(`index ${path}`);
  });

  it('does not publish an aborted write', async () => {
    const controller = new AbortController();
    const blob = new Blob([new Uint8Array(3 * 1024 * 1024 + 1)]);
    await expect(nativeSaveAtomic(blob, name, {
      signal: controller.signal,
      onProgress: () => controller.abort(),
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fake.saved).not.toContain(path);
    expect(fake.saved).not.toContain(temp);
    expect(fake.log).not.toContain(`rename ${temp} ${path}`);
  });

  it('cleans up the temporary file when publication fails', async () => {
    fake.renameFails = true;
    await expect(nativeSaveAtomic(new Blob(['backup']), name)).rejects.toThrow('Could not rename');
    expect(fake.saved).not.toContain(path);
    expect(fake.saved).not.toContain(temp);
  });

  it('leaves an existing complete archive untouched when publication fails', async () => {
    fake.saved = [path];
    fake.contents[path] = btoa('previous');
    fake.renameFails = true;

    await expect(nativeSaveAtomic(new Blob(['replacement']), name)).rejects.toThrow('Could not rename');
    expect(fake.saved).toContain(path);
    expect(fake.saved).not.toContain(temp);
    expect(atob(fake.contents[path]!)).toBe('previous');
  });

  it('accepts a failed final index only when the published file is readable and complete', async () => {
    fake.indexFailurePath = path;
    await expect(nativeSaveAtomic(new Blob(['backup']), name)).resolves.toBe(`Documents/${path}`);
    expect(fake.saved).toContain(path);
  });

  it('reports final indexing failure if the published file cannot be read', async () => {
    fake.indexFailurePath = path;
    fake.unreadablePath = path;
    await expect(nativeSaveAtomic(new Blob(['backup']), name)).rejects.toThrow('Could not index');
    expect(fake.saved).toContain(path);
  });
});

describe('sharing a file from the Android app', () => {
  const file = () => new File(['backup'], 'new.rfbackup');
  const newCopy = ['write share/new.rfbackup', 'share file:///cache/share/new.rfbackup'];

  beforeEach(() => {
    fake.log.length = 0;
    fake.files = [];
    fake.listFails = false;
    fake.deleteFails = false;
    fake.permission = 'granted';
    fake.permissionRequestResult = 'granted';
    fake.permissionRequests = 0;
    fake.available = 10 * 1024 * 1024;
  });

  it('clears copies from earlier shares that are over a day old before writing the new one', async () => {
    const now = Date.now();
    fake.files = [
      { name: 'old.rfbackup', type: 'file', mtime: now - 2 * DAY },
      { name: 'recent.rfbackup', type: 'file', mtime: now - HOUR },
      { name: 'folder', type: 'directory', mtime: now - 3 * DAY },
    ];
    await expect(nativeShare(file(), 'Reelly? backup')).resolves.toBe('shared');
    expect(fake.log).toEqual(['list share', 'delete share/old.rfbackup', ...newCopy]);
  });

  describe('Android recovery storage access', () => {
    it('checks old-Android Documents permission without prompting', async () => {
      fake.permission = 'prompt';

      await expect(nativeDocumentsPermission()).resolves.toBe('prompt');
      expect(fake.permissionRequests).toBe(0);
    });

    it('treats Android\u2019s rationale prompt as permission still being required', async () => {
      fake.permission = 'prompt-with-rationale' as typeof fake.permission;
      await expect(nativeDocumentsPermission()).resolves.toBe('prompt');
    });

    it('requests Documents permission only through the explicit helper', async () => {
      fake.permission = 'prompt';

      await expect(requestNativeDocumentsPermission()).resolves.toBe(true);
      expect(fake.permissionRequests).toBe(1);
      expect(fake.permission).toBe('granted');
    });

    it('reads the shared volume free space from the native library plugin', async () => {
      fake.available = 123_456;
      await expect(nativeLibraryFreeBytes()).resolves.toBe(123_456);
    });

    it('lists other installed editions from Android, dropping malformed entries, and opens the chosen one', async () => {
      fake.installs = [
        { package: 'io.github.monicariverawork.reelforge.experimental', label: 'Reelly? Experimental' },
        { package: 'io.github.ghuumiruma.reelforge', label: '' },
        { label: 'no package' },
        null,
      ];
      await expect(nativeOtherInstalls()).resolves.toEqual([
        { package: 'io.github.monicariverawork.reelforge.experimental', label: 'Reelly? Experimental' },
        { package: 'io.github.ghuumiruma.reelforge', label: 'io.github.ghuumiruma.reelforge' },
      ]);
      await expect(openNativeInstall('io.github.ghuumiruma.reelforge')).resolves.toBe(true);
      expect(fake.opened).toEqual(['io.github.ghuumiruma.reelforge']);
    });

    it('reads the real Android package version and opens only the release page', async () => {
      await expect(nativeAppInfo()).resolves.toEqual(fake.appInfo);
      const url = 'https://github.com/ghuumi/reelforge/releases/tag/android-latest';
      await expect(openNativeRelease(url)).resolves.toBeUndefined();
      expect(fake.openedReleases).toEqual([url]);
      await expect(openNativeRelease('https://github.com/ghuumi/reelforge/releases/download/android-latest/ReelForge.apk'))
        .rejects.toThrow(/not part of/);
      await expect(openNativeRelease('https://github.com/ghuumi/other/releases/download/ReelForge.apk'))
        .rejects.toThrow(/not part of/);
      await expect(openNativeRelease('https://github.com.evil.test/ghuumi/reelforge/releases/tag/android-latest'))
        .rejects.toThrow(/not part of/);
      await expect(openNativeRelease(`${url}?download=1`)).rejects.toThrow(/not part of/);
      expect(fake.openedReleases).toEqual([url]);
    });

    it('passes only verification metadata to the installer and preserves native failures', async () => {
      fake.releaseInstalls = [];
      const release = {
        sha256: 'a'.repeat(64), certSha256: 'b'.repeat(64), size: 1024, versionCode: 124,
        downloadUrl: 'https://example.test/untrusted.apk',
      };
      await installNativeRelease(release);
      expect(fake.releaseInstalls).toEqual([{
        sha256: release.sha256, certSha256: release.certSha256, size: 1024, versionCode: 124,
      }]);
      const failure = Object.assign(new Error('Invalid APK'), { code: 'RELEASE_VALIDATION_FAILED' });
      fake.releaseError = failure;
      try {
        await expect(installNativeRelease(release)).rejects.toBe(failure);
      } finally {
        fake.releaseError = null;
      }
    });

    it('fails closed when the installed certificate is absent or malformed', async () => {
      const original = fake.appInfo;
      fake.appInfo = { ...original, certSha256: undefined };
      await expect(nativeAppInfo()).rejects.toThrow(/invalid installed app information/);
      fake.appInfo = { ...original, certSha256: 'd'.repeat(63) };
      await expect(nativeAppInfo()).rejects.toThrow(/invalid installed app information/);
      fake.appInfo = original;
    });
  });

  it('still shares when nothing has been shared before', async () => {
    fake.listFails = true;
    await expect(nativeShare(file(), 'Reelly? backup')).resolves.toBe('shared');
    expect(fake.log).toEqual(['list share', ...newCopy]);
  });

  it('still shares when an old copy cannot be removed', async () => {
    fake.files = [{ name: 'old.rfbackup', type: 'file', mtime: Date.now() - 2 * DAY }];
    fake.deleteFails = true;
    await expect(nativeShare(file(), 'Reelly? backup')).resolves.toBe('shared');
    expect(fake.log).toEqual(['list share', 'delete share/old.rfbackup', ...newCopy]);
  });
});

describe('checking for a file already saved on the phone', () => {
  beforeEach(() => {
    fake.saved = [];
  });

  describe('the package-owned Android recovery file', () => {
    beforeEach(() => {
      fake.log.length = 0;
      fake.saved = [];
      fake.contents = {};
      fake.longRanges.length = 0;
      fake.indexedPaths.length = 0;
      fake.indexGate = null;
      fake.deleteFails = false;
    });

    it('scopes recovery paths to the Android package that owns the build', async () => {
      expect(NATIVE_LIBRARY_FILE).toBe('ReelForge/Library/io.github.monicariverawork.reelforge/manifest.json');
      expect(NATIVE_LIBRARY_DIRECTORY).toBe('ReelForge/Library/io.github.monicariverawork.reelforge');
      expect(nativeLibraryDirectoryForEdition('experimental')).toBe(
        'ReelForge/Library/io.github.monicariverawork.reelforge.experimental',
      );
      expect(nativeLegacyRecoveryPackage('stable')).toBe('io.github.ghuumiruma.reelforge');
      expect(nativeLegacyRecoveryPackage('experimental')).toBe('io.github.ghuumiruma.reelforge.experimental');
      fake.saved = [NATIVE_LIBRARY_FILE];
      fake.contents[NATIVE_LIBRARY_FILE] = btoa('x');
      await expect(nativeFileInfo(NATIVE_LIBRARY_FILE)).resolves.toEqual({ size: 1, mtime: 0 });
    });

    it('reads a recovery manifest through bounded native ranges', async () => {
      fake.saved = [NATIVE_LIBRARY_FILE];
      fake.contents[NATIVE_LIBRARY_FILE] = btoa('library');
      await expect(nativeReadText(NATIVE_LIBRARY_FILE, 1024)).resolves.toBe('library');
      await expect(nativeReadRange(NATIVE_LIBRARY_FILE, 0, 3)).resolves.toEqual(new TextEncoder().encode('lib'));
      await expect(nativeReadRange(NATIVE_LIBRARY_FILE, 0, NATIVE_MAX_RANGE_BYTES + 1)).rejects.toThrow('range is invalid');
      await expect(nativeReadRange(NATIVE_LIBRARY_FILE, 2_147_483_648, 4)).resolves.toEqual(new TextEncoder().encode('wide'));
      expect(fake.longRanges).toEqual([{ path: NATIVE_LIBRARY_FILE, offset: 2_147_483_648, length: 4 }]);
    });

    it('keeps the old manifest until an atomic replacement is complete', async () => {
      fake.saved = [NATIVE_LIBRARY_FILE];
      fake.contents[NATIVE_LIBRARY_FILE] = 'old';
      await nativeReplaceText(NATIVE_LIBRARY_FILE, 'new');
      expect(fake.log).toContain(`rename ${NATIVE_LIBRARY_FILE} ${NATIVE_LIBRARY_FILE}.previous`);
      expect(fake.log).toContain(`rename ${NATIVE_LIBRARY_FILE}.writing ${NATIVE_LIBRARY_FILE}`);
      expect(fake.log.at(-1)).toBe(`delete ${NATIVE_LIBRARY_FILE}.previous`);
      expect(fake.saved).toContain(NATIVE_LIBRARY_FILE);
      expect(fake.indexedPaths.at(-1)).toBe(NATIVE_LIBRARY_FILE);
      expect(atob(fake.contents[NATIVE_LIBRARY_FILE]!)).toBe('new');
    });

    // Capacitor scans each write without waiting. A rename while that scan still runs can leave the renamed file
    // without the app's ownership record, and every later read of it fails with EACCES.
    it('lets Android finish indexing a new manifest before renaming it into place', async () => {
      const writing = `${NATIVE_LIBRARY_FILE}.writing`;
      let finishIndex!: () => void;
      fake.indexGate = new Promise<void>((resolve) => {
        finishIndex = resolve;
      });
      const replacement = nativeReplaceText(NATIVE_LIBRARY_FILE, '{"snapshot":"new"}');

      await vi.waitFor(() => expect(fake.log).toContain(`index ${writing}`));
      expect(fake.log).not.toContain(`rename ${writing} ${NATIVE_LIBRARY_FILE}`);

      finishIndex();
      await replacement;
      const indexed = fake.log.indexOf(`index ${writing}`);
      expect(indexed).toBeGreaterThan(fake.log.indexOf(`write ${writing}`));
      expect(indexed).toBeLessThan(fake.log.indexOf(`rename ${writing} ${NATIVE_LIBRARY_FILE}`));
    });

    it('lets Android finish indexing a part-written recovery file before deleting it', async () => {
      const path = 'ReelForge/Library/partial.bin';
      const stop = new AbortController();
      const blob = new Blob([new Uint8Array(3 * 1024 * 1024 + 1)]);
      let finishIndex!: () => void;
      fake.indexGate = new Promise<void>((resolve) => {
        finishIndex = resolve;
      });

      const write = nativeWriteFile(blob, path, { signal: stop.signal, onProgress: () => stop.abort() });
      await vi.waitFor(() => expect(fake.log).toContain(`index ${path}`));
      expect(fake.log).not.toContain(`delete ${path}`);

      finishIndex();
      await expect(write).rejects.toThrow();
      expect(fake.log).toEqual([`write ${path}`, `index ${path}`, `delete ${path}`]);
    });

    it('writes an empty file once instead of appending an unbounded stream of empty chunks', async () => {
      const blob = new Blob([]);
      const slice = vi.spyOn(blob, 'slice');
      await expect(nativeWriteFile(blob, 'ReelForge/Library/empty.bin')).resolves.toBe(
        'file:///cache/ReelForge/Library/empty.bin',
      );
      expect(fake.log).toEqual(['write ReelForge/Library/empty.bin', 'index ReelForge/Library/empty.bin']);
      expect(slice).not.toHaveBeenCalled();
      expect(atob(fake.contents['ReelForge/Library/empty.bin']!)).toBe('');
    });

    it('recovers the previous complete file after an interrupted canonical rename', async () => {
      fake.saved = [`${NATIVE_LIBRARY_FILE}.previous`, `${NATIVE_LIBRARY_FILE}.writing`];
      fake.contents[`${NATIVE_LIBRARY_FILE}.previous`] = btoa('{"snapshot":"old"}');
      fake.contents[`${NATIVE_LIBRARY_FILE}.writing`] = btoa('{"snapshot":"new"}');

      await expect(nativeReadText(NATIVE_LIBRARY_FILE, 1024)).resolves.toBe('{"snapshot":"old"}');
      expect(fake.log[0]).toBe(`rename ${NATIVE_LIBRARY_FILE}.previous ${NATIVE_LIBRARY_FILE}`);
      expect(fake.saved).toContain(NATIVE_LIBRARY_FILE);
    });

    it('promotes a complete initial write when there is no previous canonical file', async () => {
      fake.saved = [`${NATIVE_LIBRARY_FILE}.writing`];
      fake.contents[`${NATIVE_LIBRARY_FILE}.writing`] = btoa('{"snapshot":"complete"}');

      await expect(nativeReadText(NATIVE_LIBRARY_FILE, 1024)).resolves.toBe('{"snapshot":"complete"}');
      expect(fake.saved).toContain(NATIVE_LIBRARY_FILE);
      expect(fake.saved).not.toContain(`${NATIVE_LIBRARY_FILE}.writing`);
    });

    it('lets Android finish indexing an interrupted initial write before promoting it', async () => {
      const writing = `${NATIVE_LIBRARY_FILE}.writing`;
      fake.saved = [writing];
      fake.contents[writing] = btoa('{"snapshot":"complete"}');
      let finishIndex!: () => void;
      fake.indexGate = new Promise<void>((resolve) => {
        finishIndex = resolve;
      });
      const read = nativeReadText(NATIVE_LIBRARY_FILE, 1024);

      await vi.waitFor(() => expect(fake.log).toContain(`index ${writing}`));
      expect(fake.log).not.toContain(`rename ${writing} ${NATIVE_LIBRARY_FILE}`);

      finishIndex();
      await expect(read).resolves.toBe('{"snapshot":"complete"}');
      expect(fake.log.indexOf(`index ${writing}`)).toBeLessThan(fake.log.indexOf(`rename ${writing} ${NATIVE_LIBRARY_FILE}`));
    });

    it('reconciles an interrupted replacement before deleting its fallback files', async () => {
      fake.saved = [`${NATIVE_LIBRARY_FILE}.previous`, `${NATIVE_LIBRARY_FILE}.writing`];
      fake.contents[`${NATIVE_LIBRARY_FILE}.previous`] = btoa('{"snapshot":"old"}');
      fake.contents[`${NATIVE_LIBRARY_FILE}.writing`] = btoa('{"snapshot":"interrupted"}');

      await nativeReplaceText(NATIVE_LIBRARY_FILE, '{"snapshot":"fresh"}');

      expect(fake.log.indexOf(`rename ${NATIVE_LIBRARY_FILE}.previous ${NATIVE_LIBRARY_FILE}`)).toBe(0);
      expect(fake.log.indexOf(`delete ${NATIVE_LIBRARY_FILE}.writing`)).toBeGreaterThan(0);
      expect(atob(fake.contents[NATIVE_LIBRARY_FILE]!)).toBe('{"snapshot":"fresh"}');
    });
  });

  it('finds files under Documents/ReelForge and reports the rest as absent', async () => {
    fake.saved = ['ReelForge/Cloud/clip.mp4'];
    await expect(nativeSavedFileExists('Cloud/clip.mp4')).resolves.toBe(true);
    await expect(nativeSavedFileExists('Cloud/clip (2).mp4')).resolves.toBe(false);
    await expect(nativeSavedFileExists('clip.mp4')).resolves.toBe(false);
  });
});

describe('fetching through the phone’s own networking', () => {
  beforeEach(() => {
    fake.reply = null;
    fake.limitedRequests.length = 0;
    fake.limitedReply = null;
  });

  it('sends the User-Agent and Referer a WebView Request drops, and leaves cookies to the phone’s cookie jar', async () => {
    // Android's WebView (Chromium) quietly removes these from a Request; Node keeps them, so remove them here too.
    class WebViewRequest extends Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        super(input, init);
        for (const h of ['user-agent', 'referer', 'origin', 'cookie']) this.headers.delete(h);
      }
    }
    vi.stubGlobal('Request', WebViewRequest);
    try {
      await nativeFetch('https://v.example/clip.mp4', {
        headers: { 'User-Agent': 'Desktop browser', Referer: 'https://www.tiktok.com/', Cookie: 'made=up', Range: 'bytes=0-9' },
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fake.requests.at(-1)?.headers).toEqual({ 'user-agent': 'Desktop browser', referer: 'https://www.tiktok.com/', range: 'bytes=0-9' });
  });

  it('disables native redirects for authenticated broker calls without changing ordinary networking', async () => {
    fake.reply = { status: 200, headers: {}, data: '' };
    await nativeFetch('https://library.example.test/library/assets', { redirect: 'error', headers: { Authorization: 'Bearer library-token' } });
    expect(fake.requests.at(-1)?.disableRedirects).toBe(true);
    await nativeFetch('https://www.youtube.com/sw.js_data');
    expect(fake.requests.at(-1)?.disableRedirects).toBe(false);
  });

  it('uses the cookie-free bounded native request and discards an oversized body', async () => {
    fake.limitedReply = {
      status: 200, headers: { 'content-type': 'application/json' }, url: 'https://library.example.test/library/connection',
      data: '', tooLarge: true,
    };
    const response = await nativeFetchLimited('https://library.example.test/library/connection', {
      method: 'GET', credentials: 'omit', headers: { Accept: 'application/json' },
    }, 4096);

    expect(await response.text()).toBe('');
    expect(fake.limitedRequests).toEqual([{
      url: 'https://library.example.test/library/connection',
      headers: { accept: 'application/json' },
      maxBytes: 4096,
    }]);
  });

  // CapacitorHttp sends text, not base64, for anything labelled JSON (parsed when it can be) and for error bodies.
  it('reads bodies the phone sends as text as text', async () => {
    const read = async (reply: NonNullable<typeof fake.reply>) => {
      fake.reply = reply;
      const res = await nativeFetch('https://www.youtube.com/sw.js_data');
      return [res.status, await res.text()];
    };
    expect(await read({ status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' }, data: ")]}'\n[[1]]" })).toEqual([200, ")]}'\n[[1]]"]);
    expect(await read({ status: 200, headers: { 'content-type': 'application/json' }, data: { ok: true } })).toEqual([200, '{"ok":true}']);
    expect(await read({ status: 403, headers: { 'Content-Type': 'text/plain' }, data: 'Forbidden' })).toEqual([403, 'Forbidden']);
    expect(await read({ status: 206, headers: { 'Content-Type': 'video/mp4' }, data: btoa('mp4 bytes') })).toEqual([206, 'mp4 bytes']);
  });

  it('base64-encodes bounded binary uploads for the native bridge', async () => {
    fake.reply = { status: 201, headers: {}, data: '' };
    await nativePut('https://account.blob.core.windows.net/container/file?sig=token', new Blob([new Uint8Array([0, 255, 16])]), {
      headers: { 'Content-Type': 'video/mp4' },
    });

    expect(fake.requests.at(-1)).toMatchObject({
      method: 'PUT',
      headers: { 'content-type': 'video/mp4' },
      data: 'AP8Q',
      dataType: 'file',
    });
  });
});
