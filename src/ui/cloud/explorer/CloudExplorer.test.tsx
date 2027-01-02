import { Children, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CloudActivity } from '../../../lib/cloud/transfers/cloudActivity';
import { cloudActivityKey, readCloudActivity, recordCloudActivity } from '../../../lib/cloud/transfers/cloudActivity';
import {
  listCloudFiles, restoreBrowseConnection, selectCloudBrowseSource, type CloudConnection,
} from '../../../lib/cloud/authentication/cloudAccess';
import type { CloudFile } from '../../../lib/cloud/storage/cloudStorage';
import { downloadToDevice, fetchAsFiles, type DeviceDownload } from '../../../lib/cloud/transfers/cloudTransfer';
import { startProject } from '../../editor/actions';
import { openStudioSource } from '../../../lib/navigation/route';
import { afterClosing } from '../../../lib/navigation/back';
import { CloudExplorer } from './CloudExplorer';
import { CloudFileSheet } from './CloudFileSheet';
import { CalendarSheet } from './CalendarSheet';
import { StorageAccountSheet } from '../accounts/StorageAccountSheet';

const harness = vi.hoisted(() => ({
  slots: [] as unknown[], cursor: 0, dirty: false,
  effects: [] as (() => void)[], cleanups: new Map<number, () => void>(),
  connection: null as CloudConnection | null,
  library: null as CloudConnection | null,
}));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) harness.slots[index] = typeof initial === 'function' ? initial() : initial;
    return [harness.slots[index], (value: unknown) => {
      harness.slots[index] = typeof value === 'function' ? value(harness.slots[index]) : value;
      harness.dirty = true;
    }];
  },
  useRef: (current: unknown) => {
    const index = harness.cursor++;
    return harness.slots[index] ??= { current };
  },
  useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
    const index = harness.cursor++;
    const previous = harness.slots[index] as unknown[] | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous[i]))) {
      harness.slots[index] = deps;
      harness.effects.push(() => {
        harness.cleanups.get(index)?.();
        harness.cleanups.delete(index);
        const cleanup = effect();
        if (cleanup) harness.cleanups.set(index, cleanup);
      });
    }
  },
  useMemo: (compute: () => unknown) => compute(),
  useCallback: (callback: unknown) => callback,
}));
vi.mock('react-dom', () => ({ createPortal: (node: ReactNode) => node }));
vi.mock('../../../lib/navigation/back', () => ({ useBack: vi.fn(), afterClosing: vi.fn(async () => {}) }));
vi.mock('../../../lib/cloud/authentication/cloudAccess', () => ({
  readBrowseConnection: () => harness.connection,
  availableBrowseConnections: () => ({ direct: harness.connection?.provider === 'azure-blob' ? harness.connection : source, library: harness.library }),
  selectCloudBrowseSource: vi.fn((selection: string) => { if (selection === 'library') harness.connection = harness.library; }),
  restoreBrowseConnection: vi.fn(async () => harness.connection),
  canBrowse: () => true,
  connectionLabel: () => 'Storage',
  listCloudFiles: vi.fn(),
  previewCloudUrl: vi.fn(async () => null),
}));
vi.mock('../../../lib/cloud/transfers/cloudTransfer', () => ({
  downloadToDevice: vi.fn(), fetchAsFiles: vi.fn(), downloadSummary: () => 'Downloaded', overallFraction: () => 0,
}));
vi.mock('../../../lib/platform/haptics', () => ({ haptic: vi.fn() }));
vi.mock('../../../state/editor/store', () => ({ toast: vi.fn() }));
vi.mock('../../editor/actions', () => ({ startProject: vi.fn(async () => true) }));
vi.mock('../../../lib/navigation/route', () => ({ goHome: vi.fn(), openStudioSource: vi.fn() }));
vi.mock('../../shared/common', () => ({ loadPrefs: (_key: string, fallback: unknown) => fallback, savePrefs: vi.fn(), Progress: () => null, Sheet: () => null }));
vi.mock('../accounts/StorageAccountSheet', () => ({ StorageAccountSheet: () => null }));

