/**
 * Project/library landing screen. It owns non-editor persistence queries and
 * app-install/backup notices, while route changes and pending-import handoff move
 * selected work into the editor or clip studio.
 */
import { Clapperboard, Cloud, Copy, Download, EllipsisVertical, Film, FolderInput, Info, Pencil, Plus, RefreshCw, Scissors, ShieldCheck, Smartphone, Sparkles, Trash, Video, X } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { experimental } from '@experimental';
import type { ClipFolder, LibraryAssetKind, Project } from '../../types';
import { answerReminder, reminderForThisLaunch, subscribeBackupChanges } from '../../lib/backup/backupReminder';
import { deleteProject, getProjectSnapshot, listFolders, listProjects, saveProject, saveProjectIfVersion, storageInfo } from '../../lib/db';
import { canEncodeVideo } from '../../lib/platform/device';
import { LIBRARY_SYNC_ERROR_EVENT, LIBRARY_SYNC_PROGRESS_EVENT, syncNativeLibrary } from '../../lib/library/libraryMirror';
import type { LibrarySyncProgress } from '../../lib/library/libraryMirror';
import { LIBRARY_CHANGED_EVENT } from '../../lib/library/librarySnapshot';
import { isCurrentMovedWebOrigin } from '../../lib/legacy/legacy';
import { hasLegacyMoveConsumer, openLegacyMovePage, pendingLegacyMove, subscribeLegacyMove } from '../../lib/legacy/legacyMove';
import { projectDuration } from '../../lib/editor/layout';
import { ensureThumbs, getThumbStrip, mediaEvents } from '../../lib/media';
import { requestNativeDocumentsPermission } from '../../lib/platform/native';
import { isAndroidReleaseNewer, openAndroidReleaseDownload } from '../../lib/updates/releaseFeed';
import { openCamera, openCloud, openProject, openStudio } from '../../lib/navigation/route';
import { ago, formatBytes, formatDuration, isAndroid, isIOS, isNativeApp, isStandalone, uid } from '../../lib/shared/util';
import { useApp, type AndroidUpdateState } from '../../state/app';
import { drainEditorSaveQueue, flushProjectSaveChecked, toast } from '../../state/editor/store';
import { readAppWarningPreference, subscribeAppWarnings } from '../../state/appWarnings';
import { BackupSheet } from '../settings/BackupSheet';
import { AppWarningChoice } from '../shared/AppWarningChoice';
import { ClipsLibrary } from '../library/Clips';
import { Progress, Segmented } from '../shared/common';
import { confirmDialog, menuDialog, promptDialog } from '../shared/dialog';
import { chooseLibraryFolder, createLibraryFolder, FolderOverview, manageLibraryFolder } from '../library/folders';
import { SettingsButton } from '../settings/SettingsButton';
import { NewProjectSheet } from './NewProjectSheet';
import { MagicMirrorSheet } from '../MagicMirror';

const INSTALL_HINT_KEY = 'rf-install-hint';
const TAB_KEY = 'rf-home-tab';

// Only Reelly? Experimental has one (see src/experimental).
const { HomeButton: ExperimentalButton, Newsroom } = experimental;

type Tab = 'projects' | 'clips' | 'sounds' | 'images' | 'gifs';
const TABS: Tab[] = ['projects', 'clips', 'sounds', 'images', 'gifs'];
const ASSET_TABS: Partial<Record<Tab, LibraryAssetKind>> = { clips: 'video', sounds: 'audio', images: 'image', gifs: 'gif' };

/** Restores the Home tab for the browser session, falling back when storage is blocked. */
function initialTab(): Tab {
  try {
    const saved = sessionStorage.getItem(TAB_KEY) as Tab | null;
    return saved && TABS.includes(saved) ? saved : 'projects';
  } catch {
    return 'projects';
  }
}

/**
 * Loads projects/storage notices and switches between project and clip-library
 * views. New projects can combine library and device assets.
 */
