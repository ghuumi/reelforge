import { describe, expect, it } from 'vitest';
import type { CloudEntry, CloudFile, CloudFolder } from '../storage/cloudStorage';
import {
  breadcrumbs,
  displayName,
  explainCloudError,
  fileKind,
  filterEntries,
  isMedia,
  mergeEntries,
  mimeFor,
  parentPrefix,
  relativeFolder,
  saveNames,
  selectedFiles,
  selectionSummary,
  sortEntries,
  spanDays,
  toggleSelected,
} from './cloudBrowse';

const file = (name: string, extra: Partial<CloudFile> = {}): CloudFile => ({
  kind: 'file', name, path: `reelforge/${name}`, size: 1, modified: null, contentType: '', ...extra,
});
const folder = (name: string): CloudFolder => ({ kind: 'folder', name, path: `reelforge/${name}/` });

describe('file kinds', () => {
  it('trusts the extension over a generic or wrong content type', () => {
    expect(fileKind('clip.MOV', 'application/octet-stream')).toBe('video');
    expect(fileKind('photo.heic', '')).toBe('image');
    expect(fileKind('song.m4a', 'video/mp4')).toBe('audio');
  });

  it('falls back to the content type, then to other', () => {
    expect(fileKind('download', 'video/mp4')).toBe('video');
    expect(fileKind('notes.txt', 'text/plain')).toBe('other');
    expect(fileKind('archive', '')).toBe('other');
    expect(isMedia(file('notes.txt'))).toBe(false);
    expect(isMedia(file('clip.mp4'))).toBe(true);
  });

  it('labels a file so the editor can read it', () => {
    expect(mimeFor('clip.mp4', 'application/octet-stream')).toBe('video/mp4');
    expect(mimeFor('clip.mp4', 'binary/octet-stream')).toBe('video/mp4');
    expect(mimeFor('clip.mp4', '')).toBe('video/mp4');
    expect(mimeFor('weird.mov', 'video/x-custom')).toBe('video/x-custom');
    expect(mimeFor('unknown.xyz', '')).toBe('application/octet-stream');
    expect(mimeFor('unknown.xyz', 'application/octet-stream')).toBe('application/octet-stream');
  });
});

describe('names and paths', () => {
  it('shows an upload under the name it had before Reelly? stamped it', () => {
    expect(displayName('20260803140908-k3j9x2-my clip.mp4')).toBe('my clip.mp4');
    expect(displayName('20260803140908-k3j9x2-20260101000000-abc123-x.mp4')).toBe('20260101000000-abc123-x.mp4');
    expect(displayName('2026080314090-k3j9x2-short.mp4')).toBe('2026080314090-k3j9x2-short.mp4');
    expect(displayName('holiday.mp4')).toBe('holiday.mp4');
  });

  it('builds a trail from the container root', () => {
    expect(breadcrumbs('', 'backups')).toEqual([{ label: 'backups', path: '' }]);
    expect(breadcrumbs('reelforge/exports/', 'backups')).toEqual([
      { label: 'backups', path: '' },
      { label: 'reelforge', path: 'reelforge/' },
      { label: 'exports', path: 'reelforge/exports/' },
    ]);
  });

  it('says where a file sits below the folder being viewed', () => {
    expect(relativeFolder('reelforge/exports/2026-08-03/a.mp4', 'reelforge/exports/')).toBe('2026-08-03');
    expect(relativeFolder('reelforge/exports/a.mp4', 'reelforge/exports/')).toBe('');
    expect(relativeFolder('top.mp4', '')).toBe('');
    expect(relativeFolder('a/b/c.mp4', '')).toBe('a/b');
  });
});

