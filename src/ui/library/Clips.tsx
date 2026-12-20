/**
 * Clip-library screen and viewer. Metadata is filtered in React while media blobs
 * are loaded only for preview/share actions; changes to folders or records trigger
 * a full lightweight list refresh.
 */
import { Clapperboard, Download, EllipsisVertical, Film, FolderInput, Image as ImageIcon, Music, Pencil, Play, Search, Share2, Trash } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { ClipFolder, ClipMeta, LibraryAssetKind } from '../../types';
import { hasBackgroundRemoval } from '../../lib/effects/background';
import { filterClips } from '../../lib/editor/clip';
import { deleteClip, getClip, listClips, listFolders, requestPersistence, saveProject, updateClipMeta } from '../../lib/db';
import { newProject } from '../../lib/editor/defaults';
import { shareFile } from '../../lib/platform/device';
import { clipFile } from '../../lib/library/library';
import { openProject } from '../../lib/navigation/route';
import { downloadBlob, formatBytes, formatDuration } from '../../lib/shared/util';
import { toast } from '../../state/editor/store';
import { setPendingImport } from '../editor/actions';
import { Sheet } from '../shared/common';
import { confirmDialog, menuDialog, promptDialog } from '../shared/dialog';
import { chooseLibraryFolder, createLibraryFolder, FolderOverview, manageLibraryFolder } from './folders';

const LIBRARY_LABELS: Record<LibraryAssetKind, { plural: string; singular: string; search: string }> = {
  video: { plural: 'clips', singular: 'clip', search: 'clips' },
  audio: { plural: 'sounds', singular: 'sound', search: 'sounds' },
  gif: { plural: 'GIFs', singular: 'GIF', search: 'GIFs' },
  image: { plural: 'images', singular: 'image', search: 'images' },
};

interface Row {
  meta: ClipMeta;
  poster: Blob | null;
}

/** Shares a stored clip file natively, falling back to a browser download. */
async function shareClip(id: string) {
  const file = await clipFile(id);
  if (!file) return;
  try {
    const r = await shareFile(file, file.name);
    if (r === 'unsupported') downloadBlob(file, file.name);
  } catch (e) {
    console.error(e);
    downloadBlob(file, file.name);
  }
}

/** Downloads a stored clip without altering its library metadata. */
async function saveClipToDevice(id: string) {
  const file = await clipFile(id);
  if (file) downloadBlob(file, file.name);
}

