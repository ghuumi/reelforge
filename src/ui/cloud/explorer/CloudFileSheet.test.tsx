import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CloudFile } from '../../../lib/cloud/storage/cloudStorage';
import type { LibraryConnection } from '../../../lib/cloud/storage/cloudLibrary';
import { downloadCloudFile, previewCloudUrl } from '../../../lib/cloud/authentication/cloudAccess';
import { Preview } from './CloudFileSheet';

const harness = vi.hoisted(() => ({
  slots: [] as unknown[], cursor: 0, dirty: false,
  effects: [] as unknown[], cleanups: [] as (() => void)[],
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
      const cleanup = effect();
      if (cleanup) harness.cleanups.push(cleanup);
    }
  },
}));
vi.mock('../../../lib/cloud/authentication/cloudAccess', () => ({
  downloadCloudFile: vi.fn(),
  previewCloudUrl: vi.fn(),
}));
vi.mock('../../shared/common', () => ({
  Progress: () => null,
  Sheet: () => null,
}));

const connection: LibraryConnection = {
  provider: 'streamstudio-library', tenantId: 'tenant', clientId: 'client',
  serviceAddress: 'https://library.example.test/', remembered: true,
};
const file: CloudFile = {
  kind: 'file', name: 'clip.mp4', path: 'Reels/clip.mp4', size: 10,
  modified: 100, contentType: 'video/mp4', assetVersion: 2,
};
interface Props {
  children?: ReactNode;
  'aria-label'?: string;
  role?: string;
  onClick?: () => void;
  onError?: (event: { currentTarget: HTMLMediaElement }) => void;
  onLoadedMetadata?: (event: { currentTarget: HTMLMediaElement }) => void;
  onTimeUpdate?: (event: { currentTarget: HTMLMediaElement }) => void;
  onSeeking?: (event: { currentTarget: HTMLMediaElement }) => void;
  onPlay?: () => void;
  onPause?: (event: { currentTarget: HTMLMediaElement }) => void;
  src?: string;
  ref?: { current: unknown };
}
let nodes: ReactElement<Props>[];
let renderedFile = file;

function render(nextFile = renderedFile) {
  renderedFile = nextFile;
  harness.cursor = 0;
  harness.dirty = false;
  nodes = [];
  const visit = (node: ReactNode) => Children.forEach(node, (child) => {
    if (isValidElement<Props>(child)) {
      nodes.push(child);
      visit(child.props.children);
    }
  });
  visit(Preview({ connection, file: renderedFile, name: renderedFile.name }));
}

async function settle() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
    if (harness.dirty) render();
  }
}

