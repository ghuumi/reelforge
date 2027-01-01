import { CloudUpload, FolderOpen, Link, Unplug } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { experimental } from '@experimental';
import { isAbortError } from '../../../lib/shared/abort';
import { supportsMicrosoftStorage } from '../../../lib/cloud/authentication/azureIdentity';
import { selectCloudBrowseSource } from '../../../lib/cloud/authentication/cloudAccess';
import {
  connectLibrary, disconnectLibrary, isLibraryRemovalPending, isLibrarySettingsTrusted, parseLibrarySetup, readLibraryConnection,
  readLibrarySettings, restoreLibraryConnection, trustLibrarySettings, uploadLibraryReel, type LibraryConnection,
} from '../../../lib/cloud/storage/cloudLibrary';
import { readCloudConnection } from '../../../lib/cloud/storage/cloudStorage';
import { holdWakeLock, pickFiles } from '../../../lib/platform/device';
import { errorMessage } from '../../../lib/shared/errors';
import { formatBytes } from '../../../lib/shared/util';
import { toast } from '../../../state/editor/store';
import { DirectStorageAccountSheet } from './DirectStorageAccountSheet';
import { Progress, Sheet, Toggle } from '../../shared/common';
import { confirmDialog } from '../../shared/dialog';

interface Props { onClose: () => void; onBrowse?: () => void }

