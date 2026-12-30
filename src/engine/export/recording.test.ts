import { beforeEach, expect, it, vi } from 'vitest';
import { MP4, WEBM } from 'mediabunny';
import { convertRecording } from './recording';

const input = vi.hoisted(() => ({
  getFormat: vi.fn(),
  getPrimaryVideoTrack: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock('mediabunny', async (original) => ({
  ...await original<typeof import('mediabunny')>(),
  Input: class {
    getFormat = input.getFormat;
    getPrimaryVideoTrack = input.getPrimaryVideoTrack;
    dispose = input.dispose;
  },
}));

beforeEach(() => vi.clearAllMocks());

it.each([['mp4', MP4], ['webm', WEBM]] as const)('keeps an uncancelled %s recording untouched', async (format, detected) => {
  input.getFormat.mockResolvedValueOnce(detected);
  const source = new Blob(['recording']);
  const file = await convertRecording(source, format, `take.${format}`);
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
