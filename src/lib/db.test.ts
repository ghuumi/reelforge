import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newProject } from './editor/defaults';
import type { ClipRecord } from './db';
import type { LibraryVersion } from './library/librarySnapshot';

let close: (() => void) | null = null;

async function load() {
  vi.resetModules();
  const db = await import('./db');
  const connection = await db.db();
  close = () => connection.close();
  return db;
}

beforeEach(async () => {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase('reelforge');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('IndexedDB was blocked'));
  });
});
afterEach(() => {
  close?.();
  close = null;
  vi.resetModules();
  vi.unstubAllGlobals();
});

describe('durable cloud-backup installation identity', () => {
  it('uses the actor only when localStorage can read it back', async () => {
    const values = new Map<string, string>([['rf-auto-backup-actor', 'persisted-install-1']]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    const store = await load();

    await expect(store.currentDurableBackupActor()).resolves.toBe('persisted-install-1');
  });

  it('does not expose a volatile actor when localStorage is inaccessible', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('storage is disabled'); },
      setItem: () => { throw new Error('storage is disabled'); },
    });
    const store = await load();
    await expect(store.currentDurableBackupActor()).resolves.toBeNull();
  });

  it('creates a durable actor from empty storage under Web Locks', async () => {
    const values = new Map<string, string>();
    const request = vi.fn(async (_name: string, work: () => Promise<unknown>) => work());
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    vi.stubGlobal('navigator', { userAgent: '', locks: { request } });
    const store = await load();

    const actor = await store.currentDurableBackupActor();
    expect(actor).toMatch(/^[a-f0-9]{32}$/);
    expect(values.get('rf-auto-backup-actor')).toBe(actor);
    expect(request).toHaveBeenCalledWith('reelforge-auto-backup-actor-identity', expect.any(Function));
  });

  it('does not race the synchronous library actor because its backup identity is separate', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    vi.stubGlobal('navigator', {
      userAgent: '',
      locks: {
        request: async (_name: string, work: () => Promise<unknown>) => work(),
      },
    });
    const store = await load();
    const libraryActor = store.currentLibraryActor();
    expect(await store.currentDurableBackupActor()).toMatch(/^[a-f0-9]{32}$/);

    expect(values.get('rf-library-actor')).toBe(libraryActor);
    expect(values.get('rf-auto-backup-actor')).toMatch(/^[a-f0-9]{32}$/);
  });

  it('does not create an installation identity without cross-tab initialization locking', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    vi.stubGlobal('navigator', { userAgent: '' });
    const store = await load();

    await expect(store.currentDurableBackupActor()).resolves.toBeNull();
    expect(values.has('rf-auto-backup-actor')).toBe(false);
  });
});

