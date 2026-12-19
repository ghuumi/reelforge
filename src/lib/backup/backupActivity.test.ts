import { afterEach, describe, expect, it, vi } from 'vitest';
import { backupActivityOwner, claimBackupActivity, claimBackupActivityCoordinated } from './backupActivity';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('backup activity ownership', () => {
  it('serializes manual and automatic jobs and releases idempotently', () => {
    const release = claimBackupActivity('manual');
    expect(release).not.toBeNull();
    expect(backupActivityOwner()).toBe('manual');
    expect(claimBackupActivity('automatic')).toBeNull();

    release!();
    release!();
    expect(backupActivityOwner()).toBeNull();
    const automatic = claimBackupActivity('automatic');
    expect(automatic).not.toBeNull();
    automatic!();
    expect(backupActivityOwner()).toBeNull();
  });

  it('holds a same-origin Web Lock until the activity is released', async () => {
    type LockCallback = (lock: { name: string } | null) => Promise<void>;
    const request = vi.fn(async (_name: string, _options: { ifAvailable: true }, callback: LockCallback) => {
      await callback({ name: 'reelforge-backup-activity' });
    });
    vi.stubGlobal('navigator', { locks: { request } });

    const release = await claimBackupActivityCoordinated('manual');
    expect(release).not.toBeNull();
    expect(request).toHaveBeenCalledWith(
      'reelforge-backup-activity',
      { ifAvailable: true },
      expect.any(Function),
    );
    expect(claimBackupActivity('automatic')).toBeNull();

    release!();
    release!();
    await request.mock.results[0]?.value;
    expect(backupActivityOwner()).toBeNull();
  });

  it('declines the claim when another tab owns the Web Lock', async () => {
    type LockCallback = (lock: { name: string } | null) => Promise<void>;
    const request = vi.fn(async (_name: string, _options: { ifAvailable: true }, callback: LockCallback) => {
      await callback(null);
    });
    vi.stubGlobal('navigator', { locks: { request } });

    expect(await claimBackupActivityCoordinated('manual')).toBeNull();
    expect(backupActivityOwner()).toBeNull();
  });

  it('falls back to the page-local reservation when Web Locks are denied or unsupported', async () => {
    const request = vi.fn(async () => {
      throw new DOMException('Cross-origin locks are unavailable', 'SecurityError');
    });
    vi.stubGlobal('navigator', { locks: { request } });

    const release = await claimBackupActivityCoordinated('manual');
    expect(release).not.toBeNull();
    expect(backupActivityOwner()).toBe('manual');
    release!();
    expect(backupActivityOwner()).toBeNull();
  });

  it('releases the page-local reservation if Web Lock acquisition fails unexpectedly', async () => {
    const request = vi.fn(async () => {
      throw new Error('Web Locks unavailable');
    });
    vi.stubGlobal('navigator', { locks: { request } });

    await expect(claimBackupActivityCoordinated('manual')).rejects.toThrow('Web Locks unavailable');
    expect(backupActivityOwner()).toBeNull();
  });

  it('keeps the existing page-local behavior when Web Locks are unavailable', async () => {
    vi.stubGlobal('navigator', undefined);

    const release = await claimBackupActivityCoordinated('manual');
    expect(release).not.toBeNull();
    expect(backupActivityOwner()).toBe('manual');
    release!();
    expect(backupActivityOwner()).toBeNull();
  });
});