const source: CloudConnection = {
  provider: 'azure-blob', account: 'account', container: 'media', containerUrl: 'https://account.blob.core.windows.net/media',
  expiresAt: 100, connectedAt: 1, remembered: false,
};
const file: CloudFile = {
  kind: 'file', name: 'clip.mp4', path: 'clip.mp4', size: 10, modified: 100, contentType: 'video/mp4',
};
interface Props {
  children?: ReactNode; entry?: CloudFile; activity?: CloudActivity; readState?: string;
  value?: string;
  'aria-label'?: string; 'aria-pressed'?: boolean; type?: string; checked?: boolean;
  onClick?: () => void; onClose?: () => void; onToggle?: (path: string) => void; onFile?: (file: CloudFile) => void;
  onChange?: (event: { target: { value?: string; checked?: boolean } }) => void;
}
let nodes: ReactElement<Props>[];
function render() {
  harness.cursor = 0;
  harness.dirty = false;
  nodes = [];
  const visit = (node: ReactNode) => Children.forEach(node, (child) => {
    if (isValidElement<ComponentProps<typeof CloudFileSheet>>(child) && child.type === CloudFileSheet) {
      return visit(CloudFileSheet(child.props));
    }
    if (isValidElement<ComponentProps<typeof CalendarSheet>>(child) && child.type === CalendarSheet) {
      return visit(CalendarSheet(child.props));
    }
    if (isValidElement<Props>(child)) { nodes.push(child); visit(child.props.children); }
  });
  visit(CloudExplorer());
  for (const effect of harness.effects.splice(0)) effect();
}
async function settle(maxIterations = 10) {
  for (let i = 0; i < maxIterations; i++) {
    await Promise.resolve();
    if (harness.dirty) render();
  }
}
function find(predicate: (node: ReactElement<Props>) => boolean) {
  const node = nodes.find(predicate);
  if (!node) throw new Error('Missing explorer element');
  return node.props;
}
const row = () => find((node) => node.props.entry?.path === file.path);
const button = (label: string) => nodes.find((node) => node.type === 'button' && Children.toArray(node.props.children).includes(label));
async function switchSource(connection: CloudConnection) {
  find((node) => node.props['aria-label'] === 'Storage account').onClick!();
  render();
  harness.connection = connection;
  find((node) => node.type === StorageAccountSheet).onClose!();
  await settle();
}
function showReadFiles() {
  find((node) => node.props['aria-label'] === 'Filter cloud files').onClick!();
  render();
  const checkbox = find((node) => node.type === 'input' && node.props.type === 'checkbox');
  checkbox.onChange!({ target: { checked: false } });
  render();
  button('Apply')!.props.onClick!();
  render();
}
function installCloudHistory(state: unknown = null, deferFrames = false) {
  let current = state;
  let scrollY = 128;
  let lastFrame = 0;
  const listeners = new Set<() => void>();
  const frames = new Map<number, FrameRequestCallback>();
  const scrollTo = vi.fn((options: ScrollToOptions) => {
    scrollY = typeof options.top === 'number' ? options.top : scrollY;
  });
  vi.stubGlobal('location', { hash: '#/cloud', href: 'https://reelly.example/#/cloud' });
  vi.stubGlobal('history', {
    get state() { return current; },
    replaceState(next: unknown) { current = next; },
  });
  vi.stubGlobal('window', {
    get scrollY() { return scrollY; },
    scrollTo,
    addEventListener: vi.fn((type: string, listener: () => void) => { if (type === 'scroll') listeners.add(listener); }),
    removeEventListener: vi.fn((type: string, listener: () => void) => { if (type === 'scroll') listeners.delete(listener); }),
    setTimeout: (callback: TimerHandler, delay?: number) => setTimeout(callback, delay),
    clearTimeout: (id: number) => clearTimeout(id),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      const id = ++lastFrame;
      if (deferFrames) frames.set(id, callback);
      else callback(0);
      return id;
    },
    cancelAnimationFrame: vi.fn((id: number) => { frames.delete(id); }),
  });
  return {
    state: () => current, scrollTo,
    setScroll: (value: number) => { scrollY = value; for (const listener of listeners) listener(); },
    flushFrames: () => {
      const queued = [...frames.values()];
      frames.clear();
      for (const callback of queued) callback(0);
    },
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(restoreBrowseConnection).mockResolvedValue(null);
  vi.mocked(afterClosing).mockImplementation(async () => {});
  harness.slots = [];
  harness.effects = [];
  harness.cleanups.clear();
  harness.connection = source;
  harness.library = null;
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  });
  vi.stubGlobal('document', { body: {} });
  vi.mocked(listCloudFiles).mockReset().mockResolvedValue({ files: [file], folders: [], nextMarker: null, prefix: '' });
  vi.mocked(downloadToDevice).mockReset();
  vi.mocked(fetchAsFiles).mockReset();
  vi.mocked(restoreBrowseConnection).mockReset().mockImplementation(async () => harness.connection);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('offers a source switch when a legacy direct connection and shared library coexist', async () => {
  const library: CloudConnection = { provider: 'streamstudio-library', tenantId: 'tenant', clientId: 'client', serviceAddress: 'https://library.example.test/', remembered: true };
  harness.library = library;
  render();
  await settle();
  const control = find((node) => node.type === 'select' && Children.toArray(node.props.children).some((child) => isValidElement<{ value?: string }>(child) && child.props.value === 'library'));
  control.onChange!({ target: { value: 'library' } });
  await settle();
  expect(selectCloudBrowseSource).toHaveBeenCalledWith('library');
  expect(listCloudFiles).toHaveBeenLastCalledWith(library, expect.anything());
});

