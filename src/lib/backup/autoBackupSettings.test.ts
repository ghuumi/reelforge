import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_BACKUP_DAY_MS,
  AUTO_BACKUP_SETTINGS_KEY,
  autoBackupCloudTarget,
  autoBackupDue,
  autoBackupIntervalLabel,
  isAutoBackupCloudApproved,
  parseAutoBackupSettings,
  readAutoBackupSettings,
  saveAutoBackupSettings,
  subscribeAutoBackupSettings,
} from './autoBackupSettings';
import { parseAzureContainerUrl, type AzureSasConnection } from '../cloud/storage/cloudStorage';

const connection: AzureSasConnection = {
  provider: 'azure-blob',
  containerUrl: 'https://account.blob.core.windows.net/backups?sig=secret&se=2029-01-01',
  account: 'account',
  container: 'backups',
  connectedAt: 1,
  expiresAt: 2,
  remembered: false,
};

afterEach(() => vi.unstubAllGlobals());

describe('automatic backup settings', () => {
  it('accepts only complete supported schedules', () => {
    const valid = JSON.stringify({ version: 1, enabled: true, intervalDays: 7, destination: 'cloud' });
    expect(parseAutoBackupSettings(valid)).toEqual({ enabled: true, intervalDays: 7, destination: 'cloud' });
    expect(parseAutoBackupSettings(null)).toBeNull();
    expect(parseAutoBackupSettings('{')).toBeNull();
    expect(parseAutoBackupSettings(JSON.stringify({ version: 2, enabled: true, intervalDays: 7, destination: 'cloud' }))).toBeNull();
    expect(parseAutoBackupSettings(JSON.stringify({ version: 1, enabled: true, intervalDays: 2, destination: 'cloud' }))).toBeNull();
    expect(parseAutoBackupSettings(JSON.stringify({ version: 1, enabled: true, intervalDays: 7, destination: 'browser' }))).toBeNull();
  });

  it('persists validated settings and reads them back', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });

    saveAutoBackupSettings({ enabled: true, intervalDays: 14, destination: 'cloud' });

    expect(values.get(AUTO_BACKUP_SETTINGS_KEY)).toBe(JSON.stringify({
      version: 1,
      enabled: true,
      intervalDays: 14,
      destination: 'cloud',
    }));
    expect(readAutoBackupSettings()).toEqual({ enabled: true, intervalDays: 14, destination: 'cloud' });
  });

  it('defaults to off when storage is blocked or corrupt', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => undefined,
    });
    expect(readAutoBackupSettings()).toEqual({ enabled: false, intervalDays: 7, destination: 'device' });
  });

  it('defaults to off when accessing localStorage itself throws', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    try {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get: () => { throw new Error('blocked'); },
      });
      expect(readAutoBackupSettings()).toEqual({ enabled: false, intervalDays: 7, destination: 'device' });
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it('notifies on local schedule changes and clears but ignores session storage events', () => {
    const target = new EventTarget();
    const localStorage = { clear: vi.fn() };
    const sessionStorage = { clear: vi.fn() };
    Object.assign(target, { localStorage, sessionStorage });
    vi.stubGlobal('window', target);
    const listener = vi.fn();
    const unsubscribe = subscribeAutoBackupSettings(listener);
    try {
      target.dispatchEvent(Object.assign(new Event('storage'), {
        key: null,
        storageArea: sessionStorage,
      }));
      expect(listener).not.toHaveBeenCalled();
      target.dispatchEvent(Object.assign(new Event('storage'), {
        key: 'another-setting',
        storageArea: localStorage,
      }));
      expect(listener).not.toHaveBeenCalled();
      target.dispatchEvent(Object.assign(new Event('storage'), {
        key: AUTO_BACKUP_SETTINGS_KEY,
        storageArea: sessionStorage,
      }));
      expect(listener).not.toHaveBeenCalled();
      target.dispatchEvent(Object.assign(new Event('storage'), {
        key: AUTO_BACKUP_SETTINGS_KEY,
        storageArea: localStorage,
      }));
      expect(listener).toHaveBeenCalledOnce();
      target.dispatchEvent(Object.assign(new Event('storage'), {
        key: null,
        storageArea: localStorage,
      }));
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it('invalidates conservatively when local storage becomes inaccessible but ignores known session events', () => {
    const target = new EventTarget();
    const localStorage = { clear: vi.fn() };
    const sessionStorage = { clear: vi.fn() };
    Object.defineProperties(target, {
      localStorage: { configurable: true, get: () => { throw new Error('blocked'); } },
      sessionStorage: { configurable: true, value: sessionStorage },
    });
    vi.stubGlobal('window', target);
    const listener = vi.fn();
    const unsubscribe = subscribeAutoBackupSettings(listener);
    try {
      target.dispatchEvent(Object.assign(new Event('storage'), {
        key: AUTO_BACKUP_SETTINGS_KEY,
        storageArea: sessionStorage,
      }));
      expect(listener).not.toHaveBeenCalled();
      target.dispatchEvent(Object.assign(new Event('storage'), {
        key: null,
        storageArea: localStorage,
      }));
      expect(listener).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it('only approves the selected Azure account, cloud endpoint, and container', () => {
    const target = autoBackupCloudTarget(connection)!;
    const settings = { enabled: true, intervalDays: 7 as const, destination: 'cloud' as const, cloudTarget: target };
    expect(isAutoBackupCloudApproved(settings, connection)).toBe(true);
    expect(isAutoBackupCloudApproved(settings, { ...connection, containerUrl: connection.containerUrl.replace('secret', 'renewed') })).toBe(true);
    expect(isAutoBackupCloudApproved(settings, { ...connection, account: 'other', containerUrl: connection.containerUrl.replace('account.', 'other.') })).toBe(false);
    expect(isAutoBackupCloudApproved(settings, { ...connection, container: 'other', containerUrl: connection.containerUrl.replace('/backups?', '/other?') })).toBe(false);
    expect(isAutoBackupCloudApproved(settings, { ...connection, containerUrl: connection.containerUrl.replace('windows.net', 'usgovcloudapi.net') })).toBe(false);
    expect(isAutoBackupCloudApproved(settings, null)).toBe(false);
    expect(isAutoBackupCloudApproved({ ...settings, cloudTarget: undefined }, connection)).toBe(false);
  });

  it('accepts existing Azure endpoint syntax and binds the non-default port', () => {
    const url = 'https://a.blob.core.windows.net:8443/%24root/?sp=rcw&sig=secret&se=2099-01-01';
    const azure = parseAzureContainerUrl(url);
    const cloudTarget = autoBackupCloudTarget(azure);
    expect(cloudTarget).toEqual({ host: 'a.blob.core.windows.net:8443', container: '$root' });
    const settings = { enabled: true, intervalDays: 7 as const, destination: 'cloud' as const, cloudTarget: cloudTarget! };
    expect(isAutoBackupCloudApproved(settings, azure)).toBe(true);
    expect(isAutoBackupCloudApproved(settings, parseAzureContainerUrl(url.replace(':8443', ':8444')))).toBe(false);
    expect(isAutoBackupCloudApproved(settings, parseAzureContainerUrl(url.replace(':8443', '')))).toBe(false);
    expect(isAutoBackupCloudApproved(settings, parseAzureContainerUrl(url.replace('%24root/', '$root')))).toBe(true);
  });

  it('stores only the approved target without credentials, and legacy schedules are unapproved', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    const cloudTarget = { ...autoBackupCloudTarget(connection)!, token: 'secret' };
    saveAutoBackupSettings({ enabled: true, intervalDays: 7, destination: 'cloud', cloudTarget });
    const raw = values.get(AUTO_BACKUP_SETTINGS_KEY)!;
    expect(raw).not.toContain('secret');
    expect(readAutoBackupSettings().cloudTarget).toEqual({ host: 'account.blob.core.windows.net', container: 'backups' });
    const legacy = parseAutoBackupSettings(JSON.stringify({ version: 1, enabled: true, intervalDays: 7, destination: 'cloud' }))!;
    expect(isAutoBackupCloudApproved(legacy, connection)).toBe(false);
  });

  it('rejects malformed or credential-bearing target identities', () => {
    for (const host of ['account.blob.core.windows.net?sig=secret', 'evil.example', 'https://account.blob.core.windows.net']) {
      expect(parseAutoBackupSettings(JSON.stringify({
        version: 1, enabled: true, intervalDays: 7, destination: 'cloud',
        cloudTarget: { host, container: 'backups' },
      }))).toBeNull();
    }
    expect(autoBackupCloudTarget({ ...connection, containerUrl: 'https://account.blob.core.windows.net/other?sig=secret' })).toBeNull();
    const hostile = parseAzureContainerUrl('https://account.blob.core.windows.net/backups%3Fsig%3Dsecret?sp=rcw&sig=secret&se=2099-01-01');
    expect(autoBackupCloudTarget(hostile)).toBeNull();
    expect(autoBackupCloudTarget({ ...connection, containerUrl: 'https://account.blob.core.windows.net.evil.example/backups?sig=secret' })).toBeNull();
  });
});

describe('automatic backup scheduling', () => {
  const settings = { enabled: true, intervalDays: 7 as const, destination: 'device' as const };

  it('runs a first backup or an interval that has elapsed exactly', () => {
    const now = Date.parse('2026-12-18T23:00:00Z');
    expect(autoBackupDue(settings, null, now)).toBe(true);
    expect(autoBackupDue(settings, now - 7 * AUTO_BACKUP_DAY_MS, now)).toBe(true);
    expect(autoBackupDue(settings, now - 7 * AUTO_BACKUP_DAY_MS + 1, now)).toBe(false);
  });

  it('runs immediately when a saved timestamp is in the future', () => {
    const now = Date.parse('2026-12-18T23:00:00Z');
    expect(autoBackupDue(settings, now + AUTO_BACKUP_DAY_MS, now)).toBe(true);
  });

  it('stays off and labels each cadence clearly', () => {
    expect(autoBackupDue({ ...settings, enabled: false }, null, Date.now())).toBe(false);
    expect(autoBackupIntervalLabel(1)).toBe('Every day');
    expect(autoBackupIntervalLabel(30)).toBe('Every 30 days');
  });
});

