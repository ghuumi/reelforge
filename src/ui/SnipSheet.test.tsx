import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cropScreenshot } from '../lib/platform/screenshot';
import { downloadBlob } from '../lib/shared/util';
import { SnipSheet } from './SnipSheet';

const harness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as { deps?: unknown[]; cleanup?: () => void }[],
}));
const actions = vi.hoisted(() => ({
  cropScreenshot: vi.fn(),
  downloadBlob: vi.fn(),
  nativeSave: vi.fn(),
  native: false,
  toast: vi.fn(),
  onClose: vi.fn(),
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
vi.mock('../lib/platform/screenshot', () => ({
  captureFileName: () => 'Screenshot.png',
  cropScreenshot: actions.cropScreenshot,
}));
vi.mock('../lib/platform/native', () => ({ nativeSave: actions.nativeSave }));
vi.mock('../lib/shared/util', () => ({
  downloadBlob: actions.downloadBlob,
  isNativeApp: () => actions.native,
}));
vi.mock('../state/editor/store', () => ({ toast: actions.toast }));
vi.mock('./shared/common', () => ({ Sheet: ({ children }: { children: ReactNode }) => children }));

interface NodeProps {
  children?: ReactNode;
  onClick?: () => void;
  onChange?: (event: { currentTarget: { valueAsNumber: number } }) => void;
  type?: string;
  value?: number;
  min?: number;
  max?: number;
  step?: string;
  disabled?: boolean;
  busy?: string;
  onClose?: () => void | false;
}

function render(image: Blob) {
  harness.cursor = 0;
  const nodes: ReactElement<NodeProps>[] = [];
  const visit = (node: ReactNode) => Children.forEach(node, (child) => {
    if (isValidElement<NodeProps>(child)) {
      nodes.push(child);
      visit(child.props.children);
    }
  });
  visit(SnipSheet({ image, onClose: actions.onClose }));
  return nodes;
}

function inputFor(label: string, image: Blob) {
  const input = render(image).find((node) =>
    node.type === 'label'
    && Children.toArray(node.props.children).includes(label),
  );
  expect(input).toBeDefined();
  const control = Children.toArray(input!.props.children).find((child) =>
    isValidElement<NodeProps>(child) && child.type === 'input',
  ) as ReactElement<NodeProps> | undefined;
  expect(control).toBeDefined();
  return control!;
}

function setNumber(label: string, value: number, image: Blob) {
  const input = inputFor(label, image);
  input.props.onChange!({ currentTarget: { valueAsNumber: value } });
}

function clickSave(image: Blob) {
  const button = render(image).find((node) =>
    node.type === 'button' && Children.toArray(node.props.children).includes('Save screenshot'));
  expect(button).toBeDefined();
  button!.props.onClick!();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  harness.slots = [];
  harness.cursor = 0;
  harness.effects = [];
  vi.clearAllMocks();
  actions.native = false;
  actions.cropScreenshot.mockReset();
  actions.nativeSave.mockReset();
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => 'blob:screenshot'),
    revokeObjectURL: vi.fn(),
  });
  actions.cropScreenshot.mockResolvedValue(new File(['png'], 'Screenshot.png', { type: 'image/png' }));
});
afterEach(() => {
  harness.effects.forEach((effect) => effect.cleanup?.());
  harness.effects = [];
  vi.unstubAllGlobals();
});

it('preserves narrow, nonzero crop dimensions from the labeled number controls', async () => {
  const image = new Blob(['screenshot'], { type: 'image/png' });
  for (const [label, value] of [['Left', 25], ['Top', 40], ['Width', 0.25], ['Height', 0.5]] as const) {
    setNumber(label, value, image);
  }
  clickSave(image);

  await vi.waitFor(() => expect(cropScreenshot).toHaveBeenCalledOnce());
  expect(vi.mocked(cropScreenshot).mock.calls[0][1]).toEqual({
    x: 0.25,
    y: 0.4,
    w: 0.0025,
    h: 0.005,
  });
  await vi.waitFor(() => expect(downloadBlob).toHaveBeenCalledOnce());
  expect(actions.onClose).toHaveBeenCalledOnce();
});

it('uses the full image when either crop dimension has zero area', async () => {
  const image = new Blob(['screenshot'], { type: 'image/png' });
  setNumber('Width', 0, image);
  setNumber('Height', 20, image);
  clickSave(image);

  await vi.waitFor(() => expect(cropScreenshot).toHaveBeenCalledOnce());
  expect(vi.mocked(cropScreenshot).mock.calls[0][1]).toEqual({ x: 0, y: 0, w: 1, h: 1 });
});

