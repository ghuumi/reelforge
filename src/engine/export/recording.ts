/** Saves a screen recording in the file format the person picked, converting on the device if needed. */
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  canEncodeAudio,
  Conversion,
  getFirstEncodableVideoCodec,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  type StreamTargetChunk,
  WEBM,
  WebMOutputFormat,
} from 'mediabunny';
import { throwIfAborted } from '../../lib/shared/abort';
import { even } from '../../lib/shared/util';
import { canEncodeAac } from '../audio/audio';
import { ClipError } from './clip';

export const RECORDING_FORMATS = ['mp4', 'webm'] as const;
export type RecordingFormat = (typeof RECORDING_FORMATS)[number];

interface Options {
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

const AUDIO = { numberOfChannels: 2, sampleRate: 48_000, bitrate: 192_000 };
const TEMP_DIR = 'reelforge-recording-saves';
/** A browser download may still be reading a finished file, so it is only swept up after this long. */
const TEMP_KEEP_MS = 60 * 60 * 1000;

export interface SavedRecording {
  file: File;
  /** Deletes the temporary copy behind `file`. Only call once nothing is reading it. */
  discard: () => Promise<void>;
}

/** A private on-disk file to convert into, so a long recording never has to fit in memory. */
async function tempFile(format: RecordingFormat) {
  if (typeof navigator.storage?.getDirectory !== 'function') return null;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(TEMP_DIR, { create: true });
    // Names start with the time they were made; TypeScript's DOM types don't list keys().
    for await (const old of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) {
      if (Date.now() - parseInt(old, 10) > TEMP_KEEP_MS) await dir.removeEntry(old).catch(() => undefined);
    }
    const name = `${Date.now()}-${Math.random().toString(36).slice(2)}.${format}`;
    const handle = await dir.getFileHandle(name, { create: true });
    const remove = () => dir.removeEntry(name).catch(() => undefined);
    try {
      const stream = await handle.createWritable();
      // Writes go through our own stream so an abandoned file can always be released and removed.
      const writable = new WritableStream<StreamTargetChunk>({
        write: (chunk) => stream.write(chunk),
        close: () => stream.close(),
      });
      const discard = async () => {
        await stream.abort().catch(() => undefined); // Rejects when already closed.
        await remove();
      };
      return { handle, writable, discard };
    } catch (error) {
      await remove();
      throw error;
    }
  } catch (error) {
    if (error instanceof DOMException && (error.name === 'SecurityError' || error.name === 'NotSupportedError')) return null;
    throw error;
  }
}

async function audioCodec(format: RecordingFormat): Promise<'aac' | 'opus' | null> {
  if (format === 'mp4' && (await canEncodeAac(AUDIO))) return 'aac';
  return (await canEncodeAudio('opus', AUDIO).catch(() => false)) ? 'opus' : null;
}

/** Returns the recording untouched when it already is in `format`; otherwise re-encodes all of it. */
export async function convertRecording(
  source: Blob,
  format: RecordingFormat,
  name: string,
  { signal, onProgress }: Options = {},
): Promise<SavedRecording> {
  const type = `video/${format}`;
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(source) });
  try {
    const sourceFormat = await input.getFormat();
    throwIfAborted(signal);
    if (sourceFormat === (format === 'mp4' ? MP4 : WEBM)) {
      return { file: new File([source], name, { type }), discard: async () => {} };
    }
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new ClipError('This recording has no picture.');
    // H.264 needs even sides, and a shared window can be any size.
    const width = even(video.displayWidth);
    const height = even(video.displayHeight);
    const bitrate = Math.max(2_000_000, Math.min(16_000_000, width * height * 4));
    const codec = await getFirstEncodableVideoCodec(format === 'mp4' ? ['avc'] : ['vp9', 'vp8'], { width, height, bitrate });
    const hasAudio = !!(await input.getPrimaryAudioTrack());
    const acodec = hasAudio ? await audioCodec(format) : null;
    const unsupported = `This device can’t convert to ${format === 'mp4' ? 'MP4' : 'WebM'}. Pick the other format.`;
    if (!codec || (hasAudio && !acodec)) throw new ClipError(unsupported);
    const temp = await tempFile(format);
    const target = temp ? new StreamTarget(temp.writable, { chunked: true }) : new BufferTarget();
    // MP4's "fast start" would hold the whole file in memory, so it's only used without a temporary file.
    const output = new Output({
      format: format === 'mp4' ? new Mp4OutputFormat({ fastStart: temp ? false : 'in-memory' }) : new WebMOutputFormat(),
      target,
    });
    try {
      const conversion = await Conversion.init({
        input,
        output,
        video: { codec, bitrate, width, height, fit: 'fill' },
        audio: acodec ? { codec: acodec, bitrate: AUDIO.bitrate } : { discard: true },
        tracks: 'primary',
        showWarnings: false,
      });
      const kept = conversion.utilizedTracks;
      if (!conversion.isValid || !kept.some((t) => t.isVideoTrack()) || (hasAudio && !kept.some((t) => t.isAudioTrack()))) {
        throw new ClipError(unsupported);
      }
      const duration = await input.computeDuration();
      conversion.onProgress = (_p, time) => onProgress?.(Math.min(1, time / Math.max(0.001, duration)));
      const abort = () => void conversion.cancel();
      signal?.addEventListener('abort', abort);
      try {
        throwIfAborted(signal);
        await conversion.execute();
        throwIfAborted(signal);
      } finally {
        signal?.removeEventListener('abort', abort);
      }
      if (temp) return { file: new File([await temp.handle.getFile()], name, { type }), discard: temp.discard };
      const buffer = (target as BufferTarget).buffer;
      if (!buffer) throw new ClipError('Saving produced no data.');
      return { file: new File([buffer], name, { type }), discard: async () => {} };
    } catch (error) {
      // Cancelling closes the writer, which has to happen before the file can be removed.
      if (output.state !== 'finalized') await output.cancel().catch(() => undefined);
      await temp?.discard();
      throwIfAborted(signal);
      throw error;
    }
  } finally {
    input.dispose();
  }
}