describe('native recovery record versions', () => {
  it('upgrades the existing v2 library without replacing projects or media', async () => {
    const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('reelforge', 2);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('projects', { keyPath: 'id' });
        request.result.createObjectStore('media');
        request.result.createObjectStore('thumbs', { keyPath: 'id' });
        request.result.createObjectStore('peaks', { keyPath: 'id' });
        request.result.createObjectStore('clips', { keyPath: 'meta.id' });
        request.result.createObjectStore('folders', { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const project = newProject('Existing IndexedDB');
    await new Promise<void>((resolve, reject) => {
      const tx = legacy.transaction('projects', 'readwrite');
      tx.objectStore('projects').put(project);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    legacy.close();

    const store = await load();
    expect(await store.getProject(project.id)).toEqual(project);
    expect((await store.db()).version).toBe(4);
    expect((await store.db()).objectStoreNames.contains('libraryChanges')).toBe(true);
  });

  it('keeps a deletion tombstone and rejects an older resurrection', async () => {
    const store = await load();
    const project = newProject('Deleted');
    await store.saveProject(project);
    await store.deleteProject(project.id);

    const tombstone = (await store.listLocalLibraryRecords()).find((record) => record.kind === 'project' && record.id === project.id)!;
    expect(tombstone.deleted).toBe(true);
    const old: LibraryVersion = { clock: tombstone.version.clock - 1, actor: 'old-install' };
    await expect(
      store.mergeLocalLibraryRecord({ kind: 'project', id: project.id, version: old, deleted: false, value: project }),
    ).resolves.toBe('kept');
    expect(await store.getProject(project.id)).toBeUndefined();
  });

  it('rejects a queued editor save after the project is deleted', async () => {
    const store = await load();
    const project = newProject('Open in another tab');
    await store.saveProject(project);
    const snapshot = await store.getProjectSnapshot(project.id);
    expect(snapshot).toBeDefined();

    await store.deleteProject(project.id);
    await expect(
      store.saveProjectIfVersion({ ...project, name: 'Stale editor save' }, snapshot!.version),
    ).rejects.toMatchObject({ deleted: true });
    expect(await store.getProject(project.id)).toBeUndefined();
  });

  it('rejects a stale rename when another project write commits first', async () => {
    const store = await load();
    const project = newProject('Original');
    await store.saveProject(project);
    const first = await store.getProjectSnapshot(project.id);
    const stale = await store.getProjectSnapshot(project.id);
    expect(first).toBeDefined();
    expect(stale).toBeDefined();

    await store.saveProjectIfVersion({ ...project, name: 'Renamed' }, first!.version);
    await expect(
      store.saveProjectIfVersion({ ...project, name: 'Stale editor save' }, stale!.version),
    ).rejects.toMatchObject({ deleted: false });
    expect((await store.getProject(project.id))?.name).toBe('Renamed');
  });

  it('restores a newer record atomically and replaces its tombstone', async () => {
    const store = await load();
    const project = newProject('Restored');
    await store.saveProject(project);
    await store.deleteProject(project.id);
    const tombstone = (await store.listLocalLibraryRecords()).find((record) => record.kind === 'project')!;
    const newer = { clock: tombstone.version.clock + 10, actor: tombstone.version.actor };

    await expect(
      store.mergeLocalLibraryRecord({ kind: 'project', id: project.id, version: newer, deleted: false, value: { ...project, name: 'Newer' } }),
    ).resolves.toBe('added');
    expect((await store.getProject(project.id))?.name).toBe('Newer');
    expect((await store.listLocalLibraryRecords()).find((record) => record.id === project.id)?.deleted).toBe(false);
  });

  it('keeps an existing record atomically when recovery is insert-only', async () => {
    const store = await load();
    const project = newProject('Local');
    await store.saveProject(project);
    const local = (await store.listLocalLibraryRecords()).find((record) => record.kind === 'project')!;

    await expect(store.mergeLocalLibraryRecord(
      {
        kind: 'project',
        id: project.id,
        version: { clock: local.version.clock + 100, actor: 'other-install' },
        deleted: false,
        value: { ...project, name: 'Tampered' },
      },
      { onlyIfAbsent: true },
    )).resolves.toBe('kept');
    expect((await store.getProject(project.id))?.name).toBe('Local');
  });

  it('tombstones collected media so an old head cannot bring it back', async () => {
    const store = await load();
    await store.putMedia(
      {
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
      new Blob(['data']),
    );
    await store.gcMedia();
    const media = (await store.listLocalLibraryRecords()).find((record) => record.kind === 'media')!;
    expect(media.deleted).toBe(true);
  });

  it('retains media referenced only by a project watermark', async () => {
    const store = await load();
    const project = newProject('Branded');
    project.watermark = {
      mediaId: 'logo',
      enabled: true,
      position: 'bottom-right',
      size: 0.18,
      opacity: 0.85,
    };
    await store.putMedia(
      {
        id: 'logo',
        name: 'logo.png',
        kind: 'image',
        mime: 'image/png',
        size: 4,
        duration: 0,
        width: 100,
        height: 50,
        hasAudio: false,
        canDecodeVideo: false,
        canDecodeAudio: false,
        createdAt: 1,
      },
      new Blob(['logo'], { type: 'image/png' }),
    );
    await store.saveProject(project);
    expect(store.projectMediaIds(project)).toContain('logo');

    await store.gcMedia();

    expect(await store.getMedia('logo')).toBeDefined();
  });

  it('splits legacy shared folders by the asset types that reference them', async () => {
    const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('reelforge', 3);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('projects', { keyPath: 'id' });
        request.result.createObjectStore('media');
        request.result.createObjectStore('thumbs', { keyPath: 'id' });
        request.result.createObjectStore('peaks', { keyPath: 'id' });
        request.result.createObjectStore('clips', { keyPath: 'meta.id' });
        request.result.createObjectStore('folders', { keyPath: 'id' });
        request.result.createObjectStore('libraryChanges', { keyPath: 'key' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const project = newProject('Legacy project');
    project.folderId = 'shared';
    const clip: ClipRecord = {
      meta: {
        id: 'legacy-clip',
        name: 'Legacy clip',
        kind: 'video',
        mime: 'video/mp4',
        fileName: 'clip.mp4',
        size: 4,
        duration: 1,
        width: 720,
        height: 1280,
        folderId: 'shared',
        start: 0,
        end: 1,
        createdAt: 1,
      },
      blob: new Blob(['data']),
      poster: null,
    };
    await new Promise<void>((resolve, reject) => {
      const tx = legacy.transaction(['projects', 'clips', 'folders'], 'readwrite');
      tx.objectStore('projects').put(project);
      tx.objectStore('clips').put(clip);
      tx.objectStore('folders').put({ id: 'shared', name: 'Shared', createdAt: 1 });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    legacy.close();

    const store = await load();
    const projectFolders = await store.listFolders('project');
    const clipFolders = await store.listFolders('video');

    expect(projectFolders).toHaveLength(1);
    expect(clipFolders).toHaveLength(1);
    expect(projectFolders[0].id).not.toBe(clipFolders[0].id);
    expect((await store.getProject(project.id))?.folderId).toBe(projectFolders[0].id);
    expect((await store.getClip(clip.meta.id))?.meta.folderId).toBe(clipFolders[0].id);
  });

  it('keeps equal-named folders independent and rejects cross-type assignments', async () => {
    const store = await load();
    const projectFolder = { id: 'project-folder', name: 'Launch', createdAt: 1, scope: 'project' as const };
    const imageFolder = { id: 'image-folder', name: 'Launch', createdAt: 2, scope: 'image' as const };
    await store.putFolder(projectFolder);
    await store.putFolder(imageFolder);

    expect(await store.listFolders('project')).toEqual([projectFolder]);
    expect(await store.listFolders('image')).toEqual([imageFolder]);

    const project = newProject('Invalid project');
    project.folderId = imageFolder.id;
    await expect(store.saveProject(project)).rejects.toThrow(/does not belong to the project asset type/i);
    expect(await store.getProject(project.id)).toBeUndefined();
  });

  it('deletes and unfills only folders owned by the same asset type', async () => {
    const store = await load();
    const projectFolder = { id: 'project-folder', name: 'Cuts', createdAt: 1, scope: 'project' as const };
    const clipFolder = { id: 'clip-folder', name: 'Cuts', createdAt: 2, scope: 'video' as const };
    const project = newProject('Filed project');
    project.folderId = projectFolder.id;
    const clip: ClipRecord = {
      meta: {
        id: 'clip',
        name: 'Clip',
        kind: 'video',
        mime: 'video/mp4',
        fileName: 'clip.mp4',
        size: 4,
        duration: 1,
        width: 720,
        height: 1280,
        folderId: clipFolder.id,
        start: 0,
        end: 1,
        createdAt: 1,
      },
      blob: new Blob(['data']),
      poster: null,
    };
    await store.putFolder(projectFolder);
    await store.putFolder(clipFolder);
    await store.saveProject(project);
    await store.putClip(clip);
    await store.deleteFolder(projectFolder.id);

    const records = await store.listLocalLibraryRecords();
    const folderRecord = records.find((record) => record.kind === 'folder' && record.id === projectFolder.id)!;
    const projectRecord = records.find((record) => record.kind === 'project')!;
    const clipRecord = records.find((record) => record.kind === 'clip')!;
    expect(folderRecord.deleted).toBe(true);
    expect(projectRecord.deleted).toBe(false);
    expect(clipRecord.deleted).toBe(false);
    expect((await store.getProject(project.id))?.folderId).toBeNull();
    expect((await store.getClip('clip'))?.meta.folderId).toBe(clipFolder.id);
    expect(projectRecord.version.clock).toBeGreaterThan(folderRecord.version.clock);

    await store.deleteFolder(clipFolder.id);
    expect((await store.getClip('clip'))?.meta.folderId).toBeNull();
    expect(await store.listFolders('project')).toEqual([]);
    expect(await store.listFolders('video')).toEqual([]);
  });
});
