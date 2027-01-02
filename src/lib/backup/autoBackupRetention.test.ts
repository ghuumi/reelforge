import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOMATIC_BACKUP_KEEP_COUNT,
  AUTOMATIC_BACKUP_NATIVE_DIRECTORY,
  AUTOMATIC_BACKUP_TEMP_STALE_AFTER_MS,
  automaticBackupCloudPath,
  automaticBackupFileName,
  cleanupStaleNativeAutomaticBackupTemps,
  enforceAutomaticBackupRetention,
  isAutomaticBackupFileName,
  isAutomaticBackupTemporaryFileName,
  isOwnedAutomaticBackupPath,
  isOwnedAutomaticBackupTemporaryPath,
  planAutomaticBackupRetention,
  planAutomaticBackupTemporaryCleanup,
  retainNativeAutomaticBackups,
  type AutomaticBackupArchive,
} from './autoBackupRetention';
import { nativeBackupDirectoryForEdition } from '../platform/nativePaths';

const fake = vi.hoisted(() => ({
  nativeEntries: [] as { name: string; type: 'file' | 'directory'; mtime: number }[],
  nativeListError: null as unknown,
  nativeRemoveError: null as unknown,
  nativeList: vi.fn(),
  nativeRemove: vi.fn(),
}));

vi.mock('../platform/native', () => ({
  NATIVE_STORAGE_ROOT: 'ReelForge',
  nativeDirectory: fake.nativeList,
  nativeRemoveFile: fake.nativeRemove,
}));

const deviceName = (time: string) => `ReelForge-automatic-backup-2026-12-${time}-${'a'.repeat(32)}.rfbackup`;
const temporaryName = (time: string, marker = 'b') =>
  `ReelForge-automatic-backup-2026-12-${time}-${marker.repeat(32)}.rfbackup.writing`;
const temporaryPath = (time: string, marker = 'b') =>
  `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/${temporaryName(time, marker)}`;
const legacyDeviceName = (time: string) => `ReelForge-automatic-backup-2026-12-${time}.rfbackup`;
const devicePath = (time: string) => `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/${deviceName(time)}`;
const cloudPath = (slot: number, actor = 'stable-install') =>
  `reelforge/backups/automatic/${actor}/slot-${slot}.rfbackup`;

beforeEach(() => {
  fake.nativeEntries = [];
  fake.nativeListError = null;
  fake.nativeRemoveError = null;
  fake.nativeList.mockReset().mockImplementation(async () => {
    if (fake.nativeListError) throw fake.nativeListError;
    return fake.nativeEntries;
  });
  fake.nativeRemove.mockReset().mockImplementation(async () => {
    if (fake.nativeRemoveError) throw fake.nativeRemoveError;
  });
});