/** Setup-code-first connection to the same catalog as StreamStudio, with direct Azure kept separate. */
export function StorageAccountSheet({ onClose, onBrowse }: Props) {
  const quick = experimental.LibraryConnect;
  const [legacy, setLegacy] = useState(false);
  const [connection, setConnection] = useState<LibraryConnection | null>(readLibraryConnection);
  const [removalPending, setRemovalPending] = useState(isLibraryRemovalPending);
  const [setup, setSetup] = useState('');
  const [saved, setSaved] = useState(readLibrarySettings);
  const [different, setDifferent] = useState(false);
  const [remember, setRemember] = useState(() => saved?.staySignedIn === true);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<string[]>([]);
  const controller = useRef<AbortController | null>(null);
  const alive = useRef(false);
  const supported = supportsMicrosoftStorage();
  const direct = readCloudConnection();

  useEffect(() => {
    alive.current = true;
    void restoreLibraryConnection().then((restored) => {
      if (alive.current && !controller.current) setConnection(restored);
    }).catch((caught: unknown) => {
      if (alive.current) setError(errorMessage(caught, 'Could not restore the library sign-in. Sign in again.'));
    });
    return () => { alive.current = false; controller.current?.abort(); };
  }, []);

  const run = async (label: string, work: (signal: AbortSignal) => Promise<void>) => {
    if (controller.current) return;
    const abort = new AbortController();
    controller.current = abort;
    setError(null);
    setBusy(label);
    const release = holdWakeLock();
    try { await work(abort.signal); }
    catch (caught) {
      if (alive.current && !isAbortError(caught)) {
        setError(errorMessage(caught, 'Could not finish. Try again.'));
        if ((caught as { code?: string })?.code === 'signed-out') setConnection(readLibraryConnection());
      }
    } finally {
      release();
      controller.current = null;
      if (alive.current) { setBusy(null); setProgress(null); }
    }
  };

  const connect = (event: React.FormEvent) => {
    event.preventDefault();
    void run('Opening Microsoft sign-in...', async (signal) => {
      const settings = saved && !different ? saved : quick ? await quick.resolve(setup, signal) : parseLibrarySetup(setup);
      if (!isLibrarySettingsTrusted(settings)) {
        const accepted = await confirmDialog({
          title: 'Trust this library server?',
          message: `Microsoft will give Reelly? an access token for this exact connection:\n\n${settings.serviceAddress}\nDirectory: ${settings.tenantId}\nApplication: ${settings.clientId}\n\nThat server receives the token on every library request. Continue only if these details came directly from your StreamStudio setup page.`,
          confirm: 'Trust and sign in',
        });
        if (!accepted) return;
        trustLibrarySettings(settings);
      }
      const next = await connectLibrary(settings, remember, signal);
      if (alive.current) { setConnection(next); setSetup(''); setSaved(readLibrarySettings()); setDifferent(false); }
      toast(remember && !next.remembered ? 'Connected for this session. Android could not keep the sign-in.' : 'Shared cloud library connected', 'success');
    });
  };

  const upload = () => {
    if (!connection || controller.current) return;
    void pickFiles('video/mp4,.mp4').then((files) => {
      if (!files.length || !alive.current) return;
      void run('Preparing Reels upload...', async (signal) => {
        setResults([]);
        for (const [index, file] of files.entries()) {
          setBusy(`Checking ${file.name} (${index + 1} of ${files.length})...`);
          setProgress(null);
          await uploadLibraryReel(connection, file, file.name, {
            signal,
            onProgress: ({ uploaded, total }) => {
              if (!alive.current) return;
              setBusy(`Uploading ${file.name} (${formatBytes(uploaded)} / ${formatBytes(total)})`);
              setProgress(total ? uploaded / total : null);
            },
            onRetry: () => { if (alive.current) setBusy('Connection dropped. Retrying...'); },
          });
          if (alive.current) setResults((previous) => [...previous, file.name]);
        }
        toast('Videos uploaded to Reels', 'success');
      });
    }).catch((caught: unknown) => setError(errorMessage(caught, 'Could not choose videos. Try again.')));
  };

  const disconnect = () => void run('Disconnecting...', async () => {
    try { await disconnectLibrary(); }
    finally {
      if (alive.current) {
        setConnection(null);
        setResults([]);
        setRemovalPending(isLibraryRemovalPending());
      }
    }
  });

  if (legacy) return <DirectStorageAccountSheet onClose={() => setLegacy(false)} onBrowse={onBrowse && (() => {
    selectCloudBrowseSource('direct');
    onBrowse();
  })} />;

  return (
    <Sheet title={connection ? 'Cloud library' : 'Connect cloud library'} onClose={onClose} tall closeIcon="x"
      busy={busy ? `${busy} Keep Reelly? open, or tap Cancel.` : null}>
      <div className="storage-provider">
        <span className="settings-storage-icon" aria-hidden><CloudUpload size={24} /></span>
        <span><b>StreamStudio cloud library</b><small>The same files in both apps. Nothing uploads automatically.</small></span>
      </div>
      {connection ? <>
        <div className="storage-connected">
          <div><b>Connected with Microsoft</b><p>{new URL(connection.serviceAddress).host}</p>
            <small>{connection.remembered ? 'Stays signed in on this phone' : 'This app session'}</small></div>
        </div>
        <p className="note">Browse Reels, recordings, clips, audio and images. Existing Reelly? uploads stay where they are. Uploads and exports you choose to send are saved as Reels. Direct Azure remains available below for its original folders and backups.</p>
        {onBrowse && <button className="primary-btn block" disabled={!!busy} onClick={() => {
          selectCloudBrowseSource('library');
          onBrowse();
        }}><FolderOpen size={20} aria-hidden />Browse cloud files</button>}
        <button className="secondary-btn block" disabled={!!busy} onClick={upload}><CloudUpload size={20} aria-hidden />Upload videos to Reels</button>
        <p className="note">MP4 videos only, matching the StreamStudio library format. Export other formats as MP4 in Reelly? first.</p>
        {results.length > 0 && <div className="upload-results" role="status"><b>Saved in Reels</b>{results.map((name, i) => <p key={`${i}-${name}`}>{name}</p>)}</div>}
        <button className="text-btn danger" disabled={!!busy} onClick={disconnect}><Unplug size={18} aria-hidden />Disconnect library</button>
      </> : removalPending ? <>
        <p className="note">The library is disconnected, but the saved Microsoft sign-in could not be removed from this device.</p>
        <button className="text-btn danger" disabled={!!busy} onClick={disconnect}><Unplug size={18} aria-hidden />Retry removing sign-in</button>
      </> : <form className="storage-connect" onSubmit={connect}>
        <p className="note">{quick
          ? "Paste or scan the setup code from Stream Studio's Cloud library page (Use this library in Reelly?), or enter the library address. Then sign in with the same Microsoft owner account."
          : "Paste the setup code from StreamStudio's cloud library setup, then sign in with the same Microsoft owner account."}</p>
        {saved && !different ? <div className="storage-reconnect">
          <b>{new URL(saved.serviceAddress).host}</b>
          <small>Use the library you connected before.</small>
          <button className="text-btn accent" type="button" disabled={!!busy} onClick={() => setDifferent(true)}>Use a different setup code</button>
        </div> : <>
          <label className="field">
            <span className="field-label">{quick ? 'Setup code or library address' : 'Cloud library setup code'}</span>
            <textarea className="input" rows={4} required value={setup} disabled={!!busy}
              autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off"
              placeholder={quick ? 'streamstudio-cloud-v1:... or https://name-broker.azurewebsites.net' : 'streamstudio-cloud-v1:...'}
              onChange={(event) => { setSetup(event.target.value); setError(null); }} />
          </label>
          {quick && <quick.ScanButton disabled={!!busy} onScan={(code) => { setSetup(code); setError(null); }} />}
        </>}
        <Toggle checked={remember} onChange={setRemember} disabled={!!busy || !supported} label="Stay signed in"
          hint="Android encrypts the sign-in on this phone. Disconnect removes it. Setup details contain no secrets and are remembered for next time." />
        {!supported && <p className="note" role="status">Shared library Microsoft sign-in currently requires the Android app. In this browser, use a direct Azure container SAS connection below.</p>}
        {direct && <p className="note">Your direct Azure connection stays available below for old files and backups. Android can only keep one Microsoft sign-in active at a time; direct Microsoft details stay saved for reconnecting.</p>}
        <button className="primary-btn block" type="submit" disabled={!!busy || !supported || (!(saved && !different) && !setup.trim())}>
          <Link size={20} aria-hidden />Sign in with Microsoft
        </button>
      </form>}
      {busy && <>
        <p className="note" role="status">{busy}</p>
        <Progress value={progress} label="Cloud library progress" />
        <button className="secondary-btn block" onClick={() => controller.current?.abort()}>Cancel</button>
      </>}
      {error && <p className="error-text" role="alert">{error}</p>}
      <details className="storage-advanced" open={!!direct}>
        <summary>Direct Azure connection (legacy)</summary>
        <p className="note">Use a container SAS URL or Azure Storage Microsoft sign-in. Existing folders and cloud backups keep their original behavior. A direct connection is separate from the shared catalog.</p>
        {removalPending && <p className="note">Remove the saved sign-in before changing the direct connection.</p>}
        <button className="secondary-btn block" disabled={!!busy || removalPending} onClick={() => setLegacy(true)}>
          {direct ? 'Manage direct Azure connection' : 'Connect directly to Azure'}
        </button>
        {direct && onBrowse && <button className="secondary-btn block" disabled={!!busy} onClick={() => {
          selectCloudBrowseSource('direct');
          onBrowse();
        }}><FolderOpen size={20} aria-hidden />Browse direct Azure files</button>}
      </details>
    </Sheet>
  );
}
