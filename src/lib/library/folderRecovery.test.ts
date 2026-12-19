import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';
import type { LibrarySnapshotRecord, LocalLibraryRecord } from './librarySnapshot';

const fake = vi.hoisted(() => ({
  local: [] as LocalLibraryRecord[],
  merged: [] as { record: LocalLibraryRecord; onlyIfAbsent?: boolean }[],
}));

vi.mock('../db', () => ({
  listLocalLibraryRecords: async () => fake.local,
  mergeLocalLibraryRecord: async (record: LocalLibraryRecord, options: { onlyIfAbsent?: boolean } = {}) => {
    if (fake.local.some((item) => item.kind === record.kind && item.id === record.id)) return 'kept';
    fake.merged.push({ record, onlyIfAbsent: options.onlyIfAbsent });
    fake.local.push(record);
    return 'added';
  },
}));

vi.mock('../platform/native', () => ({
  pickNativeRecoveryFolder: async () => null,
  listNativeRecoveryFolder: async () => [],
  readNativeRecoveryFolderRange: async () => new Uint8Array(),
}));

import { recoverFromFolder, type RecoveryFolder } from './folderRecovery';
import { createLibraryManifest, LIBRARY_CHANGED_EVENT, sha256Hex } from './librarySnapshot';

const STABLE = 'io.github.monicariverawork.reelforge';
const EXPERIMENTAL = `${STABLE}.experimental`;

/** An in-memory folder tree; paths are relative to the folder the user chose. */
class FakeFolder {
  readonly files = new Map<string, { bytes: Uint8Array<ArrayBuffer>; mtime: number }>();
  readonly reads: string[] = [];
  onRead: ((path: string) => void) | null = null;

  add(path: string, data: string | Uint8Array<ArrayBuffer>, mtime = 0) {
    this.files.set(path, { bytes: typeof data === 'string' ? new TextEncoder().encode(data) : data, mtime });
  }

  async addManifest(path: string, records: LibrarySnapshotRecord[], writer = 'install') {
    this.add(path, JSON.stringify(await createLibraryManifest(records, {}, { build: 'old', writer })));
  }

  get folder(): RecoveryFolder {
    return {
      entries: [...this.files].map(([path, file]) => ({ path, id: `doc:${path}`, size: file.bytes.byteLength, mtime: file.mtime })),
      read: async (id, offset, length) => {
        const path = id.slice('doc:'.length);
        this.reads.push(path);
        this.onRead?.(path);
        const file = this.files.get(path);
        if (!file) throw new Error(`Missing ${path}`);
        return file.bytes.slice(offset, offset + length);
      },
    };
  }
}

const project = (id: string, clock: number, actor: string, name = id): LibrarySnapshotRecord => ({
  kind: 'project',
  id,
  deleted: false,
  version: { clock, actor },
  value: {
    id, name, createdAt: 1, updatedAt: 2, version: 1, aspect: '9:16', fps: 30,
    background: { mode: 'blur', color: '#000000', blur: 0.6 }, main: [], overlays: [], texts: [], audios: [],
  } as Project,
});

/** A media record whose single chunk the manifest places in `pkg`'s recovery directory. */
async function media(id: string, bytes: Uint8Array<ArrayBuffer>, pkg: string, clock = 1, actor = 'install') {
  const sha = await sha256Hex(bytes);
  const record: Extract<LibrarySnapshotRecord, { kind: 'media'; deleted: false }> = {
    kind: 'media',
    id,
    deleted: false,
    version: { clock, actor },
    value: {
      id, name: `${id}.mp4`, kind: 'video', mime: 'video/mp4', size: bytes.byteLength, duration: 1, width: 720, height: 1280,
      hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1,
    },
    file: { size: bytes.byteLength, type: 'video/mp4', chunks: [{ path: `ReelForge/Library/${pkg}/chunks/${sha}.bin`, size: bytes.byteLength, sha256: sha }] },
  };
  return { record, sha };
}

const blobText = async (record: LocalLibraryRecord | undefined) =>
  record && !record.deleted && record.kind === 'media' ? new TextDecoder().decode(await record.blob.arrayBuffer()) : null;

