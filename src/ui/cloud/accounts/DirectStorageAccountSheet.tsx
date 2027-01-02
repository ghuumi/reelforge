import { Check, CloudUpload as CloudUploadIcon, FileUp, FolderOpen, Link, RotateCw, ShieldCheck, Unplug } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { isAbortError } from '../../../lib/shared/abort';
import {
  connectMicrosoftStorage,
  containerLabel,
  disconnectCloudStorage,
  parseAzureContainerUrl,
  readCloudConnection,
  readMicrosoftStorageSettings,
  restoreCloudConnection,
  saveCloudConnection,
  testCloudConnection,
  uploadAzureBlob,
  type AzureBlobConnection,
  type CloudUpload,
  type RememberedMicrosoftSettings,
} from '../../../lib/cloud/storage/cloudStorage';
import { supportsMicrosoftStorage } from '../../../lib/cloud/authentication/azureIdentity';
import { holdWakeLock, pickFiles } from '../../../lib/platform/device';
import { errorMessage } from '../../../lib/shared/errors';
import { haptic } from '../../../lib/platform/haptics';
import { formatBytes, isNativeApp } from '../../../lib/shared/util';
import { toast } from '../../../state/editor/store';
import { Progress, Sheet, Toggle } from '../../shared/common';

interface Props {
  onClose: () => void;
  /** Opens the file explorer; the caller closes this sheet first. Omit it to hide the button. */
  onBrowse?: () => void;
}

interface UploadState {
  index: number;
  count: number;
  name: string;
  uploaded: number;
  total: number;
}

const errorText = (error: unknown): string =>
  errorMessage(error, 'Could not finish the connection. Try again.');

const expires = (time: number) =>
  new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const appOrigin = typeof window === 'undefined' ? 'the Reelly? origin' : window.location.origin;

const RECONNECTING = 'Connection dropped. Reconnecting\u2026';
const EMPTY_SETTINGS = { tenantId: '', clientId: '', containerUrl: '' };

/** The details a sign-in needs, without what is only remembered about them. */
const detailsOf = (saved: RememberedMicrosoftSettings | null) =>
  saved ? { tenantId: saved.tenantId, clientId: saved.clientId, containerUrl: saved.containerUrl } : EMPTY_SETTINGS;

