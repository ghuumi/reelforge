import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { posterFrame } from '../engine/export/clip';
import { listClips, putClip } from '../lib/db';
import { pickFiles } from '../lib/platform/device';
import { probe } from '../lib/media';
import { takeStudioSource } from '../lib/navigation/route';
import { SaveRecording } from './SaveRecording';
import { Studio } from './Studio';

const harness = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0, effects: [] as (() => void)[], native: false }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) harness.slots[index] = typeof initial === 'function' ? initial() : initial;
    return [harness.slots[index], (value: unknown) => {
      harness.slots[index] = typeof value === 'function' ? value(harness.slots[index]) : value;
    }];
  },
  useRef: (current: unknown) => {
    const index = harness.cursor++;
    return harness.slots[index] ??= { current };
  },
  useEffect: (effect: () => void, deps: unknown[]) => {
    const index = harness.cursor++;
    const previous = harness.slots[index] as unknown[] | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous[i]))) {
      harness.slots[index] = deps;
      harness.effects.push(effect);
    }
  },
}));
vi.mock('../lib/media', async (original) => ({ ...await original<typeof import('../lib/media')>(), probe: vi.fn() }));
vi.mock('../engine/export/clip', async (original) => ({
  ...await original<typeof import('../engine/export/clip')>(),
  posterFrame: vi.fn(async () => new Blob(['poster'], { type: 'image/jpeg' })),
}));
vi.mock('../lib/platform/native', async (original) => ({ ...await original<typeof import('../lib/platform/native')>(), isNative: () => harness.native }));
vi.mock('../lib/platform/device', async (original) => ({
  ...await original<typeof import('../lib/platform/device')>(),
  acquireWakeLock: vi.fn(async () => ({ release: vi.fn() })),
  pickFiles: vi.fn(async () => []),
}));
vi.mock('../lib/db', () => ({
  listClips: vi.fn(async () => []),
  listFolders: vi.fn(async () => []),
  putClip: vi.fn(async () => undefined),
  requestPersistence: vi.fn(),
}));
vi.mock('../lib/navigation/route', () => ({ goHome: vi.fn(), takeStudioSource: vi.fn() }));
vi.mock('../lib/platform/hostNetwork', () => ({ hasHostNetwork: () => false }));
vi.mock('../lib/youtube', async (original) => ({
  ...await original<typeof import('../lib/youtube')>(),
  canUseYouTubeApi: () => false,
}));
vi.mock('../state/editor/store', () => ({ toast: vi.fn() }));
vi.mock('./shared/common', () => ({ loadPrefs: (_key: string, fallback: unknown) => fallback, savePrefs: vi.fn(), Progress: () => null, Segmented: () => null }));

interface Props {
  children?: ReactNode;
  className?: string;
  'aria-label'?: string;
  disabled?: boolean;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
}
let nodes: ReactElement<Props>[];
function render() {
  harness.cursor = 0;
  nodes = [];
  const visit = (node: ReactNode) => Children.forEach(node, (child) => {
    if (isValidElement<Props>(child)) { nodes.push(child); visit(child.props.children); }
  });
  visit(Studio());
  for (const effect of harness.effects.splice(0)) effect();
}
function find(predicate: (node: ReactElement<Props>) => boolean) {
  const node = nodes.find(predicate);
  if (!node) throw new Error('Missing Studio element');
  return node.props;
}

beforeEach(() => {
  harness.slots = [];
  harness.effects = [];
  harness.native = false;
  vi.clearAllMocks();
  vi.mocked(takeStudioSource).mockReset().mockReturnValue(null);
  vi.stubGlobal('document', { activeElement: null });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { scrollTo: vi.fn() }));
});
afterEach(() => vi.unstubAllGlobals());

it.each([false, true])('offers the screen recording action on native: %s', (native) => {
  harness.native = native;
  const start = vi.fn();
  window.addEventListener('reelforgeRecordScreen', start);
  render();
  const button = find((node) => node.props['aria-label'] === 'Record screen');
  expect(button.disabled).toBe(false);
  button.onClick!();
  expect(start).toHaveBeenCalledOnce();
});