/** One typed library tab with asset-scoped folders, search and reusable-asset actions. */
export function ClipsLibrary({ kind, refreshVersion = 0 }: { kind: LibraryAssetKind; refreshVersion?: number }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [folders, setFolders] = useState<ClipFolder[]>([]);
  const [folder, setFolder] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [playing, setPlaying] = useState<ClipMeta | null>(null);
  const labels = LIBRARY_LABELS[kind];

  /** Reloads clip/folder metadata and recovers by showing an empty list on failure. */
  const refresh = () => {
    void Promise.all([listClips(), listFolders(kind)])
      .then(([r, f]) => {
        setRows(r);
        setFolders(f);
        setFolder((cur) => (cur === 'all' || cur === 'unfiled' || f.some((x) => x.id === cur) ? cur : 'all'));
      })
      .catch((e) => {
        console.error(e);
        setRows([]);
        toast('Could not read library assets', 'error');
      });
  };
  useEffect(refresh, [refreshVersion, kind]);

  const allOfKind = useMemo(() => rows?.filter((row) => row.meta.kind === kind) ?? [], [rows, kind]);
  const shown = useMemo(() => filterClips(rows?.map((r) => r.meta) ?? [], { folder, kind, query }), [rows, folder, kind, query]);
  const posters = useMemo(() => new Map(rows?.map((r) => [r.meta.id, r.poster]) ?? []), [rows]);
  const counts = useMemo(() => {
    const out = new Map<string, number>([['all', allOfKind.length]]);
    for (const row of allOfKind) {
      const id = row.meta.folderId ?? 'unfiled';
      out.set(id, (out.get(id) ?? 0) + 1);
    }
    return out;
  }, [allOfKind]);
  /** Resolves a metadata folder ID to its current display name, if still present. */
  const folderName = (id: string | null) => folders.find((f) => f.id === id)?.name;

  /** Creates a folder and immediately selects it in the filter chips. */
  const addFolder = async () => {
    try {
      const created = await createLibraryFolder(kind, folders);
      if (!created) return;
      setFolders((current) => [...current.filter((item) => item.id !== created.id), created].sort((a, b) => a.name.localeCompare(b.name)));
      setFolder(created.id);
      toast(`Created ${created.name}`, 'success');
    } catch (error) {
      console.error(error);
      toast('Could not create the folder. Please try again.', 'error');
    }
  };

  /** Renames or deletes this tab's scoped folder and refreshes its list. */
  const folderMenu = async (f: ClipFolder) => {
    try {
      const changed = await manageLibraryFolder(f);
      if (!changed) return;
      if (changed === 'deleted') setFolder('all');
      refresh();
    } catch (error) {
      console.error(error);
      toast('Could not update the folder. Please try again.', 'error');
    }
  };

  /** Lets a clip move to a folder, become unfiled, or create/select a new folder. */
  const moveTo = async (c: ClipMeta) => {
    const choice = await chooseLibraryFolder({ title: `Move "${c.name}"`, currentId: c.folderId, scope: kind, folders });
    if (!choice) return;
    const target = choice.folderId;
    if (target === c.folderId) return;
    await updateClipMeta(c.id, { folderId: target });
    refresh();
    toast(target ? `Moved to ${choice.folders.find((item) => item.id === target)?.name ?? 'folder'}` : 'Removed from folder');
  };

  /** Creates a fresh project and hands this blob/effect metadata to Editor's importer. */
  const useInProject = async (c: ClipMeta) => {
    const file = await clipFile(c.id);
    if (!file) return;
    const folderChoice = await chooseLibraryFolder({ title: 'Add project to folder', currentId: null, scope: 'project' });
    if (!folderChoice) return;
    const p = newProject(c.name);
    p.folderId = folderChoice.folderId;
    try {
      await saveProject(p);
    } catch {
      toast('Could not create the project: device storage may be full', 'error');
      return;
    }
    void requestPersistence();
    setPendingImport(p.id, [file], c.backgroundRemoval);
    openProject(p.id);
  };

  /** Dispatches the selected row action and normalizes user-facing storage failures. */
  const menu = async (c: ClipMeta) => {
    const choice = await menuDialog({
      title: c.name,
      items: [
        { id: 'play', label: c.kind === 'image' ? 'View' : 'Play', icon: <Play size={20} /> },
        { id: 'share', label: 'Share', icon: <Share2 size={20} /> },
        { id: 'save', label: 'Save to device', icon: <Download size={20} /> },
        { id: 'rename', label: 'Rename', icon: <Pencil size={20} />, keyboard: true },
        { id: 'move', label: 'Move to folder', icon: <FolderInput size={20} /> },
        { id: 'project', label: 'Edit in a new project', icon: <Clapperboard size={20} /> },
        { id: 'delete', label: 'Delete', icon: <Trash size={20} />, danger: true },
      ],
    });
    try {
      if (choice === 'play') setPlaying(c);
      else if (choice === 'share') await shareClip(c.id);
      else if (choice === 'save') await saveClipToDevice(c.id);
      else if (choice === 'rename') {
        const name = (await promptDialog({ title: `Rename ${labels.singular}`, value: c.name, confirm: 'Rename' }))?.trim();
        if (!name || name === c.name) return;
        await updateClipMeta(c.id, { name });
        refresh();
      } else if (choice === 'move') await moveTo(c);
      else if (choice === 'project') await useInProject(c);
      else if (choice === 'delete') {
        const ok = await confirmDialog({
          title: `Delete ${labels.singular}?`,
          message: `"${c.name}" will be removed from this device.`,
          confirm: 'Delete',
          danger: true,
        });
        if (!ok) return;
        await deleteClip(c.id);
        refresh();
        toast(`${labels.singular === 'GIF' ? 'GIF' : labels.singular[0].toUpperCase() + labels.singular.slice(1)} deleted`);
      }
    } catch (e) {
      console.error(e);
      toast('Something went wrong. Please try again.', 'error');
    }
  };

  if (!rows) return null;

  return (
    <div className="clips">
      <FolderOverview
        folders={folders}
        selected={folder}
        counts={counts}
        onSelect={setFolder}
        onCreate={() => void addFolder()}
        onMenu={(item) => void folderMenu(item)}
      />

      <label className="clips-search">
        <Search size={18} aria-hidden />
        <input
          className="input"
          type="search"
          placeholder={`Search ${labels.search}`}
          aria-label={`Search ${labels.search}`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>

      {shown.length === 0 ? (
        <div className="empty">
          {kind === 'audio' ? <Music size={32} aria-hidden /> : kind === 'image' ? <ImageIcon size={32} aria-hidden /> : <Film size={32} aria-hidden />}
          <b>{query ? `No ${labels.plural} match your search` : allOfKind.length === 0 ? `No ${labels.plural} yet` : `No ${labels.plural} in this folder`}</b>
          <span>
            {allOfKind.length === 0
              ? 'Open Clip studio to capture an asset from a video, sound, image or GIF file. It will appear in the matching tab here.'
              : 'Choose another folder, or move an item here from its options.'}
          </span>
        </div>
      ) : (
        <ul className="projects" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {shown.map((c) => (
            <li key={c.id} className="project-row">
              <button className="project-open" onClick={() => setPlaying(c)}>
                <Poster blob={posters.get(c.id) ?? null} kind={c.kind} />
                <span className="meta">
                  <b>{c.name}</b>
                  <small>{libraryMeta(c)}</small>
                  {(folder === 'all' && c.folderId && folderName(c.folderId)) || c.source ? (
                    <small>{[folder === 'all' ? folderName(c.folderId) : null, c.source].filter(Boolean).join(' · ')}</small>
                  ) : null}
                  {hasBackgroundRemoval(c.backgroundRemoval) && <small>{c.backgroundRemoval.mode === 'subject' ? 'Automatic cutout' : 'Color cutout'}</small>}
                </span>
              </button>
              <button className="icon-btn" aria-label={`More options for ${c.name}`} onClick={() => void menu(c)}>
                <EllipsisVertical size={22} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {playing && <ClipViewer clip={playing} onClose={() => setPlaying(null)} />}
    </div>
  );
}

/** Owns and revokes the short-lived object URL for a clip-list poster. */
function Poster({ blob, kind }: { blob: Blob | null; kind: LibraryAssetKind }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) return;
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return (
    <span className="cover" aria-hidden>
      {url ? <img src={url} alt="" /> : kind === 'audio' ? <Music size={22} /> : kind === 'image' ? <ImageIcon size={22} /> : <Film size={22} />}
    </span>
  );
}

/**
 * Loads a clip blob only while the viewer is mounted, revokes its URL on close,
 * and chooses native video/audio controls according to metadata.
 */
function ClipViewer({ clip, onClose }: { clip: ClipMeta; onClose: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let u: string | null = null;
    let alive = true;
    void getClip(clip.id).then((rec) => {
      if (!rec || !alive) return;
      u = URL.createObjectURL(rec.blob);
      setUrl(u);
    });
    return () => {
      alive = false;
      if (u) URL.revokeObjectURL(u);
    };
  }, [clip.id]);

  return (
    <Sheet title={clip.name} onClose={onClose} tall closeIcon="x">
      {url &&
        (clip.kind === 'video' ? (
          <video className="clip-player" src={url} controls playsInline autoPlay />
        ) : (
          clip.kind === 'audio' ? <audio className="clip-audio" src={url} controls autoPlay /> : <img className="clip-image" src={url} alt={clip.name} />
        ))}
      <p className="note">
        {libraryMeta(clip)}
        {clip.source && <> · from {clip.source}</>}
        {hasBackgroundRemoval(clip.backgroundRemoval) && <> · Background removal is applied in the editor</>}
      </p>
      <div className="btn-row">
        <button className="primary-btn" onClick={() => void shareClip(clip.id)}>
          <Share2 size={20} aria-hidden />
          Share
        </button>
        <button className="secondary-btn" onClick={() => void saveClipToDevice(clip.id)}>
          <Download size={20} aria-hidden />
          Save
        </button>
      </div>
    </Sheet>
  );
}

function libraryMeta(clip: ClipMeta): string {
  if (clip.kind === 'image') return [`${clip.width}×${clip.height}`, formatBytes(clip.size)].join(' · ');
  const kind = clip.kind === 'audio' ? 'Audio' : clip.kind === 'gif' ? `GIF · ${clip.width}×${clip.height}` : `${clip.width}×${clip.height}`;
  const parts = [formatDuration(clip.duration), kind, formatBytes(clip.size)];
  return parts.join(' · ');
}