/** Connects an Azure Blob container, opens its file explorer, and exposes explicit, cancellable file uploads. */
export function DirectStorageAccountSheet({ onClose, onBrowse }: Props) {
  const native = isNativeApp();
  const [connection, setConnection] = useState<AzureBlobConnection | null>(() => readCloudConnection());
  const [method, setMethod] = useState<'microsoft' | 'sas'>(() => supportsMicrosoftStorage() ? 'microsoft' : 'sas');
  // Microsoft details from the last time they were remembered, offered as a one-tap sign-in.
  const [saved, setSaved] = useState(() => readMicrosoftStorageSettings());
  const [settings, setSettings] = useState(() => detailsOf(saved));
  const [editing, setEditing] = useState(false);
  const [sasUrl, setSasUrl] = useState('');
  // Starts on only if the person chose to stay signed in before; older remembered details promised no tokens on disk.
  const [remember, setRemember] = useState(() => supportsMicrosoftStorage() && saved?.staySignedIn === true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [uploaded, setUploaded] = useState<CloudUpload[]>([]);
  // Files a failed upload didn't get to, so they can be sent without repeating the ones that finished.
  const [pending, setPending] = useState<File[] | null>(null);
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    // A sign-in Android kept from an earlier run may still be coming back.
    void restoreCloudConnection().then((restored) => {
      if (restored && mounted.current && !controller.current) setConnection(restored);
    });
    return () => {
      mounted.current = false;
      controller.current?.abort();
    };
  }, []);

  const quick = method === 'microsoft' && saved !== null && !editing;

  /** Verifies storage access before exposing a connected session. */
  const connect = async (event: React.FormEvent) => {
    event.preventDefault();
    if (controller.current) return;
    setError(null);
    const abort = new AbortController();
    controller.current = abort;
    setBusy('Connecting to Azure…');
    try {
      let next: AzureBlobConnection;
      if (method === 'microsoft') {
        setBusy('Opening Microsoft sign-in…');
        // From the one-tap card the details stay remembered; the toggle only decides whether to stay signed in.
        next = await connectMicrosoftStorage(settings, { rememberDetails: quick || remember, staySignedIn: remember }, abort.signal);
      } else {
        const parsed = parseAzureContainerUrl(sasUrl);
        await testCloudConnection(parsed, abort.signal);
        next = saveCloudConnection(parsed, native && remember);
      }
      if (mounted.current) {
        setConnection(next);
        setSasUrl('');
        setEditing(false);
        setSaved(readMicrosoftStorageSettings());
      }
      if (next.auth === 'microsoft' && remember && !next.remembered) {
        toast('Connected. Android couldn\u2019t keep the sign-in, so you\u2019ll sign in again next time.');
      } else {
        toast('Storage account connected', 'success');
      }
      haptic('light');
    } catch (caught) {
      if (!isAbortError(caught) && mounted.current) setError(errorText(caught));
    } finally {
      controller.current = null;
      if (mounted.current) setBusy(null);
    }
  };

  /** Picks files inside the gesture and uploads them sequentially with aggregate progress. */
  const chooseFiles = () => {
    if (!connection || controller.current) return;
    void pickFiles('*/*').then((files) => {
      if (!files.length || !mounted.current) return;
      void sendFiles(files, []);
    });
  };

  /**
   * Sends files one after another with the screen kept on. A dropped connection is retried inside
   * `uploadAzureBlob`; if a file still fails, it and the files after it stay ready to try again.
   */
  const sendFiles = async (files: File[], carried: CloudUpload[]) => {
    if (!connection || controller.current) return;
    const abort = new AbortController();
    controller.current = abort;
    const release = holdWakeLock();
    setError(null);
    setPending(null);
    setUploaded(carried);
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    let completedBytes = 0;
    const completed: CloudUpload[] = [];
    let index = 0;
    try {
      for (; index < files.length; index++) {
        const file = files[index];
        const sending = `Uploading ${file.name}…`;
        setUpload({ index: index + 1, count: files.length, name: file.name, uploaded: completedBytes, total: totalBytes });
        setBusy(sending);
        const result = await uploadAzureBlob(connection, file, file.name, {
          signal: abort.signal,
          onProgress: ({ uploaded: fileBytes }) => {
            if (!mounted.current) return;
            setBusy(sending);
            setUpload({ index: index + 1, count: files.length, name: file.name, uploaded: completedBytes + fileBytes, total: totalBytes });
          },
          onRetry: () => {
            if (mounted.current) setBusy(RECONNECTING);
          },
        });
        completed.push(result);
        completedBytes += file.size;
      }
      if (mounted.current) setUploaded([...carried, ...completed]);
      toast(`${files.length === 1 ? 'File' : `${files.length} files`} uploaded to Azure`, 'success');
      haptic('medium');
    } catch (caught) {
      if (mounted.current) {
        setUploaded([...carried, ...completed]);
        if (!isAbortError(caught)) {
          setError(errorText(caught));
          setPending(files.slice(index));
          // The sign-in ended: show the sign-in, and the files wait for it to come back.
          if ((caught as { code?: unknown } | null)?.code === 'signed-out') setConnection(readCloudConnection());
        } else if (completed.length > 0) {
          toast(`${completed.length} ${completed.length === 1 ? 'file was' : 'files were'} uploaded before the stop`);
        }
      }
    } finally {
      release();
      controller.current = null;
      if (mounted.current) {
        setBusy(null);
        setUpload(null);
      }
    }
  };

  const cancel = () => {
    controller.current?.abort();
    setBusy('Stopping…');
  };

  const disconnect = async () => {
    try {
      setBusy('Disconnecting…');
      await disconnectCloudStorage();
      const details = readMicrosoftStorageSettings();
      setConnection(null);
      setUploaded([]);
      setPending(null);
      setError(null);
      setSaved(details);
      if (details) setSettings(detailsOf(details));
      setEditing(false);
      setRemember(method === 'microsoft' && supportsMicrosoftStorage() && details?.staySignedIn === true);
      toast('Storage connection removed from this device');
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const edit = (patch: Partial<typeof settings>) => {
    setSettings({ ...settings, ...patch });
    setError(null);
  };

  return (
    <Sheet
      title={connection ? 'Storage account' : 'Connect storage account'}
      onClose={onClose}
      tall
      closeIcon="x"
      busy={busy === 'Opening Microsoft sign-in…'
        ? 'Complete sign-in in your browser, then return to Reelly?.'
        : busy ? (busy === 'Stopping…' || busy === 'Disconnecting…' ? busy : `${busy} Keep this screen open or tap Cancel.`) : null}
    >
      {!connection ? (
        <form className="storage-connect" onSubmit={(event) => void connect(event)}>
          <div className="storage-provider">
            <span className="settings-storage-icon" aria-hidden>
              <CloudUploadIcon size={24} />
            </span>
            <span>
              <b>Azure Blob Storage</b>
              <small>Upload only when you choose a file or back up.</small>
            </span>
          </div>

          {supportsMicrosoftStorage() && (
            <label className="field">
              <span className="field-label">Connection method</span>
              <select className="input" value={method} disabled={!!busy} onChange={(event) => {
                setMethod(event.target.value === 'microsoft' ? 'microsoft' : 'sas');
                setRemember(false);
                setError(null);
              }}>
                <option value="microsoft">Microsoft sign-in</option>
                <option value="sas">Container SAS URL</option>
              </select>
            </label>
          )}

          {method === 'microsoft' ? (quick ? (
            <div className="storage-reconnect">
              <b>{containerLabel(settings.containerUrl) ?? settings.containerUrl}</b>
              <small>Signs in with the details you used last time.</small>
              <button className="text-btn accent" type="button" disabled={!!busy} onClick={() => {
                setEditing(true);
                setError(null);
              }}>
                Use different details
              </button>
            </div>
          ) : (
            <>
              <label className="field">
                <span className="field-label">Container URL</span>
                <input className="input" type="url" required autoCapitalize="none" autoCorrect="off" spellCheck={false}
                  placeholder="https://account.blob.core.windows.net/container"
                  disabled={!!busy} value={settings.containerUrl}
                  onChange={(event) => edit({ containerUrl: event.target.value })} />
              </label>
              <label className="field">
                <span className="field-label">Application (client) ID</span>
                <input className="input" required autoCapitalize="none" autoCorrect="off" spellCheck={false}
                  placeholder="From your Azure app registration"
                  disabled={!!busy} value={settings.clientId}
                  onChange={(event) => edit({ clientId: event.target.value })} />
              </label>
              <details className="storage-advanced">
                <summary>Directory (tenant) ID{settings.tenantId.trim() ? '' : ' \u00b7 found automatically'}</summary>
                <label className="field">
                  <span className="field-label">Leave empty and Reelly? finds it from the storage account.</span>
                  <input className="input" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                    aria-label="Directory (tenant) ID" placeholder="Found automatically"
                    disabled={!!busy} value={settings.tenantId}
                    onChange={(event) => edit({ tenantId: event.target.value })} />
                </label>
              </details>
            </>
          )) : <label className="field">
            <span className="field-label">Container SAS URL</span>
            <input
              className="input"
              type="password"
              value={sasUrl}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://account.blob.core.windows.net/backups?…"
              aria-invalid={!!error}
              disabled={!!busy}
              onChange={(event) => {
                setSasUrl(event.target.value);
                setError(null);
              }}
            />
          </label>}

          {(method === 'microsoft' || native) && (
            <Toggle
              checked={remember}
              onChange={setRemember}
              disabled={!!busy}
              label={method === 'microsoft' ? 'Stay signed in' : 'Remember on this Android device'}
              hint={method === 'microsoft'
                ? `${quick ? '' : 'Remembers these details, and '}Reelly? reconnects by itself when it opens. Android encrypts the sign-in on this phone; Disconnect removes it.`
                : 'Otherwise the connection lasts only until the Android app closes.'}
            />
          )}
          {method === 'sas' && !native && (
            <p className="note">For your protection, browsers keep this SAS only while this page stays open. Reloading or closing the page removes it.</p>
          )}

          {method === 'microsoft' ? (!quick && (
            <div className="storage-help">
              <b>Use your Microsoft account</b>
              <p>Your browser handles sign-in. No password, client secret or SAS is stored in Reelly?. With Stay signed in, Android keeps the sign-in encrypted on this phone so you don’t sign in every time.</p>
              <p>Your signed-in user or group needs <b>Storage Blob Data Contributor</b> on this container. The ordinary Contributor role and permissions assigned only to the app do not grant your user blob access.</p>
              <details>
                <summary>Azure app registration setup</summary>
                <p>Under Authentication, add a Mobile and desktop applications redirect URI for the app you use:</p>
                <p>Reelly?: <code>io.github.monicariverawork.reelforge://oauth2redirect</code></p>
                <p>Experimental: <code>io.github.monicariverawork.reelforge.experimental://oauth2redirect</code></p>
                <p>Add the Azure Storage delegated permission <code>user_impersonation</code> and grant consent if your tenant requires it. Do not create a client secret.</p>
              </details>
            </div>
          )) : <div className="storage-help">
            <b>Use a limited container SAS</b>
            <p>In Azure, generate the URL for one existing container with Read, Create and Write permissions. Add List too if you want to browse its files in Reelly?. Do not paste an account key.</p>
            <p>The signed URL is never included in a Reelly? backup. In a browser it is kept only in this page's memory; Android can remember it on the device when you explicitly choose that.</p>
            <details>
              <summary>Browser upload requirements</summary>
              <p>
                Add <code>{appOrigin}</code> to the Azure container's CORS origins and allow GET, PUT and OPTIONS. Set allowed headers to <code>*</code>. Android uses its native network connection and does not need CORS.
              </p>
            </details>
          </div>}

          {error && <p className="error-text" role="alert">{error}</p>}
          {!busy ? (
            <button className="primary-btn block" type="submit" disabled={method === 'sas' ? !sasUrl.trim() : !settings.containerUrl.trim() || !settings.clientId.trim()}>
              <Link size={20} aria-hidden />
              {method === 'microsoft' ? 'Sign in with Microsoft' : 'Test and connect'}
            </button>
          ) : (
            <button className="secondary-btn block" type="button" disabled={busy === 'Stopping…'} onClick={cancel}>
              Cancel connection
            </button>
          )}
        </form>
      ) : (
        <>
          <div className="storage-connected">
            <span className="storage-connected-icon" aria-hidden>
              <ShieldCheck size={24} />
            </span>
            <div>
              <b>Connected to Azure Blob Storage</b>
              <p>{connection.account}/{connection.container}</p>
              <small>
                {connection.auth === 'microsoft'
                  ? `Microsoft sign-in · ${connection.remembered ? 'Stays signed in' : 'This app session'}`
                  : `Expires ${expires(connection.expiresAt)}`}
              </small>
            </div>
            <span className="connection-state">
              <Check size={15} aria-hidden />
              Connected
            </span>
          </div>

          <p className="note">
            {connection.auth === 'microsoft'
              ? 'Reelly? writes only to this container and only after you confirm an upload. Disconnecting removes the sign-in from Reelly?, including one kept on this phone, but not from your browser.'
              : 'Reelly? writes only to this container and only after you confirm an upload. Disconnecting removes the saved URL here; revoke the SAS in Azure to disable copies held elsewhere.'}
          </p>

          {upload && (
            <div className="storage-upload-state" role="status">
              <div>
                <b>{busy}</b>
                <span>{upload.index} of {upload.count} · {formatBytes(upload.uploaded)} / {formatBytes(upload.total)}</span>
              </div>
              <Progress value={upload.total ? upload.uploaded / upload.total : null} label="Upload progress" />
              <p className="note">Keep Reelly? open until the upload finishes. The screen stays on, and if the connection drops, the upload picks up where it left off.</p>
            </div>
          )}

          {error && <p className="error-text" role="alert">{error}</p>}

          {uploaded.length > 0 && (
            <div className="upload-results">
              <b>Uploaded to {connection.container}</b>
              {uploaded.map((item) => (
                <p key={item.blobName}>
                  <FileUp size={16} aria-hidden />
                  <span>{item.blobName.split('/').at(-1)}</span>
                  <small>{formatBytes(item.size)}</small>
                </p>
              ))}
            </div>
          )}

          {!busy ? (
            <>
              {pending && (
                <button className="primary-btn block" onClick={() => void sendFiles(pending, uploaded)}>
                  <RotateCw size={20} aria-hidden />
                  {pending.length === 1 ? 'Try again' : `Upload the ${pending.length} files that didn’t finish`}
                </button>
              )}
              {onBrowse && (
                <button className={pending ? 'secondary-btn block' : 'primary-btn block'} onClick={onBrowse}>
                  <FolderOpen size={20} aria-hidden />
                  Browse files
                </button>
              )}
              <button className={onBrowse || pending ? 'secondary-btn block' : 'primary-btn block'} onClick={chooseFiles}>
                <CloudUploadIcon size={20} aria-hidden />
                Upload files
              </button>
              <button className="text-btn danger" onClick={() => void disconnect()}>
                <Unplug size={18} aria-hidden />
                Disconnect
              </button>
            </>
          ) : (
            <button className="secondary-btn block" disabled={busy === 'Stopping…' || busy === 'Disconnecting…'} onClick={cancel}>
              {busy === 'Disconnecting…' ? busy : 'Cancel upload'}
            </button>
          )}
        </>
      )}
    </Sheet>
  );
}
