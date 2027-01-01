import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { StorageAccountSheet } from './StorageAccountSheet';
import {
  connectLibrary, disconnectLibrary, isLibrarySettingsTrusted, trustLibrarySettings, uploadLibraryReel, type LibraryConnection,
} from '../../../lib/cloud/storage/cloudLibrary';
import { Toggle } from '../../shared/common';
import { ReelUploadButton } from '../../editor/export/ReelUploadButton';
import { confirmDialog } from '../../shared/dialog';
import { selectCloudBrowseSource } from '../../../lib/cloud/authentication/cloudAccess';
import type { AzureBlobConnection } from '../../../lib/cloud/storage/cloudStorage';
import { listFolders } from '../../../lib/db';

const settings = {
  tenantId: '11111111-1111-4111-8111-111111111111', clientId: '22222222-2222-4222-8222-222222222222',
  serviceAddress: 'https://library.example.test/',
};
const connection: LibraryConnection = { ...settings, provider: 'streamstudio-library', remembered: false };
const harness = vi.hoisted(() => ({
  state: [] as unknown[], cursor: 0, supported: true, connection: null as LibraryConnection | null,
  removalPending: false,
  direct: null as AzureBlobConnection | null,
  quick: null as null | { resolve: (text: string, signal?: AbortSignal) => Promise<unknown>; ScanButton: () => null },
}));
vi.mock('@experimental', () => ({ experimental: { get LibraryConnect() { return harness.quick; } } }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    if (!(index in harness.state)) harness.state[index] = typeof initial === 'function' ? initial() : initial;
    return [harness.state[index], (value: unknown) => {
      harness.state[index] = typeof value === 'function' ? value(harness.state[index]) : value;
    }];
  },
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: (effect: () => void) => { effect(); },
}));
vi.mock('../../../lib/cloud/authentication/azureIdentity', () => ({ supportsMicrosoftStorage: () => harness.supported }));
vi.mock('../../../lib/cloud/authentication/cloudAccess', () => ({ selectCloudBrowseSource: vi.fn() }));
vi.mock('../../../lib/cloud/storage/cloudStorage', async (original) => ({
  ...await original<typeof import('../../../lib/cloud/storage/cloudStorage')>(),
  readCloudConnection: () => harness.direct,
}));
vi.mock('../../../lib/cloud/storage/cloudLibrary', async (original) => ({
  ...await original<typeof import('../../../lib/cloud/storage/cloudLibrary')>(),
  readLibraryConnection: () => harness.connection,
  isLibraryRemovalPending: () => harness.removalPending,
  restoreLibraryConnection: vi.fn(async () => harness.connection),
  readLibrarySettings: () => null,
  isLibrarySettingsTrusted: vi.fn(() => false),
  trustLibrarySettings: vi.fn((value: unknown) => value),
  connectLibrary: vi.fn(),
  disconnectLibrary: vi.fn(async () => { harness.connection = null; harness.removalPending = false; }),
  uploadLibraryReel: vi.fn(async () => ({ blobName: 'Reels/video.mp4', size: 5 })),
}));
vi.mock('../../../lib/db', () => ({ listFolders: vi.fn(async () => []) }));
vi.mock('../../../lib/platform/device', () => ({
  holdWakeLock: () => () => {},
  pickFiles: async () => [new File(['video'], 'video.mp4', { type: 'video/mp4' })],
}));
vi.mock('../../../state/editor/store', () => ({ toast: vi.fn() }));
vi.mock('../../shared/common', () => ({ Sheet: () => null, Toggle: () => null, Progress: () => null }));
vi.mock('../../shared/dialog', () => ({ confirmDialog: vi.fn(async () => true) }));

interface Props {
  children?: ReactNode; disabled?: boolean; value?: string; onScan: (code: string) => void;
  onClick: () => void; onChange: (value: unknown) => void; onSubmit: (event: { preventDefault: () => void }) => void;
}
const text = (node: ReactNode): string => {
  let value = '';
  Children.forEach(node, (child) => {
    if (typeof child === 'string') value += child;
    else if (isValidElement<Props>(child)) value += text(child.props.children);
  });
  return value;
};
function render() {
  harness.cursor = 0;
  const root = StorageAccountSheet({ onClose: () => {}, onBrowse: () => {} });
  const nodes: ReactElement<Props>[] = [];
  const visit = (node: ReactNode) => Children.forEach(node, (child) => {
    if (isValidElement<Props>(child)) { nodes.push(child); visit(child.props.children); }
  });
  visit(root);
  const find = (type: ReactElement['type'], label = '') => {
    const found = nodes.find((node) => node.type === type && text(node).includes(label));
    if (!found) throw new Error(`Missing ${String(type)}: ${label}`);
    return found.props;
  };
  return { text: text(root), find };
}
beforeEach(() => {
  vi.clearAllMocks();
  harness.state = [];
  harness.supported = true;
  harness.connection = null;
  harness.removalPending = false;
  harness.direct = null;
  harness.quick = null;
  vi.mocked(isLibrarySettingsTrusted).mockReturnValue(false);
  vi.mocked(confirmDialog).mockResolvedValue(true);
  vi.mocked(connectLibrary).mockResolvedValue(connection);
});

