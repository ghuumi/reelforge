/**
 * Scoped folder selection and management for projects and each local library asset type.
 */
import { EllipsisVertical, FolderInput, FolderPlus, Pencil, Trash, X } from 'lucide-react';
import type { ClipFolder, FolderScope } from '../../types';
import { uniqueName } from '../../lib/editor/clip';
import { deleteFolder, listFolders, putFolder } from '../../lib/db';
import { uid } from '../../lib/shared/util';
import { toast } from '../../state/editor/store';
import { confirmDialog, menuDialog, promptDialog } from '../shared/dialog';

export interface FolderChoice {
  folderId: string | null;
  folders: ClipFolder[];
}

/** Creates a uniquely named folder and persists it before returning the new record. */
export async function createLibraryFolder(scope: FolderScope, folders: ClipFolder[]): Promise<ClipFolder | null> {
  const available = folders.filter((folder) => folder.scope === scope);
  const name = (await promptDialog({ title: 'New folder', placeholder: 'Folder name', confirm: 'Create' }))?.trim();
  if (!name) return null;
  const folder: ClipFolder = {
    id: uid('f_'),
    name: uniqueName(
      name,
      available.map((item) => item.name),
    ),
    createdAt: Date.now(),
    scope,
  };
  await putFolder(folder);
  return folder;
}

/** Selects an existing folder, no folder, or a newly created folder. */
export async function chooseLibraryFolder({
  title,
  currentId,
  scope,
  folders,
}: {
  title: string;
  currentId: string | null | undefined;
  scope: FolderScope;
  folders?: ClipFolder[];
}): Promise<FolderChoice | null> {
  const available = (folders ?? (await listFolders(scope))).filter((folder) => folder.scope === scope);
  const choice = await menuDialog({
    title,
    items: [
      { id: '__none', label: 'No folder', icon: <X size={20} />, checked: currentId == null },
      ...available.map((folder) => ({
        id: folder.id,
        label: folder.name,
        icon: <FolderInput size={20} />,
        checked: currentId === folder.id,
      })),
      { id: '__new', label: 'New folder…', icon: <FolderPlus size={20} />, keyboard: true },
    ],
  });
  if (!choice) return null;
  if (choice === '__none') return { folderId: null, folders: available };
  if (choice !== '__new') return { folderId: available.some((folder) => folder.id === choice) ? choice : null, folders: available };
  const created = await createLibraryFolder(scope, available);
  if (!created) return null;
  return { folderId: created.id, folders: [...available, created].sort((a, b) => a.name.localeCompare(b.name)) };
}

/** Renames or deletes one asset-scoped folder, leaving its contents unfiled on deletion. */
export async function manageLibraryFolder(folder: ClipFolder): Promise<'renamed' | 'deleted' | null> {
  const choice = await menuDialog({
    title: folder.name,
    items: [
      { id: 'rename', label: 'Rename folder', icon: <Pencil size={20} />, keyboard: true },
      { id: 'delete', label: 'Delete folder', icon: <Trash size={20} />, danger: true },
    ],
  });
  if (choice === 'rename') {
    const name = (await promptDialog({ title: 'Rename folder', value: folder.name, confirm: 'Rename' }))?.trim();
    if (!name || name === folder.name) return null;
    const peers = (await listFolders(folder.scope)).filter((item) => item.id !== folder.id);
    await putFolder({ ...folder, name: uniqueName(name, peers.map((item) => item.name)) });
    toast('Folder renamed', 'success');
    return 'renamed';
  }
  if (choice === 'delete') {
    const ok = await confirmDialog({
      title: 'Delete folder?',
      message: `The items in "${folder.name}" stay in your library, without a folder.`,
      confirm: 'Delete',
      danger: true,
    });
    if (!ok) return null;
    await deleteFolder(folder.id);
    toast('Folder deleted');
    return 'deleted';
  }
  return null;
}

/** Phone-friendly folder overview shared by Projects, Clips, GIFs, Images and Sounds. */
export function FolderOverview({
  folders,
  selected,
  counts,
  onSelect,
  onCreate,
  onMenu,
}: {
  folders: ClipFolder[];
  selected: string;
  counts?: Map<string, number>;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onMenu: (folder: ClipFolder) => void;
}) {
  const count = (id: string) => counts?.get(id) ?? 0;
  const choice = (id: string, label: string) => (
    <button key={id} className="chip folder-choice" aria-pressed={selected === id} onClick={() => onSelect(id)}>
      <span>{label}</span>
      {counts && <small>{count(id)}</small>}
    </button>
  );
  return (
    <div className="chips folder-overview" role="group" aria-label="Folder overview">
      {choice('all', 'All')}
      {choice('unfiled', 'No folder')}
      {folders.map((folder) => (
        <button
          key={folder.id}
          className="chip folder-choice"
          aria-pressed={selected === folder.id}
          onClick={() => (selected === folder.id ? onMenu(folder) : onSelect(folder.id))}
          onContextMenu={(event) => {
            event.preventDefault();
            onMenu(folder);
          }}
        >
          <span>{folder.name}</span>
          {counts && <small>{count(folder.id)}</small>}
          {selected === folder.id && <EllipsisVertical size={14} aria-label="Folder options" />}
        </button>
      ))}
      <button className="chip folder-new" aria-label="New folder" onClick={onCreate}>
        <FolderPlus size={16} aria-hidden />
        Folder
      </button>
    </div>
  );
}
