/**
 * Foreground automatic backup scheduler. It reuses the ordinary backup container and
 * destination adapters, then runs only while Reelly? can stay on screen. Browsers may
 * upload to direct Azure; device-file destinations are available in the Android app.
 */
import { BUILD_ID } from '../build';
import { currentDurableBackupActor } from '../db';
import { readCloudConnection, subscribeCloudConnection, uploadAzureBlobAt } from '../cloud/storage/cloudStorage';
import { LibraryMirrorPublicationError, syncNativeLibrary } from '../library/libraryMirror';
import { holdWakeLock } from '../platform/device';
import { abortError, isAbortError, throwIfAborted } from '../shared/abort';
import { errorMessage } from '../shared/errors';
import { isNativeApp } from '../shared/util';
import { flushSaveChecked, toast } from '../../state/editor/store';
import { BlobSink, writeBackup, type BackupSummary } from './backup';
import { appStore } from './backupStore';
import {
  markAutoBackupIncomplete,
  markAutoBackedUp,
  readIncompleteAutoBackup,
  readLastAutoBackup,
  subscribeBackupChanges,
  subscribeIncompleteAutoBackup,
} from './backupReminder';
import {
  autoBackupDue,
  isAutoBackupCloudApproved,
  readAutoBackupSettings,
  subscribeAutoBackupSettings,
} from './autoBackupSettings';
import { claimBackupActivityCoordinated } from './backupActivity';
import {
  AUTOMATIC_BACKUP_NATIVE_DIRECTORY,
  automaticBackupCloudPath,
  automaticBackupFileName,
  cleanupStaleNativeAutomaticBackupTemps,
  retainNativeAutomaticBackups,
  type AutomaticBackupRetentionResult,
} from './autoBackupRetention';

const CHECK_MS = 60 * 1000;
const UNAVAILABLE_RETRY_MS = 60 * 1000;
const FAILURE_RETRY_MS = 60 * 60 * 1000;

function waitForRecovery<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => {
      signal.removeEventListener('abort', stop);
      reject(abortError());
    };
    if (signal.aborted) {
      stop();
    } else {
      signal.addEventListener('abort', stop, { once: true });
    }
    work.then(
      (value) => { signal.removeEventListener('abort', stop); resolve(value); },
      (error) => { signal.removeEventListener('abort', stop); reject(error); },
    );
  });
}

export type AutomaticBackupResult =
  | { kind: 'disabled' }
  | { kind: 'not-due' }
  | { kind: 'busy' }
  | { kind: 'offline' }
  | { kind: 'unavailable'; message: string }
  | { kind: 'incomplete'; summary: BackupSummary }
  | { kind: 'saved'; where: string; summary: BackupSummary; retention?: AutomaticBackupRetentionResult };

export interface AutomaticBackupOptions {
  now?: number;
  signal?: AbortSignal;
  onStart?: () => void;
}

function automaticBackupReady(settings: ReturnType<typeof readAutoBackupSettings>, now: number): boolean {
  const incomplete = readIncompleteAutoBackup();
  if (incomplete) return incomplete.at > now || now - incomplete.at >= FAILURE_RETRY_MS;
  return autoBackupDue(settings, readLastAutoBackup(), now);
}

export function automaticBackupSavedMessage(
  where: string,
  missing: number,
  retention?: AutomaticBackupRetentionResult,
): string {
  const warnings: string[] = [];
  if (missing > 0) {
    warnings.push(
      `${missing} ${missing === 1 ? 'file is' : 'files are'} missing, so some content may not fully restore`,
    );
  }
  if (retention && !retention.complete) {
    warnings.push('older automatic device backups could not all be removed, but the new backup was preserved');
  }
  return `Automatic backup saved to ${where}${warnings.length ? `, but ${warnings.join('; ')}` : ''}.`;
}

/**
 * Performs one due schedule run. Validation happens before a potentially large archive is
 * assembled, and the shared activity claim prevents overlap with manual backup/restore work.
 */
