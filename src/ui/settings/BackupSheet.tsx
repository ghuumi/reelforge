/**
 * Backup/restore state machine. Long operations report through one cancellable job,
 * retain partially completed restore results, and keep close disabled until abort
 * cleanup or the operation settles; local save/share and connected-storage upload
 * paths diverge only after a valid backup blob has been assembled.
 */
import { ArchiveRestore, CloudUpload, DatabaseBackup, FolderOpen, FolderSearch, Share } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  BACKUP_EXTENSION,
  BACKUP_MIME,
  BackupError,
  BlobSink,
  backupFileName,
  estimateBackup,
  openBackup,
  restoreBackup,
  writeBackup,
  type BackupEstimate,
  type BackupIndex,
  type BackupSummary,
  type ExtraCount,
  type OpenedBackup,
  type RestoreSummary,
} from '../../lib/backup/backup';
import { isAbortError } from '../../lib/shared/abort';
import { backupChangeRevision, incompleteAutoBackupRevision, markBackedUp, readIncompleteAutoBackup, readLastBackup, subscribeBackupChanges, subscribeIncompleteAutoBackup } from '../../lib/backup/backupReminder';
import { appStore } from '../../lib/backup/backupStore';
import { claimBackupActivityCoordinated } from '../../lib/backup/backupActivity';
import {
  AUTO_BACKUP_INTERVALS,
  autoBackupCloudTarget,
  autoBackupIntervalLabel,
  autoBackupSettingsRevision,
  isAutoBackupCloudApproved,
  readAutoBackupSettings,
  saveAutoBackupSettings,
  subscribeAutoBackupSettings,
  type AutoBackupDestination,
} from '../../lib/backup/autoBackupSettings';
import { BUILD_ID } from '../../lib/build';
import {
  cloudConnectionRevision,
  parseAzureContainerUrl,
  readCloudConnection,
  saveCloudConnection,
  subscribeCloudConnection,
  uploadAzureBlob,
  type AzureBlobConnection,
} from '../../lib/cloud/storage/cloudStorage';
import { holdWakeLock, pickFiles } from '../../lib/platform/device';
import { errorMessage } from '../../lib/shared/errors';
import { haptic } from '../../lib/platform/haptics';
import { claimLegacyMoveConsumer, pendingLegacyMove, subscribeLegacyMove, takeLegacyMove } from '../../lib/legacy/legacyMove';
import { nativeOtherInstalls, openNativeInstall, type NativeOtherInstall } from '../../lib/platform/native';
import { ago, downloadBlob, formatBytes, isNativeApp } from '../../lib/shared/util';
import { recoverFromNativeFolder, type FolderRecoverySummary } from '../../lib/library/folderRecovery';
import { flushSaveChecked, toast } from '../../state/editor/store';
import { Progress, Sheet, Toggle } from '../shared/common';
import { LegacyBrowserHelp } from './LegacyBrowserHelp';

type Job = 'backup' | 'check' | 'restore' | 'share' | 'recover';

const BUSY: Record<Job, string> = {
  backup: 'Your backup is still saving or uploading — tap Cancel to stop',
  check: 'Still checking the file — tap Cancel to stop',
  restore: 'Your backup is still being restored — tap Cancel to stop',
  share: 'Still getting your backup ready — tap Cancel to stop',
  recover: 'Still bringing back projects from the folder — tap Cancel to stop',
};

/** A backup that was made in this sheet. */
interface Saved {
  summary: BackupSummary;
  blob: Blob;
  name: string;
  /** local path or cloud destination; null for a download, or a backup that was only shared */
  where: string | null;
  shared: boolean;
  uploaded: boolean;
}

type Retry =
  | { kind: 'backup'; destination: 'local' | 'cloud' }
  | { kind: 'pick' }
  | { kind: 'recover' }
  | { kind: 'restore'; opened: OpenedBackup; name: string }
  | { kind: 'share'; saved: Saved };

type View =
  | { kind: 'home' }
  | { kind: 'running'; job: Job; label: string; progress: number | null; stopping: boolean }
  | { kind: 'preview'; opened: OpenedBackup; name: string }
  | { kind: 'saved'; saved: Saved }
  | { kind: 'restored'; opened: OpenedBackup; name: string; summary: RestoreSummary | null; connectionWarning?: string }
  | { kind: 'recovered'; summary: FolderRecoverySummary | null }
  | { kind: 'error'; title: string; message: string; retry: Retry | null; shareInstead: Saved | null };

/** What a running job gets: its cancel signal, and a way to report how far it is (null: can't say). */
interface JobContext {
  signal: AbortSignal;
  show(progress: number | null, label?: string): void;
}

