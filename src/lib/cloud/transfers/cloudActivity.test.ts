import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cloudActivityKey, cloudReadState, markCloudActivityRead, readCloudActivity, recordCloudActivity } from './cloudActivity';
import type { AzureSasConnection, CloudFile } from '../storage/cloudStorage';

const connection: AzureSasConnection = {
  provider: 'azure-blob', account: 'account', container: 'media', containerUrl: 'https://account.blob.core.windows.net/media',
  expiresAt: 100, connectedAt: 1, remembered: false,
};
const file: CloudFile = {
  kind: 'file', name: 'clip.mp4', path: 'Clips/clip.mp4', contentType: 'video/mp4', size: 10, modified: 100,
};
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  });
});
afterEach(() => vi.unstubAllGlobals());

it('persists independent download and project markers without losing either', () => {
  const key = cloudActivityKey(connection, file);
  expect(readCloudActivity(key)).toEqual({});
  const downloaded = recordCloudActivity(key, 'downloadedAt');
  expect(readCloudActivity(key)).toEqual(downloaded);
  expect(downloaded).toMatchObject({ readState: 'read' });
  recordCloudActivity(key, 'projectCreatedAt');
  expect(readCloudActivity(key)).toEqual({
    readState: 'read', downloadedAt: downloaded.downloadedAt, projectCreatedAt: expect.any(Number),
  });
});

it('uses an explicit read/unread state and migrates old timestamp-only records', () => {
  const key = cloudActivityKey(connection, file);
  expect(cloudReadState(readCloudActivity(key))).toBe('unread');
  localStorage.setItem(key, '{"downloadedAt":123}');
  expect(readCloudActivity(key)).toEqual({ readState: 'read', downloadedAt: 123 });
  localStorage.removeItem(key);
  expect(markCloudActivityRead(key)).toEqual({ readState: 'read' });
  expect(cloudReadState(readCloudActivity(key))).toBe('read');
});

it('isolates sources, file paths and replacements but not refreshed SAS credentials', () => {
  const key = cloudActivityKey(connection, file);
  expect(cloudActivityKey({ ...connection, containerUrl: `${connection.containerUrl}?sig=secret` }, file)).toBe(key);
  expect(key).not.toContain('secret');
  expect(cloudActivityKey({ ...connection, containerUrl: 'https://other.blob.core.windows.net/media' }, file)).not.toBe(key);
  expect(cloudActivityKey(connection, { ...file, path: 'other/clip.mp4' })).not.toBe(key);
  expect(cloudActivityKey(connection, { ...file, modified: 200 })).not.toBe(key);
});

it('treats a new shared-library asset version as unread without changing direct identities', () => {
  const library = {
    provider: 'streamstudio-library', tenantId: 'tenant', clientId: 'client',
    serviceAddress: 'https://library.example.test/', remembered: true,
  } as const;
  const first = { ...file, assetVersion: 1 };
  const replacement = { ...first, assetVersion: 2 };
  const key = cloudActivityKey(library, first);
  recordCloudActivity(key, 'downloadedAt');
  expect(cloudReadState(readCloudActivity(cloudActivityKey(library, replacement)))).toBe('unread');
  expect(cloudActivityKey(connection, first)).toBe(cloudActivityKey(connection, file));
  expect(cloudActivityKey(library, file)).not.toBe(key);
});

it('migrates versionless shared-library activity once so replacements remain unread', () => {
  const library = {
    provider: 'streamstudio-library', tenantId: 'tenant', clientId: 'client',
    serviceAddress: 'https://library.example.test/', remembered: true,
  } as const;
  const legacyKey = cloudActivityKey(library, file);
  recordCloudActivity(legacyKey, 'downloadedAt');
  recordCloudActivity(legacyKey, 'projectCreatedAt');

  const firstKey = cloudActivityKey(library, { ...file, assetVersion: 1 });
  const migrated = readCloudActivity(firstKey);
  expect(migrated).toMatchObject({
    readState: 'read', downloadedAt: expect.any(Number), projectCreatedAt: expect.any(Number),
  });
  expect(localStorage.getItem(legacyKey)).toBeNull();
  expect(cloudReadState(readCloudActivity(cloudActivityKey(library, { ...file, assetVersion: 2 })))).toBe('unread');
});

it('surfaces invalid or unavailable local storage instead of silently reporting success', () => {
  const key = cloudActivityKey(connection, file);
  localStorage.setItem(key, '{"downloadedAt":"wrong"}');
  expect(() => readCloudActivity(key)).toThrow('Invalid local cloud activity');
  localStorage.setItem(key, '{"readState":"seen"}');
  expect(() => readCloudActivity(key)).toThrow('Invalid local cloud activity');
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Full'); });
  expect(() => recordCloudActivity('new-key', 'downloadedAt')).toThrow('Full');
});
