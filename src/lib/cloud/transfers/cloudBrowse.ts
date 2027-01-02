/**
 * Pure helpers behind the cloud file explorer: how a stored name reads as a file name, what kind of
 * file it is, and how one folder's entries are filtered, sorted and selected. Nothing here touches
 * the network, so it is all unit-tested.
 */
import type { CloudEntry, CloudFile } from '../storage/cloudStorage';
import { numberedName, safeFileName, splitExtension } from '../../shared/util';
import { CloudReadState } from './cloudActivity';

export type FileKind = 'video' | 'image' | 'audio' | 'other';
/** Which files the type chips keep. Folders always stay so you can keep navigating. */
export type KindFilter = 'all' | 'video' | 'image' | 'audio';
export type SortKey = 'name' | 'newest' | 'largest';

const EXTENSIONS: Record<Exclude<FileKind, 'other'>, string[]> = {
  video: ['mp4', 'm4v', 'mov', 'webm', 'mkv', '3gp', 'mts', 'avi'],
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'avif', 'bmp'],
  audio: ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac', 'weba'],
};

const MIME: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  '3gp': 'video/3gpp', mts: 'video/mp2t', avi: 'video/x-msvideo',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', bmp: 'image/bmp',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/opus', flac: 'audio/flac', weba: 'audio/webm',
};

const extensionOf = (name: string) => (name.includes('.') ? name.split('.').pop()!.toLowerCase() : '');

/** The kind of a file, from its extension first (storage often labels everything octet-stream) then its content type. */
export function fileKind(name: string, contentType = ''): FileKind {
  const ext = extensionOf(name);
  for (const kind of ['video', 'image', 'audio'] as const) if (EXTENSIONS[kind].includes(ext)) return kind;
  const major = contentType.split('/')[0];
  return major === 'video' || major === 'image' || major === 'audio' ? major : 'other';
}

/** A content type for a downloaded file, so the editor can read it even when the container labelled it octet-stream. */
export function mimeFor(name: string, contentType = ''): string {
  if (contentType && contentType !== 'application/octet-stream' && contentType !== 'binary/octet-stream') return contentType;
  return MIME[extensionOf(name)] ?? (contentType || 'application/octet-stream');
}

/** Whether the editor can open this file at all: video, a photo or audio. */
export const isMedia = (file: CloudFile) => fileKind(file.name, file.contentType) !== 'other';

/** Whether "Start project" can use this file: a project is built from video and photos, and audio only joins one afterwards. */
export const isVisual = (file: CloudFile) => {
  const kind = fileKind(file.name, file.contentType);
  return kind === 'video' || kind === 'image';
};

/** Reelly?'s own uploads are stored as "20260803140908-k3j9x2-clip.mp4"; people should see "clip.mp4". */
export function displayName(name: string): string {
  const match = /^\d{14}-[a-z0-9]{1,6}-(.+)$/.exec(name);
  return match ? match[1] : name;
}

export interface Crumb {
  label: string;
  /** the prefix this crumb opens; "" is the container root */
  path: string;
}

/** The trail from the container root down to `prefix` ("reelforge/exports/"), one crumb per folder. */
export function breadcrumbs(prefix: string, rootLabel: string): Crumb[] {
  const crumbs: Crumb[] = [{ label: rootLabel, path: '' }];
  let path = '';
  for (const part of prefix.split('/').filter(Boolean)) {
    path += `${part}/`;
    crumbs.push({ label: part, path });
  }
  return crumbs;
}

/** Where a blob sits below the folder being viewed, for the "all files" view ("2026-08-03/clip.mp4" under "exports/"). */
export function relativeFolder(path: string, prefix: string): string {
  const rest = path.startsWith(prefix) ? path.slice(prefix.length) : path;
  const cut = rest.lastIndexOf('/');
  return cut < 0 ? '' : rest.slice(0, cut);
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const labelOf = (entry: CloudEntry) => (entry.kind === 'file' ? displayName(entry.name) : entry.name);

/** Local calendar day as YYYY-MM-DD. */
export function dayKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Inclusive span of local days, each YYYY-MM-DD, with `from` never after `to`. One day is `from === to`. */
export interface DayRange {
  from: string;
  to: string;
}

/** The range between two picked days, whichever order they were tapped in. */
export function spanDays(a: string, b: string): DayRange {
  return a <= b ? { from: a, to: b } : { from: b, to: a };
}

/** What the date chip says: "Aug 3, 2026" for one day, "Aug 3 – Aug 9, 2026" for a span. */
export function rangeLabel(range: DayRange): string {
  const from = new Date(`${range.from}T00:00`);
  const to = new Date(`${range.to}T00:00`);
  if (range.from === range.to) return from.toLocaleDateString(undefined, { dateStyle: 'medium' });
  const sameYear = from.getFullYear() === to.getFullYear();
  const start = from.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { dateStyle: 'medium' });
  return `${start} – ${to.toLocaleDateString(undefined, { dateStyle: 'medium' })}`;
}

