import { describe, expect, it, vi } from 'vitest';
import {
  LAST_BACKUP_KEY,
  LAST_AUTO_BACKUP_KEY,
  LAST_BUILD_KEY,
  INCOMPLETE_AUTO_BACKUP_KEY,
  RECENT_BACKUP_MS,
  checkReminder,
  markAutoBackupIncomplete,
  markBackedUp,
  markAutoBackedUp,
  readIncompleteAutoBackup,
  readLastBackup,
  readLastAutoBackup,
  subscribeBackupChanges,
  subscribeIncompleteAutoBackup,
  shouldRemind,
  type ReminderEnv,
  type ReminderInput,
} from './backupReminder';

const NOW = Date.parse('2026-07-14T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

const input = (over: Partial<ReminderInput> = {}): ReminderInput => ({
  native: true,
  previousBuild: 'aaa',
  currentBuild: 'bbb',
  lastBackupAt: null,
  hasData: true,
  now: NOW,
  ...over,
});

describe('shouldRemind', () => {
  it('asks after an update when there is something to lose and no backup', () => {
    expect(shouldRemind(input())).toBe(true);
  });

  it('asks on the first launch of a build that can note its version, if work is already on the phone', () => {
    expect(shouldRemind(input({ previousBuild: null }))).toBe(true);
  });

  it('does not ask on a fresh install, or when there is nothing to back up', () => {
    expect(shouldRemind(input({ previousBuild: null, hasData: false }))).toBe(false);
    expect(shouldRemind(input({ hasData: false }))).toBe(false);
  });

  it('does not ask when the build has not changed', () => {
    expect(shouldRemind(input({ previousBuild: 'bbb' }))).toBe(false);
  });

  it('does not ask in a browser, where updates leave the data alone', () => {
    expect(shouldRemind(input({ native: false }))).toBe(false);
  });

  it('does not ask when a backup is recent, and asks when the last one is more than a week old', () => {
    expect(shouldRemind(input({ lastBackupAt: NOW - DAY }))).toBe(false);
    expect(shouldRemind(input({ lastBackupAt: NOW - RECENT_BACKUP_MS }))).toBe(false);
    expect(shouldRemind(input({ lastBackupAt: NOW - RECENT_BACKUP_MS - 1 }))).toBe(true);
    expect(shouldRemind(input({ lastBackupAt: NOW - 30 * DAY }))).toBe(true);
  });

  it('treats a backup dated in the future (the clock was changed) as recent', () => {
    expect(shouldRemind(input({ lastBackupAt: NOW + 3 * DAY }))).toBe(false);
  });
});

function fakeEnv(over: Partial<ReminderEnv> = {}, store: Record<string, string> = {}) {
  const env: ReminderEnv = {
    native: true,
    build: 'bbb',
    now: NOW,
    read: (k) => store[k] ?? null,
    write: (k, v) => {
      store[k] = v;
    },
    hasData: vi.fn(async () => true),
    ...over,
  };
  return { env, store };
}

describe('checkReminder', () => {
  it('asks after an update, and notes the new build', async () => {
    const { env, store } = fakeEnv({}, { [LAST_BUILD_KEY]: 'aaa' });
    expect(await checkReminder(env)).toBe(true);
    expect(store[LAST_BUILD_KEY]).toBe('bbb');
  });

  it('asks once: the next launch of the same build does not', async () => {
    const { env, store } = fakeEnv({}, { [LAST_BUILD_KEY]: 'aaa' });
    expect(await checkReminder(env)).toBe(true);
    expect(await checkReminder({ ...env, read: (k) => store[k] ?? null })).toBe(false);
  });

  it('does not read the saved work when the build is unchanged', async () => {
    const { env } = fakeEnv({}, { [LAST_BUILD_KEY]: 'bbb' });
    expect(await checkReminder(env)).toBe(false);
    expect(env.hasData).not.toHaveBeenCalled();
  });

  it('notes the build on a fresh install without asking', async () => {
    const { env, store } = fakeEnv({ hasData: vi.fn(async () => false) });
    expect(await checkReminder(env)).toBe(false);
    expect(store[LAST_BUILD_KEY]).toBe('bbb');
  });

  it('asks when work from an older version is on the phone and no build was noted', async () => {
    const { env } = fakeEnv();
    expect(await checkReminder(env)).toBe(true);
  });

  it('does not ask again right after a backup was made', async () => {
    const { env } = fakeEnv({}, { [LAST_BUILD_KEY]: 'aaa', [LAST_BACKUP_KEY]: String(NOW - 60_000) });
    expect(await checkReminder(env)).toBe(false);
  });

  it('does nothing in a browser', async () => {
    const { env, store } = fakeEnv({ native: false }, { [LAST_BUILD_KEY]: 'aaa' });
    expect(await checkReminder(env)).toBe(false);
    expect(store[LAST_BUILD_KEY]).toBe('aaa');
    expect(env.hasData).not.toHaveBeenCalled();
  });

  it('notes the build even when the saved work cannot be read, and lets the error through', async () => {
    const { env, store } = fakeEnv({ hasData: vi.fn(async () => Promise.reject(new Error('no storage'))) }, { [LAST_BUILD_KEY]: 'aaa' });
    await expect(checkReminder(env)).rejects.toThrow('no storage');
    expect(store[LAST_BUILD_KEY]).toBe('bbb');
  });
});

describe('the last backup', () => {
  it('clears a cached launch reminder only after a complete scheduled backup', async () => {
    vi.resetModules();
    vi.doMock('../shared/util', () => ({ isNativeApp: () => true }));
    vi.doMock('../db', () => ({ listProjects: async () => [{ id: 'one' }], listClipIds: async () => [] }));
    try {
      const reminder = await import('./backupReminder');
      expect(await reminder.reminderForThisLaunch()).toBe(true);
      const { env } = fakeEnv();
      reminder.markAutoBackupIncomplete(1, env);
      expect(await reminder.reminderForThisLaunch()).toBe(true);
      reminder.markAutoBackedUp(env);
      expect(await reminder.reminderForThisLaunch()).toBe(false);
    } finally {
      vi.doUnmock('../shared/util');
      vi.doUnmock('../db');
      vi.resetModules();
    }
  });

  it('reads what markBackedUp wrote', () => {
    const { env, store } = fakeEnv();
    expect(readLastBackup(env)).toBeNull();
    expect(readLastAutoBackup(env)).toBeNull();
    markBackedUp(env);
    expect(store[LAST_BACKUP_KEY]).toBe(String(NOW));
    expect(readLastBackup(env)).toBe(NOW);
    expect(readLastAutoBackup(env)).toBeNull();
  });

  it('tracks scheduled full backups separately from manual backups', () => {
    const { env, store } = fakeEnv();
    markBackedUp(env);
    expect(readLastAutoBackup(env)).toBeNull();

    markAutoBackedUp(env);
    expect(store[LAST_BACKUP_KEY]).toBe(String(NOW));
    expect(store[LAST_AUTO_BACKUP_KEY]).toBe(String(NOW));
    expect(readLastBackup(env)).toBe(NOW);
    expect(readLastAutoBackup(env)).toBe(NOW);
  });

  it('keeps a blocked-store success from being replaced by an older future timestamp', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === LAST_AUTO_BACKUP_KEY ? String(NOW + 365 * DAY) : null,
      setItem: () => { throw new Error('quota exceeded'); },
    });
    try {
      markAutoBackedUp();
      expect(readLastAutoBackup()).toBe(NOW);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('keeps a blocked-store warning cleared after a complete scheduled archive', () => {
    const incomplete = JSON.stringify({ at: NOW, missing: 2 });
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === INCOMPLETE_AUTO_BACKUP_KEY ? incomplete : null,
      setItem: () => { throw new Error('quota exceeded'); },
    });
    try {
      markAutoBackedUp();
      expect(readIncompleteAutoBackup()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('tracks an incomplete scheduled archive without advancing success timestamps', () => {
    const { env, store } = fakeEnv();
    markAutoBackupIncomplete(3, env);
    expect(store[LAST_BACKUP_KEY]).toBeUndefined();
    expect(store[LAST_AUTO_BACKUP_KEY]).toBeUndefined();
    expect(readLastBackup(env)).toBeNull();
    expect(readLastAutoBackup(env)).toBeNull();
    expect(JSON.parse(store[INCOMPLETE_AUTO_BACKUP_KEY])).toEqual({ at: NOW, missing: 3 });
    expect(readIncompleteAutoBackup(env)).toEqual({ at: NOW, missing: 3 });
  });

  it('clears the incomplete warning after a later complete scheduled archive', () => {
    const { env } = fakeEnv();
    markAutoBackupIncomplete(2, env);
    expect(readIncompleteAutoBackup(env)).toEqual({ at: NOW, missing: 2 });
    markAutoBackedUp(env);
    expect(readIncompleteAutoBackup(env)).toBeNull();
    expect(readLastAutoBackup(env)).toBe(NOW);
  });

  it('notifies incomplete-status subscribers without announcing a successful backup', () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    const incompleteChanged = vi.fn();
    const backupChanged = vi.fn();
    const stopIncomplete = subscribeIncompleteAutoBackup(incompleteChanged);
    const stopBackup = subscribeBackupChanges(backupChanged);
    try {
      markAutoBackupIncomplete(2, fakeEnv().env);
      expect(incompleteChanged).toHaveBeenCalledOnce();
      expect(backupChanged).not.toHaveBeenCalled();
      const event = new Event('storage');
      Object.defineProperty(event, 'key', { value: INCOMPLETE_AUTO_BACKUP_KEY });
      target.dispatchEvent(event);
      expect(incompleteChanged).toHaveBeenCalledTimes(2);
      expect(backupChanged).not.toHaveBeenCalled();
    } finally {
      stopIncomplete();
      stopBackup();
      vi.unstubAllGlobals();
    }
  });

  it.each(['', '0', '-5', 'yesterday', 'NaN', 'Infinity'])('ignores a stored value of %j', (v) => {
    const { env } = fakeEnv({}, { [LAST_BACKUP_KEY]: v });
    expect(readLastBackup(env)).toBeNull();
  });
});