export function Home() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [storage, setStorage] = useState<{ usage: number; quota: number } | null>(null);
  const [folders, setFolders] = useState<ClipFolder[]>([]);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [projectFolder, setProjectFolder] = useState('all');
  // 'recover': the sheet opens straight into the Android folder recovery.
  const [backupOpen, setBackupOpen] = useState<boolean | 'recover'>(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [makeupOpen, setMakeupOpen] = useState(false);
  const [remind, setRemind] = useState(false);
  const [recovery, setRecovery] = useState<LibrarySyncProgress | null>(null);
  const [recoveryPermission, setRecoveryPermission] = useState(false);
  const [recoveryWarning, setRecoveryWarning] = useState(false);
  const [recoverySkipped, setRecoverySkipped] = useState(0);
  const [allowingRecovery, setAllowingRecovery] = useState(false);
  // Bumped when a durable recovery merge may have changed clips/folders already mounted.
  const [restores, setRestores] = useState(0);
  const movedBackup = useSyncExternalStore(subscribeLegacyMove, pendingLegacyMove, () => null);
  const warningPreference = useSyncExternalStore(
    subscribeAppWarnings,
    readAppWarningPreference,
    readAppWarningPreference,
  );

  // A backup sent from ReelForge's old address opens the restore preview, unless a backup sheet is already taking it.
  useEffect(() => {
    if (movedBackup && pendingLegacyMove() && !hasLegacyMoveConsumer()) setBackupOpen(true);
  }, [movedBackup]);

  /** Persists a tab choice only for this browser session and updates the rendered pane. */
  const pickTab = (t: Tab) => {
    setTab(t);
    refresh();
    try {
      sessionStorage.setItem(TAB_KEY, t);
    } catch {
      /* ignore */
    }
  };

  /** Reloads the independent IndexedDB project list and device storage estimate. */
  const refresh = () => {
    void drainEditorSaveQueue().then(() => Promise.all([listProjects(), listFolders('project')]))
      .then(([nextProjects, nextFolders]) => {
        setProjects(nextProjects);
        setFolders(nextFolders);
        setProjectFolder((current) =>
          current === 'all' || current === 'unfiled' || nextFolders.some((folder) => folder.id === current) ? current : 'all',
        );
      })
      .catch((e) => {
        console.error(e);
        setProjects([]);
        setFolders([]);
        toast('Could not read the project library', 'error');
      });
    void storageInfo().then((s) => setStorage(s.quota ? s : null));
  };

  useEffect(() => {
    const error = (event: Event) => {
      const detail = (event as CustomEvent<string | null>).detail;
      setRecoveryWarning(!!detail);
      if (!detail) setRecoverySkipped(0);
    };
    window.addEventListener(LIBRARY_SYNC_ERROR_EVENT, error);
    return () => window.removeEventListener(LIBRARY_SYNC_ERROR_EVENT, error);
  }, []);

  useEffect(() => {
    const progress = (event: Event) => setRecovery((event as CustomEvent<LibrarySyncProgress | null>).detail);
    window.addEventListener(LIBRARY_SYNC_PROGRESS_EVENT, progress);
    return () => window.removeEventListener(LIBRARY_SYNC_PROGRESS_EVENT, progress);
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        refresh();
        setRestores((n) => n + 1);
      }, 80);
    };
    window.addEventListener(LIBRARY_CHANGED_EVENT, changed);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(LIBRARY_CHANGED_EVENT, changed);
    };
  }, []);

  useEffect(() => {
    let live = true;
    refresh();
    void syncNativeLibrary({ onProgress: (progress) => live && setRecovery(progress) })
      .then((result) => {
        if (!live) return;
        setRecoveryPermission(!!result.permissionRequired);
        setRecoveryWarning(!!result.warning);
        setRecoverySkipped(result.skipped ?? 0);
        if (result.restored === 0) return;
        toast(`Recovered ${result.restored} projects or assets from Documents/ReelForge.`, 'success');
        refresh();
        setRestores((n) => n + 1);
      })
      .catch((error) => {
        console.error('Could not synchronize the Reelly? recovery library', error);
        if (live) setRecoveryWarning(true);
      })
      .finally(() => live && setRecovery(null));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    let backedUp = false;
    const stop = subscribeBackupChanges(() => {
      backedUp = true;
      answerReminder();
      if (live) setRemind(false);
    });
    void reminderForThisLaunch().then((r) => live && !backedUp && setRemind(r));
    return () => {
      live = false;
      stop();
    };
  }, []);

  const allowRecovery = async () => {
    setAllowingRecovery(true);
    try {
      if (!(await requestNativeDocumentsPermission())) {
        toast('Your phone is still blocking access to the extra safety copy. Turn it on in Android settings, then try again.', 'error');
        return;
      }
      setRecoveryPermission(false);
      const result = await syncNativeLibrary({ onProgress: setRecovery });
      setRecoveryPermission(!!result.permissionRequired);
      setRecoveryWarning(!!result.warning);
      setRecoverySkipped(result.skipped ?? 0);
      if (result.restored > 0) {
        toast(`Recovered ${result.restored} projects or assets from Documents/ReelForge.`, 'success');
        refresh();
        setRestores((n) => n + 1);
      }
    } catch (error) {
      console.error('Could not enable the Reelly? recovery library', error);
      toast('Reelly? could not make the extra safety copy in Documents. Check Documents access, then try again.', 'error');
    } finally {
      setRecovery(null);
      setAllowingRecovery(false);
    }
  };

  /** Records reminder acknowledgement and removes it from the current Home render. */
  const answerBackupReminder = () => {
    answerReminder();
    setRemind(false);
  };

  const addProjectFolder = async () => {
    try {
      const created = await createLibraryFolder('project', folders);
      if (!created) return;
      setFolders((current) => [...current.filter((folder) => folder.id !== created.id), created].sort((a, b) => a.name.localeCompare(b.name)));
      setProjectFolder(created.id);
      toast(`Created ${created.name}`, 'success');
    } catch (error) {
      console.error(error);
      toast('Could not create the folder. Please try again.', 'error');
    }
  };

  const projectFolderMenu = async (folder: ClipFolder) => {
    try {
      const changed = await manageLibraryFolder(folder);
      if (!changed) return;
      refresh();
      if (changed === 'deleted') setProjectFolder('all');
    } catch (error) {
      console.error(error);
      toast('Could not update the folder. Please try again.', 'error');
    }
  };

  const visibleProjects =
    projects?.filter((project) => {
      const id = project.folderId ?? null;
      return projectFolder === 'all' || (projectFolder === 'unfiled' ? !id : id === projectFolder);
    }) ?? [];
  const projectCounts = new Map<string, number>();
  projectCounts.set('all', projects?.length ?? 0);
  for (const project of projects ?? []) {
    const id = project.folderId ?? 'unfiled';
    projectCounts.set(id, (projectCounts.get(id) ?? 0) + 1);
  }
  const assetKind = ASSET_TABS[tab];
  const recoveryNotice = recoveryPermission || recoveryWarning;
  const videoNotice = !canEncodeVideo();
  const showRecoveryNotice = warningPreference !== 'hide' && recoveryNotice;
  const showVideoNotice =
    warningPreference !== 'hide' && videoNotice && (warningPreference !== 'ask' || !recoveryNotice);

  return (
    <main className="home">
      <header className="home-head">
        <h1 className="brand">
          <Clapperboard size={26} aria-hidden />
          Reelly?
        </h1>
        <div className="head-actions">
          {ExperimentalButton && <ExperimentalButton />}
          <SettingsButton
            onRestored={() => {
              refresh();
              setRestores((n) => n + 1);
            }}
            onBackedUp={answerBackupReminder}
          />
        </div>
      </header>

      <UpdateNotice />
      {recovery && (
        <div className="notice" role="status">
          <RefreshCw size={20} aria-hidden />
          <div className="body">
            <b>{recovery.label}</b>
            <Progress value={recovery.progress} label={recovery.label} />
          </div>
        </div>
      )}
      {showRecoveryNotice && (
        <div className="notice" role="note">
          <ShieldCheck size={20} aria-hidden />
          <div className="body">
            {recoverySkipped > 0 ? (
              <>
                <b>Your projects on this device are still available</b>
                <p>{recoverySkipped} {recoverySkipped === 1 ? 'item in the extra safety copy could not be opened' : 'items in the extra safety copy could not be opened'}. The other saved items are safe. You can use the backup tools to save a new copy.</p>
                <button className="secondary-btn" onClick={() => setBackupOpen(true)}>Open backup tools</button>
              </>
            ) : recoveryPermission && recoveryWarning ? (
              <>
                <b>You can still edit on this device</b>
                <p>Your projects on this device are still available. Reelly? cannot open the extra safety copy in Documents/ReelForge right now. Allow access or use the backup tools to bring those saved files back.</p>
                <div className="notice-actions">
                  <button className="secondary-btn" onClick={() => setBackupOpen('recover')}>Find saved projects</button>
                  <button className="text-btn" onClick={() => setBackupOpen(true)}>Open backup tools</button>
                </div>
              </>
            ) : recoveryPermission ? (
              <>
                <b>You can still edit while you decide</b>
                <p>Your current projects are still available on this device. Reelly? can make an extra safety copy in Documents if you allow it. That copy can help if the app is removed or changed.</p>
                <button className="secondary-btn" disabled={allowingRecovery} onClick={() => void allowRecovery()}>
                  {allowingRecovery ? 'Opening permission…' : 'Allow an extra copy'}
                </button>
              </>
            ) : (
              <>
                <b>You can keep editing</b>
                <p>Your current projects are still available on this device. Reelly? could not update the extra safety copy in Documents. You can keep editing and use the backup tools to save a copy yourself.</p>
                <button className="secondary-btn" onClick={() => setBackupOpen(true)}>Open backup tools</button>
              </>
            )}
            {warningPreference === 'ask' && <AppWarningChoice />}
          </div>
        </div>
      )}
      {remind && (
        <BackupReminder
          onOpen={() => {
            setBackupOpen(true);
            answerBackupReminder();
          }}
          onDismiss={answerBackupReminder}
        />
      )}
      <InstallNotice />
      {showVideoNotice && (
        <div className="notice" role="note">
          <Info size={20} aria-hidden />
          <div className="body">
            <b>Editing still works here</b>
            <p>Your projects and editing tools still work. This browser cannot turn a finished edit into a video yet. Update your phone, or open Reelly? in Chrome on Android or Safari on iPhone, when you are ready to export.</p>
            {warningPreference === 'ask' && <AppWarningChoice />}
          </div>
        </div>
      )}

      <div className="home-actions">
        <button className="new-project" onClick={() => setNewProjectOpen(true)}>
          <Plus size={28} aria-hidden />
          <span>
            <b>New project</b>
            <small>From your library or device</small>
          </span>
        </button>
        <button className="new-project alt" onClick={openStudio}>
          <Scissors size={26} aria-hidden />
          <span>
            <b>AssetAndy</b>
            <small>{ExperimentalButton ? 'Find and clip assets' : 'Save full screen recordings'}</small>
          </span>
        </button>
        <button className="new-project alt wide" onClick={openCloud}>
          <Cloud size={26} aria-hidden />
          <span>
            <b>Cloud files</b>
            <small>Browse and download from your storage</small>
          </span>
        </button>
        <button className="new-project alt wide" onClick={() => setMakeupOpen(true)}>
          <Sparkles size={26} aria-hidden />
          <span>
            <b>MagicMirror</b>
            <small>Save makeup looks for recording and editing</small>
          </span>
        </button>
        {Newsroom && <Newsroom.HomeButton />}
      </div>
      {newProjectOpen && <NewProjectSheet onClose={() => setNewProjectOpen(false)} />}
      {makeupOpen && <MagicMirrorSheet onClose={() => setMakeupOpen(false)} />}

      <div className="home-tabs">
        <Segmented
          label="Show"
          value={tab}
          onChange={pickTab}
          options={[
            { value: 'projects', label: 'Projects' },
            { value: 'clips', label: 'Clips' },
            { value: 'sounds', label: 'Sounds' },
            { value: 'images', label: 'Images' },
            { value: 'gifs', label: 'GIFs' },
          ]}
        />
      </div>

      {assetKind && <ClipsLibrary key={tab} kind={assetKind} refreshVersion={restores} />}

      {tab === 'projects' && projects && (
        <>
          <FolderOverview
            folders={folders}
            selected={projectFolder}
            counts={projectCounts}
            onSelect={setProjectFolder}
            onCreate={() => void addProjectFolder()}
            onMenu={(folder) => void projectFolderMenu(folder)}
          />
          {visibleProjects.length > 0 ? (
            <>
              <h2>{projectFolder === 'all' ? 'Projects' : projectFolder === 'unfiled' ? 'Projects without a folder' : folders.find((folder) => folder.id === projectFolder)?.name}</h2>
              <ul className="projects" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {visibleProjects.map((project) => (
                  <ProjectRow key={project.id} project={project} all={projects} folders={folders} onChanged={refresh} />
                ))}
              </ul>
            </>
          ) : (
            <div className="empty">
              <Film size={32} aria-hidden />
              <b>{projects.length === 0 ? 'No projects yet' : 'No projects in this folder'}</b>
              <span>
                {projects.length === 0
                  ? 'Tap New project to pick clips from your phone, or the camera button to film something new. Everything is saved on this device as you edit.'
                  : 'Move a project here from its options, or choose All to see the rest of your projects.'}
              </span>
              {projects.length === 0 && isCurrentMovedWebOrigin() && (
                <button className="text-btn accent" onClick={() => openLegacyMovePage() || setBackupOpen(true)}>Bring back projects from ReelForge</button>
              )}
              {projects.length === 0 && isNativeApp() && (
                <button className="text-btn accent" onClick={() => setBackupOpen('recover')}>Find projects from older versions</button>
              )}
            </div>
          )}
        </>
      )}

      {storage && (
        <div className="storage">
          <span>
            {formatBytes(storage.usage)} used of {formatBytes(storage.quota)} available on this device
          </span>
          <Progress value={storage.usage / storage.quota} label="Storage used" />
          <span>Projects and library assets stay on this device unless you choose to share or upload them.</span>
        </div>
      )}

      {backupOpen && (
        <BackupSheet
          recoverOnOpen={backupOpen === 'recover'}
          onClose={() => setBackupOpen(false)}
          onRestored={() => {
            refresh();
            setRestores((n) => n + 1);
          }}
          onBackedUp={answerBackupReminder}
        />
      )}

      <div className="home-dock">
        <button className="dock-camera" onClick={openCamera} aria-label="Record with the camera" title="Record with the camera">
          <Video size={30} aria-hidden />
        </button>
      </div>
    </main>
  );
}

