/** Screen snips: grabbing one frame of a shared screen and cutting out the selected area. */
import type { CropRect } from '../editor/clip';

/** Time for the browser's share picker to close so it isn't part of the picture. */
const SETTLE_MS = 300;

/** A file name with the date and time, so a new save never replaces an earlier one. */
export function captureFileName(label: string, extension: string, now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  const time = `${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}`;
  return `${label} ${date} ${time}.${extension}`;
}

/** The selection between two drag points given as fractions of the picture, kept inside it. */
export function selectionRect(a: { x: number; y: number }, b: { x: number; y: number }): CropRect {
  const inside = (v: number) => Math.min(1, Math.max(0, v));
  const x = inside(Math.min(a.x, b.x));
  const y = inside(Math.min(a.y, b.y));
  return { x, y, w: inside(Math.max(a.x, b.x)) - x, h: inside(Math.max(a.y, b.y)) - y };
}

function toPng(canvas: HTMLCanvasElement, name: string): Promise<File> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(new File([blob], name, { type: 'image/png' }));
      else reject(new Error('The screenshot could not be created.'));
    }, 'image/png');
  });
}

/** Takes a single frame from a screen capture stream and always ends the sharing afterwards. */
export async function grabScreenFrame(stream: MediaStream): Promise<File> {
  try {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play();
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    if (!video.videoWidth || !video.videoHeight) throw new Error('The screen could not be captured.');
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d')!.drawImage(video, 0, 0);
    video.srcObject = null;
    return await toPng(canvas, 'Screenshot.png');
  } finally {
    stream.getTracks().forEach((track) => track.stop());
  }
}

/** Cuts the selected fraction of a screenshot out at its full resolution. */
export async function cropScreenshot(image: Blob, rect: CropRect, name: string): Promise<File> {
  const bitmap = await createImageBitmap(image);
  try {
    const left = Math.max(0, Math.min(bitmap.width - 1, Math.round(rect.x * bitmap.width)));
    const top = Math.max(0, Math.min(bitmap.height - 1, Math.round(rect.y * bitmap.height)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(bitmap.width - left, Math.max(1, Math.round(rect.w * bitmap.width)));
    canvas.height = Math.min(bitmap.height - top, Math.max(1, Math.round(rect.h * bitmap.height)));
    canvas.getContext('2d')!.drawImage(bitmap, left, top, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
    return await toPng(canvas, name);
  } finally {
    bitmap.close();
  }
}