it('keeps late download callbacks isolated by source and file revision in displayed history', async () => {
  let finish!: (value: DeviceDownload) => void;
  vi.mocked(downloadToDevice).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  render();
  await settle();
  row().onToggle!(file.path);
  render();
  find((node) => node.type === 'button' && Children.toArray(node.props.children).includes('Download')).onClick!();
  const [, , options] = vi.mocked(downloadToDevice).mock.calls[0];
  const otherSource = { ...source, containerUrl: 'https://other.blob.core.windows.net/media' };
  recordCloudActivity(cloudActivityKey(otherSource, file), 'projectCreatedAt');
  await switchSource(otherSource);
  showReadFiles();
  expect(row().activity).toEqual({ readState: 'read', projectCreatedAt: expect.any(Number) });
  options?.onSaved?.(file);
  await settle();
  expect(row().activity).toEqual({ readState: 'read', projectCreatedAt: expect.any(Number) });
  expect(readCloudActivity(cloudActivityKey(source, file))).toEqual({ readState: 'read', downloadedAt: expect.any(Number) });

  await switchSource(source);
  showReadFiles();
  expect(row().activity?.downloadedAt).toEqual(expect.any(Number));
  vi.mocked(listCloudFiles).mockResolvedValue({ files: [{ ...file, modified: 200 }], folders: [], nextMarker: null, prefix: '' });
  find((node) => node.props['aria-label'] === 'Refresh').onClick!();
  await settle();
  options?.onSaved?.(file);
  await settle();
  expect(row().activity).toEqual({});
  finish({ saved: 1, missing: [], folder: null });
  await settle();
});