describe('filtering and sorting', () => {
  const entries: CloudEntry[] = [
    folder('exports'),
    file('20260803140908-k3j9x2-Beach day.mp4', { contentType: 'video/mp4' }),
    file('beach.jpg', { contentType: 'image/jpeg' }),
    file('notes.txt'),
  ];

  it('matches the name people see, not the stored prefix', () => {
    expect(filterEntries(entries, { query: 'beach', kind: 'all' }).map((e) => e.name)).toEqual([
      '20260803140908-k3j9x2-Beach day.mp4', 'beach.jpg',
    ]);
    expect(filterEntries(entries, { query: '20260803', kind: 'all' })).toEqual([]);
  });

  it('keeps folders while a type chip narrows the files', () => {
    expect(filterEntries(entries, { query: '', kind: 'image' }).map((e) => e.name)).toEqual(['exports', 'beach.jpg']);
    expect(filterEntries(entries, { query: 'exp', kind: 'video' }).map((e) => e.name)).toEqual(['exports']);
  });

  it('filters files by read state without hiding folders', () => {
    const read = file('read.mp4');
    const unread = file('unread.mp4');
    const input = [folder('exports'), read, unread];
    const options = { query: '', kind: 'all' as const, readState: 'unread' as const,
      readStateOf: (entry: CloudFile) => entry === read ? 'read' as const : 'unread' as const };
    expect(filterEntries(input, options)).toEqual([input[0], unread]);
    expect(filterEntries(input, { ...options, readState: 'read' })).toEqual([input[0], read]);
  });

  it('keeps only files modified within the chosen local days, plus folders', () => {
    const input = [
      folder('exports'),
      file('a.jpg', { modified: new Date(2026, 7, 3, 9).getTime() }),
      file('b.jpg', { modified: new Date(2026, 7, 4, 23, 59).getTime() }),
      file('c.jpg', { modified: new Date(2026, 7, 5, 0, 1).getTime() }),
      file('d.jpg', { modified: null }),
    ];
    const names = (range: { from: string; to: string }) =>
      filterEntries(input, { query: '', kind: 'all', range }).map((e) => e.name);
    expect(names({ from: '2026-08-03', to: '2026-08-03' })).toEqual(['exports', 'a.jpg']);
    expect(names(spanDays('2026-08-04', '2026-08-03'))).toEqual(['exports', 'a.jpg', 'b.jpg']);
  });

  it('filters videos by filming day, not upload day, without shifting the named date across time zones', () => {
    const filmed = file('Clip-2026-12-10-223120.mp4', { modified: new Date(2026, 11, 12).getTime() });
    const wrapped = file('20261212120000-abc123-Recording-2026-12-10-000001.mov');
    const input = [
      filmed, wrapped, file('Clip-2026-12-11-000001.mp4'),
      file('unknown.mp4', { modified: new Date(2026, 11, 10).getTime() }),
      file('Clip-2026-02-30-120000.mp4'), file('Clip-2026-12-10-223120.jpg'),
    ];
    expect(filterEntries(input, {
      query: '', kind: 'video', range: { from: '2026-12-10', to: '2026-12-10' },
    })).toEqual([filmed, wrapped]);
    expect(filterEntries(input, {
      query: '', kind: 'video', range: { from: '2026-12-12', to: '2026-12-12' },
    })).toEqual([]);
    expect(filterEntries(input, { query: '', kind: 'video' })).toHaveLength(5);
  });

  it('puts folders first and sorts names the way people count', () => {
    const sorted = sortEntries([file('clip10.mp4'), folder('b'), file('clip2.mp4'), folder('a')], 'name');
    expect(sorted.map((e) => e.name)).toEqual(['a', 'b', 'clip2.mp4', 'clip10.mp4']);
  });

  it('sorts files by newest or largest, with undated files last', () => {
    const input = [
      file('old.mp4', { modified: 1, size: 5 }),
      file('undated.mp4', { modified: null, size: 9 }),
      file('new.mp4', { modified: 3, size: 1 }),
    ];
    expect(sortEntries(input, 'newest').map((e) => e.name)).toEqual(['new.mp4', 'old.mp4', 'undated.mp4']);
    expect(sortEntries(input, 'largest').map((e) => e.name)).toEqual(['undated.mp4', 'old.mp4', 'new.mp4']);
    expect(input.map((e) => e.name)).toEqual(['old.mp4', 'undated.mp4', 'new.mp4']);
  });
});

