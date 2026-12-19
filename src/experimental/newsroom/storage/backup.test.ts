import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialLiveState, pictureOf } from '../../../engine/camera/state';
import { BlobSink, estimateBackup, openBackup, restoreBackup, writeBackup, type BackupExtra, type BackupStore, type RestoreOptions } from '../../../lib/backup/backup';
import { DEFAULT_GRAPHICS, GRAPHICS_LIMITS } from '../graphics/graphics';
import { NO_GRAPHICS, newScript, newShow, type TakeMeta } from '../model';
import { DEFAULT_PREFS } from '../prompter/prompter';

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock('../../../state/editor/store', () => ({ toast }));

type Opened = Awaited<ReturnType<typeof open>>;
let opened: { flushSaves(): Promise<void>; storage: { closeDb(): Promise<void> } }[] = [];

/** A fresh copy of the Newsroom over the same database, as if the app had just started. */
async function open() {
  vi.resetModules();
  const store = await import('../store');
  const storage = await import('./db');
  const { newsroomBackup } = await import('./backup');
  const o = { ...store, storage, backup: newsroomBackup, api: () => store.useNewsroom.getState() };
  opened.push(o);
  return o;
}

/** Deletes everything the Newsroom saved, as on a phone that has never had it. Close the copies that are open first. */
async function wipe() {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase('reelforge-newsroom');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('IndexedDB was blocked'));
  });
}

beforeEach(async () => {
  toast.mockClear();
  await wipe();
});
afterEach(async () => {
  for (const o of opened) {
    await o.flushSaves();
    await o.storage.closeDb();
  }
  opened = [];
});

/** An app with nothing of its own in it, so a backup holds only what the Newsroom puts there. */
const bare = (...extras: BackupExtra[]): BackupStore => ({
  getSetting: async () => null,
  setSetting: async () => {},
  listProjects: async () => [],
  getProject: async () => undefined,
  saveProject: async () => {},
  listFolders: async () => [],
  putFolder: async () => {},
  hasMedia: async () => false,
  getMedia: async () => undefined,
  putMedia: async () => {},
  clipIds: async () => [],
  getClip: async () => undefined,
  putClip: async () => {},
  extras,
});

async function backUp(o: Opened, files = true, extra: BackupExtra = o.backup) {
  const sink = new BlobSink();
  const summary = await writeBackup(bare(extra), sink, { files, build: 'test' });
  return { blob: sink.toBlob(), summary };
}

async function restore(o: Opened, blob: Blob, options?: RestoreOptions) {
  return restoreBackup(await openBackup(blob), bare(o.backup), options);
}

/** Takes a copy of the phone away, and leaves a phone that has never had the Newsroom. */
async function empty(o: Opened) {
  await o.storage.closeDb();
  await wipe();
}

const show = newShow('Evening news', 1000);
const [opening, report] = show.stories;
const script = newScript('Intro lines', 1000);
const plain = pictureOf(initialLiveState(true));
const noir = { ...plain, look: 'noir', lookAmount: 0.6 };
const lookOf = (id: string, name: string, picture = plain) => ({ id, name, picture });
const typeOf = (id: string, name: string) => ({ id, name, seconds: 60 });

const take = (id: string, patch: Partial<TakeMeta> = {}): TakeMeta => ({
  id,
  showId: show.id,
  storyId: opening.id,
  createdAt: 1,
  seconds: 5,
  speed: 1,
  bytes: 0,
  mime: 'video/mp4',
  name: `${id}.mp4`,
  current: true,
  refined: false,
  card: { typeId: 'top-story', headline: 'H', presenter: 'P', role: 'R', location: '', graphics: NO_GRAPHICS },
  ...patch,
});

/** Records a take whose video is the given words. */
const record = (o: Opened, meta: TakeMeta, words: string) => o.storage.saveTake({ ...meta, bytes: words.length }, new Blob([words], { type: 'video/mp4' }));

const wordsOf = async (o: Opened, id: string) => (await o.storage.getTakeBlob(id))?.text();
const takeIds = async (o: Opened) => (await o.storage.loadAll()).takes.map((t) => t.id).sort();
const settingsOf = async (o: Opened) => (await o.storage.loadAll()).settings;