it('hands only fetched file identities to the editor without marking project creation', async () => {
  const missing = { ...file, path: 'gone.mp4', name: 'gone.mp4' };
  vi.mocked(listCloudFiles).mockResolvedValue({ files: [missing, file], folders: [], nextMarker: null, prefix: '' });
  const fetched = [new File(['video'], file.name)];
  vi.mocked(fetchAsFiles).mockResolvedValue({ files: fetched, missing: [missing] });
  render();
  await settle();
  for (const entry of [missing, file]) row().onToggle!(entry.path);
  render();
  find((node) => node.type === 'button' && Children.toArray(node.props.children).includes('Start project')).onClick!();
  await settle();
  expect(startProject).toHaveBeenCalledWith(fetched, {
    cloudActivityKeys: [cloudActivityKey(source, file)],
  });
  expect(readCloudActivity(cloudActivityKey(source, file))).toEqual({ readState: 'read' });
});

it('keeps the cloud history entry and saves the selected folder position before opening a project', async () => {
  const browser = installCloudHistory();
  const secretSource = { ...source, containerUrl: `${source.containerUrl}?sig=secret-token` } satisfies CloudConnection;
  harness.connection = secretSource;
  vi.mocked(fetchAsFiles).mockResolvedValue({ files: [new File(['video'], file.name)], missing: [] });
  render();
  await settle();
  row().onToggle!(file.path);
  render();
  button('Start project')!.props.onClick!();
  await settle();

  expect(startProject).toHaveBeenCalledWith(expect.any(Array), {
    cloudActivityKeys: [cloudActivityKey(secretSource, file)],
  });
  expect(browser.state()).toMatchObject({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: '', scope: 'folder', readState: 'unread',
      anchorPath: file.path, scrollY: 128,
    },
  });
  expect(JSON.stringify(browser.state())).not.toContain('secret-token');
});

it('restores the saved cloud folder, filters and scroll position on return', async () => {
  const browser = installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Reels/', scope: 'all', query: 'clip', kind: 'video',
      range: null, readState: null, anchorPath: file.path, scrollY: 412,
    },
  });
  render();
  await settle();

  expect(listCloudFiles).toHaveBeenCalledWith(source, {
    prefix: 'Reels/', delimiter: null, signal: expect.any(AbortSignal),
  });
  expect(browser.scrollTo).toHaveBeenCalledWith({ top: 412 });
});

it('waits for connection restoration before listing or replacing the saved browse position', async () => {
  let finish!: (connection: CloudConnection | null) => void;
  const restored = new Promise<CloudConnection | null>((resolve) => { finish = resolve; });
  vi.mocked(restoreBrowseConnection).mockReturnValueOnce(restored);
  const saved = {
    target: source.containerUrl, prefix: 'Reels/', scope: 'folder' as const, query: 'clip', kind: 'video' as const,
    range: null, readState: null, anchorPath: file.path, scrollY: 412,
  };
  const browser = installCloudHistory({ rfCloudBrowse: saved });

  render();
  await settle();
  expect(listCloudFiles).not.toHaveBeenCalled();
  expect(browser.state()).toEqual({ rfCloudBrowse: saved });

  finish(source);
  await settle();
  expect(listCloudFiles).toHaveBeenCalledWith(source, {
    prefix: 'Reels/', delimiter: '/', signal: expect.any(AbortSignal),
  });
  expect(browser.scrollTo).toHaveBeenCalledWith({ top: 412 });
});

it('does not apply an initial direct connection position to a restored library', async () => {
  const library: CloudConnection = {
    provider: 'streamstudio-library', tenantId: 'tenant', clientId: 'client',
    serviceAddress: 'https://library.example.test/', remembered: true,
  };
  vi.mocked(restoreBrowseConnection).mockResolvedValueOnce(library);
  installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Direct/', scope: 'all', query: 'old', kind: 'video',
      range: null, readState: null, anchorPath: file.path, scrollY: 412,
    },
  });
  render();
  await settle();
  expect(listCloudFiles).toHaveBeenCalledWith(library, {
    prefix: '', delimiter: '/', signal: expect.any(AbortSignal),
  });
  expect(find((node) => node.props['aria-label'] === 'Search this folder').value).toBe('');
});

