import type { ClipFolder, FolderScope, Project, ClipMeta } from '../../types';

export const FOLDER_SCOPES: readonly FolderScope[] = ['project', 'video', 'audio', 'gif', 'image'];

export function isFolderScope(value: unknown): value is FolderScope {
  return typeof value === 'string' && FOLDER_SCOPES.some((scope) => scope === value);
}

type FolderedProject = Pick<Project, 'folderId'>;
type FolderedClip = Pick<ClipMeta, 'folderId' | 'kind'>;

export interface ScopedFolders<P extends FolderedProject, C extends FolderedClip> {
  folders: ClipFolder[];
  projects: P[];
  clips: C[];
  sourceFolderIds: Map<string, string>;
}

function generatedId(sourceId: string, scope: FolderScope, occupied: Set<string>): string {
  for (let index = 0; ; index++) {
    const suffix = `~${scope}${index ? `-${index}` : ''}`;
    const candidate = `${sourceId.slice(0, 200 - suffix.length)}${suffix}`;
    if (!occupied.has(candidate)) {
      occupied.add(candidate);
      return candidate;
    }
  }
}

/**
 * Gives old global folders the smallest set of independent scopes that preserves their
 * references. When restoring beside newer data, same-name folders in the requested scope
 * are reused so a second copy is not created.
 */
export function normalizeFolderScopes<P extends FolderedProject, C extends FolderedClip>(
  folders: ClipFolder[],
  projects: P[],
  clips: C[],
  existingFolders: ClipFolder[] = [],
): ScopedFolders<P, C> {
  const references = new Map<string, Set<FolderScope>>();
  const note = (id: string | null | undefined, scope: FolderScope) => {
    if (!id) return;
    const scopes = references.get(id) ?? new Set<FolderScope>();
    scopes.add(scope);
    references.set(id, scopes);
  };
  for (const project of projects) note(project.folderId, 'project');
  for (const clip of clips) note(clip.folderId, clip.kind);

  const existingById = new Map(existingFolders.map((folder) => [folder.id, folder]));
  const existingByName = new Map(existingFolders.map((folder) => [`${folder.scope}\0${folder.name}`, folder]));
  const occupied = new Set(existingFolders.map((folder) => folder.id));
  const mappings = new Map<string, Partial<Record<FolderScope, string>>>();
  const sourceFolderIds = new Map<string, string>();
  const scoped: ClipFolder[] = [];

  for (const folder of folders) {
    const explicit = isFolderScope(folder.scope) ? folder.scope : null;
    const used = references.get(folder.id);
    const scopes: FolderScope[] = explicit
      ? [explicit]
      : used
        ? FOLDER_SCOPES.filter((scope) => used.has(scope))
        : ['project'];

    scopes.forEach((scope, index) => {
      const map = mappings.get(folder.id) ?? {};
      const preferred = index === 0 ? folder.id : null;
      const byId = preferred ? existingById.get(preferred) : undefined;
      const byName = existingByName.get(`${scope}\0${folder.name}`);
      let id: string;
      if (preferred && (byId?.scope === scope || (byId && !isFolderScope(byId.scope)))) {
        id = preferred;
      } else if (byName) {
        id = byName.id;
      } else if (preferred && !occupied.has(preferred)) {
        id = preferred;
      } else {
        id = generatedId(folder.id, scope, occupied);
      }
      occupied.add(id);
      map[scope] = id;
      mappings.set(folder.id, map);
      if (!scoped.some((item) => item.id === id)) {
        scoped.push({ ...folder, id, scope });
        sourceFolderIds.set(id, folder.id);
      }
    });
  }

  const remap = (folderId: string | null | undefined, scope: FolderScope) =>
    folderId == null ? folderId : mappings.get(folderId)?.[scope] ?? null;
  const nextProjects = projects.map((project) => {
    const folderId = remap(project.folderId, 'project');
    return folderId === project.folderId ? project : { ...project, folderId };
  });
  const nextClips = clips.map((clip) => {
    const folderId = remap(clip.folderId, clip.kind);
    return folderId === clip.folderId ? clip : { ...clip, folderId };
  });
  return { folders: scoped, projects: nextProjects as P[], clips: nextClips as C[], sourceFolderIds };
}
