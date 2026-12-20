import { CloudUpload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { isAbortError } from '../../../lib/shared/abort';
import { readLibraryConnection, uploadLibraryReel } from '../../../lib/cloud/storage/cloudLibrary';
import { listFolders } from '../../../lib/db';
import { holdWakeLock } from '../../../lib/platform/device';
import { errorMessage } from '../../../lib/shared/errors';
import { toast } from '../../../state/editor/store';
import { Progress } from '../../shared/common';

/** Export handoff is opt-in; rendering and saving a video never trigger an upload. */
export function ReelUploadButton({ file, projectFolderId, onBusy }: {
  file: File;
  projectFolderId?: string | null;
  onBusy: (busy: boolean) => void;
}) {
  const [connection] = useState(readLibraryConnection);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; controller.current?.abort(); };
  }, []);
  if (!connection) return null;

  const upload = async () => {
    if (controller.current) return;
    const abort = new AbortController();
    controller.current = abort;
    const release = holdWakeLock();
    setBusy(true);
    onBusy(true);
    setError(null);
    try {
      const folderPath = projectFolderId
        ? (await listFolders('project')).find((folder) => folder.id === projectFolderId)?.name
        : undefined;
      await uploadLibraryReel(connection, file, file.name, {
        signal: abort.signal,
        ...(folderPath ? { folderPath } : {}),
        onProgress: ({ uploaded, total }) => { if (alive.current) setProgress(total ? uploaded / total : null); },
      });
      if (alive.current) { setSaved(true); toast('Video uploaded to Reels', 'success'); }
    } catch (caught) {
      if (alive.current && !isAbortError(caught)) {
        setError(errorMessage(caught, 'Upload failed. Try again.'));
      }
    } finally {
      release();
      controller.current = null;
      if (alive.current) { setBusy(false); onBusy(false); setProgress(null); }
    }
  };
  return <>
    <button className="secondary-btn block" disabled={busy || saved} onClick={() => void upload()}>
      <CloudUpload size={20} aria-hidden />{saved ? 'Saved in Reels' : 'Upload to Reels'}
    </button>
    <p className="note">Destination: {new URL(connection.serviceAddress).host} / Reels. Uploads only when you tap.</p>
    {busy && <div role="status"><p className="note">{progress === null ? 'Checking video before upload...' : 'Uploading to Reels. Keep Reelly? open.'}</p>
      <Progress value={progress} label="Reels upload progress" />
      <button className="secondary-btn block" onClick={() => controller.current?.abort()}>Cancel upload</button>
    </div>}
    {error && <p className="error-text" role="alert">{error}</p>}
  </>;
}