describe('automatic backup ownership', () => {
  it('adds a unique suffix while retaining the ordinary backup timestamp convention', () => {
    const at = new Date(2026, 11, 18, 23, 5);
    const first = automaticBackupFileName(at);
    const second = automaticBackupFileName(at);
    expect(first).toMatch(/^ReelForge-automatic-backup-2026-12-18-2305-[0-9a-f]{32}\.rfbackup$/);
    expect(second).not.toBe(first);
    expect(isAutomaticBackupFileName(first)).toBe(true);
    expect(isAutomaticBackupFileName('ReelForge-automatic-backup-2026-12-18-2305.rfbackup')).toBe(true);
    expect(isAutomaticBackupFileName('ReelForge-automatic-backup-2026-12-18-2305-bad.rfbackup')).toBe(false);
    expect(isAutomaticBackupFileName('ReelForge-backup-2026-12-18-2305.rfbackup')).toBe(false);
  });

  it('keeps run names distinct after a clock rollback and for concurrent app instances', () => {
    const names = [
      automaticBackupFileName(new Date(2026, 11, 18, 23, 5)),
      automaticBackupFileName(new Date(2026, 11, 17, 23, 5)),
      ...Array.from({ length: 3 }, () => automaticBackupFileName(new Date(2026, 11, 18, 23, 5))),
    ];
    expect(new Set(names).size).toBe(names.length);
  });

  it('recognizes only scheduled paths in native storage and the bounded Azure slots', () => {
    const device = devicePath('18-2305');
    const temporary = temporaryPath('18-2305');
    const cloud = cloudPath(1);

    expect(isOwnedAutomaticBackupPath('device', device)).toBe(true);
    expect(isOwnedAutomaticBackupPath('device', `${device}.writing`)).toBe(false);
    expect(isAutomaticBackupTemporaryFileName(temporaryName('18-2305'))).toBe(true);
    expect(isOwnedAutomaticBackupTemporaryPath('device', temporary)).toBe(true);
    expect(isOwnedAutomaticBackupTemporaryPath('azure', temporary)).toBe(false);
    expect(isOwnedAutomaticBackupPath('device', 'ReelForge/Backups/ReelForge-backup-2026-12-18-2305.rfbackup')).toBe(false);
    expect(isOwnedAutomaticBackupPath('device', `ReelForge/Backups/io.github.monicariverawork.reelforge.experimental/${deviceName('18-2305')}`)).toBe(false);
    expect(isOwnedAutomaticBackupTemporaryPath(
      'device',
      `ReelForge/Backups/io.github.monicariverawork.reelforge.experimental/${temporaryName('18-2305')}`,
    )).toBe(false);
    expect(isOwnedAutomaticBackupPath('device', `ReelForge/Elsewhere/${deviceName('18-2305')}`)).toBe(false);
    expect(isOwnedAutomaticBackupPath('azure', cloud)).toBe(true);
    expect(isOwnedAutomaticBackupPath('azure', cloud.replace('slot-1', 'manual'))).toBe(false);
    expect(isOwnedAutomaticBackupPath('azure', cloud.replace('reelforge/backups/', 'reelforge/exports/'))).toBe(false);
    expect(isOwnedAutomaticBackupPath('azure', 'reelforge/backups/automatic/slot-1.rfbackup')).toBe(false);
  });

  it('scopes Android backup directories to the installed package edition', () => {
    expect(nativeBackupDirectoryForEdition('stable')).toBe('ReelForge/Backups/io.github.monicariverawork.reelforge');
    expect(nativeBackupDirectoryForEdition('experimental')).toBe('ReelForge/Backups/io.github.monicariverawork.reelforge.experimental');
  });

  it('rotates through three exact Azure slots without needing list or delete access', () => {
    const interval = 3 as const;
    const first = automaticBackupCloudPath(new Date(Date.parse('2026-01-01T00:00:00Z')), interval, 'stable-install');
    const next = automaticBackupCloudPath(new Date(Date.parse('2026-01-04T00:00:00Z')), interval, 'stable-install');
    const fourth = automaticBackupCloudPath(new Date(Date.parse('2026-01-10T00:00:00Z')), interval, 'stable-install');

    expect(next).not.toBe(first);
    expect(fourth).toBe(first);
    expect(new Set([
      first,
      next,
      automaticBackupCloudPath(new Date(Date.parse('2026-01-07T00:00:00Z')), interval, 'stable-install'),
    ]).size).toBe(3);
    expect(first).not.toBe(automaticBackupCloudPath(new Date(Date.parse('2026-01-01T00:00:00Z')), interval, 'experimental-install'));
  });
});