export async function runAutomaticBackupIfDue(options: AutomaticBackupOptions = {}): Promise<AutomaticBackupResult> {
  const settings = readAutoBackupSettings();
  if (!settings.enabled) return { kind: 'disabled' };
  const now = options.now ?? Date.now();
  if (!automaticBackupReady(settings, now)) return { kind: 'not-due' };

  const releaseActivity = await claimBackupActivityCoordinated('automatic');
  if (!releaseActivity) return { kind: 'busy' };

  let releaseWakeLock = () => {};
  try {
    throwIfAborted(options.signal);
    const currentSettings = readAutoBackupSettings();
    if (!currentSettings.enabled) return { kind: 'disabled' };
    if (currentSettings.destination !== settings.destination ||
        !automaticBackupReady(currentSettings, options.now ?? Date.now())) {
      return { kind: 'not-due' };
    }
    let cloud = null;
    let cloudActor: string | null = null;
    if (settings.destination === 'cloud') {
      cloud = readCloudConnection(now);
      if (!cloud) {
        return {
          kind: 'unavailable',
          message: 'Automatic backup is waiting for a direct Azure storage connection. Reconnect it in Settings.',
        };
      }
      if (!isAutoBackupCloudApproved(currentSettings, cloud)) {
        return {
          kind: 'unavailable',
          message: 'Automatic backup is waiting for approval of this Azure destination in the backup settings.',
        };
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return { kind: 'offline' };
      cloudActor = await currentDurableBackupActor();
      if (!cloudActor) {
        return {
          kind: 'unavailable',
          message: 'Automatic Azure backup is waiting for durable local storage so it can keep this installation’s backup slots isolated.',
        };
      }
    } else if (!isNativeApp()) {
      return {
        kind: 'unavailable',
        message: 'Automatic backups to this device need the Android app. Connect direct Azure storage, or turn automatic backups off.',
      };
    }

    const connectionAtStart = JSON.stringify(cloud);
    const ensureDestination = () => {
      throwIfAborted(options.signal);
      const current = readAutoBackupSettings();
      if (!current.enabled || current.destination !== settings.destination ||
          (cloud && (!isAutoBackupCloudApproved(current, cloud) ||
            JSON.stringify(readCloudConnection()) !== connectionAtStart))) {
        throw abortError();
      }
    };
    options.onStart?.();
    releaseWakeLock = holdWakeLock();
    await flushSaveChecked();
    ensureDestination();
    if (!cloud) {
      await cleanupStaleNativeAutomaticBackupTemps();
      ensureDestination();
    }
    // The Android startup recovery merge can add local records after the app first opens.
    // Await the same serialized mirror job so an automatic archive cannot beat that merge.
    const recovery = await waitForRecovery(syncNativeLibrary(), options.signal).catch((error: unknown) => {
      if (error instanceof LibraryMirrorPublicationError && error.recoveryComplete) return error;
      throw error;
    });
    if (!recovery.recoveryComplete) {
      if ('permissionRequired' in recovery && recovery.permissionRequired) {
        return {
          kind: 'unavailable',
          message: recovery.warning
            ? `Automatic backup is waiting for recovery. ${recovery.warning}`
            : 'Automatic backup is waiting for Documents access. On Home, choose Allow recovery copy.',
        };
      }
      throw new Error(recovery.warning || 'The recovery library could not be fully read.');
    }
    await flushSaveChecked();
    ensureDestination();
    const sink = new BlobSink();
    const summary = await writeBackup(appStore, sink, {
      files: true,
      build: BUILD_ID,
      signal: options.signal,
    });
    if (summary.missing > 0) {
      markAutoBackupIncomplete(summary.missing);
      return { kind: 'incomplete', summary };
    }
    const blob = sink.toBlob();
    const startedAt = new Date(now);
    let where: string;
    ensureDestination();
    if (cloud) {
      const result = await uploadAzureBlobAt(
        cloud,
        blob,
        automaticBackupCloudPath(startedAt, settings.intervalDays, cloudActor!),
        {
          signal: options.signal,
        },
      );
      where = `${cloud.account}/${cloud.container}/${result.blobName}`;
    } else {
      const { nativeSaveAtomic } = await import('../platform/native');
      ensureDestination();
      const name = automaticBackupFileName(startedAt);
      where = await nativeSaveAtomic(blob, `${AUTOMATIC_BACKUP_NATIVE_DIRECTORY}/${name}`, { signal: options.signal });
      ensureDestination();
      markAutoBackedUp();
      const retention = await retainNativeAutomaticBackups(name);
      return { kind: 'saved', where, summary, retention };
    }
    ensureDestination();
    markAutoBackedUp();
    return { kind: 'saved', where, summary };
  } finally {
    releaseWakeLock();
    releaseActivity();
  }
}

let stopCurrent: (() => void) | null = null;

/**
 * Starts one page-level scheduler. It checks at startup, on resume/connectivity changes, and
 * periodically; long work remains foreground-only and never runs concurrently with another job.
 */
export function startAutomaticBackupScheduler(): () => void {
  stopCurrent?.();
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};

  let controller: AbortController | null = null;
  let activeDestination: string | null = null;
  let activeConnection: string | null = null;
  let recheck = false;
  let checking = false;
  let retryAt = 0;
  let unavailableNotice = '';
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const check = async () => {
    if (checking || stopped || document.visibilityState === 'hidden' || Date.now() < retryAt) return;
    checking = true;
    const runController = new AbortController();
    controller = runController;
    activeDestination = readAutoBackupSettings().destination;
    activeConnection = activeDestination === 'cloud' ? JSON.stringify(readCloudConnection()) : null;
    try {
      const result = await runAutomaticBackupIfDue({
        signal: runController.signal,
        onStart: () => toast('Automatic backup started. Keep Reelly? open until it finishes.', 'info'),
      });
      if (result.kind === 'saved') {
        unavailableNotice = '';
        toast(
          automaticBackupSavedMessage(result.where, 0, result.retention),
          result.retention?.complete === false ? 'error' : 'success',
        );
      } else if (result.kind === 'incomplete') {
        unavailableNotice = '';
        retryAt = Date.now() + FAILURE_RETRY_MS;
        const n = result.summary.missing;
        toast(
          `Automatic backup was not saved or uploaded because ${n} ${n === 1 ? 'file is' : 'files are'} missing. Reelly? will retry about once an hour while it remains open.`,
          'error',
        );
      } else if (result.kind === 'unavailable' || result.kind === 'offline') {
        retryAt = Date.now() + UNAVAILABLE_RETRY_MS;
        const message = result.kind === 'unavailable'
          ? result.message
          : 'Automatic backup is waiting for an internet connection.';
        if (message !== unavailableNotice) {
          unavailableNotice = message;
          toast(message, 'info');
        }
      }
    } catch (error) {
      if (isAbortError(error) || runController.signal.aborted) return;
      console.error('Automatic backup failed', error);
      retryAt = Date.now() + FAILURE_RETRY_MS;
      toast(`Automatic backup failed. ${errorMessage(error)}`, 'error');
    } finally {
      checking = false;
      controller = null;
      activeDestination = null;
      activeConnection = null;
      if (recheck) {
        recheck = false;
        void check();
      }
    }
  };

  const changed = () => {
    retryAt = 0;
    unavailableNotice = '';
    void check();
  };
  const destinationChanged = () => {
    const current = readAutoBackupSettings();
    const currentConnection = activeDestination === 'cloud' ? readCloudConnection() : null;
    if (controller && (!current.enabled || current.destination !== activeDestination ||
        (activeDestination === 'cloud' &&
          (!isAutoBackupCloudApproved(current, currentConnection) ||
            JSON.stringify(currentConnection) !== activeConnection)))) {
      recheck = true;
      controller.abort();
    }
    changed();
  };
  const visible = () => {
    if (document.visibilityState !== 'hidden') void check();
  };
  const online = () => void check();
  const incompleteChanged = () => {
    const incomplete = readIncompleteAutoBackup();
    if (incomplete) {
      const now = Date.now();
      retryAt = Math.max(retryAt, incomplete.at > now ? now : incomplete.at + FAILURE_RETRY_MS);
    }
  };
  const stopSettings = subscribeAutoBackupSettings(destinationChanged);
  const stopBackup = subscribeBackupChanges(changed);
  const stopIncomplete = subscribeIncompleteAutoBackup(incompleteChanged);
  const stopCloud = subscribeCloudConnection(destinationChanged);
  document.addEventListener('visibilitychange', visible);
  window.addEventListener('online', online);
  timer = setInterval(() => void check(), CHECK_MS);
  void check();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    controller?.abort();
    if (timer !== null) clearInterval(timer);
    stopSettings();
    stopBackup();
    stopIncomplete();
    stopCloud();
    document.removeEventListener('visibilitychange', visible);
    window.removeEventListener('online', online);
    if (stopCurrent === stop) stopCurrent = null;
  };
  stopCurrent = stop;
  return stop;
}

