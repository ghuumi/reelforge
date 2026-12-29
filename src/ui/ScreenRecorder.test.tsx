import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStudioSource } from '../lib/navigation/route';
import { toast } from '../state/editor/store';

let ScreenRecorder: typeof import('./ScreenRecorder').ScreenRecorder;

const harness = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0, effects: [] as (() => void)[], native: false }));
const screen = vi.hoisted(() => ({
  supported: true,
  status: { recording: false, result: null as unknown },
  start: vi.fn(async () => undefined),
  stop: vi.fn(async () => undefined),
  read: vi.fn(async (result: { name: string; mime: string }) =>
    new File(['native video'], result.name, { type: result.mime })),
  complete: null as ((result: unknown) => void) | null,
  failed: null as ((message: string) => void) | null,
  remove: vi.fn(async () => undefined),
}));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useRef: (initial: unknown) => {
    const index = harness.cursor++;
    return harness.slots[index] ??= { current: initial };
  },
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) harness.slots[index] = initial;
    return [harness.slots[index], (value: unknown) => { harness.slots[index] = value; }];
  },
  useEffect: (effect: () => void) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) {
      harness.slots[index] = true;
      harness.effects.push(effect);
    }
  },
}));
vi.mock('../lib/navigation/route', () => ({ openStudioSource: vi.fn() }));
const grabScreenFrame = vi.hoisted(() => vi.fn());
vi.mock('../lib/platform/screenshot', () => ({ grabScreenFrame }));
vi.mock('./SnipSheet', () => ({ SnipSheet: () => null }));
vi.mock('../state/editor/store', () => ({ toast: vi.fn() }));
vi.mock('../lib/platform/native', () => ({ isNative: () => harness.native }));
vi.mock('../lib/platform/screenRecording', () => ({
  canNativeScreenRecord: () => screen.supported,
  nativeScreenRecordingStatus: async () => screen.status,
  startNativeScreenRecording: screen.start,
  stopNativeScreenRecording: screen.stop,
  readNativeScreenRecording: screen.read,
  watchNativeScreenRecording: async (listeners: {
    onComplete: (result: unknown) => void;
    onFailed: (message: string) => void;
  }) => {
    screen.complete = listeners.onComplete;
    screen.failed = listeners.onFailed;
    return screen.remove;
  },
}));

class MockRecorder {
  state = 'inactive';
  mimeType = 'video/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  start() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['video'], { type: this.mimeType }) });
    this.onstop?.();
  }
}

function render() {
  harness.cursor = 0;
  const result = ScreenRecorder();
  harness.effects.splice(0).forEach((effect) => effect());
  return result;
}

function recordingStopButton() {
  const root = render() as ReactElement<{ children: ReactNode }> | null;
  if (!root) throw new Error('Missing recording controls');
  const button = Children.toArray(root.props.children).find(
    (child) => isValidElement(child) && child.type === 'button',
  ) as ReactElement<{ onClick: () => void }> | undefined;
  if (!button) throw new Error('Missing stop button');
  return button.props;
}

beforeEach(async () => {
  vi.resetModules();
  harness.slots = [];
  harness.effects = [];
  harness.native = false;
  screen.supported = true;
  screen.status = { recording: false, result: null };
  screen.complete = null;
  screen.failed = null;
  vi.clearAllMocks();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('history', { pushState: vi.fn(), back: vi.fn() });
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frame(0));
  ({ ScreenRecorder } = await import('./ScreenRecorder'));
});
afterEach(() => vi.unstubAllGlobals());

async function startRecording() {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() });
  const capture = { getTracks: () => [track], getVideoTracks: () => [track] };
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: vi.fn(async () => capture) } });
  vi.stubGlobal('MediaRecorder', MockRecorder);
  render();
  window.dispatchEvent(new Event('reelforgeRecordScreen'));
  await vi.waitFor(() => expect(render()).not.toBeNull());
  return track;
}

it('records the selected screen, stops its tracks and opens the result in studio', async () => {
  const track = await startRecording();
  track.dispatchEvent(new Event('ended'));
  expect(track.stop).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(openStudioSource).toHaveBeenCalledOnce());
  const [file, from] = vi.mocked(openStudioSource).mock.calls[0];
  expect(from).toBe('screen');
  expect(file.name).toBe('Screen recording.webm');
  expect(file.type).toBe('video/webm');
  expect(render()).toBeNull();
});