/** A phone with a show of five stories, a script, three takes, and the settings the Newsroom keeps. */
async function seed(o: Opened) {
  await o.storage.putShow(show);
  await o.storage.putScript(script);
  await record(o, take('a', { createdAt: 1, current: false }), 'first');
  await record(o, take('b', { createdAt: 2 }), 'second');
  await record(o, take('c', { storyId: report.id, createdAt: 3 }), 'third');
  await o.storage.putSetting('prefs', { ...DEFAULT_PREFS, wpm: 120 });
  await o.storage.putSetting('graphics', { ...DEFAULT_GRAPHICS, theme: 'glomerulus', network: 'WNN' });
  await o.storage.putSetting('types', [typeOf('ty_1', 'Interview'), typeOf('ty_2', 'Panel')]);
  await o.storage.putSetting('looks', [lookOf('lk_1', 'Noir', noir)]);
  await o.storage.putSetting('showId', show.id);
  await o.storage.putSetting('seenIntro', true);
}

/** A backup of a seeded phone, and a phone that has never had the Newsroom to restore it to. */
async function backedUp(files = true) {
  const from = await open();
  await seed(from);
  const made = await backUp(from, files);
  await empty(from);
  return { ...made, to: await open() };
}

const ZERO = [
  { label: 'Newsroom shows restored', count: 0 },
  { label: 'Newsroom shows updated', count: 0 },
  { label: 'Newsroom scripts restored', count: 0 },
  { label: 'Newsroom scripts updated', count: 0 },
  { label: 'Newsroom takes restored', count: 0 },
];

describe('backing up the Newsroom', () => {
  it('puts in the shows, scripts and takes with their videos, and counts them', async () => {
    const from = await open();
    await seed(from);
    const { summary } = await backUp(from);

    const counts = [
      { label: 'Newsroom shows', count: 1 },
      { label: 'Newsroom scripts', count: 1 },
      { label: 'Newsroom takes', count: 3 },
    ];
    expect(summary.extras).toEqual(counts);
    expect((await estimateBackup(bare(from.backup), true)).extras).toEqual(counts);
    expect(summary.bytes).toBeGreaterThan('firstsecondthird'.length);
  });

  it('can leave the videos out, and then holds no takes', async () => {
    const { blob, summary, to } = await backedUp(false);
    expect(summary.extras).toEqual([
      { label: 'Newsroom shows', count: 1 },
      { label: 'Newsroom scripts', count: 1 },
      { label: 'Newsroom takes', count: 0 },
    ]);

    const restored = await restore(to, blob);
    expect(restored.extras).toEqual([
      { label: 'Newsroom shows restored', count: 1 },
      { label: 'Newsroom shows updated', count: 0 },
      { label: 'Newsroom scripts restored', count: 1 },
      { label: 'Newsroom scripts updated', count: 0 },
      { label: 'Newsroom takes restored', count: 0 },
    ]);
    expect(await takeIds(to)).toEqual([]);
  });

  it('includes changes that were still waiting to be saved', async () => {
    const o = await open();
    await o.api().load();
    o.api().createShow('Late news');

    const { summary } = await backUp(o);
    expect(summary.extras[0]).toEqual({ label: 'Newsroom shows', count: 2 });
  });

  it('does not back up stale documents after a save fails', async () => {
    const seeded = await open();
    await seeded.storage.putShow(show);
    vi.doMock('./db', async (importOriginal) => ({
      ...(await importOriginal<typeof import('./db')>()),
      putShow: () => Promise.reject(new Error('full')),
    }));
    try {
      const o = await open();
      await o.api().load();
      o.api().renameShow(show.id, 'Pending name');

      await expect(backUp(o)).rejects.toThrow('full');
    } finally {
      vi.doUnmock('./db');
    }
  });

  it('leaves out a take whose story is gone, which would belong to nothing', async () => {
    const o = await open();
    await seed(o);
    await record(o, take('lost', { storyId: 'st_deleted' }), 'lost');

    const { summary } = await backUp(o);
    expect(summary.extras[2]).toEqual({ label: 'Newsroom takes', count: 3 });
  });

  it('leaves out a take that has no video, and is not stopped by one whose video goes missing as it is copied', async () => {
    const o = await open();
    await seed(o);
    await (await o.storage.db()).put('takes', take('no-video', { current: false }));
    expect((await backUp(o)).summary.extras[2]).toEqual({ label: 'Newsroom takes', count: 3 });

    const vanishing: BackupExtra = { ...o.backup, file: async (id) => (id === 'b' ? undefined : o.backup.file(id)) };
    const { blob, summary } = await backUp(o, true, vanishing);
    expect(summary.missing).toBe(1);
    await empty(o);
    const to = await open();
    const restored = await restore(to, blob);
    expect(await takeIds(to)).toEqual(['a', 'c']);
    expect(restored.extras).toContainEqual({ label: 'Newsroom takes restored', count: 2 });
    expect(restored.dropped).toBe(1);
  });
});