it('loads earlier continuation pages until the returning video position is available', async () => {
  const earlier = { ...file, path: 'Reels/older.mp4', name: 'older.mp4' };
  const target = { ...file, path: 'Reels/clip.mp4' };
  installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Reels/', scope: 'folder', query: '', kind: 'all',
      range: null, readState: null, anchorPath: target.path, scrollY: 640, loadedPages: 2,
    },
  });
  vi.mocked(listCloudFiles)
    .mockReset()
    .mockResolvedValueOnce({ files: [earlier], folders: [], nextMarker: 'next-page', prefix: 'Reels/' })
    .mockResolvedValueOnce({ files: [target], folders: [], nextMarker: null, prefix: 'Reels/' });

  render();
  await settle();

  expect(listCloudFiles).toHaveBeenLastCalledWith(source, {
    prefix: 'Reels/', delimiter: '/', marker: 'next-page', signal: expect.any(AbortSignal),
  });
  expect(window.scrollTo).toHaveBeenCalledWith({ top: 640 });
});

it('retains the saved return position after a continuation page fails', async () => {
  const target = { ...file, path: 'Reels/clip.mp4' };
  const browser = installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Reels/', scope: 'folder', query: '', kind: 'all',
      range: null, readState: null, anchorPath: target.path, scrollY: 640, loadedPages: 3,
    },
  });
  vi.mocked(listCloudFiles)
    .mockResolvedValueOnce({ files: [], folders: [], nextMarker: 'next-page', prefix: 'Reels/' })
    .mockRejectedValueOnce(new Error('Offline'))
    .mockRejectedValueOnce(new Error('Still offline'))
    .mockResolvedValueOnce({ files: [], folders: [], nextMarker: 'third-page', prefix: 'Reels/' })
    .mockResolvedValueOnce({ files: [target], folders: [], nextMarker: null, prefix: 'Reels/' });

  render();
  await settle();
  expect(listCloudFiles).toHaveBeenCalledTimes(2);
  button('Load more files')!.props.onClick!();
  await settle();
  expect(listCloudFiles).toHaveBeenCalledTimes(3);
  button('Load more files')!.props.onClick!();
  await settle();

  expect(listCloudFiles).toHaveBeenCalledTimes(5);
  expect(browser.scrollTo).toHaveBeenCalledWith({ top: 640 });
});

it('does not fetch pages beyond the previously loaded page count, even for duplicate entries', async () => {
  const other = { ...file, path: 'Reels/other.mp4', name: 'other.mp4' };
  installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Reels/', scope: 'folder', query: '', kind: 'all',
      range: null, readState: null, anchorPath: 'Reels/not-on-this-page.mp4', scrollY: 640, loadedPages: 2,
    },
  });
  vi.mocked(listCloudFiles)
    .mockResolvedValueOnce({ files: [file, other], folders: [], nextMarker: 'next-page', prefix: 'Reels/' })
    .mockResolvedValueOnce({ files: [file, other], folders: [], nextMarker: 'another-page', prefix: 'Reels/' });

  render();
  await settle();

  expect(listCloudFiles).toHaveBeenCalledTimes(2);
  expect(window.scrollTo).toHaveBeenCalledWith({ top: 640 });
});

it('uses a bounded fallback when an older position has no page count', async () => {
  installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Reels/', scope: 'folder', query: '', kind: 'all',
      range: null, readState: null, anchorPath: 'Reels/missing.mp4', scrollY: 640,
    },
  });
  let page = 0;
  vi.mocked(listCloudFiles).mockImplementation(async () => ({
    files: [], folders: [], nextMarker: `page-${++page}`, prefix: 'Reels/',
  }));
  render();
  await settle(60);
  expect(listCloudFiles).toHaveBeenCalledTimes(5);
  expect(window.scrollTo).toHaveBeenCalledWith({ top: 640 });
});

