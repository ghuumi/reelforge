import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BufferTarget, MP4, StreamTarget, WEBM, type StreamTargetChunk } from 'mediabunny';
import { convertRecording } from './recording';

const input = vi.hoisted(() => ({
  getFormat: vi.fn(),
  getPrimaryVideoTrack: vi.fn(),
  getPrimaryAudioTrack: vi.fn(),
  computeDuration: vi.fn(),
  dispose: vi.fn(),
}));
const init = vi.hoisted(() => vi.fn());
const targetStream = vi.hoisted(() => ({ writable: null as WritableStream<StreamTargetChunk> | null }));
vi.mock('mediabunny', async (original) => {
  const actual = await original<typeof import('mediabunny')>();
  return {
    ...actual,
    Input: class {
      getFormat = input.getFormat;
      getPrimaryVideoTrack = input.getPrimaryVideoTrack;
      getPrimaryAudioTrack = input.getPrimaryAudioTrack;
      computeDuration = input.computeDuration;
      dispose = input.dispose;
    },
    StreamTarget: class extends actual.StreamTarget {
      constructor(writable: WritableStream<StreamTargetChunk>, options?: ConstructorParameters<typeof actual.StreamTarget>[1]) {
        super(writable, options);
        targetStream.writable = writable;
      }
    },
    Conversion: { init },
    getFirstEncodableVideoCodec: async () => 'avc',
  };
});

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

it.each(['root', 'directory', 'file', 'writer'] as const)('reports quota exhaustion at %s without switching to memory', async (stage) => {
  const quota = new DOMException('Storage full', 'QuotaExceededError');
  const removeEntry = vi.fn(async () => {});
  const handle = { createWritable: vi.fn(async () => { if (stage === 'writer') throw quota; }) };
  const dir = {
    async *keys() {},
    getFileHandle: vi.fn(async () => { if (stage === 'file') throw quota; return handle; }),
    removeEntry,
  };
  const root = { getDirectoryHandle: vi.fn(async () => { if (stage === 'directory') throw quota; return dir; }) };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => { if (stage === 'root') throw quota; return root; } } });
  input.getFormat.mockResolvedValueOnce(WEBM);
  input.getPrimaryVideoTrack.mockResolvedValueOnce({ displayWidth: 640, displayHeight: 360 });

  await expect(convertRecording(new Blob(['recording']), 'mp4', 'take.mp4')).rejects.toBe(quota);
  expect(init).not.toHaveBeenCalled();
  if (stage === 'writer') expect(removeEntry).toHaveBeenCalledOnce();
});

it.each(['missing', 'security', 'unsupported'] as const)('uses memory when private storage is %s', async (reason) => {
  const error = new Error('stop conversion');
  const storage = reason === 'missing' ? {} : {
    getDirectory: async () => { throw new DOMException('', reason === 'security' ? 'SecurityError' : 'NotSupportedError'); },
  };
  vi.stubGlobal('navigator', { storage });
  input.getFormat.mockResolvedValueOnce(WEBM);
  input.getPrimaryVideoTrack.mockResolvedValueOnce({ displayWidth: 640, displayHeight: 360 });
  init.mockRejectedValueOnce(error);

  await expect(convertRecording(new Blob(['recording']), 'mp4', 'take.mp4')).rejects.toBe(error);
  expect(init.mock.calls[0][0].output.target).toBeInstanceOf(BufferTarget);
});

it('cleans up and falls back when creating a private writer is unsupported', async () => {
  const error = new Error('stop conversion');
  const dir = {
    async *keys() {},
    getFileHandle: async () => ({
      createWritable: async () => { throw new DOMException('', 'NotSupportedError'); },
    }),
    removeEntry: vi.fn(async () => {}),
  };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } });
  input.getFormat.mockResolvedValueOnce(WEBM);
  input.getPrimaryVideoTrack.mockResolvedValueOnce({ displayWidth: 640, displayHeight: 360 });
  init.mockRejectedValueOnce(error);

  await expect(convertRecording(new Blob(['recording']), 'mp4', 'take.mp4')).rejects.toBe(error);
  expect(dir.removeEntry).toHaveBeenCalledOnce();
  expect(init.mock.calls[0][0].output.target).toBeInstanceOf(BufferTarget);
});