describe('selection', () => {
  it('toggles without changing the previous selection', () => {
    const none = new Set<string>();
    const one = toggleSelected(none, 'a');
    const back = toggleSelected(one, 'a');
    expect([...none]).toEqual([]);
    expect([...one]).toEqual(['a']);
    expect([...back]).toEqual([]);
  });

  it('keeps the listed order and drops files that are no longer loaded', () => {
    const files = [file('a.mp4'), file('b.mp4'), file('c.mp4')];
    expect(selectedFiles(files, new Set(['reelforge/c.mp4', 'reelforge/a.mp4', 'reelforge/gone.mp4'])).map((f) => f.name)).toEqual(['a.mp4', 'c.mp4']);
  });

  it('totals the files, their size, and how many can start a project', () => {
    const files = [file('a.mp4', { size: 10 }), file('b.txt', { size: 5 }), file('c.png', { size: 1 }), file('d.m4a', { size: 2 })];
    expect(selectionSummary(files)).toEqual({ count: 4, bytes: 18, media: 3, visual: 2 });
    expect(selectionSummary([])).toEqual({ count: 0, bytes: 0, media: 0, visual: 0 });
  });
});

describe('save names', () => {
  it('uses the readable name and keeps every file distinct', () => {
    expect(saveNames([
      file('20260803140908-k3j9x2-clip.mp4'),
      file('clip.mp4'),
      file('CLIP.mp4'),
      file('other.mp4'),
    ])).toEqual(['clip.mp4', 'clip (2).mp4', 'CLIP (3).mp4', 'other.mp4']);
  });

  it('removes characters a file system rejects and keeps the extension on long names', () => {
    const [unsafe, long] = saveNames([file('a:b*c?.mp4'), file(`${'x'.repeat(200)}.mp4`)]);
    expect(unsafe).toBe('a b c.mp4');
    expect(long).toBe(`${'x'.repeat(80)}.mp4`);
  });

  it('handles names with no extension and names that are only an extension', () => {
    expect(saveNames([file('README'), file('.hidden'), file('...')])).toEqual(['README', 'hidden', 'file']);
  });
});

describe('paging and folders', () => {
  it('appends a page without listing a file or folder twice', () => {
    const first = [folder('a'), file('x.mp4')];
    const merged = mergeEntries(first, [file('x.mp4'), file('y.mp4'), folder('a'), folder('b')]);
    expect(merged.map((e) => `${e.kind}:${e.name}`)).toEqual(['folder:a', 'file:x.mp4', 'file:y.mp4', 'folder:b']);
    expect(first).toHaveLength(2);
  });

  it('keeps a folder and a file with the same path apart', () => {
    const entries = mergeEntries([folder('a')], [{ ...file('a'), path: 'reelforge/a/' }]);
    expect(entries.map((e) => e.kind)).toEqual(['folder', 'file']);
  });

  it('finds the folder above a prefix', () => {
    expect(parentPrefix('a/b/c/')).toBe('a/b/');
    expect(parentPrefix('a/')).toBe('');
    expect(parentPrefix('')).toBe('');
  });
});

describe('explaining a failure', () => {
  const coded = (code: string, message: string) => Object.assign(new Error(message), { code });

  it('names the fix for each kind of failure', () => {
    expect(explainCloudError(coded('no-list-permission', 'x')).fix).toBe('connection');
    expect(explainCloudError(coded('denied', 'x')).fix).toBe('connection');
    expect(explainCloudError(coded('not-found', 'x')).fix).toBe('connection');
    expect(explainCloudError(coded('cors', 'x')).fix).toBe('retry');
    expect(explainCloudError(coded('unavailable', 'x')).fix).toBe('retry');
  });

  it('keeps Azure\u2019s own message and falls back when there is none', () => {
    expect(explainCloudError(coded('cors', 'Add https://app.example to CORS.'))).toMatchObject({
      title: 'The browser blocked Azure',
      message: 'Add https://app.example to CORS.',
    });
    expect(explainCloudError(new Error('')).message).toMatch(/went wrong/);
    expect(explainCloudError(null)).toMatchObject({ title: 'Could not load files', fix: 'retry' });
  });
});
