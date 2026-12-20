import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_BACKUP_SETTINGS_KEY, type AutoBackupSettings } from './autoBackupSettings';
import { CLOUD_STORAGE_KEY } from '../cloud/storage/cloudStorage';
import { AUTOMATIC_BACKUP_NATIVE_DIRECTORY, automaticBackupCloudPath } from './autoBackupRetention';

const harness = vi.hoisted(() => ({
  settings: {
    enabled: true,
    intervalDays: 7,
    destination: 'device',
  } as AutoBackupSettings,
  lastBackupAt: null as number | null,
  incomplete: null as null | { at: number; missing: number },
  native: true,
  actor: 'stable-install' as string | null,
  connection: null as null | { account: string; container: string; containerUrl: string },
  writeBackup: vi.fn(),
  upload: vi.fn(),
  save: vi.fn(),
  retain: vi.fn(),
  cleanup: vi.fn(),
  mark: vi.fn(),
  markIncomplete: vi.fn(),
  hold: vi.fn(),
  releaseWake: vi.fn(),
  claim: vi.fn(),
  releaseActivity: vi.fn(),
  sync: vi.fn(),
  flush: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('./autoBackupSettings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./autoBackupSettings')>()),
  readAutoBackupSettings: () => ({ ...harness.settings }),
}));
vi.mock('./backupReminder', () => ({
  markAutoBackupIncomplete: harness.markIncomplete,
  markAutoBackedUp: harness.mark,
  readIncompleteAutoBackup: () => harness.incomplete,
  readLastAutoBackup: () => harness.lastBackupAt,
  subscribeBackupChanges: () => () => {},
  subscribeIncompleteAutoBackup: () => () => {},
}));
vi.mock('./backupStore', () => ({ appStore: {} }));
vi.mock('../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db')>()),
  currentDurableBackupActor: async () => harness.actor,
}));
vi.mock('./backup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./backup')>()),
  BlobSink: class {
    toBlob() { return new Blob(['backup']); }
  },
  writeBackup: harness.writeBackup,
}));
vi.mock('../cloud/storage/cloudStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cloud/storage/cloudStorage')>()),
  readCloudConnection: () => harness.connection,
  uploadAzureBlobAt: harness.upload,
}));
vi.mock('../platform/device', () => ({ holdWakeLock: harness.hold }));
vi.mock('../platform/native', () => ({ nativeSaveAtomic: harness.save }));
vi.mock('../library/libraryMirror', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../library/libraryMirror')>()),
  syncNativeLibrary: harness.sync,
}));
vi.mock('../shared/util', () => ({ isNativeApp: () => harness.native }));
vi.mock('../../state/editor/store', () => ({ flushSaveChecked: harness.flush, toast: harness.toast }));
vi.mock('./backupActivity', () => ({ claimBackupActivityCoordinated: harness.claim }));
vi.mock('./autoBackupRetention', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./autoBackupRetention')>()),
  cleanupStaleNativeAutomaticBackupTemps: harness.cleanup,
  retainNativeAutomaticBackups: harness.retain,
}));

const {
  automaticBackupSavedMessage,
  runAutomaticBackupIfDue,
  startAutomaticBackupScheduler,
} = await import('./autoBackup');
const { LibraryMirrorPublicationError } = await import('../library/libraryMirror');

const summary = {
  projects: 1,
  folders: 0,
  media: 2,
  clips: 3,
  extras: [],
  missing: 0,
  bytes: 6,
  files: true,
};
const NOW = Date.parse('2026-12-18T23:00:00Z');
const cloudConnection = {
  account: 'account', container: 'container',
  containerUrl: 'https://account.blob.core.windows.net/container?sig=example',
};
const cloudTarget = { host: 'account.blob.core.windows.net', container: 'container' };
const escapedBackupDirectory = AUTOMATIC_BACKUP_NATIVE_DIRECTORY.replaceAll('.', '\\.');

