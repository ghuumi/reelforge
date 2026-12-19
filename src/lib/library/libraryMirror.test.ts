import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';
import type { LocalLibraryRecord } from './librarySnapshot';

const fake = vi.hoisted(() => ({
  revision: '0',
  actor: 'stable-install',
  local: [] as LocalLibraryRecord[],
  texts: new Map<string, string>(),
  binary: new Map<string, Uint8Array<ArrayBuffer>>(),
  unreadable: new Set<string>(),
  permissionDenied: new Set<string>(),
  deniedOnce: new Set<string>(),
  nullReads: new Set<string>(),
  rangeErrors: new Map<string, Error>(),
  mtimes: new Map<string, number>(),
  nextMtime: 1,
  writes: [] as string[],
  textReads: [] as string[],
  persistentWriteError: null as null | ((path: string) => Error | undefined),
  directoryReads: 0,
  recordLists: 0,
  writeHook: null as null | ((path: string) => Promise<void>),
  merged: [] as LocalLibraryRecord[],
  settings: new Map<string, string>(),
  permission: 'granted' as 'granted' | 'prompt' | 'denied',
  permissionChecks: 0,
  freeBytes: Number.MAX_SAFE_INTEGER,
  rangeReads: 0,
}));

vi.mock('../platform/native', () => ({
  isNative: () => true,
  NATIVE_LIBRARY_ALIAS_PACKAGE: 'io.github.ghuumiruma.reelforge',
  NATIVE_LIBRARY_ALIAS_DIRECTORY: 'ReelForge/Library/io.github.ghuumiruma.reelforge',
  NATIVE_LIBRARY_ALIAS_MANIFEST: 'ReelForge/Library/io.github.ghuumiruma.reelforge/manifest.json',
  NATIVE_LIBRARY_ALIAS_HEADS: 'ReelForge/Library/io.github.ghuumiruma.reelforge/heads',
  NATIVE_LIBRARY_MANIFEST: 'ReelForge/Library/io.github.monicariverawork.reelforge/manifest.json',
  NATIVE_LIBRARY_LEGACY_DIRECTORY: 'ReelForge/Library',
  NATIVE_LIBRARY_LEGACY_MANIFEST: 'ReelForge/Library/manifest.json',
  NATIVE_LIBRARY_LEGACY_FILE: 'ReelForge/Library/ReelForge-library.rfbackup',
  NATIVE_LIBRARY_HEADS: 'ReelForge/Library/io.github.monicariverawork.reelforge/heads',
  NATIVE_LIBRARY_LEGACY_HEADS: 'ReelForge/Library/heads',
  NATIVE_LIBRARY_CHUNKS: 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks',
  nativeDirectory: async (path: string) => {
    fake.directoryReads++;
    if (fake.permissionDenied.has(path)) throw new Error(`EACCES: Could not read ${path}`);
    const prefix = `${path}/`;
    const names = [...fake.texts.keys(), ...fake.binary.keys()].filter((name) => name.startsWith(prefix));
    const directories = [...new Set(names.filter((name) => name.slice(prefix.length).includes('/')).map((name) => name.slice(prefix.length).split('/')[0]))];
    return [
      ...directories.map((name) => ({ name, type: 'directory' as const, mtime: 0 })),
      ...names.filter((name) => !name.slice(prefix.length).includes('/')).map((name) => ({
        name: name.slice(prefix.length),
        type: 'file' as const,
        size: (fake.texts.get(name) ?? fake.binary.get(name))?.length ?? 0,
        mtime: fake.mtimes.get(name) ?? 0,
      })),
    ];
  },
  nativeDocumentsPermission: async () => {
    fake.permissionChecks++;
    return fake.permission;
  },
  nativeLibraryFreeBytes: async () => fake.freeBytes,
  nativeFileInfo: async (path: string) => {
    const text = fake.texts.get(path);
    const binary = fake.binary.get(path);
    if (text === undefined && binary === undefined) return null;
    return {
      size: text === undefined ? binary!.byteLength : new TextEncoder().encode(text).byteLength,
      mtime: fake.mtimes.get(path) ?? 0,
    };
  },
  nativeReadText: async (path: string) => {
    fake.textReads.push(path);
    if (fake.deniedOnce.delete(path)) throw new Error(`EACCES: Could not read ${path}`);
    if (fake.permissionDenied.has(path)) throw new Error(`EACCES: Could not read ${path}`);
    if (fake.unreadable.has(path)) throw new Error(`Could not read ${path}`);
    if (fake.nullReads.has(path)) return null;
    if (!fake.texts.has(path)) {
      const previous = `${path}.previous`;
      const writing = `${path}.writing`;
      if (fake.texts.has(previous)) {
        fake.texts.set(path, fake.texts.get(previous)!);
        fake.texts.delete(previous);
      } else if (fake.texts.has(writing)) {
        try {
          JSON.parse(fake.texts.get(writing)!);
          fake.texts.set(path, fake.texts.get(writing)!);
          fake.texts.delete(writing);
        } catch {
          // An incomplete initial write is not promoted by native text reconciliation.
        }
      }
    }
    return fake.texts.get(path) ?? null;
  },
  nativeReadRange: async (path: string, offset: number, length: number) => {
    const error = fake.rangeErrors.get(path);
    if (error) throw error;
    if (fake.permissionDenied.has(path)) throw new Error(`open failed: EACCES (Permission denied): ${path}`);
    const text = fake.texts.get(path);
    if (text !== undefined) return new TextEncoder().encode(text).slice(offset, offset + length);
    fake.rangeReads++;
    const bytes = fake.binary.get(path);
    if (!bytes) throw new Error(`Missing ${path}`);
    return bytes.slice(offset, offset + length);
  },
  nativeWriteFile: async (blob: Blob, path: string) => {
    if (fake.permissionDenied.has(path)) throw new Error(`open failed: EACCES (Permission denied): ${path}`);
    fake.writes.push(path);
    fake.binary.set(path, new Uint8Array(await blob.arrayBuffer()));
    fake.mtimes.set(path, fake.nextMtime++);
    return `file://${path}`;
  },
  nativeReplaceText: async (path: string, text: string) => {
    if (fake.permissionDenied.has(path)) throw new Error(`rename failed: EACCES (Permission denied): ${path}`);
    const persistentError = fake.persistentWriteError?.(path);
    if (persistentError) throw persistentError;
    fake.writes.push(path);
    const hook = fake.writeHook;
    fake.writeHook = null;
    if (hook) await hook(path);
    fake.texts.set(path, text);
    fake.mtimes.set(path, fake.nextMtime++);
  },
  nativeRemoveFile: async (path: string) => {
    fake.texts.delete(path);
    fake.binary.delete(path);
    fake.mtimes.delete(path);
  },
}));

vi.mock('../db', () => ({
  currentLibraryActor: () => fake.actor,
  libraryRevision: () => fake.revision,
  listLocalLibraryRecords: async () => {
    fake.recordLists++;
    return fake.local;
  },
  projectMediaIds: (project: Project) => project.id === 'incomplete' ? ['missing'] : [],
  hasMedia: async (id: string) => id !== 'missing',
  mergeLocalLibraryRecord: async (record: LocalLibraryRecord) => {
    fake.merged.push(record);
    const at = fake.local.findIndex((item) => item.kind === record.kind && item.id === record.id);
    const result = at < 0 ? 'added' : 'updated';
    if (at < 0) fake.local.push(record);
    else fake.local[at] = record;
    return record.deleted ? 'deleted' : result;
  },
}));

vi.mock('../backup/backupStore', () => ({
  appStore: {
    getSetting: async (key: string) => fake.settings.get(key) ?? null,
    setSetting: async (key: string, value: string) => void fake.settings.set(key, value),
  },
}));

vi.mock('../build', () => ({ BUILD_ID: 'test' }));

import { createLibraryManifest, LIBRARY_CHANGED_EVENT, parseLibraryManifest, sha256Hex } from './librarySnapshot';
import {
  LIBRARY_SYNC_ERROR_EVENT,
  LIBRARY_SYNC_PROGRESS_EVENT,
  LibraryMirrorPublicationError,
  startNativeLibraryMirror,
  syncNativeLibrary,
} from './libraryMirror';
import {
  NATIVE_LIBRARY_ALIAS_HEADS,
  NATIVE_LIBRARY_ALIAS_MANIFEST,
  NATIVE_LIBRARY_HEADS,
  NATIVE_LIBRARY_LEGACY_HEADS,
  NATIVE_LIBRARY_LEGACY_MANIFEST,
  NATIVE_LIBRARY_MANIFEST,
} from '../platform/native';

