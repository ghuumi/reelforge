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
): Promise<File> {
  const type = `video/${format}`;
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(source) });
  try {
    const sourceFormat = await input.getFormat();
    throwIfAborted(signal);
    if (sourceFormat === (format === 'mp4' ? MP4 : WEBM)) return new File([source], name, { type });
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
    const output = new Output({
      format: format === 'mp4' ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(),
      target: new BufferTarget(),
    });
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
    const buffer = output.target.buffer;
    if (!buffer) throw new ClipError('Saving produced no data.');
    return new File([buffer], name, { type });
  } finally {
    input.dispose();
  }
}
