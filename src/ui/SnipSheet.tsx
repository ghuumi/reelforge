import { Download } from 'lucide-react';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { FULL_CROP, type CropRect } from '../lib/editor/clip';
import { captureFileName, cropScreenshot, selectionRect } from '../lib/platform/screenshot';
import { downloadBlob, isNativeApp } from '../lib/shared/util';
import { toast } from '../state/editor/store';
import { Sheet } from './shared/common';

/** Snipping-tool step: drag over a screenshot to pick an area, then save it as a PNG. */
export function SnipSheet({ image, onClose }: { image: Blob; onClose: () => void }) {
  const [url, setUrl] = useState('');
  const [rect, setRect] = useState<CropRect>(FULL_CROP);
  const [start, setStart] = useState<{ x: number; y: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  useEffect(() => {
    const next = URL.createObjectURL(image);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [image]);

  const point = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return { x: (e.clientX - box.left) / box.width, y: (e.clientY - box.top) / box.height };
  };

  const save = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    // A tap without a drag leaves nothing selected, so save the whole picture.
    const area = rect.w === 0 || rect.h === 0 ? FULL_CROP : rect;
    try {
      const file = await cropScreenshot(image, area, captureFileName('Screenshot', 'png'));
      if (isNativeApp()) {
        const { nativeSave } = await import('../lib/platform/native');
        const where = await nativeSave(file, file.name);
        toast(`Saved to ${where}`, 'success');
      } else {
        downloadBlob(file, file.name);
      }
      onClose();
    } catch (error) {
      console.error('Could not save the screenshot', error);
      toast('Could not save the screenshot. Try again.', 'error');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Sheet title="Snip screenshot" tall closeIcon="x" busy={saving ? 'Saving screenshot…' : undefined} onClose={() => {
      if (savingRef.current) return false;
      onClose();
    }}>
      <p className="note">Drag over the area you want to keep, or enter its position and size below as percentages.</p>
      <div className="snip">
        <div
          className="snip-area"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            const at = point(e);
            setStart(at);
            setRect(selectionRect(at, at));
          }}
          onPointerMove={(e) => { if (start) setRect(selectionRect(start, point(e))); }}
          onPointerUp={() => setStart(null)}
          onPointerCancel={() => setStart(null)}
        >
          {url && <img src={url} alt="Screenshot" draggable={false} />}
          <div
            className="snip-selection"
            style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.w * 100}%`, height: `${rect.h * 100}%` }}
          />
        </div>
      </div>
      <fieldset>
        <legend>Selected area (%)</legend>
        {([
          ['x', 'Left'], ['y', 'Top'], ['w', 'Width'], ['h', 'Height'],
        ] as const).map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              type="number"
              min={0}
              max={100}
              step="any"
              value={Number((rect[key] * 100).toFixed(4))}
              onChange={(e) => {
                const value = e.currentTarget.valueAsNumber;
                if (!Number.isFinite(value)) return;
                const fraction = Math.min(1, Math.max(0, value / 100));
                setRect((current) => {
                  const next = { ...current, [key]: fraction };
                  next.w = Math.min(next.w, 1 - next.x);
                  next.h = Math.min(next.h, 1 - next.y);
                  return next;
                });
              }}
            />
          </label>
        ))}
      </fieldset>
      <button className="secondary-btn block" onClick={() => setRect(FULL_CROP)}>Select everything</button>
      <button className="primary-btn block" disabled={saving} onClick={() => void save()}>
        <Download size={18} aria-hidden />
        Save screenshot
      </button>
    </Sheet>
  );
}