it('exposes keyboard-friendly labeled number controls and clamps coordinates and dimensions', () => {
  const image = new Blob(['screenshot'], { type: 'image/png' });
  for (const label of ['Left', 'Top', 'Width', 'Height']) {
    const input = inputFor(label, image);
    expect(input.type).toBe('input');
    expect(input.props.type).toBe('number');
    expect(input.props.min).toBe(0);
    expect(input.props.max).toBe(100);
    expect(input.props.step).toBe('any');
  }

  setNumber('Left', 90, image);
  setNumber('Width', 80, image);
  setNumber('Top', -20, image);
  setNumber('Height', 150, image);
  expect(inputFor('Left', image).props.value).toBe(90);
  expect(inputFor('Width', image).props.value).toBe(10);
  expect(inputFor('Top', image).props.value).toBe(0);
  expect(inputFor('Height', image).props.value).toBe(100);
});

it('guards synchronous repeat saves and waits for the native write before closing', async () => {
  actions.native = true;
  const image = new Blob(['screenshot']);
  const file = new File(['png'], 'Screenshot.png', { type: 'image/png' });
  const crop = deferred<File>();
  const write = deferred<string>();
  actions.cropScreenshot.mockReturnValueOnce(crop.promise);
  actions.nativeSave.mockReturnValueOnce(write.promise);

  const initial = render(image);
  const initialSheet = initial.find((node) => node.props.onClose);
  const save = initial.find((node) =>
    node.type === 'button' && Children.toArray(node.props.children).includes('Save screenshot'))!.props.onClick!;
  expect(initialSheet).toBeDefined();
  save();
  expect(initialSheet!.props.onClose!()).toBe(false);
  expect(actions.onClose).not.toHaveBeenCalled();
  save();
  expect(actions.cropScreenshot).toHaveBeenCalledOnce();
  const sheet = render(image).find((node) => node.props.busy === 'Saving screenshot…');
  expect(sheet).toBeDefined();
  expect(sheet!.props.onClose!()).toBe(false);
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(render(image).find((node) => node.type === 'button'
    && Children.toArray(node.props.children).includes('Save screenshot'))!.props.disabled).toBe(true);

  crop.resolve(file);
  await vi.waitFor(() => expect(actions.nativeSave).toHaveBeenCalledWith(file, file.name));
  clickSave(image);
  expect(actions.cropScreenshot).toHaveBeenCalledOnce();
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(actions.downloadBlob).not.toHaveBeenCalled();
  expect(actions.toast).not.toHaveBeenCalled();

  write.resolve('Documents/ReelForge/Screenshot.png');
  await vi.waitFor(() => expect(actions.onClose).toHaveBeenCalledOnce());
  expect(actions.toast).toHaveBeenCalledWith('Saved to Documents/ReelForge/Screenshot.png', 'success');
  expect(actions.nativeSave).toHaveBeenCalledOnce();
});

it('keeps the selected snip available for retry after a native save fails', async () => {
  actions.native = true;
  const image = new Blob(['screenshot']);
  const write = deferred<string>();
  actions.nativeSave.mockReturnValueOnce(write.promise).mockResolvedValueOnce('Documents/ReelForge/Screenshot.png');
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    setNumber('Width', 25, image);
    clickSave(image);
    await vi.waitFor(() => expect(actions.nativeSave).toHaveBeenCalledOnce());
    write.reject(new Error('disk full'));
    await vi.waitFor(() => expect(actions.toast).toHaveBeenCalledWith('Could not save the screenshot. Try again.', 'error'));
    expect(actions.onClose).not.toHaveBeenCalled();
    expect(inputFor('Width', image).props.value).toBe(25);
    expect(render(image).find((node) => node.type === 'button'
      && Children.toArray(node.props.children).includes('Save screenshot'))!.props.disabled).toBe(false);

    clickSave(image);
    await vi.waitFor(() => expect(actions.onClose).toHaveBeenCalledOnce());
    expect(actions.nativeSave).toHaveBeenCalledTimes(2);
    expect(actions.cropScreenshot.mock.calls[1][1]).toEqual({ x: 0, y: 0, w: 0.25, h: 1 });
    expect(actions.downloadBlob).not.toHaveBeenCalled();
  } finally {
    errorLog.mockRestore();
  }
});

it('allows retry after cropping fails', async () => {
  const image = new Blob(['screenshot']);
  actions.cropScreenshot.mockRejectedValueOnce(new Error('crop failed'));
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    clickSave(image);
    await vi.waitFor(() => expect(actions.toast).toHaveBeenCalledWith('Could not save the screenshot. Try again.', 'error'));
    expect(actions.onClose).not.toHaveBeenCalled();
    expect(actions.downloadBlob).not.toHaveBeenCalled();
    clickSave(image);
    await vi.waitFor(() => expect(actions.onClose).toHaveBeenCalledOnce());
    expect(actions.downloadBlob).toHaveBeenCalledOnce();
  } finally {
    errorLog.mockRestore();
  }
});
