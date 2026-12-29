import { expect, it } from 'vitest';
import { captureFileName, selectionRect } from './screenshot';

it('builds the same selection whichever way it is dragged, kept inside the picture', () => {
  const rect = selectionRect({ x: 0.75, y: 1.4 }, { x: -0.2, y: 0.5 });
  expect(rect).toEqual({ x: 0, y: 0.5, w: 0.75, h: 0.5 });
});

it('dates file names so saves never replace each other', () => {
  expect(captureFileName('Screenshot', 'png', new Date(2026, 0, 5, 7, 8, 9))).toBe('Screenshot 2026-01-05 07-08-09.png');
});