describe('automatic backup retention planning', () => {
  it('orders owned unique archives and preserves legacy names in the package directory', () => {
    const protectedPath = devicePath('18-0100');
    const older = devicePath('18-0001');
    const newer = devicePath('18-0002');
    const newest = devicePath('18-0003');
    const legacy = `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/${legacyDeviceName('18-2359')}`;
    const plan = planAutomaticBackupRetention('device', [
      { path: newest, modified: null },
      { path: older, modified: null },
      { path: newer, modified: null },
      { path: legacy, modified: 99_999 },
    ], protectedPath);

    expect(plan.keptPaths).toEqual([protectedPath, newest, newer]);
    expect(plan.deletePaths).toEqual([older]);
    expect(plan.keptPaths).not.toContain(legacy);
    expect(plan.deletePaths).not.toContain(legacy);
  });

  it('keeps a small rolling set, protects an older new archive and deletes oldest first', () => {
    const protectedPath = devicePath('18-0100');
    const archives: AutomaticBackupArchive[] = [
      { path: devicePath('18-0002'), modified: 2 },
      { path: protectedPath, modified: 1 },
      { path: devicePath('18-0004'), modified: 4 },
      { path: `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/ReelForge-backup-2026-12-18-9999.rfbackup`, modified: 9_999 },
      { path: devicePath('18-0003'), modified: 3 },
      { path: devicePath('18-0005'), modified: 5 },
    ];

    const plan = planAutomaticBackupRetention('device', archives, protectedPath);

    expect(AUTOMATIC_BACKUP_KEEP_COUNT).toBe(3);
    expect(plan.keptPaths).toEqual([protectedPath, devicePath('18-0005'), devicePath('18-0004')]);
    expect(plan.deletePaths).toEqual([devicePath('18-0002'), devicePath('18-0003')]);
  });

  it('counts a newly uploaded archive not yet visible in a listing and breaks ties by path', () => {
    const protectedPath = cloudPath(2);
    const plan = planAutomaticBackupRetention('azure', [
      { path: cloudPath(0), modified: 1 },
      { path: cloudPath(1), modified: 2 },
      { path: cloudPath(0, 'foreign-install'), modified: 99 },
    ], protectedPath);

    expect(plan.keptPaths).toEqual([protectedPath, cloudPath(1), cloudPath(0)]);
    expect(plan.deletePaths).toEqual([]);
  });

  it('does not plan any deletion for an unmarked protected archive', () => {
    const list = vi.fn();
    const remove = vi.fn();

    expect(planAutomaticBackupRetention('device', [
      { path: devicePath('18-0001'), modified: 1 },
    ], `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/ReelForge-backup-2026-12-18-2305.rfbackup`)).toEqual({
      keptPaths: [],
      deletePaths: [],
    });
    return enforceAutomaticBackupRetention(
      'device',
      `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/ReelForge-backup-2026-12-18-2305.rfbackup`,
      { list, remove },
    ).then((result) => {
      expect(result).toMatchObject({ complete: false, issues: [{ operation: 'ownership' }] });
      expect(list).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    });
  });

  it('reclaims only stale owned temporary files and keeps recent, unknown and active writers', () => {
    const now = Date.parse('2026-12-20T00:00:00Z');
    const stale = temporaryPath('18-0001', 'b');
    const boundary = temporaryPath('18-0002', 'c');
    const recent = temporaryPath('18-0003', 'd');
    const future = temporaryPath('18-0004', 'e');
    const unknown = temporaryPath('18-0005', 'f');
    const active = temporaryPath('18-0006', '0');
    const protectedTemporary = `${devicePath('18-2305')}.writing`;
    const manual = `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/ReelForge-backup-2026-12-18-0000.rfbackup.writing`;

    expect(planAutomaticBackupTemporaryCleanup('device', [
      { path: boundary, modified: now - AUTOMATIC_BACKUP_TEMP_STALE_AFTER_MS },
      { path: recent, modified: now - AUTOMATIC_BACKUP_TEMP_STALE_AFTER_MS + 1 },
      { path: stale, modified: 1 },
      { path: future, modified: now + 1 },
      { path: unknown, modified: 0 },
      { path: active, modified: 1 },
      { path: protectedTemporary, modified: 1 },
      { path: manual, modified: 1 },
      { path: `ReelForge/Backups/foreign.package/${temporaryName('18-0007')}`, modified: 1 },
      { path: devicePath('18-0008'), modified: 1 },
      { path: stale, modified: null },
    ], { now, activePaths: [active, protectedTemporary] })).toEqual([stale, boundary]);
    expect(planAutomaticBackupTemporaryCleanup('azure', [{ path: stale, modified: 1 }], { now })).toEqual([]);
  });
});

describe('best-effort automatic backup cleanup', () => {
  it('reports list failures without throwing or attempting deletion', async () => {
    const protectedPath = devicePath('18-2305');
    const remove = vi.fn();

    await expect(enforceAutomaticBackupRetention('device', protectedPath, {
      list: async () => { throw new Error('permission denied'); },
      remove,
    })).resolves.toMatchObject({
      complete: false,
      keptPaths: [protectedPath],
      deletedPaths: [],
      issues: [{ operation: 'list', message: 'permission denied' }],
    });
    expect(remove).not.toHaveBeenCalled();
  });

  it('continues deterministic deletes after one fails and never selects the protected archive', async () => {
    const protectedPath = devicePath('18-2305');
    const removed: string[] = [];
    const oldest = devicePath('18-0001');
    const result = await enforceAutomaticBackupRetention('device', protectedPath, {
      list: async () => [
        { path: protectedPath, modified: 1 },
        { path: devicePath('18-0004'), modified: 4 },
        { path: devicePath('18-0003'), modified: 3 },
        { path: devicePath('18-0002'), modified: 2 },
        { path: oldest, modified: 1 },
      ],
      remove: async (path) => {
        removed.push(path);
        if (path === oldest) throw new Error('still open');
      },
    });

    expect(removed).toEqual([oldest, devicePath('18-0002')]);
    expect(removed).not.toContain(protectedPath);
    expect(result).toMatchObject({
      complete: false,
      deletedPaths: [devicePath('18-0002')],
      issues: [{ operation: 'delete', path: oldest, message: 'still open' }],
    });
  });
});