describe('restoring the Newsroom', () => {
  it('brings everything back to a phone that has none, and has the Newsroom open with it', async () => {
    const from = await open();
    await seed(from);
    const { blob } = await backUp(from);
    const before = await from.storage.loadAll();
    await empty(from);

    const to = await open();
    const restored = await restore(to, blob);

    expect(restored.extras).toEqual([
      { label: 'Newsroom shows restored', count: 1 },
      { label: 'Newsroom shows updated', count: 0 },
      { label: 'Newsroom scripts restored', count: 1 },
      { label: 'Newsroom scripts updated', count: 0 },
      { label: 'Newsroom takes restored', count: 3 },
    ]);
    expect(restored).toMatchObject({ dropped: 0, unsupported: 0 });

    const after = await to.storage.loadAll();
    expect(after.shows).toEqual(before.shows);
    expect(after.scripts).toEqual(before.scripts);
    expect(after.takes).toEqual(before.takes);
    expect(await wordsOf(to, 'a')).toBe('first');
    expect(await wordsOf(to, 'b')).toBe('second');
    expect(await wordsOf(to, 'c')).toBe('third');
    expect(after.settings.get('prefs')).toEqual({ ...DEFAULT_PREFS, wpm: 120 });
    expect(after.settings.get('graphics')).toEqual({ ...DEFAULT_GRAPHICS, theme: 'glomerulus', network: 'WNN' });
    expect(after.settings.get('types')).toEqual([typeOf('ty_1', 'Interview'), typeOf('ty_2', 'Panel')]);
    expect(after.settings.get('looks')).toEqual([lookOf('lk_1', 'Noir', noir)]);
    // which show was open, and whether the note was read, belong to the phone
    expect(after.settings.has('showId')).toBe(false);
    expect(after.settings.has('seenIntro')).toBe(false);

    await to.api().load();
    expect(to.api().status).toBe('ready');
    expect(to.api().shows.map((s) => s.id)).toEqual([show.id]);
    expect(to.api().prefs.wpm).toBe(120);
  });

  it('has an open Newsroom read what was added, with the shows it already has', async () => {
    const { blob, to } = await backedUp();
    await to.api().load();
    expect(to.api().shows).toHaveLength(1);

    await restore(to, blob);
    expect(to.api().status).toBe('idle');
    await to.api().load();
    expect(to.api().shows.map((s) => s.name).sort()).toEqual(['Evening news', 'My show']);
  });

  it('can be run again, and adds nothing the second time', async () => {
    const { blob, to } = await backedUp();
    await restore(to, blob);
    const again = await restore(to, blob);
    expect(again.extras).toEqual(ZERO);
    expect(again.dropped).toBe(0);
    expect(await takeIds(to)).toEqual(['a', 'b', 'c']);
  });

  it('does not merge or refresh while an unsaved take remains', async () => {
    const from = await open();
    await seed(from);
    const { blob } = await backUp(from);
    await empty(from);
    vi.doMock('./db', async (importOriginal) => ({
      ...(await importOriginal<typeof import('./db')>()),
      saveTake: () => Promise.reject(new Error('recording is locked')),
    }));
    try {
      const to = await open();
      await to.api().load();
      await to.api().finishTake({ file: new File(['video'], 'Pending.mp4', { type: 'video/mp4' }), seconds: 1, speed: 1 });

      await expect(restore(to, blob)).rejects.toThrow("The Newsroom still has changes that couldn't be saved.");
      expect(to.api().status).toBe('ready');
      expect(to.api().unsaved).toHaveLength(1);
      expect((await to.storage.loadAll()).shows.some((s) => s.id === show.id)).toBe(false);
    } finally {
      vi.doUnmock('./db');
    }
  });

  it('stops when asked, still has the Newsroom read what was added, and adds the rest when it is run again', async () => {
    const { blob, to } = await backedUp();
    await to.api().load();
    const ctl = new AbortController();
    const backup = await openBackup(blob);
    const target = bare(to.backup);

    await expect(
      restoreBackup(backup, target, { signal: ctl.signal, onProgress: (_, label) => label === 'Restoring Newsroom…' && ctl.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    // the show and its script go in first, and then the takes one at a time, so none is left without its story
    expect(await takeIds(to)).toEqual(['c']);
    expect((await to.storage.loadAll()).shows.map((s) => s.id)).toContain(show.id);
    expect(to.api().status).toBe('idle');

    const again = await restoreBackup(backup, target);
    expect(again.extras).toContainEqual({ label: 'Newsroom takes restored', count: 2 });
    expect(await takeIds(to)).toEqual(['a', 'b', 'c']);
  });

  it('passes on the phone’s own error when it runs out of room, keeps what went in, and adds the rest when it is run again', async () => {
    const { blob, to } = await backedUp();
    await to.storage.closeDb();
    vi.doMock('./db', async (importOriginal) => {
      const real = await importOriginal<typeof import('./db')>();
      let added = 0;
      return {
        ...real,
        addTake: (meta: TakeMeta, video: Blob) =>
          added++ === 1 ? Promise.reject(Object.assign(new Error('full'), { name: 'QuotaExceededError' })) : real.addTake(meta, video),
      };
    });
    try {
      const full = await open();
      await full.api().load();
      const backup = await openBackup(blob);
      const target = bare(full.backup);

      // the BackupSheet words a full phone from the error's name, so it has to arrive as it was
      await expect(restoreBackup(backup, target)).rejects.toMatchObject({ name: 'QuotaExceededError' });
      expect(await takeIds(full)).toEqual(['c']);
      expect(full.api().status).toBe('idle');

      const again = await restoreBackup(backup, target);
      expect(again.extras).toContainEqual({ label: 'Newsroom takes restored', count: 2 });
      expect(await takeIds(full)).toEqual(['a', 'b', 'c']);
    } finally {
      vi.doUnmock('./db');
    }
  });

  it('keeps a show or script on the phone that was changed more recently, and replaces one that is older', async () => {
    const { blob, to } = await backedUp();
    await to.storage.putShow({ ...show, name: 'Edited here', touchedAt: 5000 });
    await to.storage.putScript({ ...script, name: 'Edited here', touchedAt: 5000 });
    const kept = await restore(to, blob);
    expect(kept.extras.slice(0, 4)).toEqual(ZERO.slice(0, 4));
    expect((await to.storage.loadAll()).shows[0].name).toBe('Edited here');
    expect((await to.storage.loadAll()).scripts[0].name).toBe('Edited here');
  });

  it('replaces a show or script on the phone that is older, and says so', async () => {
    const { blob, to } = await backedUp();
    await to.storage.putShow({ ...show, name: 'Old copy', touchedAt: 10 });
    await to.storage.putScript({ ...script, name: 'Old copy', touchedAt: 10 });
    const replaced = await restore(to, blob);
    expect(replaced.extras.slice(0, 4)).toEqual([
      { label: 'Newsroom shows restored', count: 0 },
      { label: 'Newsroom shows updated', count: 1 },
      { label: 'Newsroom scripts restored', count: 0 },
      { label: 'Newsroom scripts updated', count: 1 },
    ]);
    expect((await to.storage.loadAll()).shows[0].name).toBe('Evening news');
    expect((await to.storage.loadAll()).scripts[0].name).toBe('Intro lines');
  });

  it('adds no take that would belong to nothing, and does not count it as lost', async () => {
    const { blob, to } = await backedUp();
    // the phone has a later copy of the show with the report taken out
    await to.storage.putShow({ ...show, touchedAt: 5000, stories: show.stories.filter((s) => s.id !== report.id) });

    const restored = await restore(to, blob);
    expect(restored.extras).toContainEqual({ label: 'Newsroom takes restored', count: 2 });
    expect(restored.dropped).toBe(0);
    expect(await takeIds(to)).toEqual(['a', 'b']);
    expect(await to.storage.takeBlobIds()).toEqual(new Set(['a', 'b']));
  });

  it('keeps the phone’s own choice of take for a story', async () => {
    const { blob, to } = await backedUp();
    await to.storage.putShow(show);
    await record(to, take('mine', { createdAt: 0 }), 'mine');

    await restore(to, blob);
    const current = (await to.storage.loadAll()).takes.filter((t) => t.storyId === opening.id && t.current);
    expect(current.map((t) => t.id)).toEqual(['mine']);
    expect(await takeIds(to)).toEqual(['a', 'b', 'c', 'mine']);
  });

  it('keeps the backup’s choice of take for a story, even when it is not the latest', async () => {
    const from = await open();
    await from.storage.putShow(show);
    await record(from, take('old', { createdAt: 1 }), 'old');
    await record(from, take('new', { createdAt: 9, current: false }), 'new');
    const { blob } = await backUp(from);
    await empty(from);

    const to = await open();
    await restore(to, blob);
    const takes = (await to.storage.loadAll()).takes;
    expect(takes.map((t) => [t.id, t.current]).sort()).toEqual([
      ['new', false],
      ['old', true],
    ]);
  });

  it('keeps the phone’s prompter and graphics settings, and adds the types and looks it doesn’t have', async () => {
    const { blob, to } = await backedUp();
    await to.storage.putSetting('prefs', { ...DEFAULT_PREFS, wpm: 200 });
    await to.storage.putSetting('types', [typeOf('ty_1', 'Mine'), typeOf('ty_9', 'Other')]);
    await to.storage.putSetting('looks', [lookOf('lk_9', 'Warm')]);

    const restored = await restore(to, blob);
    const settings = await settingsOf(to);
    expect(settings.get('prefs')).toMatchObject({ wpm: 200 });
    // the phone had no graphics settings of its own
    expect(settings.get('graphics')).toMatchObject({ theme: 'glomerulus', network: 'WNN' });
    expect(settings.get('types')).toEqual([typeOf('ty_1', 'Mine'), typeOf('ty_9', 'Other'), typeOf('ty_2', 'Panel')]);
    expect(settings.get('looks')).toEqual([lookOf('lk_9', 'Warm'), lookOf('lk_1', 'Noir', noir)]);
    expect(restored.dropped).toBe(0);
  });

  it('says how many looks it could not keep when the phone is full of them', async () => {
    const { blob, to } = await backedUp();
    const full = Array.from({ length: GRAPHICS_LIMITS.looks }, (_, i) => lookOf(`lk_full${i}`, `Look ${i}`));
    await to.storage.putSetting('looks', full);

    const restored = await restore(to, blob);
    expect((await settingsOf(to)).get('looks')).toEqual(full);
    expect(restored.dropped).toBe(1);
  });

  it('puts nothing in for a backup without any of it, and drops what it cannot read', async () => {
    const o = await open();
    const empties = await restore(o, craft({}));
    expect(empties.extras).toEqual(ZERO);
    expect(empties.dropped).toBe(0);

    const junk = await restore(o, craft('junk'));
    expect(junk.extras).toEqual([]);
    expect(junk.dropped).toBe(1);
  });

  it('adds what is readable in a backup that is partly damaged, and counts the rest as lost', async () => {
    const o = await open();
    const damaged = {
      // two shows that can't be read
      shows: [show, { id: 5 }, 'junk'],
      scripts: 'not a list',
      // one that can't be read and one with no video in the file
      takes: [{ id: 'x' }, take('a')],
      settings: {
        prefs: 5,
        graphics: [],
        // two of the three can't be read
        types: [typeOf('ty_1', 'Interview'), { id: 'ty_2' }, 7],
        looks: [{ id: 'lk_1' }],
      },
    };

    const restored = await restore(o, craft(damaged));
    expect(restored.extras).toEqual([{ label: 'Newsroom shows restored', count: 1 }, ...ZERO.slice(1)]);
    // 2 shows, 1 list of scripts, 2 takes, the prompter settings, the graphics settings, 2 types and 1 look
    expect(restored.dropped).toBe(2 + 1 + 2 + 1 + 1 + 2 + 1);
    const all = await o.storage.loadAll();
    expect(all.shows).toEqual([show]);
    expect(all.takes).toEqual([]);
    expect(all.settings.get('types')).toEqual([typeOf('ty_1', 'Interview')]);
    expect(all.settings.has('prefs')).toBe(false);
    expect(all.settings.has('graphics')).toBe(false);
    expect(all.settings.has('looks')).toBe(false);
  });

  it('is not made to save more than a phone could have made', async () => {
    const o = await open();
    const many = Array.from({ length: 150 }, (_, i) => newShow(`Show ${i}`, i));
    const restored = await restore(o, craft({ shows: many }));
    expect(restored.extras[0].count).toBe(100);
    expect(restored.dropped).toBe(50);
  });

  it('lets a build that has the Newsroom read a backup from one that did not, with nothing left over', async () => {
    const o = await open();
    const sink = new BlobSink();
    await writeBackup(bare(), sink, { files: true, build: 'test' });
    const restored = await restore(o, sink.toBlob());
    expect(restored.extras).toEqual([]);
    expect(restored).toMatchObject({ unsupported: 0, dropped: 0 });
  });
});

const MAGIC = new TextEncoder().encode('RFBACKUP');
const le32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};

/** A backup file made by hand with the Newsroom's section as given, to test what a real backup would never hold. */
function craft(data: unknown): Blob {
  const index = {
    app: 'reelforge',
    format: 1,
    createdAt: 5,
    build: 't',
    files: true,
    settings: {},
    folders: [],
    projects: [],
    media: [],
    clips: [],
    extras: { newsroom: { data, counts: [], files: {} } },
  };
  const json = new TextEncoder().encode(JSON.stringify(index));
  return new Blob([MAGIC, le32(1), json, le32(json.byteLength), MAGIC]);
}