// ---------------------------------------------------------------------------

/** Presents the service-worker's downloaded update and the Stable Android feed. */
function UpdateNotice() {
  const needRefresh = useApp((s) => s.needRefresh);
  const updateSW = useApp((s) => s.updateSW);
  const androidUpdate = useApp((s) => s.androidUpdate);
  if (needRefresh && updateSW) {
    return (
      <div className="notice" role="status">
        <RefreshCw size={20} aria-hidden />
        <div className="body">
          <b>Update ready</b>
          <p>A new version of Reelly? has been downloaded.</p>
          <button className="secondary-btn" onClick={() => void updateSW(true)}>
            Restart to update
          </button>
        </div>
      </div>
    );
  }
  return <AndroidUpdateNotice update={androidUpdate} />;
}

/** Renders a validated Stable Android release when it is newer than the installed package. */
export function AndroidUpdateNotice({ update }: { update: AndroidUpdateState }) {
  const release = update.latestRelease;
  const installed = update.installedVersionCode;
  if (!update.supported || !release || installed === null || !isAndroidReleaseNewer(release, installed)) return null;
  const download = () => {
    void openAndroidReleaseDownload(release).catch((error: unknown) => {
      console.error('Could not open Android release download', error);
      toast('Could not open the update download. Try again from Settings.', 'error');
    });
  };
  return (
    <div className="notice" role="status">
      <Download size={20} aria-hidden />
      <div className="body">
        <b>Android update available</b>
        <p>Version {release.versionName} is ready. You're using {update.installedVersionName}. Download it, then tap Install.</p>
        <button className="secondary-btn" onClick={download} disabled={update.downloading} aria-busy={update.downloading}>
          {update.downloading ? 'Downloading update…' : 'Download update'}
        </button>
      </div>
    </div>
  );
}

