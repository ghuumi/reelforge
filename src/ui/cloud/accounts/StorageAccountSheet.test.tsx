import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { holdWakeLock } from '../../../lib/platform/device';
import {
  CloudStorageError,
  connectMicrosoftStorage,
  readCloudConnection,
  restoreCloudConnection,
  saveCloudConnection,
  uploadAzureBlob,
  type AzureBlobConnection,
  type MicrosoftConnectOptions,
  type RememberedMicrosoftSettings,
} from '../../../lib/cloud/storage/cloudStorage';
import type { MicrosoftStorageSettings } from '../../../lib/cloud/authentication/azureIdentity';
import { Toggle } from '../../shared/common';
import { DirectStorageAccountSheet as StorageAccountSheet } from './DirectStorageAccountSheet';

const DETAILS = { tenantId: 'tenant', clientId: 'client', containerUrl: 'https://account.blob.core.windows.net/backups' };

const harness = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  microsoft: true,
  settings: null as RememberedMicrosoftSettings | null,
  connection: null as AzureBlobConnection | null,
  files: [] as File[],
  release: vi.fn(),
  native: true,
}));

// Exercise the component's event handlers in the existing Node test environment without a DOM dependency.
vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: <T,>(initial: T | (() => T)) => {
    const index = harness.cursor++;
    if (!(index in harness.state)) harness.state[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [harness.state[index], (value: T) => { harness.state[index] = value; }];
  },
  useRef: <T,>(initial: T) => ({ current: initial }),
  useEffect: (effect: () => unknown) => { effect(); },
}));
vi.mock('../../../lib/cloud/authentication/azureIdentity', () => ({ supportsMicrosoftStorage: () => harness.microsoft }));
vi.mock('../../../lib/shared/util', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/shared/util')>(),
  isNativeApp: () => harness.native,
}));
vi.mock('../../../lib/cloud/storage/cloudStorage', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/cloud/storage/cloudStorage')>(),
  readCloudConnection: vi.fn(() => harness.connection),
  restoreCloudConnection: vi.fn(async () => null),
  readMicrosoftStorageSettings: () => harness.settings,
  testCloudConnection: vi.fn(async () => {}),
  saveCloudConnection: vi.fn((connection, remembered) => ({ ...connection, remembered })),
  connectMicrosoftStorage: vi.fn(async (settings: MicrosoftStorageSettings, options: MicrosoftConnectOptions) => ({
    provider: 'azure-blob', auth: 'microsoft', ...settings, account: 'account', container: 'backups', connectedAt: 0,
    remembered: options.staySignedIn,
  })),
  uploadAzureBlob: vi.fn(),
}));
vi.mock('../../../lib/platform/device', () => ({
  pickFiles: vi.fn(async () => harness.files),
  holdWakeLock: vi.fn(() => harness.release),
}));
vi.mock('../../../state/editor/store', () => ({ toast: vi.fn() }));
vi.mock('../../../lib/platform/haptics', () => ({ haptic: vi.fn() }));
vi.mock('../../shared/common', () => ({ Sheet: () => null, Toggle: () => null, Progress: () => null }));

interface ElementProps {
  children?: ReactNode;
  checked?: boolean;
  disabled?: boolean;
  label?: string;
  value?: string;
  placeholder?: string;
  'aria-label'?: string;
  onChange: (value: unknown) => void;
  onClick: () => void;
  onSubmit: (event: { preventDefault: () => void }) => void;
}

/** The text a person would read in an element and everything inside it. */
const textOf = (node: ReactNode): string => {
  let text = '';
  Children.forEach(node, (child) => {
    if (typeof child === 'string' || typeof child === 'number') text += child;
    else if (isValidElement<ElementProps>(child)) text += textOf(child.props.children);
  });
  return text;
};

