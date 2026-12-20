import { describe, expect, it } from 'vitest';
import { newProject } from '../editor/defaults';
import type { ClipFolder, ClipMeta, Project } from '../../types';
import { normalizeFolderScopes } from './folderScopes';

const folder: ClipFolder = { id: 'shared', name: 'Launch', createdAt: 1 };
const clip = (id: string, kind: ClipMeta['kind']): ClipMeta => ({
  id,
  name: id,
  kind,
  mime: 'application/octet-stream',
  fileName: id,
  size: 1,
  duration: 0,
  width: 0,
  height: 0,
  folderId: folder.id,
  start: 0,
  end: 0,
  createdAt: 1,
});

describe('asset-scoped folders', () => {
  it('splits a legacy folder into independent records for each referenced asset type', () => {
    const project = newProject('Project') as Project;
    project.folderId = folder.id;
    const normalized = normalizeFolderScopes(
      [folder],
      [project],
      [clip('clip', 'video'), clip('picture', 'image')],
    );

    expect(normalized.folders.map((value) => value.scope).sort()).toEqual(['image', 'project', 'video']);
    expect(new Set(normalized.folders.map((value) => value.id)).size).toBe(3);
    expect(normalized.projects[0].folderId).toBe(
      normalized.folders.find((value) => value.scope === 'project')?.id,
    );
    expect(normalized.clips.map((value) => value.folderId)).toEqual([
      normalized.folders.find((value) => value.scope === 'video')?.id,
      normalized.folders.find((value) => value.scope === 'image')?.id,
    ]);
  });

  it('clears references that point at a folder owned by another asset type', () => {
    const project = newProject('Project') as Project;
    project.folderId = folder.id;
    const normalized = normalizeFolderScopes(
      [{ ...folder, scope: 'video' }],
      [project],
      [clip('clip', 'video')],
    );

    expect(normalized.projects[0].folderId).toBeNull();
    expect(normalized.clips[0].folderId).toBe(folder.id);
  });

  it('reuses an existing same-name folder in the requested scope during restore', () => {
    const existing = { ...folder, id: 'existing', scope: 'image' as const };
    const normalized = normalizeFolderScopes(
      [folder],
      [],
      [clip('picture', 'image')],
      [existing],
    );

    expect(normalized.clips[0].folderId).toBe(existing.id);
    expect(normalized.folders).toEqual([{ ...folder, id: existing.id, scope: 'image' }]);
  });
});
