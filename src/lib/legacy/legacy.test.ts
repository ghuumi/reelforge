import 'fake-indexeddb/auto';
import { runInNewContext } from 'node:vm';
import { openDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import legacyExport from './legacyExport.js?raw';
import legacyMovePage from './legacyMovePage.js?raw';
import { CURRENT_WEB_ORIGIN, isMovedWebOrigin, LEGACY_WEB_ORIGIN, LEGACY_WEB_URL } from './legacy';
import { installLegacyMoveReceiver, readLegacyMoveMessage, takeLegacyMove } from './legacyMove';
import { newProject } from '../editor/defaults';
import { openBackup } from '../backup/backup';
import { CLOUD_STORAGE_KEY } from '../cloud/storage/cloudStorage';
import { LIBRARY_SETTINGS_KEY, MICROSOFT_SETTINGS_KEY } from '../cloud/authentication/connectionSettings';

const memory = () => {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
};

const asset = (id: string) => ({
  id, name: `${id}.mp4`, kind: 'video', mime: 'video/mp4', size: 4, duration: 1, width: 720, height: 1280,
  hasAudio: true, canDecodeVideo: true, canDecodeAudio: true, createdAt: 1,
});

async function seed() {
  const db = await openDB('reelforge', 2, { upgrade(database) {
    database.createObjectStore('projects', { keyPath: 'id' });
    database.createObjectStore('media');
    database.createObjectStore('clips', { keyPath: 'meta.id' });
    database.createObjectStore('folders', { keyPath: 'id' });
  } });
  const project = newProject('Legacy project');
  await db.put('projects', project);
  await db.put('folders', { id: 'folder', name: 'Old folder', createdAt: 1 });
  await db.put('media', { asset: asset('used'), blob: new Blob(['used'], { type: 'video/mp4' }) }, 'used');
  await db.put('media', { asset: asset('orphan'), blob: new Blob(['file'], { type: 'video/mp4' }) }, 'orphan');
  await db.put('clips', {
    meta: { id: 'clip', name: 'Old clip', kind: 'video', mime: 'video/mp4', fileName: 'clip.mp4', size: 4, duration: 1, width: 720, height: 1280, folderId: 'folder', start: 0, end: 1, createdAt: 1 },
    blob: new Blob(['clip'], { type: 'video/mp4' }), poster: new Blob(['post'], { type: 'image/jpeg' }),
  });
  db.close();
  return project;
}

function environment(local = memory(), session = memory()) {
  const context = {
    indexedDB, Blob, URL, TextEncoder, console: { info() {}, warn() {}, error() {} },
    localStorage: local, sessionStorage: session, REELFORGE_LEGACY_AUTO: false,
    reelforgeLegacyExport: undefined as undefined | ((options?: { includeSas?: boolean; download?: boolean }) => Promise<Blob>),
  };
  runInNewContext(legacyExport, context);
  return { local, session, export: context.reelforgeLegacyExport! };
}

async function remove(name: string) {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

beforeEach(async () => {
  await remove('reelforge');
  await remove('reelforge-newsroom');
});
afterEach(async () => {
  await remove('reelforge');
  await remove('reelforge-newsroom');
});

describe('legacy browser origin migration', () => {
  it('identifies the moved GitHub Pages origin without confusing the Android WebView', () => {
    expect(LEGACY_WEB_ORIGIN).toBe('https://ghuumiruma.github.io');
    expect(LEGACY_WEB_URL).toBe('https://ghuumiruma.github.io/reelforge/');
    expect(isMovedWebOrigin(CURRENT_WEB_ORIGIN)).toBe(true);
    expect(isMovedWebOrigin(LEGACY_WEB_ORIGIN)).toBe(false);
    expect(isMovedWebOrigin('https://localhost')).toBe(false);
  });

  it('exports old IndexedDB data, orphan media and safe settings as a backup the current app can restore', async () => {
    const project = await seed();
    const local = memory();
    local.setItem('rf-theme', 'light');
    local.setItem(MICROSOFT_SETTINGS_KEY, JSON.stringify({
      tenantId: '11111111-1111-4111-8111-111111111111', clientId: '22222222-2222-4222-8222-222222222222',
      containerUrl: 'https://old.blob.core.windows.net/backups', staySignedIn: true, accessToken: 'never-copy',
    }));
    local.setItem(LIBRARY_SETTINGS_KEY, JSON.stringify({
      tenantId: '11111111-1111-4111-8111-111111111111', clientId: '22222222-2222-4222-8222-222222222222',
      serviceAddress: 'https://library.example.test/', staySignedIn: false, refreshToken: 'never-copy',
    }));
    local.setItem('rf-shared-library-trust-v1', 'do-not-copy');
    local.setItem(CLOUD_STORAGE_KEY, JSON.stringify({ version: 1, connection: { containerUrl: 'https://old.blob.core.windows.net/backups?sig=secret' } }));

    const { export: run } = environment(local);
    const opened = await openBackup(await run({ download: false }));
    expect(opened.index.projects).toEqual([project]);
    expect(opened.index.folders).toEqual([{ id: 'folder', name: 'Old folder', createdAt: 1 }]);
    expect(opened.index.media.map((entry) => entry.asset.id).sort()).toEqual(['orphan', 'used']);
    expect(opened.index.clips).toHaveLength(1);
    expect(opened.index.settings['rf-theme']).toBe('light');
    expect(JSON.stringify(opened.index.settings)).not.toContain('never-copy');
    expect(JSON.stringify(opened.index.settings)).not.toContain('do-not-copy');
    expect(opened.legacySas).toBeUndefined();
    const used = opened.index.media.find((entry) => entry.asset.id === 'used')!;
    expect(await opened.source.slice(used.file.offset, used.file.offset + 4).text()).toBe('used');
    expect(await opened.source.slice(opened.index.clips[0].poster!.offset, opened.index.clips[0].poster!.offset + 4).text()).toBe('post');

    const again = await openDB('reelforge');
    expect(await again.get('projects', project.id)).toEqual(project);
    again.close();
  });

  it('includes an old SAS only when explicitly requested and preserves its lifetime', async () => {
    await seed();
    const local = memory();
    const session = memory();
    const url = 'https://old.blob.core.windows.net/backups?sp=rcw&sr=c&se=2099-01-01&sig=secret';
    session.setItem(CLOUD_STORAGE_KEY, JSON.stringify({ version: 1, connection: { containerUrl: url, connectedAt: 42 } }));
    const { export: run } = environment(local, session);
    expect((await openBackup(await run({ download: false }))).legacySas).toBeUndefined();
    expect((await openBackup(await run({ download: false, includeSas: true }))).legacySas).toEqual({ url, remembered: false, connectedAt: 42 });
  });

  it('does not create a missing database or silently treat its absence as data', async () => {
    const { export: run } = environment();
    const opened = await openBackup(await run({ download: false }));
    expect(opened.index.projects).toEqual([]);
    expect(opened.index.media).toEqual([]);
    expect(await indexedDB.databases()).not.toContainEqual(expect.objectContaining({ name: 'reelforge' }));
  });
});

/** Just enough DOM for the standalone move page. */
class FakeNode {
  children: FakeNode[] = [];
  attributes: Record<string, string> = {};
  private text = '';
  private listeners: (() => void)[] = [];
  constructor(readonly tag: string) {}
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    this.text = value;
  }
  append(...nodes: FakeNode[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: FakeNode[]) { this.children = nodes; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  addEventListener(_type: string, listener: () => void) { this.listeners.push(listener); }
  click() { for (const listener of this.listeners) listener(); }
  remove() {}
  focus() {}
  find(tag: string, text: string): FakeNode | undefined {
    if (this.tag === tag && this.textContent === text) return this;
    for (const child of this.children) {
      const found = child.find(tag, text);
      if (found) return found;
    }
    return undefined;
  }
}

const peer = () => ({ closed: false, postMessage: vi.fn() });
const ready = { protocol: 'reelforge-move', version: 1, kind: 'ready' };

function movePage(options: { opener?: ReturnType<typeof peer> | null; open?: () => unknown } = {}) {
  const body = new FakeNode('body');
  const timers: (() => void)[] = [];
  const listeners: ((event: { origin: string; source: unknown; data: unknown }) => void)[] = [];
  const context: Record<string, unknown> = {
    indexedDB, Blob, URL, TextEncoder, console: { info() {}, warn() {}, error() {} },
    localStorage: memory(), sessionStorage: memory(), REELFORGE_LEGACY_AUTO: false,
    setTimeout: (run: () => void) => timers.push(run), clearTimeout() {},
    document: { head: new FakeNode('head'), body, createElement: (tag: string) => new FakeNode(tag), createTextNode: (text: string) => Object.assign(new FakeNode('#text'), { textContent: text }) },
    opener: options.opener ?? null,
    open: vi.fn(options.open ?? (() => null)),
    close: vi.fn(),
    addEventListener: (_type: string, listener: (typeof listeners)[number]) => listeners.push(listener),
  };
  context.window = context;
  runInNewContext(legacyExport, context);
  runInNewContext(legacyMovePage, context);
  return {
    context,
    root: body.children.find((node) => node.tag === 'main')!,
    loaded: context.reelforgeMoveLoaded as Promise<void>,
    message: (source: unknown, data: unknown, origin = CURRENT_WEB_ORIGIN) => listeners.forEach((listener) => listener({ origin, source, data })),
    runTimers: () => timers.splice(0).forEach((run) => run()),
  };
}

describe('move page at the old origin', () => {
  it('sends old-origin data to the Reelly? window that opened it, as a backup the receiver accepts', async () => {
    const project = await seed();
    const app = peer();
    const page = movePage({ opener: app });
    expect(app.postMessage).toHaveBeenCalledWith({ protocol: 'reelforge-move', version: 1, kind: 'hello' }, CURRENT_WEB_ORIGIN);
    page.message(app, ready);
    await page.loaded;
    expect(page.root.textContent).toContain('1 project');
    expect(page.root.textContent).toContain('2 videos, photos and audio files');

    page.root.find('button', 'Move them to Reelly?')!.click();
    const [data, target] = app.postMessage.mock.calls.at(-1)!;
    expect(target).toBe(CURRENT_WEB_ORIGIN);
    const received = readLegacyMoveMessage(LEGACY_WEB_ORIGIN, data);
    expect(received?.kind).toBe('backup');
    const opened = await openBackup((received as { file: File }).file);
    expect(opened.index.projects).toEqual([project]);

    page.message(app, { ...ready, kind: 'received' });
    expect(page.root.textContent).toContain('Sent to Reelly?');
    page.runTimers();
    expect(page.context.close).toHaveBeenCalled();
  });

  it('opens Reelly? itself, sends only to the window it opened, and offers a download when nothing answers', async () => {
    await seed();
    const app = peer();
    const stranger = peer();
    const page = movePage({ open: () => app });
    await page.loaded;
    page.root.find('button', 'Move them to Reelly?')!.click();
    expect(page.context.open).toHaveBeenCalledWith('https://ghuumi.github.io/reelforge/', '_blank');

    page.message(stranger, ready);
    page.message(app, ready, 'https://example.com');
    expect(stranger.postMessage).not.toHaveBeenCalled();
    expect(app.postMessage).not.toHaveBeenCalled();

    page.message(app, ready);
    expect(app.postMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: 'backup' }), CURRENT_WEB_ORIGIN);
    page.runTimers();
    expect(page.root.textContent).toContain('Reelly? didn’t answer');
    expect(page.root.find('button', 'Download a backup file')).toBeDefined();
  });

  it('explains where to look when this browser has no ReelForge data', async () => {
    const page = movePage();
    await page.loaded;
    expect(page.root.textContent).toContain('No ReelForge projects in this browser');
    expect(page.root.find('button', 'Move them to Reelly?')).toBeUndefined();
  });
});

describe('receiving a moved backup', () => {
  const backup = (overrides: Record<string, unknown> = {}) => ({
    protocol: 'reelforge-move', version: 1, kind: 'backup', backup: new Blob(['RFBACKUP']), name: 'old.rfbackup', ...overrides,
  });

  it('accepts only well-formed messages from the old origin', () => {
    expect(readLegacyMoveMessage('https://example.com', backup())).toBeNull();
    expect(readLegacyMoveMessage(CURRENT_WEB_ORIGIN, backup())).toBeNull();
    expect(readLegacyMoveMessage(LEGACY_WEB_ORIGIN, backup({ version: 2 }))).toBeNull();
    expect(readLegacyMoveMessage(LEGACY_WEB_ORIGIN, backup({ backup: new Blob([]) }))).toBeNull();
    expect(readLegacyMoveMessage(LEGACY_WEB_ORIGIN, backup({ backup: 'not a file' }))).toBeNull();
    const named = readLegacyMoveMessage(LEGACY_WEB_ORIGIN, backup({ name: '../<evil>' }));
    expect(named?.kind === 'backup' && named.file.name).toBe('..evil.rfbackup');
  });

  it('tells the move page it is ready, keeps one received file and acknowledges it', () => {
    const listeners: ((event: MessageEvent) => void)[] = [];
    const opener = peer();
    const target = { opener, addEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.push(listener), removeEventListener: vi.fn() };
    const stop = installLegacyMoveReceiver(target as unknown as Window);
    expect(opener.postMessage).toHaveBeenCalledWith({ protocol: 'reelforge-move', version: 1, kind: 'ready' }, LEGACY_WEB_ORIGIN);

    const page = peer();
    const send = (origin: string) => listeners.forEach((listener) => listener({ origin, source: page, data: backup() } as unknown as MessageEvent));
    send('https://example.com');
    expect(takeLegacyMove()).toBeNull();
    send(LEGACY_WEB_ORIGIN);
    expect(page.postMessage).toHaveBeenCalledWith({ protocol: 'reelforge-move', version: 1, kind: 'received' }, LEGACY_WEB_ORIGIN);
    expect(takeLegacyMove()?.name).toBe('old.rfbackup');
    expect(takeLegacyMove()).toBeNull();
    stop();
  });
});