/** Explains the post-update backup reminder and exposes open/dismiss actions. */
function BackupReminder({ onOpen, onDismiss }: { onOpen: () => void; onDismiss: () => void }) {
  return (
    <div className="notice" role="status">
      <ShieldCheck size={20} aria-hidden />
      <div className="body">
        <b>Reelly? was updated</b>
        <p>Your projects are all still here. A backup keeps them safe if you ever uninstall the app or switch phones.</p>
        <button className="secondary-btn" onClick={onOpen}>
          Back up now
        </button>
      </div>
      <button className="icon-btn" style={{ margin: '-10px -10px 0 0' }} aria-label="Dismiss" onClick={onDismiss}>
        <X size={18} />
      </button>
    </div>
  );
}

/** Shows platform-specific installation guidance and consumes a captured PWA prompt. */
function InstallNotice() {
  const installEvent = useApp((s) => s.installEvent);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(INSTALL_HINT_KEY) === '1';
    } catch {
      return false;
    }
  });
  if (dismissed || isStandalone() || isNativeApp() || (!installEvent && !isIOS && !isAndroid)) return null;

  /** Persists the user's install-hint dismissal without making storage failures fatal. */
  const dismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(INSTALL_HINT_KEY, '1');
    } catch {
      /* ignore */
    }
  };

  /** Runs the retained browser install prompt in the tap and clears it after settlement. */
  const install = () => {
    const ev = useApp.getState().installEvent;
    if (!ev) return;
    // prompt() must run inside the tap.
    void ev
      .prompt()
      .then(() => ev.userChoice)
      .then((c) => {
        useApp.setState({ installEvent: null });
        if (c.outcome === 'accepted') toast('Reelly? is being added to your home screen', 'success');
      })
      .catch(() => useApp.setState({ installEvent: null }));
  };

  return (
    <div className="notice" role="note">
      <Smartphone size={20} aria-hidden />
      <div className="body">
        <b>Put Reelly? on your home screen</b>
        {installEvent ? (
          <>
            <p>It opens full screen like a regular app and works offline.</p>
            <button className="secondary-btn" onClick={install}>
              Install app
            </button>
          </>
        ) : isIOS ? (
          <p>In Safari, tap the Share button, then Add to Home Screen. It opens full screen and works offline.</p>
        ) : (
          <p>Open your browser's menu (⋮) and tap Install app or Add to Home screen.</p>
        )}
      </div>
      <button className="icon-btn" style={{ margin: '-10px -10px 0 0' }} aria-label="Dismiss" onClick={dismiss}>
        <X size={18} />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------

/** Project open row plus folder, rename, duplicate, and destructive menu operations. */
function ProjectRow({ project: p, all, folders, onChanged }: { project: Project; all: Project[]; folders: ClipFolder[]; onChanged: () => void }) {
  const dur = projectDuration(p);
  const meta = `${dur > 0 ? formatDuration(dur) : 'Empty'} · edited ${ago(p.updatedAt)}`;
  const folderName = folders.find((folder) => folder.id === p.folderId)?.name;

  /** Resolves the project menu, then persists its storage operation and refreshes Home. */
  const menu = async () => {
    const choice = await menuDialog({
      title: p.name,
      items: [
        { id: 'move', label: 'Move to folder', icon: <FolderInput size={20} /> },
        { id: 'rename', label: 'Rename', icon: <Pencil size={20} />, keyboard: true },
        { id: 'duplicate', label: 'Duplicate', icon: <Copy size={20} /> },
        { id: 'delete', label: 'Delete', icon: <Trash size={20} />, danger: true },
      ],
    });
    try {
      if (choice === 'move') {
        const next = await chooseLibraryFolder({ title: `Move "${p.name}"`, currentId: p.folderId, scope: 'project', folders });
        if (!next) return;
        if (next.folderId === (p.folderId ?? null)) return;
        await flushProjectSaveChecked(p.id);
        const current = await getProjectSnapshot(p.id);
        if (!current) throw new Error('Project no longer exists');
        await saveProjectIfVersion({ ...current.project, folderId: next.folderId, updatedAt: Date.now() }, current.version);
        onChanged();
        toast(next.folderId ? `Moved to ${next.folders.find((folder) => folder.id === next.folderId)?.name ?? 'folder'}` : 'Removed from folder');
      } else if (choice === 'rename') {
        const name = (await promptDialog({ title: 'Rename project', value: p.name, confirm: 'Rename' }))?.trim();
        if (!name || name === p.name) return;
        await flushProjectSaveChecked(p.id);
        const current = await getProjectSnapshot(p.id);
        if (!current) throw new Error('Project no longer exists');
        await saveProjectIfVersion({ ...current.project, name, updatedAt: Date.now() }, current.version);
        onChanged();
      } else if (choice === 'duplicate') {
        const now = Date.now();
        const copy: Project = { ...structuredClone(p), id: uid('p_'), name: uniqueName(`${p.name} copy`, all), createdAt: now, updatedAt: now };
        await saveProject(copy);
        onChanged();
        toast('Project duplicated', 'success');
      } else if (choice === 'delete') {
        const ok = await confirmDialog({
          title: 'Delete project?',
          message: `"${p.name}" and any clips only it uses will be removed from this device. This can't be undone.`,
          confirm: 'Delete',
          danger: true,
        });
        if (!ok) return;
        await drainEditorSaveQueue();
        await deleteProject(p.id);
        onChanged();
        toast('Project deleted');
      }
    } catch (e) {
      console.error(e);
      toast('Something went wrong. Please try again.', 'error');
    }
  };

  return (
    <li className="project-row">
      <button className="project-open" onClick={() => openProject(p.id)}>
        <Cover project={p} />
        <span className="meta">
          <b>{p.name || 'Untitled'}</b>
          <small>{meta}</small>
          {folderName && <small>{folderName}</small>}
        </span>
      </button>
      <button className="icon-btn" aria-label={`More options for ${p.name}`} onClick={() => void menu()}>
        <EllipsisVertical size={22} />
      </button>
    </li>
  );
}

const COVER_W = 112;
const COVER_H = 144;

/**
 * Draws the project's first main item into a fixed cover canvas. Thumbnail events
 * cause a redraw without retaining an object URL, and the effect is detached when
 * the first media ID changes or the row unmounts.
 */
function Cover({ project }: { project: Project }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  const first = project.main[0];

  useEffect(() => {
    if (!first) return;
    /** Paints a color clip or the nearest generated thumbnail and reports readiness. */
    const draw = (): boolean => {
      const c = ref.current;
      const ctx = c?.getContext('2d');
      if (!c || !ctx) return false;
      if (first.type === 'color') {
        ctx.fillStyle = first.color;
        ctx.fillRect(0, 0, COVER_W, COVER_H);
        return true;
      }
      const strip = getThumbStrip(first.mediaId);
      if (!strip?.images.length) return false;
      const at = first.type === 'video' ? first.in : 0;
      const img = strip.images[Math.min(strip.images.length - 1, Math.max(0, Math.floor(at / strip.interval)))] ?? strip.images.find(Boolean);
      if (!img) return false;
      const s = Math.max(COVER_W / img.width, COVER_H / img.height);
      const w = img.width * s;
      const h = img.height * s;
      ctx.drawImage(img, (COVER_W - w) / 2, (COVER_H - h) / 2, w, h);
      return true;
    };
    if (draw()) {
      setReady(true);
      return;
    }
    if (first.type === 'color') return;
    const id = first.mediaId;
    /** Redraws and reveals the cover when this row's thumbnail media becomes ready. */
    const onUpdate = (e: Event) => {
      if ((e as CustomEvent<string>).detail === id && draw()) setReady(true);
    };
    mediaEvents.addEventListener('update', onUpdate);
    void ensureThumbs(id);
    return () => mediaEvents.removeEventListener('update', onUpdate);
  }, [first]);

  return (
    <span className="cover" aria-hidden>
      <canvas ref={ref} width={COVER_W} height={COVER_H} style={ready ? undefined : { display: 'none' }} />
      {!ready && <Film size={22} />}
    </span>
  );
}

// ---------------------------------------------------------------------------

/** Avoids colliding saved project names by adding the first available numeric suffix. */
function uniqueName(base: string, projects: Project[]): string {
  const names = new Set(projects.map((p) => p.name));
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base} ${i}`)) return `${base} ${i}`;
}
