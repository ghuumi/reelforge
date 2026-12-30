import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { base64ToBytes } from '../shared/bytes';

export interface NativeScreenRecordingResult {
  id: string;
  name: string;
  mime: string;
  size: number;
}

export interface NativeScreenRecordingState {
  recording: boolean;
  /** The running capture is a delayed screenshot rather than a video. */
  screenshot?: boolean;
  result: NativeScreenRecordingResult | null;
}

interface NativeScreenRecordingPlugin {
  requestNotifications(): Promise<{ granted: boolean }>;
  start(options: { screenshot: boolean }): Promise<void>;
  stop(): Promise<void>;
  status(): Promise<{ recording: boolean; screenshot?: boolean; result?: unknown }>;
  readChunk(options: {
    id: string;
    offset: number;
    length: number;
  }): Promise<{ data: string; size: number; mime: string; done: boolean }>;
  discard(options: { id: string }): Promise<void>;
  addListener(
    eventName: 'complete',
    listener: (event: { result: unknown }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'failed',
    listener: (event: { message: string }) => void,
  ): Promise<PluginListenerHandle>;
}

const native = registerPlugin<NativeScreenRecordingPlugin>('ReelForgeScreenRecording');
const READ_CHUNK = 256 * 1024;

/** Android's MediaProjection recorder is available only in the native Android app. */
export const canNativeScreenRecord = (): boolean =>
  Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';

/**
 * Opens Android's one-time screen-capture consent and starts its foreground capture service. A
 * screenshot is taken a few seconds later so another app can be brought into view first.
 */
export async function startNativeScreenRecording({ screenshot = false } = {}): Promise<void> {
  if (!canNativeScreenRecord()) throw new Error('Screen recording requires the Android app.');
  await native.requestNotifications();
  await native.start({ screenshot });
}

/** Stops the current MediaProjection recording; completion arrives through the native listeners. */
export async function stopNativeScreenRecording(): Promise<void> {
  if (!canNativeScreenRecord()) return;
  await native.stop();
}

function validResult(value: unknown): NativeScreenRecordingResult | null {
  const result = value as Partial<NativeScreenRecordingResult> | null;
  if (
    !result ||
    typeof result.id !== 'string' ||
    !result.id ||
    typeof result.name !== 'string' ||
    !result.name ||
    typeof result.mime !== 'string' ||
    !result.mime ||
    !Number.isSafeInteger(result.size) ||
    result.size! <= 0
  ) return null;
  return {
    id: result.id,
    name: result.name,
    mime: result.mime,
    size: result.size!,
  };
}

/** Reconciles a recording that the foreground service stopped while the app was in the background. */
export async function nativeScreenRecordingStatus(): Promise<NativeScreenRecordingState> {
  if (!canNativeScreenRecord()) return { recording: false, result: null };
  const status = await native.status();
  return {
    recording: status.recording === true,
    ...(status.screenshot === true ? { screenshot: true } : {}),
    result: validResult(status.result),
  };
}

/**
 * Watches foreground-service completion, including a stop from the Android notification.
 * Invalid native events are rejected explicitly rather than producing an unusable file.
 */
export async function watchNativeScreenRecording(options: {
  onComplete: (result: NativeScreenRecordingResult) => void;
  onFailed: (message: string) => void;
}): Promise<() => Promise<void>> {
  if (!canNativeScreenRecord()) return async () => undefined;
  const complete = await native.addListener('complete', (event) => {
    const result = validResult(event.result);
    if (!result) options.onFailed('The screen recording could not be opened. Try recording again.');
    else options.onComplete(result);
  });
  const failed = await native.addListener('failed', (event) => {
    options.onFailed(typeof event.message === 'string' && event.message
      ? event.message
      : 'The screen recording failed. Try again.');
  });
  return async () => {
    await Promise.all([complete.remove(), failed.remove()]);
  };
}

/**
 * Reads a completed native capture through bounded bridge chunks. Videos are discarded after a
 * successful read; screenshots stay available until the snip sheet explicitly discards them.
 */
export async function readNativeScreenRecording(
  result: NativeScreenRecordingResult,
): Promise<File> {
  if (!canNativeScreenRecord()) throw new Error('Screen recording requires the Android app.');
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (;;) {
    const next = await native.readChunk({
      id: result.id,
      offset,
      length: Math.min(READ_CHUNK, result.size - offset),
    });
    if (next.data) {
      const bytes = base64ToBytes(next.data);
      chunks.push(bytes);
      offset += bytes.byteLength;
    }
    if (next.done) {
      if (offset !== next.size || next.mime !== result.mime || next.size !== result.size) {
        throw new Error('The screen recording changed while it was being opened.');
      }
      break;
    }
    if (!next.data) throw new Error('The screen recording could not be read.');
  }
  const file = new File(chunks, result.name, { type: result.mime });
  if (!result.mime.startsWith('image/')) await discardNativeScreenRecording(result);
  return file;
}

/** Removes a native capture after its screenshot has been saved or explicitly closed. */
export async function discardNativeScreenRecording(
  result: NativeScreenRecordingResult,
): Promise<void> {
  if (!canNativeScreenRecord()) return;
  await native.discard({ id: result.id });
}