/** Timestamped camera names keep their filming day even if the video was uploaded later. */
function fileDay(file: CloudFile): string | null {
  if (fileKind(file.name, file.contentType) !== 'video') {
    return file.modified !== null && Number.isFinite(file.modified) ? dayKey(new Date(file.modified)) : null;
  }
  const match = /^(?:clip|recording|video)[-_](\d{4}-\d{2}-\d{2})(?:[-_]|\.|$)/i.exec(displayName(file.name));
  if (!match) return null;
  const day = match[1];
  const date = new Date(`${day}T12:00`);
  return Number.isFinite(date.getTime()) && dayKey(date) === day ? day : null;
}

/** Matches name, type and dates. Video dates come from camera names, never upload times; folders ignore type and dates. */
export function filterEntries(
  entries: CloudEntry[],
  filter: {
    query: string;
    kind: KindFilter;
    range?: DayRange | null;
    readState?: CloudReadState | null;
    readStateOf?: (file: CloudFile) => CloudReadState;
  },
): CloudEntry[] {
  const query = filter.query.trim().toLowerCase();
  const range = filter.range;
  return entries.filter((entry) => {
    if (query && !labelOf(entry).toLowerCase().includes(query)) return false;
    if (
      entry.kind === 'file'
      && filter.readState
      && (filter.readStateOf?.(entry) ?? CloudReadState.Unread) !== filter.readState
    ) return false;
    if (range && entry.kind === 'file') {
      const day = fileDay(entry);
      if (day === null || day < range.from || day > range.to) return false;
    }
    if (entry.kind === 'folder' || filter.kind === 'all') return true;
    return fileKind(entry.name, entry.contentType) === filter.kind;
  });
}

/** Folders first (by name), then files by the chosen key. Files without a date sort last under "newest". */
export function sortEntries(entries: CloudEntry[], key: SortKey): CloudEntry[] {
  const byName = (a: CloudEntry, b: CloudEntry) => collator.compare(labelOf(a), labelOf(b));
  return [...entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
    if (a.kind === 'folder' || b.kind === 'folder') return byName(a, b);
    if (key === 'newest') return (b.modified ?? -Infinity) - (a.modified ?? -Infinity) || byName(a, b);
    if (key === 'largest') return b.size - a.size || byName(a, b);
    return byName(a, b);
  });
}

/** Adds a page of results after what is already listed, keeping order and never listing a path twice. */
export function mergeEntries(current: readonly CloudEntry[], page: readonly CloudEntry[]): CloudEntry[] {
  const seen = new Set(current.map((entry) => `${entry.kind}:${entry.path}`));
  const merged = [...current];
  for (const entry of page) {
    const key = `${entry.kind}:${entry.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

/** The folder above a prefix: "a/b/" is inside "a/", and "a/" is inside the container root "". */
export function parentPrefix(prefix: string): string {
  const parts = prefix.split('/').filter(Boolean);
  parts.pop();
  return parts.length ? `${parts.join('/')}/` : '';
}

export interface CloudProblem {
  title: string;
  message: string;
  /** what the screen offers: fix the connection, try again, or go back to the top folder */
  fix: 'connection' | 'retry' | 'top';
}

/** Turns a listing failure into a heading and the next step, so the screen can say what to do and not just what broke. */
export function explainCloudError(error: unknown): CloudProblem {
  const message = error instanceof Error && error.message ? error.message : 'Something went wrong while reading the container.';
  switch ((error as { code?: unknown } | null)?.code) {
    case 'no-list-permission': return { title: 'Add the List permission', message, fix: 'connection' };
    case 'denied': return { title: 'Azure refused access', message, fix: 'connection' };
    case 'signed-out': return { title: 'Sign in again', message, fix: 'connection' };
    case 'not-found': return { title: 'Container not found', message, fix: 'connection' };
    case 'cors': return { title: 'The browser blocked Azure', message, fix: 'retry' };
    case 'network': return { title: 'Can\u2019t reach Azure', message, fix: 'retry' };
    case 'unavailable': return { title: 'Azure is busy', message, fix: 'retry' };
    default: return { title: 'Could not load files', message, fix: 'retry' };
  }
}

/** Returns a new selection with `path` added or removed. */
export function toggleSelected(selected: ReadonlySet<string>, path: string): Set<string> {
  const next = new Set(selected);
  if (!next.delete(path)) next.add(path);
  return next;
}

/** Selected files in the order they are listed, ignoring selections that are no longer loaded. */
export function selectedFiles(files: readonly CloudFile[], selected: ReadonlySet<string>): CloudFile[] {
  return files.filter((file) => selected.has(file.path));
}

/** What the selection bar says: how many files, how much they weigh, and how many can start a project. */
export function selectionSummary(files: readonly CloudFile[]): { count: number; bytes: number; media: number; visual: number } {
  return {
    count: files.length,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
    media: files.filter(isMedia).length,
    visual: files.filter(isVisual).length,
  };
}

/**
 * Names to save a selection under: readable, safe on every file system, extension kept when a long name
 * is shortened, and never two the same ("clip.mp4", "clip (2).mp4").
 */
export function saveNames(files: readonly CloudFile[]): string[] {
  const taken = new Set<string>();
  return files.map((file) => {
    const [base, ext] = splitExtension(displayName(file.name));
    const first = `${safeFileName(base, 'file')}${ext}`;
    let name = first;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = numberedName(first, n);
    taken.add(name.toLowerCase());
    return name;
  });
}