it('returns a completed private file after conversion and removes it on discard', async () => {
  let contents = '';
  let closed = false;
  const stream = {
    write: vi.fn(async (chunk: StreamTargetChunk) => { contents = new TextDecoder().decode(chunk.data); }),
    close: vi.fn(async () => { closed = true; }),
    abort: vi.fn(async () => {}),
  };
  const handle = {
    createWritable: async () => stream,
    getFile: vi.fn(async () => {
      expect(closed).toBe(true);
      return new File([contents], 'temporary.mp4');
    }),
  };
  const dir = {
    async *keys() {},
    getFileHandle: vi.fn(async () => handle),
    removeEntry: vi.fn(async () => {}),
  };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } });
  input.getFormat.mockResolvedValueOnce(WEBM);
  input.getPrimaryVideoTrack.mockResolvedValueOnce({ displayWidth: 640, displayHeight: 360 });
  input.computeDuration.mockResolvedValueOnce(1);
  const execute = vi.fn(async () => {
    const writer = targetStream.writable!.getWriter();
    await writer.write({ type: 'write', position: 0, data: new TextEncoder().encode('converted') });
    await writer.close();
  });
  init.mockResolvedValueOnce({ isValid: true, utilizedTracks: [{ isVideoTrack: () => true }], execute });

  const result = await convertRecording(new Blob(['recording']), 'mp4', 'take.mp4');
  expect(execute).toHaveBeenCalledOnce();
  expect(stream.close).toHaveBeenCalledOnce();
  expect(handle.getFile).toHaveBeenCalledOnce();
  expect(await result.file.text()).toBe('converted');
  expect(result.file.name).toBe('take.mp4');
  expect(result.file.type).toBe('video/mp4');
  expect(dir.removeEntry).not.toHaveBeenCalled();
  await result.discard();
  expect(dir.removeEntry).toHaveBeenCalledWith(expect.stringMatching(/\.mp4$/));
});

it('converts into a private file and removes it, with its open writer, when conversion fails', async () => {
  const stream = { write: vi.fn(), close: vi.fn(), abort: vi.fn(async () => {}) };
  const dir = {
    async *keys() { yield '1-stale.mp4'; },
    getFileHandle: vi.fn(async () => ({ createWritable: async () => stream })),
    removeEntry: vi.fn(async () => {}),
  };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } });
  input.getFormat.mockResolvedValueOnce(WEBM);
  input.getPrimaryVideoTrack.mockResolvedValueOnce({ displayWidth: 640, displayHeight: 360 });
  init.mockRejectedValueOnce(new Error('encoder broke'));

  await expect(convertRecording(new Blob(['recording']), 'mp4', 'take.mp4')).rejects.toThrow('encoder broke');

  expect(init.mock.calls[0][0].output.target).toBeInstanceOf(StreamTarget);
  expect(stream.abort).toHaveBeenCalledOnce();
  expect(dir.removeEntry.mock.calls).toEqual([['1-stale.mp4'], [expect.stringMatching(/\.mp4$/)]]);
});

it.each([['mp4', MP4], ['webm', WEBM]] as const)('keeps an uncancelled %s recording untouched', async (format, detected) => {
  input.getFormat.mockResolvedValueOnce(detected);
  const source = new Blob(['recording']);
  const { file } = await convertRecording(source, format, `take.${format}`);
  expect(await file.text()).toBe('recording');
  expect(file.type).toBe(`video/${format}`);
  expect(input.getPrimaryVideoTrack).not.toHaveBeenCalled();
  expect(input.dispose).toHaveBeenCalledOnce();
});

it.each([['mp4', MP4], ['webm', WEBM]] as const)('rejects cancellation during %s format detection', async (format, detected) => {
  let finish!: (format: typeof detected) => void;
  input.getFormat.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const controller = new AbortController();
  const result = convertRecording(new Blob(['recording']), format, `take.${format}`, { signal: controller.signal });
  controller.abort();
  finish(detected);
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(input.getPrimaryVideoTrack).not.toHaveBeenCalled();
  expect(input.dispose).toHaveBeenCalledOnce();
});

it('rejects an already cancelled same-format save', async () => {
  input.getFormat.mockResolvedValueOnce(MP4);
  const controller = new AbortController();
  controller.abort();
  await expect(convertRecording(new Blob(), 'mp4', 'take.mp4', { signal: controller.signal }))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(input.dispose).toHaveBeenCalledOnce();
});
