import { renderToStaticMarkup } from 'react-dom/server';
import { Capacitor } from '@capacitor/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLOUD_STORAGE_KEY, parseAzureContainerUrl } from '../../lib/cloud/storage/cloudStorage';
import { AUTO_BACKUP_SETTINGS_KEY } from '../../lib/backup/autoBackupSettings';
import { INCOMPLETE_AUTO_BACKUP_KEY, LAST_BACKUP_KEY } from '../../lib/backup/backupReminder';
import { APP_WARNING_PREFERENCE_KEY } from '../../state/appWarnings';
import type { AndroidReleaseInfo, AndroidUpdateState } from '../../state/app';
import { BackupSheet } from './BackupSheet';
import { AndroidUpdateNotice, Home } from '../home/Home';
import { AndroidUpdateRow, SettingsSheet } from './SettingsButton';
import { LegacyBrowserHelp } from './LegacyBrowserHelp';

const URL = 'https://reelforge.blob.core.windows.net/backups?se=2099-01-01T00%3A00%3A00Z&sr=c&sp=rcw&sig=test';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const release: AndroidReleaseInfo = {
  versionCode: 124,
  versionName: '1.124',
  builtAt: '2027-01-01T12:00:00Z',
  commit: 'a'.repeat(40),
  size: 52_428_800,
  sha256: 'b'.repeat(64),
  certSha256: 'c'.repeat(64),
  downloadUrl: 'https://github.com/ghuumi/reelforge/releases/download/android-latest/ReelForge.apk',
  releaseUrl: 'https://github.com/ghuumi/reelforge/releases/tag/android-latest',
};