it.each([false, true])('offers screenshots on native: %s', (native) => {
  harness.native = native;
  const capture = vi.fn();
  window.addEventListener('reelforgeScreenshot', capture);
  render();
  const button = find((node) => node.props['aria-label'] === 'Take screenshot');
  expect(button.disabled).toBe(false);
  button.onClick!();
  expect(capture).toHaveBeenCalledOnce();
});

it('offers only screen-recording collection in public AssetAndy', () => {
  render();
  expect(nodes.some((node) => node.type === 'form')).toBe(false);
  expect(nodes.some((node) => node.props['aria-label'] === 'Browse for assets')).toBe(false);
  expect(nodes.some((node) => node.props['aria-label'] === 'Record video snippet')).toBe(false);
  expect(nodes.some((node) => node.props['aria-label'] === 'Clip a file from this device')).toBe(false);
  expect(nodes.some((node) => node.props['aria-label'] === 'Record screen')).toBe(true);
  expect(nodes.some((node) => node.type === 'button' && Children.toArray(node.props.children).includes('Import a screen recording'))).toBe(true);
  expect(JSON.stringify(nodes.map((node) => [node.props.children, node.props['aria-label']]))).not.toMatch(/YouTube|TikTok|Instagram/i);
});

it('limits the device fallback to video recordings', () => {
  render();
  find((node) => node.type === 'button' && Children.toArray(node.props.children).includes('Import a screen recording')).onClick!();
  expect(pickFiles).toHaveBeenCalledWith('video/*', false);
});

it('rejects cloud sources in public AssetAndy', () => {
  vi.mocked(takeStudioSource).mockReturnValueOnce({ file: new File(['video'], 'cloud.mp4'), from: 'cloud' });
  render();
  expect(probe).not.toHaveBeenCalled();
});

it('saves the full screen recording to the library without clipping controls and lets the user import another', async () => {
  const asset = {
    id: 'm1', name: 'Screen recording.webm', mime: 'video/webm', size: 10, duration: 2, width: 300, height: 150,
    hasAudio: false, canDecodeVideo: true, canDecodeAudio: false, createdAt: 0, kind: 'video' as const,
  };
  vi.mocked(takeStudioSource).mockReturnValueOnce({ file: new File(['video'], asset.name), from: 'screen' });
  vi.mocked(probe).mockResolvedValueOnce(asset);
  render();
  await vi.waitFor(() => {
    render();
    find((node) => node.type === 'button' && Children.toArray(node.props.children).includes('Save full recording'));
  });
  expect(nodes.some((node) => node.props['aria-label'] === 'Start time, hours minutes seconds')).toBe(false);
  expect(nodes.some((node) => node.props['aria-label'] === 'Crop shape')).toBe(false);
  expect(nodes.some((node) => node.type === SaveRecording)).toBe(true);

  find((node) => node.type === 'button' && Children.toArray(node.props.children).includes('Save full recording')).onClick!();
  await vi.waitFor(() => expect(putClip).toHaveBeenCalledOnce());
  expect(listClips).toHaveBeenCalled();
  expect(posterFrame).toHaveBeenCalledWith(expect.any(File), 0.5);
  expect(putClip).toHaveBeenCalledWith(expect.objectContaining({
    meta: expect.objectContaining({
      kind: 'video',
      duration: 2,
      start: 0,
      end: 2,
    }),
    blob: expect.any(File),
  }));

  const next = new File(['video'], 'Second recording.webm', { type: asset.mime });
  vi.mocked(pickFiles).mockResolvedValueOnce([next]);
  vi.mocked(probe).mockResolvedValueOnce({ ...asset, name: next.name });
  const picker = find((node) => node.type === 'button' && node.props['aria-label'] === 'Import a screen recording');
  expect(picker.disabled).toBeFalsy();
  picker.onClick!();
  expect(pickFiles).toHaveBeenCalledWith('video/*', false);
  await vi.waitFor(() => {
    render();
    find((node) => node.type === 'b' && node.props.children === 'Second recording');
  });
  expect(nodes.some((node) => node.type === SaveRecording)).toBe(true);
});