it('keeps the queued scroll restoration when a missing anchor falls back to the last loaded entry', async () => {
  const kept = { ...file, path: 'Reels/kept.mp4', name: 'kept.mp4' };
  const browser = installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Reels/', scope: 'folder', query: '', kind: 'all',
      range: null, readState: null, anchorPath: 'Reels/deleted.mp4', scrollY: 640, loadedPages: 1,
    },
  }, true);
  vi.mocked(listCloudFiles).mockResolvedValue({ files: [kept], folders: [], nextMarker: null, prefix: 'Reels/' });

  render();
  await settle();
  browser.flushFrames();

  expect(browser.scrollTo).toHaveBeenCalledWith({ top: 640 });
  expect(browser.state()).toMatchObject({ rfCloudBrowse: { anchorPath: kept.path, scrollY: 640 } });
});

it('restores anchors beyond twenty pages when those pages were previously loaded', async () => {
  const earlier = { ...file, path: 'Reels/earlier.mp4', name: 'earlier.mp4' };
  const target = { ...file, path: 'Reels/target.mp4', name: 'target.mp4' };
  installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Reels/', scope: 'folder', query: '', kind: 'all',
      range: null, readState: null, anchorPath: target.path, scrollY: 640, loadedPages: 25,
    },
  });
  let continuation = 0;
  vi.mocked(listCloudFiles).mockImplementation(async (_connection, options) => {
    if (!options?.marker) return { files: [earlier], folders: [], nextMarker: 'page-1', prefix: 'Reels/' };
    continuation++;
    const result = continuation === 24 ? target : {
      ...file, path: `Reels/page-${continuation}.mp4`, name: `page-${continuation}.mp4`,
    };
    return {
      files: [result], folders: [], nextMarker: continuation === 24 ? null : `page-${continuation + 1}`,
      prefix: 'Reels/',
    };
  });

  render();
  await settle(200);

  expect(listCloudFiles).toHaveBeenCalledTimes(25);
  expect(window.scrollTo).toHaveBeenCalledWith({ top: 640 });
});

it('hides read files by default and lets the View Unread checkbox reveal them', async () => {
  recordCloudActivity(cloudActivityKey(source, file), 'downloadedAt');
  render();
  await settle();
  expect(nodes.some((node) => node.props.entry?.path === file.path)).toBe(false);
  expect(find((node) => node.props['aria-label'] === 'Filter cloud files')['aria-pressed']).toBe(true);

  showReadFiles();
  expect(find((node) => node.props['aria-label'] === 'Filter cloud files')['aria-pressed']).toBe(false);
  expect(row().readState).toBe('read');
  expect(row().activity).toEqual({ readState: 'read', downloadedAt: expect.any(Number) });
});

it.each(['failure', 'cancellation'])('retains only unsaved selections after a partial download %s', async (outcome) => {
  const other = { ...file, path: 'other.mp4', name: 'other.mp4' };
  vi.mocked(listCloudFiles).mockResolvedValue({ files: [file, other], folders: [], nextMarker: null, prefix: '' });
  let reject!: (error: Error) => void;
  vi.mocked(downloadToDevice).mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  render();
  await settle();
  row().onToggle!(file.path);
  row().onToggle!(other.path);
  render();
  button('Download')!.props.onClick!();
  const options = vi.mocked(downloadToDevice).mock.calls[0][2];
  options?.onSaved?.(file);
  reject(outcome === 'cancellation' ? Object.assign(new Error('Cancelled'), { name: 'AbortError' }) : new Error('Offline'));
  await settle();
  expect(nodes.some((node) => node.props.entry?.path === file.path)).toBe(false);
  expect(nodes.some((node) => node.type === 'b' && Children.toArray(node.props.children).join('') === '1 selected')).toBe(true);
  vi.mocked(downloadToDevice).mockResolvedValueOnce({ saved: 1, missing: [], folder: null });
  button('Download')!.props.onClick!();
  expect(vi.mocked(downloadToDevice).mock.calls[1][1]).toEqual([other]);
});

