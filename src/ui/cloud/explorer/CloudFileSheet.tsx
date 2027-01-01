import { Clapperboard, Download, File as FileIcon, Image as ImageIcon, Music, Play, Scissors } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { displayName, fileKind, isVisual, mimeFor, relativeFolder } from '../../../lib/cloud/transfers/cloudBrowse';
import type { CloudFile } from '../../../lib/cloud/storage/cloudStorage';
import { downloadCloudFile, previewCloudUrl, type CloudConnection } from '../../../lib/cloud/authentication/cloudAccess';
import { errorMessage } from '../../../lib/shared/errors';
import { formatBytes } from '../../../lib/shared/util';
import { Progress, Sheet } from '../../shared/common';

/** Beyond this a Microsoft-signed connection won't pull a file into memory just to preview it. */
const PREVIEW_LIMIT = 100 * 1024 * 1024;

interface Props {
  connection: CloudConnection;
  file: CloudFile;
  /** a transfer is already running, so the actions wait */
  busy: boolean;
  onClose: () => void;
  onDownload: () => void;
  onStart: () => void;
  onExtract?: () => void;
}

/** One file from the container: a preview where the connection allows one, its details, and available actions. */
export function CloudFileSheet({ connection, file, busy, onClose, onDownload, onStart, onExtract }: Props) {
  const name = displayName(file.name);
  const folder = relativeFolder(file.path, '');
  return (
    <Sheet title={name} onClose={onClose} tall closeIcon="x">
      <Preview connection={connection} file={file} name={name} />
      <dl className="cx-facts">
        <div><dt>Size</dt><dd>{formatBytes(file.size)}</dd></div>
        <div>
          <dt>Modified</dt>
          <dd>{file.modified === null ? 'Unknown' : new Date(file.modified).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</dd>
        </div>
        <div><dt>Type</dt><dd>{mimeFor(file.name, file.contentType)}</dd></div>
        <div><dt>Folder</dt><dd>{folder || 'Top of the container'}</dd></div>
      </dl>
      <button className="primary-btn block" disabled={busy} onClick={onDownload}>
        <Download size={20} aria-hidden />
        Download
      </button>
      {isVisual(file) && (
        <button className="secondary-btn block" disabled={busy} onClick={onStart}>
          <Clapperboard size={20} aria-hidden />
          Start project
        </button>
      )}
      {onExtract && (
        <button className="secondary-btn block" disabled={busy} onClick={onExtract}>
          <Scissors size={20} aria-hidden />
          Extract in Clip studio (no project)
        </button>
      )}
    </Sheet>
  );
}

interface PreviewProps {
  connection: CloudConnection;
  file: CloudFile;
  name: string;
}

/**
 * A SAS or scoped library grant plays straight from storage. Direct Microsoft sign-in has no link to
 * hand the player, so a small file is loaded into memory on request instead.
 */
export function Preview({ connection, file, name }: PreviewProps) {
  const kind = fileKind(file.name, file.contentType);
  const [preview, setPreview] = useState<string | null | undefined>(undefined);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [addressFailed, setAddressFailed] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const previewAbort = useRef<AbortController | null>(null);
  const media = useRef<HTMLMediaElement | null>(null);
  const position = useRef(0);
  const playing = useRef(false);
  const failedMedia = useRef(false);
  const url = preview ?? loaded;

  useEffect(() => {
    if (kind === 'other') {
      setPreview(null);
      setAddressFailed(false);
      return;
    }
    position.current = 0;
    playing.current = false;
    failedMedia.current = false;
    setLoaded(null);
    const controller = new AbortController();
    setPreview(undefined);
    setFailed(false);
    setAddressFailed(false);
    setProblem(null);
    void previewCloudUrl(connection, file.path, controller.signal)
      .then((next) => { if (!controller.signal.aborted) setPreview(next); })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setPreview(null);
          setAddressFailed(connection.provider === 'streamstudio-library');
          setProblem(errorMessage(error, 'Could not load the preview address.'));
        }
      });
    return () => {
      controller.abort();
      abort.current?.abort();
      previewAbort.current?.abort();
      previewAbort.current = null;
    };
  }, [connection, file.path, kind]);
  useEffect(() => () => {
    abort.current?.abort();
    previewAbort.current?.abort();
  }, []);
  useEffect(() => () => {
    if (loaded) URL.revokeObjectURL(loaded);
  }, [loaded]);

  const load = async () => {
    const controller = new AbortController();
    abort.current = controller;
    if (loaded) URL.revokeObjectURL(loaded);
    failedMedia.current = false;
    setFailed(false);
    setAddressFailed(false);
    setLoaded(null);
    setProblem(null);
    setProgress(0);
    try {
      const blob = await downloadCloudFile(connection, file.path, {
        size: file.size,
        contentType: mimeFor(file.name, file.contentType),
        signal: controller.signal,
        onProgress: ({ received, total }) => setProgress(Math.min(1, received / Math.max(1, total || file.size))),
      });
      if (!controller.signal.aborted) {
        const next = URL.createObjectURL(blob);
        failedMedia.current = false;
        setFailed(false);
        setAddressFailed(false);
        setLoaded(next);
      }
    } catch (e) {
      if (!controller.signal.aborted) setProblem(errorMessage(e, 'Could not load the preview.'));
      setAddressFailed(connection.provider === 'streamstudio-library');
    } finally {
      if (abort.current === controller) abort.current = null;
      setProgress(null);
    }
  };

  const rememberPosition = (element: HTMLMediaElement, afterFailure = false) => {
    if (Number.isFinite(element.currentTime)
      && (!afterFailure || element.currentTime > 0 || element.ended || position.current === 0)) {
      position.current = element.currentTime;
    }
  };

  const broken = (element?: HTMLMediaElement) => {
    if (element) rememberPosition(element, true);
    if (element && !element.paused) playing.current = true;
    failedMedia.current = true;
    setFailed(true);
  };

  const restorePosition = (element: HTMLMediaElement) => {
    if (position.current > 0 && element.currentTime !== position.current) {
      element.currentTime = position.current;
    }
    if (playing.current) void element.play().catch(() => {});
  };

  const refreshPreview = async () => {
    if (connection.provider !== 'streamstudio-library') return;
    if (media.current) rememberPosition(media.current);
    previewAbort.current?.abort();
    const controller = new AbortController();
    previewAbort.current = controller;
    setFailed(false);
    setAddressFailed(false);
    failedMedia.current = false;
    setProblem(null);
    setPreview(undefined);
    try {
      const next = await previewCloudUrl(connection, file.path, controller.signal, true);
      if (!controller.signal.aborted) {
        setAddressFailed(false);
        setPreview(next);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setPreview(null);
        failedMedia.current = true;
        setFailed(true);
        setProblem(errorMessage(error, 'Could not refresh the preview.'));
      }
    } finally {
      if (previewAbort.current === controller) previewAbort.current = null;
    }
  };

  const Icon = kind === 'audio' ? Music : kind === 'image' ? ImageIcon : kind === 'video' ? Play : FileIcon;

  if (preview === undefined) {
    return (
      <div className="cx-preview empty" role="status">
        <Icon size={36} aria-hidden />
        <p className="note">Loading preview…</p>
      </div>
    );
  }

  if (url && !failed && kind !== 'other') {
    return (
      <div className={`cx-preview ${kind}`}>
        {kind === 'image' && <img src={url} alt={name} onError={() => broken()} />}
        {kind === 'video' && (
          <video ref={(element) => { media.current = element; }} src={url} controls playsInline preload="metadata" aria-label={name}
            onLoadedMetadata={(event) => restorePosition(event.currentTarget)}
            onTimeUpdate={(event) => rememberPosition(event.currentTarget)}
            onSeeking={(event) => rememberPosition(event.currentTarget)}
            onPlay={() => { if (!failedMedia.current) playing.current = true; }}
            onPause={(event) => {
              if (!event.currentTarget.error) {
                rememberPosition(event.currentTarget);
                if (!failedMedia.current) playing.current = false;
              }
            }}
            onError={(event) => broken(event.currentTarget)} />
        )}
        {kind === 'audio' && (
          <>
            <Music size={36} aria-hidden />
            <audio ref={(element) => { media.current = element; }} src={url} controls preload="metadata" aria-label={name}
              onLoadedMetadata={(event) => restorePosition(event.currentTarget)}
              onTimeUpdate={(event) => rememberPosition(event.currentTarget)}
              onSeeking={(event) => rememberPosition(event.currentTarget)}
              onPlay={() => { if (!failedMedia.current) playing.current = true; }}
              onPause={(event) => {
                if (!event.currentTarget.error) {
                  rememberPosition(event.currentTarget);
                  if (!failedMedia.current) playing.current = false;
                }
              }}
              onError={(event) => broken(event.currentTarget)} />
          </>
        )}
      </div>
    );
  }

  const canLoad = preview === null && kind !== 'other' && file.size <= PREVIEW_LIMIT;
  const canRefresh = connection.provider === 'streamstudio-library'
    && (failed || addressFailed || (preview === null && problem !== null));
  return (
    <div className="cx-preview empty">
      <Icon size={36} aria-hidden />
      {progress !== null ? (
        <div className="cx-preview-load" role="status">
          <Progress value={progress} label="Loading preview" />
          <button className="text-btn" onClick={() => abort.current?.abort()}>Cancel</button>
        </div>
      ) : canLoad ? (
        <button className="secondary-btn" onClick={() => void load()}>Load preview</button>
      ) : (
        <p className="note">
          {failed
            ? 'This file would not play here. Download it to open it.'
            : kind === 'other'
              ? 'No preview for this kind of file.'
              : 'Too large to preview here. Download it to watch.'}
        </p>
      )}
      {canRefresh && (
        <button className="secondary-btn" onClick={() => void refreshPreview()}>Refresh preview</button>
      )}
      {problem && <p className="error-text" role="alert">{problem}</p>}
    </div>
  );
}
