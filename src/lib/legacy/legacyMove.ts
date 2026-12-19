import { BACKUP_EXTENSION, BACKUP_MIME } from '../backup/backup';
import { LEGACY_WEB_ORIGIN } from './legacy';

/**
 * Cross-window hand-off from the move page on the old GitHub Pages origin (legacyMovePage.js).
 *
 * That page runs at the old origin, which still holds the old IndexedDB, builds a normal backup there and posts it to
 * this window. It lives at the origin's root, outside the /reelforge/ scope an old service worker may still control.
 * Nothing is restored on arrival: the file only opens the usual restore preview.
 */
export const LEGACY_MOVE_URL = `${LEGACY_WEB_ORIGIN}/`;
export const LEGACY_MOVE_PROTOCOL = 'reelforge-move';
export const LEGACY_MOVE_VERSION = 1;

type Reply = 'ready' | 'received';
export type LegacyMoveMessage = { kind: 'hello' } | { kind: 'backup'; file: File };

let pending: File | null = null;
let consumers = 0;
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

export function subscribeLegacyMove(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The backup most recently received from the move page and not yet opened. */
export const pendingLegacyMove = (): File | null => pending;

export function takeLegacyMove(): File | null {
  const file = pending;
  if (file) {
    pending = null;
    notify();
  }
  return file;
}

/** An open backup sheet takes received files itself, so Home doesn't open a second one. */
export function claimLegacyMoveConsumer(): () => void {
  consumers++;
  return () => {
    consumers--;
  };
}

export const hasLegacyMoveConsumer = (): boolean => consumers > 0;

function safeName(value: unknown): string {
  const name = typeof value === 'string' ? value.replace(/[^\w .()-]+/g, '').trim().slice(0, 120) : '';
  if (!name) return `ReelForge-old-website${BACKUP_EXTENSION}`;
  return name.toLowerCase().endsWith(BACKUP_EXTENSION) ? name : `${name}${BACKUP_EXTENSION}`;
}

/** Accepts only well-formed messages from the old origin. */
export function readLegacyMoveMessage(origin: string, data: unknown): LegacyMoveMessage | null {
  if (origin !== LEGACY_WEB_ORIGIN || typeof data !== 'object' || data === null) return null;
  const message = data as Record<string, unknown>;
  if (message.protocol !== LEGACY_MOVE_PROTOCOL || message.version !== LEGACY_MOVE_VERSION) return null;
  if (message.kind === 'hello') return { kind: 'hello' };
  if (message.kind !== 'backup' || !(message.backup instanceof Blob) || message.backup.size === 0) return null;
  return { kind: 'backup', file: new File([message.backup], safeName(message.name), { type: BACKUP_MIME }) };
}

function reply(to: MessageEventSource | Window | null | undefined, kind: Reply): void {
  try {
    (to as Window | null | undefined)?.postMessage({ protocol: LEGACY_MOVE_PROTOCOL, version: LEGACY_MOVE_VERSION, kind }, LEGACY_WEB_ORIGIN);
  } catch {
    // A closed or cross-origin-isolated window can't answer; the move page then offers its download instead.
  }
}

/**
 * Listens for the move page and tells a move page that opened this window that it may send. Replies name the old origin
 * as their target, so they reach nothing else.
 */
export function installLegacyMoveReceiver(target: Window = window): () => void {
  const onMessage = (event: MessageEvent) => {
    const message = readLegacyMoveMessage(event.origin, event.data);
    if (!message) return;
    if (message.kind === 'backup') {
      pending = message.file;
      notify();
    }
    reply(event.source, message.kind === 'hello' ? 'ready' : 'received');
  };
  target.addEventListener('message', onMessage);
  let opener: Window | null = null;
  try {
    opener = target.opener as Window | null;
  } catch {
    opener = null;
  }
  reply(opener, 'ready');
  return () => target.removeEventListener('message', onMessage);
}

/** Opens the move page with an opener link so it can send the backup straight back. False when a popup blocker stops it. */
export function openLegacyMovePage(): boolean {
  return window.open(LEGACY_MOVE_URL, '_blank') !== null;
}