describe('automatic backup storage adapters', () => {
  it('deletes completed and stale temporary files without counting temporary files toward retention', async () => {
    const newest = deviceName('18-2305');
    const now = 10 * AUTOMATIC_BACKUP_TEMP_STALE_AFTER_MS;
    const staleTemporary = temporaryName('18-0005', 'b');
    const activeTemporary = temporaryName('18-0006', 'c');
    fake.nativeEntries = [
      { name: newest, type: 'file', mtime: 4 },
      { name: deviceName('18-0003'), type: 'file', mtime: 3 },
      { name: deviceName('18-0002'), type: 'file', mtime: 2 },
      { name: deviceName('18-0001'), type: 'file', mtime: 1 },
      { name: staleTemporary, type: 'file', mtime: now - AUTOMATIC_BACKUP_TEMP_STALE_AFTER_MS - 1 },
      { name: activeTemporary, type: 'file', mtime: now - AUTOMATIC_BACKUP_TEMP_STALE_AFTER_MS + 1 },
      { name: 'ReelForge-backup-2026-12-18-2304.rfbackup', type: 'file', mtime: 99 },
      { name: 'folder', type: 'directory', mtime: 100 },
    ];

    const result = await retainNativeAutomaticBackups(newest, { now });

    expect(fake.nativeList).toHaveBeenCalledWith(`ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}`);
    expect(fake.nativeRemove).toHaveBeenCalledTimes(2);
    expect(fake.nativeRemove).toHaveBeenCalledWith(devicePath('18-0001'));
    expect(fake.nativeRemove).toHaveBeenCalledWith(
      `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/${staleTemporary}`,
    );
    expect(fake.nativeRemove).not.toHaveBeenCalledWith(
      `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/${activeTemporary}`,
    );
    expect(result.deletedPaths).toEqual([
      devicePath('18-0001'),
      `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/${staleTemporary}`,
    ]);
    expect(result.complete).toBe(true);
  });

  it('cleans stale package-owned temporary writes even before another backup is published', async () => {
    const now = 10 * AUTOMATIC_BACKUP_TEMP_STALE_AFTER_MS;
    const stale = temporaryName('18-0001');
    const recent = temporaryName('18-0002', 'c');
    fake.nativeEntries = [
      { name: stale, type: 'file', mtime: now - AUTOMATIC_BACKUP_TEMP_STALE_AFTER_MS - 1 },
      { name: recent, type: 'file', mtime: now - AUTOMATIC_BACKUP_TEMP_STALE_AFTER_MS + 1 },
      { name: deviceName('18-0000'), type: 'file', mtime: 1 },
      { name: 'ReelForge-automatic-backup-2026-12-18-0003.rfbackup.writing', type: 'file', mtime: 1 },
      { name: 'ReelForge-backup-2026-12-18-0004.rfbackup.writing', type: 'file', mtime: 1 },
      { name: 'ReelForge-backup-2026-12-18-0005.rfbackup', type: 'file', mtime: 1 },
    ];

    await expect(cleanupStaleNativeAutomaticBackupTemps({ now })).resolves.toMatchObject({
      complete: true,
      deletedPaths: [`ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/${stale}`],
      issues: [],
    });
    expect(fake.nativeRemove).toHaveBeenCalledOnce();
    expect(fake.nativeRemove).toHaveBeenCalledWith(`ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/${stale}`);
  });

  it('rejects invalid protected names before listing or deleting package files', async () => {
    const result = await retainNativeAutomaticBackups('../ReelForge-backup-foreign.rfbackup');
    expect(result).toMatchObject({ complete: false, issues: [{ operation: 'ownership' }] });
    expect(fake.nativeList).not.toHaveBeenCalled();
    expect(fake.nativeRemove).not.toHaveBeenCalled();
  });

});
