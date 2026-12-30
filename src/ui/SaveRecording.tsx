import { Download } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { convertRecording, RECORDING_FORMATS, type RecordingFormat } from '../engine/export/recording';
import { ClipError } from '../engine/export/clip';
import { captureFileName } from '../lib/platform/screenshot';
import { isAbortError } from '../lib/shared/abort';
import { downloadBlob, isNativeApp } from '../lib/shared/util';
import { toast } from '../state/editor/store';
import { loadPrefs, Progress, savePrefs, Segmented } from './shared/common';

const PREFS_KEY = 'rf-recording-format';

/** Saves the whole screen recording to the device as MP4 or WebM, remembering the choice. */
export function SaveRecording({ recording }: { recording: Blob }) {
  const [format, setFormat] = useState<RecordingFormat>(() => {
    const saved = loadPrefs<{ format: RecordingFormat }>(PREFS_KEY, { format: 'mp4' }).format;
    return RECORDING_FORMATS.includes(saved) ? saved : 'mp4';
  });
  const [progress, setProgress] = useState<number | null>(null);
  const job = useRef<AbortController | null>(null);

  useEffect(() => () => job.current?.abort(), [recording]);

  const choose = (next: RecordingFormat) => {
    setFormat(next);
    savePrefs(PREFS_KEY, { format: next });
  };

  const save = async () => {
    if (job.current) return;
    const ctl = new AbortController();
    job.current = ctl;
    setProgress(0);
    try {
      const name = captureFileName('Screen recording', format);
      const { file, discard } = await convertRecording(recording, format, name, { signal: ctl.signal, onProgress: setProgress });
      if (ctl.signal.aborted) {
        await discard();
      } else if (isNativeApp()) {
        try {
          const { nativeSave } = await import('../lib/platform/native');
          const where = await nativeSave(file, file.name, {
            signal: ctl.signal,
            onProgress: (written) => setProgress(file.size ? written / file.size : 1),
          });
          toast(`Saved to ${where}`, 'success');
        } finally {
          await discard();
        }
      } else {
        // The browser may still be reading the file, so a later conversion sweeps it up instead.
        downloadBlob(file, file.name);
      }
    } catch (error) {
      if (!ctl.signal.aborted && !isAbortError(error)) {
        console.error('Could not save the screen recording', error);
        const full = (error as Error)?.name === 'QuotaExceededError';
        const message = full ? 'Not enough free space to save the recording.' : 'Could not save the recording. Try the other format.';
        toast(error instanceof ClipError ? error.message : message, 'error');
      }
    } finally {
      if (job.current === ctl) {
        job.current = null;
        setProgress(null);
      }
    }
  };

  return (
    <>
      <Segmented
        label="Video format"
        value={format}
        disabled={progress !== null}
        onChange={choose}
        options={[{ value: 'mp4', label: 'MP4' }, { value: 'webm', label: 'WebM' }]}
      />
      {progress === null ? (
        <button className="secondary-btn block" onClick={() => void save()}>
          <Download size={18} aria-hidden />
          Save full recording to device
        </button>
      ) : (
        <div className="studio-busy" role="status">
          <div className="row">
            <span>Saving recording {Math.floor(progress * 100)}%</span>
            <button className="text-btn" onClick={() => job.current?.abort()}>Cancel</button>
          </div>
          <Progress value={progress} label="Saving recording" />
        </div>
      )}
    </>
  );
}
