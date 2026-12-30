import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { downloadBlob } from '../lib/shared/util';
import { toast } from '../state/editor/store';
import { SaveRecording } from './SaveRecording';

const harness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as { deps?: unknown[]; cleanup?: () => void }[],
}));
const services = vi.hoisted(() => ({
  convertRecording: vi.fn(),
  nativeSave: vi.fn(),
  downloadBlob: vi.fn(),
  toast: vi.fn(),
  native: false,
}));

vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) harness.slots[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [harness.slots[index], (value: unknown) => {
      harness.slots[index] = typeof value === 'function'
        ? (value as (current: unknown) => unknown)(harness.slots[index])
        : value;
    }];
  },
  useRef: (initial: unknown) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) harness.slots[index] = { current: initial };
    return harness.slots[index];
  },
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
    const index = harness.cursor++;
    const previous = harness.effects[index];
    if (!previous || !deps || !previous.deps || deps.some((dep, i) => !Object.is(dep, previous.deps?.[i]))) {
      previous?.cleanup?.();
      const cleanup = effect();
      harness.effects[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
  },
}));
vi.mock('../engine/export/recording', () => ({
  convertRecording: services.convertRecording,
  RECORDING_FORMATS: ['mp4', 'webm'],
}));
vi.mock('../lib/platform/screenshot', () => ({ captureFileName: () => 'Screen recording.mp4' }));
vi.mock('../lib/platform/native', () => ({ nativeSave: services.nativeSave }));
vi.mock('../lib/shared/util', () => ({
  downloadBlob: services.downloadBlob,
  isNativeApp: () => services.native,
}));
vi.mock('../state/editor/store', () => ({ toast: services.toast }));
vi.mock('./shared/common', () => ({
  loadPrefs: (_key: string, defaults: unknown) => defaults,
  savePrefs: vi.fn(),
  Progress: () => null,
  Segmented: () => null,
}));

interface NodeProps {
  children?: ReactNode;
  onClick?: () => void;
  role?: string;
}

function render(recording: Blob) {
  harness.cursor = 0;
  const nodes: ReactElement<NodeProps>[] = [];
  const visit = (node: ReactNode) => Children.forEach(node, (child) => {
    if (isValidElement<NodeProps>(child)) {
      nodes.push(child);
      visit(child.props.children);
    }
  });
  visit(SaveRecording({ recording }));
  return nodes;
}

function cleanupEffects() {
  harness.effects.forEach((effect) => effect.cleanup?.());
  harness.effects = [];
}

function saveButton(recording: Blob) {
  const button = render(recording).find((node) =>
    node.type === 'button' && Children.toArray(node.props.children).includes('Save full recording to device'));
  expect(button).toBeDefined();
  return button!.props.onClick!;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  harness.slots = [];
  harness.cursor = 0;
  harness.effects = [];
  services.native = false;
  vi.clearAllMocks();
});
afterEach(cleanupEffects);

it('waits for nativeSave, keeps the operation busy, and rejects concurrent saves', async () => {
  services.native = true;
  const file = new File(['video'], 'Screen recording.mp4', { type: 'video/mp4' });
  const nativeWrite = deferred<string>();
  const discard = vi.fn(async () => {});
  services.convertRecording.mockResolvedValueOnce({ file, discard });
  services.nativeSave.mockReturnValueOnce(nativeWrite.promise);

  const recording = new Blob(['recording']);
  const save = saveButton(recording);
  save();
  save();
  await vi.waitFor(() => expect(services.nativeSave).toHaveBeenCalledOnce());
  expect(services.nativeSave).toHaveBeenCalledWith(
    file,
    file.name,
    expect.objectContaining({ signal: expect.any(AbortSignal), onProgress: expect.any(Function) }),
  );
  expect(services.nativeSave.mock.calls[0][2].signal)
    .toBe(services.convertRecording.mock.calls[0][3].signal);
  expect(render(recording).some((node) => node.props.role === 'status')).toBe(true);
  expect(downloadBlob).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
  expect(discard).not.toHaveBeenCalled();

  nativeWrite.resolve('Videos');
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('Saved to Videos', 'success'));
  await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
  expect(render(recording).some((node) => node.props.role === 'status')).toBe(false);
  expect(services.nativeSave).toHaveBeenCalledOnce();
});

it('suppresses a browser download when the recording changes during conversion', async () => {
  const conversion = deferred<{ file: File; discard: () => Promise<void> }>();
  const discard = vi.fn(async () => {});
  services.convertRecording.mockReturnValueOnce(conversion.promise);
  const original = new Blob(['old recording']);
  saveButton(original)();

  render(new Blob(['new recording']));
  conversion.resolve({ file: new File(['video'], 'Screen recording.mp4', { type: 'video/mp4' }), discard });
  await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
  expect(downloadBlob).not.toHaveBeenCalled();
});

it('suppresses a browser download when unmounted during conversion', async () => {
  const conversion = deferred<{ file: File; discard: () => Promise<void> }>();
  const discard = vi.fn(async () => {});
  services.convertRecording.mockReturnValueOnce(conversion.promise);
  const recording = new Blob(['recording']);
  saveButton(recording)();

  cleanupEffects();
  conversion.resolve({ file: new File(['video'], 'Screen recording.mp4', { type: 'video/mp4' }), discard });
  await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
  expect(downloadBlob).not.toHaveBeenCalled();
});
