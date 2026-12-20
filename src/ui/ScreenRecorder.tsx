import { useEffect, useRef, useState } from 'react';
import { backRewinding, backTargetDepth, whenBackStackClear } from '../lib/navigation/back';
import { openStudioSource } from '../lib/navigation/route';
import { isNative } from '../lib/platform/native';
import {
  canNativeScreenRecord,
  nativeScreenRecordingStatus,
  readNativeScreenRecording,
  startNativeScreenRecording,
  stopNativeScreenRecording,
  watchNativeScreenRecording,
  type NativeScreenRecordingResult,
} from '../lib/platform/screenRecording';
import { toast } from '../state/editor/store';

/** Lives above routes so a recording can continue while navigating inside Reelly?. */
export function ScreenRecorder() {
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const starting = useRef(false);
  const nativeRecording = useRef(false);
  const readingNative = useRef(false);
  const [recording, setRecording] = useState(false);

  useEffect(() => {
    let disposed = false;
    let cancelHandoff: (() => void) | undefined;
    let stopWatching: (() => Promise<void>) | undefined;
    const nativeApp = isNative();

    const handoff = (file: File) => {
      if (disposed) return;
      if (backTargetDepth() || backRewinding()) {
        toast('Recording ready. AssetAndy will open when you close this view.', 'info');
      }
      cancelHandoff = whenBackStackClear(() => {
        cancelHandoff = undefined;
        openStudioSource(file, 'screen');
      });
    };

    const finishNative = async (result: NativeScreenRecordingResult) => {
      if (disposed || readingNative.current || cancelHandoff) return;
      readingNative.current = true;
      nativeRecording.current = false;
      setRecording(false);
      try {
        handoff(await readNativeScreenRecording(result));
      } catch (error) {
        console.error('Could not open native screen recording', error);
        toast('Could not open the screen recording. Return to AssetAndy and try again.', 'error');
      } finally {
        readingNative.current = false;
      }
    };

    const syncNative = async () => {
      if (!nativeApp || starting.current || readingNative.current || cancelHandoff) return;
      try {
        const status = await nativeScreenRecordingStatus();
        if (disposed || starting.current || readingNative.current) return;
        nativeRecording.current = status.recording;
        setRecording(status.recording);
        if (status.result) await finishNative(status.result);
      } catch (error) {
        console.error('Could not reconcile native screen recording', error);
      }
    };

    const start = () => {
      if (starting.current || readingNative.current || nativeRecording.current || recorder.current || cancelHandoff) return;
      if (nativeApp) {
        if (!canNativeScreenRecord()) {
          toast('Screen recording is not available on this device. Use your device screen recorder and import the file into AssetAndy.', 'error');
          return;
        }
        starting.current = true;
        void (async () => {
          const pending = await nativeScreenRecordingStatus();
          if (disposed) return;
          if (pending.result) {
            await finishNative(pending.result);
            return;
          }
          if (pending.recording) {
            nativeRecording.current = true;
            setRecording(true);
            return;
          }
          await startNativeScreenRecording();
          if (disposed) {
            await stopNativeScreenRecording();
            return;
          }
          nativeRecording.current = true;
          setRecording(true);
        })().catch((error: unknown) => {
          if (disposed) return;
          if (/cancel/i.test(String((error as Error)?.message ?? error))) {
            toast('Screen recording was cancelled.', 'error');
          } else {
            console.error('Could not start native screen recording', error);
            toast('Could not start screen recording. Try again.', 'error');
          }
        }).finally(() => { starting.current = false; });
        return;
      }
      if (!navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === 'undefined') {
        toast('Screen recording is not available on this device. Use your device screen recorder and import the file into AssetAndy.', 'error');
        return;
      }
      starting.current = true;
      void navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).then((capture) => {
        if (disposed) {
          capture.getTracks().forEach((track) => track.stop());
          return;
        }
        stream.current = capture;
        const chunks: Blob[] = [];
        const next = new MediaRecorder(capture);
        recorder.current = next;
        let failed = false;
        next.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
        next.onerror = () => {
          failed = true;
          toast('Screen recording failed. Try again.', 'error');
        };
        next.onstop = () => {
          capture.getTracks().forEach((track) => track.stop());
          stream.current = null;
          recorder.current = null;
          setRecording(false);
          if (!failed && chunks.length) {
            const type = next.mimeType || chunks[0].type || 'video/webm';
            const ext = type.includes('mp4') ? 'mp4' : 'webm';
            const file = new File(chunks, `Screen recording.${ext}`, { type });
            handoff(file);
          } else if (!failed) toast('The screen recording was empty.', 'error');
        };
        capture.getVideoTracks()[0].addEventListener('ended', () => {
          if (next.state !== 'inactive') next.stop();
        }, { once: true });
        next.start(1000);
        setRecording(true);
      }).catch((error: unknown) => {
        stream.current?.getTracks().forEach((track) => track.stop());
        stream.current = null;
        recorder.current = null;
        if (disposed) return;
        if (error instanceof Error && error.name === 'NotAllowedError') {
          toast('Screen sharing was cancelled or not allowed.', 'error');
        } else {
          console.error('Could not start screen recording', error);
          toast('Could not start screen recording.', 'error');
        }
      }).finally(() => { starting.current = false; });
    };
    if (nativeApp && canNativeScreenRecord()) {
      void watchNativeScreenRecording({
        onComplete: (result) => { void finishNative(result); },
        onFailed: (message) => {
          nativeRecording.current = false;
          setRecording(false);
          toast(message, 'error');
        },
      }).then((stop) => {
        if (disposed) void stop();
        else stopWatching = stop;
      }).catch((error: unknown) => {
        console.error('Could not watch native screen recording', error);
      });
      void syncNative();
      window.addEventListener('focus', syncNative);
    }
    window.addEventListener('reelforgeRecordScreen', start);
    return () => {
      disposed = true;
      cancelHandoff?.();
      void stopWatching?.();
      window.removeEventListener('reelforgeRecordScreen', start);
      window.removeEventListener('focus', syncNative);
      if (recorder.current) {
        recorder.current.onstop = null;
        if (recorder.current.state !== 'inactive') recorder.current.stop();
        recorder.current = null;
      }
      stream.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  if (!recording) return null;
  return (
    <div className="screen-recording" role="status">
      <span>Recording screen</span>
      <button className="text-btn accent" onClick={() => {
        if (nativeRecording.current) {
          void stopNativeScreenRecording().catch((error: unknown) => {
            console.error('Could not stop native screen recording', error);
            toast('Could not stop screen recording. Try again.', 'error');
          });
        } else if (recorder.current?.state === 'recording') recorder.current.stop();
      }}>Stop and use</button>
    </div>
  );
}
