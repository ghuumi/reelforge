import { afterEach, expect, it, vi } from 'vitest';
import { captureFileName, cropScreenshot, selectionRect } from './screenshot';

afterEach(() => vi.unstubAllGlobals());

it('builds the same selection whichever way it is dragged, kept inside the picture', () => {
  const rect = selectionRect({ x: 0.75, y: 1.4 }, { x: -0.2, y: 0.5 });
  expect(rect).toEqual({ x: 0, y: 0.5, w: 0.75, h: 0.5 });
});

it('dates file names so saves never replace each other', () => {
  expect(captureFileName('Screenshot', 'png', new Date(2026, 0, 5, 7, 8, 9))).toBe('Screenshot 2026-01-05 07-08-09.png');
});

it.each([
  [{ x: 0.5, y: 0.5, w: 0.5, h: 0.5 }, [51, 51, 50, 50]],
  [{ x: 0.9999, y: 0.9999, w: 0.0001, h: 0.0001 }, [100, 100, 1, 1]],
  [{ x: 0, y: 0, w: 1, h: 1 }, [0, 0, 101, 101]],
] as const)('keeps rounded crop %o inside the image', async (rect, [left, top, width, height]) => {
  const bitmap = { width: 101, height: 101, close: vi.fn() };
  const drawImage = vi.fn();
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({ drawImage }),
    toBlob: (callback: (blob: Blob) => void) => callback(new Blob(['png'], { type: 'image/png' })),
  };
  vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap));
  vi.stubGlobal('document', { createElement: () => canvas });

  const file = await cropScreenshot(new Blob(), rect, 'capture.png');
  expect(drawImage).toHaveBeenCalledWith(bitmap, left, top, width, height, 0, 0, width, height);
  expect(canvas.width).toBe(width);
  expect(canvas.height).toBe(height);
  expect(file.type).toBe('image/png');
  expect(bitmap.close).toHaveBeenCalledOnce();
});
