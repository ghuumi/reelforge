import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeScreenRecordingResult } from './screenRecording';

const fake = vi.hoisted(() => ({
  native: true,
  platform: 'android',
  notifications: 0,
  starts: 0,
  stops: 0,
  discards: [] as string[],
  bytes: new Uint8Array([0, 1, 2, 3, 4, 5, 6]),
  mime: 'video/mp4',
  chunks: [] as { id: string; offset: number; length: number }[],
  status: {
    recording: false,
    result: {
      id: 'result-1',
      name: 'Screen recording.mp4',
      mime: 'video/mp4',
      size: 7,
    } as unknown,
  },
  complete: null as ((event: { result: unknown }) => void) | null,
  failed: null as ((event: { message: string }) => void) | null,
}));

vi.mock('@capacitor/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@capacitor/core')>()),
  Capacitor: {
    isNativePlatform: () => fake.native,
    getPlatform: () => fake.platform,
  },
  registerPlugin: () => ({
    requestNotifications: async () => {
      fake.notifications++;
      return { granted: true };
    },
    start: async () => { fake.starts++; },
    stop: async () => { fake.stops++; },
    status: async () => fake.status,
    discard: async ({ id }: { id: string }) => { fake.discards.push(id); },
    readChunk: async ({ id, offset, length }: { id: string; offset: number; length: number }) => {
      fake.chunks.push({ id, offset, length });
      const next = fake.bytes.slice(offset, offset + length);
      let binary = '';
      for (const byte of next) binary += String.fromCharCode(byte);
      return {
        data: btoa(binary),
        size: fake.bytes.length,
        mime: fake.mime,
        done: offset + next.length >= fake.bytes.length,
      };
    },
    addListener: async (
      name: 'complete' | 'failed',
      listener: ((event: { result: unknown }) => void) | ((event: { message: string }) => void),
    ) => {
      if (name === 'complete') fake.complete = listener as (event: { result: unknown }) => void;
      else fake.failed = listener as (event: { message: string }) => void;
      return { remove: async () => {
        if (name === 'complete') fake.complete = null;
        else fake.failed = null;
      } };
    },
  }),
}));

import {
  canNativeScreenRecord,
  discardNativeScreenRecording,
  nativeScreenRecordingStatus,
  readNativeScreenRecording,
  startNativeScreenRecording,
  stopNativeScreenRecording,
  watchNativeScreenRecording,
} from './screenRecording';

beforeEach(() => {
  fake.native = true;
  fake.platform = 'android';
  fake.notifications = 0;
  fake.starts = 0;
  fake.stops = 0;
  fake.discards.length = 0;
  fake.chunks.length = 0;
  fake.complete = null;
  fake.failed = null;
  fake.bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6]);
  fake.mime = 'video/mp4';
  fake.status = {
    recording: false,
    result: {
      id: 'result-1',
      name: 'Screen recording.mp4',
      mime: 'video/mp4',
      size: 7,
    },
  };
});

describe('Android screen recording bridge', () => {
  it('asks for the foreground-service notification and starts MediaProjection', async () => {
    await startNativeScreenRecording();
    expect(fake.notifications).toBe(1);
    expect(fake.starts).toBe(1);
  });

  it('routes a notification stop to Android', async () => {
    await stopNativeScreenRecording();
    expect(fake.stops).toBe(1);
  });

  it('reads and discards a completed recording in bounded chunks', async () => {
    fake.bytes = Uint8Array.from({ length: 256 * 1024 + 7 }, (_, index) => index % 251);
    const result: NativeScreenRecordingResult = {
      id: 'result-1',
      name: 'Screen recording.mp4',
      mime: 'video/mp4',
      size: fake.bytes.length,
    };
    const file = await readNativeScreenRecording(result);
    expect(file.name).toBe(result.name);
    expect(file.type).toBe(result.mime);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(fake.bytes);
    expect(fake.chunks).toEqual([
      { id: result.id, offset: 0, length: 256 * 1024 },
      { id: result.id, offset: 256 * 1024, length: 7 },
    ]);
    expect(fake.discards).toEqual([result.id]);
  });

  it('keeps a recording intact when it changes during the bridge read', async () => {
    const result: NativeScreenRecordingResult = {
      id: 'result-1',
      name: 'Screen recording.mp4',
      mime: 'video/mp4',
      size: 8,
    };
    await expect(readNativeScreenRecording(result)).rejects.toThrow('changed');
    expect(fake.discards).toEqual([]);
  });

  it('retains a screenshot across reads until explicitly discarded', async () => {
    fake.mime = 'image/png';
    const result: NativeScreenRecordingResult = {
      id: 'screenshot-1',
      name: 'Screenshot.png',
      mime: fake.mime,
      size: fake.bytes.length,
    };

    const file = await readNativeScreenRecording(result);
    expect(file.type).toBe('image/png');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(fake.bytes);
    expect(fake.discards).toEqual([]);

    await readNativeScreenRecording(result);
    expect(fake.discards).toEqual([]);

    await discardNativeScreenRecording(result);
    expect(fake.discards).toEqual([result.id]);
  });

  it('keeps a screenshot intact when its bridge read fails', async () => {
    fake.mime = 'image/png';
    await expect(readNativeScreenRecording({
      id: 'screenshot-1',
      name: 'Screenshot.png',
      mime: fake.mime,
      size: fake.bytes.length + 1,
    })).rejects.toThrow('changed');
    expect(fake.discards).toEqual([]);
  });

  it('forwards validated completion and failure events', async () => {
    const complete = vi.fn();
    const failed = vi.fn();
    const stopWatching = await watchNativeScreenRecording({ onComplete: complete, onFailed: failed });
    const result = fake.status.result;
    fake.complete?.({ result });
    fake.failed?.({ message: 'Capture stopped.' });
    expect(complete).toHaveBeenCalledWith(result);
    expect(failed).toHaveBeenCalledWith('Capture stopped.');
    fake.complete?.({ result: { id: 'bad' } });
    expect(failed).toHaveBeenLastCalledWith(expect.stringContaining('could not be opened'));
    await stopWatching();
    expect(fake.complete).toBeNull();
    expect(fake.failed).toBeNull();
  });

  it('reports a completed recording and rejects malformed native status', async () => {
    await expect(nativeScreenRecordingStatus()).resolves.toMatchObject({
      recording: false,
      result: fake.status.result,
    });
    fake.status.result = { id: 'bad' };
    await expect(nativeScreenRecordingStatus()).resolves.toEqual({ recording: false, result: null });
  });

  it('does nothing outside the Android app', async () => {
    fake.native = false;
    expect(canNativeScreenRecord()).toBe(false);
    await expect(startNativeScreenRecording()).rejects.toThrow('Android app');
    await expect(nativeScreenRecordingStatus()).resolves.toEqual({ recording: false, result: null });
    await stopNativeScreenRecording();
    await discardNativeScreenRecording({
      id: 'screenshot-1',
      name: 'Screenshot.png',
      mime: 'image/png',
      size: 7,
    });
    expect(fake.notifications).toBe(0);
    expect(fake.starts).toBe(0);
    expect(fake.stops).toBe(0);
    expect(fake.discards).toEqual([]);
  });
});