function render() {
  harness.cursor = 0;
  const root = StorageAccountSheet({ onClose: () => {} });
  const elements: ReactElement<ElementProps>[] = [];
  const visit = (node: ReactNode) => {
    Children.forEach(node, (child) => {
      if (!isValidElement<ElementProps>(child)) return;
      elements.push(child);
      visit(child.props.children);
    });
  };
  visit(root);
  const find = (match: (element: ReactElement<ElementProps>) => boolean, what: string) => {
    const element = elements.find(match);
    if (!element) throw new Error(`Missing ${what}`);
    return element.props;
  };
  return {
    text: () => textOf(root),
    find: (type: ReactElement['type']) => find((candidate) => candidate.type === type, String(type)),
    button: (label: string) => find((candidate) => candidate.type === 'button' && textOf(candidate.props.children).includes(label), label),
    input: (name: string) => find(
      (candidate) => candidate.type === 'input' && (candidate.props.placeholder === name || candidate.props['aria-label'] === name),
      name,
    ),
    has: (type: ReactElement['type']) => elements.some((candidate) => candidate.type === type),
    switchTo: (method: string) => {
      const select = elements.find((candidate) => candidate.type === 'select');
      if (!select) throw new Error('Missing connection method');
      select.props.onChange({ target: { value: method } });
      return render();
    },
  };
}

const submit = () => render().find('form').onSubmit({ preventDefault: () => {} });

beforeEach(() => {
  harness.state = [];
  harness.microsoft = true;
  harness.settings = { ...DETAILS, staySignedIn: true };
  harness.connection = null;
  harness.files = [];
  harness.native = true;
  vi.clearAllMocks();
  vi.mocked(readCloudConnection).mockImplementation(() => harness.connection);
  vi.mocked(restoreCloudConnection).mockResolvedValue(null);
});

describe('storage credential persistence consent', () => {
  it('does not carry remembered Microsoft setup consent into SAS credentials', async () => {
    const microsoft = render();
    expect(microsoft.find(Toggle).checked).toBe(true);

    const sas = microsoft.switchTo('sas');
    expect(sas.find(Toggle).label).toBe('Remember on this Android device');
    expect(sas.find(Toggle).checked).toBe(false);
    sas.find('input').onChange({ target: { value: 'https://account.blob.core.windows.net/backups?se=2099-01-01&sr=c&sp=rcw&sig=test' } });
    submit();

    await vi.waitFor(() => expect(saveCloudConnection).toHaveBeenCalledWith(expect.anything(), false));
  });

  it('honors explicit SAS consent and resets it when switching methods again', async () => {
    const sas = render().switchTo('sas');
    sas.find(Toggle).onChange(true);
    const microsoft = render().switchTo('microsoft');
    expect(microsoft.find(Toggle).checked).toBe(false);
    // Remembered details come back as a one-tap sign-in and are still there to change.
    expect(microsoft.text()).toContain('account/backups');
    microsoft.button('Use different details').onClick();
    expect(render().find('input').value).toBe(harness.settings!.containerUrl);
    const switchedBack = render().switchTo('sas');
    expect(switchedBack.find(Toggle).checked).toBe(false);
    switchedBack.find(Toggle).onChange(true);
    switchedBack.find('input').onChange({ target: { value: 'https://account.blob.core.windows.net/backups?se=2099-01-01&sr=c&sp=rcw&sig=test' } });
    submit();

    await vi.waitFor(() => expect(saveCloudConnection).toHaveBeenCalledWith(expect.anything(), true));
  });

  it('starts browser SAS connections without credential persistence consent', () => {
    harness.microsoft = false;
    harness.native = false;
    const browser = render();
    expect(browser.has(Toggle)).toBe(false);
    expect(browser.text()).toContain('only while this page stays open');
  });
});