describe('the chunked native recovery mirror', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };

  beforeEach(() => {
    values.clear();
    fake.revision = '1';
    fake.local = [];
    fake.texts.clear();
    fake.binary.clear();
    fake.unreadable.clear();
    fake.permissionDenied.clear();
    fake.deniedOnce.clear();
    fake.nullReads.clear();
    fake.rangeErrors.clear();
    fake.mtimes.clear();
    fake.nextMtime = 1;
    fake.writes.length = 0;
    fake.textReads.length = 0;
    fake.directoryReads = 0;
    fake.recordLists = 0;
    fake.writeHook = null;
    fake.persistentWriteError = null;
    fake.merged.length = 0;
    fake.settings.clear();
    fake.permission = 'granted';
    fake.permissionChecks = 0;
    fake.freeBytes = Number.MAX_SAFE_INTEGER;
    fake.rangeReads = 0;
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('navigator', { storage: {} });
  });

  it('marks an empty recovery pass complete when there is no mirror to publish', async () => {
    await expect(syncNativeLibrary()).resolves.toEqual({
      recoveryComplete: true,
      mirrorPublication: 'not-needed',
      restored: 0,
      mirrored: false,
      records: 0,
    });
    expect(fake.writes).toEqual([]);
  });

  const localProject = (id = 'p1'): Extract<LocalLibraryRecord, { kind: 'project'; deleted: false }> => ({
    kind: 'project',
    id,
    deleted: false,
    version: { clock: 10, actor: fake.actor },
    value: {
      id, name: 'Kept', createdAt: 1, updatedAt: 2, version: 1, aspect: '9:16', fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 }, main: [], overlays: [], texts: [], audios: [],
    },
  });

  const LEGACY_FILE = 'ReelForge/Library/ReelForge-library.rfbackup';
  const CHUNKS = 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks';
  const mediaAsset = (id: string) => ({
    id, name: `${id}.mp4`, kind: 'video' as const, mime: 'video/mp4', size: 4, duration: 1, width: 720, height: 1280,
    hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1,
  });
  /** An older build's single-file backup: magic and format, inline media bytes, the JSON index, its length, magic. */
  const legacyBackup = (index: object, data = new Uint8Array()) => {
    const json = new TextEncoder().encode(JSON.stringify({ app: 'reelforge', format: 1, projects: [], folders: [], media: [], clips: [], settings: {}, ...index }));
    const magic = new TextEncoder().encode('RFBACKUP');
    const bytes = new Uint8Array(12 + data.length + json.length + 12);
    bytes.set(magic);
    new DataView(bytes.buffer).setUint32(8, 1, true);
    bytes.set(data, 12);
    bytes.set(json, 12 + data.length);
    new DataView(bytes.buffer).setUint32(12 + data.length + json.length, json.length, true);
    bytes.set(magic, 16 + data.length + json.length);
    return bytes;
  };

  it('publishes a per-install head and an atomic canonical manifest once', async () => {
    fake.local = [
      {
        kind: 'project',
        id: 'p1',
        deleted: false,
        version: { clock: 10, actor: fake.actor },
        value: {
          id: 'p1',
          name: 'First',
          createdAt: 1,
          updatedAt: 1,
          version: 1,
          aspect: '9:16',
          fps: 30,
          background: { mode: 'blur', color: '#000000', blur: 0.6 },
          main: [],
          overlays: [],
          texts: [],
          audios: [],
        },
      },
    ];

    await expect(syncNativeLibrary()).resolves.toEqual({
      recoveryComplete: true,
      mirrorPublication: 'published',
      restored: 0,
      mirrored: true,
      records: 1,
    });
    expect(fake.writes).toContain('ReelForge/Library/io.github.monicariverawork.reelforge/heads/stable-install.json');
    expect(fake.writes).toContain(NATIVE_LIBRARY_MANIFEST);

    fake.writes.length = 0;
    await expect(syncNativeLibrary()).resolves.toEqual({
      recoveryComplete: true,
      mirrorPublication: 'unchanged',
      restored: 0,
      mirrored: false,
      records: 1,
    });
    expect(fake.writes).toEqual([]);
  });

  it('restores an incomplete project and keeps restoring later records', async () => {
    const base: Project = {
      id: 'incomplete',
      name: 'Needs a file',
      createdAt: 1,
      updatedAt: 2,
      version: 1,
      aspect: '9:16',
      fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 },
      main: [{ id: 'missing-item', type: 'video', mediaId: 'missing', start: 0, duration: 1 } as Project['main'][number]],
      overlays: [],
      texts: [],
      audios: [],
    };
    const manifest = await createLibraryManifest(
      [
        { kind: 'project', id: base.id, deleted: false, version: { clock: 10, actor: 'old' }, value: base },
        {
          kind: 'project',
          id: 'later',
          deleted: false,
          version: { clock: 11, actor: 'old' },
          value: { ...base, id: 'later', name: 'Later project', main: [] },
        },
      ],
      {},
      { build: 'old', writer: 'old' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: true,
      mirrorPublication: 'published',
      restored: 2,
      mirrored: true,
    });
    expect(fake.merged.map((record) => record.id)).toEqual(['incomplete', 'later']);
  });

  it('skips automatic Documents work until old Android grants permission', async () => {
    fake.permission = 'prompt';
    fake.local = [
      {
        kind: 'project',
        id: 'p1',
        deleted: false,
        version: { clock: 10, actor: fake.actor },
        value: {
          id: 'p1',
          name: 'Private project',
          createdAt: 1,
          updatedAt: 1,
          version: 1,
          aspect: '9:16',
          fps: 30,
          background: { mode: 'blur', color: '#000000', blur: 0.6 },
          main: [],
          overlays: [],
          texts: [],
          audios: [],
        },
      },
    ];

    await expect(syncNativeLibrary()).resolves.toEqual({
      recoveryComplete: false,
      mirrorPublication: 'not-attempted',
      restored: 0,
      mirrored: false,
      records: 0,
      permissionRequired: true,
    });
    expect(fake.permissionChecks).toBe(1);
    expect(fake.writes).toEqual([]);
  });

  it('publishes a fresh copy beside a manifest Android denies, explaining it while nothing is local', async () => {
    fake.permission = 'granted';
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, '{}');
    fake.permissionDenied.add(NATIVE_LIBRARY_MANIFEST);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 0,
      mirrored: true,
      permissionRequired: true,
      warning: expect.stringContaining('Documents access is denied'),
    });
    expect(fake.texts.get(NATIVE_LIBRARY_MANIFEST)).toBe('{}');
    expect(fake.writes).toContain(NATIVE_LIBRARY_MANIFEST.replace(/\.json$/, '-1.json'));
  });

  it('restores from the fresh copy that replaced a denied manifest, retaining unused chunks', async () => {
    fake.local = [localProject()];
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, '{}');
    fake.mtimes.set(NATIVE_LIBRARY_MANIFEST, 1000);
    fake.permissionDenied.add(NATIVE_LIBRARY_MANIFEST);
    const chunks = 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks';
    // Either chunk may be referenced by the denied manifest, even after an in-place repair.
    fake.binary.set(`${chunks}/before.bin`, new Uint8Array([1]));
    fake.mtimes.set(`${chunks}/before.bin`, 500);
    fake.binary.set(`${chunks}/after.bin`, new Uint8Array([2]));
    fake.mtimes.set(`${chunks}/after.bin`, 2000);

    await expect(syncNativeLibrary()).resolves.toEqual({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 0,
      mirrored: true,
      records: 1,
    });
    expect(fake.texts.get(NATIVE_LIBRARY_MANIFEST)).toBe('{}');
    expect(fake.binary.has(`${chunks}/before.bin`)).toBe(true);
    expect(fake.binary.has(`${chunks}/after.bin`)).toBe(true);

    fake.local = [];
    values.clear();
    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 1,
      mirrored: true,
    });
    expect(fake.merged.map((record) => record.id)).toEqual(['p1']);
  });

  it('keeps mirroring through heads when Android denies every canonical manifest name', async () => {
    fake.local = [localProject()];
    for (const name of ['manifest', 'manifest-1', 'manifest-2', 'manifest-3']) {
      const path = NATIVE_LIBRARY_MANIFEST.replace(/manifest\.json$/, `${name}.json`);
      fake.texts.set(path, '{}');
      fake.permissionDenied.add(path);
    }

    await expect(syncNativeLibrary()).resolves.toEqual({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 0,
      mirrored: true,
      records: 1,
    });
    expect(fake.writes).toEqual([`${NATIVE_LIBRARY_HEADS}/${fake.actor}.json`]);

    fake.revision = '2';
    fake.local.push(localProject('p2'));
    await expect(syncNativeLibrary()).resolves.toEqual({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 0,
      mirrored: true,
      records: 2,
    });
    expect(JSON.parse(fake.texts.get(`${NATIVE_LIBRARY_HEADS}/${fake.actor}.json`)!).records.map((record: { id: string }) => record.id)).toEqual(['p1', 'p2']);
  });

  it('publishes this install’s head under a spare name when Android denies the old one', async () => {
    const head = `${NATIVE_LIBRARY_HEADS}/${fake.actor}.json`;
    fake.local = [localProject()];
    fake.texts.set(head, '{}');
    fake.permissionDenied.add(head);

    await expect(syncNativeLibrary()).resolves.toEqual({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 0,
      mirrored: true,
      records: 1,
    });
    expect(fake.texts.get(head)).toBe('{}');
    expect(JSON.parse(fake.texts.get(`${NATIVE_LIBRARY_HEADS}/${fake.actor}-1.json`)!).records.map((record: { id: string }) => record.id)).toEqual(['p1']);
    expect(fake.texts.has(NATIVE_LIBRARY_MANIFEST)).toBe(true);
  });

  it('keeps mirroring when Android denies an older build’s single-file recovery copy', async () => {
    fake.local = [localProject()];
    const backupPath = 'ReelForge/Library/ReelForge-library.rfbackup';
    fake.binary.set(backupPath, new Uint8Array(32));
    fake.permissionDenied.add(backupPath);

    await expect(syncNativeLibrary()).resolves.toEqual({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 0,
      mirrored: true,
      records: 1,
    });
    expect(fake.binary.get(backupPath)).toEqual(new Uint8Array(32));
    expect(fake.texts.has(NATIVE_LIBRARY_MANIFEST)).toBe(true);
  });

  it.each(['previous', 'writing'])('normalizes a head %s fallback before native text reconciliation', async (fallback) => {
    const head = `${NATIVE_LIBRARY_HEADS}/old-install.json`;
    const manifest = await createLibraryManifest([localProject('fallback')], {}, { build: 'old', writer: 'old-install' });
    fake.texts.set(`${head}.${fallback}`, JSON.stringify(manifest));

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: true,
      mirrorPublication: 'published',
      restored: 1,
      mirrored: true,
    });
    expect(fake.merged.map((record) => record.id)).toContain('fallback');
    expect(fake.textReads).toContain(head);
    expect(fake.textReads.some((path) => path === `${head}.${fallback}`)).toBe(false);
  });

  it('does not replace a head denied earlier in the same sync after access returns', async () => {
    const head = `${NATIVE_LIBRARY_HEADS}/${fake.actor}.json`;
    fake.local = [localProject()];
    fake.texts.set(head, '{}');
    fake.deniedOnce.add(head);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      mirrored: true,
      records: 1,
    });
    expect(fake.texts.get(head)).toBe('{}');
    expect(fake.writes).not.toContain(head);
  });

  it.each([NATIVE_LIBRARY_MANIFEST, `${NATIVE_LIBRARY_HEADS}/${fake.actor}.json`])(
    'does not replace %s denied earlier in a successful legacy migration',
    async (deniedPath) => {
      const project: Project = {
        id: 'migrated',
        name: 'Migrated',
        createdAt: 1,
        updatedAt: 2,
        version: 1,
        aspect: '9:16',
        fps: 30,
        background: { mode: 'blur', color: '#000000', blur: 0.6 },
        main: [],
        overlays: [],
        texts: [],
        audios: [],
      };
      const index = new TextEncoder().encode(JSON.stringify({
        app: 'Reelly?',
        format: 1,
        createdAt: 3,
        build: 'legacy',
        files: false,
        settings: {},
        folders: [],
        projects: [project],
        media: [],
        clips: [],
      }));
      const magic = new TextEncoder().encode('RFBACKUP');
      const format = new Uint8Array(4);
      new DataView(format.buffer).setUint32(0, 1, true);
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, index.byteLength, true);
      const backup = new Uint8Array(magic.length + format.length + index.length + length.length + magic.length);
      backup.set(magic, 0);
      backup.set(format, magic.length);
      backup.set(index, magic.length + format.length);
      backup.set(length, magic.length + format.length + index.length);
      backup.set(magic, magic.length + format.length + index.length + length.length);
      fake.binary.set('ReelForge/Library/ReelForge-library.rfbackup', backup);
      fake.texts.set(deniedPath, '{}');
      fake.deniedOnce.add(deniedPath);

      await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true, records: 1 });
      expect(fake.texts.get(deniedPath)).toBe('{}');
      expect(fake.writes).not.toContain(deniedPath);
      expect(fake.merged.map((record) => record.id)).toContain('migrated');
    },
  );

  it.each([
    [`${NATIVE_LIBRARY_HEADS}/denied.json`, NATIVE_LIBRARY_MANIFEST],
    [`${NATIVE_LIBRARY_LEGACY_HEADS}/denied.json`, NATIVE_LIBRARY_MANIFEST],
  ])('preserves the empty-library permission notice for denied %s and damaged %s', async (denied, damaged) => {
    fake.texts.set(damaged, '{not json');
    fake.texts.set(denied, '{}');
    fake.permissionDenied.add(denied);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'not-attempted',
      mirrored: false,
      permissionRequired: true,
      warning: expect.stringContaining('Documents access is denied'),
    });
    expect(fake.writes).toEqual([]);
  });

  it('keeps the empty-library permission notice when a damaged legacy manifest no longer stops publishing', async () => {
    fake.texts.set(NATIVE_LIBRARY_LEGACY_MANIFEST, '{not json');
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, '{}');
    fake.permissionDenied.add(NATIVE_LIBRARY_MANIFEST);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      mirrored: true,
      permissionRequired: true,
      warning: expect.stringContaining('Documents access is denied'),
    });
    expect(fake.texts.get(NATIVE_LIBRARY_MANIFEST)).toBe('{}');
  });

  it('prefers blocking manifest damage over a tolerated denial when local records are active', async () => {
    fake.local = [localProject()];
    const damaged = `${NATIVE_LIBRARY_HEADS}/damaged.json`;
    const denied = `${NATIVE_LIBRARY_HEADS}/denied-too.json`;
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const digest = await sha256Hex(bytes);
    const manifest = await createLibraryManifest(
      [{
        kind: 'media',
        id: 'unrestored',
        deleted: false,
        version: { clock: 10, actor: 'old' },
        value: {
          id: 'unrestored', name: 'missing.mp4', kind: 'video', mime: 'video/mp4',
          size: bytes.byteLength, duration: 1, width: 720, height: 1280,
          hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1,
        },
        file: { size: bytes.byteLength, type: 'video/mp4', chunks: [{ path: `ReelForge/Library/io.github.monicariverawork.reelforge/chunks/${digest}.bin`, size: bytes.byteLength, sha256: digest }] },
      }],
      {},
      { build: 'old', writer: 'old' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));
    fake.texts.set(damaged, '{not json');
    fake.texts.set(denied, '{}');
    fake.permissionDenied.add(denied);

    const result = await syncNativeLibrary();
    expect(result).toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'not-attempted',
      mirrored: false,
      skipped: 1,
      warning: expect.any(String),
    });
    expect(result.permissionRequired).toBeUndefined();
    expect(result.warning).toContain('damaged');
    expect(result.warning).not.toContain('Missing');
    expect(result.warning).not.toContain('Documents access is denied');
    expect(fake.writes).toEqual([]);
  });

  it('does not publish an empty fallback while a legacy manifest is denied, then recovers it once readable', async () => {
    const manifest = await createLibraryManifest([localProject('legacy-denied')], {}, { build: 'old', writer: 'legacy' });
    fake.texts.set(NATIVE_LIBRARY_LEGACY_MANIFEST, JSON.stringify(manifest));
    fake.permissionDenied.add(NATIVE_LIBRARY_LEGACY_MANIFEST);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'not-attempted',
      mirrored: false,
      permissionRequired: true,
      warning: expect.stringContaining('Documents access is denied'),
    });
    expect(fake.writes).toEqual([]);

    fake.permissionDenied.delete(NATIVE_LIBRARY_LEGACY_MANIFEST);
    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: true,
      mirrorPublication: 'published',
      restored: 1,
      mirrored: true,
    });
    expect(fake.merged.map((record) => record.id)).toContain('legacy-denied');
  });

  it('propagates denied-file status on the unchanged path when only tombstones are local', async () => {
    fake.local = [{ kind: 'project', id: 'gone', deleted: true, version: { clock: 10, actor: fake.actor } }];
    const manifest = await createLibraryManifest([], {}, { build: 'current', writer: fake.actor });
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));
    const denied = `${NATIVE_LIBRARY_HEADS}/denied.json`;
    fake.texts.set(denied, '{}');
    fake.permissionDenied.add(denied);
    values.set('rf-library-imported-snapshot-v2', `${manifest.writer}:${manifest.recordsHash}`);
    values.set('rf-library-mirror-revision-v2', fake.revision);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'unchanged',
      restored: 0,
      mirrored: false,
      records: 1,
      permissionRequired: true,
      warning: expect.stringContaining('Documents access is denied'),
    });
    expect(fake.writes).toEqual([]);
  });

  it('reuses unchanged media chunks after a project autosave without re-reading them', async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/mp4' });
    fake.local = [
      {
        kind: 'media',
        id: 'm1',
        deleted: false,
        version: { clock: 10, actor: fake.actor },
        value: {
          id: 'm1',
          name: 'clip.mp4',
          kind: 'video',
          mime: 'video/mp4',
          size: blob.size,
          duration: 1,
          width: 720,
          height: 1280,
          hasAudio: true,
          canDecodeVideo: true,
          canDecodeAudio: true,
          createdAt: 1,
        },
        blob,
      },
      {
        kind: 'project',
        id: 'p1',
        deleted: false,
        version: { clock: 10, actor: fake.actor },
        value: {
          id: 'p1',
          name: 'First',
          createdAt: 1,
          updatedAt: 1,
          version: 1,
          aspect: '9:16',
          fps: 30,
          background: { mode: 'blur', color: '#000000', blur: 0.6 },
          main: [],
          overlays: [],
          texts: [],
          audios: [],
        },
      },
    ];
    await syncNativeLibrary();
    fake.rangeReads = 0;
    const sourceReads = vi.spyOn(blob, 'slice');
    fake.revision = '2';
    const project = fake.local[1]!;
    if (project.deleted || project.kind !== 'project') throw new Error('Expected project');
    project.version = { clock: 11, actor: fake.actor };
    project.value.name = 'Autosaved';

    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: true });
    expect(fake.rangeReads).toBe(0);
    expect(sourceReads).not.toHaveBeenCalled();
  });

  it('revalidates a cached chunk when a same-size replacement has a new mtime', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const digest = await sha256Hex(bytes);
    const path = `ReelForge/Library/io.github.monicariverawork.reelforge/chunks/${digest}.bin`;
    fake.local = [
      {
        kind: 'media',
        id: 'replaceable',
        deleted: false,
        version: { clock: 10, actor: fake.actor },
        value: {
          id: 'replaceable',
          name: 'clip.mp4',
          kind: 'video',
          mime: 'video/mp4',
          size: bytes.byteLength,
          duration: 1,
          width: 720,
          height: 1280,
          hasAudio: true,
          canDecodeVideo: true,
          canDecodeAudio: true,
          createdAt: 1,
        },
        blob: new Blob([bytes], { type: 'video/mp4' }),
      },
    ];
    await syncNativeLibrary();

    fake.binary.set(path, new Uint8Array([9, 9, 9, 9]));
    fake.mtimes.set(path, fake.nextMtime++);
    fake.writes.length = 0;
    fake.revision = '2';
    fake.rangeReads = 0;

    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: true });
    expect(fake.writes.filter((write) => write === path)).toHaveLength(1);
    expect(fake.binary.get(path)).toEqual(bytes);
    expect(fake.rangeReads).toBeGreaterThan(0);
  });

  it('checks free space before writing the first recovery chunks', async () => {
    fake.freeBytes = 0;
    fake.local = [
      {
        kind: 'media',
        id: 'large',
        deleted: false,
        version: { clock: 10, actor: fake.actor },
        value: {
          id: 'large',
          name: 'clip.mp4',
          kind: 'video',
          mime: 'video/mp4',
          size: 4,
          duration: 1,
          width: 720,
          height: 1280,
          hasAudio: true,
          canDecodeVideo: true,
          canDecodeAudio: true,
          createdAt: 1,
        },
        blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/mp4' }),
      },
    ];

    await expect(syncNativeLibrary()).rejects.toThrow(/only 0 MiB is free/);
    expect(fake.writes).toEqual([]);
  });

  it('never lets a recovery tombstone delete an existing local project', async () => {
    fake.local = [
      {
        kind: 'project',
        id: 'p1',
        deleted: false,
        version: { clock: 10, actor: 'a' },
        value: {
          id: 'p1',
          name: 'Old',
          createdAt: 1,
          updatedAt: 1,
          version: 1,
          aspect: '9:16',
          fps: 30,
          background: { mode: 'blur', color: '#000000', blur: 0.6 },
          main: [],
          overlays: [],
          texts: [],
          audios: [],
        },
      },
    ];
    const manifest = await createLibraryManifest(
      [{ kind: 'project', id: 'p1', deleted: true, version: { clock: 20, actor: 'b' } }],
      {},
      { build: 'other', writer: 'other-install' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 0, mirrored: true });
    expect(fake.merged).toEqual([]);
    expect(fake.local[0]).toMatchObject({ kind: 'project', id: 'p1', deleted: false, value: { name: 'Old' } });
  });

  it('never lets a recovery record replace an existing local project', async () => {
    const local: Extract<LocalLibraryRecord, { kind: 'project'; deleted: false }> = {
      kind: 'project',
      id: 'p1',
      deleted: false,
      version: { clock: 10, actor: 'stable-install' },
      value: {
        id: 'p1',
        name: 'Local',
        createdAt: 1,
        updatedAt: 1,
        version: 1,
        aspect: '9:16',
        fps: 30,
        background: { mode: 'blur', color: '#000000', blur: 0.6 },
        main: [],
        overlays: [],
        texts: [],
        audios: [],
      },
    };
    fake.local = [local];
    const manifest = await createLibraryManifest(
      [{
        kind: 'project',
        id: local.id,
        deleted: false,
        version: { clock: 20, actor: 'other-install' },
        value: { ...local.value, name: 'Tampered' },
      }],
      {},
      { build: 'other', writer: 'other-install' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 0, mirrored: true });
    expect(fake.merged).toEqual([]);
    expect(fake.local[0]).toMatchObject({ deleted: false, value: { name: 'Local' } });
  });

  it('replaces an existing snapshot after the last records are deleted', async () => {
    const version = { clock: 10, actor: 'old' };
    fake.local = [{ kind: 'project', id: 'p1', deleted: true, version: { clock: 20, actor: 'stable-install' } }];
    const manifest = await createLibraryManifest(
      [
        {
          kind: 'project',
          id: 'p1',
          deleted: false,
          version,
          value: {
            id: 'p1',
            name: 'Deleted',
            createdAt: 1,
            updatedAt: 1,
            version: 1,
            aspect: '9:16',
            fps: 30,
            background: { mode: 'blur', color: '#000000', blur: 0.6 },
            main: [],
            overlays: [],
            texts: [],
            audios: [],
          },
        },
      ],
      {},
      { build: 'old', writer: 'old' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 0, mirrored: true, records: 1 });
    const replacement = JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!);
    expect(replacement.records).toEqual([fake.local[0]]);
  });

  it('does not use unchanged markers to skip an existing empty snapshot', async () => {
    const manifest = await createLibraryManifest([], {}, { build: 'old', writer: 'old' });
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));
    values.set('rf-library-imported-snapshot-v2', `${manifest.writer}:${manifest.recordsHash}`);
    values.set('rf-library-mirror-revision-v2', fake.revision);

    await expect(syncNativeLibrary()).resolves.toEqual({
      recoveryComplete: true,
      mirrorPublication: 'published',
      restored: 0,
      mirrored: true,
      records: 0,
    });
    expect(fake.writes).toContain(NATIVE_LIBRARY_MANIFEST);
  });

  it('migrates a snapshot from the previous package-shared Documents path', async () => {
    const project: Project = {
      id: 'owned-before-scoping',
      name: 'Owned project',
      createdAt: 1,
      updatedAt: 2,
      version: 1,
      aspect: '9:16',
      fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 },
      main: [],
      overlays: [],
      texts: [],
      audios: [],
    };
    const manifest = await createLibraryManifest(
      [{ kind: 'project', id: project.id, deleted: false, version: { clock: 2000, actor: 'legacy' }, value: project }],
      {},
      { build: 'old', writer: 'legacy-install' },
    );
    fake.texts.set(NATIVE_LIBRARY_LEGACY_MANIFEST, JSON.stringify(manifest));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true, records: 1 });
    expect(fake.texts.has(NATIVE_LIBRARY_MANIFEST)).toBe(true);
    expect(fake.texts.get(NATIVE_LIBRARY_MANIFEST)).toContain('owned-before-scoping');
  });

  it('adds missing files from the historical alias without replacing current records', async () => {
    const project = (id: string): Project => ({
      id, name: id, createdAt: 1, updatedAt: 2, version: 1, aspect: '9:16', fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 }, main: [], overlays: [], texts: [], audios: [],
    });
    const current = await createLibraryManifest([
      { kind: 'project', id: 'current', deleted: false, version: { clock: 10, actor: 'current' }, value: project('current') },
    ], {}, { build: 'current', writer: 'current' });
    const alias = await createLibraryManifest([
      { kind: 'project', id: 'old', deleted: false, version: { clock: 5, actor: 'legacy' }, value: project('old') },
      { kind: 'project', id: 'current', deleted: false, version: { clock: 1, actor: 'legacy' }, value: { ...project('current'), name: 'stale' } },
    ], {}, { build: 'alias', writer: 'alias' });
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(current));
    fake.texts.set(NATIVE_LIBRARY_ALIAS_MANIFEST, JSON.stringify(alias));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 2, mirrored: true });
    expect(fake.merged.find((record) => record.id === 'old')).toBeDefined();
    expect(fake.merged.find((record) => record.id === 'current')).toMatchObject({ value: { name: 'current' } });
    expect(fake.texts.get(NATIVE_LIBRARY_ALIAS_MANIFEST)).toBe(JSON.stringify(alias));
  });

  it('marks a partial historical alias incomplete while continuing publication when a head is unreadable', async () => {
    const project: Project = {
      id: 'legacy-alias', name: 'Legacy', createdAt: 1, updatedAt: 1, version: 1, aspect: '9:16', fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 }, main: [], overlays: [], texts: [], audios: [],
    };
    const current = await createLibraryManifest([], {}, { build: 'current', writer: 'current' });
    const alias = await createLibraryManifest(
      [{ kind: 'project', id: project.id, deleted: false, version: { clock: 1, actor: 'alias' }, value: project }],
      {},
      { build: 'alias', writer: 'alias' },
    );
    const brokenHead = 'ReelForge/Library/io.github.ghuumiruma.reelforge/heads/broken.json';
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(current));
    fake.texts.set(NATIVE_LIBRARY_ALIAS_MANIFEST, JSON.stringify(alias));
    fake.texts.set(brokenHead, '{broken');
    fake.unreadable.add(brokenHead);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 1,
      mirrored: true,
      warning: expect.stringContaining('Could not read'),
    });
    expect(fake.merged.map((record) => record.id)).toEqual(['legacy-alias']);
    expect(fake.texts.has(NATIVE_LIBRARY_MANIFEST)).toBe(true);
    expect(fake.writes.length).toBeGreaterThan(0);
  });

  it('reports an unreadable empty historical alias while continuing current publication', async () => {
    const current = await createLibraryManifest([], {}, { build: 'current', writer: 'current' });
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(current));
    fake.texts.set(NATIVE_LIBRARY_ALIAS_MANIFEST, '{broken');
    fake.unreadable.add(NATIVE_LIBRARY_ALIAS_MANIFEST);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 0,
      mirrored: true,
      warning: expect.stringContaining('Could not read'),
    });
    expect(fake.texts.has(NATIVE_LIBRARY_MANIFEST)).toBe(true);
    expect(fake.writes.length).toBeGreaterThan(0);
  });

  it('keeps an unreadable empty alias incomplete when no current or legacy manifest exists', async () => {
    fake.texts.set(NATIVE_LIBRARY_ALIAS_MANIFEST, '{broken');
    fake.unreadable.add(NATIVE_LIBRARY_ALIAS_MANIFEST);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'not-attempted',
      restored: 0,
      mirrored: false,
      warning: expect.stringContaining('Could not read'),
    });
    expect(fake.writes).toEqual([]);
  });

  it('copies alias media chunks into the current package before publishing', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const digest = await sha256Hex(bytes);
    const aliasPath = `ReelForge/Library/io.github.ghuumiruma.reelforge/chunks/${digest}.bin`;
    const currentPath = `ReelForge/Library/io.github.monicariverawork.reelforge/chunks/${digest}.bin`;
    fake.binary.set(aliasPath, bytes);
    const alias = await createLibraryManifest([{
      kind: 'media', id: 'old-media', deleted: false, version: { clock: 5, actor: 'alias' },
      value: { id: 'old-media', name: 'clip.mp4', kind: 'video', mime: 'video/mp4', size: 4, duration: 1, width: 720, height: 1280, hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1 },
      file: { size: 4, type: 'video/mp4', chunks: [{ path: aliasPath, size: 4, sha256: digest }] },
    }], {}, { build: 'alias', writer: 'alias' });
    fake.texts.set(NATIVE_LIBRARY_ALIAS_MANIFEST, JSON.stringify(alias));

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: true,
      mirrorPublication: 'published',
      restored: 1,
      mirrored: true,
    });
    expect(fake.binary.get(currentPath)).toEqual(bytes);
    expect(fake.binary.get(aliasPath)).toEqual(bytes);
    const published = JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!);
    expect(published.records[0].file.chunks[0].path).toBe(currentPath);
  });

  it('merges all per-install heads by record version, not by file order', async () => {
    const base: Project = {
      id: 'p1',
      name: 'Old',
      createdAt: 1,
      updatedAt: 1,
      version: 1,
      aspect: '9:16',
      fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 },
      main: [],
      overlays: [],
      texts: [],
      audios: [],
    };
    const oldHead = await createLibraryManifest(
      [{ kind: 'project', id: base.id, deleted: false, version: { clock: 10, actor: 'a' }, value: base }],
      {},
      { build: 'stable', writer: 'a' },
    );
    const newHead = await createLibraryManifest(
      [{ kind: 'project', id: base.id, deleted: false, version: { clock: 20, actor: 'b' }, value: { ...base, name: 'New', updatedAt: 20 } }],
      {},
      { build: 'experimental', writer: 'b' },
    );
    fake.texts.set('ReelForge/Library/heads/a.json', JSON.stringify(oldHead));
    fake.texts.set('ReelForge/Library/heads/b.json', JSON.stringify(newHead));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true });
    expect(fake.merged).toHaveLength(1);
    expect(fake.merged[0]).toMatchObject({ kind: 'project', id: 'p1', version: { clock: 20 }, deleted: false, value: { name: 'New' } });
  });

  it('does not restore an old live record when a newer head contains its tombstone', async () => {
    const project = {
      id: 'deleted-project',
      name: 'Deleted project',
      createdAt: 1,
      updatedAt: 1,
      version: 1,
      aspect: '9:16',
      fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 },
      main: [],
      overlays: [],
      texts: [],
      audios: [],
    } as Project;
    const liveHead = await createLibraryManifest(
      [{ kind: 'project', id: project.id, deleted: false, version: { clock: 10, actor: 'old-install' }, value: project }],
      {},
      { build: 'old', writer: 'old-install' },
    );
    const deletedHead = await createLibraryManifest(
      [{ kind: 'project', id: project.id, deleted: true, version: { clock: 20, actor: 'new-install' } }],
      {},
      { build: 'new', writer: 'new-install' },
    );
    fake.texts.set(`${NATIVE_LIBRARY_HEADS}/old.json`, JSON.stringify(liveHead));
    fake.texts.set(`${NATIVE_LIBRARY_HEADS}/new.json`, JSON.stringify(deletedHead));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 0, mirrored: true, records: 0 });
    expect(fake.merged).toEqual([]);
    expect(fake.local).toEqual([]);
    expect(JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!).records).toEqual([
      { kind: 'project', id: project.id, deleted: true, version: { clock: 20, actor: 'new-install' } },
    ]);
  });

  it('streams and verifies a media record before adding it to IndexedDB', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const digest = await sha256Hex(bytes);
    const path = `ReelForge/Library/chunks/${digest}.bin`;
    fake.binary.set(path, bytes);
    const manifest = await createLibraryManifest(
      [
        {
          kind: 'media',
          id: 'm1',
          deleted: false,
          version: { clock: 20, actor: 'b' },
          value: {
            id: 'm1',
            name: 'clip.mp4',
            kind: 'video',
            mime: 'video/mp4',
            size: 4,
            duration: 1,
            width: 720,
            height: 1280,
            hasAudio: true,
            canDecodeVideo: true,
            canDecodeAudio: true,
            createdAt: 1,
          },
          file: { size: 4, type: 'video/mp4', chunks: [{ path, size: 4, sha256: digest }] },
        },
      ],
      {},
      { build: 'other', writer: 'other-install' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true });
    expect(fake.merged[0]).toMatchObject({ kind: 'media', id: 'm1', deleted: false });
    const restored = fake.merged[0]!;
    if (restored.deleted || restored.kind !== 'media') throw new Error('Expected media');
    expect(new Uint8Array(await restored.blob.arrayBuffer())).toEqual(bytes);
  });

  it.each([false, true])('rejects a corrupt chunk with denied manifest access: %s', async (denied) => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const digest = await sha256Hex(bytes);
    const path = `ReelForge/Library/chunks/${digest}.bin`;
    fake.binary.set(path, new Uint8Array([9, 9, 9, 9]));
    const manifest = await createLibraryManifest(
      [
        {
          kind: 'media',
          id: 'm1',
          deleted: false,
          version: { clock: 20, actor: 'b' },
          value: {
            id: 'm1',
            name: 'clip.mp4',
            kind: 'video',
            mime: 'video/mp4',
            size: 4,
            duration: 1,
            width: 720,
            height: 1280,
            hasAudio: true,
            canDecodeVideo: true,
            canDecodeAudio: true,
            createdAt: 1,
          },
          file: { size: 4, type: 'video/mp4', chunks: [{ path, size: 4, sha256: digest }] },
        },
      ],
      {},
      { build: 'other', writer: 'other-install' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));
    if (denied) {
      const head = `${NATIVE_LIBRARY_HEADS}/denied.json`;
      fake.texts.set(head, '{}');
      fake.permissionDenied.add(head);
    }

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 0, mirrored: true, skipped: 1,
      ...(denied ? { permissionRequired: true } : {}),
      warning: expect.stringContaining(denied ? 'Documents access is denied' : 'integrity check'),
    });
    expect(fake.merged).toEqual([]);
    // The damaged record is kept as it was, and a head Android denies is left alone without stopping the mirror.
    expect(JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!).records).toEqual(manifest.records);
    if (denied) expect(fake.texts.get(`${NATIVE_LIBRARY_HEADS}/denied.json`)).toBe('{}');
  });

  it.each([false, true])('reports a denied recovery chunk when active local records exist: %s', async (active) => {
    const bytes = new Uint8Array([8, 7, 6, 5]);
    const digest = await sha256Hex(bytes);
    const path = `ReelForge/Library/io.github.monicariverawork.reelforge/chunks/${digest}.bin`;
    fake.binary.set(path, bytes);
    fake.permissionDenied.add(path);
    if (active) fake.local = [localProject()];
    const manifest = await createLibraryManifest([{
      kind: 'media', id: 'm1', deleted: false, version: { clock: 20, actor: 'old' },
      value: { id: 'm1', name: 'clip.mp4', kind: 'video', mime: 'video/mp4', size: 4, duration: 1, width: 720, height: 1280, hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1 },
      file: { size: 4, type: 'video/mp4', chunks: [{ path, size: 4, sha256: digest }] },
    }], {}, { build: 'old', writer: 'old' });
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));

    const result = await syncNativeLibrary();
    expect(result).toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 0,
      mirrored: true,
      skipped: 1,
      warning: expect.stringContaining('Documents access is denied'),
    });
    expect(result.permissionRequired).toBe(active ? undefined : true);
    expect(JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!).records.some((record: { id: string }) => record.id === 'm1')).toBe(true);
  });

  it('keeps mirroring past a chunk Android denies, carrying its record and chunk forward', async () => {
    const bytes = new Uint8Array([8, 7, 6, 5]);
    const digest = await sha256Hex(bytes);
    const path = `ReelForge/Library/io.github.monicariverawork.reelforge/chunks/${digest}.bin`;
    fake.binary.set(path, bytes);
    fake.mtimes.set(path, 1);
    fake.permissionDenied.add(path);
    const project: Project = {
      id: 'p1', name: 'Restored', createdAt: 1, updatedAt: 2, version: 1, aspect: '9:16', fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 }, main: [], overlays: [], texts: [], audios: [],
    };
    const manifest = await createLibraryManifest([
      { kind: 'project', id: 'p1', deleted: false, version: { clock: 10, actor: 'old' }, value: project },
      {
        kind: 'media', id: 'm1', deleted: false, version: { clock: 20, actor: 'old' },
        value: { id: 'm1', name: 'clip.mp4', kind: 'video', mime: 'video/mp4', size: 4, duration: 1, width: 720, height: 1280, hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1 },
        file: { size: 4, type: 'video/mp4', chunks: [{ path, size: 4, sha256: digest }] },
      },
    ], {}, { build: 'old', writer: 'old' });
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));
    const publishedIds = () => JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!).records.map((record: { id: string }) => record.id);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 1, mirrored: true, skipped: 1, warning: expect.stringContaining('Documents access is denied'),
    });
    expect(publishedIds()).toEqual(['m1', 'p1']);
    expect(fake.binary.has(path)).toBe(true);

    fake.revision = '2';
    fake.local.push({ kind: 'project', id: 'p2', deleted: false, version: { clock: 30, actor: fake.actor }, value: { ...project, id: 'p2', name: 'Later' } });
    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      mirrored: true,
      skipped: 1,
    });
    expect(publishedIds()).toEqual(['m1', 'p1', 'p2']);
  });

  it('writes a chunk under a spare name when Android denies this app its canonical file', async () => {
    const bytes = new Uint8Array([4, 3, 2, 1]);
    const digest = await sha256Hex(bytes);
    const chunks = 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks';
    const canonical = `${chunks}/${digest}.bin`;
    const version = { clock: 10, actor: fake.actor };
    const value = { id: 'm1', name: 'clip.mp4', kind: 'video' as const, mime: 'video/mp4', size: 4, duration: 1, width: 720, height: 1280, hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1 };
    fake.local = [{ kind: 'media', id: 'm1', deleted: false, version, value, blob: new Blob([bytes], { type: 'video/mp4' }) }];
    // An earlier build's rename left the canonical chunk without this app's ownership record.
    fake.binary.set(canonical, bytes);
    fake.mtimes.set(canonical, fake.nextMtime++);
    fake.permissionDenied.add(canonical);
    const previous = await createLibraryManifest(
      [{ kind: 'media', id: 'm1', deleted: false, version, value, file: { size: 4, type: 'video/mp4', chunks: [{ path: canonical, size: 4, sha256: digest }] } }],
      {},
      { build: 'old', writer: fake.actor },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(previous));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 0, mirrored: true, records: 1 });
    const published = JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!);
    expect(published.records[0].file.chunks[0].path).toBe(`${chunks}/${digest}-1.bin`);
    expect(fake.binary.get(`${chunks}/${digest}-1.bin`)).toEqual(bytes);
  });

  it('restores readable records but does not publish or clean chunks when a head is unreadable', async () => {
    const project = { id: 'good', name: 'Good', createdAt: 1, updatedAt: 2, version: 1, aspect: '9:16', fps: 30, background: { mode: 'blur', color: '#000000', blur: 0.6 }, main: [], overlays: [], texts: [], audios: [] } as Project;
    const manifest = await createLibraryManifest(
      [{ kind: 'project', id: 'good', deleted: false, version: { clock: 5, actor: 'old' }, value: project }],
      {},
      { build: 'old', writer: 'old' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));
    const brokenHead = 'ReelForge/Library/io.github.monicariverawork.reelforge/heads/broken.json';
    fake.texts.set(brokenHead, '{not json');
    fake.unreadable.add(brokenHead);
    const oldChunk = 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks/old.bin';
    fake.binary.set(oldChunk, new Uint8Array([1]));
    fake.mtimes.set(oldChunk, 1);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'not-attempted',
      restored: 1,
      mirrored: false,
      warning: expect.stringContaining('Could not read'),
    });
    expect(fake.merged.map((record) => record.id)).toEqual(['good']);
    expect(fake.writes).toEqual([]);
    expect(fake.binary.has(oldChunk)).toBe(true);
  });

  it('does not publish an incomplete snapshot when an enumerated head disappears', async () => {
    const project = { id: 'good', name: 'Good', createdAt: 1, updatedAt: 2, version: 1, aspect: '9:16', fps: 30, background: { mode: 'blur', color: '#000000', blur: 0.6 }, main: [], overlays: [], texts: [], audios: [] } as Project;
    const manifest = await createLibraryManifest(
      [{ kind: 'project', id: 'good', deleted: false, version: { clock: 5, actor: 'old' }, value: project }],
      {},
      { build: 'old', writer: 'old' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));
    const disappearedHead = 'ReelForge/Library/io.github.monicariverawork.reelforge/heads/disappeared.json';
    fake.texts.set(disappearedHead, JSON.stringify(manifest));
    fake.nullReads.add(disappearedHead);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'not-attempted',
      restored: 1,
      mirrored: false,
    });
    expect(fake.merged.map((record) => record.id)).toEqual(['good']);
    expect(fake.writes).toEqual([]);
  });

  it('does not migrate a legacy backup when every enumerated recovery head is unreadable', async () => {
    const project = {
      id: 'legacy',
      name: 'Legacy project',
      createdAt: 1,
      updatedAt: 2,
      version: 1,
      aspect: '9:16',
      fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 },
      main: [],
      overlays: [],
      texts: [],
      audios: [],
    };
    const index = new TextEncoder().encode(JSON.stringify({
      app: 'Reelly?',
      format: 1,
      createdAt: 3,
      build: 'legacy',
      files: false,
      settings: {},
      folders: [],
      projects: [project],
      media: [],
      clips: [],
    }));
    const magic = new TextEncoder().encode('RFBACKUP');
    const format = new Uint8Array(4);
    new DataView(format.buffer).setUint32(0, 1, true);
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, index.byteLength, true);
    const backup = new Uint8Array(magic.length + format.length + index.length + length.length + magic.length);
    backup.set(magic, 0);
    backup.set(format, magic.length);
    backup.set(index, magic.length + format.length);
    backup.set(length, magic.length + format.length + index.length);
    backup.set(magic, magic.length + format.length + index.length + length.length);
    const backupPath = 'ReelForge/Library/ReelForge-library.rfbackup';
    fake.binary.set(backupPath, backup);

    const unreadableHeads = [
      'ReelForge/Library/io.github.monicariverawork.reelforge/heads/first.json',
      'ReelForge/Library/io.github.monicariverawork.reelforge/heads/second.json',
    ];
    for (const path of unreadableHeads) {
      fake.texts.set(path, '{}');
      fake.unreadable.add(path);
    }

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'not-attempted',
      restored: 0,
      mirrored: false,
    });
    expect(fake.merged).toEqual([]);
    expect(fake.writes).toEqual([]);
    expect(fake.binary.has(backupPath)).toBe(true);
    expect(fake.texts.has(NATIVE_LIBRARY_MANIFEST)).toBe(false);
  });

  it('does not clean chunks when the post-publication manifest read is incomplete', async () => {
    const project = { id: 'good', name: 'Good', createdAt: 1, updatedAt: 2, version: 1, aspect: '9:16', fps: 30, background: { mode: 'blur', color: '#000000', blur: 0.6 }, main: [], overlays: [], texts: [], audios: [] } as Project;
    const manifest = await createLibraryManifest(
      [{ kind: 'project', id: 'good', deleted: false, version: { clock: 5, actor: 'old' }, value: project }],
      {},
      { build: 'old', writer: 'old' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));
    const oldChunk = 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks/old.bin';
    fake.binary.set(oldChunk, new Uint8Array([1]));
    fake.mtimes.set(oldChunk, 1);
    const writtenHead = 'ReelForge/Library/io.github.monicariverawork.reelforge/heads/stable-install.json';
    fake.writeHook = async (path) => {
      if (path === writtenHead) fake.unreadable.add(writtenHead);
    };

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 1,
      mirrored: true,
    });
    expect(fake.binary.has(oldChunk)).toBe(true);
  });

  it('shares a typed publication-only failure with callers joining an in-flight recovery sync', async () => {
    const manifest = await createLibraryManifest([], {}, { build: 'old', writer: 'old' });
    const oldManifest = JSON.stringify(manifest);
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, oldManifest);
    fake.persistentWriteError = (path) =>
      path.startsWith(`${NATIVE_LIBRARY_HEADS}/`) ? new Error('Documents are read-only') : undefined;

    const recoveryCall = syncNativeLibrary();
    const joiningCall = syncNativeLibrary();
    expect(joiningCall).toBe(recoveryCall);
    const failure = await recoveryCall.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LibraryMirrorPublicationError);
    expect(failure).toMatchObject({
      recoveryComplete: true,
      mirrorPublication: 'failed',
      restored: 0,
      mirrored: false,
      warning: expect.stringContaining('Documents are read-only'),
    });
    expect(fake.texts.get(NATIVE_LIBRARY_MANIFEST)).toBe(oldManifest);
  });

  it('resolves restored data as recovery-complete when refreshing its mirror fails', async () => {
    const project: Project = {
      id: 'restored-before-write', name: 'Recovered', createdAt: 1, updatedAt: 1, version: 1, aspect: '9:16', fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 }, main: [], overlays: [], texts: [], audios: [],
    };
    const manifest = await createLibraryManifest(
      [{ kind: 'project', id: project.id, deleted: false, version: { clock: 1, actor: 'old' }, value: project }],
      {},
      { build: 'old', writer: 'old' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));
    fake.persistentWriteError = (path) =>
      path.startsWith(`${NATIVE_LIBRARY_HEADS}/`) ? new Error('Documents are read-only') : undefined;

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: true,
      mirrorPublication: 'failed',
      restored: 1,
      mirrored: false,
      warning: expect.stringContaining('Documents are read-only'),
    });
    expect(fake.local.map((record) => record.id)).toEqual(['restored-before-write']);
    expect(fake.texts.get(NATIVE_LIBRARY_MANIFEST)).toBe(JSON.stringify(manifest));
  });

  it('resumes legacy migration by charging only missing unique chunks', async () => {
    const existing = new Uint8Array([1, 2, 3, 4]);
    const missing = new Uint8Array([5, 6, 7, 8]);
    const existingDigest = await sha256Hex(existing);
    const missingDigest = await sha256Hex(missing);
    const chunksPath = 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks';
    const existingPath = `${chunksPath}/${existingDigest}.bin`;
    const missingPath = `${chunksPath}/${missingDigest}.bin`;
    fake.binary.set(existingPath, existing);
    fake.mtimes.set(existingPath, fake.nextMtime++);

    const asset = (id: string) => ({
      id,
      name: `${id}.mp4`,
      kind: 'video',
      mime: 'video/mp4',
      size: 4,
      duration: 1,
      width: 720,
      height: 1280,
      hasAudio: true,
      canDecodeVideo: true,
      canDecodeAudio: true,
      createdAt: 1,
    });
    const index = new TextEncoder().encode(
      JSON.stringify({
        app: 'reelforge',
        format: 1,
        createdAt: 3,
        build: 'legacy',
        files: true,
        settings: {},
        folders: [],
        projects: [],
        media: [
          {
            asset: asset('existing'),
            file: { offset: 12, size: existing.byteLength, type: 'video/mp4' },
          },
          {
            asset: asset('missing-a'),
            file: { offset: 12 + existing.byteLength, size: missing.byteLength, type: 'video/mp4' },
          },
          {
            asset: asset('missing-b'),
            file: { offset: 12 + existing.byteLength, size: missing.byteLength, type: 'video/mp4' },
          },
        ],
        clips: [],
      }),
    );
    const magic = new TextEncoder().encode('RFBACKUP');
    const format = new Uint8Array(4);
    new DataView(format.buffer).setUint32(0, 1, true);
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, index.byteLength, true);
    const backup = new Uint8Array(magic.length + format.length + existing.length + missing.length + index.length + length.length + magic.length);
    let at = 0;
    backup.set(magic, at);
    at += magic.length;
    backup.set(format, at);
    at += format.length;
    backup.set(existing, at);
    at += existing.length;
    backup.set(missing, at);
    at += missing.length;
    backup.set(index, at);
    at += index.length;
    backup.set(length, at);
    at += length.length;
    backup.set(magic, at);
    fake.binary.set('ReelForge/Library/ReelForge-library.rfbackup', backup);
    fake.freeBytes = 64 * 1024 * 1024 + missing.byteLength;

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 3, mirrored: true, records: 3 });
    expect(fake.writes.filter((write) => write === existingPath)).toHaveLength(0);
    expect(fake.writes.filter((write) => write === missingPath)).toHaveLength(1);
    expect(fake.binary.get(missingPath)).toEqual(missing);
  });

  it('migrates the earlier monolithic recovery file through bounded ranges', async () => {
    const project = {
      id: 'legacy',
      name: 'Legacy project',
      createdAt: 1,
      updatedAt: 2,
      version: 1,
      aspect: '9:16',
      fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 },
      main: [{
        id: 'image',
        type: 'image',
        mediaId: 'photo',
        start: 0,
        duration: 3,
        makeup: {
          lips: { color: '#aa2244', amount: 0.7 },
          blush: { color: '#ee7788', amount: 0.4 },
          eyeshadow: { color: '#7755aa', amount: 0.3 },
        },
      }],
      overlays: [],
      texts: [],
      audios: [],
    };
    const index = new TextEncoder().encode(
      JSON.stringify({
        app: 'Reelly?',
        format: 1,
        createdAt: 3,
        build: 'legacy',
        files: false,
        settings: {},
        folders: [],
        projects: [project],
        media: [],
        clips: [],
      }),
    );
    const magic = new TextEncoder().encode('RFBACKUP');
    const format = new Uint8Array(4);
    new DataView(format.buffer).setUint32(0, 1, true);
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, index.byteLength, true);
    const joined = new Uint8Array(magic.length + format.length + index.length + length.length + magic.length);
    joined.set(magic, 0);
    joined.set(format, magic.length);
    joined.set(index, magic.length + format.length);
    joined.set(length, magic.length + format.length + index.length);
    joined.set(magic, magic.length + format.length + index.length + length.length);
    fake.binary.set('ReelForge/Library/ReelForge-library.rfbackup', joined);

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true, records: 1 });
    expect(fake.local).toHaveLength(1);
    expect(fake.local[0]).toMatchObject({ kind: 'project', id: 'legacy', deleted: false });
    expect(fake.local[0]?.kind === 'project' && !fake.local[0].deleted ? fake.local[0].value.main[0] : undefined)
      .toHaveProperty('makeup.foundation.amount', 0);
    expect(fake.texts.get(NATIVE_LIBRARY_MANIFEST)).toContain('"app":"reelforge-library"');
  });

  it('migrates an edited legacy library clip that has no folder field', async () => {
    fake.binary.set(LEGACY_FILE, legacyBackup({
      app: 'Reelly?',
      clips: [{
        meta: {
          id: 'legacy-clip',
          name: 'My edited clip',
          kind: 'video',
          mime: 'video/mp4',
          fileName: 'edited.mp4',
          size: 4,
          duration: 1,
          width: 720,
          height: 1280,
          start: 0,
          end: 1,
          createdAt: 3,
        },
        file: { offset: 12, size: 4, type: 'video/mp4' },
        poster: null,
      }],
    }, new TextEncoder().encode('clip')));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true, records: 1 });
    const restored = fake.local[0];
    expect(restored).toMatchObject({
      kind: 'clip',
      id: 'legacy-clip',
      deleted: false,
      value: { name: 'My edited clip', folderId: null },
    });
    if (restored?.kind !== 'clip' || restored.deleted) throw new Error('Expected restored clip');
    expect(await restored.blob.text()).toBe('clip');
  });

  it.each([2, null, '1', undefined])('rejects a legacy index with format %s before writing chunks', async (format) => {
    fake.binary.set(LEGACY_FILE, legacyBackup({
      format,
      media: [{ asset: mediaAsset('old'), file: { offset: 12, size: 4, type: 'video/mp4' } }],
    }, new Uint8Array([1, 2, 3, 4])));
    await expect(syncNativeLibrary()).rejects.toThrow('previous recovery format is not supported');
    expect(fake.writes).toEqual([]);
    expect(fake.merged).toEqual([]);
  });

  it('retries the old migration marker and publishes local folderless clip edits without reviving tombstones', async () => {
    const meta = {
      id: 'legacy-clip', name: 'Local edit', kind: 'video' as const, mime: 'video/mp4',
      fileName: 'local.mp4', size: 5, duration: 1, width: 720, height: 1280,
      start: 0, end: 1, createdAt: 3, extra: 'preserved',
    };
    fake.local = [
      { kind: 'clip', id: meta.id, deleted: false, version: { clock: 10, actor: fake.actor }, value: meta as unknown as Extract<LocalLibraryRecord, { kind: 'clip'; deleted: false }>['value'], blob: new Blob(['local'], { type: 'video/mp4' }), poster: null },
      { kind: 'clip', id: 'deleted', deleted: true, version: { clock: 11, actor: fake.actor } },
    ];
    const backup = legacyBackup({
      clips: [
        { meta: { ...meta, name: 'Old backup' }, file: { offset: 12, size: 4, type: 'video/mp4' }, poster: null },
        { meta: { ...meta, id: 'deleted' }, file: { offset: 12, size: 4, type: 'video/mp4' }, poster: null },
        { meta: { ...meta, id: 'missing' }, file: { offset: 12, size: 4, type: 'video/mp4' }, poster: null },
      ],
    }, new TextEncoder().encode('old!'));
    fake.binary.set(LEGACY_FILE, backup);
    values.set('rf-library-imported-legacy-file-v2', `${backup.byteLength}:0`);

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true, records: 3 });
    expect(values.get('rf-library-imported-legacy-file-v3')).toBe(`${backup.byteLength}:0`);
    expect(fake.merged.map((record) => record.id)).toEqual(['missing']);
    const manifest = await parseLibraryManifest(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!);
    const clip = manifest.records.find((record) => record.id === meta.id);
    expect(clip).toMatchObject({ kind: 'clip', deleted: false, value: { ...meta, folderId: null } });
    if (!clip || clip.kind !== 'clip' || clip.deleted) throw new Error('Expected published clip');
    expect(new TextDecoder().decode(fake.binary.get(clip.file.chunks[0].path))).toBe('local');
    expect(manifest.records.find((record) => record.id === 'deleted')).toMatchObject({ deleted: true });
    expect(manifest.records.find((record) => record.id === 'missing')).toMatchObject({ value: { folderId: null } });

    fake.rangeReads = 0;
    await syncNativeLibrary();
    expect(fake.rangeReads).toBe(0);
  });

  it('debounces durable changes and requeues a change that arrives during a mirror write', async () => {
    vi.useFakeTimers();
    class TestCustomEvent<T> extends Event {
      detail: T;
      constructor(type: string, init: CustomEventInit<T>) {
        super(type);
        this.detail = init.detail as T;
      }
    }
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    vi.stubGlobal('CustomEvent', TestCustomEvent);
    fake.local = [
      {
        kind: 'project',
        id: 'scheduled',
        deleted: false,
        version: { clock: 1, actor: fake.actor },
        value: {
          id: 'scheduled',
          name: 'Scheduled',
          createdAt: 1,
          updatedAt: 1,
          version: 1,
          aspect: '9:16',
          fps: 30,
          background: { mode: 'blur', color: '#000000', blur: 0.6 },
          main: [],
          overlays: [],
          texts: [],
          audios: [],
        },
      },
    ];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    fake.writeHook = async () => {
      entered();
      await gate;
    };
    const waitForSyncCompletion = () => new Promise<void>((resolve) => {
      const done = (event: Event) => {
        if ((event as CustomEvent<unknown>).detail !== null) return;
        target.removeEventListener(LIBRARY_SYNC_PROGRESS_EVENT, done);
        resolve();
      };
      target.addEventListener(LIBRARY_SYNC_PROGRESS_EVENT, done);
    });
    try {
      const initialSyncCompleted = waitForSyncCompletion();
      startNativeLibraryMirror();
      await vi.advanceTimersByTimeAsync(1199);
      expect(fake.directoryReads).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await writeStarted;

      fake.revision = '2';
      target.dispatchEvent(new Event(LIBRARY_CHANGED_EVENT));
      release();
      await initialSyncCompleted;
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      const beforeQueuedRun = fake.recordLists;
      const queuedSyncCompleted = waitForSyncCompletion();

      await vi.advanceTimersByTimeAsync(1200);
      await queuedSyncCompleted;
      expect(fake.recordLists).toBeGreaterThan(beforeQueuedRun);

      const warnings: string[] = [];
      target.addEventListener(LIBRARY_SYNC_ERROR_EVENT, (event) => warnings.push((event as CustomEvent<string>).detail));
      fake.permissionDenied.add(NATIVE_LIBRARY_HEADS);
      const deniedHeadsSyncCompleted = waitForSyncCompletion();
      target.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(1200);
      await deniedHeadsSyncCompleted;
      expect(warnings).toEqual([expect.stringContaining('Documents access is denied')]);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it('restores an equal-version record through a verified spare when the selected original path is denied', async () => {
    const bytes = new Uint8Array([5, 6, 7, 8]);
    const digest = await sha256Hex(bytes);
    const chunks = 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks';
    const original = `${chunks}/${digest}.bin`;
    const spare = `${chunks}/${digest}-1.bin`;
    const value = {
      id: 'm1', name: 'clip.mp4', kind: 'video' as const, mime: 'video/mp4',
      size: bytes.byteLength, duration: 1, width: 720, height: 1280,
      hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1,
    };
    const version = { clock: 10, actor: 'same-version' };
    const originalManifest = await createLibraryManifest(
      [{
        kind: 'media', id: 'm1', deleted: false, version, value,
        file: { size: bytes.byteLength, type: 'video/mp4', chunks: [{ path: original, size: bytes.byteLength, sha256: digest }] },
      }],
      {},
      { build: 'old', writer: 'a-original' },
    );
    const repairedManifest = await createLibraryManifest(
      [{
        kind: 'media', id: 'm1', deleted: false, version, value,
        file: { size: bytes.byteLength, type: 'video/mp4', chunks: [{ path: spare, size: bytes.byteLength, sha256: digest }] },
      }],
      {},
      { build: 'new', writer: 'z-repaired' },
    );
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(originalManifest));
    fake.texts.set(`${NATIVE_LIBRARY_HEADS}/repaired.json`, JSON.stringify(repairedManifest));
    fake.binary.set(original, bytes);
    fake.binary.set(spare, bytes);
    fake.permissionDenied.add(original);

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true, records: 1 });
    const restored = fake.merged[0];
    expect(restored?.kind).toBe('media');
    if (restored?.kind === 'media' && !restored.deleted) {
      expect(new Uint8Array(await restored.blob.arrayBuffer())).toEqual(bytes);
    }
    const published = JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!);
    expect(published.records[0].file.chunks[0].path).toBe(spare);
    expect(fake.binary.has(spare)).toBe(true);
  });

  it('repairs a carried legacy chunk reference to a verified current-package spare', async () => {
    const first = new Uint8Array([1, 3, 5, 7]);
    const second = new Uint8Array([2, 4, 6, 8]);
    const firstDigest = await sha256Hex(first);
    const secondDigest = await sha256Hex(second);
    const spare = `ReelForge/Library/io.github.monicariverawork.reelforge/chunks/${firstDigest}-1.bin`;
    const legacyChunks = 'ReelForge/Library/chunks';
    const record = {
      kind: 'media' as const,
      id: 'm1',
      deleted: false as const,
      version: { clock: 10, actor: 'legacy' },
      value: {
        id: 'm1', name: 'clip.mp4', kind: 'video' as const, mime: 'video/mp4',
        size: first.byteLength + second.byteLength, duration: 1, width: 720, height: 1280,
        hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1,
      },
      file: {
        size: first.byteLength + second.byteLength,
        type: 'video/mp4',
        chunks: [
          { path: `${legacyChunks}/${firstDigest}.bin`, size: first.byteLength, sha256: firstDigest },
          { path: `${legacyChunks}/${secondDigest}.bin`, size: second.byteLength, sha256: secondDigest },
        ],
      },
    };
    const manifest = await createLibraryManifest([record], {}, { build: 'old', writer: 'legacy' });
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(manifest));
    fake.binary.set(`${legacyChunks}/${firstDigest}.bin`, first);
    fake.binary.set(spare, first);
    fake.permissionDenied.add(`${legacyChunks}/${firstDigest}.bin`);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      restored: 0,
      mirrored: true,
      skipped: 1,
    });
    const published = JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!);
    expect(published.records[0].file.chunks[0].path).toBe(spare);
    expect(fake.binary.has(spare)).toBe(true);
  });

  it('finds a valid later spare after a missing canonical chunk and an invalid earlier spare', async () => {
    const bytes = new Uint8Array([5, 4, 3, 2]);
    const digest = await sha256Hex(bytes);
    const chunks = 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks';
    const laterSpare = `${chunks}/${digest}-2.bin`;
    fake.binary.set(`${chunks}/${digest}-1.bin`, new Uint8Array([9, 9, 9, 9]));
    fake.binary.set(laterSpare, bytes);
    fake.freeBytes = 64 * 1024 * 1024;
    const blob = new Blob([bytes], { type: 'video/mp4' });
    fake.local = [{
      kind: 'media',
      id: 'm1',
      deleted: false,
      version: { clock: 10, actor: fake.actor },
      value: {
        id: 'm1', name: 'clip.mp4', kind: 'video', mime: 'video/mp4',
        size: bytes.byteLength, duration: 1, width: 720, height: 1280,
        hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1,
      },
      blob,
    }];

    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: true, records: 1 });
    const published = JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!);
    expect(published.records[0].file.chunks[0].path).toBe(laterSpare);
    expect(fake.writes.filter((path) => path.startsWith(`${chunks}/`))).toEqual([]);
    expect(fake.binary.get(`${chunks}/${digest}-1.bin`)).toEqual(new Uint8Array([9, 9, 9, 9]));
  });

  it('retains unused chunks newer than a denied head because in-place repairs can change their mtimes', async () => {
    fake.local = [localProject()];
    const deniedHead = `${NATIVE_LIBRARY_HEADS}/old-install.json`;
    fake.texts.set(deniedHead, '{}');
    fake.mtimes.set(deniedHead, 1000);
    fake.permissionDenied.add(deniedHead);
    const chunks = 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks';
    const repairedChunk = `${chunks}/repaired-in-place.bin`;
    fake.binary.set(repairedChunk, new Uint8Array([1, 2, 3, 4]));
    fake.mtimes.set(repairedChunk, 2000);

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      mirrored: true,
      records: 1,
    });
    expect(fake.binary.has(repairedChunk)).toBe(true);
  });

  it('prefers newer settings copies within a writer while preserving writer precedence', async () => {
    const old = await createLibraryManifest([], { 'rf-theme': 'old', 'rf-look': 'old-look' }, { build: 'old', writer: 'a', createdAt: 1 });
    const recent = await createLibraryManifest([], { 'rf-theme': 'new' }, { build: 'new', writer: 'a', createdAt: 2 });
    const other = await createLibraryManifest([], { 'rf-theme': 'other', 'rf-studio': 'other-studio' }, { build: 'new', writer: 'b', createdAt: 3 });
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(old));
    fake.texts.set(`${NATIVE_LIBRARY_HEADS}/new.json`, JSON.stringify(recent));
    fake.texts.set(`${NATIVE_LIBRARY_HEADS}/other.json`, JSON.stringify(other));

    await syncNativeLibrary();
    expect(Object.fromEntries(fake.settings)).toMatchObject({ 'rf-theme': 'new', 'rf-look': 'old-look', 'rf-studio': 'other-studio' });
  });

  it('uses the newest timestamp when identical writer snapshots occur on both sides of another copy', async () => {
    const first = await createLibraryManifest([], { 'rf-theme': 'reverted' }, { build: 'old', writer: 'a', createdAt: 1 });
    const middle = await createLibraryManifest([], { 'rf-theme': 'middle' }, { build: 'old', writer: 'a', createdAt: 2 });
    const last = await createLibraryManifest([], { 'rf-theme': 'reverted' }, { build: 'old', writer: 'a', createdAt: 3 });
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(first));
    fake.texts.set(`${NATIVE_LIBRARY_HEADS}/middle.json`, JSON.stringify(middle));
    fake.texts.set(`${NATIVE_LIBRARY_HEADS}/last.json`, JSON.stringify(last));
    await syncNativeLibrary();
    expect(fake.settings.get('rf-theme')).toBe('reverted');
  });

  it.each([NATIVE_LIBRARY_LEGACY_MANIFEST, `${NATIVE_LIBRARY_LEGACY_HEADS}/old.json`])(
    'retries denied legacy source %s beside a published current snapshot',
    async (path) => {
      fake.local = [localProject('current')];
      fake.texts.set(path, JSON.stringify(await createLibraryManifest([localProject('older')], {}, { build: 'old', writer: 'old' })));
      fake.permissionDenied.add(path);
      await expect(syncNativeLibrary()).resolves.toMatchObject({
        recoveryComplete: false,
        mirrorPublication: 'published',
        mirrored: true,
        records: 1,
      });
      fake.permissionDenied.delete(path);
      await expect(syncNativeLibrary()).resolves.toMatchObject({
        recoveryComplete: true,
        mirrorPublication: 'published',
        restored: 1,
      });
      expect(fake.local.map((record) => record.id)).toEqual(expect.arrayContaining(['current', 'older']));
      expect(JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!).records.map((record: { id: string }) => record.id))
        .toEqual(expect.arrayContaining(['current', 'older']));
    },
  );

  it.each(['damaged', 'vanished'])('keeps publishing beside a %s legacy head and retries it', async (state) => {
    fake.local = [localProject('current')];
    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: true });
    const head = `${NATIVE_LIBRARY_LEGACY_HEADS}/old.json`;
    fake.texts.set(head, state === 'damaged' ? '{not json' : '{}');
    if (state === 'vanished') fake.nullReads.add(head);
    fake.local.push(localProject('later'));
    fake.revision = '2';
    const result = await syncNativeLibrary();
    expect(result).toMatchObject({ mirrored: true, records: 2 });
    expect(result.warning).toMatch(state === 'damaged' ? /damaged/ : /could not be read/);
    expect(JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!).records.map((record: { id: string }) => record.id))
      .toEqual(['current', 'later']);

    fake.nullReads.delete(head);
    fake.texts.set(head, JSON.stringify(await createLibraryManifest([localProject('older')], {}, { build: 'old', writer: 'old' })));
    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true, records: 3 });
  });

  it('keeps mirroring when Android denies listing the legacy heads, and retries them', async () => {
    fake.local = [localProject('current')];
    fake.texts.set(`${NATIVE_LIBRARY_LEGACY_HEADS}/old.json`, JSON.stringify(await createLibraryManifest([localProject('older')], {}, { build: 'old', writer: 'old' })));
    fake.permissionDenied.add(NATIVE_LIBRARY_LEGACY_HEADS);
    const result = await syncNativeLibrary();
    expect(result).toMatchObject({ mirrored: true, records: 1 });
    expect(result.permissionRequired).toBeUndefined();

    fake.permissionDenied.delete(NATIVE_LIBRARY_LEGACY_HEADS);
    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true, records: 2 });
  });

  it('does not publish an empty copy while the legacy heads cannot be listed', async () => {
    fake.permissionDenied.add(NATIVE_LIBRARY_LEGACY_HEADS);
    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: false, permissionRequired: true });
    expect(fake.writes).toEqual([]);
  });

  it('keeps a readable deletion when the head it came from is denied', async () => {
    const deletion = { kind: 'project' as const, id: 'x', deleted: true as const, version: { clock: 20, actor: 'a' } };
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(await createLibraryManifest([deletion], {}, { build: 'old', writer: 'a' })));
    const deniedHead = `${NATIVE_LIBRARY_HEADS}/a.json`;
    fake.texts.set(deniedHead, '{}');
    fake.permissionDenied.add(deniedHead);
    const live = { ...localProject('x'), version: { clock: 10, actor: 'b' } };
    fake.texts.set(`${NATIVE_LIBRARY_HEADS}/b.json`, JSON.stringify(await createLibraryManifest([live], {}, { build: 'old', writer: 'b' })));

    await syncNativeLibrary();
    await syncNativeLibrary();
    expect(fake.merged.map((record) => record.id)).not.toContain('x');
  });

  it('reports a denied spare when it is the only copy of a chunk left', async () => {
    const bytes = new Uint8Array([91, 92, 93, 94]);
    const digest = await sha256Hex(bytes);
    const spare = `${CHUNKS}/${digest}-1.bin`;
    fake.binary.set(spare, bytes);
    fake.permissionDenied.add(spare);
    const record = {
      kind: 'media' as const, id: 'spare-only', deleted: false as const, version: { clock: 10, actor: 'old' }, value: mediaAsset('spare-only'),
      file: { size: 4, type: 'video/mp4', chunks: [{ path: `${CHUNKS}/${digest}.bin`, size: 4, sha256: digest }] },
    };
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(await createLibraryManifest([record], {}, { build: 'old', writer: 'old' })));

    await expect(syncNativeLibrary()).resolves.toMatchObject({
      skipped: 1,
      permissionRequired: true,
      warning: expect.stringContaining('Documents access is denied'),
    });
  });

  it('remembers a migrated backup in memory when storing its signature fails', async () => {
    values.set('rf-library-imported-legacy-file-v3', 'stale');
    vi.stubGlobal('localStorage', {
      getItem: storage.getItem,
      setItem: (key: string, value: string) => {
        if (key === 'rf-library-imported-legacy-file-v3') throw new Error('QuotaExceededError');
        storage.setItem(key, value);
      },
    });
    fake.local = [localProject('current')];
    fake.binary.set(LEGACY_FILE, legacyBackup({ projects: [localProject('backup').value] }));
    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true });
    fake.rangeReads = 0;
    await syncNativeLibrary();
    expect(fake.rangeReads).toBe(0);

    // Leave no in-memory signature behind for later tests.
    vi.stubGlobal('localStorage', storage);
    fake.mtimes.set(LEGACY_FILE, 99);
    await syncNativeLibrary();
  });

  it('skips legacy media the library already represents before reading its bytes', async () => {
    const gone = new Uint8Array([61, 62, 63, 64]);
    const fresh = new Uint8Array([71, 72, 73, 74]);
    const goneDigest = await sha256Hex(gone);
    fake.local = [{ kind: 'media', id: 'gone', deleted: true, version: { clock: 20, actor: fake.actor } }];
    fake.binary.set(LEGACY_FILE, legacyBackup({
      media: [
        { asset: mediaAsset('gone'), file: { offset: 12, size: 4, type: 'video/mp4' } },
        { asset: mediaAsset('fresh'), file: { offset: 16, size: 4, type: 'video/mp4' } },
      ],
    }, new Uint8Array([...gone, ...fresh])));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true });
    expect(fake.merged.map((record) => record.id)).toEqual(['fresh']);
    expect(fake.writes.some((path) => path.includes(goneDigest))).toBe(false);
  });

  it('reports a failed legacy migration while current records keep mirroring, then retries it', async () => {
    fake.local = [localProject('current')];
    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: true });
    fake.binary.set(LEGACY_FILE, legacyBackup({
      media: [{ asset: mediaAsset('backup-only'), file: { offset: 12, size: 4, type: 'video/mp4' } }],
    }, new Uint8Array([81, 82, 83, 84])));
    fake.freeBytes = 0;
    fake.local.push(localProject('later'));
    fake.revision = '2';
    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: true, records: 2, warning: expect.stringContaining('free') });

    fake.freeBytes = Number.MAX_SAFE_INTEGER;
    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1, mirrored: true, records: 3 });
  });

  it('still cleans unused chunks when only the single-file backup is denied', async () => {
    fake.local = [localProject('current')];
    fake.binary.set(LEGACY_FILE, new Uint8Array(30));
    fake.permissionDenied.add(LEGACY_FILE);
    const unused = `${CHUNKS}/unused-old.bin`;
    fake.binary.set(unused, new Uint8Array([1]));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: true });
    expect(fake.binary.has(unused)).toBe(false);
    expect(fake.binary.has(LEGACY_FILE)).toBe(true);
  });

  it('cleans unused chunks again once a denied head in this package has held cleanup for 90 days', async () => {
    fake.local = [localProject()];
    const deniedHead = `${NATIVE_LIBRARY_HEADS}/old-install.json`;
    fake.texts.set(deniedHead, '{}');
    fake.permissionDenied.add(deniedHead);
    const unused = `${CHUNKS}/unused-held.bin`;
    fake.binary.set(unused, new Uint8Array([1]));

    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: true });
    expect(fake.binary.has(unused)).toBe(true);

    values.set('rf-library-denied-since-v2', JSON.stringify({ [deniedHead]: Date.now() - 91 * 24 * 60 * 60 * 1000 }));
    fake.revision = '2';
    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: true });
    expect(fake.binary.has(unused)).toBe(false);
  });

  it.each([NATIVE_LIBRARY_LEGACY_MANIFEST, `${NATIVE_LIBRARY_ALIAS_HEADS}/denied.json`])(
    'does not hold cleanup for denied %s, which cannot refer to this package’s chunks',
    async (path) => {
      fake.local = [localProject()];
      fake.texts.set(path, '{}');
      fake.permissionDenied.add(path);
      const unused = `${CHUNKS}/unused-elsewhere.bin`;
      fake.binary.set(unused, new Uint8Array([1]));

      await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: true });
      expect(fake.binary.has(unused)).toBe(false);
    },
  );

  it('retries a denied single-file backup after publication and caches its successful migration', async () => {
    const path = 'ReelForge/Library/ReelForge-library.rfbackup';
    const index = new TextEncoder().encode(JSON.stringify({
      app: 'Reelly?', format: 1, projects: [localProject('backup').value], folders: [], media: [], clips: [], settings: {},
    }));
    const magic = new TextEncoder().encode('RFBACKUP');
    const bytes = new Uint8Array(12 + index.length + 12);
    bytes.set(magic);
    new DataView(bytes.buffer).setUint32(8, 1, true);
    bytes.set(index, 12);
    new DataView(bytes.buffer).setUint32(12 + index.length, index.length, true);
    bytes.set(magic, 16 + index.length);
    fake.binary.set(path, bytes);
    fake.local = [localProject('current')];
    fake.permissionDenied.add(path);
    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      mirrored: true,
      records: 1,
    });
    fake.permissionDenied.delete(path);
    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: true,
      mirrorPublication: 'published',
      restored: 1,
      mirrored: true,
      records: 2,
    });
    expect(JSON.parse(fake.texts.get(NATIVE_LIBRARY_MANIFEST)!).records.map((record: { id: string }) => record.id))
      .toEqual(expect.arrayContaining(['current', 'backup']));
    fake.rangeReads = 0;
    await syncNativeLibrary();
    expect(fake.rangeReads).toBe(0);
  });

  it('continues past failed cached and unreadable candidates to restore a later chunk spare', async () => {
    const bytes = new Uint8Array([51, 52, 53, 54]);
    const digest = await sha256Hex(bytes);
    const chunks = 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks';
    const canonical = `${chunks}/${digest}.bin`;
    const first = `${chunks}/${digest}-1.bin`;
    const second = `${chunks}/${digest}-2.bin`;
    const third = `${chunks}/${digest}-3.bin`;
    const value = { id: 'cached', name: 'clip.mp4', kind: 'video' as const, mime: 'video/mp4', size: 4, duration: 1, width: 720, height: 1280, hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1 };
    fake.binary.set(first, bytes);
    fake.permissionDenied.add(canonical);
    fake.local = [{ kind: 'media', id: 'cached', deleted: false, version: { clock: 10, actor: 'old' }, value, blob: new Blob([bytes], { type: 'video/mp4' }) }];
    await syncNativeLibrary();
    fake.local = [];
    fake.texts.clear();
    fake.permissionDenied.delete(canonical);
    fake.binary.set(canonical, bytes);
    fake.binary.set(second, bytes);
    fake.binary.set(third, bytes);
    fake.rangeErrors.set(canonical, new Error('read failed'));
    fake.rangeErrors.set(first, new Error('cached read failed'));
    fake.rangeErrors.set(second, new Error('candidate read failed'));
    const record = { kind: 'media' as const, id: 'cached', deleted: false as const, version: { clock: 10, actor: 'old' }, value, file: { size: 4, type: 'video/mp4', chunks: [{ path: canonical, size: 4, sha256: digest }] } };
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(await createLibraryManifest([record], {}, { build: 'old', writer: 'old' })));
    await expect(syncNativeLibrary()).resolves.toMatchObject({ restored: 1 });
    expect(fake.merged.some((item) => item.id === 'cached')).toBe(true);
  });

  it.each([
    ['denied historical-alias', 'continues', NATIVE_LIBRARY_ALIAS_HEADS],
    ['damaged historical-alias', 'continues', NATIVE_LIBRARY_ALIAS_HEADS],
    ['damaged own', 'stops', NATIVE_LIBRARY_HEADS],
  ])('%s head: publishing %s without a permission request', async (label, outcome, heads) => {
    const publishes = outcome === 'continues';
    fake.local = [localProject()];
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(await createLibraryManifest([localProject('current-copy')], {}, { build: 'current', writer: fake.actor })));
    fake.texts.set(NATIVE_LIBRARY_ALIAS_MANIFEST, JSON.stringify(await createLibraryManifest([localProject('alias')], {}, { build: 'old', writer: 'alias' })));
    const head = `${heads}/old-install.json`;
    if (label.startsWith('denied')) {
      fake.texts.set(head, '{}');
      fake.permissionDenied.add(head);
    } else fake.texts.set(head, '{not json');
    const result = await syncNativeLibrary();
    expect(result.mirrored).toBe(publishes);
    if (!publishes) {
      expect(result.recoveryComplete).toBe(false);
      expect(result.mirrorPublication).toBe('not-attempted');
    }
    expect(result.permissionRequired).toBeUndefined();
    if (label.startsWith('damaged')) expect(result.warning).toContain('damaged');
    expect(fake.merged.map((record) => record.id)).toContain('alias');
    expect(fake.writes.length > 0).toBe(publishes);
    expect(fake.writes).not.toContain(head);
  });

  it('cleans unrelated old chunks when a denied chunk is carried forward', async () => {
    const bytes = new Uint8Array([41, 42, 43, 44]);
    const digest = await sha256Hex(bytes);
    const chunks = 'ReelForge/Library/io.github.monicariverawork.reelforge/chunks';
    const path = `${chunks}/${digest}.bin`;
    const unused = `${chunks}/unused.bin`;
    fake.binary.set(path, bytes);
    fake.binary.set(unused, bytes);
    fake.permissionDenied.add(path);
    const record = { kind: 'media' as const, id: 'denied', deleted: false as const, version: { clock: 1, actor: 'old' }, value: { id: 'denied', name: 'clip.mp4', kind: 'video' as const, mime: 'video/mp4', size: 4, duration: 1, width: 720, height: 1280, hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1 }, file: { size: 4, type: 'video/mp4', chunks: [{ path, size: 4, sha256: digest }] } };
    fake.texts.set(NATIVE_LIBRARY_MANIFEST, JSON.stringify(await createLibraryManifest([record], {}, { build: 'old', writer: 'old' })));
    await expect(syncNativeLibrary()).resolves.toMatchObject({
      recoveryComplete: false,
      mirrorPublication: 'published',
      mirrored: true,
      skipped: 1,
    });
    expect(fake.binary.has(path)).toBe(true);
    expect(fake.binary.has(unused)).toBe(false);
  });

  it.each(['', '{"incomplete"'])('ignores an unpromotable writing-only head: %s', async (text) => {
    fake.local = [localProject()];
    fake.texts.set(`${NATIVE_LIBRARY_HEADS}/unfinished.json.writing`, text);
    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: true, records: 1 });
  });

  it.each(['', '.previous'])('still blocks publication if an enumerated head%s vanishes', async (suffix) => {
    fake.local = [localProject()];
    const head = `${NATIVE_LIBRARY_HEADS}/vanished.json`;
    fake.texts.set(`${head}${suffix}`, '{}');
    fake.nullReads.add(head);
    await expect(syncNativeLibrary()).resolves.toMatchObject({ mirrored: false });
    expect(fake.writes).toEqual([]);
  });
});