it('saves the last loaded entry as the project return frontier', async () => {
  const later = { ...file, path: 'later.mp4', name: 'later.mp4' };
  const browser = installCloudHistory();
  vi.mocked(listCloudFiles)
    .mockResolvedValueOnce({ files: [file], folders: [], nextMarker: 'next-page', prefix: '' })
    .mockResolvedValueOnce({ files: [later], folders: [], nextMarker: null, prefix: '' });
  vi.mocked(fetchAsFiles).mockResolvedValue({ files: [new File(['video'], file.name)], missing: [] });
  render();
  await settle();
  button('Load more files')!.props.onClick!();
  await settle();
  row().onToggle!(file.path);
  render();
  button('Start project')!.props.onClick!();
  await settle();
  expect(browser.state()).toMatchObject({ rfCloudBrowse: { anchorPath: later.path, scrollY: 128, loadedPages: 2 } });
});

it('captures the current browse view and scroll before closing after a project transfer', async () => {
  const browser = installCloudHistory();
  let finish!: (result: { files: File[]; missing: CloudFile[] }) => void;
  vi.mocked(fetchAsFiles).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  vi.mocked(afterClosing).mockImplementation(async () => {
    browser.setScroll(20);
    find((node) => node.props['aria-label'] === 'Search this folder').onChange!({ target: { value: 'after closing' } });
    render();
  });
  render();
  await settle();
  row().onToggle!(file.path);
  render();
  button('Start project')!.props.onClick!();
  await settle();

  find((node) => node.props['aria-label'] === 'Search this folder').onChange!({ target: { value: 'later clips' } });
  render();
  finish({ files: [new File(['video'], file.name)], missing: [] });
  await settle();

  expect(browser.state()).toMatchObject({
    rfCloudBrowse: { query: 'later clips', anchorPath: file.path, scrollY: 128 },
  });
});

it('saves the complete latest browse view when a project fetch finishes', async () => {
  const from = { ...file, path: 'Reels/start.mp4', name: 'start.mp4' };
  const latest = { ...file, path: 'latest.png', name: 'latest.png', contentType: 'image/png' };
  const browser = installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Reels/', scope: 'folder', query: '', kind: 'all',
      range: null, readState: null, anchorPath: from.path, scrollY: 200, loadedPages: 1,
    },
  });
  vi.mocked(listCloudFiles)
    .mockResolvedValueOnce({ files: [from], folders: [], nextMarker: null, prefix: 'Reels/' })
    .mockResolvedValueOnce({ files: [latest], folders: [], nextMarker: null, prefix: '' });
  let finishFetch!: (value: Awaited<ReturnType<typeof fetchAsFiles>>) => void;
  vi.mocked(fetchAsFiles).mockReturnValueOnce(
    new Promise((resolve) => { finishFetch = resolve; }),
  );
  render();
  await settle();
  find((node) => node.props.entry?.path === from.path).onToggle!(from.path);
  render();
  button('Start project')!.props.onClick!();

  find((node) => node.props['aria-label'] === 'Up one folder').onClick!();
  render();
  await settle();
  find((node) => node.props['aria-label'] === 'Search this folder').onChange!({ target: { value: 'latest' } });
  render();
  button('Photos')!.props.onClick!();
  render();
  browser.setScroll(777);
  finishFetch({ files: [new File(['video'], from.name)], missing: [] });
  await settle();

  expect(browser.state()).toMatchObject({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: '', scope: 'folder', query: 'latest', kind: 'image',
      anchorPath: latest.path, scrollY: 777, loadedPages: 1,
    },
  });
});