/** Device-local cadence and destination controls for the foreground automatic scheduler. */
function AutomaticBackupSettings({ cloud }: { cloud: AzureBlobConnection | null }) {
  useSyncExternalStore(subscribeAutoBackupSettings, autoBackupSettingsRevision, autoBackupSettingsRevision);
  const native = isNativeApp();
  const settings = readAutoBackupSettings();
  const cloudTarget = autoBackupCloudTarget(cloud);
  const cloudAvailable = !!cloudTarget;
  const hasDestination = native || cloudAvailable;

  const save = (next: typeof settings) => {
    try {
      saveAutoBackupSettings(next);
    } catch (error) {
      console.error('Could not save automatic backup settings', error);
      toast('Could not save automatic backup settings. Allow site storage and try again.', 'error');
    }
  };
  const destinationAvailable = (destination: AutoBackupDestination) =>
    destination === 'device' ? native : cloudAvailable;
  const displayedDestination = settings.enabled || destinationAvailable(settings.destination)
    ? settings.destination
    : native
      ? 'device'
      : 'cloud';
  const toggle = (enabled: boolean) => {
    if (!enabled) {
      save({ ...settings, enabled: false });
      return;
    }
    const destination = destinationAvailable(settings.destination)
      ? settings.destination
      : native
        ? 'device'
        : 'cloud';
    save({ ...settings, enabled: true, destination, cloudTarget: destination === 'cloud' ? cloudTarget ?? undefined : undefined });
  };
  const waitingForDestination = settings.enabled && !destinationAvailable(settings.destination);
  const needsCloudApproval = settings.enabled && settings.destination === 'cloud' &&
    cloudAvailable && !isAutoBackupCloudApproved(settings, cloud);
  const showSchedule = settings.enabled || hasDestination;

  return (
    <section className="auto-backup-settings" aria-label="Automatic backups">
      <h3 className="section-title">Automatic backups</h3>
      <Toggle
        checked={settings.enabled}
        onChange={toggle}
        disabled={!settings.enabled && !hasDestination}
        label="Back up automatically"
        hint={settings.enabled
          ? autoBackupIntervalLabel(settings.intervalDays)
          : hasDestination
            ? 'Run on a schedule while Reelly? is open'
            : 'Available in the Android app or with direct Azure storage'}
      />
      {showSchedule && (
        <div className="auto-backup-fields">
          <label className="field">
            <span className="field-label">Frequency</span>
            <select
              className="input"
              value={settings.intervalDays}
              onChange={(event) => save({ ...settings, intervalDays: Number(event.target.value) as typeof settings.intervalDays })}
            >
              {AUTO_BACKUP_INTERVALS.map((days) => (
                <option key={days} value={days}>{autoBackupIntervalLabel(days)}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Save to</span>
            <select
              className="input"
              value={displayedDestination}
              onChange={(event) => {
                const destination = event.target.value as AutoBackupDestination;
                save({ ...settings, destination, cloudTarget: destination === 'cloud' && settings.enabled ? cloudTarget ?? undefined : undefined });
              }}
            >
              <option value="device" disabled={!native}>Documents on this device</option>
              <option value="cloud" disabled={!cloudAvailable}>Connected Azure storage</option>
            </select>
          </label>
        </div>
      )}
      {showSchedule && (
        <p className="note">
          Automatic backups include all projects, portable settings, media and library assets. Reelly? checks
          while it is open and keeps the screen awake when a due backup starts. The schedule itself stays on
          this device and is not transferred by a backup. Up to three automatic copies are kept; manual
          backups are never removed by this cleanup.
        </p>
      )}
      {showSchedule && cloudTarget && (
        <p className="note">
          Connected Azure destination: {cloudTarget.host}/{cloud?.container}. Enabling or selecting Azure
          for automatic backups approves this destination.
        </p>
      )}
      {waitingForDestination && (
        <p className="error-text" role="alert">
          {settings.destination === 'cloud'
            ? 'Reconnect the direct Azure storage account to continue automatic backups.'
            : 'Automatic backups to device storage need the Android app. Choose Azure or turn automatic backups off.'}
        </p>
      )}
      {needsCloudApproval && cloudTarget && (
        <p className="error-text" role="alert">
          Automatic backups are paused. Approve {cloudTarget.host}/{cloud?.container} before uploads resume.{' '}
          <button type="button" onClick={() => save({ ...settings, cloudTarget })}>Approve this Azure destination</button>
        </p>
      )}
    </section>
  );
}

/** Converts storage/background failures into actionable, user-facing backup messages. */
function describe(e: unknown): string {
  if (e instanceof BackupError) return e.message;
  const msg = errorMessage(e);
  const name = (e as { name?: string } | null)?.name;
  if (name === 'QuotaExceededError' || /quota|no space|not enough space|ENOSPC|disk full|storage full/i.test(msg)) {
    return 'There isn’t enough free space on this phone. Free some up and try again.';
  }
  if (/reclaim|background|inactiv/i.test(msg)) return 'Reelly? went into the background. Keep it open and try again.';
  return msg || 'Something went wrong.';
}

/** Formats backup metadata in the user's locale for restore previews. */
const when = (t: number) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** Maps the discriminated workflow state to the sheet's current accessible title. */
function titleOf(v: View): string {
  switch (v.kind) {
    case 'running':
      return v.job === 'backup' ? 'Backing up' : v.job === 'share' ? 'Getting ready to share' : v.job === 'check' ? 'Checking the backup' : v.job === 'recover' ? 'Recovering' : 'Restoring';
    case 'preview':
      return 'Restore a backup';
    case 'saved':
      return v.saved.uploaded ? 'Backup uploaded' : v.saved.where ? 'Backup saved' : v.saved.shared ? 'Backup shared' : 'Backup downloaded';
    case 'restored':
      return v.summary ? 'Restore finished' : 'Restore stopped';
    case 'recovered':
      return v.summary ? 'Recovery finished' : 'Recovery stopped';
    default:
      return 'Back up and restore';
  }
}

/** Presents a compact ordered set of backup or restore summary counts. */
function Rows({ rows }: { rows: [string, string | number][] }) {
  return (
    <div className="stats">
      {rows.map(([label, value]) => (
        <p key={label} className="stat-row">
          <span>{label}</span>
          <span>{value}</span>
        </p>
      ))}
    </div>
  );
}

/** Shapes a common summary row list, omitting file counts for metadata-only backups. */
function backupRows(
  s: { projects: number; media: number; clips: number; extras: ExtraCount[] },
  files: boolean,
  size: string | null,
): [string, string | number][] {
  const rows: [string, string | number][] = [['Projects', s.projects]];
  // A backup made without files has none to count.
  if (files) rows.push(['Videos, photos and audio', s.media], ['Library assets', s.clips]);
  for (const { label, count } of s.extras) if (count > 0) rows.push([label, count]);
  if (size) rows.push(['Size', size]);
  return rows;
}

/** What a backup holds for the features this build keeps data for, and how many of its sections are for ones it doesn't have. */
function extrasOf(index: BackupIndex): { counts: ExtraCount[]; unsupported: number } {
  const known = new Set((appStore.extras ?? []).map((e) => e.id));
  const sections = Object.entries(index.extras ?? {});
  return { counts: sections.flatMap(([id, e]) => (known.has(id) ? e.counts : [])), unsupported: sections.filter(([id]) => !known.has(id)).length };
}

/** Says that part of a backup can't be restored here, as it is for a feature this version of the app doesn't have. */
function UnsupportedNote({ n, done }: { n: number; done: boolean }) {
  if (n <= 0) return null;
  return (
    <p className="note">
      Part of this backup is for a feature that isn’t in this version of Reelly?, so it {done ? 'wasn’t' : 'won’t be'} restored. It stays in the file for the version that made it.
    </p>
  );
}

/** Explains unavailable source files without treating the whole backup as invalid. */
function MissingNote({ n }: { n: number }) {
  if (n <= 0) return null;
  return (
    <p className="note">
      {n} referenced {n === 1 ? 'file isn’t' : 'files aren’t'} on this phone any more, so {n === 1 ? 'it' : 'they'} can’t be backed up.
    </p>
  );
}

interface Props {
  onClose: () => void;
  /** called whenever a restore may have changed what's on the phone, including a stopped or failed one */
  onRestored: () => void;
  /** called when a backup has been saved or shared */
  onBackedUp: () => void;
  /** Android: open the folder picker for recovery as soon as the sheet opens */
  recoverOnOpen?: boolean;
}

/**
 * Drives estimate, save/upload, share, file-check, and restore branches from one View
 * discriminant. Callbacks inform Home that its project/clip lists or backup reminder
 * may need to refresh, even after a partial or cancelled restore.
 */
export function BackupSheet({ onClose, onRestored, onBackedUp, recoverOnOpen = false }: Props) {
  const native = isNativeApp();
  useSyncExternalStore(subscribeCloudConnection, cloudConnectionRevision, cloudConnectionRevision);
  const cloud = readCloudConnection();
  const [view, setView] = useState<View>({ kind: 'home' });
  const [withFiles, setWithFiles] = useState(true);
  const [importSas, setImportSas] = useState(false);
  const [otherInstalls, setOtherInstalls] = useState<NativeOtherInstall[]>([]);
  const [legacyError, setLegacyError] = useState('');
  const [estimate, setEstimate] = useState<BackupEstimate | 'unreadable' | null>(null);
  const [lastBackup, setLastBackup] = useState<number | null>(() => readLastBackup());
  const backupRevision = useSyncExternalStore(subscribeBackupChanges, backupChangeRevision, backupChangeRevision);
  useSyncExternalStore(subscribeIncompleteAutoBackup, incompleteAutoBackupRevision, incompleteAutoBackupRevision);
  const incompleteAutoBackup = readIncompleteAutoBackup();
  // Only one job at a time. It stays set until the job has finished, even after Cancel, so a new one
  // can't start while the old one is still tidying up after itself.
  const ctl = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const pickTaps = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      ctl.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!native) return;
    let live = true;
    void nativeOtherInstalls().then((installs) => {
      if (live) setOtherInstalls(installs);
    }).catch((error: unknown) => {
      console.warn('Could not check for other ReelForge or Reelly? apps', error);
      if (live) setLegacyError('Could not check for other ReelForge or Reelly? apps on this phone.');
    });
    return () => { live = false; };
  }, [native]);

  useEffect(() => setLastBackup(readLastBackup()), [backupRevision]);

  const openInstall = async (install: NativeOtherInstall) => {
    try {
      if (!(await openNativeInstall(install.package))) setLegacyError(`${install.label} is no longer installed. Open it from Android’s app list if you still have it.`);
    } catch (error) {
      setLegacyError(errorMessage(error, `Could not open ${install.label}.`));
    }
  };

  const atHome = view.kind === 'home';
  useEffect(() => {
    if (!atHome) return;
    const ac = new AbortController();
    setEstimate(null);
    estimateBackup(appStore, withFiles, ac.signal).then(
      (e) => {
        if (!ac.signal.aborted) setEstimate(e);
      },
      (e) => {
        if (ac.signal.aborted) return;
        console.error(e);
        setEstimate('unreadable');
      },
    );
    return () => ac.abort();
  }, [atHome, withFiles]);

  /**
   * Serializes one job, owns its AbortController/wake lock, forwards progress, and
   * only publishes the result while this sheet remains mounted.
   */
  const run = (job: Job, label: string, work: (ctx: JobContext) => Promise<View>) => {
    if (ctl.current) return;
    const ac = new AbortController();
    ctl.current = ac;
    let text = label;
    /** Publishes normalized job progress/text only while the owning sheet is mounted. */
    const show = (progress: number | null, next?: string) => {
      if (next) text = next;
      if (mounted.current) setView({ kind: 'running', job, label: text, progress, stopping: ac.signal.aborted });
    };
    void (async () => {
      let releaseActivity: (() => void) | null = null;
      let releaseWakeLock = () => {};
      try {
        releaseActivity = await claimBackupActivityCoordinated('manual');
        if (ac.signal.aborted || !mounted.current) return;
        if (!releaseActivity) {
          toast('Another backup or restore is already running. Keep Reelly? open until it finishes.', 'info');
          return;
        }
        show(null);
        releaseWakeLock = holdWakeLock();
        let next: View;
        try {
          next = await work({ signal: ac.signal, show });
        } catch (e) {
          console.error(e);
          next = { kind: 'error', title: 'Something went wrong', message: describe(e), retry: null, shareInstead: null };
        }
        if (mounted.current) setView(next);
      } catch (e) {
        console.error(e);
        if (mounted.current) {
          setView({ kind: 'error', title: 'Could not start backup', message: describe(e), retry: null, shareInstead: null });
        }
      } finally {
        releaseWakeLock();
        releaseActivity?.();
        ctl.current = null;
      }
    })();
  };

  /** Requests cooperative cancellation while keeping the sheet busy during cleanup. */
  const cancel = () => {
    const ac = ctl.current;
    if (!ac || ac.signal.aborted) return;
    ac.abort();
    setView((v) => (v.kind === 'running' ? { ...v, stopping: true } : v));
  };

  /** Records a completed save/share for reminder scheduling and updates Home state. */
  const markDone = () => {
    markBackedUp();
    if (mounted.current) setLastBackup(readLastBackup());
    onBackedUp();
  };

  /**
   * Estimates nothing at save time; builds the selected backup into memory, saves or
   * downloads it by platform, and retains the blob as a share fallback on native save
   * failure.
   */
  const saveBackup = (destination: 'local' | 'cloud') =>
    run('backup', 'Reading your projects…', async ({ signal, show }) => {
      const files = withFiles;
      let built: { summary: BackupSummary; blob: Blob; name: string } | null = null;
      try {
        await flushSaveChecked();
        const sink = new BlobSink();
        const summary = await writeBackup(appStore, sink, { files, build: BUILD_ID, signal, onProgress: (_, text) => show(null, text) });
        const blob = sink.toBlob();
        const name = backupFileName(files);
        built = { summary, blob, name };
        let where: string | null = null;
        let uploaded = false;
        if (destination === 'cloud') {
          if (!cloud) throw new Error('Connect a storage account in Settings before uploading a backup.');
          show(0, 'Uploading to Azure…');
          const result = await uploadAzureBlob(cloud, blob, name, {
            folder: 'backups',
            signal,
            onProgress: ({ uploaded, total }) => show(total ? uploaded / total : null, 'Uploading to Azure…'),
            onRetry: () => show(null, 'Connection dropped. Reconnecting…'),
          });
          where = `${cloud.account}/${cloud.container}/${result.blobName}`;
          uploaded = true;
        } else if (native) {
          const { nativeSave } = await import('../../lib/platform/native');
          show(0, 'Saving to your phone…');
          where = await nativeSave(blob, name, { signal, onProgress: (n) => show(blob.size ? n / blob.size : 1) });
        } else {
          downloadBlob(blob, name);
        }
        markDone();
        haptic('medium');
        return { kind: 'saved', saved: { ...built, where, shared: false, uploaded } };
      } catch (e) {
        if (isAbortError(e)) return { kind: 'home' };
        console.error(e);
        return {
          kind: 'error',
          title: destination === 'cloud' ? 'Couldn’t upload the backup' : 'Couldn’t save the backup',
          message: describe(e),
          retry: { kind: 'backup', destination },
          // The backup itself was fine: sharing doesn't need a place to save it.
          shareInstead: native && built ? { ...built, where: null, shared: false, uploaded: false } : null,
        };
      }
    });

  /** Shares an already validated backup and preserves it as the retry target on failure. */
  const share = (saved: Saved) =>
    run('share', 'Getting your backup ready…', async ({ signal, show }) => {
      try {
        const { nativeShare } = await import('../../lib/platform/native');
        const file = new File([saved.blob], saved.name, { type: BACKUP_MIME });
        const result = await nativeShare(file, 'Reelly? backup', { signal, onProgress: (n) => show(saved.blob.size ? n / saved.blob.size : 1) });
        if (result === 'shared') markDone();
        return { kind: 'saved', saved: { ...saved, shared: saved.shared || result === 'shared' } };
      } catch (e) {
        if (isAbortError(e)) return { kind: 'saved', saved };
        console.error(e);
        return { kind: 'error', title: 'Couldn’t share the backup', message: describe(e), retry: { kind: 'share', saved }, shareInstead: null };
      }
    });

  /**
   * Restores an opened archive additively. The finally callback refreshes Home even
   * for cancellation/failure because earlier records may already have been written.
   */
  const restore = (opened: OpenedBackup, name: string) =>
    run('restore', 'Getting ready…', async ({ signal, show }) => {
      try {
        const summary = await restoreBackup(opened, appStore, { signal, onProgress: (p, text) => show(p, text) });
        let connectionWarning: string | undefined;
        if (importSas && opened.legacySas && !readCloudConnection()) {
          try {
            const parsed = parseAzureContainerUrl(opened.legacySas.url);
            saveCloudConnection({ ...parsed, connectedAt: opened.legacySas.connectedAt ?? parsed.connectedAt }, opened.legacySas.remembered);
          } catch (error) {
            connectionWarning = `The data was restored, but the Azure connection could not be saved: ${describe(error)}`;
          }
        }
        haptic('medium');
        return { kind: 'restored', opened, name, summary, ...(connectionWarning ? { connectionWarning } : {}) };
      } catch (e) {
        if (isAbortError(e)) return { kind: 'restored', opened, name, summary: null };
        console.error(e);
        return {
          kind: 'error',
          title: 'Couldn’t restore the backup',
          message: `${describe(e)} Whatever was already restored is kept.`,
          retry: { kind: 'restore', opened, name },
          shareInstead: null,
        };
      } finally {
        onRestored();
      }
    });

  /**
   * Opens the picker synchronously, then validates the selected archive in a
   * cancellable job. A tap generation ignores stale responses from dismissed pickers.
   */
  const choose = () => {
    if (ctl.current) return;
    const tap = ++pickTaps.current;
    // The picker has to open synchronously inside the tap.
    void pickFiles(native ? '*/*' : `${BACKUP_EXTENSION},${BACKUP_MIME}`, false).then((files) => {
      const file = files[0];
      // Not every engine reports a dismissed picker, so a newer tap replaces one that never answered.
      if (!file || !mounted.current || tap !== pickTaps.current) return;
      check(file);
    });
  };

  /** Validates a chosen or received archive and shows its preview; nothing is restored until the user confirms. */
  const check = (file: File) =>
    run('check', 'Checking the backup…', async ({ signal }) => {
      try {
        const opened = await openBackup(file);
        if (!signal.aborted) setImportSas(false);
        return signal.aborted ? { kind: 'home' } : { kind: 'preview', opened, name: file.name };
      } catch (e) {
        console.error(e);
        return { kind: 'error', title: 'Can’t use this file', message: describe(e), retry: { kind: 'pick' }, shareInstead: null };
      }
    });

  // A backup sent by the move page at ReelForge's old address opens here like a chosen file.
  const incoming = useSyncExternalStore(subscribeLegacyMove, pendingLegacyMove, () => null);
  useEffect(() => (native ? undefined : claimLegacyMoveConsumer()), [native]);
  useEffect(() => {
    if (!incoming || view.kind === 'running' || ctl.current) return;
    const file = takeLegacyMove();
    if (file) check(file);
    // check is recreated each render; the received file and job state are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming, view.kind]);

  /**
   * Android only: recovers from a folder the user picks. Android lets a picked folder be read whichever app or
   * earlier install wrote it, so this reaches recovery copies the automatic mirror is denied. It only adds.
   */
  const recoverFolder = () =>
    run('recover', 'Choose the ReelForge folder…', async ({ signal, show }) => {
      try {
        const summary = await recoverFromNativeFolder({ signal, onProgress: (p, text) => show(p, text) });
        if (!summary) return { kind: 'home' };
        haptic('medium');
        return { kind: 'recovered', summary };
      } catch (e) {
        if (isAbortError(e)) return { kind: 'recovered', summary: null };
        console.error(e);
        return {
          kind: 'error',
          title: 'Couldn’t recover from that folder',
          message: `${describe(e)} Whatever was already brought back is kept.`,
          retry: { kind: 'recover' },
          shareInstead: null,
        };
      } finally {
        onRestored();
      }
    });

  useEffect(() => {
    if (recoverOnOpen && native) recoverFolder();
    // Only when the sheet opens for this purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Replays the exact saved-backup or parsed-archive branch represented by an error. */
  const retry = (r: Retry) => {
    if (r.kind === 'backup') saveBackup(r.destination);
    else if (r.kind === 'pick') choose();
    else if (r.kind === 'recover') recoverFolder();
    else if (r.kind === 'restore') restore(r.opened, r.name);
    else share(r.saved);
  };

  /** Returns from preview/error branches to the estimate and entry controls. */
  const home = () => setView({ kind: 'home' });

  let body: ReactNode;

  // ------------------------------------------------------------------ running
  if (view.kind === 'running') {
    body = (
      <div className="run-view">
        <p className="run-title" role="status">
          {view.stopping ? 'Stopping…' : view.label}
        </p>
        <div className="big-value" aria-hidden>
          {view.progress === null ? '\u00a0' : `${Math.floor(view.progress * 100)}%`}
        </div>
        <Progress value={view.progress} label="Progress" />
        <p className="note">Keep Reelly? open with the screen on until it’s done.</p>
        <button className="secondary-btn block" disabled={view.stopping} onClick={cancel}>
          Cancel
        </button>
      </div>
    );

    // ------------------------------------------------------------------ preview
  } else if (view.kind === 'preview') {
    const { opened } = view;
    const { index } = opened;
    const extras = extrasOf(index);
    const rows = backupRows(
      { projects: index.projects.length, media: index.media.length, clips: index.clips.length, extras: extras.counts },
      index.files,
      formatBytes(opened.source.size),
    );
    let sasError = '';
    if (opened.legacySas) {
      try { parseAzureContainerUrl(opened.legacySas.url); }
      catch (error) { sasError = describe(error); }
    }
    body = (
      <>
        <div className="run-view">
          <p className="run-title">Backup from {when(index.createdAt)}</p>
        </div>
        <Rows rows={rows} />
        {!index.files && (
          <p className="note">
            This backup has projects and settings only. Projects that use videos or photos won’t show them unless those files are already on this phone.
          </p>
        )}
        <UnsupportedNote n={extras.unsupported} done={false} />
        {opened.legacySas && <>
          <Toggle checked={importSas} onChange={setImportSas} disabled={!!sasError || !!cloud} label="Import saved Azure SAS"
            hint={cloud ? 'Your current direct Azure connection is kept. Disconnect it first if you want to replace it.' : 'This file contains a credential. Import it only if you trust the file; its previous device/session lifetime is kept.'} />
          {sasError && <p className="error-text" role="alert">{sasError}</p>}
        </>}
        <p className="note">Restoring only adds to what’s on this phone. Nothing is deleted, and a project is replaced only if the backup has a newer copy of it.</p>
        <button className="primary-btn block" onClick={() => restore(opened, view.name)}>
          <ArchiveRestore size={20} aria-hidden />
          Restore
        </button>
        <button className="text-btn" onClick={home}>
          Cancel
        </button>
      </>
    );

    // ------------------------------------------------------------------ saved
  } else if (view.kind === 'saved') {
    const { saved } = view;
    const { summary } = saved;
    body = (
      <>
        <p className="note">
          {saved.uploaded
            ? `Uploaded to Azure Blob Storage: ${saved.where}`
            : saved.where ?? (native ? saved.name : `Look for ${saved.name} in your browser’s downloads.`)}
        </p>
        <Rows rows={backupRows(summary, summary.files, formatBytes(summary.bytes))} />
        <MissingNote n={summary.missing} />
        <p className="note">Keep a copy somewhere safe, like Google Drive or your computer. A backup that lives only on this phone is lost along with the phone.</p>
        {native && !saved.uploaded && (
          <button className="primary-btn block" onClick={() => share(saved)}>
            <Share size={20} aria-hidden />
            {saved.shared ? 'Share again' : 'Share a copy'}
          </button>
        )}
        <button className={native ? 'text-btn' : 'primary-btn block'} onClick={onClose}>
          Done
        </button>
      </>
    );

    // ------------------------------------------------------------------ restored
  } else if (view.kind === 'restored') {
    const r = view.summary;
    if (!r) {
      body = (
        <>
          <p className="note">Restore stopped. What was already copied is kept; restore again to finish the rest.</p>
          <button className="primary-btn block" onClick={() => restore(view.opened, view.name)}>
            <ArchiveRestore size={20} aria-hidden />
            Restore again
          </button>
          <button className="text-btn" onClick={onClose}>
            Done
          </button>
        </>
      );
    } else {
      const rows = (
        [
          ['Projects restored', r.projects.added],
          ['Projects updated', r.projects.updated],
          ['Videos, photos and audio', r.media.added],
          ['Library assets', r.clips.added],
          ...r.extras.map(({ label, count }) => [label, count]),
          ['Folders', r.folders],
          ['Settings', r.settings],
        ] as [string, number][]
      ).filter(([, n]) => n > 0);
      body = (
        <>
          {rows.length > 0 ? <Rows rows={rows} /> : r.unsupported === 0 && <p className="note">Everything in this backup is already on this phone.</p>}
          <UnsupportedNote n={r.unsupported} done />
          {view.connectionWarning && <p className="error-text" role="alert">{view.connectionWarning}</p>}
          {r.incomplete > 0 && (
            <p className="note">
              {r.incomplete} restored {r.incomplete === 1 ? 'project uses' : 'projects use'} videos or photos that this backup doesn’t have.
            </p>
          )}
          {r.dropped > 0 && (
            <p className="note">
              {r.dropped} {r.dropped === 1 ? 'item' : 'items'} in the file couldn’t be restored and {r.dropped === 1 ? 'was' : 'were'} skipped.
            </p>
          )}
          <button className="primary-btn block" onClick={onClose}>
            Done
          </button>
        </>
      );
    }

    // ------------------------------------------------------------------ recovered
  } else if (view.kind === 'recovered') {
    const s = view.summary;
    if (!s) {
      body = (
        <>
          <p className="note">Recovery stopped. What was already brought back is kept; recover again to finish the rest.</p>
          <button className="primary-btn block" onClick={recoverFolder}>
            <FolderSearch size={20} aria-hidden />
            Choose the folder again
          </button>
          <button className="text-btn" onClick={onClose}>
            Done
          </button>
        </>
      );
    } else {
      const rows = (
        [
          ['Projects brought back', s.projects],
          ['Videos, photos and audio', s.media],
          ['Library clips', s.clips],
          ['Folders', s.folders],
        ] as [string, number][]
      ).filter(([, n]) => n > 0);
      const files = s.backupFiles.length;
      body = (
        <>
          {rows.length > 0 ? (
            <Rows rows={rows} />
          ) : (
            <p className="note">
              {s.sources === 0
                ? 'No ReelForge or Reelly? recovery copies were found in that folder. Choose Documents, then ReelForge.'
                : s.alreadyHere > 0
                  ? 'Everything in those recovery copies is already on this phone.'
                  : 'Those recovery copies were empty.'}
            </p>
          )}
          {s.sources > 0 && <p className="note">Read {s.sources} recovery {s.sources === 1 ? 'copy' : 'copies'}. Nothing on this phone was replaced or deleted.</p>}
          {s.unavailable > 0 && (
            <p className="note">
              {s.unavailable} {s.unavailable === 1 ? 'item' : 'items'} couldn’t be brought back because {s.unavailable === 1 ? 'its files are' : 'their files are'} missing or damaged in that folder.
            </p>
          )}
          {s.damaged > 0 && <p className="note">{s.damaged} recovery {s.damaged === 1 ? 'file was' : 'files were'} damaged and skipped.</p>}
          {files > 0 && (
            <p className="note">
              That folder also has {files} backup {files === 1 ? 'file' : 'files'}, newest first: {s.backupFiles.slice(0, 3).join(', ')}{files > 3 ? '…' : ''}. Choose Restore
              from a backup and pick one to bring back what it holds too.
            </p>
          )}
          {files > 0 && (
            <button className="secondary-btn block" onClick={choose}>
              <FolderOpen size={20} aria-hidden />
              Restore from a backup
            </button>
          )}
          <button className="primary-btn block" onClick={onClose}>
            Done
          </button>
        </>
      );
    }

    // ------------------------------------------------------------------ error
  } else if (view.kind === 'error') {
    const { shareInstead, retry: again } = view;
    const backTo: View = again?.kind === 'share' ? { kind: 'saved', saved: again.saved } : { kind: 'home' };
    body = (
      <>
        <div className="run-view">
          <p className="run-title">{view.title}</p>
          <p className="error-text" role="alert">
            {view.message}
          </p>
        </div>
        {again && (
          <button className="primary-btn block" onClick={() => retry(again)}>
            {again.kind === 'pick' ? 'Choose another file' : again.kind === 'recover' ? 'Choose the folder again' : 'Try again'}
          </button>
        )}
        {shareInstead && (
          <button className="secondary-btn block" onClick={() => share(shareInstead)}>
            <Share size={20} aria-hidden />
            Share it instead
          </button>
        )}
        <button className="text-btn" onClick={() => setView(backTo)}>
          Back
        </button>
      </>
    );

    // ------------------------------------------------------------------ home
  } else {
    const empty =
      estimate !== null &&
      estimate !== 'unreadable' &&
      estimate.projects === 0 &&
      estimate.media === 0 &&
      estimate.clips === 0 &&
      estimate.extras.every((e) => e.count === 0);
    body = (
      <>
        <p className="note">
          A backup is one file with your projects, media and library assets. Keep it safe and you can bring everything back after a reinstall, or on a new phone.
        </p>
        <p className="note">{lastBackup ? <>Last backup: <b>{ago(lastBackup)}</b></> : incompleteAutoBackup ? 'No complete backup recorded yet.' : 'You haven’t made a backup yet.'}</p>
        {incompleteAutoBackup && (
          <p className="error-text" role="alert">
            The automatic backup attempt {ago(incompleteAutoBackup.at)} was incomplete because {incompleteAutoBackup.missing}{' '}
            referenced {incompleteAutoBackup.missing === 1 ? 'file is' : 'files are'} unavailable. No archive was saved
            or uploaded. Reelly? will retry about once an hour while automatic backups are enabled and the app is open.
          </p>
        )}
        <AutomaticBackupSettings cloud={cloud} />
        <Toggle checked={withFiles} onChange={setWithFiles} label="Include media and library assets" hint="Turn off to save only your project layouts and settings." />
        {estimate === null ? (
          <p className="note">Counting what’s on this phone…</p>
        ) : estimate === 'unreadable' ? (
          <p className="error-text" role="alert">
            Couldn’t read your projects from this phone.
          </p>
        ) : empty ? (
          <p className="note">There’s nothing to back up yet. Make a project or save a library asset first.</p>
        ) : (
          <>
            <Rows rows={backupRows(estimate, withFiles, withFiles ? `≈ ${formatBytes(estimate.bytes)}` : null)} />
            <MissingNote n={estimate.missing} />
          </>
        )}
        {cloud ? (
          <>
            <button className="primary-btn block" disabled={empty} onClick={() => saveBackup('cloud')}>
              <CloudUpload size={20} aria-hidden />
              Upload a backup
            </button>
            <button className="secondary-btn block" disabled={empty} onClick={() => saveBackup('local')}>
              <DatabaseBackup size={20} aria-hidden />
              {native ? 'Also save on this device' : 'Also download a copy'}
            </button>
          </>
        ) : (
          <button className="primary-btn block" disabled={empty} onClick={() => saveBackup('local')}>
            <DatabaseBackup size={20} aria-hidden />
            {native ? 'Save a backup' : 'Download a backup'}
          </button>
        )}
        <button className="secondary-btn block" onClick={choose}>
          <FolderOpen size={20} aria-hidden />
          Restore from a backup
        </button>
        {!native && <LegacyBrowserHelp />}
        {native && (
          <>
            <button className="secondary-btn block" onClick={recoverFolder}>
              <FolderSearch size={20} aria-hidden />
              Recover from the ReelForge folder
            </button>
            <p className="note">
              Projects from an older ReelForge or Reelly?, the other edition, or before a reinstall? Choose Documents, then ReelForge. Reelly? reads the recovery copies every
              version kept there and adds what’s missing. Nothing here is replaced or deleted.
            </p>
            <p className="note">
              Updating Reelly? Install the new version right over this one and everything stays. Don’t uninstall first. Reelly? also keeps a recovery copy in
              Documents/ReelForge/Library that stays on the phone even if the app is removed.
            </p>
            {otherInstalls.length > 0 && <>
              <p className="note">
                Also on this phone, with their own separate projects: open {otherInstalls.length === 1 ? 'it' : 'one'}, choose Back up and restore → Save a backup, then come back here and
                choose Restore from a backup. Keep {otherInstalls.length === 1 ? 'it' : 'them'} installed until you’ve checked your files.
              </p>
              {otherInstalls.map((install) => (
                <button key={install.package} className="secondary-btn block" onClick={() => void openInstall(install)}>Open {install.label}</button>
              ))}
            </>}
            {legacyError && <p className="error-text" role="alert">{legacyError}</p>}
          </>
        )}
      </>
    );
  }

  return (
    <Sheet title={titleOf(view)} onClose={onClose} tall closeIcon="x" busy={view.kind === 'running' ? BUSY[view.job] : null}>
      {body}
    </Sheet>
  );
}