it('starts with the setup code and retains a separate legacy Azure option', () => {
  const view = render();
  expect(view.text).toContain('Cloud library setup code');
  expect(view.text).toContain('Direct Azure connection (legacy)');
  expect(view.text).not.toContain('Application (client) ID');
  expect(uploadLibraryReel).not.toHaveBeenCalled();
});
it('disables unsupported Microsoft sign-in while explaining the browser alternative', () => {
  harness.supported = false;
  const view = render();
  expect(view.find('button', 'Sign in with Microsoft').disabled).toBe(true);
  expect(view.text).toContain('requires the Android app');
  expect(view.text).toContain('direct Azure container SAS');
});
it('keeps direct Azure files reachable while the shared library is connected', () => {
  harness.connection = connection;
  harness.direct = {
    provider: 'azure-blob', account: 'old', container: 'backups', containerUrl: 'https://old.blob.core.windows.net/backups?sig=old',
    expiresAt: 100, connectedAt: 1, remembered: true,
  };
  const view = render();
  expect(view.text).toContain('Manage direct Azure connection');
  view.find('button', 'Browse direct Azure files').onClick();
  expect(selectCloudBrowseSource).toHaveBeenCalledWith('direct');
});
it('decodes setup and forwards explicit stay-signed-in consent only after submitting', async () => {
  const setup = `streamstudio-cloud-v1:${Buffer.from(JSON.stringify({ version: 1, ...settings })).toString('base64url')}`;
  render().find('textarea').onChange({ target: { value: setup } });
  render().find(Toggle).onChange(true);
  expect(connectLibrary).not.toHaveBeenCalled();
  render().find('form').onSubmit({ preventDefault: () => {} });
  await vi.waitFor(() => expect(connectLibrary).toHaveBeenCalledWith(settings, true, expect.any(AbortSignal)));
  expect(confirmDialog).toHaveBeenCalledWith(expect.objectContaining({
    title: 'Trust this library server?',
    message: expect.stringContaining(settings.serviceAddress),
  }));
  expect(trustLibrarySettings).toHaveBeenCalledWith(settings);
  expect(render().text).toContain('Browse cloud files');
});
it('does not sign in when the exact library server is not approved', async () => {
  const setup = `streamstudio-cloud-v1:${Buffer.from(JSON.stringify({ version: 1, ...settings })).toString('base64url')}`;
  vi.mocked(confirmDialog).mockResolvedValue(false);
  render().find('textarea').onChange({ target: { value: setup } });
  render().find('form').onSubmit({ preventDefault: () => {} });
  await vi.waitFor(() => expect(confirmDialog).toHaveBeenCalledOnce());
  expect(trustLibrarySettings).not.toHaveBeenCalled();
  expect(connectLibrary).not.toHaveBeenCalled();
});
it('clears the local connection when Microsoft sign-out rejects', async () => {
  harness.connection = connection;
  vi.mocked(disconnectLibrary).mockImplementationOnce(async () => {
    harness.connection = null;
    harness.removalPending = true;
    throw new Error('Could not remove the saved sign-in.');
  }).mockImplementationOnce(async () => {
    throw new Error('Still could not remove the saved sign-in.');
  });

  render().find('button', 'Disconnect library').onClick();

  await vi.waitFor(() => {
    expect(render().text).toContain('Could not remove the saved sign-in.');
    expect(render().text).not.toContain('Connected with Microsoft');
  });
  expect(disconnectLibrary).toHaveBeenCalledOnce();
  expect(render().text).toContain('Retry removing sign-in');
  expect(render().find('button', 'Connect directly to Azure').disabled).toBe(true);
  harness.state = [];
  expect(render().text).toContain('Retry removing sign-in');
  render().find('button', 'Retry removing sign-in').onClick();
  await vi.waitFor(() => {
    expect(render().text).toContain('Still could not remove the saved sign-in.');
    expect(render().text).toContain('Retry removing sign-in');
  });
  render().find('button', 'Retry removing sign-in').onClick();
  await vi.waitFor(() => {
    expect(disconnectLibrary).toHaveBeenCalledTimes(3);
    expect(render().text).toContain('Sign in with Microsoft');
    expect(render().text).not.toContain('Retry removing sign-in');
    expect(render().find('button', 'Connect directly to Azure').disabled).toBe(false);
  });
});
it('reuses an already trusted library without asking again', async () => {
  vi.mocked(isLibrarySettingsTrusted).mockReturnValue(true);
  const setup = `streamstudio-cloud-v1:${Buffer.from(JSON.stringify({ version: 1, ...settings })).toString('base64url')}`;
  render().find('textarea').onChange({ target: { value: setup } });
  render().find('form').onSubmit({ preventDefault: () => {} });
  await vi.waitFor(() => expect(connectLibrary).toHaveBeenCalled());
  expect(confirmDialog).not.toHaveBeenCalled();
});
it('shows invalid setup without opening Microsoft sign-in', async () => {
  render().find('textarea').onChange({ target: { value: 'broken' } });
  render().find('form').onSubmit({ preventDefault: () => {} });
  await vi.waitFor(() => expect(render().text).toContain('valid Directory and App IDs'));
  expect(connectLibrary).not.toHaveBeenCalled();
});
it('lets Experimental resolve a library address and offer QR scanning', async () => {
  const ScanButton = () => null;
  harness.quick = { resolve: vi.fn(async () => settings), ScanButton };
  const view = render();
  expect(view.text).toContain('Setup code or library address');
  view.find(ScanButton as never).onScan('streamstudio-cloud-v1:scanned');
  expect(render().find('textarea').value).toBe('streamstudio-cloud-v1:scanned');
  render().find('textarea').onChange({ target: { value: 'studio' } });
  render().find('form').onSubmit({ preventDefault: () => {} });
  await vi.waitFor(() => expect(connectLibrary).toHaveBeenCalledWith(settings, false, expect.any(AbortSignal)));
  expect(harness.quick.resolve).toHaveBeenCalledWith('studio', expect.any(AbortSignal));
});
it('uploads a selected video as a Reel only after an explicit tap', async () => {
  harness.connection = connection;
  const view = render();
  expect(uploadLibraryReel).not.toHaveBeenCalled();
  view.find('button', 'Upload videos to Reels').onClick();
  await vi.waitFor(() => expect(uploadLibraryReel).toHaveBeenCalledWith(connection, expect.any(File), 'video.mp4', expect.objectContaining({ signal: expect.any(AbortSignal) })));
});
it('keeps finished exports local until Upload to Reels is tapped', async () => {
  harness.connection = connection;
  const onBusy = vi.fn();
  const node = ReelUploadButton({ file: new File(['video'], 'export.mp4', { type: 'video/mp4' }), onBusy });
  expect(uploadLibraryReel).not.toHaveBeenCalled();
  let click: (() => void) | undefined;
  Children.forEach(node?.props.children, (child) => {
    if (isValidElement<Props>(child) && child.type === 'button') click = child.props.onClick;
  });
  expect(click).toBeDefined();
  click!();
  await vi.waitFor(() => expect(uploadLibraryReel).toHaveBeenCalledWith(connection, expect.any(File), 'export.mp4', expect.anything()));
  expect(onBusy.mock.calls.map(([busy]) => busy)).toEqual([true, false]);
});
it('preserves the exported project folder below the Reels cloud category', async () => {
  harness.connection = connection;
  vi.mocked(listFolders).mockResolvedValue([{ id: 'folder', name: 'Campaign/2026', createdAt: 1, scope: 'project' }]);
  const onBusy = vi.fn();
  const node = ReelUploadButton({
    file: new File(['video'], 'export.mp4', { type: 'video/mp4' }),
    projectFolderId: 'folder',
    onBusy,
  });
  let click: (() => void) | undefined;
  Children.forEach(node?.props.children, (child) => {
    if (isValidElement<Props>(child) && child.type === 'button') click = child.props.onClick;
  });
  click!();
  await vi.waitFor(() => expect(uploadLibraryReel).toHaveBeenCalledWith(
    connection,
    expect.any(File),
    'export.mp4',
    expect.objectContaining({ folderPath: 'Campaign/2026' }),
  ));
  expect(listFolders).toHaveBeenCalledWith('project');
});