it('stops capture immediately but keeps the export mounted until the sheet has closed and rewound', async () => {
  const { pushBack, afterClosing } = await import('../lib/navigation/back');
  const track = await startRecording();
  const dismiss = vi.fn();
  const close = pushBack(dismiss);
  track.dispatchEvent(new Event('ended'));
  expect(track.stop).toHaveBeenCalledOnce();
  expect(render()).toBeNull();
  await afterClosing();
  expect(dismiss).not.toHaveBeenCalled();
  expect(openStudioSource).not.toHaveBeenCalled();
  close();
  expect(history.back).toHaveBeenCalledOnce();
  expect(openStudioSource).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('popstate'));
  await vi.waitFor(() => expect(openStudioSource).toHaveBeenCalledOnce());
});

it('saves nothing to the studio from an Android screenshot and opens the snip tool instead', async () => {
  harness.native = true;
  vi.stubGlobal('navigator', {});
  render();
  window.dispatchEvent(new Event('reelforgeScreenshot'));
  await vi.waitFor(() => expect(screen.start).toHaveBeenCalledWith({ screenshot: true }));
  screen.complete?.({ id: 'shot-1', name: 'Screenshot.png', mime: 'image/png', size: 12 });
  await vi.waitFor(() => expect((render() as ReactElement<{ image?: File }> | null)?.props.image?.type).toBe('image/png'));
  expect(openStudioSource).not.toHaveBeenCalled();
});

it('takes a browser screenshot without audio and opens the snip tool', async () => {
  const capture = { getTracks: () => [] };
  const getDisplayMedia = vi.fn(async () => capture);
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } });
  grabScreenFrame.mockResolvedValueOnce(new File(['png'], 'Screenshot.png', { type: 'image/png' }));
  render();
  window.dispatchEvent(new Event('reelforgeScreenshot'));
  await vi.waitFor(() => expect((render() as ReactElement<{ image?: File }> | null)?.props.image?.name).toBe('Screenshot.png'));
  expect(getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: false });
  expect(grabScreenFrame).toHaveBeenCalledWith(capture);
});

it('explains when screen capture is unavailable', () => {
  vi.stubGlobal('navigator', {});
  render();
  window.dispatchEvent(new Event('reelforgeRecordScreen'));
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('not available'), 'error');
  expect(openStudioSource).not.toHaveBeenCalled();
});

it('records in Android and opens a result stopped from the notification', async () => {
  harness.native = true;
  const getDisplayMedia = vi.fn(async () => ({}));
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } });
  vi.stubGlobal('MediaRecorder', MockRecorder);
  render();
  window.dispatchEvent(new Event('reelforgeRecordScreen'));
  await vi.waitFor(() => expect(screen.start).toHaveBeenCalledOnce());
  expect(render()).not.toBeNull();
  recordingStopButton().onClick();
  expect(screen.stop).toHaveBeenCalledOnce();
  expect(getDisplayMedia).not.toHaveBeenCalled();
  const result = {
    id: 'screen-1',
    name: 'Screen recording.mp4',
    mime: 'video/mp4',
    size: 12,
  };
  screen.complete?.(result);
  await vi.waitFor(() => expect(openStudioSource).toHaveBeenCalledOnce());
  expect(screen.read).toHaveBeenCalledWith(result);
  const [file, from] = vi.mocked(openStudioSource).mock.calls[0];
  expect(from).toBe('screen');
  expect(file.name).toBe('Screen recording.mp4');
  expect(file.type).toBe('video/mp4');
  expect(render()).toBeNull();
});

it('keeps the fallback message for unsupported native platforms', () => {
  harness.native = true;
  screen.supported = false;
  const getDisplayMedia = vi.fn(async () => ({}));
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } });
  vi.stubGlobal('MediaRecorder', MockRecorder);
  render();
  window.dispatchEvent(new Event('reelforgeRecordScreen'));
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('Use your device screen recorder and import the file'), 'error');
  expect(screen.start).not.toHaveBeenCalled();
  expect(getDisplayMedia).not.toHaveBeenCalled();
  expect(openStudioSource).not.toHaveBeenCalled();
});

it('explains when Android screen capture consent is cancelled', async () => {
  harness.native = true;
  screen.start.mockRejectedValueOnce(new Error('Screen recording was cancelled.'));
  render();
  window.dispatchEvent(new Event('reelforgeRecordScreen'));
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('Screen recording was cancelled.', 'error'));
  expect(openStudioSource).not.toHaveBeenCalled();
});

it('does not open a file when the user declines screen sharing', async () => {
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError')) } });
  vi.stubGlobal('MediaRecorder', MockRecorder);
  render();
  window.dispatchEvent(new Event('reelforgeRecordScreen'));
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('cancelled or not allowed'), 'error'));
  expect(openStudioSource).not.toHaveBeenCalled();
});