describe('Microsoft sign-in', () => {
  it('synchronizes a startup restoration that finishes during render', async () => {
    const restored: AzureBlobConnection = {
      provider: 'azure-blob', auth: 'microsoft', containerUrl: DETAILS.containerUrl, account: 'account',
      container: 'backups', connectedAt: 0, tenantId: DETAILS.tenantId, clientId: DETAILS.clientId, remembered: true,
    };
    vi.mocked(readCloudConnection)
      .mockReturnValueOnce(null)
      .mockReturnValue(restored);
    vi.mocked(restoreCloudConnection).mockResolvedValue(restored);

    render();

    await vi.waitFor(() => expect(harness.state[0]).toBe(restored));
    expect(restoreCloudConnection).toHaveBeenCalledOnce();
  });

  it('signs in again with one tap using the remembered details', async () => {
    const sheet = render();
    expect(sheet.has('input')).toBe(false);
    expect(sheet.find(Toggle).label).toBe('Stay signed in');
    expect(sheet.find(Toggle).checked).toBe(true);
    submit();

    await vi.waitFor(() => expect(connectMicrosoftStorage).toHaveBeenCalledWith(
      DETAILS, { rememberDetails: true, staySignedIn: true }, expect.any(AbortSignal),
    ));
  });

  it('keeps details remembered by an earlier version without starting to keep the sign-in', async () => {
    harness.settings = { ...DETAILS, staySignedIn: false };
    expect(render().find(Toggle).checked).toBe(false);
    submit();

    await vi.waitFor(() => expect(connectMicrosoftStorage).toHaveBeenCalledWith(
      DETAILS, { rememberDetails: true, staySignedIn: false }, expect.any(AbortSignal),
    ));
  });

  it('asks only for the container and application ID, leaving the tenant to be found', async () => {
    harness.settings = null;
    const sheet = render();
    expect(sheet.find(Toggle).checked).toBe(false);
    expect(sheet.button('Sign in with Microsoft').disabled).toBe(true);
    sheet.input('https://account.blob.core.windows.net/container').onChange({ target: { value: 'https://account.blob.core.windows.net/media' } });
    render().input('From your Azure app registration').onChange({ target: { value: '22222222-2222-4222-8222-222222222222' } });
    expect(render().input('Directory (tenant) ID').value).toBe('');
    expect(render().button('Sign in with Microsoft').disabled).toBe(false);
    submit();

    await vi.waitFor(() => expect(connectMicrosoftStorage).toHaveBeenCalledWith({
      tenantId: '', clientId: '22222222-2222-4222-8222-222222222222', containerUrl: 'https://account.blob.core.windows.net/media',
    }, { rememberDetails: false, staySignedIn: false }, expect.any(AbortSignal)));
  });
});

describe('uploads', () => {
  const file = (name: string) => new File([name], name, { type: 'video/mp4' });

  beforeEach(() => {
    harness.connection = {
      provider: 'azure-blob', containerUrl: 'https://account.blob.core.windows.net/backups?sig=test', account: 'account',
      container: 'backups', connectedAt: 0, expiresAt: Date.parse('2099-01-01'), remembered: false,
    };
    harness.files = [file('a.mp4'), file('b.mp4'), file('c.mp4')];
  });

  it('keeps the screen on and offers to finish only the files that failed', async () => {
    vi.mocked(uploadAzureBlob)
      .mockResolvedValueOnce({ blobName: 'reelforge/uploads/a.mp4', size: 5 })
      .mockRejectedValueOnce(new CloudStorageError('The connection to Azure dropped.', { code: 'network' }))
      .mockImplementation(async (_connection, blob, name) => ({ blobName: `reelforge/uploads/${name}`, size: blob.size }));

    render().button('Upload files').onClick();
    await vi.waitFor(() => expect(render().text()).toContain('Upload the 2 files that didn’t finish'));
    expect(render().text()).toContain('The connection to Azure dropped.');
    render().button('Upload the 2 files that didn’t finish').onClick();

    await vi.waitFor(() => expect(uploadAzureBlob).toHaveBeenCalledTimes(4));
    expect(vi.mocked(uploadAzureBlob).mock.calls.map(([, , name]) => name)).toEqual(['a.mp4', 'b.mp4', 'b.mp4', 'c.mp4']);
    await vi.waitFor(() => expect(render().text()).toMatch(/a\.mp4.*b\.mp4.*c\.mp4/));
    expect(holdWakeLock).toHaveBeenCalledTimes(2);
    expect(harness.release).toHaveBeenCalledTimes(2);
  });

  it('goes back to sign-in when the Microsoft sign-in ends during an upload', async () => {
    harness.connection = { ...harness.connection!, auth: 'microsoft', tenantId: 'tenant', clientId: 'client' } as AzureBlobConnection;
    vi.mocked(uploadAzureBlob).mockImplementation(async () => {
      harness.connection = null;
      throw new CloudStorageError('Your Microsoft sign-in has ended.', { code: 'signed-out' });
    });

    render().button('Upload files').onClick();

    await vi.waitFor(() => expect(render().text()).toContain('Sign in with Microsoft'));
    expect(render().text()).toContain('Your Microsoft sign-in has ended.');
  });
});