beforeEach(() => {
  harness.slots = [];
  harness.cursor = 0;
  harness.effects = [];
  harness.cleanups = [];
  renderedFile = file;
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('retries expired preview grants, retains position/resume intent, keeps retry available on failure, and aborts on unmount', async () => {
  vi.mocked(previewCloudUrl)
    .mockResolvedValueOnce('https://shared.blob.core.windows.net/library/clip.mp4?sig=initial')
    .mockRejectedValueOnce(new Error('refresh failed'))
    .mockResolvedValueOnce('https://shared.blob.core.windows.net/library/clip.mp4?sig=renewed');
  render();
  await settle();

  const mediaState = {
    currentTime: 42, paused: false, ended: false, error: null as MediaError | null,
    play: vi.fn(async () => {}),
  };
  const media = mediaState as unknown as HTMLMediaElement;
  const video = nodes.find((node) => node.type === 'video');
  video?.props.onPlay?.();
  video?.props.onTimeUpdate?.({ currentTarget: media });
  mediaState.paused = true;
  mediaState.error = {} as MediaError;
  video?.props.onPause?.({ currentTarget: media });
  mediaState.currentTime = 0;
  video?.props.onError?.({ currentTarget: media });
  render();

  const firstRetry = nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Refresh preview'));
  expect(firstRetry).toBeDefined();
  firstRetry?.props.onClick?.();
  await settle();
  expect(nodes.find((node) => node.props.role === 'alert')).toBeDefined();
  expect(nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Load preview'))).toBeDefined();
  expect(nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Refresh preview'))).toBeDefined();

  const secondRetry = nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Refresh preview'));
  secondRetry?.props.onClick?.();
  await settle();

  const resumed = {
    currentTime: 0, paused: true, ended: false,
    play: vi.fn(async () => {}),
  } as unknown as HTMLMediaElement;
  const renewedVideo = nodes.find((node) => node.type === 'video');
  expect(renewedVideo?.props.src).toContain('sig=renewed');
  renewedVideo?.props.onLoadedMetadata?.({ currentTarget: resumed });
  expect(resumed.currentTime).toBe(42);
  expect(resumed.play).toHaveBeenCalledOnce();

  vi.mocked(previewCloudUrl).mockReturnValueOnce(new Promise(() => {}));
  renewedVideo?.props.onError?.({ currentTarget: resumed });
  render();
  nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Refresh preview'))?.props.onClick?.();
  const pendingSignal = vi.mocked(previewCloudUrl).mock.calls.at(-1)?.[2];
  harness.cleanups.forEach((cleanup) => cleanup());
  expect(pendingSignal?.aborted).toBe(true);
  expect(vi.mocked(previewCloudUrl)).toHaveBeenCalledTimes(4);
  expect(vi.mocked(previewCloudUrl).mock.calls.slice(1).every((call) => call[3] === true)).toBe(true);
});

it('clears playback failure and replaces an old blob URL when a fallback download is retried', async () => {
  const create = vi.spyOn(URL, 'createObjectURL')
    .mockReturnValueOnce('blob:first-preview')
    .mockReturnValueOnce('blob:second-preview');
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  vi.mocked(previewCloudUrl)
    .mockRejectedValueOnce(new Error('initial grant failed'))
    .mockRejectedValueOnce(new Error('renewal failed'));
  vi.mocked(downloadCloudFile)
    .mockResolvedValueOnce(new Blob(['first']))
    .mockResolvedValueOnce(new Blob(['second']));

  render();
  await settle();
  nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Load preview'))?.props.onClick?.();
  await settle();
  const firstVideo = nodes.find((node) => node.type === 'video');
  expect(firstVideo?.props.src).toBe('blob:first-preview');
  firstVideo?.props.onError?.({
    currentTarget: { currentTime: 12, paused: false, ended: false } as HTMLMediaElement,
  });
  render();
  nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Refresh preview'))?.props.onClick?.();
  await settle();

  nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Load preview'))?.props.onClick?.();
  await settle();

  expect(nodes.find((node) => node.type === 'video')?.props.src).toBe('blob:second-preview');
  expect(revoke).toHaveBeenCalledWith('blob:first-preview');
  expect(create).toHaveBeenCalledTimes(2);
});

it('offers a grant refresh after an initial address error even for files too large to load', async () => {
  const largeFile = { ...file, size: 101 * 1024 * 1024 };
  vi.mocked(previewCloudUrl)
    .mockRejectedValueOnce(new Error('temporary grant failure'))
    .mockResolvedValueOnce('https://shared.blob.core.windows.net/library/clip.mp4?sig=renewed');

  render(largeFile);
  await settle();

  expect(nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Load preview'))).toBeUndefined();
  const refresh = nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Refresh preview'));
  expect(refresh).toBeDefined();
  refresh?.props.onClick?.();
  await settle();

  expect(nodes.find((node) => node.type === 'video')?.props.src).toContain('sig=renewed');
  expect(vi.mocked(previewCloudUrl).mock.calls[1]?.[3]).toBe(true);
});

it('loads a local preview after refreshing a broken grant fails', async () => {
  vi.mocked(previewCloudUrl)
    .mockResolvedValueOnce('https://shared.blob.core.windows.net/library/clip.mp4?sig=expired')
    .mockRejectedValueOnce(new Error('refresh failed'));
  vi.mocked(downloadCloudFile).mockResolvedValue(new Blob(['video']));
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => 'blob:fallback'),
    revokeObjectURL: vi.fn(),
  });
  render();
  await settle();

  const media = {
    currentTime: 0, paused: true, ended: false,
    play: vi.fn(async () => {}),
  } as unknown as HTMLMediaElement;
  nodes.find((node) => node.type === 'video')?.props.onError?.({ currentTarget: media });
  render();
  nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Refresh preview'))?.props.onClick?.();
  await settle();

  nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Load preview'))?.props.onClick?.();
  await settle();

  expect(downloadCloudFile).toHaveBeenCalledOnce();
  expect(nodes.find((node) => node.type === 'video')?.props.src).toBe('blob:fallback');
});

it('offers a refresh retry when the initial preview address request fails', async () => {
  vi.mocked(previewCloudUrl)
    .mockRejectedValueOnce(new Error('address unavailable'))
    .mockResolvedValueOnce('https://shared.blob.core.windows.net/library/clip.mp4?sig=recovered');
  render();
  await settle();

  expect(nodes.find((node) => node.props.role === 'alert')).toBeDefined();
  nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Refresh preview'))?.props.onClick?.();
  await settle();

  expect(previewCloudUrl).toHaveBeenCalledTimes(2);
  expect(vi.mocked(previewCloudUrl).mock.calls[1]?.[3]).toBe(true);
  expect(nodes.find((node) => node.type === 'video')?.props.src).toContain('sig=recovered');
});

it('keeps the grant retry available after a fallback download fails', async () => {
  vi.mocked(previewCloudUrl).mockRejectedValueOnce(new Error('address unavailable'));
  vi.mocked(downloadCloudFile).mockRejectedValueOnce(new Error('download failed'));
  render();
  await settle();
  nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Load preview'))?.props.onClick?.();
  await settle();
  expect(nodes.find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Refresh preview'))).toBeDefined();
});
