import { describe, expect, it } from 'vitest';
import { serializeLook } from '../../state/appearance/appearance';
import { LOOK_KEY, THEME_KEY } from '../../state/appearance/theme';
import { APP_WARNING_PREFERENCE_KEY } from '../../state/appWarnings';
import type { ClipFolder, ClipMeta, MediaAsset, Project } from '../../types';
import {
  BACKUP_EXTENSION,
  BackupError,
  BlobSink,
  SETTING_KEYS,
  backupFileName,
  estimateBackup,
  isProject,
  normalizeProjectMakeup,
  openBackup,
  restoreBackup,
  writeBackup,
  type BackupExtra,
  type BackupProblem,
  type BackupStore,
  type ExtraFiles,
  type ExtraGathered,
} from './backup';
import { CLOUD_STORAGE_KEY } from '../cloud/storage/cloudStorage';
import { LIBRARY_SETTINGS_KEY, MICROSOFT_SETTINGS_KEY } from '../cloud/authentication/connectionSettings';
import { normalizeMakeup } from '../magicMirror/magicMirror';
import { AUTO_BACKUP_SETTINGS_KEY } from './autoBackupSettings';
import type { ClipRecord } from '../db';
import { audioItem, imageItem, newProject, textItem, videoItem } from '../editor/defaults';

class FakeStore implements BackupStore {
  settings = new Map<string, string>();
  projects = new Map<string, Project>();
  folders = new Map<string, ClipFolder>();
  media = new Map<string, { asset: MediaAsset; blob: Blob }>();
  clips = new Map<string, ClipRecord>();
  extras?: BackupExtra[];

  async getSetting(key: string) {
    return this.settings.get(key) ?? null;
  }
  async setSetting(key: string, value: string) {
    this.settings.set(key, value);
  }
  async listProjects() {
    return [...this.projects.values()].map((p) => structuredClone(p));
  }
  async getProject(id: string) {
    const p = this.projects.get(id);
    return p && structuredClone(p);
  }
  async saveProject(p: Project) {
    this.projects.set(p.id, structuredClone(p));
  }
  async listFolders() {
    return [...this.folders.values()];
  }
  async putFolder(f: ClipFolder) {
    this.folders.set(f.id, f);
  }
  async hasMedia(id: string) {
    return this.media.has(id);
  }
  async getMedia(id: string) {
    return this.media.get(id);
  }
  async putMedia(asset: MediaAsset, blob: Blob) {
    this.media.set(asset.id, { asset, blob });
  }
  async clipIds() {
    return [...this.clips.keys()];
  }
  async getClip(id: string) {
    return this.clips.get(id);
  }
  async putClip(rec: ClipRecord) {
    this.clips.set(rec.meta.id, rec);
  }
}

const asset = (id: string, kind: MediaAsset['kind'] = 'video'): MediaAsset => ({
  id,
  name: `${id}.${kind === 'video' ? 'mp4' : kind === 'image' ? 'jpg' : 'mp3'}`,
  kind,
  mime: kind === 'video' ? 'video/mp4' : kind === 'image' ? 'image/jpeg' : 'audio/mpeg',
  size: 100,
  duration: kind === 'image' ? 0 : 5,
  width: kind === 'audio' ? 0 : 1080,
  height: kind === 'audio' ? 0 : 1920,
  hasAudio: kind !== 'image',
  canDecodeVideo: true,
  canDecodeAudio: true,
  createdAt: 1,
});

const blobOf = (size: number, seed: number, type: string) => new Blob([new Uint8Array(size).fill(seed)], { type });
const bytesOf = async (b: Blob) => new Uint8Array(await b.arrayBuffer());
const textOf = async (b: Blob) => new TextDecoder().decode(await b.arrayBuffer());

const clipMeta = (id: string, folderId: string | null, kind: ClipMeta['kind'] = 'video'): ClipMeta => ({
  id,
  name: `Clip ${id}`,
  kind,
  mime: kind === 'video' ? 'video/mp4' : 'audio/mpeg',
  fileName: `${id}.${kind === 'video' ? 'mp4' : 'mp3'}`,
  size: 50,
  duration: 8,
  width: kind === 'video' ? 720 : 0,
  height: kind === 'video' ? 1280 : 0,
  folderId,
  source: 'a link',
  start: 0,
  end: 8,
  createdAt: 3,
});

function project(id: string, name: string, updatedAt: number, items: (p: Project) => void): Project {
  const p = newProject(name);
  p.id = id;
  p.createdAt = 10;
  p.updatedAt = updatedAt;
  items(p);
  return p;
}

/** Two projects sharing one video, one unused file, a folder, two clips and some settings. */
function seeded(): FakeStore {
  const s = new FakeStore();
  const m1 = asset('m1');
  const m2 = asset('m2', 'image');
  const m3 = asset('m3', 'audio');
  const m9 = asset('m9');
  s.media.set('m1', { asset: m1, blob: blobOf(300, 1, 'video/mp4') });
  s.media.set('m2', { asset: m2, blob: blobOf(120, 2, 'image/jpeg') });
  s.media.set('m3', { asset: m3, blob: blobOf(80, 3, 'audio/mpeg') });
  s.media.set('m9', { asset: m9, blob: blobOf(500, 9, 'video/mp4') });

  const trip = project('p1', 'Trip', 2000, (p) => {
    p.main.push(videoItem(m1), imageItem(m2));
    p.texts.push(textItem('Hello', 0, 2));
    p.audios.push(audioItem(m3, 0, 'music'));
  });
  const short = project('p2', 'Short', 3000, (p) => p.main.push(videoItem(m1)));
  s.projects.set(trip.id, trip);
  s.projects.set(short.id, short);

  s.folders.set('f1', { id: 'f1', name: 'Reaction clips', createdAt: 4 });
  s.clips.set('c1', { meta: clipMeta('c1', 'f1'), blob: blobOf(200, 4, 'video/mp4'), poster: blobOf(30, 5, 'image/jpeg') });
  s.clips.set('c2', { meta: clipMeta('c2', null, 'audio'), blob: blobOf(60, 6, 'audio/mpeg'), poster: null });

  s.settings.set('rf-theme', 'light');
  s.settings.set('rf-export', '{"quality":"high"}');
  return s;
}

/** A look as the app saves it, with the CSS and page colors that go with it. */
const SAVED_LOOK = serializeLook({ style: 'slate', accent: '#00b2ff', corners: 'round' });

async function backUp(store: BackupStore, files = true) {
  const sink = new BlobSink();
  const summary = await writeBackup(store, sink, { files, build: 'test' });
  return { blob: sink.toBlob(), summary };
}

const MAGIC = new TextEncoder().encode('RFBACKUP');
const le32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};
const baseIndex = { app: 'reelforge', format: 1, createdAt: 5, build: 't', files: true, settings: {}, folders: [], projects: [], media: [], clips: [] };

