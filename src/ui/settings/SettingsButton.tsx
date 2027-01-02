import { ChevronRight, CloudUpload, DatabaseBackup, Download, HardDrive, Palette, Settings as SettingsIcon, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { afterClosing } from '../../lib/navigation/back';
import {
  backupChangeRevision,
  incompleteAutoBackupRevision,
  readIncompleteAutoBackup,
  readLastBackup,
  subscribeBackupChanges,
  subscribeIncompleteAutoBackup,
} from '../../lib/backup/backupReminder';
import {
  autoBackupIntervalLabel,
  autoBackupSettingsRevision,
  readAutoBackupSettings,
  subscribeAutoBackupSettings,
} from '../../lib/backup/autoBackupSettings';
import { cloudConnectionRevision, readCloudConnection, subscribeCloudConnection } from '../../lib/cloud/storage/cloudStorage';
import { readLibraryConnection } from '../../lib/cloud/storage/cloudLibrary';
import { requestPersistence, storageInfo } from '../../lib/db';
import { isNative, openNativeAppSettings } from '../../lib/platform/native';
import { checkForAndroidReleaseUpdate, isAndroidReleaseNewer, openAndroidReleaseDownload } from '../../lib/updates/releaseFeed';
import { openCloud } from '../../lib/navigation/route';
import { ago, formatBytes } from '../../lib/shared/util';
import { STYLES } from '../../state/appearance/appearance';
import { useTheme } from '../../state/appearance/theme';
import { toast } from '../../state/editor/store';
import { useApp, type AndroidUpdateState } from '../../state/app';
import { readAppWarningPreference, saveAppWarningPreference, subscribeAppWarnings } from '../../state/appWarnings';
import { AppearanceSheet } from './AppearanceSheet';
import { BackupSheet } from './BackupSheet';
import { Progress, Sheet } from '../shared/common';
import { StorageAccountSheet } from '../cloud/accounts/StorageAccountSheet';

type Panel = 'settings' | 'storage' | 'appearance' | 'backup' | null;
type Storage = Awaited<ReturnType<typeof storageInfo>>;

interface SettingsButtonProps {
  onRestored: () => void;
  onBackedUp: () => void;
}

/** Gives Stable Android a manual feed check and a direct action for an available APK. */
export function AndroidUpdateRow({ update }: { update: AndroidUpdateState }) {
  const release = update.latestRelease;
  const available =
    release !== null &&
    update.installedVersionCode !== null &&
    isAndroidReleaseNewer(release, update.installedVersionCode);
  if (!update.supported) return null;
  const handleUpdate = () => {
    if (available && release) {
      void openAndroidReleaseDownload(release).catch((error: unknown) => {
        console.error('Could not open Android release download', error);
        toast('Could not open the update download. Please try again.', 'error');
      });
    } else {
      void checkForAndroidReleaseUpdate(true);
    }
  };
  const detail = update.downloading
    ? 'Downloading update…'
    : available && release
      ? `Version ${release.versionName} is ready · tap to download`
      : update.status === 'checking'
        ? 'Checking the latest public release…'
        : update.status === 'error'
          ? 'Could not check automatically · tap to retry'
          : update.status === 'current'
            ? `Up to date · checked ${ago(update.checkedAt ?? Date.now())}`
            : `Current version ${update.installedVersionName ?? 'unknown'}`;
  return (
    <button className="settings-row" onClick={handleUpdate} disabled={update.downloading || (!available && update.status === 'checking')} aria-busy={update.downloading}>
      <span className="settings-row-icon" aria-hidden>
        <Download size={21} />
      </span>
      <span className="settings-row-copy">
        <b>App updates</b>
        <small>{detail}</small>
      </span>
      <ChevronRight size={20} aria-hidden />
    </button>
  );
}

/** Opens the home screen's app-wide preferences and storage workflows. */
export function SettingsButton({ onRestored, onBackedUp }: SettingsButtonProps) {
  const [panel, setPanel] = useState<Panel>(null);

  return (
    <>
      <button
        className="icon-btn"
        aria-label="Settings"
        aria-haspopup="dialog"
        aria-expanded={panel !== null}
        onClick={() => setPanel('settings')}
      >
        <SettingsIcon size={22} />
      </button>
      {panel === 'settings' &&
        createPortal(
          <SettingsSheet
            onClose={() => setPanel(null)}
            onStorage={() => setPanel('storage')}
            onAppearance={() => setPanel('appearance')}
            onBackup={() => setPanel('backup')}
          />,
          document.body,
        )}
      {panel === 'storage' &&
        createPortal(
          <StorageAccountSheet
            onClose={() => setPanel('settings')}
            onBrowse={() => {
              setPanel(null);
              // The sheet's history entry has to be gone before the route changes.
              void afterClosing().then(openCloud);
            }}
          />,
          document.body,
        )}
      {panel === 'appearance' &&
        createPortal(<AppearanceSheet onClose={() => setPanel('settings')} />, document.body)}
      {panel === 'backup' &&
        createPortal(
          <BackupSheet
            onClose={() => setPanel('settings')}
            onRestored={onRestored}
            onBackedUp={onBackedUp}
          />,
          document.body,
        )}
    </>
  );
}

interface SettingsSheetProps {
  onClose: () => void;
  onStorage: () => void;
  onAppearance: () => void;
  onBackup: () => void;
}

/** Centralizes the local-storage status and the app's persistent settings. */
export function SettingsSheet({ onClose, onStorage, onAppearance, onBackup }: SettingsSheetProps) {
  const [storage, setStorage] = useState<Storage | null>(null);
  const [protecting, setProtecting] = useState(false);
  const pref = useTheme((s) => s.pref);
  const look = useTheme((s) => s.look);
  useSyncExternalStore(subscribeBackupChanges, backupChangeRevision, backupChangeRevision);
  useSyncExternalStore(subscribeIncompleteAutoBackup, incompleteAutoBackupRevision, incompleteAutoBackupRevision);
  useSyncExternalStore(subscribeAutoBackupSettings, autoBackupSettingsRevision, autoBackupSettingsRevision);
  const incompleteAutoBackup = readIncompleteAutoBackup();
  const lastBackup = readLastBackup();
  const automatic = readAutoBackupSettings();
  useSyncExternalStore(subscribeCloudConnection, cloudConnectionRevision, cloudConnectionRevision);
  const cloud = readCloudConnection();
  const library = readLibraryConnection();
  const warningPreference = useSyncExternalStore(
    subscribeAppWarnings,
    readAppWarningPreference,
    readAppWarningPreference,
  );
  const showAppWarnings = warningPreference !== 'hide';
  const persistSupported = typeof navigator !== 'undefined' && typeof navigator.storage?.persist === 'function';
  const androidUpdate = useApp((s) => s.androidUpdate);

  useEffect(() => {
    let live = true;
    void storageInfo().then((info) => {
      if (live) setStorage(info);
    });
    return () => {
      live = false;
    };
  }, []);

  const protectStorage = async () => {
    setProtecting(true);
    await requestPersistence();
    const info = await storageInfo();
    setStorage(info);
    setProtecting(false);
    toast(
      info.persisted
        ? 'This browser will keep Reelly? data when space is low'
        : 'The browser did not allow persistent storage. Keep a backup instead.',
      info.persisted ? 'success' : 'info',
    );
  };

  const openPermissions = () => {
    void openNativeAppSettings().catch((error: unknown) => {
      console.error('Could not open Android app settings', error);
      toast('Could not open Android settings.', 'error');
    });
  };

  const mode = pref === 'system' ? 'System' : pref === 'light' ? 'Light' : 'Dark';
  const backupDetail = incompleteAutoBackup
    ? `Automatic backup incomplete · ${incompleteAutoBackup.missing} ${
      incompleteAutoBackup.missing === 1 ? 'file' : 'files'
    } missing`
    : automatic.enabled
      ? `${autoBackupIntervalLabel(automatic.intervalDays)}${lastBackup ? ` · Last backup: ${ago(lastBackup)}` : ' · Waiting for the first backup'}`
      : lastBackup
        ? `Last backup: ${ago(lastBackup)}`
        : 'Save, share or restore a backup';
  const used = storage?.usage ?? 0;
  const quota = storage?.quota ?? 0;

  return (
    <Sheet title="Settings" onClose={onClose} tall closeIcon="x">
      <section className="settings-section" aria-label="Device storage">
        <h3 className="settings-section-title">Device storage</h3>
        <div className="settings-storage">
          <div className="settings-storage-head">
            <span className="settings-storage-icon" aria-hidden>
              <HardDrive size={22} />
            </span>
            <span className="settings-storage-copy">
              <b>Stored on this device</b>
              <small>
                {storage === null
                  ? 'Checking available storage...'
                  : quota > 0
                    ? `${formatBytes(used)} used of ${formatBytes(quota)}`
                    : 'Your browser does not report an estimate.'}
              </small>
            </span>
            {storage?.persisted && (
              <span className="settings-storage-state">
                <ShieldCheck size={16} aria-hidden />
                Protected
              </span>
            )}
          </div>

          {quota > 0 && (
            <div className="settings-storage-meter">
              <Progress value={used / quota} label="Device storage used" />
              <span>{formatBytes(Math.max(0, quota - used))} available</span>
            </div>
          )}

          {storage && !storage.persisted && persistSupported && (
            <button className="secondary-btn" disabled={protecting} onClick={() => void protectStorage()}>
              <ShieldCheck size={18} aria-hidden />
              {protecting ? 'Checking...' : 'Protect local data'}
            </button>
          )}
        </div>
        <p className="note">
          Projects stay local unless you explicitly upload a file or backup to a storage account you connected.
        </p>
      </section>

      <section className="settings-section" aria-label="Storage account">
        <h3 className="settings-section-title">Cloud storage</h3>
        <div className="settings-list">
          <button className="settings-row" onClick={onStorage}>
            <span className="settings-row-icon" aria-hidden>
              <CloudUpload size={21} />
            </span>
            <span className="settings-row-copy">
              <b>{library ? 'Shared cloud library' : cloud ? 'Azure Blob Storage' : 'Connect storage account'}</b>
              <small>{library ? `${new URL(library.serviceAddress).host} · Connected`
                : cloud ? `${cloud.account}/${cloud.container} · Connected` : 'Connect StreamStudio library or direct Azure'}</small>
            </span>
            <ChevronRight size={20} aria-hidden />
          </button>
        </div>
      </section>

      <section className="settings-section" aria-label="App settings">
        <h3 className="settings-section-title">App</h3>
        <div className="settings-list">
          <AndroidUpdateRow update={androidUpdate} />
          {isNative() && (
            <button className="settings-row" onClick={openPermissions}>
              <span className="settings-row-icon" aria-hidden>
                <ShieldCheck size={21} />
              </span>
              <span className="settings-row-copy">
                <b>Android permissions</b>
                <small>Open app info, then tap Permissions</small>
              </span>
              <ChevronRight size={20} aria-hidden />
            </button>
          )}
          <button className="settings-row" onClick={onAppearance}>
            <span className="settings-row-icon" aria-hidden>
              <Palette size={21} />
            </span>
            <span className="settings-row-copy">
              <b>Appearance</b>
              <small>
                {mode} / {STYLES[look.style].name}
              </small>
            </span>
            <ChevronRight size={20} aria-hidden />
          </button>
          <button
            className="settings-row"
            role="switch"
            aria-checked={showAppWarnings}
            onClick={() => saveAppWarningPreference(showAppWarnings ? 'hide' : 'show')}
          >
            <span className="settings-row-icon" aria-hidden>
              <TriangleAlert size={21} />
            </span>
            <span className="settings-row-copy">
              <b>Helpful app warnings</b>
              <small>
                {showAppWarnings ? 'Capability and recovery reminders are shown.' : 'Capability and recovery reminders are hidden.'} Action errors still appear.
              </small>
            </span>
            <i className="switch" aria-hidden />
          </button>
          <button className="settings-row" onClick={onBackup}>
            <span className="settings-row-icon" aria-hidden>
              <DatabaseBackup size={21} />
            </span>
            <span className="settings-row-copy">
              <b>Back up and restore</b>
              <small>{backupDetail}</small>
            </span>
            <ChevronRight size={20} aria-hidden />
          </button>
        </div>
      </section>
    </Sheet>
  );
}