beforeEach(() => {
  vi.clearAllMocks();
  harness.settings = { enabled: true, intervalDays: 7, destination: 'device' };
  harness.lastBackupAt = null;
  harness.incomplete = null;
  harness.native = true;
  harness.actor = 'stable-install';
  harness.connection = null;
  harness.writeBackup.mockResolvedValue(summary);
  harness.save.mockImplementation(async (_blob: Blob, name: string) => `Documents/ReelForge/${name}`);
  harness.upload.mockImplementation(async (_connection: unknown, _blob: Blob, name: string) => ({ blobName: name, size: 6 }));
  harness.cleanup.mockResolvedValue({
    destination: 'device',
    complete: true,
    deletedPaths: [],
    issues: [],
  });
  harness.retain.mockResolvedValue({
    destination: 'device',
    protectedPath: `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/ReelForge-automatic-backup-2026-12-18-2300.rfbackup`,
    complete: true,
    keptPaths: [],
    deletedPaths: [],
    issues: [],
  });
  harness.hold.mockReturnValue(harness.releaseWake);
  harness.claim.mockReturnValue(harness.releaseActivity);
  harness.sync.mockResolvedValue({
    recoveryComplete: true, mirrorPublication: 'unchanged',
    restored: 0, mirrored: false, records: 1,
  });
  harness.flush.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('running an automatic backup', () => {
  it('does not create work while disabled or still within its cadence', async () => {
    harness.settings.enabled = false;
    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toEqual({ kind: 'disabled' });

    harness.settings.enabled = true;
    harness.lastBackupAt = NOW - 1_000;
    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toEqual({ kind: 'not-due' });
    expect(harness.claim).not.toHaveBeenCalled();
  });

  it('uses a persisted incomplete attempt to bound retries across scheduler restarts', async () => {
    harness.incomplete = { at: NOW, missing: 2 };
    harness.lastBackupAt = NOW;

    await expect(runAutomaticBackupIfDue({ now: NOW + 59 * 60 * 1000 }))
      .resolves.toEqual({ kind: 'not-due' });
    expect(harness.claim).not.toHaveBeenCalled();
    expect(harness.writeBackup).not.toHaveBeenCalled();

    await expect(runAutomaticBackupIfDue({ now: NOW + 60 * 60 * 1000 }))
      .resolves.toMatchObject({ kind: 'saved' });
    expect(harness.writeBackup).toHaveBeenCalledOnce();
  });

  it('does not let a future incomplete timestamp stall retries after a clock correction', async () => {
    harness.incomplete = { at: NOW + 365 * 24 * 60 * 60 * 1000, missing: 1 };
    harness.lastBackupAt = NOW;

    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toMatchObject({ kind: 'saved' });
    expect(harness.writeBackup).toHaveBeenCalledOnce();
  });

  it('writes a full backup into the device Backups folder and marks success', async () => {
    const onStart = vi.fn();
    const result = await runAutomaticBackupIfDue({ now: NOW, onStart });

    expect(result).toMatchObject({
      kind: 'saved',
      where: expect.stringMatching(new RegExp(
        `^Documents/ReelForge/${escapedBackupDirectory}/ReelForge-automatic-backup-.+\\.rfbackup$`,
      )),
      summary,
    });
    expect(harness.claim).toHaveBeenCalledWith('automatic');
    expect(onStart).toHaveBeenCalledOnce();
    expect(harness.flush).toHaveBeenCalledTimes(2);
    expect(harness.sync).toHaveBeenCalledWith();
    expect(harness.cleanup).toHaveBeenCalledOnce();
    expect(harness.cleanup.mock.invocationCallOrder[0]).toBeLessThan(harness.sync.mock.invocationCallOrder[0]);
    expect(harness.cleanup.mock.invocationCallOrder[0]).toBeLessThan(harness.writeBackup.mock.invocationCallOrder[0]);
    expect(harness.writeBackup).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ files: true }));
    expect(harness.save).toHaveBeenCalledWith(
      expect.any(Blob),
      expect.stringMatching(new RegExp(`^${escapedBackupDirectory}/ReelForge-automatic-backup-.+\\.rfbackup$`)),
      expect.objectContaining({ signal: undefined }),
    );
    expect(harness.retain).toHaveBeenCalledWith(expect.stringMatching(/^ReelForge-automatic-backup-.+\.rfbackup$/));
    expect(harness.mark).toHaveBeenCalledWith();
    expect(harness.releaseWake).toHaveBeenCalledOnce();
    expect(harness.releaseActivity).toHaveBeenCalledOnce();
  });

  it('uses different device paths after clock rollback and across independent runs', async () => {
    await runAutomaticBackupIfDue({ now: NOW });
    await runAutomaticBackupIfDue({ now: NOW - 365 * 24 * 60 * 60 * 1000 });
    await runAutomaticBackupIfDue({ now: NOW });

    const paths = harness.save.mock.calls.map((call) => call[1] as string);
    expect(new Set(paths).size).toBe(paths.length);
    expect(harness.retain.mock.calls.map(([name]) => `${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/${name}`))
      .toEqual(expect.arrayContaining(paths));
  });

  it('continues saving when stale temporary cleanup could not complete', async () => {
    harness.cleanup.mockResolvedValue({
      destination: 'device',
      complete: false,
      deletedPaths: [],
      issues: [{ operation: 'list', message: 'permission denied' }],
    });

    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toMatchObject({ kind: 'saved' });
    expect(harness.writeBackup).toHaveBeenCalledOnce();
    expect(harness.save).toHaveBeenCalledOnce();
  });

  it('does not mark or prune backups when device publication fails', async () => {
    harness.save.mockRejectedValueOnce(new Error('rename failed'));
    await expect(runAutomaticBackupIfDue({ now: NOW })).rejects.toThrow('rename failed');
    expect(harness.mark).not.toHaveBeenCalled();
    expect(harness.retain).not.toHaveBeenCalled();
  });

  it('uploads to connected direct Azure storage instead of a local file', async () => {
    harness.settings.destination = 'cloud';
    harness.settings.cloudTarget = cloudTarget;
    harness.connection = cloudConnection;

    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toMatchObject({
      kind: 'saved',
      where: `account/container/${automaticBackupCloudPath(new Date(NOW), 7, 'stable-install')}`,
    });
    expect(harness.upload).toHaveBeenCalledWith(
      harness.connection,
      expect.any(Blob),
      expect.stringMatching(/^reelforge\/backups\/automatic\/stable-install\/slot-[0-2]\.rfbackup$/),
      expect.objectContaining({ signal: undefined }),
    );
    expect(harness.save).not.toHaveBeenCalled();
    expect(harness.cleanup).not.toHaveBeenCalled();
    expect(harness.retain).not.toHaveBeenCalled();
  });

  it('does not upload when no durable installation identity can be verified', async () => {
    harness.settings.destination = 'cloud';
    harness.settings.cloudTarget = cloudTarget;
    harness.connection = cloudConnection;
    harness.actor = null;

    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toMatchObject({ kind: 'unavailable' });
    expect(harness.writeBackup).not.toHaveBeenCalled();
    expect(harness.upload).not.toHaveBeenCalled();
  });

  it('reports unavailable destinations without assembling an archive', async () => {
    harness.native = false;
    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toMatchObject({ kind: 'unavailable' });
    expect(harness.writeBackup).not.toHaveBeenCalled();
    expect(harness.releaseActivity).toHaveBeenCalledOnce();
  });

  it('yields when another backup or restore owns the pipeline', async () => {
    harness.claim.mockReturnValue(null);
    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toEqual({ kind: 'busy' });
    expect(harness.writeBackup).not.toHaveBeenCalled();
  });

  it('rechecks the due time after acquiring the cross-tab claim', async () => {
    harness.claim.mockImplementation(async () => {
      harness.lastBackupAt = NOW;
      return harness.releaseActivity;
    });
    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toEqual({ kind: 'not-due' });
    expect(harness.writeBackup).not.toHaveBeenCalled();
    expect(harness.releaseActivity).toHaveBeenCalledOnce();
  });

  it('releases its activity and wake lock when the editor cannot flush', async () => {
    harness.flush.mockRejectedValue(new Error('storage full'));

    await expect(runAutomaticBackupIfDue({ now: NOW })).rejects.toThrow('storage full');
    expect(harness.writeBackup).not.toHaveBeenCalled();
    expect(harness.releaseWake).toHaveBeenCalledOnce();
    expect(harness.releaseActivity).toHaveBeenCalledOnce();
  });

  it('does not back up before recovery completes', async () => {
    harness.sync.mockResolvedValue({
      recoveryComplete: false, mirrorPublication: 'not-attempted',
      restored: 0, mirrored: false, records: 0, warning: 'Recovery could not be read',
    });
    await expect(runAutomaticBackupIfDue({ now: NOW })).rejects.toThrow('Recovery could not be read');
    expect(harness.writeBackup).not.toHaveBeenCalled();
    expect(harness.mark).not.toHaveBeenCalled();
  });

  it('flushes edits again after the recovery sync before assembling the archive', async () => {
    let editPending = false;
    harness.flush.mockImplementation(async () => { editPending = false; });
    harness.sync.mockImplementation(async () => {
      editPending = true;
      return {
        recoveryComplete: true, mirrorPublication: 'unchanged',
        restored: 0, mirrored: false, records: 1,
      };
    });
    harness.writeBackup.mockImplementation(async () => {
      expect(editPending).toBe(false);
      return summary;
    });

    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toMatchObject({ kind: 'saved' });
    expect(harness.flush).toHaveBeenCalledTimes(2);
    expect(harness.flush.mock.invocationCallOrder[1]).toBeLessThan(harness.writeBackup.mock.invocationCallOrder[0]);
  });

  it('lets cancellation release the backup without cancelling the shared recovery', async () => {
    let finish!: (value: unknown) => void;
    const recovery = new Promise((resolve) => { finish = resolve; });
    harness.sync.mockReturnValue(recovery);
    const controller = new AbortController();
    const run = runAutomaticBackupIfDue({ now: NOW, signal: controller.signal });
    await vi.waitFor(() => expect(harness.sync).toHaveBeenCalledWith());
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(harness.releaseActivity).toHaveBeenCalledOnce();
    expect(harness.writeBackup).not.toHaveBeenCalled();
    finish({ recoveryComplete: true });
    await expect(recovery).resolves.toEqual({ recoveryComplete: true });
  });

  it('waits for Documents permission and explains it in plain language', async () => {
    harness.sync.mockResolvedValue({
      recoveryComplete: false, mirrorPublication: 'not-attempted', permissionRequired: true,
      restored: 0, mirrored: false, records: 0,
    });
    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toMatchObject({
      kind: 'unavailable', message: expect.stringContaining('Allow an extra copy'),
    });
    harness.sync.mockResolvedValue({
      recoveryComplete: false, mirrorPublication: 'not-attempted', permissionRequired: true,
      restored: 0, mirrored: false, records: 0, warning: 'Documents access is denied.',
    });
    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toMatchObject({
      kind: 'unavailable', message: expect.stringContaining('extra safety copy in Documents'),
    });
    expect(harness.writeBackup).not.toHaveBeenCalled();
    expect(harness.mark).not.toHaveBeenCalled();
  });

  it('permits a backup when recovery succeeded but mirror publication failed', async () => {
    harness.sync.mockRejectedValue(new LibraryMirrorPublicationError(new Error('Documents full'), true, 'failed', 0, 1));
    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toMatchObject({ kind: 'saved' });
    expect(harness.mark).toHaveBeenCalledOnce();
  });

  it('does not ignore publication errors if recovery was incomplete', async () => {
    harness.sync.mockRejectedValue(new LibraryMirrorPublicationError(new Error('Documents full'), false, 'failed', 0, 1));
    await expect(runAutomaticBackupIfDue({ now: NOW })).rejects.toThrow('Documents full');
    expect(harness.writeBackup).not.toHaveBeenCalled();
  });

  it('does not upload if the destination changes while the archive is being assembled', async () => {
    harness.settings.destination = 'cloud';
    harness.settings.cloudTarget = cloudTarget;
    harness.connection = cloudConnection;
    harness.writeBackup.mockImplementation(async () => {
      harness.connection = { ...cloudConnection, account: 'other', containerUrl: 'https://other.blob.core.windows.net/container?sig=example' };
      return summary;
    });

    await expect(runAutomaticBackupIfDue({ now: NOW })).rejects.toMatchObject({ name: 'AbortError' });
    expect(harness.upload).not.toHaveBeenCalled();
    expect(harness.mark).not.toHaveBeenCalled();
  });
  it('does not upload to a cloud destination not approved by the schedule', async () => {
    harness.settings.destination = 'cloud';
    harness.settings.cloudTarget = { host: 'other.blob.core.windows.net', container: 'container' };
    harness.connection = cloudConnection;
    await expect(runAutomaticBackupIfDue({ now: NOW })).resolves.toMatchObject({ kind: 'unavailable' });
    expect(harness.writeBackup).not.toHaveBeenCalled();
    expect(harness.upload).not.toHaveBeenCalled();
  });

  it('aborts while a shared recovery sync is still pending', async () => {
    harness.sync
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue({
        recoveryComplete: true, mirrorPublication: 'unchanged',
        restored: 0, mirrored: false, records: 1,
      });
    const controller = new AbortController();
    const run = runAutomaticBackupIfDue({ now: NOW, signal: controller.signal });
    await vi.waitFor(() => expect(harness.sync).toHaveBeenCalledOnce());

    controller.abort();

    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(harness.writeBackup).not.toHaveBeenCalled();
    expect(harness.releaseActivity).toHaveBeenCalledOnce();
  });
});
describe('automatic scheduler', () => {
  function installEvents() {
    const doc = new EventTarget();
    Object.defineProperty(doc, 'visibilityState', { value: 'visible', configurable: true });
    const localStorage = {};
    const sessionStorage = {};
    const browser = Object.assign(new EventTarget(), { localStorage, sessionStorage });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', browser);
    return { doc, browser, localStorage, sessionStorage };
  }

  function dispatchStorage(target: EventTarget, key: string | null, storageArea: object) {
    target.dispatchEvent(Object.assign(new Event('storage'), { key, storageArea }));
  }

  it('does not save an archive with missing referenced files', async () => {
    installEvents();
    harness.writeBackup.mockResolvedValue({ ...summary, missing: 2 });
    const stop = startAutomaticBackupScheduler();
    await vi.waitFor(() => expect(harness.toast).toHaveBeenCalledWith(
      expect.stringContaining('2 files are missing'), 'error',
    ));
    expect(harness.markIncomplete).toHaveBeenCalledWith(2);
    expect(harness.mark).not.toHaveBeenCalled();
    expect(harness.save).not.toHaveBeenCalled();
    expect(harness.upload).not.toHaveBeenCalled();
    stop();
  });

  it('warns when old Android automatic backups could not be removed', async () => {
    installEvents();
    harness.retain.mockResolvedValue({
      destination: 'device',
      protectedPath: `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/new.rfbackup`,
      complete: false,
      keptPaths: [`ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/new.rfbackup`],
      deletedPaths: [],
      issues: [],
    });
    const stop = startAutomaticBackupScheduler();
    await vi.waitFor(() => expect(harness.toast).toHaveBeenCalledWith(
      expect.stringContaining('older automatic device backups could not all be removed'), 'error',
    ));
    stop();
  });

  it('describes cleanup failures without hiding the saved archive', () => {
    expect(automaticBackupSavedMessage(`Documents/ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/new.rfbackup`, 0, {
      destination: 'device',
      protectedPath: `ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/new.rfbackup`,
      complete: false,
      keptPaths: [],
      deletedPaths: [],
      issues: [],
    })).toMatch(/new backup was preserved/i);
  });

  it('describes missing files generically when a saved archive is incomplete', () => {
    expect(automaticBackupSavedMessage(`Documents/ReelForge/${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/new.rfbackup`, 1))
      .toMatch(/1 file is missing, so some content may not fully restore/i);
  });

  it('aborts an active run when the schedule is disabled', async () => {
    const { browser, localStorage } = installEvents();
    let finish!: () => void;
    harness.flush.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const stop = startAutomaticBackupScheduler();
    await vi.waitFor(() => expect(harness.flush).toHaveBeenCalledOnce());
    harness.settings.enabled = false;
    dispatchStorage(browser, AUTO_BACKUP_SETTINGS_KEY, localStorage);
    finish();
    await vi.waitFor(() => expect(harness.releaseActivity).toHaveBeenCalledOnce());
    expect(harness.writeBackup).not.toHaveBeenCalled();
    stop();
  });

  it('aborts an active upload when the cloud connection is disconnected in another tab', async () => {
    const { browser, localStorage, sessionStorage } = installEvents();
    harness.settings.destination = 'cloud';
    harness.settings.cloudTarget = cloudTarget;
    harness.connection = cloudConnection;
    harness.upload.mockImplementation((_connection, _blob, _name, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')));
    }));
    const stop = startAutomaticBackupScheduler();
    await vi.waitFor(() => expect(harness.upload).toHaveBeenCalledOnce());
    const signal = harness.upload.mock.calls[0][3].signal as AbortSignal;
    dispatchStorage(browser, CLOUD_STORAGE_KEY, sessionStorage);
    expect(signal.aborted).toBe(false);
    harness.connection = null;
    dispatchStorage(browser, CLOUD_STORAGE_KEY, localStorage);
    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => expect(harness.releaseActivity).toHaveBeenCalled());
    expect(harness.mark).not.toHaveBeenCalled();
    stop();
  });

  it('aborts a captured SAS upload and revalidates a cross-tab replacement', async () => {
    const { browser, localStorage } = installEvents();
    harness.settings.destination = 'cloud';
    harness.settings.cloudTarget = cloudTarget;
    harness.connection = cloudConnection;
    const replacement = {
      ...cloudConnection,
      containerUrl: cloudConnection.containerUrl.replace('example', 'replacement'),
    };
    let first = true;
    harness.upload.mockImplementation((_connection, _blob, name, options) => {
      if (first) {
        first = false;
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')));
        });
      }
      return Promise.resolve({ blobName: name, size: 6 });
    });

    const stop = startAutomaticBackupScheduler();
    await vi.waitFor(() => expect(harness.upload).toHaveBeenCalledOnce());
    const signal = harness.upload.mock.calls[0][3].signal as AbortSignal;
    harness.connection = replacement;
    dispatchStorage(browser, CLOUD_STORAGE_KEY, localStorage);

    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => expect(harness.upload).toHaveBeenCalledTimes(2));
    expect(harness.upload.mock.calls[0][0]).toBe(cloudConnection);
    expect(harness.upload.mock.calls[1][0]).toBe(replacement);
    await vi.waitFor(() => expect(harness.mark).toHaveBeenCalledOnce());
    stop();
  });

  it('aborts an active upload when another tab clears local storage', async () => {
    const { browser, localStorage, sessionStorage } = installEvents();
    harness.settings.destination = 'cloud';
    harness.settings.cloudTarget = cloudTarget;
    harness.connection = cloudConnection;
    harness.upload.mockImplementation((_connection, _blob, _name, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')));
    }));

    const stop = startAutomaticBackupScheduler();
    await vi.waitFor(() => expect(harness.upload).toHaveBeenCalledOnce());
    const signal = harness.upload.mock.calls[0][3].signal as AbortSignal;
    dispatchStorage(browser, null, sessionStorage);
    expect(signal.aborted).toBe(false);
    harness.settings.enabled = false;
    harness.connection = null;
    dispatchStorage(browser, null, localStorage);

    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => expect(harness.releaseActivity).toHaveBeenCalled());
    expect(harness.upload).toHaveBeenCalledOnce();
    expect(harness.mark).not.toHaveBeenCalled();
    stop();
  });

  it('keeps failure backoff across visibility and online events', async () => {
    const { doc, browser } = installEvents();
    harness.flush.mockRejectedValue(new Error('storage full'));
    const stop = startAutomaticBackupScheduler();
    await vi.waitFor(() => expect(harness.toast).toHaveBeenCalledWith(expect.stringContaining('failed'), 'error'));
    doc.dispatchEvent(new Event('visibilitychange'));
    browser.dispatchEvent(new Event('online'));
    await Promise.resolve();
    expect(harness.flush).toHaveBeenCalledOnce();
    stop();
  });
});