describe('recovering from a folder the user chose', () => {
  let tree: FakeFolder;

  beforeEach(() => {
    tree = new FakeFolder();
    fake.local = [];
    fake.merged = [];
    vi.stubGlobal('navigator', { storage: {} });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('merges every package copy, newest version first, without touching or reading records already here', async () => {
    const changed = vi.fn();
    const target = new EventTarget();
    target.addEventListener(LIBRARY_CHANGED_EVENT, changed);
    vi.stubGlobal('window', target);

    const clip = await media('m1', new TextEncoder().encode('reel'), EXPERIMENTAL);
    const here = await media('here', new TextEncoder().encode('mine'), STABLE);
    fake.local = [{ kind: 'media', id: 'here', deleted: false, version: here.record.version, value: here.record.value, blob: new Blob(['mine']) }];
    // Picked Documents/ReelForge: one Stable manifest and one Experimental head, with an Experimental chunk path.
    await tree.addManifest(`Library/${STABLE}/manifest.json`, [project('p1', 5, 'stable', 'Old'), project('gone', 3, 'stable'), here.record]);
    await tree.addManifest(`Library/${EXPERIMENTAL}/heads/experimental.json`, [
      project('p1', 7, 'experimental', 'New'),
      { kind: 'project', id: 'gone', deleted: true, version: { clock: 8, actor: 'experimental' } },
      { kind: 'folder', id: 'deleted-elsewhere', deleted: true, version: { clock: 1, actor: 'experimental' } },
      clip.record,
    ], 'experimental');
    tree.add(`Library/${EXPERIMENTAL}/chunks/${clip.sha}.bin`, new TextEncoder().encode('reel'));
    tree.add(`Library/${STABLE}/chunks/${here.sha}.bin`, new TextEncoder().encode('mine'));
    const progress: number[] = [];

    const summary = await recoverFromFolder(tree.folder, { onProgress: (fraction) => progress.push(fraction) });

    expect(summary).toEqual({
      sources: 2, projects: 1, media: 1, clips: 0, folders: 0, alreadyHere: 1, unavailable: 0, damaged: 0, backupFiles: [],
    });
    expect(fake.merged.map(({ record, onlyIfAbsent }) => [record.kind, record.id, onlyIfAbsent])).toEqual([
      ['media', 'm1', true],
      ['project', 'p1', true],
    ]);
    const restored = fake.merged[1]!.record;
    expect(restored.kind === 'project' && !restored.deleted && restored.value.name).toBe('New');
    expect(await blobText(fake.merged[0]!.record)).toBe('reel');
    expect(tree.reads).not.toContain(`Library/${STABLE}/chunks/${here.sha}.bin`);
    expect(progress.at(-1)).toBe(1);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('finds chunks under spare names in other folders and skips media with no intact copy', async () => {
    const good = await media('good', new TextEncoder().encode('good bytes'), EXPERIMENTAL);
    const lost = await media('lost', new TextEncoder().encode('lost bytes'), EXPERIMENTAL);
    const unsafe = await media('unsafe', new TextEncoder().encode('unsafe'), EXPERIMENTAL);
    unsafe.record.file.chunks[0]!.path = `../${unsafe.sha}.bin`;
    await tree.addManifest(`${EXPERIMENTAL}/manifest.json`, [good.record, lost.record, unsafe.record, project('p', 1, 'install')]);
    // The canonical copies are damaged; only `good` has an intact spare, in another package's directory.
    tree.add(`${EXPERIMENTAL}/chunks/${good.sha}.bin`, new TextEncoder().encode('evil bytes'));
    tree.add(`${STABLE}/chunks/${good.sha}-2.bin`, new TextEncoder().encode('good bytes'));
    tree.add(`${EXPERIMENTAL}/chunks/${lost.sha}.bin`, new TextEncoder().encode('LOST BYTES'));
    tree.add(`${unsafe.sha}.bin`, new TextEncoder().encode('unsafe'));

    const summary = await recoverFromFolder(tree.folder);

    // An invalid record is dropped on its own rather than discarding the manifest.
    expect(summary).toMatchObject({ sources: 1, media: 1, projects: 1, unavailable: 2, damaged: 0 });
    expect(tree.reads.filter((path) => path.includes(good.sha))).toEqual([
      `${EXPERIMENTAL}/chunks/${good.sha}.bin`,
      `${STABLE}/chunks/${good.sha}-2.bin`,
    ]);
    expect(fake.merged.map(({ record }) => record.id)).toEqual(['good', 'p']);
    expect(await blobText(fake.merged[0]!.record)).toBe('good bytes');
  });

  it('counts damaged manifests, falls back to leftovers, ignores other apps and reports single-file backups', async () => {
    // Picked all of Documents.
    tree.add(`ReelForge/Library/${STABLE}/manifest.json`, '{"app":"reelforge-library","format":2,');
    await tree.addManifest(`ReelForge/Library/${STABLE}/manifest.json.previous`, [project('kept', 1, 'install')]);
    tree.add('ReelForge/Library/manifest.json', '');
    tree.add('Another app/manifest.json', '{"name":"not ours"}');
    tree.add('ReelForge/Library/ReelForge-library.rfbackup', 'RFBACKUP', 10);
    tree.add(`ReelForge/Backups/${EXPERIMENTAL}/ReelForge-automatic-backup-2026-12-18-2305.rfbackup`, 'RFBACKUP', 20);

    const summary = await recoverFromFolder(tree.folder);

    expect(summary).toEqual({
      sources: 2,
      projects: 1,
      media: 0,
      clips: 0,
      folders: 0,
      alreadyHere: 0,
      unavailable: 0,
      damaged: 1,
      backupFiles: [
        `ReelForge/Backups/${EXPERIMENTAL}/ReelForge-automatic-backup-2026-12-18-2305.rfbackup`,
        'ReelForge/Library/ReelForge-library.rfbackup',
      ],
    });
  });

  it('stops when cancelled, before storing a half-read record', async () => {
    const big = await media('big', new TextEncoder().encode('big video'), STABLE);
    await tree.addManifest(`${STABLE}/manifest.json`, [big.record, project('p', 1, 'install')]);
    tree.add(`${STABLE}/chunks/${big.sha}.bin`, new TextEncoder().encode('big video'));
    const controller = new AbortController();
    tree.onRead = (path) => {
      if (path.endsWith('.bin')) controller.abort();
    };

    await expect(recoverFromFolder(tree.folder, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fake.merged).toEqual([]);
  });
});