describe('home settings', () => {
  it('provides one settings entry point in the header', () => {
    const html = renderToStaticMarkup(<Home />);

    expect(html.match(/aria-label="Settings"/g)).toHaveLength(1);
    expect(html).toContain('aria-haspopup="dialog"');
  });

  it('exposes appearance, backup, and the local-storage boundary', () => {
    const noop = () => undefined;
    const html = renderToStaticMarkup(<SettingsSheet onClose={noop} onStorage={noop} onAppearance={noop} onBackup={noop} />);

    expect(html).toContain('Device storage');
    expect(html).toContain('Appearance');
    expect(html).toContain('Back up and restore');
    expect(html).toContain('Connect storage account');
    expect(html).toContain('Projects stay local unless you explicitly upload');
    expect(html).not.toContain('Android permissions');
  });

  it('asks once about app warnings and remembers the choice', () => {
    const localStorage = memoryStorage();
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('window', { localStorage, sessionStorage: memoryStorage() });

    const first = renderToStaticMarkup(<Home />);
    expect(first).toContain('Editing still works here');
    expect(first).toContain('Keep showing helpful messages like this?');

    localStorage.setItem(APP_WARNING_PREFERENCE_KEY, 'hide');
    const hidden = renderToStaticMarkup(<Home />);
    expect(hidden).not.toContain('Editing still works here');

    const settings = renderToStaticMarkup(
      <SettingsSheet
        onClose={() => undefined}
        onStorage={() => undefined}
        onAppearance={() => undefined}
        onBackup={() => undefined}
      />,
    );
    expect(settings).toContain('Helpful app warnings');
    expect(settings).toContain('aria-checked="false"');

    localStorage.setItem(APP_WARNING_PREFERENCE_KEY, 'show');
    const visible = renderToStaticMarkup(<Home />);
    expect(visible).toContain('Editing still works here');
    expect(visible).not.toContain('Keep showing helpful messages like this?');
  });

  it('offers Android app settings only in the native app', () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const noop = () => undefined;
    const html = renderToStaticMarkup(<SettingsSheet onClose={noop} onStorage={noop} onAppearance={noop} onBackup={noop} />);

    expect(html).toContain('Android permissions');
    expect(html).toContain('Open app info, then tap Permissions');
  });

  it('surfaces a newer Stable Android release on Home and in Settings', () => {
    const update: AndroidUpdateState = {
      supported: true,
      status: 'available',
      downloading: false,
      installedVersionCode: 123,
      installedVersionName: '1.123',
      latestRelease: release,
      checkedAt: Date.parse(release.builtAt),
    };
    const home = renderToStaticMarkup(<AndroidUpdateNotice update={update} />);
    const settings = renderToStaticMarkup(<AndroidUpdateRow update={update} />);

    expect(home).toContain('Android update available');
    expect(home).toContain('Version 1.124 is ready');
    expect(home).toContain('Download update');
    expect(settings).toContain('App updates');
    expect(settings).toContain('Version 1.124 is ready');
  });

  it('keeps a cached Android download available while refreshing the feed', () => {
    const update: AndroidUpdateState = {
      supported: true,
      status: 'checking',
      downloading: false,
      installedVersionCode: 123,
      installedVersionName: '1.123',
      latestRelease: release,
      checkedAt: Date.parse(release.builtAt),
    };
    const settings = renderToStaticMarkup(<AndroidUpdateRow update={update} />);

    expect(settings).toContain('Version 1.124 is ready · tap to download');
    expect(settings).not.toContain('disabled=""');
  });

  it('shows a disabled busy download on Home and in Settings', () => {
    const update: AndroidUpdateState = {
      supported: true,
      status: 'checking',
      downloading: true,
      installedVersionCode: 123,
      installedVersionName: '1.123',
      latestRelease: release,
      checkedAt: Date.parse(release.builtAt),
    };
    for (const html of [
      renderToStaticMarkup(<AndroidUpdateNotice update={update} />),
      renderToStaticMarkup(<AndroidUpdateRow update={update} />),
    ]) {
      expect(html).toContain('Downloading update…');
      expect(html).toContain('disabled=""');
      expect(html).toContain('aria-busy="true"');
    }

    const withoutRelease = renderToStaticMarkup(<AndroidUpdateRow update={{ ...update, latestRelease: null }} />);
    expect(withoutRelease).toContain('Downloading update…');
    expect(withoutRelease).toContain('disabled=""');
  });

  it('keeps an already validated release actionable after an offline refresh error', () => {
    const update: AndroidUpdateState = {
      supported: true,
      status: 'error',
      downloading: false,
      installedVersionCode: 123,
      installedVersionName: '1.123',
      latestRelease: release,
      checkedAt: Date.parse(release.builtAt),
    };
    expect(renderToStaticMarkup(<AndroidUpdateNotice update={update} />)).toContain('Android update available');
    expect(renderToStaticMarkup(<AndroidUpdateRow update={update} />)).toContain('Version 1.124 is ready');
  });

  it('disables the Android update row while checking without a cached download', () => {
    const update: AndroidUpdateState = {
      supported: true,
      status: 'checking',
      downloading: false,
      installedVersionCode: 123,
      installedVersionName: '1.123',
      latestRelease: null,
      checkedAt: null,
    };

    expect(renderToStaticMarkup(<AndroidUpdateRow update={update} />)).toContain('disabled=""');
  });

  it('does not offer the latest Stable release to a newer installed build', () => {
    const update: AndroidUpdateState = {
      supported: true,
      status: 'current',
      downloading: false,
      installedVersionCode: release.versionCode,
      installedVersionName: release.versionName,
      latestRelease: release,
      checkedAt: Date.now(),
    };
    expect(renderToStaticMarkup(<AndroidUpdateNotice update={update} />)).not.toContain('Android update available');
  });

  it('offers Android direct cloud backup after an Azure connection exists', () => {
    const sessionStorage = memoryStorage();
    const localStorage = memoryStorage();
    sessionStorage.setItem(
      CLOUD_STORAGE_KEY,
      JSON.stringify({ version: 1, connection: parseAzureContainerUrl(URL) }),
    );
    vi.stubGlobal('window', { sessionStorage, localStorage, Capacitor: { isNativePlatform: () => true } });
    vi.stubGlobal('sessionStorage', sessionStorage);
    vi.stubGlobal('localStorage', localStorage);

    const noop = () => undefined;
    const html = renderToStaticMarkup(<BackupSheet onClose={noop} onRestored={noop} onBackedUp={noop} />);

    expect(html).toContain('Upload a backup');
    expect(html).toContain('Also save on this device');
  });

  it('shows and summarizes a user-configured automatic backup schedule', () => {
    const localStorage = memoryStorage();
    localStorage.setItem(AUTO_BACKUP_SETTINGS_KEY, JSON.stringify({
      version: 1,
      enabled: true,
      intervalDays: 3,
      destination: 'cloud',
    }));
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('window', { localStorage, sessionStorage: memoryStorage() });
    const noop = () => undefined;

    const html = renderToStaticMarkup(<BackupSheet onClose={noop} onRestored={noop} onBackedUp={noop} />);
    const settings = renderToStaticMarkup(<SettingsSheet onClose={noop} onStorage={noop} onAppearance={noop} onBackup={noop} />);

    expect(html).toContain('Back up automatically');
    expect(html).toContain('Every 3 days');
    expect(html).toContain('Connected Azure storage');
    expect(settings).toContain('Every 3 days');
  });

  it('shows a persisted incomplete automatic backup warning on opening', () => {
    const localStorage = memoryStorage();
    localStorage.setItem(LAST_BACKUP_KEY, String(Date.now()));
    localStorage.setItem(INCOMPLETE_AUTO_BACKUP_KEY, JSON.stringify({ at: Date.now(), missing: 2 }));
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('window', { localStorage, sessionStorage: memoryStorage() });
    const noop = () => undefined;

    const html = renderToStaticMarkup(<BackupSheet onClose={noop} onRestored={noop} onBackedUp={noop} />);
    const settings = renderToStaticMarkup(<SettingsSheet onClose={noop} onStorage={noop} onAppearance={noop} onBackup={noop} />);
    expect(html).toContain('Last backup:');
    expect(html).toContain('was incomplete because 2');
    expect(html).toContain('No archive was saved or uploaded');
    expect(settings).toContain('Automatic backup incomplete');
    expect(settings).toContain('2 files missing');

    localStorage.setItem(INCOMPLETE_AUTO_BACKUP_KEY, JSON.stringify({ at: Date.now(), missing: 1 }));
    expect(renderToStaticMarkup(<BackupSheet onClose={noop} onRestored={noop} onBackedUp={noop} />))
      .toContain('referenced file is unavailable');
    localStorage.removeItem(INCOMPLETE_AUTO_BACKUP_KEY);
    expect(renderToStaticMarkup(<BackupSheet onClose={noop} onRestored={noop} onBackedUp={noop} />))
      .not.toContain('was incomplete because');
    expect(renderToStaticMarkup(<SettingsSheet onClose={noop} onStorage={noop} onAppearance={noop} onBackup={noop} />))
      .not.toContain('Automatic backup incomplete');
  });

  it('offers a browser-origin recovery path without claiming it can read the old origin', () => {
    const html = renderToStaticMarkup(<LegacyBrowserHelp />);
    expect(html).toContain('https://ghuumiruma.github.io/reelforge/');
    expect(html).toContain('Browsers keep each address’s files separately');
    expect(html).toContain('Bring my ReelForge projects here');
    expect(html).toContain('Copy legacy export script');
    expect(html).toContain('Download export script');
    expect(html).toContain('Microsoft tokens and shared-library trust are never exported');
  });
});