/** Builds a backup file by hand, to test files that a real backup would never produce. */
function craft(index: unknown, data: Blob[] = [], format = 1): Blob {
  const json = new TextEncoder().encode(typeof index === 'string' ? index : JSON.stringify(index));
  return new Blob([MAGIC, le32(format), ...data, json, le32(json.byteLength), MAGIC]);
}

async function problemOf(source: Blob): Promise<BackupProblem | 'ok'> {
  try {
    await openBackup(source);
    return 'ok';
  } catch (e) {
    if (e instanceof BackupError) return e.problem;
    throw e;
  }
}

describe('writing a backup', () => {
  it('starts and ends with the marker, so a cut-off file is recognised', async () => {
    const { blob } = await backUp(seeded());
    expect(await textOf(blob.slice(0, 8))).toBe('RFBACKUP');
    expect(await textOf(blob.slice(blob.size - 8))).toBe('RFBACKUP');
  });

  it('copies the files that projects use plus the clip library, and leaves unused files out', async () => {
    const { summary } = await backUp(seeded());
    expect(summary).toMatchObject({ projects: 2, folders: 1, media: 3, clips: 2, missing: 0, files: true });
  });

  it('keeps every current saved clip and its latest edits in a full backup', async () => {
    const s = seeded();
    s.clips.get('c1')!.meta.name = 'My current edited clip';
    s.clips.get('c1')!.meta.folderId = 'f1';

    const opened = await openBackup((await backUp(s)).blob);

    expect(opened.index.clips.map(({ meta }) => [meta.id, meta.name, meta.folderId])).toEqual([
      ['c1', 'My current edited clip', 'f1'],
      ['c2', 'Clip c2', null],
    ]);
    const dst = new FakeStore();
    await restoreBackup(opened, dst);
    expect(dst.clips.get('c1')!.meta.name).toBe('My current edited clip');
    expect(await bytesOf(dst.clips.get('c1')!.blob)).toEqual(await bytesOf(s.clips.get('c1')!.blob));
  });

  it('can leave the videos and photos out', async () => {
    const full = await backUp(seeded());
    const slim = await backUp(seeded(), false);
    expect(slim.summary).toMatchObject({ projects: 2, folders: 1, media: 0, clips: 0, files: false });
    // m1 + m2 + m3, then the two clips and the poster
    const fileBytes = 300 + 120 + 80 + 200 + 30 + 60;
    expect(full.blob.size - slim.blob.size).toBeGreaterThanOrEqual(fileBytes);
    const opened = await openBackup(slim.blob);
    expect(opened.index.files).toBe(false);
    expect(opened.index.media).toEqual([]);
    expect(opened.index.clips).toEqual([]);
  });

  it('keeps a saved clip’s background removal choice', async () => {
    const s = seeded();
    const removal = { mode: 'subject' as const, color: '#00ff00', similarity: 0.4, smoothness: 0.08, feather: 0.2 };
    s.clips.get('c1')!.meta.backgroundRemoval = removal;
    const opened = await openBackup((await backUp(s)).blob);
    expect(opened.index.clips.find((clip) => clip.meta.id === 'c1')?.meta.backgroundRemoval).toEqual(removal);
  });

  it('counts files a project uses that are no longer on the phone', async () => {
    const s = seeded();
    s.media.delete('m3');
    const { summary } = await backUp(s);
    expect(summary).toMatchObject({ media: 2, missing: 1 });
  });

  it('only backs up the settings it knows about', async () => {
    const s = seeded();
    s.settings.set('rf-install-hint', '1');
    s.settings.set('something-else', 'x');
    s.settings.set(AUTO_BACKUP_SETTINGS_KEY, '{"version":1,"enabled":true,"intervalDays":7,"destination":"cloud"}');
    s.settings.set(CLOUD_STORAGE_KEY, 'sensitive-sas-url');
    s.settings.set('rf-microsoft-storage-settings', '{"tenantId":"tenant","clientId":"client","containerUrl":"https://example.com/container"}');
    const opened = await openBackup((await backUp(s)).blob);
    expect(Object.keys(opened.index.settings).sort()).toEqual(['rf-export', 'rf-theme']);
  });

  it('carries only safe public connection setup across installs and drops tokens or untrusted fields', async () => {
    const s = seeded();
    const microsoft = {
      tenantId: '11111111-1111-4111-8111-111111111111',
      clientId: '22222222-2222-4222-8222-222222222222',
      containerUrl: 'https://old.blob.core.windows.net/backups',
      staySignedIn: true,
    };
    const library = {
      tenantId: microsoft.tenantId, clientId: microsoft.clientId, serviceAddress: 'https://library.example.test/',
      staySignedIn: false,
    };
    s.settings.set(MICROSOFT_SETTINGS_KEY, JSON.stringify({ ...microsoft, accessToken: 'secret', refreshToken: 'secret' }));
    s.settings.set(LIBRARY_SETTINGS_KEY, JSON.stringify({ ...library, token: 'secret' }));
    s.settings.set('rf-shared-library-trust-v1', JSON.stringify(library));
    s.settings.set(CLOUD_STORAGE_KEY, 'sensitive-sas-url');
    const opened = await openBackup((await backUp(s)).blob);
    expect(JSON.parse(opened.index.settings[MICROSOFT_SETTINGS_KEY])).toEqual(microsoft);
    expect(JSON.parse(opened.index.settings[LIBRARY_SETTINGS_KEY])).toEqual(library);
    expect(JSON.stringify(opened.index.settings)).not.toContain('secret');
    expect(opened.index.settings['rf-shared-library-trust-v1']).toBeUndefined();
    expect(opened.index.settings[CLOUD_STORAGE_KEY]).toBeUndefined();

    const dst = new FakeStore();
    await restoreBackup(opened, dst);
    expect(JSON.parse(dst.settings.get(MICROSOFT_SETTINGS_KEY)!)).toEqual(microsoft);
    expect(JSON.parse(dst.settings.get(LIBRARY_SETTINGS_KEY)!)).toEqual(library);
  });

  it('recognizes the rebrand marker and only exposes a legacy SAS when explicitly present', async () => {
    const sas = { url: 'https://old.blob.core.windows.net/backups?sp=rcw&sr=c&se=2099-01-01&sig=old', remembered: true, connectedAt: 42 };
    const opened = await openBackup(craft({ ...baseIndex, app: 'Reelly?', legacySas: sas }));
    expect(opened.index.app).toBe('reelforge');
    expect(opened.legacySas).toEqual(sas);
    const dst = new FakeStore();
    await restoreBackup(opened, dst);
    expect(dst.settings.has(CLOUD_STORAGE_KEY)).toBe(false);
    const ordinary = await openBackup((await backUp(dst)).blob);
    expect(ordinary.legacySas).toBeUndefined();
    expect((await openBackup(craft({ ...baseIndex, legacySas: { ...sas, url: 'https://evil.test/backups?sig=x' } }))).legacySas).toBeUndefined();
  });

  it('includes the theme setting', () => {
    expect(SETTING_KEYS).toContain(THEME_KEY);
  });

  it('includes the look setting', () => {
    expect(SETTING_KEYS).toContain(LOOK_KEY);
  });

  it('includes the app warning preference', () => {
    expect(SETTING_KEYS).toContain(APP_WARNING_PREFERENCE_KEY);
  });

  it('backs up a saved look exactly as it is stored', async () => {
    const s = seeded();
    s.settings.set(LOOK_KEY, SAVED_LOOK);
    const opened = await openBackup((await backUp(s)).blob);
    expect(opened.index.settings[LOOK_KEY]).toBe(SAVED_LOOK);
  });

  it('reports progress that never goes backwards and ends at 1', async () => {
    const seen: number[] = [];
    const labels = new Set<string>();
    await writeBackup(seeded(), new BlobSink(), {
      files: true,
      onProgress: (p, label) => {
        seen.push(p);
        labels.add(label);
      },
    });
    expect(seen[0]).toBe(0);
    expect(seen.at(-1)).toBe(1);
    seen.forEach((p, i) => i > 0 && expect(p).toBeGreaterThanOrEqual(seen[i - 1]));
    expect(seen.every((p) => p >= 0 && p <= 1)).toBe(true);
    expect(labels.has('Copying videos and photos…')).toBe(true);
    expect(labels.has('Copying clips…')).toBe(true);
  });

  it('stops when cancelled, before and during the copy', async () => {
    const early = new AbortController();
    early.abort();
    await expect(writeBackup(seeded(), new BlobSink(), { files: true, signal: early.signal })).rejects.toMatchObject({ name: 'AbortError' });

    const ctl = new AbortController();
    const sink = new BlobSink();
    let writes = 0;
    const write = sink.write.bind(sink);
    sink.write = async (part, onBytes) => {
      await write(part, onBytes);
      if (++writes === 4) ctl.abort();
    };
    await expect(writeBackup(seeded(), sink, { files: true, signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('names backups by date and time', () => {
    const at = new Date(2026, 6, 4, 9, 5);
    expect(backupFileName(true, at)).toBe('ReelForge-backup-2026-07-04-0905.rfbackup');
    expect(backupFileName(false, at)).toBe('ReelForge-backup-2026-07-04-0905-projects-only.rfbackup');
    expect(BACKUP_EXTENSION).toBe('.rfbackup');
  });
});

describe('estimating a backup', () => {
  it('counts what a backup would hold, and agrees with the backup that is then written', async () => {
    const s = seeded();
    const est = await estimateBackup(s, true);
    const { summary, blob } = await backUp(s);
    expect(est).toEqual({ projects: 2, media: 3, clips: 2, extras: [], missing: 0, bytes: 300 + 120 + 80 + 200 + 30 + 60 });
    expect(est).toMatchObject({ projects: summary.projects, media: summary.media, clips: summary.clips, missing: summary.missing });
    // the projects and settings come on top of the files
    expect(blob.size).toBeGreaterThan(est.bytes);
  });

  it('counts no files when they are left out', async () => {
    expect(await estimateBackup(seeded(), false)).toEqual({ projects: 2, media: 0, clips: 0, extras: [], missing: 0, bytes: 0 });
  });

  it('counts files a project uses that are gone, and writes nothing', async () => {
    const s = seeded();
    s.media.delete('m3');
    expect(await estimateBackup(s, true)).toMatchObject({ media: 2, missing: 1 });
    expect(await estimateBackup(new FakeStore(), true)).toEqual({ projects: 0, media: 0, clips: 0, extras: [], missing: 0, bytes: 0 });
  });

  it('stops when cancelled', async () => {
    const ctl = new AbortController();
    ctl.abort();
    await expect(estimateBackup(seeded(), true, ctl.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('restoring a backup', () => {
  it('normalizes legacy makeup while validating a restored project', () => {
    const legacy = {
      lips: { color: '#aa2244', amount: 0.7 },
      blush: { color: '#ee7788', amount: 0.4 },
      eyeshadow: { color: '#7755aa', amount: 0.3 },
    };
    const image = Object.assign(imageItem(asset('photo', 'image')), { futureTracking: { enabled: true } });
    image.makeup = legacy as NonNullable<typeof image.makeup>;
    const restored = Object.assign(project('legacy', 'Legacy makeup', 1, (p) => p.main.push(image)), {
      futureCanvas: { depth: 32 },
    });

    expect(isProject(restored)).toBe(true);
    expect(image.makeup).toMatchObject(legacy);
    expect(image.makeup).not.toHaveProperty('foundation');
    const migrated = normalizeProjectMakeup(restored);
    expect(migrated.main[0]).toHaveProperty('makeup.foundation.amount', 0);
    expect(migrated.main[0]).toMatchObject({ futureTracking: { enabled: true } });
    expect(migrated).toMatchObject({ futureCanvas: { depth: 32 } });
    expect(image.makeup).not.toHaveProperty('foundation');
  });

  it('preserves unknown nested makeup fields through backup restore and re-export', async () => {
    const legacy = {
      lips: { color: '#aa2244', amount: 0.7 },
      blush: { color: '#ee7788', amount: 0.4, futurePigment: { blend: 'soft' } },
      eyeshadow: { color: '#7755aa', amount: 0.3 },
      futurePalette: { version: 2 },
    };
    const faceLook = {
      kind: 'face-look',
      version: 1,
      futureRoot: { detail: 'keep' },
      makeup: {
        blush: { on: true, color: '#abc', opacity: 2, futureBrush: { grain: 0.4 } },
        futureFeature: { on: true, futureSetting: 'keep' },
        futureScalar: 7,
        futureNull: null,
      },
      touchUp: {
        smoothing: { on: true, amount: 0.4, futureTexture: 'keep' },
        futureScalar: false,
        futureNull: null,
      },
    };
    const legacyImage = imageItem(asset('legacy-photo', 'image'));
    legacyImage.makeup = legacy as unknown as NonNullable<typeof legacyImage.makeup>;
    const faceLookImage = imageItem(asset('look-photo', 'image'));
    faceLookImage.makeup = faceLook as unknown as NonNullable<typeof faceLookImage.makeup>;
    const source = project('future-makeup', 'Future makeup', 1, (p) => p.main.push(legacyImage, faceLookImage));

    const src = new FakeStore();
    src.projects.set(source.id, source);
    const opened = await openBackup((await backUp(src, false)).blob);
    const dst = new FakeStore();
    await restoreBackup(opened, dst);
    const reopened = await openBackup((await backUp(dst, false)).blob);
    const next = new FakeStore();
    await restoreBackup(reopened, next);
    const roundTripped = next.projects.get(source.id)!;

    const [legacyItem, faceLookItem] = roundTripped.main;
    if (legacyItem?.type !== 'image' || faceLookItem?.type !== 'image') throw new Error('Expected image items');
    expect(legacyItem.makeup).toMatchObject({
      futurePalette: { version: 2 },
      blush: { futurePigment: { blend: 'soft' } },
    });
    expect(faceLookItem.makeup).toMatchObject({
      futureRoot: { detail: 'keep' },
      makeup: {
        blush: { color: '#AABBCC', opacity: 1, futureBrush: { grain: 0.4 } },
        futureFeature: { futureSetting: 'keep' },
        futureScalar: 7,
        futureNull: null,
      },
      touchUp: {
        smoothing: { futureTexture: 'keep' },
        futureScalar: false,
        futureNull: null,
      },
    });
    const runtimeLook = normalizeMakeup(faceLook);
    expect(runtimeLook).not.toHaveProperty('futureRoot');
    expect(runtimeLook).not.toHaveProperty('makeup.futureScalar');
    expect(runtimeLook).not.toHaveProperty('makeup.futureNull');
    expect(runtimeLook).not.toHaveProperty('touchUp.futureScalar');
    expect(runtimeLook).not.toHaveProperty('touchUp.futureNull');
  });

  it('brings back projects, files, clips, folders and settings on an empty phone', async () => {
    const src = seeded();
    const opened = await openBackup((await backUp(src)).blob);
    expect(opened.dropped).toBe(0);

    const dst = new FakeStore();
    const sum = await restoreBackup(opened, dst);

    expect(sum).toMatchObject({
      projects: { added: 2, updated: 0, kept: 0 },
      media: { added: 3, kept: 0 },
      clips: { added: 2, kept: 0 },
      folders: 1,
      settings: 2,
      incomplete: 0,
      dropped: 0,
    });
    expect(dst.projects.get('p1')).toEqual(src.projects.get('p1'));
    expect(dst.projects.get('p2')).toEqual(src.projects.get('p2'));
    expect(dst.folders.get('f1')).toEqual({ ...src.folders.get('f1'), scope: 'video' });
    expect(dst.settings.get('rf-theme')).toBe('light');
    expect(dst.settings.get('rf-export')).toBe('{"quality":"high"}');

    expect([...dst.media.keys()].sort()).toEqual(['m1', 'm2', 'm3']);
    for (const id of ['m1', 'm2', 'm3']) {
      const got = dst.media.get(id)!;
      const want = src.media.get(id)!;
      expect(got.asset).toEqual(want.asset);
      expect(got.blob.type).toBe(want.blob.type);
      expect(await bytesOf(got.blob)).toEqual(await bytesOf(want.blob));
    }

    const c1 = dst.clips.get('c1')!;
    const w1 = src.clips.get('c1')!;
    expect(c1.meta).toEqual(w1.meta);
    expect(await bytesOf(c1.blob)).toEqual(await bytesOf(w1.blob));
    expect(await bytesOf(c1.poster!)).toEqual(await bytesOf(w1.poster!));
    expect(c1.poster!.type).toBe('image/jpeg');
    expect(dst.clips.get('c2')!.poster).toBeNull();
  });

  it('restores projects without their files from a projects-only backup and says so', async () => {
    const opened = await openBackup((await backUp(seeded(), false)).blob);
    const dst = new FakeStore();
    const sum = await restoreBackup(opened, dst);
    expect(sum.projects.added).toBe(2);
    expect(sum.incomplete).toBe(2);
    expect(dst.media.size).toBe(0);
    expect(dst.clips.size).toBe(0);
    expect(dst.folders.size).toBe(1);
  });

  it('does not count a project as incomplete when its files are already on the phone', async () => {
    const src = seeded();
    const opened = await openBackup((await backUp(src, false)).blob);
    const dst = new FakeStore();
    for (const [id, rec] of src.media) dst.media.set(id, rec);
    const sum = await restoreBackup(opened, dst);
    expect(sum.projects.added).toBe(2);
    expect(sum.incomplete).toBe(0);
  });

  it('can be run again without changing anything or duplicating anything', async () => {
    const opened = await openBackup((await backUp(seeded())).blob);
    const dst = new FakeStore();
    await restoreBackup(opened, dst);
    const again = await restoreBackup(opened, dst);
    expect(again).toMatchObject({
      projects: { added: 0, updated: 0, kept: 2 },
      media: { added: 0, kept: 3 },
      clips: { added: 0, kept: 2 },
      folders: 0,
      settings: 0,
    });
    expect(dst.projects.size).toBe(2);
    expect(dst.media.size).toBe(3);
    expect(dst.clips.size).toBe(2);
  });

  it('leaves what is already on the phone alone', async () => {
    const src = seeded();
    const opened = await openBackup((await backUp(src)).blob);

    const dst = new FakeStore();
    const mine = blobOf(10, 7, 'video/mp4');
    dst.media.set('m1', { asset: asset('m1'), blob: mine });
    dst.folders.set('f1', { id: 'f1', name: 'Renamed here', createdAt: 99 });
    dst.clips.set('c1', { meta: { ...clipMeta('c1', null), name: 'Edited here' }, blob: blobOf(5, 8, 'video/mp4'), poster: null });
    dst.settings.set('rf-theme', 'dark');

    const sum = await restoreBackup(opened, dst);

    expect(dst.media.get('m1')!.blob).toBe(mine);
    expect(dst.folders.get('f1')!.name).toBe('Renamed here');
    expect(dst.clips.get('c1')!.meta.name).toBe('Edited here');
    expect(dst.settings.get('rf-theme')).toBe('dark');
    expect(sum.media).toEqual({ added: 2, kept: 1 });
    expect(sum.clips).toEqual({ added: 1, kept: 1 });
    expect(sum.folders).toBe(0);
    expect(sum.settings).toBe(1);
  });

  it('brings back a saved look exactly, and counts it with the other settings', async () => {
    const src = seeded();
    src.settings.set(LOOK_KEY, SAVED_LOOK);
    const opened = await openBackup((await backUp(src)).blob);

    const dst = new FakeStore();
    const sum = await restoreBackup(opened, dst);

    expect(dst.settings.get(LOOK_KEY)).toBe(SAVED_LOOK);
    expect(sum.settings).toBe(3);
  });

  it('leaves a look that is already on the phone alone', async () => {
    const src = seeded();
    src.settings.set(LOOK_KEY, SAVED_LOOK);
    const opened = await openBackup((await backUp(src)).blob);
    expect(opened.index.settings[LOOK_KEY]).toBe(SAVED_LOOK);

    const dst = new FakeStore();
    const mine = serializeLook({ style: 'warm', accent: '#33c98a', corners: 'sharp' });
    dst.settings.set(LOOK_KEY, mine);
    const sum = await restoreBackup(opened, dst);

    expect(dst.settings.get(LOOK_KEY)).toBe(mine);
    // the mode and the export options still come over
    expect(sum.settings).toBe(2);
  });

  it('restores a backup made before looks were saved without adding one', async () => {
    const opened = await openBackup(craft({ ...baseIndex, settings: { 'rf-theme': 'light' } }));
    const dst = new FakeStore();
    const sum = await restoreBackup(opened, dst);
    expect(sum.settings).toBe(1);
    expect(dst.settings.has(LOOK_KEY)).toBe(false);
  });

  it('keeps a project that is newer on the phone, and replaces one that is older', async () => {
    const src = seeded();
    const opened = await openBackup((await backUp(src)).blob);

    const dst = new FakeStore();
    for (const [id, rec] of src.media) dst.media.set(id, rec);
    const p1 = structuredClone(src.projects.get('p1')!);
    p1.name = 'Edited on the phone';
    p1.updatedAt = 9000;
    const p2 = structuredClone(src.projects.get('p2')!);
    p2.name = 'Old copy';
    p2.updatedAt = 1;
    dst.projects.set('p1', p1);
    dst.projects.set('p2', p2);

    const sum = await restoreBackup(opened, dst);

    expect(dst.projects.get('p1')!.name).toBe('Edited on the phone');
    expect(dst.projects.get('p2')!.name).toBe('Short');
    expect(sum.projects).toEqual({ added: 0, updated: 1, kept: 1 });
  });

  it('does not swap in a newer project that would lose its files', async () => {
    const src = seeded();
    const opened = await openBackup((await backUp(src, false)).blob);

    const dst = new FakeStore();
    const old = structuredClone(src.projects.get('p2')!);
    old.name = 'Old copy';
    old.updatedAt = 1;
    dst.projects.set('p2', old);

    const sum = await restoreBackup(opened, dst);
    expect(dst.projects.get('p2')!.name).toBe('Old copy');
    expect(sum.projects).toEqual({ added: 1, updated: 0, kept: 1 });
  });

  it('files a clip at the top level when its folder is gone', async () => {
    const index = {
      ...baseIndex,
      clips: [{ meta: clipMeta('c1', 'gone'), file: { offset: 12, size: 5, type: 'video/mp4' }, poster: null }],
    };
    const opened = await openBackup(craft(index, [new Blob(['hello'])]));
    const dst = new FakeStore();
    await restoreBackup(opened, dst);
    expect(dst.clips.get('c1')!.meta.folderId).toBeNull();
    expect(await textOf(dst.clips.get('c1')!.blob)).toBe('hello');
  });

  it('files a project at the top level when its folder is gone', async () => {
    const p = project('p1', 'Trip', 1, () => undefined);
    p.folderId = 'gone';
    const opened = await openBackup(craft({ ...baseIndex, projects: [p] }));
    const dst = new FakeStore();
    await restoreBackup(opened, dst);
    expect(dst.projects.get('p1')!.folderId).toBeNull();
  });

  it('restores GIF and image library assets', async () => {
    const index = {
      ...baseIndex,
      clips: [
        { meta: clipMeta('gif', null, 'gif'), file: { offset: 12, size: 5, type: 'image/gif' }, poster: null },
        { meta: clipMeta('image', null, 'image'), file: { offset: 17, size: 5, type: 'image/jpeg' }, poster: null },
      ],
    };
    const opened = await openBackup(craft(index, [new Blob(['hello']), new Blob(['world'])]));
    const dst = new FakeStore();
    await restoreBackup(opened, dst);
    expect(dst.clips.get('gif')!.meta.kind).toBe('gif');
    expect(dst.clips.get('image')!.meta.kind).toBe('image');
  });

  it('restores legacy projects without a folder field', async () => {
    const p = structuredClone(project('p1', 'Legacy', 1, () => undefined)) as Project & { folderId?: string | null };
    delete p.folderId;
    const opened = await openBackup(craft({ ...baseIndex, projects: [p] }));
    expect(opened.index.projects).toHaveLength(1);
    await restoreBackup(opened, new FakeStore());
  });

  it.each(['reelforge', 'Reelly?'])('recovers edited library clips from the old %s app', async (app) => {
    const legacy = structuredClone(clipMeta('old-clip', 'folder')) as Omit<ClipMeta, 'folderId'> & { folderId?: string | null };
    delete legacy.folderId;
    legacy.name = 'My edited clip';
    const index = {
      ...baseIndex,
      app,
      clips: [{ meta: legacy, file: { offset: 12, size: 4, type: 'video/mp4' }, poster: null }],
    };
    const opened = await openBackup(craft(index, [new Blob(['clip'], { type: 'video/mp4' })]));
    expect(opened.index.clips[0]!.meta).toMatchObject({
      id: 'old-clip',
      name: 'My edited clip',
      folderId: null,
    });

    const dst = new FakeStore();
    const summary = await restoreBackup(opened, dst);
    expect(summary.clips).toEqual({ added: 1, kept: 0 });
    expect(dst.clips.get('old-clip')!.meta).toMatchObject({
      name: 'My edited clip',
      folderId: null,
    });
    expect(await textOf(dst.clips.get('old-clip')!.blob)).toBe('clip');
  });

  it('restores known clips from a backup that also contains a future clip kind', async () => {
    const known = clipMeta('known', null);
    const future = { ...clipMeta('future', null), kind: 'hologram' };
    const opened = await openBackup(craft({
      ...baseIndex,
      clips: [
        { meta: known, file: { offset: 12, size: 5, type: 'video/mp4' }, poster: null },
        { meta: future, file: { offset: 17, size: 4, type: 'video/hologram' }, poster: null },
      ],
    }, [new Blob(['known']), new Blob(['next'])]));

    expect(opened.index.clips.map(({ meta }) => meta.id)).toEqual(['known']);
    expect(opened.dropped).toBe(1);
    const dst = new FakeStore();
    await restoreBackup(opened, dst);
    expect(await textOf(dst.clips.get('known')!.blob)).toBe('known');
  });

  it('reports progress that never goes backwards and ends at 1', async () => {
    const opened = await openBackup((await backUp(seeded())).blob);
    const seen: number[] = [];
    await restoreBackup(opened, new FakeStore(), { onProgress: (p) => seen.push(p) });
    expect(seen[0]).toBe(0);
    expect(seen.at(-1)).toBe(1);
    seen.forEach((p, i) => i > 0 && expect(p).toBeGreaterThanOrEqual(seen[i - 1]));
  });

  it('stops when cancelled and can be picked up again', async () => {
    const opened = await openBackup((await backUp(seeded())).blob);
    const dst = new FakeStore();
    const ctl = new AbortController();
    const put = dst.putMedia.bind(dst);
    dst.putMedia = async (a, b) => {
      await put(a, b);
      ctl.abort();
    };
    await expect(restoreBackup(opened, dst, { signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    // Projects come last, so nothing was left pointing at files that never arrived.
    expect(dst.projects.size).toBe(0);
    expect(dst.media.size).toBe(1);

    const sum = await restoreBackup(opened, dst);
    expect(sum.media).toEqual({ added: 2, kept: 1 });
    expect(dst.projects.size).toBe(2);
    expect(dst.media.size).toBe(3);
  });
});

describe('opening a file that is not a usable backup', () => {
  it('rejects other files', async () => {
    expect(await problemOf(new Blob(['this is just a text file, not a Reelly? backup at all']))).toBe('not-backup');
    expect(await problemOf(new Blob([]))).toBe('not-backup');
    expect(await problemOf(blobOf(4096, 0, 'video/mp4'))).toBe('not-backup');
  });

  it('rejects a backup that stopped part-way', async () => {
    const { blob } = await backUp(seeded());
    expect(await problemOf(blob.slice(0, blob.size - 5))).toBe('incomplete');
    expect(await problemOf(blob.slice(0, Math.floor(blob.size / 2)))).toBe('incomplete');
    expect(await problemOf(new Blob([MAGIC, le32(1), new Uint8Array(200)]))).toBe('incomplete');
  });

  it('asks for an update when the backup comes from a newer app', async () => {
    const { blob } = await backUp(seeded());
    const newer = new Blob([blob.slice(0, 8), le32(2), blob.slice(12)]);
    expect(await problemOf(newer)).toBe('newer');
    expect(await problemOf(craft({ ...baseIndex, format: 2 }))).toBe('newer');
  });

  it('rejects an index that cannot be right', async () => {
    const { blob } = await backUp(seeded());
    expect(await problemOf(new Blob([blob.slice(0, blob.size - 12), le32(0), MAGIC]))).toBe('damaged');
    expect(await problemOf(new Blob([blob.slice(0, blob.size - 12), le32(0xffffffff), MAGIC]))).toBe('damaged');
    expect(await problemOf(new Blob([blob.slice(0, blob.size - 12), le32(blob.size), MAGIC]))).toBe('damaged');
    expect(await problemOf(craft('{ not json'))).toBe('damaged');
    expect(await problemOf(craft([]))).toBe('damaged');
    expect(await problemOf(craft({ ...baseIndex, app: 'other' }))).toBe('damaged');
    expect(await problemOf(craft({ ...baseIndex, files: 'yes' }))).toBe('damaged');
  });

  it('accepts an empty backup', async () => {
    const opened = await openBackup(craft(baseIndex));
    expect(opened.dropped).toBe(0);
    expect(opened.index.projects).toEqual([]);
  });

  it('accepts additive fields in a format-1 backup and preserves them on known records', async () => {
    const futureAsset = { ...asset('future-media'), futureCodec: 'video/example' };
    const futureItem = { ...videoItem(futureAsset), futureEffect: { strength: 0.5 } };
    const futureProject = Object.assign(project('future-project', 'Future', 9, (p) => p.main.push(futureItem)), {
      futureCanvas: { depth: 32 },
    });
    const futureFolder = { id: 'future-folder', name: 'Future folder', createdAt: 4, futureSort: 'custom' };
    const futureClip = {
      ...clipMeta('future-clip', 'future-folder'),
      futureLabel: 'camera-original',
    };
    const index = {
      ...baseIndex,
      futureAppHint: { catalog: 2 },
      settings: {
        'rf-theme': 'light',
        [AUTO_BACKUP_SETTINGS_KEY]: '{"version":2,"enabled":true}',
        'rf-future-setting': 'leave-local',
      },
      folders: [futureFolder],
      projects: [futureProject],
      media: [{ asset: futureAsset, file: { offset: 12, size: 5, type: 'video/mp4' }, futureChecksum: 'ignored' }],
      clips: [{ meta: futureClip, file: { offset: 17, size: 4, type: 'video/mp4' }, poster: null, futureTrim: true }],
      extras: { future: { data: { value: 1 }, counts: [{ label: 'Future things', count: 1 }], files: {}, futureVersion: 2 } },
    };

    const opened = await openBackup(craft(index, [new Blob(['video']), new Blob(['clip'])]));

    expect(opened.dropped).toBe(0);
    expect(opened.index.projects[0]).toEqual(futureProject);
    expect(opened.index.media[0].asset).toEqual(futureAsset);
    expect(opened.index.clips[0].meta).toEqual(futureClip);
    expect(opened.index.folders[0]).toEqual(futureFolder);
    expect(opened.index.extras?.future?.data).toEqual({ value: 1 });
    expect(opened.index.settings).toEqual({ 'rf-theme': 'light' });

    const dst = new FakeStore();
    dst.settings.set('rf-theme', 'dark');
    const summary = await restoreBackup(opened, dst);

    expect(dst.projects.get('future-project')).toEqual(futureProject);
    expect(dst.media.get('future-media')?.asset).toEqual(futureAsset);
    expect(dst.clips.get('future-clip')?.meta).toEqual(futureClip);
    expect(dst.folders.get('future-folder')).toEqual({ ...futureFolder, scope: 'video' });
    expect(dst.settings.get('rf-theme')).toBe('dark');
    expect(dst.settings.has(AUTO_BACKUP_SETTINGS_KEY)).toBe(false);
    expect(dst.settings.has('rf-future-setting')).toBe(false);
    expect(summary).toMatchObject({ unsupported: 1, dropped: 0, settings: 0 });
  });

  it('rejects indexes that do not agree with the binary format or omit required format-1 collections', async () => {
    const damagedIndexes = [
      { ...baseIndex, format: undefined },
      { ...baseIndex, format: '1' },
      { ...baseIndex, format: 0 },
      { ...baseIndex, settings: null },
      { ...baseIndex, folders: null },
      { ...baseIndex, projects: {} },
      { ...baseIndex, media: 'none' },
      { ...baseIndex, clips: false },
    ];

    for (const index of damagedIndexes) expect(await problemOf(craft(index))).toBe('damaged');
  });

  it('skips entries that are damaged and counts them', async () => {
    const good = asset('ok');
    const data = new Blob(['0123456789']);
    const index = {
      ...baseIndex,
      media: [
        { asset: good, file: { offset: 12, size: 10, type: 'video/mp4' } },
        // runs past the end of the file data
        { asset: asset('long'), file: { offset: 12, size: 11, type: 'video/mp4' } },
        // points into the header
        { asset: asset('head'), file: { offset: 0, size: 5, type: 'video/mp4' } },
        { asset: asset('frac'), file: { offset: 12.5, size: 2, type: 'video/mp4' } },
        { asset: asset('neg'), file: { offset: 12, size: -1, type: 'video/mp4' } },
        { asset: { id: 'x' }, file: { offset: 12, size: 1, type: 'video/mp4' } },
        { asset: asset('nofile') },
        'junk',
      ],
      folders: [{ id: 'f', name: 'ok', createdAt: 1 }, { id: '', name: 'no id', createdAt: 1 }, 7],
    };
    const opened = await openBackup(craft(index, [data]));
    expect(opened.index.media.map((m) => m.asset.id)).toEqual(['ok']);
    expect(opened.index.folders.map((f) => f.id)).toEqual(['f']);
    expect(opened.dropped).toBe(7 + 2);
  });

  it('skips projects that the app could not open', async () => {
    const ok = project('ok', 'Fine', 5, (p) => p.main.push(videoItem(asset('m1'))));
    const wrongAspect = { ...structuredClone(ok), id: 'a', aspect: '99:1' };
    const wrongVersion = { ...structuredClone(ok), id: 'v', version: 2 };
    const noTrack = (() => {
      const p: Record<string, unknown> = { ...structuredClone(ok), id: 't' };
      delete p.audios;
      return p;
    })();
    const badItem = { ...structuredClone(ok), id: 'i', main: [{ id: 'x', type: 'video', start: 0, duration: 1 }] };
    const unknownItem = { ...structuredClone(ok), id: 'u', main: [{ id: 'x', type: 'hologram', start: 0, duration: 1 }] };
    const opened = await openBackup(craft({ ...baseIndex, projects: [ok, wrongAspect, wrongVersion, noTrack, badItem, unknownItem, null] }));
    expect(opened.index.projects.map((p) => p.id)).toEqual(['ok']);
    expect(opened.dropped).toBe(6);
  });

  it('only accepts known settings with text values', async () => {
    const settings = { 'rf-theme': 'light', 'rf-export': 42, 'rf-install-hint': '1', evil: 'x', __proto__: 'y' };
    const opened = await openBackup(craft({ ...baseIndex, settings }));
    expect(opened.index.settings).toEqual({ 'rf-theme': 'light' });
    expect(opened.index.projects).toEqual([]);
    expect(opened.dropped).toBe(1);
  });

  it('drops a look that is not text', async () => {
    const looks = [{ v: 1, style: 'slate', accent: '#00b2ff', corners: 'round' }, 42, null, ['slate']];
    for (const look of looks) {
      const opened = await openBackup(craft({ ...baseIndex, settings: { 'rf-theme': 'light', [LOOK_KEY]: look } }));
      expect(opened.index.settings).toEqual({ 'rf-theme': 'light' });
      expect(opened.dropped).toBe(1);
    }
  });
});

/** A feature that keeps notes and a file for some of them, the way the Newsroom keeps shows and takes. */
class NotesFeature implements BackupExtra {
  readonly label = 'Notes';
  notes: Map<string, string>;
  files: Map<string, Blob>;
  restores = 0;
  id: string;

  constructor(notes: Record<string, string> = {}, files: Record<string, Blob> = {}, id = 'notes') {
    this.notes = new Map(Object.entries(notes));
    this.files = new Map(Object.entries(files));
    this.id = id;
  }

  async gather(withFiles: boolean, check: () => void): Promise<ExtraGathered> {
    check();
    return {
      data: Object.fromEntries(this.notes),
      counts: [{ label: 'Notes', count: this.notes.size }],
      files: withFiles ? [...this.files].map(([id, blob]) => ({ id, size: blob.size })) : [],
    };
  }

  async file(id: string): Promise<Blob | undefined> {
    return this.files.get(id);
  }

  async restore(data: unknown, theirs: ExtraFiles, run: { check(): void; step(bytes: number): void }) {
    this.restores++;
    let added = 0;
    let dropped = 0;
    for (const [id, text] of Object.entries(data as Record<string, unknown>)) {
      run.check();
      if (typeof text !== 'string') {
        dropped++;
        continue;
      }
      if (this.notes.has(id)) continue;
      this.notes.set(id, text);
      const file = theirs.open(id);
      if (file) {
        this.files.set(id, file);
        run.step(file.size);
      }
      added++;
    }
    return { counts: [{ label: 'Notes', count: added }], dropped };
  }
}

/** A store that has a notes feature, and by default the projects and files of `seeded` to go with it. */
function withNotes(feature: BackupExtra, base: FakeStore = seeded()): FakeStore {
  base.extras = [feature];
  return base;
}

describe('a feature that keeps its own data', () => {
  const two = () => new NotesFeature({ n1: 'first', n2: 'second' }, { n1: blobOf(40, 7, 'video/webm') });
  const notesOf = (store: FakeStore) => store.extras![0] as NotesFeature;

  it('has its notes, counts and files written beside the projects, and the files read back', async () => {
    const { blob, summary } = await backUp(withNotes(two()));
    expect(summary.extras).toEqual([{ label: 'Notes', count: 2 }]);
    const { index, source } = await openBackup(blob);
    const section = index.extras?.notes;
    expect(section?.data).toEqual({ n1: 'first', n2: 'second' });
    expect(section?.counts).toEqual([{ label: 'Notes', count: 2 }]);
    expect(Object.keys(section?.files ?? {})).toEqual(['n1']);
    const ref = section!.files.n1;
    expect(ref.type).toBe('video/webm');
    expect(await bytesOf(source.slice(ref.offset, ref.offset + ref.size))).toEqual(new Uint8Array(40).fill(7));
  });

  it('keeps a prototype-named file through backup and restore', async () => {
    const feature = two();
    feature.notes.set('__proto__', 'prototype');
    feature.files.set('__proto__', blobOf(8, 3, 'video/webm'));
    const opened = await openBackup((await backUp(withNotes(feature))).blob);
    const ref = opened.index.extras?.notes?.files.__proto__;

    expect(Object.hasOwn(opened.index.extras?.notes?.files ?? {}, '__proto__')).toBe(true);
    expect(ref).toBeDefined();

    const target = withNotes(new NotesFeature(), new FakeStore());
    await restoreBackup(opened, target);
    expect(await bytesOf(notesOf(target).files.get('__proto__')!)).toEqual(new Uint8Array(8).fill(3));
  });

  it('adds nothing to the backup of a build that has no such feature', async () => {
    const { blob } = await backUp(seeded());
    expect(await textOf(blob)).not.toContain('"extras"');
    expect((await openBackup(blob)).index.extras).toBeUndefined();
  });

  it('keeps its files out when the backup is without files, and counts them in the estimate otherwise', async () => {
    const s = withNotes(two());
    const slim = await openBackup((await backUp(s, false)).blob);
    expect(slim.index.extras?.notes?.files).toEqual({});
    expect(slim.index.extras?.notes?.data).toEqual({ n1: 'first', n2: 'second' });
    expect(await estimateBackup(s, true)).toMatchObject({ extras: [{ label: 'Notes', count: 2 }], bytes: 300 + 120 + 80 + 200 + 30 + 60 + 40 });
    expect(await estimateBackup(s, false)).toMatchObject({ extras: [{ label: 'Notes', count: 2 }], bytes: 0 });
  });

  it('stops the backup when it can’t be read, rather than leaving it out', async () => {
    const feature = two();
    feature.gather = async () => {
      throw new Error('the notes are locked');
    };
    await expect(writeBackup(withNotes(feature), new BlobSink(), { files: true })).rejects.toThrow('the notes are locked');
    await expect(estimateBackup(withNotes(feature), true)).rejects.toThrow('the notes are locked');
  });

  it('rejects feature sections and file IDs that the reader could not safely address', async () => {
    const invalid = two();
    invalid.id = '__proto__';
    await expect(estimateBackup(withNotes(invalid), true)).rejects.toThrow('Invalid backup extra ID');

    const duplicateFiles = two();
    duplicateFiles.gather = async () => ({
      data: {},
      counts: [],
      files: [{ id: 'same', size: 1 }, { id: 'same', size: 1 }],
    });
    await expect(estimateBackup(withNotes(duplicateFiles), true)).rejects.toThrow('duplicate file ID');

    const s = seeded();
    s.extras = [two(), new NotesFeature({ n3: 'third' })];
    await expect(estimateBackup(s, true)).rejects.toThrow('Duplicate backup extra ID');
  });

  it('skips a file that has gone since it was counted', async () => {
    const feature = two();
    feature.file = async () => undefined;
    const { blob, summary } = await backUp(withNotes(feature));
    expect((await openBackup(blob)).index.extras?.notes?.files).toEqual({});
    expect(summary.missing).toBe(1);
  });

  it('reports progress as its files are copied, never going backwards', async () => {
    const seen: [number, string][] = [];
    await writeBackup(withNotes(two()), new BlobSink(), { files: true, onProgress: (p, label) => seen.push([p, label]) });
    expect(seen.some(([, label]) => label === 'Copying Notes…')).toBe(true);
    seen.forEach(([p], i) => i > 0 && expect(p).toBeGreaterThanOrEqual(seen[i - 1][0]));
    expect(seen.at(-1)).toEqual([1, 'Done']);
  });

  it('is restored into a store that has the feature, in step with the rest', async () => {
    const { blob } = await backUp(withNotes(two()));
    const target = withNotes(new NotesFeature(), new FakeStore());
    const seen: [number, string][] = [];
    const summary = await restoreBackup(await openBackup(blob), target, { onProgress: (p, label) => seen.push([p, label]) });
    const feature = notesOf(target);
    expect(Object.fromEntries(feature.notes)).toEqual({ n1: 'first', n2: 'second' });
    expect(await bytesOf(feature.files.get('n1')!)).toEqual(new Uint8Array(40).fill(7));
    expect(summary.extras).toEqual([{ label: 'Notes', count: 2 }]);
    expect(summary.unsupported).toBe(0);
    expect(target.projects.size).toBe(2);
    expect(seen.some(([, label]) => label === 'Restoring Notes…')).toBe(true);
    seen.forEach(([p], i) => i > 0 && expect(p).toBeGreaterThanOrEqual(seen[i - 1][0]));
  });

  it('is merged, so restoring again adds nothing and a note that is there is kept', async () => {
    const { blob } = await backUp(withNotes(two()));
    const target = withNotes(new NotesFeature({ n1: 'mine' }), new FakeStore());
    const opened = await openBackup(blob);
    expect((await restoreBackup(opened, target)).extras).toEqual([{ label: 'Notes', count: 1 }]);
    expect((await restoreBackup(opened, target)).extras).toEqual([{ label: 'Notes', count: 0 }]);
    expect(notesOf(target).notes.get('n1')).toBe('mine');
  });

  it('counts what it dropped with the rest of what couldn’t be read', async () => {
    const index = { ...baseIndex, extras: { notes: { data: { n1: 'ok', n2: 42 }, counts: [], files: {} } } };
    const summary = await restoreBackup(await openBackup(craft(index)), withNotes(new NotesFeature(), new FakeStore()));
    expect(summary).toMatchObject({ extras: [{ label: 'Notes', count: 1 }], dropped: 1 });
  });

  it('is left in the file, and said so, when this build doesn’t have the feature', async () => {
    const { blob } = await backUp(withNotes(two()));
    const target = new FakeStore();
    const summary = await restoreBackup(await openBackup(blob), target);
    expect(summary).toMatchObject({ extras: [], unsupported: 1 });
    expect(target.projects.size).toBe(2);
  });

  it('is not run for a backup that has none, and a name every object has is not a section', async () => {
    const feature = new NotesFeature({}, {}, 'constructor');
    const summary = await restoreBackup(await openBackup((await backUp(seeded())).blob), withNotes(feature, new FakeStore()));
    expect(feature.restores).toBe(0);
    expect(summary).toMatchObject({ extras: [], unsupported: 0 });
  });

  it('stops when cancelled part-way, and a second restore finishes the job', async () => {
    const { blob } = await backUp(withNotes(two()));
    const target = withNotes(new NotesFeature(), new FakeStore());
    const ctl = new AbortController();
    const opened = await openBackup(blob);
    await expect(
      restoreBackup(opened, target, { signal: ctl.signal, onProgress: (_, label) => label === 'Restoring Notes…' && ctl.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    const feature = notesOf(target);
    expect([...feature.notes.keys()]).toEqual(['n1']);
    expect((await restoreBackup(opened, target)).extras).toEqual([{ label: 'Notes', count: 1 }]);
    expect([...feature.notes.keys()]).toEqual(['n1', 'n2']);
  });
});

describe('opening the sections of features in a backup', () => {
  const file = new Blob(['0123456789']);
  const raw = (extras: string) =>
    craft(`{"app":"reelforge","format":1,"createdAt":5,"files":true,"settings":{},"folders":[],"projects":[],"media":[],"clips":[],${extras}}`, [file]);

  it('keeps only sections with a plain name and data, and counts the ones it drops', async () => {
    const section = '{"data":{},"counts":[],"files":{}}';
    const opened = await openBackup(
      raw(`"extras":{"notes":${section},"Not A Name":${section},"__proto__":${section},"toolong${'x'.repeat(40)}":${section},"nodata":{"counts":[]},"junk":5}`),
    );
    expect(Object.keys(opened.index.extras ?? {})).toEqual(['notes']);
    expect(Object.getPrototypeOf(opened.index.extras)).toBe(Object.prototype);
    expect(opened.dropped).toBe(5);
  });

  it('keeps only counts that can be shown, and files that are in the data', async () => {
    const opened = await openBackup(
      raw(
        `"extras":{"notes":{"data":null,"counts":[{"label":"Shows","count":3},{"label":"Neg","count":-1},{"label":"Half","count":1.5},{"label":7,"count":1},{"label":"","count":1},null],` +
          `"files":{"ok":{"offset":12,"size":10,"type":"video/webm"},"long":{"offset":12,"size":11,"type":""},"head":{"offset":0,"size":5,"type":""},"__proto__":{"offset":12,"size":1,"type":""},"":{"offset":12,"size":1,"type":""}}}}`,
      ),
    );
    const section = opened.index.extras?.notes;
    expect(section?.data).toBeNull();
    expect(section?.counts).toEqual([{ label: 'Shows', count: 3 }]);
    expect(Object.keys(section?.files ?? {}).sort()).toEqual(['__proto__', 'ok']);
    expect(Object.getPrototypeOf(section?.files)).toBe(Object.prototype);
    expect(opened.dropped).toBe(0);
  });

  it('has none when extras is not an object', async () => {
    for (const extras of ['5', '[]', 'null', '"notes"']) {
      const opened = await openBackup(raw(`"extras":${extras}`));
      expect(opened.index.extras).toBeUndefined();
      expect(opened.dropped).toBe(0);
    }
  });
});