it.each(['folder', 'scope'])('abandons pending restoration when the %s changes', async (change) => {
  installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Reels/', scope: 'folder', query: '', kind: 'all',
      range: null, readState: null, anchorPath: 'Reels/later.mp4', scrollY: 640,
    },
  });
  vi.mocked(listCloudFiles)
    .mockReturnValueOnce(new Promise(() => {}))
    .mockResolvedValueOnce({ files: [file], folders: [], nextMarker: 'new-page', prefix: '' });
  render();
  await settle();
  if (change === 'folder') find((node) => node.props['aria-label'] === 'Up one folder').onClick!();
  else button('Include subfolders')!.props.onClick!();
  render();
  await settle();
  expect(listCloudFiles).toHaveBeenCalledTimes(2);
  expect(window.scrollTo).not.toHaveBeenCalledWith({ top: 640 });
});

it('captures folder scroll before closing history and ignores scroll events while leaving', async () => {
  const browser = installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Reels/', scope: 'folder', query: '', kind: 'all',
      range: null, readState: null, anchorPath: null, scrollY: 200,
    },
  });
  vi.mocked(fetchAsFiles).mockResolvedValue({ files: [new File(['video'], file.name)], missing: [] });
  vi.mocked(afterClosing).mockImplementation(async () => { browser.setScroll(20); });
  render();
  await settle();
  browser.setScroll(650);
  row().onToggle!(file.path);
  render();
  button('Start project')!.props.onClick!();
  await settle();
  expect(browser.state()).toMatchObject({ rfCloudBrowse: { prefix: 'Reels/', scrollY: 650 } });
});

it('ignores a queued scroll restoration after navigation begins', async () => {
  const browser = installCloudHistory({
    rfCloudBrowse: {
      target: source.containerUrl, prefix: 'Reels/', scope: 'folder', query: '', kind: 'all',
      range: null, readState: null, anchorPath: null, scrollY: 200,
    },
  }, true);
  vi.mocked(fetchAsFiles).mockResolvedValue({ files: [new File(['video'], file.name)], missing: [] });
  vi.mocked(afterClosing).mockImplementation(async () => { browser.flushFrames(); });
  render();
  await settle();
  browser.setScroll(650);
  row().onToggle!(file.path);
  render();
  button('Start project')!.props.onClick!();
  await settle();
  expect(browser.scrollTo).not.toHaveBeenCalledWith({ top: 200 });
  expect(browser.state()).toMatchObject({ rfCloudBrowse: { prefix: 'Reels/', scrollY: 650 } });
});

const extractionViews = [
  { label: 'Extract clip', open: () => row().onToggle!(file.path) },
  { label: 'Extract in Clip studio (no project)', open: () => row().onFile!(file) },
];

it.each(extractionViews)('keeps project and download actions but hides "$label" in public builds', async ({ label, open }) => {
  vi.stubEnv('MODE', 'production');
  render();
  await settle();
  open();
  render();
  expect(button('Download')).toBeDefined();
  expect(button('Start project')).toBeDefined();
  expect(button(label)).toBeUndefined();
});

it('rechecks extraction eligibility before fetching or replacing the cloud route', async () => {
  vi.stubEnv('MODE', 'experimental');
  render();
  await settle();
  row().onToggle!(file.path);
  render();
  const extract = button('Extract clip')!;
  vi.stubEnv('MODE', 'production');
  extract.props.onClick!();
  await settle();
  expect(fetchAsFiles).not.toHaveBeenCalled();
  expect(openStudioSource).not.toHaveBeenCalled();
});

it.each(extractionViews)('opens a cloud file via "$label" in Experimental', async ({ label, open }) => {
  vi.stubEnv('MODE', 'experimental');
  const fetched = [new File(['video'], file.name, { type: 'video/mp4' })];
  vi.mocked(fetchAsFiles).mockResolvedValue({ files: fetched, missing: [] });
  render();
  await settle();
  open();
  render();
  button(label)!.props.onClick!();
  await settle();
  expect(openStudioSource).toHaveBeenCalledWith(fetched[0], 'cloud');
  expect(startProject).not.toHaveBeenCalled();
  expect(downloadToDevice).not.toHaveBeenCalled();
  expect(readCloudActivity(cloudActivityKey(source, file))).toEqual({});
});
